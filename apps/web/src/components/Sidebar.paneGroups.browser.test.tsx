import { createMemoryHistory } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import ChatView from "~/components/ChatView";
import { dismissContextMenu } from "~/contextMenuFallback";
import { threadPreviewPanelWidthKey } from "~/hooks/usePreviewPanelInlineSize";
import { __setClientSettingsForTests, getClientSettings } from "~/hooks/useSettings";
import appCss from "~/index.css?inline";
import { removePaneMember } from "~/paneGroups";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import { useThreadPopoutStore } from "~/threadPopoutStore";
import { useThreadSelectionStore } from "~/threadSelectionStore";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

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

// Keep the home route open while its automatic draft creation is pending.
vi.mock(import("~/hooks/useHandleNewThread"), async (original) => {
  const startDraft = () => new Promise<never>(() => {});
  return { ...(await original()), useNewThreadHandler: () => startDraft };
});

it.each(["thread", "home"])(
  "opens a sidebar group from %s and remembers it on return",
  async (entry) => {
    const first = threadWithHistory("pane-first", 1);
    const second = threadWithHistory("pane-second", 1);
    const ungrouped = threadWithHistory("pane-ungrouped", 1);
    using _environment = installFakeEnvironment([first, second, ungrouped]);
    using cleanup = new DisposableStack();
    const previousSettings = getClientSettings();
    cleanup.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    await page.viewport(1920, 1000);
    const firstPath = `/${ENVIRONMENT_ID}/${first.id}`;
    const secondPath = `/${ENVIRONMENT_ID}/${second.id}`;
    const ungroupedPath = `/${ENVIRONMENT_ID}/${ungrouped.id}`;
    const router = getRouter(
      createMemoryHistory({ initialEntries: [entry === "home" ? "/" : firstPath] }),
    );
    await router.load();
    await using screen = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    using _menu = { [Symbol.dispose]: dismissContextMenu };

    const firstRow = screen.getByRole("button", { name: /^Thread pane-first\b/ });
    const secondRow = screen.getByRole("button", { name: /^Thread pane-second\b/ });
    const ungroupedRow = screen.getByRole("button", { name: /^Thread pane-ungrouped\b/ });
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    await userEvent.click(firstRow, { modifiers: [modifier] });
    await userEvent.click(secondRow, { modifiers: [modifier] });
    await userEvent.click(firstRow, { button: "right" });

    const menu = page.getByRole("menu", { name: "Context menu" });
    await expect.element(menu, { timeout: 2000 }).toBeVisible();
    expect(menu.getByRole("menuitem", { name: "Mark unread (2)" }).query()).toBeVisible();
    const openSideBySide = menu.getByRole("menuitem", { name: /^Open side by side\b/i });
    const openAction = openSideBySide.query();
    expect(openAction, "The bulk thread menu offers Open side by side").not.toBeNull();
    expect(openAction).toBeEnabled();
    const expectedPath =
      entry === "home" &&
      secondRow.element().compareDocumentPosition(firstRow.element()) &
        Node.DOCUMENT_POSITION_FOLLOWING
        ? secondPath
        : firstPath;
    await userEvent.click(openSideBySide);
    await vi.waitFor(() => expect(router.state.location.pathname).toBe(expectedPath));
    await expect.element(screen.getByText(`Answer 0 for ${first.id}.`)).toBeVisible();
    await expect.element(screen.getByText(`Answer 0 for ${second.id}.`)).toBeVisible();

    const firstMarker = firstRow.getByLabelText(/\bgroup [a-z]\b/i);
    const secondMarker = secondRow.getByLabelText(/\bgroup [a-z]\b/i);
    await expect.element(firstMarker).toBeVisible();
    await expect.element(secondMarker).toBeVisible();
    const groupLabel = firstMarker.element().getAttribute("aria-label");
    const groupLetter = groupLabel?.match(/\bgroup ([a-z])\b/i)?.[1];
    expect(groupLetter).toBeDefined();

    await userEvent.click(ungroupedRow);
    await vi.waitFor(() => expect(router.state.location.pathname).toBe(ungroupedPath));
    await expect.element(ungroupedRow.getByLabelText(/\bgroup [a-z]\b/i)).not.toBeInTheDocument();

    await userEvent.click(secondRow);
    await vi.waitFor(() => expect(router.state.location.pathname).toBe(secondPath));
    await expect.element(firstMarker).toHaveAttribute("aria-label", groupLabel!);
    expect(secondMarker.element().getAttribute("aria-label")).toMatch(
      new RegExp(`\\bgroup ${groupLetter}\\b`, "i"),
    );
  },
);

