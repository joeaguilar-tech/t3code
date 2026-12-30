import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

const lifetimeMs = 30_000;
const maxOffers = 64;
const monotonicMillis = Clock.monotonicTimeNanos.pipe(
  Effect.map((nanos) => Number(nanos / 1_000_000n)),
);

const unavailable = new OrchestratorMcpFailure({
  code: "invalid_request",
  message: "The linked pane launch offer is unavailable or expired.",
});

const busy = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message: "The linked environment has too many pending pane launches.",
});

type Check = Effect.Effect<void, OrchestratorMcpFailure>;

interface Prepared<A> {
  readonly threadId: ThreadId;
  readonly target: "new" | "existing";
  readonly launch: (check: Check) => Effect.Effect<A, OrchestratorMcpFailure>;
}

interface Offer<A> {
  readonly id: string;
  readonly owner: string;
  readonly key: string;
  readonly fingerprint: string;
  readonly expiresAt: number;
  readonly ready: Deferred.Deferred<Prepared<A>, OrchestratorMcpFailure>;
  result?: Deferred.Deferred<A, OrchestratorMcpFailure>;
  settled: boolean;
}

export function make<A>() {
  const offers = new Map<string, Offer<A>>();
  const requests = new Map<string, Offer<A>>();
  const remove = (offer: Offer<A>) => {
    offers.delete(offer.id);
    requests.delete(offer.key);
  };
  const offerTarget = (offer: Offer<A>) =>
    Deferred.await(offer.ready).pipe(
      Effect.map(({ threadId, target }) => ({ id: offer.id, threadId, target })),
    );
  const prepare = Effect.fn("PeerPaneAdmission.prepare")(function* <R>(input: {
    readonly id: string;
    readonly owner: string;
    readonly key: string;
    readonly fingerprint: string;
    readonly preflight: Effect.Effect<Prepared<A>, OrchestratorMcpFailure, R>;
  }) {
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const now = yield* monotonicMillis;
        for (const offer of offers.values()) if (now >= offer.expiresAt) remove(offer);
        const previous = requests.get(input.key);
        if (previous !== undefined) {
          if (previous.owner !== input.owner || previous.fingerprint !== input.fingerprint)
            return yield* unavailable;
          return yield* restore(offerTarget(previous));
        }
        if (offers.size >= maxOffers) return yield* busy;
        const offer: Offer<A> = {
          id: input.id,
          owner: input.owner,
          key: input.key,
          fingerprint: input.fingerprint,
          expiresAt: now + lifetimeMs,
          ready: Deferred.makeUnsafe(),
          settled: false,
        };
        offers.set(offer.id, offer);
        requests.set(offer.key, offer);
        yield* Deferred.complete(
          offer.ready,
          restore(
            input.preflight.pipe(
              Effect.timeoutOrElse({
                duration: lifetimeMs,
                orElse: () => Effect.fail(unavailable),
              }),
            ),
          ),
        );
        return yield* offerTarget(offer).pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              if (offers.get(offer.id) === offer) remove(offer);
            }),
          ),
        );
      }),
    );
  });

  const confirm = Effect.fn("PeerPaneAdmission.confirm")(function* (owner: string, id: string) {
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const offer = offers.get(id);
        if (offer === undefined || offer.owner !== owner) return yield* unavailable;
        const check = monotonicMillis.pipe(
          Effect.flatMap((now) =>
            now < offer.expiresAt && offers.get(id) === offer
              ? Effect.void
              : Effect.fail(unavailable),
          ),
        );
        yield* check;
        const { launch } = yield* restore(Deferred.await(offer.ready));
        yield* check;
        if (offer.result !== undefined) return yield* restore(Deferred.await(offer.result));
        const result = Deferred.makeUnsafe<A, OrchestratorMcpFailure>();
        offer.result = result;
        yield* Deferred.complete(
          result,
          restore(launch(check)).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                offer.settled = true;
              }),
            ),
          ),
        );
        return yield* Deferred.await(result);
      }),
    );
  });

  const cancel = Effect.fn("PeerPaneAdmission.cancel")((owner: string, id: string) =>
    Effect.sync(() => {
      const offer = offers.get(id);
      if (offer?.owner === owner && !offer.settled) remove(offer);
    }),
  );

  return { prepare, confirm, cancel };
}
