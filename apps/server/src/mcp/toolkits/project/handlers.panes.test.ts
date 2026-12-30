import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { type Project as ProjectRecord, type ProjectScript } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { type ServerProvider } from "@t3tools/contracts/server";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../../config.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as LaunchNotices from "../../LaunchNotices.ts";
import {
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  OrchestratorRuntimeModeAboveCeilingError,
} from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import { PanePlacement } from "../../../panePlacement/PanePlacement.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../../peer/PeerMcpClient.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ProjectHandlers from "./handlers.ts";
import { PeerPaneLaunchTool, ProjectToolkit } from "./tools.ts";

const paneLaunchHarness = (input: {
  readonly runtimeModeCeiling: RuntimeMode;
  readonly linked?: boolean;
  readonly defaultRuntimeMode?: RuntimeMode;
  readonly newWorktreesStartFromOrigin?: boolean;
  readonly defaultThreadEnvMode?: "local" | "worktree";
  readonly fallbackModel?: ModelSelection;
  readonly providers?: readonly ServerProvider[];
  /** Where Settings saves a project's model; the legacy project field stays null. */
  readonly overrideModel?: ModelSelection;
  readonly overrideScripts?: readonly ProjectScript[];
  readonly defaultAutoPull?: boolean;
  readonly launched: Array<ThreadLaunch.ThreadLaunchInput>;
  readonly invocation?: McpInvocationContext.McpInvocationScope;
  readonly peerClient?: PeerMcpClient.PeerMcpClient["Service"];
  readonly panePlacement?: Layer.Layer<PanePlacement>;
  readonly existingThread?: OrchestrationV2ThreadShell;
  readonly peerRead?: PeerForwarding.PeerForwarding["Service"]["readThread"];
  readonly onLaunch?: () => void;
  readonly readAcceptedThreadCommand?: ThreadManagement.ThreadManagementService["Service"]["readAcceptedThreadCommand"];
  readonly ensureScratchProject?: ManagedProjectFolders.ManagedProjectFolders["Service"]["ensureScratchProject"];
  readonly launch?: ThreadLaunch.ThreadLaunchService["Service"]["launch"];
  readonly workspaceRoot?: string;
  readonly checkWorktreeBase?: ThreadLaunch.ThreadLaunchService["Service"]["checkWorktreeBase"];
  readonly hostedAppUrl?: string;
  /** The orchestrator refuses the new thread's mode, as under a managed ceiling. */
  readonly refusedByCeiling?: true;
  /** A thread making the call, instead of a client. */
  readonly callerThread?: OrchestrationV2ThreadShell;
}) => {
  const projectId = ProjectId.make("project:client-target");
  const modelSelection = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus",
  };
  // The project's own default model, which a test can clear between launches.
  const projectDefaults: { model: ModelSelection | null } = {
    model: input.overrideModel === undefined ? modelSelection : null,
  };
  const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
    readAcceptedThreadCommand: input.readAcceptedThreadCommand ?? (() => Effect.succeed([])),
    getThreadRecords: (threadId) =>
      Effect.fail(new OrchestratorProjectionError({ threadId, cause: "Projection unavailable." })),
    // A thread exists once a launch started it.
    getThreadShell: (threadId) => {
      if (input.callerThread?.id === threadId) return Effect.succeed(input.callerThread);
      if (input.existingThread?.id === threadId) return Effect.succeed(input.existingThread);
      const launch = input.launched.find((candidate) => candidate.threadId === threadId);
      return Effect.succeed(
        launch === undefined
          ? null
          : ({
              id: launch.threadId,
              projectId: launch.projectId,
              modelSelection: launch.modelSelection,
              archivedAt: null,
              deletedAt: null,
              lineage: {
                rootThreadId: launch.threadId,
                parentThreadId: null,
                relationshipToParent: null,
              },
            } as unknown as OrchestrationV2ThreadShell),
      );
    },
  });
  const layerDependencies = Layer.mergeAll(
    Layer.mock(LaunchNotices.LaunchNotices)({}),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(input.providers ?? []),
      refreshWorkspaceSnapshot: () => Effect.succeed(input.providers ?? []),
    }),
    ServerSettings.layerTest({
      fallbackModelSelection: input.fallbackModel ?? null,
      ...(input.defaultAutoPull === undefined ? {} : { defaultAutoPull: input.defaultAutoPull }),
      ...(input.defaultRuntimeMode === undefined
        ? {}
        : { defaultRuntimeMode: input.defaultRuntimeMode }),
      ...(input.newWorktreesStartFromOrigin === undefined
        ? {}
        : { newWorktreesStartFromOrigin: input.newWorktreesStartFromOrigin }),
      ...(input.defaultThreadEnvMode === undefined
        ? {}
        : { defaultThreadEnvMode: input.defaultThreadEnvMode }),
      ...(input.overrideModel === undefined
        ? {}
        : {
            projectSettingsFolded: true,
            projectSettingsOverrides: {
              [projectId]: {
                defaultModelSelection: input.overrideModel,
                ...(input.overrideScripts === undefined
                  ? {}
                  : { defaultProjectScripts: input.overrideScripts }),
              },
            },
          }),
    }),
    Layer.succeed(
      McpInvocationContext.McpInvocationContext,
      input.invocation ?? {
        environmentId: EnvironmentId.make("environment"),
        requestNamespace: "client:session-1",
        thread:
          input.callerThread === undefined
            ? undefined
            : {
                threadId: input.callerThread.id,
                providerSessionId: "provider-session-caller",
                providerInstanceId: input.callerThread.modelSelection.instanceId,
              },
        client:
          input.callerThread === undefined
            ? {
                sessionId: "session-1",
                label: "Claude Code",
                access: input.runtimeModeCeiling,
                ...(input.linked ? { linked: true } : {}),
                hostedAppUrl: input.hostedAppUrl,
              }
            : undefined,
        issuedAt: 0,
        capabilities: new Set(["orchestration" as const]),
      },
    ),
    threads,
    Layer.mock(ThreadLaunch.ThreadLaunchService)({
      checkWorktreeBase: input.checkWorktreeBase ?? (() => Effect.void),
      launch:
        input.launch ??
        ((launch) => {
          input.launched.push(launch);
          input.onLaunch?.();
          if (input.refusedByCeiling) {
            return Effect.fail(
              new ThreadLaunch.ThreadLaunchError({
                operation: "create-thread",
                commandId: launch.commandId,
                projectId: launch.projectId,
                cause: new OrchestratorRuntimeModeAboveCeilingError({
                  commandId: launch.commandId,
                  threadId: launch.threadId ?? ThreadId.make("thread:refused"),
                  refused: "mode",
                  runtimeMode: launch.runtimeMode,
                  maxRuntimeMode: "approval-required",
                  organization: "Example Corp",
                }),
              }),
            );
          }
          return Effect.succeed({
            threadId: launch.threadId,
            projection: {
              thread: {
                id: launch.threadId,
                projectId: launch.projectId,
                title: launch.title,
                modelSelection: launch.modelSelection,
              },
              runs: [],
            },
            resumed: false,
          } as unknown as ThreadLaunch.ThreadLaunchResult);
        }),
    }),
    Layer.mock(Project.ProjectService)({
      getById: (id) =>
        Effect.succeed(
          id === projectId
            ? Option.some({
                id,
                workspaceRoot: input.workspaceRoot ?? "/projects/client-target",
                defaultModelSelection: projectDefaults.model,
              } as unknown as ProjectRecord)
            : Option.none(),
        ),
      workspaceScanDirectory: Effect.succeed,
    }),
    input.peerClient === undefined
      ? Layer.mock(PeerForwarding.PeerForwarding)(
          input.peerRead === undefined ? {} : { readThread: input.peerRead },
        )
      : PeerForwarding.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(PeerMcpClient.PeerMcpClient, input.peerClient),
              Layer.mock(PeerLinks.PeerLinks)({
                disabled: undefined,
                get: () => Effect.succeedNone,
              }),
              NodeCrypto.layer,
              threads,
              input.panePlacement ?? Layer.mock(PanePlacement)({}),
            ),
          ),
        ),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      ...(input.ensureScratchProject === undefined
        ? {}
        : { ensureScratchProject: input.ensureScratchProject }),
      isScratchProject: () => Effect.succeed(false),
    }),
    DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
  ).pipe(
    Layer.provideMerge(
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("env-local")),
      }),
    ),
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-client-launch-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return { projectId, modelSelection, projectDefaults, dependencies: layerDependencies };
};

