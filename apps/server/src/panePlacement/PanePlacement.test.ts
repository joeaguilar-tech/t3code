import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import * as PanePlacement from "./PanePlacement.ts";

const anchor = { environmentId: EnvironmentId.make("host"), threadId: ThreadId.make("anchor") };
const thread = { ...anchor, threadId: ThreadId.make("target") };
const runId = RunId.make("run");
const broker = PanePlacement.layer.pipe(
  Layer.provide(
    Layer.mock(McpProviderSessions.McpProviderSessions)({
      read: () =>
        Effect.succeed({
          ...anchor,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerSessionId: "provider",
          endpoint: "http://app.test/mcp",
          authorizationHeader: "Bearer fixture",
          browserToolsAvailable: false,
        }),
    }),
  ),
);

const acceptedRun = [
  {
    event: { type: "run.created", threadId: anchor.threadId, payload: { id: runId } },
  },
] as unknown as ReadonlyArray<OrchestrationV2StoredEvent>;

it.effect("only the socket bound to the accepted run can approve or apply a claim", () =>
  Effect.gen(function* () {
    const service = yield* PanePlacement.PanePlacement;
    const owner = {};
    const other = {};
    const next = yield* Stream.toPull(service.connect(owner));
    const nextOther = yield* Stream.toPull(service.connect(other));
    yield* nextOther;
    const unexpectedEvent = yield* nextOther.pipe(Effect.forkChild({ startImmediately: true }));
    const ready = yield* next;
    expect(ready[0]?.kind).toBe("ready");
    yield* (yield* service.captureOrigin(owner))(acceptedRun);
    yield* (yield* service.captureOrigin(other))(acceptedRun);
    const expiredCredential = yield* service
      .reserve({
        anchor,
        thread,
        runId,
        providerSessionId: "stale-provider",
        target: "new",
      })
      .pipe(Effect.flip);
    expect(expiredCredential.placementReason).toBe("client-unavailable");
    const reservation = yield* service
      .reserve({ anchor, thread, runId, providerSessionId: "provider", target: "new" })
      .pipe(Effect.forkChild);
    const [offer] = yield* next;
    if (offer.kind !== "reserve") return yield* Effect.die("expected a reserve offer");
    expect(offer).toMatchObject({ expiresAt: 15_000 });
    const reply = { claimId: offer.claimId, kind: "reserved" } as const;
    expect(yield* service.respond(other, reply)).toBe(false);
    expect(yield* service.respond(owner, reply)).toBe(true);
    const lease = yield* Fiber.join(reservation);
    const commit = yield* lease.commit.pipe(Effect.forkChild);
    const [event] = yield* next;
    expect(event).toMatchObject({ kind: "commit", claimId: offer.claimId, expiresAt: 15_000 });
    expect(yield* service.respond(other, { kind: "confirm-commit", claimId: offer.claimId })).toBe(
      false,
    );
    expect(yield* service.respond(owner, { kind: "confirm-commit", claimId: offer.claimId })).toBe(
      true,
    );
    expect(yield* service.respond(other, { kind: "applied", claimId: offer.claimId })).toBe(false);
    expect(yield* service.respond(owner, { kind: "applied", claimId: offer.claimId })).toBe(true);
    yield* Fiber.join(commit);
    expect(unexpectedEvent.pollUnsafe()).toBeUndefined();
  }).pipe(Effect.scoped, Effect.provide(broker)),
);

it.effect.each(["client-unavailable", "insufficient-space"] as const)(
  "refuses admission after the owning client revokes for %s",
  (reason) =>
    Effect.gen(function* () {
      const service = yield* PanePlacement.PanePlacement;
      const owner = {};
      const next = yield* Stream.toPull(service.connect(owner));
      yield* next;
      yield* (yield* service.captureOrigin(owner))(acceptedRun);
      const reservation = yield* service
        .reserve({ anchor, thread, runId, providerSessionId: "provider", target: "new" })
        .pipe(Effect.forkChild);
      const [offer] = yield* next;
      if (offer.kind !== "reserve") return yield* Effect.die("expected a reserve offer");
      yield* service.respond(owner, { kind: "reserved", claimId: offer.claimId });
      const lease = yield* Fiber.join(reservation);
      const revoke = { kind: "revoked", claimId: offer.claimId, reason } as const;
      expect(yield* service.respond({}, revoke)).toBe(false);
      yield* lease.check;
      expect(yield* service.respond(owner, revoke)).toBe(true);
      expect(yield* Effect.result(lease.check)).toMatchObject({
        _tag: "Failure",
        failure: { placementReason: reason },
      });

      if (reason === "insufficient-space") {
        // The admission gate may already have passed when a resize reaches the broker.
        const commit = yield* lease.commit.pipe(Effect.forkChild);
        expect((yield* next)[0]).toMatchObject({ kind: "commit", claimId: offer.claimId });
        expect(
          yield* service.respond(owner, { kind: "confirm-commit", claimId: offer.claimId }),
        ).toBe(true);
        yield* service.respond(owner, { kind: "applied", claimId: offer.claimId });
        yield* Fiber.join(commit);
      } else {
        yield* lease.release;
      }
    }).pipe(Effect.scoped, Effect.provide(broker)),
);

