import { type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  PANE_PLACEMENT_COMMIT_CONFIRMATION_WINDOW_MS,
  PanePlacementQueueOverflow,
  type PanePlacementEvent,
  type PanePlacementRejection,
  type PanePlacementReply,
} from "@t3tools/contracts/panePlacement";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import type { RecordRunOrigin } from "./RunOrigin.ts";

const responseTimeoutMs = 15_000;
const maxQueuedEvents = 32;
const monotonicMillis = Clock.monotonicTimeNanos.pipe(
  Effect.map((nanos) => Number(nanos / 1_000_000n)),
);

interface Reservation {
  readonly check: Effect.Effect<void, OrchestratorMcpFailure>;
  readonly commit: Effect.Effect<void, OrchestratorMcpFailure>;
  readonly release: Effect.Effect<void>;
}

interface Connection {
  readonly socket: object;
  readonly events: Queue.Queue<PanePlacementEvent, PanePlacementQueueOverflow>;
  readonly disconnected: Deferred.Deferred<never, OrchestratorMcpFailure>;
}

interface Claim {
  readonly connection: Connection;
  readonly reserved: Deferred.Deferred<void, OrchestratorMcpFailure>;
  readonly applied: Deferred.Deferred<void, OrchestratorMcpFailure>;
  readonly checkConfirmation: Effect.Effect<void, OrchestratorMcpFailure>;
  revoked?: OrchestratorMcpFailure;
  phase: "reserve" | "commit";
  deadline: number;
}

export class PanePlacement extends Context.Service<
  PanePlacement,
  {
    readonly connect: (
      socket: object,
    ) => Stream.Stream<PanePlacementEvent, PanePlacementQueueOverflow>;
    readonly respond: (socket: object, reply: PanePlacementReply) => Effect.Effect<boolean>;
    readonly captureOrigin: (socket: object) => Effect.Effect<RecordRunOrigin>;
    readonly reserve: (input: {
      readonly anchor: ScopedThreadRef;
      readonly runId: RunId;
      readonly providerSessionId: string;
      readonly thread: ScopedThreadRef;
      readonly target: "new" | "existing";
      readonly checkRun?: Effect.Effect<void, OrchestratorMcpFailure>;
    }) => Effect.Effect<Reservation, OrchestratorMcpFailure>;
    readonly once: <A, R>(
      key: string,
      runId: RunId,
      operation: Effect.Effect<A, OrchestratorMcpFailure, R>,
    ) => Effect.Effect<A, OrchestratorMcpFailure, R>;
  }
>()("t3/panePlacement/PanePlacement") {}

const rejected = (reason: PanePlacementRejection) =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    placementReason: reason,
    message: {
      "client-unavailable": "The requesting client is unavailable for pane placement.",
      "insufficient-space": "The requesting client has no room for another pane.",
      "ineligible-thread": "The thread is not eligible to appear in a pane.",
    }[reason],
  });

const disconnected = new OrchestratorMcpFailure({
  code: "invalid_request",
  placementReason: "disconnected",
  message: "The requesting client disconnected during pane placement.",
});

const timedOut = new OrchestratorMcpFailure({
  code: "invalid_request",
  placementReason: "timed-out",
  message: "The requesting client's pane placement acknowledgment timed out.",
});

export const placementUnavailable = rejected("client-unavailable");
export const ineligiblePaneThread = rejected("ineligible-thread");

