import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { type ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ServerProvider } from "@t3tools/contracts/server";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { checkDispatchAdmission } from "../orchestration-v2/DispatchAdmission.ts";
import {
  OrchestratorDispatchError,
  OrchestratorProjectionError,
} from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { PanePlacement } from "../panePlacement/PanePlacement.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const EPOCH = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

const defaultEnvDescriptor: ExecutionEnvironmentDescriptor = {
  environmentId: EnvironmentId.make("environment:mcp-service-test"),
  label: "MCP Test",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.0-test",
  capabilities: {
    repositoryIdentity: true,
    mcpModeLimitHeader: true,
    linkFence: true,
  },
};

const makeStubAdapter = (
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind = ProviderDriverKind.make("codex"),
): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed in this test."),
});

const makeThreadProjection = (
  id: ThreadId,
  overrides: Partial<Omit<OrchestrationV2ThreadProjection, "thread">> & {
    readonly thread?: Partial<OrchestrationV2ThreadProjection["thread"]>;
  } = {},
): OrchestrationV2ThreadProjection => {
  const base = idleThreadProjection(liveThreadShell(id));
  const { thread: threadOverrides, ...rest } = overrides;
  return {
    ...base,
    ...rest,
    thread: { ...base.thread, ...threadOverrides },
  };
};

const makeRun = (
  overrides: Partial<OrchestrationV2Run> & {
    readonly id: RunId;
    readonly threadId: ThreadId;
  },
): OrchestrationV2Run => ({
  ordinal: 1,
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  providerThreadId: null,
  userMessageId: MessageId.make(`message:${overrides.id}`),
  rootNodeId: null,
  activeAttemptId: null,
  status: "running",
  requestedAt: EPOCH,
  startedAt: null,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});

const layerMcpSupportBase = McpToolkitSupport.makeMcpTestBaseLayer({
  prefix: "t3-mcp-service-panes-",
  name: "mcp-service-panes",
  environmentDescriptor: defaultEnvDescriptor,
});

