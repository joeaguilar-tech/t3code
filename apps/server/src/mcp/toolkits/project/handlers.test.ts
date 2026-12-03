// @effect-diagnostics nodeBuiltinImport:off - a directory junction needs no privilege on Windows.
import * as NodeFSP from "node:fs/promises";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationV2StoredEvent,
  GitCommandError,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  RunId,
  type ServerProvider,
  type Project as ProjectRecord,
  type ModelSelection,
  type ProjectScript,
  type RuntimeMode,
  type ScopedThreadRef,
  type OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import { PanePlacement } from "../../../panePlacement/PanePlacement.ts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../../peer/PeerMcpClient.ts";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import * as DocumentText from "../../../provider/DocumentText.ts";
import {
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  OrchestratorRuntimeModeAboveCeilingError,
} from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerConfig from "../../../config.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as SourceControlProviderRegistry from "../../../sourceControl/SourceControlProviderRegistry.ts";
import * as Repositories from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ProjectHandlers from "./handlers.ts";
import { PeerPaneLaunchTool, ProjectToolkit } from "./tools.ts";

const clientLaunchHarness = (input: {
  readonly runtimeModeCeiling: RuntimeMode;
  readonly defaultRuntimeMode?: RuntimeMode;
  readonly newWorktreesStartFromOrigin?: boolean;
  readonly defaultThreadEnvMode?: "local" | "worktree";
  readonly fallbackModel?: ModelSelection;
  readonly providers?: readonly ServerProvider[];
  /** Where Settings saves a project's model; the legacy project field stays null. */
  readonly overrideModel?: ModelSelection;
  readonly overrideScripts?: readonly ProjectScript[];
  readonly launched: Array<ThreadLaunch.ThreadLaunchInput>;
  readonly callerThread?: OrchestrationV2ThreadShell;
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
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(input.providers ?? []),
      refreshWorkspaceSnapshot: () => Effect.succeed(input.providers ?? []),
    }),
    ServerSettings.layerTest({
      fallbackModelSelection: input.fallbackModel ?? null,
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
        thread: input.callerThread && {
          threadId: input.callerThread.id,
          providerSessionId: "provider-session:initiating-window",
          providerInstanceId: modelSelection.instanceId,
        },
        client: input.callerThread
          ? undefined
          : {
              sessionId: "session-1",
              label: "Claude Code",
              access: input.runtimeModeCeiling,
              hostedAppUrl: input.hostedAppUrl,
            },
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
                enabled: Effect.succeed(true),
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
  const { dependencies } = clientLaunchHarness({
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
  const destination = clientLaunchHarness({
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
      ["provider-session:initiating-window", "initiating-window"],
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

it.effect(
  "a client launches with the project's default model and mode, capped at its ceiling",
  () =>
    Effect.gen(function* () {
      const launchWith = Effect.fn("test.launchWith")(function* (
        runtimeModeCeiling: RuntimeMode,
        defaultRuntimeMode: RuntimeMode,
        params: {
          readonly title: string;
          readonly generateTitle?: boolean;
          readonly message?: string;
          readonly runtimeMode?: RuntimeMode;
          readonly targeted?: false;
          readonly overrideModel?: ModelSelection;
          readonly hostedAppUrl?: string;
          readonly refusedByCeiling?: true;
        },
      ) {
        const { targeted, overrideModel, hostedAppUrl, refusedByCeiling, ...input } = params;
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const { projectId, modelSelection, dependencies } = clientLaunchHarness({
          runtimeModeCeiling,
          defaultRuntimeMode,
          launched,
          ...(overrideModel === undefined ? {} : { overrideModel }),
          ...(hostedAppUrl === undefined ? {} : { hostedAppUrl }),
          ...(refusedByCeiling === undefined ? {} : { refusedByCeiling }),
        });
        const toolkit = yield* ProjectToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
              Layer.provide(dependencies),
            ),
          ),
        );
        const result = yield* toolkit
          .handle("t3_thread_launch", targeted === false ? input : { ...input, projectId })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
        return { result: result.at(-1)?.result, launched, projectId, modelSelection };
      });

      const belowCeiling = yield* launchWith("full-access", "approval-required", {
        title: "Fix",
        message: "Fix the bug",
      });
      expect(belowCeiling.result).toMatchObject({
        projectId: belowCeiling.projectId,
        modelSelection: belowCeiling.modelSelection,
        link: `[Fix](t3-thread://v2/environment/${belowCeiling.launched[0]?.threadId})`,
      });
      expect(belowCeiling.launched[0]?.runtimeMode).toBe("approval-required");
      expect(belowCeiling.launched[0]?.initialMessage?.senderThreadId).toBeUndefined();
      expect(belowCeiling.launched[0]?.generateTitle).toBeUndefined();
      expect(belowCeiling.launched[0]?.titleRenamed).toBe(true);

      const titled = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        generateTitle: true,
        message: "Fix the bug",
      });
      expect(titled.launched[0]).toMatchObject({ title: "Fix", generateTitle: true });
      expect(titled.launched[0]?.titleRenamed).toBeUndefined();

      for (const message of [undefined, "", " \n "]) {
        const idleTitled = yield* launchWith("full-access", "full-access", {
          title: "Fix",
          generateTitle: true,
          ...(message === undefined ? {} : { message }),
        });
        expect(idleTitled.result).toMatchObject({ code: "invalid_request" });
        expect(idleTitled.launched).toHaveLength(0);
      }

      const aboveCeiling = yield* launchWith("auto-accept-edits", "full-access", {
        title: "Fix",
        hostedAppUrl: "https://t3.example.com",
      });
      expect(aboveCeiling.launched[0]?.runtimeMode).toBe("auto-accept-edits");
      expect(aboveCeiling.result).toMatchObject({
        link: `https://t3.example.com/threads/environment/${encodeURIComponent(aboveCeiling.launched[0]?.threadId ?? "")}`,
      });

      const requested = yield* launchWith("full-access", "approval-required", {
        title: "Fix",
        runtimeMode: "auto",
      });
      expect(requested.launched[0]?.runtimeMode).toBe("auto");

      const escalated = yield* launchWith("auto-accept-edits", "auto-accept-edits", {
        title: "Fix",
        runtimeMode: "full-access",
      });
      expect(escalated.result).toMatchObject({ code: "runtime_mode_escalation_denied" });
      expect(escalated.launched).toHaveLength(0);

      const untargeted = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        targeted: false,
      });
      expect(untargeted.result).toMatchObject({ code: "target_required" });

      const overrideModel = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-settings",
      };
      const fromSettings = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        overrideModel,
      });
      expect(fromSettings.launched[0]?.modelSelection).toEqual(overrideModel);

      // An administrator's ceiling the orchestrator enforces is named, not reported as unavailable.
      const managed = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        refusedByCeiling: true,
      });
      expect(managed.result).toMatchObject({
        code: "invalid_request",
        message: "Example Corp limits threads to Supervised.",
      });
    }),
);