it.each(["current", "destination"])(
  "uses the destination width when the %s panel takes up the chat track",
  async (panelOwner) => {
    const current = threadWithHistory("menu-current", 1);
    const first = threadWithHistory("menu-first", 1);
    const second = threadWithHistory("menu-second", 1);
    using _environment = installFakeEnvironment([current, first, second], { serverBrowser: true });
    using cleanup = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    cleanup.defer(() => style.remove());
    const previousSettings = getClientSettings();
    cleanup.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    cleanup.defer(() =>
      removePaneMember(scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, first.id))),
    );
    const originalViewport = { width: window.innerWidth, height: window.innerHeight };
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(originalViewport.width, originalViewport.height),
    };
    await page.viewport(2200, 1000);
    appAtomRegistry.reset();
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${current.id}`] }),
    );
    await router.load();
    await using screen = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    using _menu = { [Symbol.dispose]: dismissContextMenu };
    await expect.element(screen.getByText(`Answer 0 for ${current.id}.`)).toBeVisible();
    const panels = useRightPanelStore.getState();
    const panelsToOpen = panelOwner === "current" ? [current] : [first, second];
    const widthKey = threadPreviewPanelWidthKey(
      scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, current.id)),
    );
    const previousWidth = localStorage.getItem(widthKey);
    localStorage.setItem(widthKey, "640");
    cleanup.defer(() => {
      if (previousWidth === null) localStorage.removeItem(widthKey);
      else localStorage.setItem(widthKey, previousWidth);
    });
    await act(() => {
      for (const thread of panelsToOpen) {
        const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
        panels.open(ref, "files");
        panels.setMaximized(ref, panelOwner === "destination");
        cleanup.defer(() => {
          panels.setMaximized(ref, false);
          panels.close(ref);
        });
      }
    });
    if (panelOwner === "current") {
      await vi.waitFor(() =>
        expect(
          screen.container
            .querySelector('[data-preview-panel-mode="inline"]')
            ?.getBoundingClientRect().width,
        ).toBe(640),
      );
    }
    const firstRow = screen.getByRole("button", { name: /^Thread menu-first\b/ });
    await expect.element(firstRow).toBeVisible();
    const selection = useThreadSelectionStore.getState();
    cleanup.defer(selection.clearSelection);
    await act(() => {
      selection.clearSelection();
      selection.toggleThread(scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, first.id)));
      selection.toggleThread(scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, second.id)));
    });
    await act(() => {
      const row = firstRow.element();
      const bounds = row.getBoundingClientRect();
      row.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: bounds.left + bounds.width / 2,
          clientY: bounds.top + bounds.height / 2,
        }),
      );
    });
    const action = page.getByRole("menuitem", { name: /^Open side by side\b/i });
    await expect.element(action).toBeVisible();
    if (panelOwner === "destination") {
      expect(action.element()).toBeDisabled();
      return;
    }
    expect(action.element()).toBeEnabled();
    await userEvent.click(action);
    await expect.element(screen.getByText(`Answer 0 for ${first.id}.`)).toBeVisible();
    await expect.element(screen.getByText(`Answer 0 for ${second.id}.`)).toBeVisible();
  },
);

it.each(["member", "focused"] as const)(
  "shows a popped-out %s thread as in its own window and keeps the other pane",
  async (poppedOut) => {
    const first = threadWithHistory("popout-first", 1);
    const second = threadWithHistory("popout-second", 1);
    using _environment = installFakeEnvironment([first, second]);
    using cleanup = new DisposableStack();
    const previousSettings = getClientSettings();
    cleanup.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    cleanup.defer(() => useThreadPopoutStore.setState({ popouts: [] }));
    cleanup.defer(() =>
      removePaneMember(scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, second.id))),
    );
    cleanup.defer(useThreadSelectionStore.getState().clearSelection);
    useThreadSelectionStore.getState().clearSelection();
    await page.viewport(1920, 1000);
    appAtomRegistry.reset();
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
    );
    await router.load();
    await using screen = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    using _menu = { [Symbol.dispose]: dismissContextMenu };

    const firstRow = screen.getByRole("button", { name: /^Thread popout-first\b/ });
    await expect.element(firstRow).toBeVisible();
    const selection = useThreadSelectionStore.getState();
    await act(() => {
      selection.toggleThread(scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, first.id)));
      selection.toggleThread(scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, second.id)));
    });
    await act(() => {
      const row = firstRow.element();
      const bounds = row.getBoundingClientRect();
      row.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: bounds.left + bounds.width / 2,
          clientY: bounds.top + bounds.height / 2,
        }),
      );
    });
    await userEvent.click(page.getByRole("menuitem", { name: /^Open side by side\b/i }));
    await vi.waitFor(() =>
      expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${first.id}`),
    );
    await expect.element(screen.getByText(`Answer 0 for ${second.id}.`)).toBeVisible();

    const [popped, kept] = poppedOut === "member" ? [second, first] : [first, second];
    // An iframe stands in for the native window the pop-out draws into.
    const frame = document.createElement("iframe");
    document.body.append(frame);
    cleanup.defer(() => frame.remove());
    const popoutWindow = frame.contentWindow!;
    const popoutChat = popoutWindow.document.createElement("div");
    const popoutPopups = popoutWindow.document.createElement("div");
    popoutWindow.document.body.append(popoutChat, popoutPopups);
    act(() =>
      useThreadPopoutStore.setState({
        popouts: [
          {
            key: scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, popped.id)),
            name: "test-popout",
            threadRef: scopeThreadRef(ENVIRONMENT_ID, popped.id),
            window: popoutWindow,
            chat: popoutChat,
            popups: popoutPopups,
            ChatView,
            stopMirroringStyles: () => {},
          },
        ],
      }),
    );

    await expect.element(screen.getByText("This thread is in its own window")).toBeVisible();
    await expect.element(screen.getByText(`Answer 0 for ${kept.id}.`)).toBeVisible();
    expect(screen.getByText(`Answer 0 for ${popped.id}.`).query()).toBeNull();
  },
);