const noRoom = {
  code: "invalid_request",
  message: "The requesting client has no room for another pane.",
} as const;

const launchInAnotherPane = Effect.fn("test.launchInAnotherPane")(function* (input: {
  readonly launched: Array<ThreadLaunch.ThreadLaunchInput>;
  readonly onLaunch?: () => void;
  readonly readAcceptedThreadCommand?: ThreadManagement.ThreadManagementService["Service"]["readAcceptedThreadCommand"];
  readonly ensureScratchProject?: ManagedProjectFolders.ManagedProjectFolders["Service"]["ensureScratchProject"];
  readonly launch?: ThreadLaunch.ThreadLaunchService["Service"]["launch"];
  readonly reserve: PanePlacement["Service"]["reserve"];
  readonly existingThreadId?: ThreadId;
  readonly existingEnvironmentId?: EnvironmentId;
  readonly launchEnvironmentId?: EnvironmentId;
  readonly launchTitle?: string;
  readonly ordinary?: boolean;
  readonly workspaceStrategy?: {
    readonly type: "worktree";
    readonly baseRef: string;
    readonly startFromOrigin?: boolean;
  };
  readonly scratch?: true;
  readonly peerClient?: PeerMcpClient.PeerMcpClient["Service"];
  readonly peerRead?: PeerForwarding.PeerForwarding["Service"]["readThread"];
}) {
  const threadId = ThreadId.make("thread:calling-thread");
  const projectId = ProjectId.make("project:client-target");
  const callerThread = {
    id: threadId,
    title: "Source",
    projectId,
    modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus" },
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    activeRunId: RunId.make("run:calling-thread"),
    archivedAt: null,
    deletedAt: null,
    runtimeMode: "full-access",
    interactionMode: "default",
  } as OrchestrationV2ThreadShell;
  const panePlacement = Layer.mock(PanePlacement)({
    reserve: input.reserve,
    once: (_key, _runId, operation) => operation,
  });
  const { dependencies } = paneLaunchHarness({
    ...input,
    runtimeModeCeiling: "full-access",
    callerThread,
    panePlacement,
    ...(input.existingThreadId === undefined
      ? {}
      : {
          existingThread: {
            ...callerThread,
            id: input.existingThreadId,
            title: "Existing work",
            lineage: {
              relationshipToParent: null,
              parentThreadId: null,
              rootThreadId: input.existingThreadId,
            },
          },
        }),
  });
  const handlers = Layer.merge(dependencies, panePlacement);
  const toolkit = yield* ProjectToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(handlers)),
    ),
  );
  const request = {
    title: input.launchTitle ?? "Fix",
    message: "Fix the bug",
    clientRequestId: "fix-in-pane",
    ...(input.ordinary === true ? {} : { placement: "another_pane" as const }),
  } as const;
  if (input.existingThreadId !== undefined) {
    const result = yield* toolkit
      .handle("t3_thread_place", {
        threadId: input.existingThreadId,
        ...(input.existingEnvironmentId === undefined
          ? {}
          : { environmentId: input.existingEnvironmentId }),
        clientRequestId: "place-existing",
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(handlers));
    return result.at(-1)?.result;
  }
  const result = yield* toolkit
    .handle("t3_thread_launch", {
      ...request,
      ...(input.workspaceStrategy === undefined
        ? {}
        : { workspaceStrategy: input.workspaceStrategy }),
      ...(input.scratch === true ? { scratch: true } : {}),
      ...(input.launchEnvironmentId === undefined
        ? {}
        : { environmentId: input.launchEnvironmentId, projectId }),
    })
    .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(handlers));
  return result.at(-1)?.result;
});