it.effect("a launch steps an inherited mode down to the provider's, and refuses one it lacks", () =>
  Effect.gen(function* () {
    // Pi offers no Auto; a mode a provider lacks would run as Supervised.
    const pi = ProviderInstanceId.make("pi");
    const launchPi = Effect.fn("test.launchPi")(function* (runtimeMode?: RuntimeMode) {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        providers: [
          {
            instanceId: pi,
            driver: ProviderDriverKind.make("pi"),
            enabled: true,
            installed: true,
            status: "ready",
            version: null,
            auth: { status: "authenticated" },
            checkedAt: "2026-01-01T00:00:00Z",
            models: [],
            slashCommands: [],
            skills: [],
            supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
          },
        ],
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const result = yield* toolkit
        .handle("t3_thread_launch", {
          projectId,
          title: "Fix",
          modelSelection: { instanceId: pi, model: "pi-model" },
          ...(runtimeMode === undefined ? {} : { runtimeMode }),
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      return { result: result.at(-1)?.result, launched };
    });

    const inherited = yield* launchPi();
    expect(inherited.launched[0]?.runtimeMode).toBe("auto-accept-edits");

    const requested = yield* launchPi("auto");
    expect(requested.result).toMatchObject({ code: "invalid_request" });
    expect(requested.launched).toHaveLength(0);

    const offered = yield* launchPi("approval-required");
    expect(offered.launched[0]?.runtimeMode).toBe("approval-required");
  }),
);

it.effect("a launch with a model its provider does not advertise creates no thread", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const providers: ServerProvider[] = ["claudeAgent", "codex"].map((driver) => ({
      instanceId: ProviderInstanceId.make(driver),
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00Z",
      models: [
        driver === "claudeAgent"
          ? {
              slug: "claude-opus",
              name: "Opus",
              aliases: ["opus"],
              isCustom: false,
              capabilities: null,
            }
          : { slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
      // The project folder's own provider config adds a model the machine catalog lacks.
      workspaceSnapshots:
        driver === "codex"
          ? [
              {
                cwd: "/projects/client-target",
                checkedAt: "2026-01-01T00:00:00Z",
                slashCommands: [],
                skills: [],
                models: [
                  { slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: null },
                  { slug: "folder-local", name: "Local", isCustom: false, capabilities: null },
                ],
              },
            ]
          : [],
    }));
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      providers,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchWith = (instanceId: string, model: string) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model },
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((result) => result.at(-1)?.result),
          Effect.provide(dependencies),
        );

    for (const [instanceId, model] of [
      ["claudeAgent", "claude-unadvertised"],
      ["codex", "opus"],
    ] as const) {
      expect(yield* launchWith(instanceId, model)).toMatchObject({
        code: "model_unavailable",
        message: expect.stringContaining(
          `Model ${model} is not advertised by provider ${instanceId}. Advertised models: `,
        ),
      });
    }
    expect(launched).toHaveLength(0);

    expect(yield* launchWith("claudeAgent", "Opus")).toMatchObject({
      modelSelection: { instanceId: "claudeAgent", model: "Opus" },
    });
    expect(yield* launchWith("codex", "folder-local")).toMatchObject({
      modelSelection: { instanceId: "codex", model: "folder-local" },
    });
    expect(launched).toHaveLength(2);
  }),
);

