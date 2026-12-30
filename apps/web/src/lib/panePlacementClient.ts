import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  PANE_PLACEMENT_COMMIT_CONFIRMATION_WINDOW_MS,
  type PanePlacementEvent,
  type PanePlacementReply,
} from "@t3tools/contracts/panePlacement";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  subscribeToPaneWorkspace,
  type PanePlacementLease,
  type PanePlacementRequest,
} from "./panePlacement";

interface Reservation {
  readonly thread: ScopedThreadRef;
  readonly scope: Scope.Closeable;
  lease?: Extract<PanePlacementLease, { ok: true }>;
  revoked?: true;
}

export function createPanePlacementClient<E, R>(
  prepare: (input: PanePlacementRequest) => Effect.Effect<PanePlacementLease, never, Scope.Scope>,
  confirmCommit: (claimId: string) => Effect.Effect<boolean, E, R>,
) {
  const pending = new Map<string, Reservation>();
  const applied = new Set<string>();

  const revocations = Stream.callback<Extract<PanePlacementReply, { kind: "revoked" }>>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const onWorkspaceChange = () => {
          for (const [claimId, claim] of pending) {
            if (claim.revoked) continue;
            const reason = claim.lease?.revocationReason?.();
            if (reason === undefined) continue;
            claim.revoked = true;
            Queue.offerUnsafe(queue, { kind: "revoked", claimId, reason });
          }
        };
        const unsubscribe = subscribeToPaneWorkspace(onWorkspaceChange);
        onWorkspaceChange();
        return unsubscribe;
      }),
      (unsubscribe) => Effect.sync(unsubscribe),
    ),
  );

  const release = (claimId: string) =>
    Effect.suspend(() => {
      const claim = pending.get(claimId);
      pending.delete(claimId);
      return claim ? Scope.close(claim.scope, Exit.void) : Effect.void;
    });
  const dispose = Effect.gen(function* () {
    for (const claimId of pending.keys()) yield* release(claimId);
    applied.clear();
  });

  const receive = Effect.fn("PanePlacement.receive")(function* (
    event: PanePlacementEvent,
  ): Effect.fn.Return<PanePlacementReply | undefined, E, R> {
    if (event.kind === "ready") {
      yield* dispose;
      return;
    }
    const { claimId } = event;
    switch (event.kind) {
      case "reserve": {
        if (pending.has(claimId) || applied.has(claimId)) return { kind: "reserved", claimId };
        const claim: Reservation = { scope: Scope.makeUnsafe(), thread: event.thread };
        pending.set(claimId, claim);
        const lease = yield* Scope.provide(
          Effect.acquireRelease(
            prepare({
              kind: event.target,
              anchorKey: scopedThreadKey(event.anchor),
              threadKey: scopedThreadKey(event.thread),
            }),
            (lease) => (lease.ok ? Effect.sync(lease.release) : Effect.void),
            { interruptible: true },
          ),
          claim.scope,
        );
        if (!lease.ok) {
          yield* release(claimId);
          return { kind: "rejected", claimId, reason: lease.reason };
        }
        claim.lease = lease;
        return { kind: "reserved", claimId };
      }
      case "commit": {
        if (applied.has(claimId)) return { kind: "applied", claimId };
        const claim = pending.get(claimId);
        // A positive reply guarantees this much remaining time at the server's confirmation.
        const started = yield* Clock.monotonicTimeNanos;
        const committed =
          claim?.lease !== undefined &&
          (yield* confirmCommit(claimId)) &&
          (yield* Clock.monotonicTimeNanos) - started <
            BigInt(PANE_PLACEMENT_COMMIT_CONFIRMATION_WINDOW_MS) * 1_000_000n &&
          pending.get(claimId) === claim &&
          claim.lease.commit(claim.thread);
        yield* release(claimId);
        if (!committed) return { kind: "rejected", claimId, reason: "client-unavailable" };
        applied.add(claimId);
        if (applied.size > 256) {
          const oldest = applied.values().next().value;
          if (oldest !== undefined) applied.delete(oldest);
        }
        return { kind: "applied", claimId };
      }
      case "release":
        yield* release(claimId);
        return;
    }
  });

  return { receive, release, dispose, revocations };
}