const isMcpFailure = Schema.is(OrchestratorMcpFailure);
const decodePeerPaneResult = Schema.decodeUnknownEffect(PeerPaneLaunchTool.successSchema);
const decodeOrdinaryLaunchResult = Schema.decodeUnknownEffect(
  ProjectToolkit.tools.t3_thread_launch.successSchema,
);

const linkedDestination = EnvironmentId.make("destination");

const linkedPanePeers = Effect.fn("test.linkedPanePeers")(function* (
  options: {
    readonly beforeAdmission?: Effect.Effect<void>;
    readonly lostConfirmedReplies?: number;
  } = {},
) {
  const trace: string[] = [];
  let lostReplies = options.lostConfirmedReplies ?? 0;
  const launched: ThreadLaunch.ThreadLaunchInput[] = [];
  const runId = RunId.make("run:linked-launch");
  const destination = paneLaunchHarness({
    runtimeModeCeiling: "full-access",
    launched,
    invocation: {
      environmentId: linkedDestination,
      thread: undefined,
      requestNamespace: "client:destination-link",
      client: {
        sessionId: "destination-link",
        label: "Source",
        access: "full-access",
        linked: true,
      },
      issuedAt: 0,
      capabilities: new Set(["orchestration"]),
    },
    readAcceptedThreadCommand: ({ commandType, commandId, threadId }) => {
      const launch = launched.find((candidate) => candidate.commandId === commandId);
      return Effect.succeed(
        launch === undefined || commandType !== "thread.create"
          ? []
          : ([
              { event: { type: "thread.created", threadId, payload: launch } },
              ...(launch.initialMessage === undefined
                ? []
                : [
                    {
                      event: {
                        type: "run.created",
                        threadId,
                        payload: { id: runId, status: "queued" },
                      },
                    },
                  ]),
            ] as unknown as ReadonlyArray<OrchestrationV2StoredEvent>),
      );
    },
    checkWorktreeBase: () =>
      Effect.sync(() => {
        trace.push("preflight");
      }),
    launch: (input) =>
      (options.beforeAdmission ?? Effect.void).pipe(
        Effect.andThen(input.admission?.check ?? Effect.void),
        Effect.mapError(
          (cause) =>
            new ThreadLaunch.ThreadLaunchError({
              operation: "create-thread",
              commandId: input.commandId,
              projectId: input.projectId,
              cause: new OrchestratorDispatchError({
                commandType: "thread.create",
                commandId: input.commandId,
                cause,
              }),
            }),
        ),
        Effect.map(() => {
          launched.push(input);
          trace.push("admitted");
          return {
            threadId: input.threadId,
            projection: {
              thread: { ...input, id: input.threadId },
              runs:
                input.initialMessage === undefined
                  ? []
                  : [
                      {
                        id: runId,
                        status: "queued",
                        userMessageId: input.initialMessage.messageId,
                      },
                    ],
            },
            resumed: false,
          } as unknown as ThreadLaunch.ThreadLaunchResult;
        }),
      ),
  });
  const toolkit = yield* ProjectToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
        Layer.provide(destination.dependencies),
      ),
    ),
  );
  const peerClient: PeerMcpClient.PeerMcpClient["Service"] = {
    call: (request) =>
      Effect.gen(function* () {
        expect(request.environmentId).toBe(linkedDestination);
        trace.push(String(request.arguments.kind ?? "ordinary"));
        // The test transport connects two toolkits directly, without a reverse link.
        const handle = toolkit.handle as unknown as (
          tool: string,
          args: unknown,
        ) => ReturnType<typeof toolkit.handle<"t3_thread_launch">>;
        const results = yield* handle(request.tool, request.arguments).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            environmentId: linkedDestination,
            thread: undefined,
            requestNamespace: "client:destination-link",
            client: {
              sessionId: "destination-link",
              label: "Source",
              access: "full-access",
              linked: true,
              narrowedTo: request.limits,
              senderThread: request.sender,
            },
            issuedAt: 0,
            capabilities: new Set(["orchestration"] as const),
          }),
          Effect.provide(destination.dependencies),
          Effect.tapError(Effect.logDebug),
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Peer toolkit failed.",
              }),
          ),
        );
        const result = results.at(-1)?.result;
        if (isMcpFailure(result)) return yield* new OrchestratorMcpFailure(result);
        if (request.arguments.kind === "confirm" && lostReplies > 0) {
          lostReplies--;
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "The confirmation reply was lost.",
          });
        }
        const decoded =
          request.tool === PeerPaneLaunchTool.name
            ? decodePeerPaneResult(result)
            : decodeOrdinaryLaunchResult(result);
        return yield* (
          decoded as Effect.Effect<typeof request.success.Type, Schema.SchemaError>
        ).pipe(
          Effect.tapError(Effect.logDebug),
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Peer returned an unexpected result.",
              }),
          ),
        );
      }),
  };
  return { trace, launched, peerClient, runId };
});

