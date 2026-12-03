import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { THREAD_JUMP_KEYBINDING_COMMANDS } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { compileResolvedKeybindingsConfig, isMacPlatform } from "@t3tools/shared/keybindings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { dismissContextMenu } from "~/contextMenuFallback";
import { __setClientSettingsForTests, getClientSettings } from "~/hooks/useSettings";
import appCss from "~/index.css?inline";
import { removePaneMember } from "~/paneGroups";
import { getRouter } from "~/router";
import {
  emitShellThreadUpdate,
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

it("adds a deferred agent pane to a sidebar group and rejects another pane when full", async () => {
  const existing = threadWithHistory("placement-existing", 1);
  const anchor = threadWithHistory("placement-anchor", 1);
  const ungrouped = threadWithHistory("placement-ungrouped", 1);
  const target = threadWithHistory("placement-new", 1);
  const extra = threadWithHistory("placement-extra", 1);
  const anchorRef = scopeThreadRef(ENVIRONMENT_ID, anchor.id);
  const targetRef = scopeThreadRef(ENVIRONMENT_ID, target.id);
  const anchorPath = `/${ENVIRONMENT_ID}/${anchor.id}`;
  const expiresAt = 4_102_444_800_000;
  const targetPath = `/${ENVIRONMENT_ID}/${target.id}`;
  using _environment = installFakeEnvironment([existing, anchor, ungrouped], {
    panePlacement: true,
    // These bindings default to desktop; enable them in the Chromium fixture.
    keybindings: compileResolvedKeybindingsConfig(
      THREAD_JUMP_KEYBINDING_COMMANDS.map((command, index) => ({
        command,
        key: `mod+${index + 1}`,
      })),
    ),
  });
  using placement = await installPanePlacementStream();
  const { replies, send } = placement;
  using cleanup = new DisposableStack();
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
  cleanup.defer(dismissContextMenu);
  cleanup.defer(() => {
    removePaneMember(scopedThreadKey(anchorRef));
    removePaneMember(scopedThreadKey(targetRef));
  });
  const originalViewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(originalViewport.width, originalViewport.height),
  };
  await page.viewport(2900, 1000);
  const router = getRouter(createMemoryHistory({ initialEntries: [anchorPath] }));
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const anchorRow = screen.getByRole("button", { name: /^Thread placement-anchor\b/ });
  const existingRow = screen.getByRole("button", { name: /^Thread placement-existing\b/ });
  const targetRow = screen.getByRole("button", { name: /^Thread placement-new\b/ });
  const answer = (thread: typeof target) => screen.getByText(`Answer 0 for ${thread.id}.`);
  const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
  await userEvent.click(anchorRow, { modifiers: [modifier] });
  await userEvent.click(existingRow, { modifiers: [modifier] });
  await userEvent.click(anchorRow, { button: "right" });
  await userEvent.click(
    page.getByRole("menu", { name: "Context menu" }).getByRole("menuitem", {
      name: /^Open side by side\b/i,
    }),
  );
  await expect.element(answer(existing)).toBeVisible();
  await expect.element(answer(anchor)).toBeVisible();

  await send({
    kind: "reserve",
    claimId: "third-pane",
    expiresAt,
    target: "new",
    anchor: anchorRef,
    thread: targetRef,
  });
  await vi.waitFor(() => expect(replies).toEqual([{ kind: "reserved", claimId: "third-pane" }]));

  await send({ kind: "commit", claimId: "third-pane", expiresAt });
  await vi.waitFor(() =>
    expect(replies.at(-1)).toEqual({ kind: "applied", claimId: "third-pane" }),
  );
  expect(targetRow.query()).toBeNull();
  expect(router.state.location.pathname).toBe(anchorPath);

  await emitShellThreadUpdate(target);
  await expect.element(targetRow).toBeVisible();
  await expect.element(answer(target)).toBeVisible();
  await vi.waitFor(() => expect(router.state.location.pathname).toBe(targetPath));
  const panes = [existing, anchor, target].map((thread) => {
    const pane = answer(thread).element().closest("[data-thread-pane]");
    expect(pane).toBeVisible();
    return pane!.getBoundingClientRect();
  });
  const [left, middle, right] = panes.toSorted((first, second) => first.left - second.left);
  expect(left!.width).toBeGreaterThan(0);
  expect(left!.right).toBeLessThanOrEqual(middle!.left);
  expect(middle!.right).toBeLessThanOrEqual(right!.left);

  await send({
    kind: "reserve",
    claimId: "fourth-pane",
    expiresAt,
    target: "new",
    anchor: targetRef,
    thread: scopeThreadRef(ENVIRONMENT_ID, extra.id),
  });
  await vi.waitFor(() =>
    expect(replies.at(-1)).toEqual({
      kind: "rejected",
      claimId: "fourth-pane",
      reason: "insufficient-space",
    }),
  );

  await userEvent.click(screen.getByRole("button", { name: /^Thread placement-ungrouped\b/ }));
  await expect.element(answer(ungrouped)).toBeVisible();
  const sidebarRows = screen.getByRole("button", { name: /^Thread placement-/ }).elements();
  const targetNumber = sidebarRows.indexOf(targetRow.element()) + 1;
  expect(targetNumber).toBeGreaterThan(0);
  await userEvent.keyboard(`{${modifier}>}${targetNumber}{/${modifier}}`);
  await vi.waitFor(() => expect(router.state.location.pathname).toBe(targetPath));
  await expect.element(answer(target)).toBeVisible();
  await expect.element(answer(anchor)).toBeVisible();
  await expect.element(answer(existing)).toBeVisible();
});
