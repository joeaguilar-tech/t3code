import * as McpPanePlacement from "../../../panePlacement/McpPanePlacement.ts";
import * as PeerPaneAdmission from "../../../panePlacement/PeerPaneAdmission.ts";
import * as PanePlacement from "../../../panePlacement/PanePlacement.ts";
import {
  CommandId,
  type EnvironmentId,
  MessageId,
  ThreadId,
  OrchestratorMcpFailure,
  ProjectId,
} from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { OrchestratorRuntimeModeAboveCeilingError } from "../../../orchestration-v2/Orchestrator.ts";
import { EventSinkWriteError } from "../../../orchestration-v2/EventSink.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as Claims from "../../../orchestration-v2/AttachmentClaims.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import { mutateProjectWithClone } from "../../../project/ProjectMutation.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as Repositories from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as DateTime from "effect/DateTime";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveRuntimeMode } from "../../delegatedTaskModes.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestrationMcp from "../../OrchestratorMcpService.ts";
import {
  newCommandId,
  readCaller,
  resolveProjectId,
  unavailable,
  type Caller,
} from "../../threadAccess.ts";
import { ProjectToolkit } from "./tools.ts";

const isAboveCeilingError = Schema.is(OrchestratorRuntimeModeAboveCeilingError);
const isProjectOperationError = Schema.is(Project.ProjectOperationError);
const isEventSinkWriteError = Schema.is(EventSinkWriteError);
const isMcpFailure = Schema.is(OrchestratorMcpFailure);

function projectFailure(error: Project.ProjectServiceError) {
  if (error._tag === "ProjectOperationError") return unavailable();
  const message =
    error._tag === "ProjectInvalidError"
      ? error.detail
      : error._tag === "ProjectNotFoundError"
        ? "The project was not found."
        : error._tag === "ProjectConflictError"
          ? "The workspace is already registered to a project."
          : "The project is not empty; force=true is required to delete it.";
  return new OrchestratorMcpFailure({ code: "invalid_request", message });
}

function worktreeCheckHint(
  error:
    | ThreadLaunch.ThreadLaunchBaseRefError
    | ThreadLaunch.ThreadLaunchBranchConflictError
    | ThreadLaunch.ThreadLaunchNotRepositoryError,
  strategy: { readonly startFromOrigin?: boolean | undefined },
) {
  if (error._tag === "ThreadLaunchNotRepositoryError")
    return `Use workspaceStrategy: {type: "root"}, or pass the projectId of a Git repository.`;
  if (error._tag === "ThreadLaunchBranchConflictError") {
    const sibling = error.branch.replaceAll("/", "-");
    return `Use a name that does not nest under or contain an existing branch${
      sibling === error.branch ? "" : `, such as "${sibling}"`
    }.`;
  }
  return `Pass a branch, tag, or commit that exists there${
    strategy.startFromOrigin === true
      ? "; no remote of the project has it either."
      : ", or set startFromOrigin:true if it exists only on a remote."
  }`;
}

/** Require project worktrees so launches cannot target arbitrary host directories. */
const assertProjectWorktree = Effect.fn("mcp.assertProjectWorktree")(function* (
  workspaceRoot: string,
  worktreePath: string,
) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const real = (path: string) => fileSystem.realPath(path).pipe(Effect.orElseSucceed(() => path));
  const worktrees = yield* git.listWorktreePaths(workspaceRoot).pipe(
    Effect.flatMap((paths) => Effect.forEach(paths, real)),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  );
  if (!worktrees.includes(yield* real(worktreePath)))
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        "worktreePath must be one of the project's git worktrees. t3_worktree_list shows them.",
    });
});

/** A fixed-length id, so a long key fits in the scratch folder name derived from it. */
const launchCommandId = Effect.fn("mcp.launchCommandId")(function* (
  namespace: string,
  key: string,
) {
  const crypto = yield* Digest.Digest;
  // @effect-diagnostics-next-line globalJsonInEffect:off - a JSON pair keeps the caller apart from the key.
  const bytes = new TextEncoder().encode(JSON.stringify([namespace, key]));
  const digest = yield* crypto.digest(Digest.sha256, bytes).pipe(Effect.mapError(unavailable));
  return CommandId.make(`mcp:launch:${Hex.encode(digest)}`);
});