it.effect("a linked pane launch reserves the destination-issued target before admission", () =>
  Effect.gen(function* () {
    const { trace, launched, peerClient } = yield* linkedPanePeers();
    const sourceLaunches: ThreadLaunch.ThreadLaunchInput[] = [];
    const reserved: ScopedThreadRef[] = [];
    const result = yield* launchInAnotherPane({
      launched: sourceLaunches,
      workspaceStrategy: { type: "worktree", baseRef: "main", startFromOrigin: true },
      launchEnvironmentId: linkedDestination,
      peerClient,
      reserve: ({ thread }) =>
        Effect.sync(() => {
          reserved.push(thread);
          trace.push("reserve");
          return {
            check: Effect.sync(() => {
              trace.push("source-check");
            }),
            commit: Effect.sync(() => {
              trace.push("present");
            }),
            release: Effect.void,
          };
        }),
    });
    expect(result).toMatchObject({ threadId: reserved[0]?.threadId });
    expect(reserved).toEqual([
      { environmentId: linkedDestination, threadId: launched[0]?.threadId },
    ]);
    expect(sourceLaunches).toEqual([]);
    expect(trace).toEqual([
      "prepare",
      "reserve",
      "source-check",
      "confirm",
      "preflight",
      "admitted",
      "present",
    ]);
  }),
);