it.effect(
  "a launch rejects options its model does not declare and normalizes legacy ultracode effort",
  () =>
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const providers: ServerProvider[] = [
        {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          installed: true,
          status: "ready",
          version: null,
          auth: { status: "authenticated" },
          checkedAt: "2026-01-01T00:00:00Z",
          models: [
            {
              slug: "claude-opus-5-5",
              name: "Claude Opus 5.5",
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "effort",
                    role: "reasoning",
                    label: "Effort",
                    type: "select",
                    options: [
                      { id: "high", label: "High" },
                      { id: "xhigh", label: "Extra High" },
                    ],
                  },
                  { id: "ultracode", label: "Ultracode", type: "boolean" },
                ],
              },
            },
          ],
          slashCommands: [],
          skills: [],
        },
      ];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        providers,
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const launchWith = (options: NonNullable<ModelSelection["options"]>) =>
        toolkit
          .handle("t3_thread_launch", {
            title: "Options check",
            projectId,
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-opus-5-5",
              options,
            },
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((result) => result.at(-1)?.result),
            Effect.provide(dependencies),
          );

      expect(yield* launchWith([{ id: "thought_level", value: "high" }])).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("Unknown option thought_level"),
      });
      expect(launched).toHaveLength(0);

      yield* launchWith([{ id: "effort", value: "ultracode" }]);
      expect(launched.map((launch) => launch.modelSelection.options)).toEqual([
        [
          { id: "effort", value: "xhigh" },
          { id: "ultracode", value: true },
        ],
      ]);
    }),
);

