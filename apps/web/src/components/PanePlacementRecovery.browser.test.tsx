import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  PanePlacementQueueOverflow,
  WS_METHODS,
  type PanePlacementEvent,
  type PanePlacementReply,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import * as Stream from "effect/Stream";
import { RpcClientError } from "effect/rpc";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests, getClientSettings } from "~/hooks/useSettings";
import appCss from "~/index.css?inline";
import { removePaneMember } from "~/paneGroups";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  installPanePlacementStream,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

const expiresAt = 4_102_444_800_000;
const ready = { kind: "ready" } as const;

function deferred<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

async function renderPlacement(
  fixtures: Parameters<typeof installFakeEnvironment>[0],
  anchorId: (typeof fixtures)[number]["id"],
) {
  appAtomRegistry.reset();
  await using cleanup = new AsyncDisposableStack();
  cleanup.use(installFakeEnvironment(fixtures, { panePlacement: true }));
  const previousSettings = getClientSettings();
  cleanup.defer(() => __setClientSettingsForTests(previousSettings));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  cleanup.defer(() => style.remove());
  const { innerWidth, innerHeight } = window;
  cleanup.defer(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(2200, 1000);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${anchorId}`] }),
  );
  await router.load();
  const screen = cleanup.use(
    await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    }),
  );
  await expect.element(screen.getByText(`Answer 0 for ${anchorId}.`)).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: new RegExp(`^Thread ${anchorId}\\b`) }))
    .toBeVisible();
  const cleanupMoved = cleanup.move();
  return { screen, router, [Symbol.asyncDispose]: () => cleanupMoved.disposeAsync() };
}

it("opens a sidebar-eligible existing target outside the initial shell", async () => {
  const anchor = threadWithHistory("family-placement-anchor", 1);
  const older = { ...threadWithHistory("family-placement-older", 1), olderSettled: true } as const;
  const anchorRef = scopeThreadRef(ENVIRONMENT_ID, anchor.id);
  const olderRef = scopeThreadRef(ENVIRONMENT_ID, older.id);
  using _group = {
    [Symbol.dispose]: () => removePaneMember(scopedThreadKey(olderRef)),
  };
  using placement = await installPanePlacementStream();
  const { replies, send } = placement;
  await using app = await renderPlacement([anchor, older], anchor.id);
  expect(
    app.screen.getByRole("button", { name: /^Thread family-placement-older\b/ }).query(),
  ).toBeNull();
  const offer = {
    kind: "reserve",
    claimId: "older",
    target: "existing",
    anchor: anchorRef,
    thread: olderRef,
    expiresAt,
  } as const;
  await send(offer);
  await vi.waitFor(() => expect(replies).toEqual([{ kind: "reserved", claimId: "older" }]));
  const commit = { kind: "commit", claimId: "older", expiresAt } as const;
  await send(commit);
  await vi.waitFor(() =>
    expect(replies.slice(1)).toEqual([
      { kind: "confirm-commit", claimId: "older" },
      { kind: "applied", claimId: "older" },
    ]),
  );
  await expect.element(app.screen.getByText(`Answer 0 for ${older.id}.`)).toBeVisible();
  await expect.element(app.screen.getByText(`Answer 0 for ${anchor.id}.`)).toBeVisible();
  await vi.waitFor(() =>
    expect(app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${older.id}`),
  );
});

it.each([
  {
    environmentId: EnvironmentId.make("linked-only"),
    kind: "rejected",
    reason: "ineligible-thread",
  },
  { environmentId: ENVIRONMENT_ID, kind: "reserved" },
] as const)(
  "answers a new unpublished ref in $environmentId with $kind",
  async ({ environmentId, ...reply }) => {
    const anchor = threadWithHistory("unpublished-anchor", 1);
    const target = threadWithHistory("unpublished-target", 0);
    using placement = await installPanePlacementStream();
    await using _app = await renderPlacement([anchor], anchor.id);
    await placement.send({
      kind: "reserve",
      claimId: "unpublished",
      target: "new",
      anchor: scopeThreadRef(ENVIRONMENT_ID, anchor.id),
      thread: scopeThreadRef(environmentId, target.id),
      expiresAt,
    });
    await vi.waitFor(() =>
      expect(placement.replies).toEqual([{ claimId: "unpublished", ...reply }]),
    );
  },
);