it.effect("a linked pane launch cancels the prepared destination on a capacity refusal", () =>
  Effect.gen(function* () {
    const { trace, launched, peerClient } = yield* linkedPanePeers();
    const result = yield* launchInAnotherPane({
      launched: [],
      launchEnvironmentId: linkedDestination,
      peerClient,
      reserve: () => Effect.fail(new OrchestratorMcpFailure(noRoom)),
    });
    expect(result).toMatchObject(noRoom);
    expect(launched).toEqual([]);
    expect(trace).toEqual(["prepare", "cancel"]);
    const retried = yield* launchInAnotherPane({
      launched: [],
      launchEnvironmentId: linkedDestination,
      peerClient,
      reserve: () =>
        Effect.succeed({ check: Effect.void, commit: Effect.void, release: Effect.void }),
    });
    expect(retried).toMatchObject({ threadId: launched[0]?.threadId });
    expect(launched).toHaveLength(1);
    expect(trace).toEqual(["prepare", "cancel", "prepare", "confirm", "admitted"]);
  }),
);

it.effect("a linked pane launch preserves the ordinary one-shot peer launch", () =>
  Effect.gen(function* () {
    const { trace, launched, peerClient } = yield* linkedPanePeers();
    const result = yield* launchInAnotherPane({
      launched: [],
      ordinary: true,
      launchEnvironmentId: linkedDestination,
      peerClient,
      reserve: () => Effect.die("An ordinary launch must not reserve a pane."),
    });
    expect(launched).toHaveLength(1);
    expect(result).toMatchObject({ threadId: launched[0]?.threadId });
    expect(launched[0]?.admission).toBeUndefined();
    expect(trace).toEqual(["ordinary", "admitted"]);
  }),
);

it.effect("a linked pane launch replays an admitted confirmation after a lost reply", () =>
  Effect.gen(function* () {
    const { trace, launched, peerClient } = yield* linkedPanePeers({
      lostConfirmedReplies: 1,
    });
    const result = yield* launchInAnotherPane({
      launched: [],
      launchEnvironmentId: linkedDestination,
      peerClient,
      reserve: () =>
        Effect.succeed({ check: Effect.void, commit: Effect.void, release: Effect.void }),
    });
    expect(result).toMatchObject({ threadId: launched[0]?.threadId });
    expect(launched).toHaveLength(1);
    expect(trace).toEqual(["prepare", "confirm", "admitted", "confirm"]);
  }),
);