const make = Effect.gen(function* () {
  const providerSessions = yield* McpProviderSessions.McpProviderSessions;
  const connections = new Map<object, Connection>();
  const origins = new Map<RunId, { threadId: ThreadId; connection: Connection }>();
  const claims = new Map<string, Claim>();
  const requestOwners = new Map<string, RunId>();
  const requests = new Map<
    string,
    {
      readonly runId: RunId;
      readonly result: Effect.Effect<unknown, OrchestratorMcpFailure>;
    }
  >();
  let claimSequence = 0;

  const retire = Effect.fn("PanePlacement.retire")(function* (connection: Connection) {
    if (connections.get(connection.socket) === connection) connections.delete(connection.socket);
    yield* Deferred.fail(connection.disconnected, disconnected);
    for (const [runId, origin] of origins) {
      if (origin.connection === connection) origins.delete(runId);
    }
  });

  const disconnect = Effect.fn("PanePlacement.disconnect")(function* (connection: Connection) {
    yield* retire(connection);
    yield* Queue.shutdown(connection.events);
  });

  const connect = (socket: object) =>
    Stream.unwrap(
      Effect.acquireRelease(
        Effect.gen(function* () {
          const events = yield* Queue.dropping<PanePlacementEvent, PanePlacementQueueOverflow>(
            maxQueuedEvents,
          );
          const connection = {
            socket,
            events,
            disconnected: yield* Deferred.make<never, OrchestratorMcpFailure>(),
          };
          yield* Queue.offer(events, { kind: "ready" });
          const previous = connections.get(socket);
          connections.set(socket, connection);
          if (previous !== undefined) yield* disconnect(previous);
          return connection;
        }),
        disconnect,
      ).pipe(
        Effect.map(({ events }) =>
          Stream.fromQueue(events).pipe(
            Stream.filterEffect((event) => {
              if (!("expiresAt" in event)) return Effect.succeed(true);
              return monotonicMillis.pipe(
                Effect.map((now) => {
                  const claim = claims.get(event.claimId);
                  return claim !== undefined && claim.phase === event.kind && now < claim.deadline;
                }),
              );
            }),
          ),
        ),
      ),
    );

  const captureOrigin = Effect.fn("PanePlacement.captureOrigin")((socket: object) =>
    Effect.sync(() => {
      const connection = connections.get(socket);
      return (events: Parameters<RecordRunOrigin>[0]) =>
        Effect.sync(() => {
          if (connection === undefined || connections.get(socket) !== connection) return;
          for (const { event } of events) {
            if (event.type !== "run.created" || origins.has(event.payload.id)) continue;
            origins.set(event.payload.id, { threadId: event.threadId, connection });
            if (origins.size > 8192) {
              const oldest = origins.keys().next().value;
              if (oldest !== undefined) origins.delete(oldest);
            }
          }
        });
    }),
  );

  const respond = Effect.fn("PanePlacement.respond")(function* (
    socket: object,
    reply: PanePlacementReply,
  ) {
    const claim = claims.get(reply.claimId);
    if (claim === undefined || connections.get(socket) !== claim.connection) return false;
    if (reply.kind === "revoked") {
      if (claim.phase !== "reserve" || claim.revoked !== undefined) return false;
      claim.revoked = rejected(reply.reason);
      yield* Deferred.fail(claim.reserved, claim.revoked);
      return true;
    }
    const remainingMs = claim.deadline - (yield* monotonicMillis);
    if (
      remainingMs <= 0 ||
      claims.get(reply.claimId) !== claim ||
      connections.get(socket) !== claim.connection
    )
      return false;
    if (reply.kind === "confirm-commit") {
      if (
        claim.phase !== "commit" ||
        remainingMs < PANE_PLACEMENT_COMMIT_CONFIRMATION_WINDOW_MS ||
        (yield* Deferred.isDone(claim.applied))
      )
        return false;
      const validated = yield* claim.checkConfirmation.pipe(Effect.result);
      if (validated._tag === "Failure") return false;
      const now = yield* monotonicMillis;
      return (
        claims.get(reply.claimId) === claim &&
        connections.get(socket) === claim.connection &&
        claim.phase === "commit" &&
        claim.deadline - now >= PANE_PLACEMENT_COMMIT_CONFIRMATION_WINDOW_MS &&
        !(yield* Deferred.isDone(claim.applied))
      );
    }
    if (reply.kind === "rejected") {
      return yield* Deferred.fail(
        claim.phase === "reserve" ? claim.reserved : claim.applied,
        rejected(reply.reason),
      );
    }
    if (claim.phase === "reserve" && reply.kind === "reserved")
      return yield* Deferred.succeed(claim.reserved, undefined);
    if (claim.phase === "commit" && reply.kind === "applied")
      return yield* Deferred.succeed(claim.applied, undefined);
    return false;
  });

  const offerEvent = Effect.fn("PanePlacement.offerEvent")(function* (
    connection: Connection,
    event: PanePlacementEvent,
  ) {
    if (connections.get(connection.socket) !== connection) return false;
    if (yield* Queue.offer(connection.events, event)) return true;
    yield* retire(connection).pipe(
      Effect.andThen(Queue.clear(connection.events).pipe(Effect.ignore)),
      Effect.andThen(Queue.fail(connection.events, new PanePlacementQueueOverflow())),
      Effect.uninterruptible,
    );
    return false;
  });

  const waitFor = (
    connection: Connection,
    result: Deferred.Deferred<void, OrchestratorMcpFailure>,
  ) =>
    Effect.raceFirst(Deferred.await(result), Deferred.await(connection.disconnected)).pipe(
      Effect.timeoutOrElse({ duration: responseTimeoutMs, orElse: () => Effect.fail(timedOut) }),
    );

  const reserve = Effect.fn("PanePlacement.reserve")(function* (
    input: Parameters<PanePlacement["Service"]["reserve"]>[0],
  ) {
    const origin = origins.get(input.runId);
    if (origin === undefined || origin.threadId !== input.anchor.threadId)
      return yield* placementUnavailable;
    const connection = origin.connection;
    const claimId = String(++claimSequence);
    let offered = false;
    const check = Effect.gen(function* () {
      const active = yield* providerSessions.read(input.anchor.threadId);
      if (active?.providerSessionId !== input.providerSessionId) return yield* placementUnavailable;
      if (yield* Deferred.isDone(connection.disconnected)) return yield* disconnected;
      if (!claims.has(claimId)) return yield* placementUnavailable;
    });
    const claim: Claim = {
      connection,
      checkConfirmation: check.pipe(Effect.andThen(input.checkRun ?? Effect.void)),
      reserved: yield* Deferred.make<void, OrchestratorMcpFailure>(),
      applied: yield* Deferred.make<void, OrchestratorMcpFailure>(),
      phase: "reserve",
      deadline: 0,
    };
    // A resize reported after admission still permits presentation with collapsed panes.
    const checkAdmission = check.pipe(
      Effect.andThen(Effect.suspend(() => claim.revoked ?? Effect.void)),
    );
    const release = Effect.gen(function* () {
      if (claims.delete(claimId) && offered)
        yield* offerEvent(connection, { kind: "release", claimId });
    });
    const commit = Effect.gen(function* () {
      yield* check;
      claim.phase = "commit";
      claim.deadline = (yield* monotonicMillis) + responseTimeoutMs;
      const expiresAt = (yield* Clock.currentTimeMillis) + responseTimeoutMs;
      if (!(yield* offerEvent(connection, { kind: "commit", claimId, expiresAt })))
        return yield* disconnected;
      yield* waitFor(connection, claim.applied);
      claims.delete(claimId);
    });
    yield* Effect.gen(function* () {
      claims.set(claimId, claim);
      yield* check;
      offered = true;
      claim.deadline = (yield* monotonicMillis) + responseTimeoutMs;
      const expiresAt = (yield* Clock.currentTimeMillis) + responseTimeoutMs;
      if (
        !(yield* offerEvent(connection, {
          kind: "reserve",
          expiresAt,
          claimId,
          anchor: input.anchor,
          thread: input.thread,
          target: input.target,
        }))
      )
        return yield* disconnected;
      yield* waitFor(connection, claim.reserved);
      yield* checkAdmission;
    }).pipe(Effect.onError(() => release));
    return { check: checkAdmission, release, commit };
  });

  const once: PanePlacement["Service"]["once"] = (key, runId, operation) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        type Result = Effect.Success<typeof operation>;
        const existing = requests.get(key);
        const owner = existing?.runId ?? requestOwners.get(key);
        if (owner !== undefined && owner !== runId) return yield* placementUnavailable;
        requestOwners.set(key, runId);
        if (requestOwners.size > 8192) {
          const oldest = requestOwners.keys().next().value;
          if (oldest !== undefined) requestOwners.delete(oldest);
        }
        if (existing !== undefined) {
          // The tool name and request key identify a single result schema.
          return (yield* restore(existing.result)) as Result;
        }
        const result = yield* Deferred.make<Result, OrchestratorMcpFailure>();
        requests.set(key, { runId, result: Deferred.await(result) });
        yield* Deferred.complete(result, restore(operation)).pipe(
          Effect.ensuring(Effect.sync(() => requests.delete(key))),
        );
        return yield* Deferred.await(result);
      }),
    );

  return PanePlacement.of({ connect, captureOrigin, respond, reserve, once });
});

export const layer = Layer.effect(PanePlacement, make);
