import { type CommandId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isListedThreadLineage,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { OrchestratorDispatchError } from "../orchestration-v2/Orchestrator.ts";
import * as Option from "effect/Option";

import { type Caller, unavailable } from "../mcp/threadAccess.ts";
import * as PanePlacement from "./PanePlacement.ts";

export const linkedPlacementRefused = new OrchestratorMcpFailure({
  code: "invalid_request",
  message: "Pane placement cannot cross a linked-environment MCP connection.",
});

export const paneRequestKeyRequired = new OrchestratorMcpFailure({
  code: "invalid_request",
  message: "Pane placement requires clientRequestId.",
});

export const linkedDelegatePlacementRefused = new OrchestratorMcpFailure({
  code: "invalid_request",
  placementReason: "ineligible-thread",
  message:
    "The initiating client lists this linked task under its calling thread. Launch an ordinary thread to open separate work in a pane.",
});

export const linkedLaunchRequestKey = (input: {
  readonly clientRequestId?: string | undefined;
  readonly delegatedFrom?: unknown;
  readonly attachments?: ReadonlyArray<unknown> | undefined;
}) => {
  if (input.clientRequestId === undefined) return Effect.fail(paneRequestKeyRequired);
  if (input.delegatedFrom !== undefined) return Effect.fail(linkedDelegatePlacementRefused);
  if (input.attachments !== undefined && input.attachments.length > 0)
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "A launch in a linked environment cannot carry attachments yet.",
      }),
    );
  return Effect.succeed(input.clientRequestId);
};

export function eligiblePaneThread(thread: OrchestrationV2ThreadShell) {
  return (
    thread.archivedAt === null && thread.deletedAt === null && isListedThreadLineage(thread.lineage)
  );
}

const isDispatchError = Schema.is(OrchestratorDispatchError);
const isMcpFailure = Schema.is(OrchestratorMcpFailure);

export function placementDispatchFailure(error: unknown) {
  return isDispatchError(error) && isMcpFailure(error.cause) ? error.cause : undefined;
}

export const readAcceptedLaunch = Effect.fn("PanePlacement.readAcceptedLaunch")(function* (
  threads: Caller["threads"],
  input: {
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
    readonly messageCommandId: CommandId;
    readonly paneLaunchFingerprint?: string;
  },
) {
  const { threadId, commandId, messageCommandId } = input;
  const accepted = yield* threads
    .readAcceptedThreadCommand({ commandId, commandType: "thread.create", threadId })
    .pipe(Effect.mapError(unavailable));
  const created = accepted.find(({ event }) => event.type === "thread.created")?.event;
  if (created?.type !== "thread.created") return undefined;
  if (
    input.paneLaunchFingerprint !== undefined &&
    created.payload.linkOrigin?.paneLaunchFingerprint !== input.paneLaunchFingerprint
  )
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "The linked pane launch request does not match the accepted launch.",
    });
  const runEvent =
    accepted.find(({ event }) => event.type === "run.created")?.event ??
    (yield* threads
      .readAcceptedThreadCommand({
        commandId: messageCommandId,
        commandType: "message.dispatch",
        threadId,
      })
      .pipe(Effect.orElseSucceed(() => []))).find(({ event }) => event.type === "run.created")
      ?.event;
  const run = runEvent?.type === "run.created" ? runEvent.payload : undefined;
  const projection =
    run === undefined
      ? undefined
      : yield* threads
          .getThreadRecords(threadId, ["runs"])
          .pipe(Effect.orElseSucceed(() => undefined));
  return {
    threadId,
    projectId: created.payload.projectId,
    title: created.payload.title,
    modelSelection: created.payload.modelSelection,
    runId: run?.id ?? null,
    status:
      projection?.runs.find((candidate) => candidate.id === run?.id)?.status ?? run?.status ?? null,
  };
});

interface Target {
  readonly environmentId?: EnvironmentId;
  readonly threadId: ThreadId;
  readonly target: "new" | "existing";
}

export interface PanePlacementLease {
  readonly check: Effect.Effect<void, OrchestratorMcpFailure>;
  readonly present: Effect.Effect<{ readonly placementError?: string }>;
}

export const withPanePlacements = Effect.fn("PanePlacement.withPanePlacements")(function* <
  A,
  R,
  B = never,
  R2 = never,
>(
  service: PanePlacement.PanePlacement["Service"] | undefined,
  context: Pick<Caller, "scope" | "caller" | "threads">,
  requestKey: string,
  targets:
    | ReadonlyArray<Target>
    | Effect.Effect<ReadonlyArray<Target>, OrchestratorMcpFailure, Scope.Scope>,
  operation: (
    leases: ReadonlyMap<ThreadId, PanePlacementLease>,
  ) => Effect.Effect<A, OrchestratorMcpFailure, R>,
  onReservationFailure?: (
    failure: OrchestratorMcpFailure,
  ) => Effect.Effect<B, OrchestratorMcpFailure, R2>,
) {
  const { scope, caller } = context;
  if (scope.client?.linked === true) return yield* linkedPlacementRefused;
  if (
    service === undefined ||
    caller === undefined ||
    caller.activeRunId === null ||
    scope.thread === undefined ||
    caller.providerInstanceId !== scope.thread.providerInstanceId ||
    scope.thread.subagent === true
  )
    return yield* PanePlacement.placementUnavailable;

  const runId = caller.activeRunId;
  const anchor = { environmentId: scope.environmentId, threadId: caller.id };
  const providerSessionId = scope.thread.providerSessionId;
  const checkRun = context.threads.getThreadShell(caller.id).pipe(
    Effect.mapError(unavailable),
    Effect.flatMap((current) =>
      current?.activeRunId === runId &&
      current.archivedAt === null &&
      current.deletedAt === null &&
      current.providerInstanceId === caller.providerInstanceId
        ? Effect.void
        : Effect.fail(PanePlacement.placementUnavailable),
    ),
  );

  return yield* service.once(
    requestKey,
    runId,
    Effect.scoped(
      Effect.gen(function* () {
        const reserve = Effect.gen(function* () {
          const leases = new Map<ThreadId, PanePlacementLease>();
          yield* checkRun;
          const resolvedTargets = Effect.isEffect(targets) ? yield* targets : targets;
          for (const { target, threadId, environmentId = scope.environmentId } of resolvedTargets) {
            const lease = yield* Effect.acquireRelease(
              service
                .reserve({
                  anchor,
                  thread: { environmentId, threadId },
                  providerSessionId,
                  runId,
                  checkRun,
                  target,
                })
                .pipe(Effect.interruptible),
              (reservation) => reservation.release,
            );
            leases.set(threadId, {
              check: checkRun.pipe(Effect.andThen(lease.check)),
              present: checkRun.pipe(
                Effect.andThen(lease.commit),
                Effect.flip,
                Effect.option,
                Effect.map((failure) =>
                  Option.isSome(failure) ? { placementError: failure.value.message } : {},
                ),
              ),
            });
          }
          return leases;
        });
        const reserved = yield* reserve.pipe(Effect.result);
        if (reserved._tag === "Failure") {
          return yield* onReservationFailure === undefined
            ? Effect.fail(reserved.failure)
            : onReservationFailure(reserved.failure);
        }
        return yield* operation(reserved.success);
      }),
    ),
  );
});