it.each(["stream", "reply", "overflow"] as const)(
  "registers again on the same session after a transient %s failure",
  async (failureAt) => {
    const anchor = threadWithHistory("recovery-placement-anchor", 1);
    const anchorRef = scopeThreadRef(ENVIRONMENT_ID, anchor.id);
    const offer = (id: string) =>
      ({
        kind: "reserve",
        claimId: id,
        target: "new",
        anchor: anchorRef,
        thread: scopeThreadRef(ENVIRONMENT_ID, threadWithHistory(id, 0).id),
        expiresAt,
      }) as const;
    const firstOffer = deferred<PanePlacementEvent>();
    const secondOffer = deferred<PanePlacementEvent>();
    const failure = new RpcClientError.RpcClientError({
      reason: new RpcClientError.RpcClientDefect({ message: "Transient RPC failure", cause: null }),
    });
    let subscriptions = 0;
    using _subscribe = answerRpc(WS_METHODS.subscribePanePlacement, () => {
      subscriptions++;
      const registration = Stream.concat(
        Stream.make(ready),
        Stream.fromEffect(
          Effect.promise(() => (subscriptions === 1 ? firstOffer.promise : secondOffer.promise)),
        ),
      );
      if (subscriptions !== 1) return Stream.concat(registration, Stream.never);
      if (failureAt === "overflow") {
        return Stream.concat(registration, Stream.fail(new PanePlacementQueueOverflow()));
      }
      return failureAt === "stream"
        ? Stream.concat(registration, Stream.fail(failure))
        : registration;
    });
    const replyAfterRecovery = deferred<PanePlacementReply>();
    using _respond = answerRpc(WS_METHODS.respondPanePlacement, (reply: PanePlacementReply) => {
      if (failureAt === "reply" && reply.claimId === "before-recovery") return Effect.fail(failure);
      return Effect.sync(() => {
        if (reply.claimId === "after-recovery") replyAfterRecovery.resolve(reply);
        return true;
      });
    });
    await using _app = await renderPlacement([anchor], anchor.id);
    firstOffer.resolve(offer("before-recovery"));
    secondOffer.resolve(offer("after-recovery"));
    await vi.waitFor(() => expect(subscriptions).toBe(2), { timeout: 5000 });
    expect(await replyAfterRecovery.promise).toEqual({
      kind: "reserved",
      claimId: "after-recovery",
    });
  },
);

it.each(["navigation", "resize"] as const)(
  "revokes a reserved pane when %s invalidates the current workspace",
  async (change) => {
    const anchor = threadWithHistory("revocation-anchor", 1);
    const elsewhere = threadWithHistory("revocation-elsewhere", 1);
    const target = threadWithHistory("revocation-target", 1);
    const targetRef = scopeThreadRef(ENVIRONMENT_ID, target.id);
    using _group = {
      [Symbol.dispose]: () => removePaneMember(scopedThreadKey(targetRef)),
    };
    using placement = await installPanePlacementStream();
    const { replies, send } = placement;
    await using app = await renderPlacement([anchor, elsewhere, target], anchor.id);
    await send({
      kind: "reserve",
      claimId: "invalidated",
      target: "existing",
      anchor: scopeThreadRef(ENVIRONMENT_ID, anchor.id),
      thread: targetRef,
      expiresAt,
    });
    await vi.waitFor(() => expect(replies).toEqual([{ kind: "reserved", claimId: "invalidated" }]));
    if (change === "navigation") {
      await app.router.navigate({ href: `/${ENVIRONMENT_ID}/${elsewhere.id}` });
      await expect.element(app.screen.getByText(`Answer 0 for ${elsewhere.id}.`)).toBeVisible();
    } else {
      await page.viewport(800, 1000);
    }
    await vi.waitFor(() =>
      expect(replies[1]).toEqual({
        kind: "revoked",
        claimId: "invalidated",
        reason: change === "resize" ? "insufficient-space" : "client-unavailable",
      }),
    );

    if (change === "resize") {
      await send({ kind: "commit", claimId: "invalidated", expiresAt });
      await vi.waitFor(() =>
        expect(replies.slice(2)).toEqual([
          { kind: "confirm-commit", claimId: "invalidated" },
          { kind: "applied", claimId: "invalidated" },
        ]),
      );
      await expect.element(app.screen.getByText(`Answer 0 for ${target.id}.`)).toBeVisible();
      await page.viewport(2200, 1000);
      await expect.element(app.screen.getByText(`Answer 0 for ${anchor.id}.`)).toBeVisible();
    }
  },
);