it.effect("a timed out claim releases its slot and cannot approve a subsequent attempt", () =>
  Effect.gen(function* () {
    const service = yield* PanePlacement.PanePlacement;
    const owner = {};
    const next = yield* Stream.toPull(service.connect(owner));
    yield* next;
    yield* (yield* service.captureOrigin(owner))(acceptedRun);
    const request = {
      anchor,
      thread,
      runId,
      providerSessionId: "provider",
      target: "existing",
    } as const;
    const first = yield* service.reserve(request).pipe(Effect.flip, Effect.forkChild);
    const [offer] = yield* next;
    if (offer.kind !== "reserve") return yield* Effect.die("expected a reserve offer");
    yield* TestClock.adjust("15 seconds");
    expect(yield* Fiber.join(first)).toMatchObject({
      placementReason: "timed-out",
    });
    expect((yield* next)[0]).toMatchObject({ kind: "release", claimId: offer.claimId });
    const retry = yield* service.reserve(request).pipe(Effect.forkChild);
    const [retried] = yield* next;
    if (retried.kind !== "reserve") return yield* Effect.die("expected a reserve offer");
    expect(retried.claimId).not.toBe(offer.claimId);
    expect(yield* service.respond(owner, { kind: "reserved", claimId: offer.claimId })).toBe(false);
    expect(yield* service.respond(owner, { kind: "reserved", claimId: retried.claimId })).toBe(
      true,
    );
    yield* (yield* Fiber.join(retry)).release;
  }).pipe(Effect.scoped, Effect.provide(broker)),
);

it.effect("commit confirmation requires enough time for the client to receive the response", () =>
  Effect.gen(function* () {
    const service = yield* PanePlacement.PanePlacement;
    const owner = {};
    const next = yield* Stream.toPull(service.connect(owner));
    yield* next;
    yield* (yield* service.captureOrigin(owner))(acceptedRun);
    const request = {
      anchor,
      thread,
      runId,
      providerSessionId: "provider",
      target: "new",
    } as const;
    const reservation = yield* service.reserve(request).pipe(Effect.forkChild);
    const [offer] = yield* next;
    if (offer.kind !== "reserve") return yield* Effect.die("expected a reserve offer");
    yield* service.respond(owner, { kind: "reserved", claimId: offer.claimId });
    const lease = yield* Fiber.join(reservation);
    yield* TestClock.adjust("2 seconds");
    const commit = yield* lease.commit.pipe(Effect.flip, Effect.forkChild);
    expect((yield* next)[0]).toMatchObject({ kind: "commit", expiresAt: 17_000 });
    yield* TestClock.adjust("14 seconds");
    yield* TestClock.setTime(6_000);
    expect(yield* service.respond(owner, { kind: "confirm-commit", claimId: offer.claimId })).toBe(
      false,
    );
    yield* TestClock.setTime(17_000);
    expect((yield* Fiber.join(commit)).placementReason).toBe("timed-out");
    yield* lease.release;
  }).pipe(Effect.scoped, Effect.provide(broker)),
);

it.effect.each(["superseded", "deadline elapsed"] as const)(
  "commit confirmation refuses when the run is %s during validation",
  (reason) =>
    Effect.gen(function* () {
      const service = yield* PanePlacement.PanePlacement;
      const owner = {};
      const next = yield* Stream.toPull(service.connect(owner));
      yield* next;
      yield* (yield* service.captureOrigin(owner))(acceptedRun);
      let active = true;
      let confirming = false;
      const checkRun = Effect.suspend(() =>
        !active
          ? Effect.fail(PanePlacement.placementUnavailable)
          : confirming && reason === "deadline elapsed"
            ? TestClock.adjust("14 seconds")
            : Effect.void,
      );
      const request = {
        anchor,
        thread,
        runId,
        providerSessionId: "provider",
        target: "existing",
        checkRun,
      } as const;
      const reservation = yield* service.reserve(request).pipe(Effect.forkChild);
      const [offer] = yield* next;
      if (offer.kind !== "reserve") return yield* Effect.die("expected a reserve offer");
      yield* service.respond(owner, { kind: "reserved", claimId: offer.claimId });
      const lease = yield* Fiber.join(reservation);
      const commit = yield* lease.commit.pipe(Effect.flip, Effect.forkChild);
      expect((yield* next)[0]).toMatchObject({ kind: "commit" });
      active = reason !== "superseded";
      confirming = true;
      expect(
        yield* service.respond(owner, { kind: "confirm-commit", claimId: offer.claimId }),
      ).toBe(false);
      yield* TestClock.adjust("15 seconds");
      expect(yield* Fiber.join(commit)).toBeInstanceOf(OrchestratorMcpFailure);
      yield* lease.release;
    }).pipe(Effect.scoped, Effect.provide(broker)),
);