const access = Effect.gen(function* () {
  yield* readCaller();
  return yield* Project.ProjectService;
});
const withPlacement = Effect.fn("PanePlacement.withPlacement")(function* <
  A,
  R,
  B = never,
  R2 = never,
>(
  service: PanePlacement.PanePlacement["Service"] | undefined,
  context: Caller,
  input: {
    threadId: ThreadId;
    environmentId?: EnvironmentId;
    target: "new" | "existing" | Effect.Effect<"new" | "existing", OrchestratorMcpFailure>;
    requestKey: string;
  },
  operation: (
    check: Effect.Effect<void, OrchestratorMcpFailure>,
  ) => Effect.Effect<A, OrchestratorMcpFailure, R>,
  onReservationFailure?: (
    failure: OrchestratorMcpFailure,
  ) => Effect.Effect<B, OrchestratorMcpFailure, R2>,
) {
  return yield* McpPanePlacement.withPanePlacements(
    service,
    context,
    input.requestKey,
    Effect.isEffect(input.target)
      ? input.target.pipe(Effect.map((target) => [{ ...input, target }]))
      : [{ ...input, target: input.target }],
    (leases) =>
      Effect.gen(function* () {
        const lease = leases.get(input.threadId)!;
        const value = yield* operation(lease.check);
        return { ...value, ...(yield* lease.present) };
      }),
    onReservationFailure,
  );
});

type LaunchInput = typeof ProjectToolkit.tools.t3_thread_launch.parametersSchema.Type;
type LaunchResult = typeof ProjectToolkit.tools.t3_thread_launch.successSchema.Type;