it.layer(layerMcpSupportBase)("OrchestratorMcpService pane placement", (it) => {
  const parentThreadId = ThreadId.make("thread:mcp-providers-parent");
  const childThreadId = ThreadId.make("thread:mcp-providers-child");
  const parentRunId = RunId.make("run:mcp-providers-parent");
  const parentNodeId = NodeId.make("node:mcp-providers-root");
  const projectId = ProjectId.make("project:mcp-providers");
  const codexInstanceId = ProviderInstanceId.make("codex");

  const scope: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:mcp-providers"),
    requestNamespace: "provider-session:mcp-providers",
    thread: {
      threadId: parentThreadId,
      providerSessionId: "provider-session:mcp-providers",
      providerInstanceId: codexInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };

  const providerSnapshot = (input: {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly model?: string;
  }): ServerProvider => ({
    instanceId: input.instanceId,
    driver: input.driver,
    enabled: true,
    installed: true,
    version: "test",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-09-13T00:00:00.000Z",
    models:
      input.model === undefined
        ? []
        : [{ slug: input.model, name: input.model, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  });

  const parentProjection = (
    subagents: ReadonlyArray<OrchestrationV2Subagent>,
    modelSelection: ModelSelection = { instanceId: codexInstanceId, model: "gpt-5.4" },
  ): OrchestrationV2ThreadProjection =>
    makeThreadProjection(parentThreadId, {
      thread: {
        projectId,
        title: "MCP parent",
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
      },
      runs: [
        makeRun({
          id: parentRunId,
          threadId: parentThreadId,
          ordinal: 1,
          status: "running",
          rootNodeId: parentNodeId,
          providerInstanceId: codexInstanceId,
          modelSelection,
        }),
      ],
      subagents,
    });

  const childProjection = makeThreadProjection(childThreadId, {
    thread: { title: "Child" },
  });

  const providerRegistryLayer = (providers: ReadonlyArray<ServerProvider>) =>
    ProviderRegistryMock.layer(providers);
  const adapterRegistryLayer = (instanceIds: ReadonlyArray<ProviderInstanceId>) =>
    ProviderAdapterRegistry.layerFromAdapters(instanceIds.map((id) => makeStubAdapter(id)));
  const layerOrchestratorService = OrchestratorMcpService.layer.pipe(
    Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
  );

  it.effect("pane batch retains accepted links when a later reservation disappears", () =>
    Effect.gen(function* () {
      const parent = parentProjection([]);
      const shell = {
        ...parent.thread,
        activeRunId: parentRunId,
        providerInstanceId: codexInstanceId,
        archivedAt: null,
        deletedAt: null,
      } as OrchestrationV2ThreadShell;
      const admitted: ThreadId[] = [];
      let connected = true;
      const disconnected = new OrchestratorMcpFailure({
        code: "invalid_request",
        placementReason: "disconnected",
        message: "Pane disconnected.",
      });
      const dependency = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          hasAcceptedReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          getThreadShell: (id) => Effect.succeed(id === parentThreadId ? shell : null),
          getThreadRecords: (id) =>
            id === parentThreadId
              ? Effect.succeed(parent)
              : Effect.fail(
                  new OrchestratorProjectionError({
                    threadId: id,
                    cause: "Projection unavailable.",
                  }),
                ),
          dispatch: (command) =>
            checkDispatchAdmission(command.commandId).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause,
                  }),
              ),
              Effect.andThen(
                Effect.sync(() => {
                  if (command.type === "thread.create") {
                    admitted.push(command.threadId);
                    connected = false;
                  }
                  return { sequence: 1, storedEvents: [] };
                }),
              ),
            ),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        Layer.mock(PanePlacement)({
          reserve: () =>
            Effect.succeed({
              check: Effect.suspend(() => (connected ? Effect.void : Effect.fail(disconnected))),
              release: Effect.void,
              commit: Effect.fail(disconnected),
            }),
          once: (_key, _run, operation) => operation,
        }),
      );
      const result = yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service
          .createThreads(scope, {
            threads: [{ title: "First" }, { title: "Second" }],
            placement: "another_pane",
            clientRequestId: "partial-pane-batch",
          })
          .pipe(Effect.result);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependency))));
      assert.lengthOf(admitted, 1);
      assert.match(String(admitted[0]), /mcp/);
      assert.strictEqual(result._tag, "Success");
      if (result._tag === "Failure") return;
      assert.deepInclude(result.success, {
        unaccepted: [{ index: 1, message: "Pane disconnected." }],
      });
      assert.include(result.success.threads[0], {
        threadId: admitted[0]!,
        placementError: "Pane disconnected.",
      });
      assert.isString(result.success.threads[0]?.launchError);
    }),
  );

  it.effect.each(["insufficient room", "room available"] as const)(
    "pane batch recovers the original launch identities with %s on replay",
    (capacity) =>
      Effect.gen(function* () {
        const parent = parentProjection([]);
        const shell = {
          ...liveThreadShell(parentThreadId),
          ...parent.thread,
          activeRunId: parentRunId,
          providerInstanceId: codexInstanceId,
        };
        const originalRun = RunId.make("run:original");
        const laterRun = {
          ...parent.runs[0]!,
          id: RunId.make("run:later"),
          status: "running" as const,
        };
        const events = new Map<CommandId, ReadonlyArray<OrchestrationV2StoredEvent>>();
        const projections = new Map<ThreadId, OrchestrationV2ThreadProjection>();
        let retrying = false;
        const noRoom = new OrchestratorMcpFailure({
          code: "invalid_request",
          placementReason: "insufficient-space",
          message: "No room.",
        });
        const dependency = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: (id) => Effect.sync(() => events.has(id)),
            hasAcceptedReceipt: (id) => Effect.sync(() => events.has(id)),
            readAcceptedThreadCommand: ({ commandId, threadId }) =>
              Effect.sync(() =>
                (events.get(commandId) ?? []).filter(({ event }) => event.threadId === threadId),
              ),
            assertProviderInstanceEnabled: () => Effect.void,
            getThreadShell: (id) =>
              Effect.succeed(
                id === parentThreadId
                  ? shell
                  : ((projections.get(id)?.thread as OrchestrationV2ThreadShell) ?? null),
              ),
            getThreadRecords: (id) =>
              Effect.succeed(id === parentThreadId ? parent : projections.get(id)!),
            dispatch: (command) =>
              Effect.gen(function* () {
                const stored = events.get(command.commandId);
                if (stored !== undefined)
                  return { sequence: 1, storedEvents: stored, replayed: true };
                yield* checkDispatchAdmission(command.commandId).pipe(
                  Effect.mapError(
                    (cause) =>
                      new OrchestratorDispatchError({
                        commandId: command.commandId,
                        commandType: command.type,
                        cause,
                      }),
                  ),
                );
                if (command.type !== "thread.create") return { sequence: 1, storedEvents: [] };
                const { threadId } = command;
                const thread = { ...liveThreadShell(threadId), ...command, id: threadId };
                const run = { ...laterRun, id: originalRun, status: "queued" as const };
                projections.set(threadId, {
                  ...childProjection,
                  thread,
                  runs: command.initialMessage === undefined ? [] : [run],
                } as unknown as OrchestrationV2ThreadProjection);
                const storedEvents = [
                  { event: { type: "thread.created", threadId, payload: thread } },
                  ...(command.initialMessage === undefined
                    ? []
                    : [{ event: { type: "run.created", threadId, payload: run } }]),
                ] as unknown as ReadonlyArray<OrchestrationV2StoredEvent>;
                events.set(command.commandId, storedEvents);
                return { sequence: 1, storedEvents };
              }),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          Layer.mock(PanePlacement)({
            reserve: ({ target }) =>
              Effect.suspend(() => {
                if (retrying && capacity === "insufficient room" && target === "new")
                  return Effect.fail(noRoom);
                const isFresh = target === "new";
                return Effect.succeed({
                  check: Effect.suspend(() =>
                    !retrying && isFresh && projections.size >= 2
                      ? Effect.fail(noRoom)
                      : Effect.void,
                  ),
                  release: Effect.void,
                  commit: Effect.void,
                });
              }),
            once: (_key, _run, operation) => operation,
          }),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const request = {
            threads: [{ title: "First", prompt: "Start" }, { title: "Second" }, { title: "Third" }],
            placement: "another_pane",
            clientRequestId: "replayed-pane-batch",
          } as const;
          const initial = yield* service.createThreads(scope, request);
          assert.lengthOf(initial.threads, 2);
          assert.lengthOf(initial.unaccepted ?? [], 1);
          for (const [id, projection] of projections) {
            projections.set(id, {
              ...projection,
              runs: [
                ...projection.runs.map((run) => ({ ...run, status: "completed" as const })),
                laterRun,
              ],
            });
          }
          retrying = true;
          const replay = yield* service.createThreads(scope, request);
          assert.include(replay.threads[0], {
            threadId: initial.threads[0]!.threadId,
            runId: originalRun,
            status: "completed",
          });
          assert.include(replay.threads[1], {
            threadId: initial.threads[1]!.threadId,
            runId: null,
            status: "idle",
          });
          if (capacity === "insufficient room") {
            assert.lengthOf(projections, 2);
            assert.deepEqual(replay.unaccepted, [{ index: 2, message: "No room." }]);
            assert.include(replay.threads[0], { placementError: "No room." });
            assert.include(replay.threads[1], { placementError: "No room." });
          } else {
            assert.lengthOf(projections, 3);
          }
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependency))));
      }),
  );
});