it.effect("only a full-access client may pick the agent's own mode at launch", () =>
  Effect.gen(function* () {
    const agent = ProviderInstanceId.make("acp-agent");
    const launchAs = (runtimeModeCeiling: "approval-required" | "full-access") =>
      Effect.gen(function* () {
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const { projectId, dependencies } = clientLaunchHarness({
          runtimeModeCeiling,
          launched,
          providers: [
            {
              instanceId: agent,
              driver: ProviderDriverKind.make("acpRegistry"),
              enabled: true,
              installed: true,
              status: "ready",
              version: null,
              auth: { status: "authenticated" },
              checkedAt: "2026-01-01T00:00:00Z",
              models: [
                {
                  slug: "default",
                  name: "Default",
                  isCustom: false,
                  capabilities: {
                    optionDescriptors: [
                      {
                        id: "_t3/session-mode",
                        label: "Mode",
                        type: "select",
                        options: [
                          { id: "default", label: "Default" },
                          { id: "yolo", label: "YOLO" },
                        ],
                        currentValue: "default",
                      },
                    ],
                  },
                },
              ],
              slashCommands: [],
              skills: [],
            },
          ],
        });
        const toolkit = yield* ProjectToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
              Layer.provide(dependencies),
            ),
          ),
        );
        const result = yield* toolkit
          .handle("t3_thread_launch", {
            projectId,
            title: "Fix",
            message: "Fix the bug",
            modelSelection: {
              instanceId: agent,
              model: "default",
              options: [{ id: "_t3/session-mode", value: "yolo" }],
            },
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((collected) => collected.at(-1)?.result),
            Effect.provide(dependencies),
          );
        return { result, launched };
      });

    const supervised = yield* launchAs("approval-required");
    expect(supervised.result).toMatchObject({ code: "runtime_mode_escalation_denied" });
    expect(supervised.launched).toHaveLength(0);

    const fullAccess = yield* launchAs("full-access");
    expect(fullAccess.launched.map((launch) => launch.modelSelection.options)).toEqual([
      [{ id: "_t3/session-mode", value: "yolo" }],
    ]);
  }),
);

it.effect("a launch retried with the same clientRequestId replays the first one", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = (clientRequestId: string | undefined) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          message: "Fix the bug",
          ...(clientRequestId === undefined ? {} : { clientRequestId }),
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    yield* launch("fix-1");
    yield* launch("fix-1");
    yield* launch("fix-2");
    yield* launch(undefined);
    yield* launch(undefined);
    const ids = launched.map((input) => [input.commandId, input.threadId]);
    // The same key sends the same command and thread ids, which the launch
    // service replays instead of starting a second thread.
    expect(ids[0]).toEqual(ids[1]);
    expect(ids[0]?.[0]).toMatch(/^mcp:launch:[0-9a-f]{64}$/);
    expect(ids[2]).not.toEqual(ids[0]);
    // Without a key every launch is new.
    expect(ids[3]).not.toEqual(ids[4]);
  }),
);

it.effect("a launch key of any length or content gives a short id and never a defect", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = (clientRequestId: string) =>
      toolkit
        .handle("t3_thread_launch", { title: "Fix", projectId, clientRequestId })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    // Percent-encoding would grow this six times; scratch folders are named from the id.
    yield* launch("\u00e9".repeat(256));
    expect(launched.map((input) => input.commandId)).toEqual([
      expect.stringMatching(/^mcp:launch:[0-9a-f]{64}$/),
    ]);

    const loneSurrogate = yield* launch("key-\ud800").pipe(Effect.exit);
    expect(Exit.isFailure(loneSurrogate) && Cause.hasDies(loneSurrogate.cause)).toBe(false);
    expect(launched).toHaveLength(1);
  }),
);

it.effect("a retried launch replays after the project loses its default model", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, modelSelection, projectDefaults, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = toolkit
      .handle("t3_thread_launch", { title: "Fix", projectId, clientRequestId: "fix-1" })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    yield* launch;
    projectDefaults.model = null;
    const retried = (yield* launch).at(-1)?.result;
    expect(retried).toMatchObject({ projectId, modelSelection });
    expect(launched.map((input) => input.threadId)).toEqual([
      launched[0]?.threadId,
      launched[0]?.threadId,
    ]);
  }),
);