it.effect("a linked pane launch recovers an accepted receipt when a retry has no room", () =>
  Effect.gen(function* () {
    const { trace, launched, peerClient, runId } = yield* linkedPanePeers({
      lostConfirmedReplies: 2,
    });
    const retry = (
      reserve: PanePlacement["Service"]["reserve"],
      overrides: { readonly launchTitle?: string; readonly peerClient?: typeof peerClient } = {},
    ) =>
      launchInAnotherPane({
        launched: [],
        launchEnvironmentId: linkedDestination,
        peerClient,
        reserve,
        ...overrides,
      });

    expect(
      yield* retry(() =>
        Effect.succeed({ check: Effect.void, commit: Effect.void, release: Effect.void }),
      ),
    ).toMatchObject({ message: expect.stringContaining("Retry with the same clientRequestId") });
    expect(launched).toHaveLength(1);

    yield* TestClock.adjust("36 seconds");
    const retried = yield* retry(() => Effect.fail(new OrchestratorMcpFailure(noRoom)));
    const [accepted] = launched;
    expect(retried).toMatchObject({
      threadId: accepted?.threadId,
      link: expect.stringContaining(accepted?.threadId ?? "missing"),
      projectId: accepted?.projectId,
      modelSelection: accepted?.modelSelection,
      runId,
      status: "queued",
      placementError: noRoom.message,
    });
    const unexpectedReserve = () => Effect.die("A conflicting retry must not reserve a pane.");
    const mismatch = {
      code: "invalid_request",
      message: expect.stringContaining("does not match"),
    };
    expect(yield* retry(unexpectedReserve, { launchTitle: "Different launch" })).toMatchObject(
      mismatch,
    );
    expect(
      yield* retry(unexpectedReserve, {
        peerClient: {
          call: (request) =>
            peerClient.call({
              ...request,
              sender: { ...request.sender!, threadId: ThreadId.make("foreign-source") },
            }),
        },
      }),
    ).toMatchObject(mismatch);
    expect(launched).toHaveLength(1);
    expect(trace.filter((step) => step === "confirm")).toHaveLength(2);
  }),
);

it.effect("a linked pane launch expires at destination admission after confirmation", () =>
  Effect.gen(function* () {
    const { trace, launched, peerClient } = yield* linkedPanePeers({
      beforeAdmission: TestClock.adjust("31 seconds").pipe(
        Effect.andThen(TestClock.setTime(11_000)),
      ),
    });
    const result = yield* launchInAnotherPane({
      launched: [],
      launchEnvironmentId: linkedDestination,
      peerClient,
      reserve: () =>
        Effect.succeed({
          check: Effect.void,
          commit: Effect.die("An expired launch must not appear in a pane."),
          release: Effect.void,
        }),
    });
    expect(result).toMatchObject({
      code: "invalid_request",
      message: "The linked pane launch offer is unavailable or expired.",
    });
    expect(launched).toEqual([]);
    expect(trace).toEqual(["prepare", "confirm", "cancel"]);
  }),
);

it.effect("a linked pane launch rejects stale, altered, and foreign offers", () =>
  Effect.gen(function* () {
    const { launched, peerClient } = yield* linkedPanePeers();
    const sender = {
      environmentId: EnvironmentId.make("source"),
      threadId: ThreadId.make("source-thread"),
      title: "Source",
    };
    const exchange = (
      args: typeof PeerPaneLaunchTool.parametersSchema.Type,
      threadId = sender.threadId,
    ) =>
      peerClient.call({
        environmentId: linkedDestination,
        tool: PeerPaneLaunchTool.name,
        arguments: args,
        limits: { runtimeMode: "full-access", interactionMode: "default" },
        sender: { ...sender, threadId },
        success: PeerPaneLaunchTool.successSchema,
      });
    const launch = {
      title: "Fix",
      clientRequestId: "retry",
      projectId: ProjectId.make("project:client-target"),
    };
    const prepared = yield* exchange({ kind: "prepare", launch });
    if (prepared.kind !== "prepared") return yield* Effect.die("The peer did not prepare.");
    expect(yield* exchange({ kind: "prepare", launch })).toEqual(prepared);
    const changed = yield* exchange({
      kind: "prepare",
      launch: { ...launch, title: "Other" },
    }).pipe(Effect.flip);
    expect(changed.code).toBe("invalid_request");
    const { id, threadId } = prepared.offer;
    const foreign = yield* exchange({ kind: "confirm", id }, ThreadId.make("another-thread")).pipe(
      Effect.flip,
    );
    expect(foreign.code).toBe("invalid_request");
    yield* exchange({ kind: "cancel", id });
    const stale = yield* exchange({ kind: "confirm", id }).pipe(Effect.flip);
    expect(stale.code).toBe("invalid_request");
    const renewed = yield* exchange({ kind: "prepare", launch });
    expect(renewed).toMatchObject({ kind: "prepared", offer: { threadId } });
    expect(renewed).not.toEqual(prepared);
    expect(launched).toEqual([]);
  }),
);