const threadLaunch = Effect.fn("mcp.threadLaunch")(function* (
  input: LaunchInput,
  { runtimeMode, interactionMode, linkOrigin }: McpToolAccess.StartedModes,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const context = yield* readCaller();
  const { caller } = context;
  // A retry with the same key replays the first launch: the ids derive
  // from the caller and the key, and the launch service replays a
  // command it already accepted.
  const commandId =
    input.clientRequestId === undefined
      ? yield* newCommandId()
      : yield* launchCommandId(scope.requestNamespace, input.clientRequestId);
  const threadId = ThreadId.make(commandId);
  const messageId = MessageId.make(commandId);
  const attachments = input.attachments ?? [];
  if (attachments.some((attachment) => !Claims.attachmentIsPendingUpload(attachment)))
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "A new thread accepts only pending attachment uploads.",
    });
  if (
    input.scratch === true &&
    (input.projectId !== undefined || input.workspaceStrategy !== undefined)
  )
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        "scratch:true picks its own project and folder; omit projectId and workspaceStrategy.",
    });
  if (input.placement !== undefined && input.clientRequestId === undefined)
    return yield* McpPanePlacement.paneRequestKeyRequired;
  const preflight = Effect.fn("mcp.preflightThreadLaunch")(function* (
    peer = false,
    check?: Effect.Effect<void, OrchestratorMcpFailure>,
  ) {
    const scratchProject = ManagedProjectFolders.ManagedProjectFolders.pipe(
      Effect.flatMap((folders) => folders.ensureScratchProject),
      Effect.mapError((error) => {
        if (
          error._tag === "ScratchProjectError" &&
          isProjectOperationError(error.cause) &&
          isEventSinkWriteError(error.cause.cause) &&
          isMcpFailure(error.cause.cause.cause)
        )
          return error.cause.cause.cause;
        return new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: error.message,
        });
      }),
    );
    const projectId =
      input.scratch === true
        ? (yield* check === undefined
            ? scratchProject
            : check.pipe(
                Effect.andThen(scratchProject),
                Effect.provideService(ManagedProjectFolders.ScratchBootstrapAdmission, check),
              )).projectId
        : yield* resolveProjectId(context, input.projectId);
    // A retry of an accepted launch replays it: it keeps the model it started
    // with and skips the checks only a new launch needs, which the project
    // may no longer pass, such as a base branch deleted since.
    const launched =
      input.clientRequestId === undefined
        ? null
        : yield* context.threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
    const launchedModel =
      launched === null || launched.deletedAt !== null ? undefined : launched.modelSelection;
    const replaying =
      launchedModel !== undefined &&
      (input.placement === undefined ||
        (yield* context.threads
          .readAcceptedThreadCommand({ commandId, commandType: "thread.create", threadId })
          .pipe(Effect.mapError(unavailable))).some(
          ({ event }) => event.type === "thread.created",
        ));
    const project = replaying
      ? undefined
      : yield* Project.ProjectService.pipe(
          Effect.flatMap((projects) => projects.getById(projectId)),
          Effect.mapError(unavailable),
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "invalid_request",
                    message: "The project was not found.",
                  }),
                ),
              onSome: Effect.succeed,
            }),
          ),
        );
    if (project !== undefined && input.workspaceStrategy?.type === "existing_worktree")
      yield* assertProjectWorktree(project.workspaceRoot, input.workspaceStrategy.worktreePath);
    if (!replaying && input.modelSelection !== undefined) {
      const { instanceId, model } = input.modelSelection;
      const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
      const provider = providers.find((candidate) => candidate.instanceId === instanceId);
      if (provider !== undefined) yield* OrchestrationMcp.requireAdvertisedModel(provider, model);
    }
    const projectSettings =
      project === undefined
        ? undefined
        : yield* ServerSettings.ServerSettingsService.pipe(
            Effect.flatMap((settings) => settings.getSettings),
            Effect.mapError(unavailable),
            Effect.map((settings) => resolveProjectSettings(settings, projectId, project).settings),
          );
    // An omitted startFromOrigin follows the new-worktree setting, as the composer and
    // t3_worktree_handoff do. Otherwise a stale local branch silently becomes the base.
    const strategy =
      projectSettings !== undefined &&
      input.workspaceStrategy?.type === "worktree" &&
      input.workspaceStrategy.startFromOrigin === undefined
        ? {
            ...input.workspaceStrategy,
            startFromOrigin: projectSettings.newWorktreesStartFromOrigin,
          }
        : input.workspaceStrategy;
    const baseCheck =
      !replaying && strategy?.type === "worktree"
        ? ThreadLaunch.ThreadLaunchService.pipe(
            Effect.flatMap((launches) =>
              launches.checkWorktreeBase({ projectId, workspaceStrategy: strategy }),
            ),
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: `${error.message} No thread was created. ${worktreeCheckHint(error, strategy)}`,
                }),
            ),
          )
        : Effect.void;
    // Checking an origin ref can fetch it into the destination repository.
    const deferBaseCheck = peer && strategy?.type === "worktree" && strategy.startFromOrigin;
    if (!deferBaseCheck) yield* baseCheck;
    // A caller outside a thread has nothing to inherit, so it starts with the
    // project's effective defaults, as the composer does. Its mode stays
    // within the ceiling it was approved with.
    const projectDefaults = caller === undefined ? projectSettings : undefined;
    const modelSelection =
      input.modelSelection ??
      launchedModel ??
      caller?.modelSelection ??
      (projectDefaults
        ? resolveNewThreadModelSelection({
            defaultSelection: projectDefaults.defaultModelSelection,
            fallbackSelection: projectDefaults.fallbackModelSelection,
            providers: yield* ProviderRegistry.ProviderRegistry.pipe(
              Effect.flatMap((registry) => registry.getProviders),
            ),
            settings: projectDefaults,
            projectId,
            now: DateTime.toEpochMillis(yield* DateTime.now),
          }).selection
        : null) ??
      undefined;
    if (modelSelection === undefined)
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "Pass modelSelection: the project has no default model. orchestrator_capabilities lists providers and models.",
      });
    let startedRuntimeMode =
      projectDefaults !== undefined && input.runtimeMode === undefined
        ? yield* resolveRuntimeMode(runtimeMode, projectDefaults.defaultRuntimeMode).pipe(
            Effect.orElseSucceed(() => runtimeMode),
          )
        : runtimeMode;
    if (!replaying) {
      const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
      startedRuntimeMode = yield* resolveRuntimeMode(startedRuntimeMode, input.runtimeMode, {
        modelSelection,
        supportedRuntimeModes: providers.find(
          (provider) => provider.instanceId === modelSelection.instanceId,
        )?.supportedRuntimeModes,
      });
    }
    return Effect.fn("mcp.launchThread.admit")(function* (
      check?: Effect.Effect<void, OrchestratorMcpFailure>,
    ) {
      if (deferBaseCheck) {
        yield* check ?? Effect.void;
        yield* baseCheck;
      }
      let accepted: ThreadLaunch.AcceptedThreadLaunch | undefined;
      const result = yield* ThreadMessageIntake.launchThread({
        ...(check === undefined
          ? {}
          : {
              admission: {
                check,
                accepted: (launch) => {
                  accepted = launch;
                },
              },
            }),
        commandId,
        threadId,
        projectId,
        title: input.title,
        modelSelection,
        runtimeMode: startedRuntimeMode,
        interactionMode,
        workspaceStrategy: strategy ?? { type: "root" },
        ...(input.message === undefined && attachments.length === 0
          ? {}
          : {
              initialMessage: {
                messageId,
                ...(caller === undefined ? {} : { senderThreadId: caller.id }),
                text: input.message ?? "",
                attachments,
              },
            }),
        createdBy: "agent",
        creationSource: "mcp",
        ...(linkOrigin === undefined ? {} : { linkOrigin }),
        // Kept only alongside linkOrigin: thread.create drops it otherwise.
        ...(input.delegatedFrom === undefined ? {} : { delegatedFrom: input.delegatedFrom }),
      }).pipe(
        Effect.mapError((error) => {
          if (error._tag === "AttachmentClaimError") {
            return new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: error.message,
            });
          }
          if (error._tag === "ThreadManagementProviderInstanceDisabledError") {
            return new OrchestratorMcpFailure({
              code: "invalid_request",
              message: error.message,
            });
          }
          if (error._tag === "ThreadLaunchError") {
            const refusal = McpPanePlacement.placementDispatchFailure(error.cause);
            if (refusal !== undefined) return refusal;
          }
          // The administrator's ceiling refuses the mode; say so rather than "unavailable".
          if (error._tag === "ThreadLaunchError" && isAboveCeilingError(error.cause)) {
            return new OrchestratorMcpFailure({
              code: "invalid_request",
              message: error.cause.message,
            });
          }
          return unavailable();
        }),
        Effect.result,
      );
      if (result._tag === "Failure") {
        if (accepted === undefined) return yield* result.failure;
        const { title, ...launch } = accepted;
        return {
          ...launch,
          link: McpInvocationContext.threadLinkFor(scope, launch.threadId, title),
          launchError: result.failure.message,
        };
      }
      const thread = result.success.projection.thread;
      const run = result.success.projection.runs.find((run) => run.userMessageId === messageId);
      return {
        threadId: thread.id,
        link: McpInvocationContext.threadLinkFor(scope, thread.id, thread.title),
        projectId: thread.projectId,
        modelSelection: thread.modelSelection,
        runId: run?.id ?? null,
        status: run?.status ?? null,
      };
    });
  });
  return { commandId, threadId, context, preflight };
});