it.effect("a launch binds only an existing checkout that is one of the project's worktrees", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Git registers resolved paths, and a launch keeps the registered one.
    const root = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-worktree-" }),
    );
    const repo = path.join(root, "repo");
    const worktree = path.join(root, "feature");
    const outside = path.join(root, "outside");
    const alias = path.join(root, "alias");
    yield* fileSystem.makeDirectory(repo);
    yield* fileSystem.makeDirectory(outside);

    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      workspaceRoot: repo,
    });
    const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
    for (const args of [
      ["init", "-b", "main"],
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ["worktree", "add", "-b", "feature", worktree],
    ]) {
      yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
    }
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchInto = (worktreePath: string, clientRequestId?: string) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          ...(clientRequestId === undefined ? {} : { clientRequestId }),
          workspaceStrategy: { type: "existing_worktree", worktreePath },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect((yield* launchInto(worktree, "existing-checkout")).at(-1)?.result).toMatchObject({
      projectId,
    });
    expect((yield* launchInto(outside, "existing-checkout")).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });
    expect((yield* launchInto(repo)).at(-1)?.result).toMatchObject({ projectId });
    for (const elsewhere of [outside, path.join(worktree, "..", "outside"), "/"]) {
      expect((yield* launchInto(elsewhere)).at(-1)?.result).toMatchObject({
        code: "invalid_request",
      });
    }
    // The thread keeps the registered worktree path when launched through a link to it.
    yield* Effect.promise(() => NodeFSP.symlink(worktree, alias, "junction"));
    expect((yield* launchInto(alias)).at(-1)?.result).toMatchObject({ projectId });
    expect(launched.map((launch) => launch.workspaceStrategy)).toEqual([
      { type: "existing_worktree", worktreePath: worktree },
      { type: "existing_worktree", worktreePath: repo },
      { type: "existing_worktree", worktreePath: worktree },
    ]);

    yield* fileSystem.remove(worktree, { recursive: true });
    yield* fileSystem.makeDirectory(worktree);
    expect((yield* launchInto(worktree)).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a launch into a new worktree creates nothing when its base ref has no commit", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      checkWorktreeBase: ({ projectId, workspaceStrategy }) =>
        workspaceStrategy.type !== "worktree"
          ? Effect.void
          : workspaceStrategy.baseRef === "t3/renamed"
            ? Effect.fail(
                new ThreadLaunch.ThreadLaunchBaseRefError({
                  projectId,
                  projectTitle: "Client target",
                  workspaceRoot: "/projects/client-target",
                  baseRef: workspaceStrategy.baseRef,
                }),
              )
            : workspaceStrategy.branch === "feature/taken"
              ? Effect.fail(
                  new ThreadLaunch.ThreadLaunchBranchExistsError({
                    projectId,
                    projectTitle: "Client target",
                    branch: workspaceStrategy.branch,
                  }),
                )
              : Effect.void,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchFrom = (baseRef: string, branch?: string) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          workspaceStrategy: {
            type: "worktree",
            baseRef,
            ...(branch === undefined ? {} : { branch }),
            startFromOrigin: false,
          },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    const refused = (yield* launchFrom("t3/renamed")).at(-1)?.result;
    expect(refused).toMatchObject({ code: "invalid_request" });
    expect((refused as { message: string }).message).toContain(
      'Base ref "t3/renamed" does not resolve to a commit in project "Client target" (/projects/client-target). No thread was created. Pass a branch, tag, or commit that exists there',
    );
    expect((yield* launchFrom("main", "feature/taken")).at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message:
        'Branch "feature/taken" already exists in project "Client target". No thread was created. Pass a branch name that does not exist yet, or omit branch to get a generated name.',
    });
    expect(launched).toHaveLength(0);

    expect((yield* launchFrom("main")).at(-1)?.result).toMatchObject({ projectId });
    expect(launched).toHaveLength(1);
  }),
);

it.effect("a worktree launch that omits startFromOrigin follows the new-worktree setting", () =>
  Effect.gen(function* () {
    const cases = [
      { setting: true, given: undefined, expected: true },
      { setting: false, given: undefined, expected: false },
      { setting: true, given: false, expected: false },
    ];
    for (const { setting, given, expected } of cases) {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const checked: Array<ThreadLaunch.ThreadLaunchInput["workspaceStrategy"]> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        newWorktreesStartFromOrigin: setting,
        checkWorktreeBase: ({ workspaceStrategy }) =>
          Effect.sync(() => {
            checked.push(workspaceStrategy);
          }),
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      yield* toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          workspaceStrategy: {
            type: "worktree",
            baseRef: "main",
            ...(given === undefined ? {} : { startFromOrigin: given }),
          },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

      const strategy = { type: "worktree", baseRef: "main", startFromOrigin: expected };
      expect(checked).toEqual([strategy]);
      expect(launched.map((launch) => launch.workspaceStrategy)).toEqual([strategy]);
    }
  }),
);