it.effect("pane placement waits for the initiating client's capacity acknowledgment", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const firstAction = yield* Deferred.make<string>();
    const acknowledge = yield* Deferred.make<void>();
    const presented = new Map<string, ScopedThreadRef>();
    const connections = new Map([
      ["provider-session-caller", "initiating-window"],
      ["provider-session:other-window", "other-window"],
    ]);
    const result = yield* launchInAnotherPane({
      launched,
      onLaunch: () => Deferred.doneUnsafe(firstAction, Effect.succeed("launch")),
      reserve: ({ anchor, providerSessionId, thread }) =>
        Effect.gen(function* () {
          expect(anchor).toEqual({
            environmentId: "environment",
            threadId: "thread:calling-thread",
          });
          const client = connections.get(providerSessionId);
          yield* Deferred.succeed(firstAction, `reserve:${client}`);
          yield* Deferred.await(acknowledge);
          return {
            check: Effect.void,
            commit: Effect.sync(() => {
              if (client !== undefined) presented.set(client, thread);
            }),
            release: Effect.void,
          };
        }),
    }).pipe(Effect.ensuring(Deferred.succeed(firstAction, "completed")), Effect.forkChild);

    expect(yield* Deferred.await(firstAction)).toBe("reserve:initiating-window");
    expect(launched).toHaveLength(0);
    yield* Deferred.succeed(acknowledge, undefined);
    expect(yield* Fiber.join(result)).toMatchObject({ threadId: launched[0]?.threadId });
    expect(launched).toHaveLength(1);
    expect(launched[0]?.initialMessage?.text).toBe("Fix the bug");
    expect([...presented]).toEqual([
      ["initiating-window", { environmentId: "environment", threadId: launched[0]?.threadId }],
    ]);
  }),
);

it.effect("pane placement rejects a client with no room before starting work", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const result = yield* launchInAnotherPane({
      launched,
      reserve: () => Effect.fail(new OrchestratorMcpFailure(noRoom)),
    });

    expect(launched).toHaveLength(0);
    expect(result).toMatchObject(noRoom);
  }),
);

it.effect("a launch replay reports prior acceptance even when the pane has no room", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const runId = RunId.make("run:original-launch");
    const replay = (accepted: boolean) =>
      launchInAnotherPane({
        launched,
        reserve: () => Effect.fail(new OrchestratorMcpFailure(noRoom)),
        readAcceptedThreadCommand: ({ commandType, commandId, threadId }) => {
          const launch = launched.find((candidate) => candidate.commandId === commandId);
          return Effect.succeed(
            accepted && launch !== undefined && commandType === "thread.create"
              ? ([
                  { event: { type: "thread.created", threadId, payload: launch } },
                  {
                    event: {
                      type: "run.created",
                      threadId,
                      payload: { id: runId, status: "queued" },
                    },
                  },
                ] as unknown as ReadonlyArray<OrchestrationV2StoredEvent>)
              : [],
          );
        },
      });
    yield* launchInAnotherPane({
      launched,
      reserve: () =>
        Effect.succeed({ check: Effect.void, commit: Effect.void, release: Effect.void }),
    });
    expect(launched).toHaveLength(1);
    expect(yield* replay(true)).toMatchObject({
      threadId: launched[0]?.threadId,
      link: expect.stringContaining(launched[0]!.threadId!),
      runId,
      placementError: noRoom.message,
    });
    expect(yield* replay(false)).toMatchObject(noRoom);
    expect(launched).toHaveLength(1);
  }),
);

it.effect("a refused scratch placement leaves scratch bootstrap unstarted", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    let bootstrapped = false;
    const result = yield* launchInAnotherPane({
      scratch: true,
      launched,
      reserve: () =>
        Effect.succeed({
          check: Effect.fail(new OrchestratorMcpFailure(noRoom)),
          commit: Effect.void,
          release: Effect.void,
        }),
      ensureScratchProject: Effect.sync(() => {
        bootstrapped = true;
        return { projectId: ProjectId.make("project:client-target") };
      }),
    });
    expect(bootstrapped).toBe(false);
    expect(launched).toHaveLength(0);
    expect(result).toMatchObject(noRoom);
  }),
);

