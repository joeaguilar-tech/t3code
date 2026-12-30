import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PANE_PLACEMENT_COMMIT_CONFIRMATION_WINDOW_MS } from "@t3tools/contracts/panePlacement";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { it } from "@effect/vitest";
import { expect, vi } from "vite-plus/test";

import { preparePanePlacement, setPaneWorkspace, type PanePlacementRequest } from "./panePlacement";
import { createPanePlacementClient } from "./panePlacementClient";

const anchor = { environmentId: EnvironmentId.make("remote"), threadId: ThreadId.make("anchor") };
const thread = { ...anchor, threadId: ThreadId.make("thread") };
const expiresAt = 4_102_444_800_000;
const reservation = {
  kind: "reserve",
  anchor,
  thread,
  target: "new",
  claimId: "1",
  expiresAt,
} as const;
const operation = { kind: "commit", claimId: "1", expiresAt } as const;

it.effect("passes exact remote refs to Layout and commits duplicate delivery once", () =>
  Effect.gen(function* () {
    const commit = vi.fn(() => true);
    const release = vi.fn();
    const prepare = vi.fn((_input: PanePlacementRequest) =>
      Effect.succeed({ ok: true as const, commit, release }),
    );
    const confirm = vi.fn(() => Effect.succeed(true));
    const events = createPanePlacementClient(prepare, confirm);
    const { receive } = events;

    expect(yield* receive(reservation)).toEqual({ kind: "reserved", claimId: "1" });
    expect(yield* receive(reservation)).toEqual({ kind: "reserved", claimId: "1" });
    expect(prepare).toHaveBeenCalledExactlyOnceWith({
      kind: "new",
      anchorKey: scopedThreadKey(anchor),
      threadKey: scopedThreadKey(thread),
    });
    expect(yield* receive(operation)).toEqual({ kind: "applied", claimId: "1" });
    expect(yield* receive(operation)).toEqual({ kind: "applied", claimId: "1" });
    expect(commit).toHaveBeenCalledExactlyOnceWith(thread);
    expect(confirm).toHaveBeenCalledExactlyOnceWith("1");
    yield* events.dispose;
    expect(release).toHaveBeenCalledTimes(1);
  }),
);

it.effect("rejects a new ref in an unavailable linked environment at reserve", () =>
  Effect.gen(function* () {
    const linkedThread = { ...thread, environmentId: EnvironmentId.make("linked-only") };
    setPaneWorkspace({
      focusedThreadKey: scopedThreadKey(anchor),
      measureCapacity: () => 2,
      eligibility: (key) => (key === scopedThreadKey(anchor) ? "eligible" : "ineligible"),
      show: vi.fn(),
    });
    using _workspace = { [Symbol.dispose]: () => setPaneWorkspace(null) };
    const client = createPanePlacementClient(
      (request) => Effect.sync(() => preparePanePlacement(request)),
      () => Effect.succeed(true),
    );
    const reply = yield* client
      .receive({ ...reservation, thread: linkedThread })
      .pipe(Effect.ensuring(client.dispose));
    expect(reply).toEqual({ kind: "rejected", claimId: "1", reason: "ineligible-thread" });
  }),
);

it.effect("returns capacity refusal and releases pending leases on disconnect", () =>
  Effect.gen(function* () {
    const release = vi.fn();
    const events = createPanePlacementClient(
      (input) =>
        Effect.succeed(
          input.kind === "new"
            ? { ok: true, commit: () => true, release }
            : { ok: false, reason: "insufficient-space" },
        ),
      () => Effect.succeed(true),
    );
    const { receive } = events;
    expect(yield* receive({ ...reservation, target: "existing", claimId: "2" })).toMatchObject({
      kind: "rejected",
      reason: "insufficient-space",
    });
    yield* receive(reservation);
    yield* events.dispose;
    expect(release).toHaveBeenCalledTimes(1);
    expect(yield* receive(operation)).toMatchObject({ kind: "rejected" });
  }),
);

it.effect("rejects a stale commit when the broker declines confirmation", () =>
  Effect.gen(function* () {
    const commit = vi.fn(() => true);
    const release = vi.fn();
    const events = createPanePlacementClient(
      () => Effect.succeed({ ok: true, commit, release }),
      () => Effect.succeed(false),
    );
    expect(yield* events.receive(reservation)).toMatchObject({ kind: "reserved" });
    expect(yield* events.receive(operation)).toMatchObject({ kind: "rejected" });
    expect(commit).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  }),
);

it.effect("rejects a positive confirmation delayed past its guaranteed window", () =>
  Effect.gen(function* () {
    const commit = vi.fn(() => true);
    const release = vi.fn();
    const events = createPanePlacementClient(
      () => Effect.succeed({ ok: true, commit, release }),
      () =>
        TestClock.adjust(PANE_PLACEMENT_COMMIT_CONFIRMATION_WINDOW_MS).pipe(
          Effect.andThen(TestClock.setTime(0)),
          Effect.as(true),
        ),
    );
    yield* events.receive(reservation);
    expect(yield* events.receive(operation)).toMatchObject({ kind: "rejected" });
    expect(commit).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  }),
);