it.effect("disconnect fails an outstanding claim and a replacement cannot inherit the run", () =>
  Effect.gen(function* () {
    const service = yield* PanePlacement.PanePlacement;
    const owner = {};
    const scope = yield* Scope.make();
    const next = yield* Stream.toPull(service.connect(owner)).pipe(Scope.provide(scope));
    yield* next;
    yield* (yield* service.captureOrigin(owner))(acceptedRun);
    const request = {
      anchor,
      thread,
      runId,
      providerSessionId: "provider",
      target: "new",
    } as const;
    const claim = yield* service.reserve(request).pipe(Effect.flip, Effect.forkChild);
    const [offer] = yield* next;
    if (offer.kind !== "reserve") return yield* Effect.die("expected a reserve offer");
    yield* Scope.close(scope, Exit.void);
    expect((yield* Fiber.join(claim)).placementReason).toBe("disconnected");

    const nextRegistration = yield* Stream.toPull(service.connect(owner));
    yield* nextRegistration;
    expect(yield* service.respond(owner, { kind: "reserved", claimId: offer.claimId })).toBe(false);
    expect((yield* service.reserve(request).pipe(Effect.flip)).message).toContain("unavailable");
  }).pipe(Effect.scoped, Effect.provide(broker)),
);

it.effect("duplicate requests share the original result and stay bound to their first run", () =>
  Effect.gen(function* () {
    const service = yield* PanePlacement.PanePlacement;
    const started = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<string>();
    const operation = Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Deferred.await(finish)),
    );
    const original = yield* service.once("request", runId, operation).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    const switchedRun = yield* service
      .once("request", RunId.make("next"), Effect.succeed("other"))
      .pipe(Effect.flip);
    expect(switchedRun.message).toContain("unavailable");
    const duplicate = yield* service
      .once("request", runId, Effect.die("started twice"))
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.succeed(finish, "accepted");
    expect(yield* Fiber.join(original)).toBe("accepted");
    expect(yield* Fiber.join(duplicate)).toBe("accepted");
  }).pipe(Effect.provide(broker)),
);

it.effect("a stalled stream drops expired offers and retires an overloaded registration", () =>
  Effect.gen(function* () {
    const service = yield* PanePlacement.PanePlacement;
    const owner = {};
    const next = yield* Stream.toPull(service.connect(owner));
    yield* next;
    yield* (yield* service.captureOrigin(owner))(acceptedRun);
    const request = {
      anchor,
      thread,
      runId,
      providerSessionId: "provider",
      target: "new",
    } as const;
    const attempt = service.reserve(request).pipe(Effect.flip);
    const stale = yield* attempt.pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("15 seconds");
    expect((yield* Fiber.join(stale)).placementReason).toBe("timed-out");
    expect((yield* next)[0]?.kind).toBe("release");
    for (let index = 0; index < 17; index++) {
      const result = yield* attempt.pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("15 seconds");
      yield* Fiber.join(result);
    }
    const result = yield* attempt.pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("15 seconds");
    expect((yield* Fiber.join(result)).placementReason).toBe("client-unavailable");
    expect(yield* Effect.result(next)).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "PanePlacementQueueOverflow" },
    });

    const replacement = yield* Stream.toPull(service.connect(owner));
    expect(yield* replacement).toEqual([{ kind: "ready" }]);
    expect((yield* Effect.result(service.reserve(request)))._tag).toBe("Failure");
    const nextRun = RunId.make("after-overflow");
    yield* (yield* service.captureOrigin(owner))([
      { event: { type: "run.created", threadId: anchor.threadId, payload: { id: nextRun } } },
    ] as unknown as ReadonlyArray<OrchestrationV2StoredEvent>);
    const retry = yield* service.reserve({ ...request, runId: nextRun }).pipe(Effect.forkChild);
    const [offer] = yield* replacement;
    if (offer.kind !== "reserve") return yield* Effect.die("expected a reserve offer");
    expect(yield* service.respond(owner, { kind: "reserved", claimId: offer.claimId })).toBe(true);
    yield* (yield* Fiber.join(retry)).release;
  }).pipe(Effect.scoped, Effect.provide(broker)),
);