it.effect("pane placement rechecks after ordinary launch preparation before admission", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    let connected = true;
    const disconnected = new OrchestratorMcpFailure({
      code: "invalid_request",
      placementReason: "disconnected",
      message: "Client disconnected during preparation.",
    });
    const result = yield* launchInAnotherPane({
      launched,
      reserve: () =>
        Effect.succeed({
          check: Effect.suspend(() => (connected ? Effect.void : Effect.fail(disconnected))),
          commit: Effect.void,
          release: Effect.void,
        }),
      launch: (input) =>
        Effect.gen(function* () {
          connected = false;
          yield* (input.admission?.check ?? Effect.void).pipe(
            Effect.mapError(
              (cause) =>
                new ThreadLaunch.ThreadLaunchError({
                  operation: "create-thread",
                  commandId: input.commandId,
                  projectId: input.projectId,
                  cause: new OrchestratorDispatchError({
                    commandId: input.commandId,
                    commandType: "thread.create",
                    cause,
                  }),
                }),
            ),
          );
          launched.push(input);
          return {
            threadId: input.threadId,
            projection: { thread: { ...input, id: input.threadId }, runs: [] },
            resumed: false,
          } as unknown as ThreadLaunch.ThreadLaunchResult;
        }),
    });
    expect(launched).toHaveLength(0);
    expect(result).toMatchObject({ placementReason: "disconnected" });
  }),
);

it.effect("pane placement returns the accepted link when the launch projection fails", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const result = yield* launchInAnotherPane({
      launched,
      reserve: () =>
        Effect.succeed({ check: Effect.void, commit: Effect.void, release: Effect.void }),
      launch: (input) =>
        Effect.gen(function* () {
          launched.push(input);
          input.admission?.accepted({
            ...input,
            threadId: input.threadId!,
            runId: null,
            status: null,
          });
          return yield* new ThreadLaunch.ThreadLaunchError({
            operation: "create-thread",
            commandId: input.commandId,
            projectId: input.projectId,
            cause: "Projection read failed.",
          });
        }),
    });
    expect(result).toMatchObject({
      threadId: launched[0]?.threadId,
      link: expect.stringContaining(launched[0]!.threadId!),
      launchError: expect.any(String),
    });
  }),
);

it.effect(
  "pane placement asks the linked peer about an existing target and reserves at the source",
  () =>
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const threadId = ThreadId.make("thread:peer-existing");
      const environmentId = EnvironmentId.make("remote");
      const presented = yield* Deferred.make<ScopedThreadRef>();
      const read = yield* Deferred.make<EnvironmentId>();
      const result = yield* launchInAnotherPane({
        launched,
        existingThreadId: threadId,
        existingEnvironmentId: environmentId,
        peerRead: (_scope, peer, params) =>
          Effect.gen(function* () {
            expect(params.threadId).toBe(threadId);
            yield* Deferred.succeed(read, peer);
            return {
              thread: { threadId, title: "Peer target", sidebarEligible: true },
            } as Effect.Success<ReturnType<PeerForwarding.PeerForwarding["Service"]["readThread"]>>;
          }),
        reserve: ({ thread }) =>
          Effect.succeed({
            check: Effect.void,
            release: Effect.void,
            commit: Deferred.succeed(presented, thread).pipe(Effect.asVoid),
          }),
      });
      expect(result).toMatchObject({ threadId });
      expect(yield* Deferred.poll(read)).toBeDefined();
      const publication = yield* Deferred.poll(presented);
      expect(Option.isSome(publication) && (yield* publication.value)).toEqual({
        environmentId,
        threadId,
      });
      expect(launched).toHaveLength(0);
    }),
);

it.effect("pane placement presents an existing eligible thread without launching work", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const existingThreadId = ThreadId.make("thread:existing-thread");
    const presented = yield* Deferred.make<ScopedThreadRef>();
    const result = yield* launchInAnotherPane({
      launched,
      existingThreadId,
      reserve: ({ target, thread }) => {
        expect(target).toBe("existing");
        return Effect.succeed({
          check: Effect.void,
          commit: Deferred.succeed(presented, thread).pipe(Effect.asVoid),
          release: Effect.void,
        });
      },
    });
    expect(result).toMatchObject({ threadId: existingThreadId });
    expect(launched).toHaveLength(0);
    expect(yield* Deferred.await(presented)).toEqual({
      environmentId: "environment",
      threadId: existingThreadId,
    });
  }),
);