const placementTarget = Effect.fn("mcp.placementLaunchTarget")(function* (
  context: Caller,
  threadId: ThreadId,
) {
  const shell = yield* context.threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
  if (shell !== null && !McpPanePlacement.eligiblePaneThread(shell))
    return yield* PanePlacement.ineligiblePaneThread;
  return shell === null ? ("new" as const) : ("existing" as const);
});

const handlers = (
  peerAdmission: ReturnType<typeof PeerPaneAdmission.make<LaunchResult>>,
  panePlacement: PanePlacement.PanePlacement["Service"] | undefined,
  forwarding: PeerForwarding.PeerForwarding["Service"] | undefined,
) =>
  ({
    t3_thread_place: McpToolAccess.actsAsCaller((input) =>
      Effect.gen(function* () {
        const context = yield* readCaller();
        const { scope, threads } = context;
        const peer = PeerForwarding.remoteTarget(scope, input.environmentId);
        const environmentId = peer ?? scope.environmentId;
        const readEligible = Effect.gen(function* () {
          if (peer !== undefined) {
            if (scope.linkedEnvironments === false)
              return yield* PeerForwarding.linkedEnvironmentsOff;
            if (forwarding === undefined) return yield* McpPanePlacement.linkedPlacementRefused;
            const { thread } = yield* forwarding.readThread(
              scope,
              peer,
              {
                threadId: input.threadId,
                limit: 1,
                runLimit: 1,
                maxCharsPerItem: 1,
              },
              { requireEnabled: true },
            );
            if (thread.threadId !== input.threadId || thread.sidebarEligible !== true)
              return yield* PanePlacement.ineligiblePaneThread;
            return { id: thread.threadId, title: thread.title };
          }
          const target = yield* threads
            .getThreadShell(input.threadId)
            .pipe(Effect.mapError(unavailable));
          if (target === null || !McpPanePlacement.eligiblePaneThread(target))
            return yield* PanePlacement.ineligiblePaneThread;
          return target;
        });
        yield* readEligible;
        return yield* withPlacement(
          panePlacement,
          context,
          {
            threadId: input.threadId,
            environmentId,
            target: "existing",
            requestKey: `place:${yield* launchCommandId(scope.requestNamespace, input.clientRequestId)}:${environmentId}:${input.threadId}`,
          },
          (check) =>
            Effect.gen(function* () {
              const target = yield* readEligible;
              yield* check;
              return {
                threadId: target.id,
                link: McpInvocationContext.threadLinkFor(
                  { ...scope, environmentId },
                  target.id,
                  target.title,
                ),
              };
            }),
        );
      }),
    ),
    t3_thread_launch: McpToolAccess.startsThreads(
      (input) => input,
      (input, modes) =>
        Effect.gen(function* () {
          const { context, commandId, threadId, preflight } = yield* threadLaunch(input, modes);
          const launch = (check?: Effect.Effect<void, OrchestratorMcpFailure>) =>
            preflight(false, check).pipe(Effect.flatMap((admit) => admit(check)));
          if (input.placement === undefined) return yield* launch();
          return yield* withPlacement(
            panePlacement,
            context,
            { threadId, target: placementTarget(context, threadId), requestKey: commandId },
            launch,
            (failure) =>
              Effect.gen(function* () {
                const accepted = yield* McpPanePlacement.readAcceptedLaunch(context.threads, {
                  threadId,
                  commandId,
                  messageCommandId: ThreadLaunch.initialMessageCommandId(commandId),
                });
                if (accepted === undefined) return yield* failure;
                const { title, ...launch } = accepted;
                return {
                  ...launch,
                  link: McpInvocationContext.threadLinkFor(context.scope, threadId, title),
                  placementError: failure.message,
                };
              }),
          );
        }),
      "stamped",
    ),
    t3_peer_pane_launch: McpToolAccess.startsThreads(
      (input) => input.launch ?? {},
      (input, modes) =>
        Effect.gen(function* () {
          const { scope, limits } = yield* readCaller();
          const client = scope.client;
          if (
            client?.linked !== true ||
            client.senderThread === undefined ||
            modes.linkOrigin === undefined
          )
            return yield* McpPanePlacement.linkedPlacementRefused;
          const { environmentId, threadId: senderId } = client.senderThread;
          // @effect-diagnostics-next-line globalJsonInEffect:off - fields are fixed strings.
          const owner = JSON.stringify([
            scope.requestNamespace,
            client.sessionId,
            client.access,
            environmentId,
            senderId,
            limits.runtimeMode,
            limits.interactionMode,
          ]);
          if (
            input.kind === "prepare" &&
            input.launch !== undefined &&
            input.launch.environmentId === undefined &&
            input.launch.placement === undefined &&
            input.id === undefined
          ) {
            const launch = input.launch;
            yield* McpPanePlacement.linkedLaunchRequestKey(launch);
            // @effect-diagnostics-next-line globalJsonInEffect:off - the decoded launch is a bounded schema value.
            const fingerprint = yield* launchCommandId(owner, JSON.stringify(launch));
            const { commandId, threadId, context, preflight } = yield* threadLaunch(launch, {
              ...modes,
              linkOrigin: { ...modes.linkOrigin, paneLaunchFingerprint: fingerprint },
            });
            const accepted = yield* McpPanePlacement.readAcceptedLaunch(context.threads, {
              threadId,
              commandId,
              messageCommandId: ThreadLaunch.initialMessageCommandId(commandId),
              paneLaunchFingerprint: fingerprint,
            });
            if (accepted !== undefined) {
              const { title, ...result } = accepted;
              return {
                kind: "recovered" as const,
                launch: {
                  ...result,
                  link: McpInvocationContext.threadLinkFor(scope, threadId, title),
                },
              };
            }
            const random = yield* SecureRandom.SecureRandom;
            const offer = yield* peerAdmission.prepare({
              id: yield* random.uuidV4(),
              key: commandId,
              owner,
              fingerprint,
              preflight: Effect.gen(function* () {
                const target = yield* placementTarget(context, threadId);
                // Scratch can create its project, so its checks start after confirmation.
                const admit =
                  launch.scratch === true
                    ? (check: Effect.Effect<void, OrchestratorMcpFailure>) =>
                        preflight(true, check).pipe(Effect.flatMap((run) => run(check)))
                    : yield* preflight(true);
                type AdmissionServices = Effect.Services<ReturnType<typeof admit>>;
                const services = yield* Effect.context<AdmissionServices>();
                return {
                  threadId,
                  target,
                  launch: (check) =>
                    placementTarget(context, threadId).pipe(
                      Effect.andThen(check),
                      Effect.andThen(admit(check).pipe(Effect.provideContext(services))),
                    ),
                };
              }),
            });
            return { kind: "prepared" as const, offer };
          }
          if (input.kind === "confirm" && input.id !== undefined && input.launch === undefined)
            return {
              kind: "confirmed" as const,
              launch: yield* peerAdmission.confirm(owner, input.id),
            };
          if (input.kind === "cancel" && input.id !== undefined && input.launch === undefined) {
            yield* peerAdmission.cancel(owner, input.id);
            return { kind: "cancelled" as const };
          }
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Invalid linked pane launch exchange.",
          });
        }),
      "stamped",
    ),
    t3_project_list: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const projects = yield* access;
        // Identities are resolved: linked environments find this side's project by repository.
        return yield* projects
          .listPage({ cursor: input.cursor ?? 0, limit: input.limit ?? 20 })
          .pipe(Effect.mapError(unavailable));
      }),
    ),
    t3_project_read: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const projects = yield* access;
        const result = yield* projects.getById(input.projectId).pipe(Effect.mapError(unavailable));
        if (Option.isNone(result))
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The project was not found.",
          });
        return result.value;
      }),
    ),
    t3_project_create: McpToolAccess.writesEnvironment(
      ({ workspaceRoot, ...input }) =>
        Effect.gen(function* () {
          const projects = yield* Project.ProjectService;
          if (workspaceRoot === undefined) {
            // Only updates record model defaults; reject defaults that creation would silently drop.
            if (
              input.scripts !== undefined ||
              input.createWorkspaceRootIfMissing !== undefined ||
              input.defaultModelSelection !== undefined
            )
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message:
                  "A project started from its title takes only a title; set scripts or defaultModelSelection afterwards with t3_project_update.",
              });
            const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
            const created = yield* folders.createNamedProject({ name: input.title }).pipe(
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: error.message,
                  }),
              ),
            );
            const project = yield* projects.getById(created.projectId).pipe(
              Effect.mapError(unavailable),
              Effect.flatMap(
                Option.match({
                  onNone: () => Effect.fail(unavailable()),
                  onSome: Effect.succeed,
                }),
              ),
            );
            return {
              ...project,
              ...(created.commitError === undefined ? {} : { commitError: created.commitError }),
            };
          }
          const commandId = yield* newCommandId();
          return yield* projects
            .create({ ...input, workspaceRoot, commandId, projectId: ProjectId.make(commandId) })
            .pipe(Effect.mapError(projectFailure));
        }),
      // Linked work may bring the repository it works in; an existing
      // registered workspace is still refused.
      { linkedCallers: "allowed" },
    ),
    t3_project_update: McpToolAccess.writesEnvironment((input) =>
      Effect.gen(function* () {
        const projects = yield* Project.ProjectService;
        return yield* projects
          .update({ ...input, commandId: yield* newCommandId() })
          .pipe(Effect.mapError(projectFailure));
      }),
    ),
    t3_project_delete: McpToolAccess.writesEnvironment((input) =>
      Effect.gen(function* () {
        const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
        if (yield* folders.isScratchProject(input.projectId))
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              '"No project" is the built-in scratch project and cannot be deleted through MCP. The user can remove it in Settings.',
          });
        const projects = yield* Project.ProjectService;
        const clones = yield* ProjectCloneTracker.ProjectCloneTracker;
        return yield* mutateProjectWithClone(projects, clones, {
          ...input,
          type: "project.delete",
          commandId: yield* newCommandId(),
        }).pipe(Effect.mapError(projectFailure));
      }),
    ),
    t3_project_clone: McpToolAccess.writesEnvironment(
      (input) =>
        Effect.gen(function* () {
          const repositories = yield* Repositories.SourceControlRepositoryService;
          // Agents' MCP calls have their own long budget, and an aborted call interrupts git.
          return yield* repositories.cloneRepository(input, { timeoutMs: null }).pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: error.detail,
                }),
            ),
          );
        }),
      // An existing destination is never adopted.
      { linkedCallers: "allowed" },
    ),
  }) satisfies McpToolAccess.Handlers<typeof ProjectToolkit.tools>;

export const layer = McpToolAccess.toLayer(
  ProjectToolkit,
  Effect.gen(function* () {
    return handlers(
      PeerPaneAdmission.make<LaunchResult>(),
      Option.getOrUndefined(yield* Effect.serviceOption(PanePlacement.PanePlacement)),
      Option.getOrUndefined(yield* Effect.serviceOption(PeerForwarding.PeerForwarding)),
    );
  }),
);