it.effect("a launch that omits its workspace follows the new-threads-in-a-worktree default", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    for (const source of ["setting", "t3.json"] as const) {
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-env-mode-" });
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        workspaceRoot: repo,
        ...(source === "setting" ? { defaultThreadEnvMode: "worktree" as const } : {}),
      });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ]) {
        yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
      }
      if (source === "t3.json")
        yield* fileSystem.writeFileString(
          `${repo}/t3.json`,
          JSON.stringify({ defaultThreadEnvMode: "worktree" }),
        );
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      for (const workspaceStrategy of [undefined, { type: "root" as const }]) {
        yield* toolkit
          .handle("t3_thread_launch", {
            title: "Fix",
            projectId,
            ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
          })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      }

      expect(
        launched.map((launch) => launch.workspaceStrategy.type),
        source,
      ).toEqual(["worktree", "root"]);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a defaulted worktree launch stays shared only when Git says HEAD has no commit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const commitArgs = ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty"];
    for (const [checkout, expected] of [
      ["not a repository", "root"],
      ["no commit yet", "root"],
      ["branch tip object missing", "worktree"],
      ["git refuses the repository", "refused"],
    ] as const) {
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-head-" });
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        workspaceRoot: repo,
        defaultThreadEnvMode: "worktree",
      });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
      if (checkout !== "not a repository")
        yield* git.execute({
          operation: "test.setupRepo",
          cwd: repo,
          args: ["init", "-b", "main"],
        });
      if (checkout === "branch tip object missing")
        yield* fileSystem.writeFileString(`${repo}/.git/refs/heads/main`, `${"1".repeat(40)}\n`);
      if (checkout === "git refuses the repository") {
        yield* git.execute({
          operation: "test.setupRepo",
          cwd: repo,
          args: [...commitArgs, "-m", "init"],
        });
        // Git quotes the broken file's path in its refusal; that path must not read as "not a repository".
        yield* fileSystem.writeFileString(`${repo}/not a git repository`, "[core\n");
        yield* fileSystem.writeFileString(
          `${repo}/.git/config`,
          `[include]\n\tpath = ${repo}/not a git repository\n`,
        );
      }
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const result = (yield* toolkit
        .handle("t3_thread_launch", { title: "Fix", projectId })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies))).at(-1)?.result;

      if (expected === "refused") {
        expect(result, checkout).toMatchObject({ code: "orchestration_error" });
        expect(launched, checkout).toHaveLength(0);
      } else {
        expect(
          launched.map((launch) => launch.workspaceStrategy.type),
          checkout,
        ).toEqual([expected]);
      }
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a launch into a new worktree creates nothing when its branch collides", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      checkWorktreeBase: ({ projectId, workspaceStrategy }) =>
        Effect.fail(
          new ThreadLaunch.ThreadLaunchBranchConflictError({
            projectId,
            projectTitle: "Client target",
            branch: workspaceStrategy.branch ?? "",
            conflictingBranch: "werkstatt",
          }),
        ),
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const refused = (yield* toolkit
      .handle("t3_thread_launch", {
        title: "Fix",
        projectId,
        workspaceStrategy: { type: "worktree", baseRef: "main", branch: "werkstatt/baseline" },
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies))).at(-1)?.result;

    expect(refused).toMatchObject({
      code: "invalid_request",
      message:
        'Branch "werkstatt/baseline" cannot be created in project "Client target": branch "werkstatt" exists. No thread was created. Use a name that does not nest under or contain an existing branch, such as "werkstatt-baseline".',
    });
    expect(launched).toHaveLength(0);
  }),
);

it.effect("a launch into an unknown project says the project was not found", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { modelSelection, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    for (const workspaceStrategy of [
      undefined,
      { type: "worktree", baseRef: "main", startFromOrigin: false } as const,
    ]) {
      const result = yield* toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          message: "Fix the bug",
          projectId: ProjectId.make("current"),
          modelSelection,
          ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      expect(result.at(-1)?.result).toMatchObject({
        code: "invalid_request",
        message: "The project was not found.",
      });
    }
    expect(launched).toHaveLength(0);
  }),
);

it.effect("a retried worktree launch replays after its base ref is gone", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const base = { exists: true };
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      checkWorktreeBase: ({ projectId, workspaceStrategy }) =>
        base.exists || workspaceStrategy.type !== "worktree"
          ? Effect.void
          : Effect.fail(
              new ThreadLaunch.ThreadLaunchBaseRefError({
                projectId,
                projectTitle: "Client target",
                workspaceRoot: "/projects/client-target",
                baseRef: workspaceStrategy.baseRef,
              }),
            ),
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = toolkit
      .handle("t3_thread_launch", {
        title: "Fix",
        projectId,
        clientRequestId: "fix-worktree",
        workspaceStrategy: { type: "worktree", baseRef: "feature", startFromOrigin: false },
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    yield* launch;
    base.exists = false;
    expect((yield* launch).at(-1)?.result).toMatchObject({ projectId });
    expect(launched.map((input) => input.threadId)).toEqual([
      launched[0]?.threadId,
      launched[0]?.threadId,
    ]);
  }),
);

it.effect("a client launches with the fallback for an exhausted default", () =>
  Effect.gen(function* () {
    const launched: ThreadLaunch.ThreadLaunchInput[] = [];
    const fallbackModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
    const providers: ServerProvider[] = ["claudeAgent", "codex"].map((driver) => ({
      instanceId: ProviderInstanceId.make(driver),
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00Z",
      models: [],
      slashCommands: [],
      skills: [],
      ...(driver === "claudeAgent"
        ? {
            usageLimits: {
              checkedAt: "2026-01-01T00:00:00Z",
              windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 100 }],
            },
          }
        : {}),
    }));
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched,
      fallbackModel,
      providers,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const result = yield* toolkit
      .handle("t3_thread_launch", {
        projectId,
        title: "Fallback",
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(result.at(-1)?.result).toMatchObject({
      modelSelection: fallbackModel,
    });
    expect(launched[0]?.modelSelection).toEqual(fallbackModel);
  }),
);

it.effect("creating a project through MCP refuses a model default instead of dropping it", () =>
  Effect.gen(function* () {
    const harness = clientLaunchHarness({ runtimeModeCeiling: "full-access", launched: [] });
    const dependencies = Layer.merge(
      harness.dependencies,
      Layer.mock(Project.ProjectService)({
        create: () => Effect.die("the project was created without its model default"),
      }),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );

    const refused = yield* toolkit
      .handle("t3_project_create", {
        title: "client-target",
        workspaceRoot: "/projects/client-target",
        defaultModelSelection: harness.modelSelection,
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(refused.at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("t3_project_update"),
    });
  }),
);

it.effect("an agent's clone is not cut off while git is still transferring", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-clone-" });
    const destinationPath = path.join(parent, "repo");
    const started = yield* Deferred.make<void>();
    const transferred = yield* Deferred.make<void>();
    const { dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched: [],
    });
    const repositories = Repositories.layer.pipe(
      Layer.provide(
        Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
          resolveLink: () => undefined,
        }),
      ),
      Layer.provide(
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          invalidateRefs: () => Effect.void,
          // Like the real driver, the clone fails once it outlives the deadline it was given.
          execute: (input) =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(transferred)),
              Effect.as({
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              }),
              Effect.timeoutOrElse({
                duration: input.timeoutMs ?? Infinity,
                orElse: () =>
                  Effect.fail(
                    new GitCommandError({
                      operation: input.operation,
                      command: "git",
                      cwd: input.cwd,
                      detail: "Git command timed out.",
                    }),
                  ),
              }),
            ),
        }),
      ),
      Layer.provideMerge(dependencies),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(repositories)),
      ),
    );

    const clone = yield* toolkit
      .handle("t3_project_clone", { remoteUrl: "https://example.test/repo.git", destinationPath })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(repositories), Effect.forkChild);
    yield* Deferred.await(started);
    // A large repository over a slow link; agents' MCP calls get a far longer budget.
    yield* TestClock.adjust("10 minutes");
    yield* Deferred.succeed(transferred, undefined);

    expect((yield* Fiber.join(clone)).at(-1)?.result).toMatchObject({ cwd: destinationPath });
  }).pipe(Effect.provide(NodeServices.layer)),
);

const deletedProject = (id: ProjectId) => ({
  id,
  title: "client-target",
  workspaceRoot: "/projects/client-target",
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  autoPull: false,
  projectIcon: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: "2026-01-01T00:00:00.000Z",
});

it.effect("deleting a project through MCP also discards its clone record", () =>
  Effect.gen(function* () {
    const discarded: Array<ProjectId> = [];
    const harness = clientLaunchHarness({ runtimeModeCeiling: "full-access", launched: [] });
    const dependencies = Layer.merge(
      harness.dependencies,
      Layer.mergeAll(
        Layer.mock(Project.ProjectService)({
          delete: (input) => Effect.succeed(deletedProject(input.projectId)),
        }),
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({
          discard: (projectId) => Effect.sync(() => void discarded.push(projectId)),
        }),
      ),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );

    yield* toolkit
      .handle("t3_project_delete", { projectId: harness.projectId })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(discarded).toEqual([harness.projectId]);
  }),
);

it.effect("an agent cannot delete the built-in scratch project, even with force", () =>
  Effect.gen(function* () {
    const deleted: Array<ProjectId> = [];
    const harness = clientLaunchHarness({ runtimeModeCeiling: "full-access", launched: [] });
    const dependencies = Layer.merge(
      harness.dependencies,
      Layer.mergeAll(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: (projectId) => Effect.succeed(projectId === harness.projectId),
        }),
        Layer.mock(Project.ProjectService)({
          delete: (input) =>
            Effect.sync(() => {
              deleted.push(input.projectId);
              return deletedProject(input.projectId);
            }),
        }),
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ discard: () => Effect.void }),
      ),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );

    const refused = yield* toolkit
      .handle("t3_project_delete", { projectId: harness.projectId, force: true })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(deleted).toEqual([]);
    expect(refused.at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: expect.stringMatching(/scratch|no project/i),
    });
  }),
);

it.effect("reading a project shows the default model and actions saved in Settings", () =>
  Effect.gen(function* () {
    const overrideModel = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-sonnet",
    };
    const overrideScripts = [
      { id: "test", name: "Test", command: "pnpm test", icon: "test", runOnWorktreeCreate: false },
    ] satisfies ProjectScript[];
    const harness = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      overrideModel,
      overrideScripts,
      launched: [],
    });
    const dependencies = Layer.merge(
      harness.dependencies,
      Layer.mock(Project.ProjectService)({
        getById: (projectId) =>
          Effect.succeedSome({
            id: projectId,
            title: "Client target",
            workspaceRoot: "/projects/client-target",
            defaultModelSelection: null,
            scripts: [
              {
                id: "stale",
                name: "Stale",
                command: "true",
                icon: "play",
                runOnWorktreeCreate: false,
              },
            ],
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            deletedAt: null,
          }),
      }),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );

    const read = yield* toolkit
      .handle("t3_project_read", { projectId: harness.projectId })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(read.at(-1)?.result).toMatchObject({
      defaultModelSelection: overrideModel,
      scripts: overrideScripts,
    });
  }),
);

it.effect("a project update or create that is refused tells the agent why", () =>
  Effect.gen(function* () {
    const harness = clientLaunchHarness({ runtimeModeCeiling: "full-access", launched: [] });
    const detail = "Project monograms must contain at most two characters.";
    const dependencies = Layer.merge(
      harness.dependencies,
      Layer.mock(Project.ProjectService)({
        update: (input) =>
          Effect.fail(new Project.ProjectInvalidError({ projectId: input.projectId, detail })),
      }),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );

    const refused = yield* toolkit
      .handle("t3_project_update", {
        projectId: harness.projectId,
        projectIcon: { kind: "monogram", text: "ABC", color: "blue" },
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(refused.at(-1)?.result).toMatchObject({ code: "invalid_request", message: detail });

    // A project started from its title has no folder yet for tracked folders to be checked against.
    const dropped = yield* toolkit
      .handle("t3_project_create", {
        title: "Wrapper",
        trackedFolders: [{ path: "/repos/api", name: "api" }],
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(dropped.at(-1)?.result).toMatchObject({ code: "invalid_request" });
  }),
);
