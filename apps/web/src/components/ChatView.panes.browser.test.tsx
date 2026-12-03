import { createMemoryHistory } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { THREAD_JUMP_KEYBINDING_COMMANDS, WS_METHODS, type ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  compileResolvedKeybindingsConfig,
  isMacPlatform,
  mergeWithDefaultKeybindings,
} from "@t3tools/shared/keybindings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { useComposerDraftStore } from "~/composerDraftStore";
import { threadPreviewPanelWidthKey } from "~/hooks/usePreviewPanelInlineSize";
import { __setClientSettingsForTests, getClientSettings } from "~/hooks/useSettings";
import appCss from "~/index.css?inline";
import { preparePanePlacement } from "~/lib/panePlacement";
import {
  consumePendingTerminalFocus,
  focusTerminalOnNavigation,
  registerTerminalFocusTarget,
} from "~/lib/terminalFocus";
import { getPaneGroup, openPaneGroup, removePaneMember } from "~/paneGroups";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { browserMiniPlayerSource, usePreviewMiniPlayerStore } from "~/previewMiniPlayerStore";
import { useTerminalUiStateStore } from "~/terminalUiStateStore";
import {
  answerRpc,
  dispatchedCommands,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

// The socket is the only fake layer; see test/appScenarios.renders.tsx.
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

function installPaneLayoutStyles() {
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}

it("retains pane drafts through resizing and targets commands at the focused conversation", async () => {
  using _styles = installPaneLayoutStyles();
  const first = threadWithHistory("layout-first", 1);
  const second = threadWithHistory("layout-second", 1);
  const third = threadWithHistory("layout-third", 1);
  using _environment = installFakeEnvironment([first, second, third], {
    acceptCommands: true,
    keybindings: mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([{ key: "ctrl+t", command: "rightPanel.toggle" }]),
    ),
  });
  using cleanup = new DisposableStack();
  const previousSettings = getClientSettings();
  cleanup.defer(() => __setClientSettingsForTests(previousSettings));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const originalViewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(originalViewport.width, originalViewport.height),
  };
  await page.viewport(3400, 1000);
  const firstRef = scopeThreadRef(ENVIRONMENT_ID, first.id);
  const secondRef = scopeThreadRef(ENVIRONMENT_ID, second.id);
  cleanup.defer(() => {
    const drafts = useComposerDraftStore.getState();
    drafts.setPrompt(firstRef, "");
    drafts.setPrompt(secondRef, "");
    useRightPanelStore.getState().close(secondRef);
  });
  appAtomRegistry.reset();
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const firstKey = scopedThreadKey(firstRef);
  const secondKey = scopedThreadKey(secondRef);
  const thirdKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, third.id));
  cleanup.defer(() => {
    removePaneMember(firstKey);
    removePaneMember(secondKey);
  });
  await act(() => openPaneGroup([firstKey, secondKey, thirdKey]));

  const editorForThread = async (threadId: ThreadId) => {
    const answer = screen.getByText(`Answer 0 for ${threadId}.`);
    await expect.element(answer).toBeVisible();
    const column = answer.element().closest("[data-chat-column]")!;
    return page.elementLocator(column).getByTestId("composer-editor");
  };
  await userEvent.type(await editorForThread(first.id), "First pane draft");
  await userEvent.type(await editorForThread(second.id), "Second pane draft");
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${second.id}`),
  );

  const firstEditor = screen.getByTestId("composer-editor").filter({ hasText: "First pane draft" });
  const secondEditor = screen
    .getByTestId("composer-editor")
    .filter({ hasText: "Second pane draft" });
  await page.viewport(1100, 1000);
  await vi.waitFor(() => expect(firstEditor.query()).toBeNull());
  await expect.element(secondEditor).toHaveTextContent("Second pane draft");

  await page.viewport(3400, 1000);
  await expect.element(firstEditor).toHaveTextContent("First pane draft");
  await expect.element(secondEditor).toHaveTextContent("Second pane draft");
  const focused = (id: ThreadId) =>
    vi.waitFor(() => {
      expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${id}`);
      const pane = screen.container.querySelector('[data-thread-pane-focused="true"]');
      expect(pane?.getAttribute("data-thread-pane")).toBe(
        scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, id)),
      );
    });
  const isMac = isMacPlatform(navigator.platform);
  const cycle = (shiftKey = false) => {
    const event = new KeyboardEvent("keydown", {
      key: shiftKey ? "~" : "`",
      code: "Backquote",
      metaKey: isMac,
      ctrlKey: !isMac,
      shiftKey,
      bubbles: true,
      cancelable: true,
    });
    document.activeElement?.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  };

  await focused(second.id);
  cycle();
  await focused(third.id);
  cycle();
  await focused(first.id);
  cycle(true);
  await focused(third.id);
  cycle(true);
  await focused(second.id);

  await secondEditor.click();
  await userEvent.keyboard("{Control>}t{/Control}");
  await vi.waitFor(() => {
    const { byThreadKey } = useRightPanelStore.getState();
    expect(selectThreadRightPanelState(byThreadKey, firstRef).isOpen).toBe(false);
    expect(selectThreadRightPanelState(byThreadKey, secondRef).isOpen).toBe(true);
  });

  const submit = secondEditor.element().closest("form")?.querySelector("button[type=submit]");
  expect(submit, "The focused composer's form has a submit button").not.toBeNull();
  expect(submit).toBeEnabled();
  await page.elementLocator(submit!).click();
  await vi.waitFor(() => {
    const sent = dispatchedCommands().filter((command) => command.type === "message.dispatch");
    expect(sent).toEqual([
      expect.objectContaining({ threadId: second.id, text: "Second pane draft" }),
    ]);
  });
  await expect.element(firstEditor).toHaveTextContent("First pane draft");
});

it("admits panes against the destination's actual inline width and retains an included anchor", async () => {
  using _styles = installPaneLayoutStyles();
  const first = threadWithHistory("capacity-first", 1);
  const second = threadWithHistory("capacity-second", 1);
  const third = threadWithHistory("capacity-third", 1);
  using _environment = installFakeEnvironment([first, second, third], {
    serverBrowser: true,
    keybindings: compileResolvedKeybindingsConfig(
      THREAD_JUMP_KEYBINDING_COMMANDS.map((command, index) => ({
        command,
        key: `mod+${index + 1}`,
      })),
    ),
  });
  const previewLists: ThreadId[] = [];
  using _list = answerRpc(WS_METHODS.previewList, ({ threadId }: { threadId: ThreadId }) =>
    Effect.sync(() => {
      previewLists.push(threadId);
    }).pipe(Effect.andThen(Effect.never)),
  );
  using cleanup = new DisposableStack();
  const previousSettings = getClientSettings();
  cleanup.defer(() => __setClientSettingsForTests(previousSettings));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const originalViewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(originalViewport.width, originalViewport.height),
  };
  await page.viewport(2200, 1000);
  const firstRef = scopeThreadRef(ENVIRONMENT_ID, first.id);
  const secondRef = scopeThreadRef(ENVIRONMENT_ID, second.id);
  const firstKey = scopedThreadKey(firstRef);
  const secondKey = scopedThreadKey(secondRef);
  const thirdKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, third.id));
  const widthKey = threadPreviewPanelWidthKey(secondKey);
  const previousWidth = localStorage.getItem(widthKey);
  localStorage.setItem(widthKey, "640");
  cleanup.defer(() => {
    if (previousWidth === null) localStorage.removeItem(widthKey);
    else localStorage.setItem(widthKey, previousWidth);
  });
  const panels = useRightPanelStore.getState();
  cleanup.defer(() => {
    panels.close(secondRef);
    panels.setMaximized(secondRef, false);
    removePaneMember(firstKey);
    removePaneMember(secondKey);
    removePaneMember(thirdKey);
  });
  appAtomRegistry.reset();
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(screen.getByText(`Answer 0 for ${first.id}.`)).toBeVisible();

  const placement = (request: Parameters<typeof preparePanePlacement>[0]) => {
    const result = preparePanePlacement(request);
    if (result.ok) result.release();
    return result.ok ? "ok" : result.reason;
  };
  const destinationGroup = { kind: "group", memberKeys: [secondKey, thirdKey] } as const;
  const existing = { kind: "existing", threadKey: secondKey } as const;
  await act(() => panels.open(secondRef, "files"));
  expect.soft(placement(destinationGroup)).toBe("insufficient-space");
  expect.soft(placement(existing)).toBe("insufficient-space");
  await act(() => panels.setMaximized(secondRef, true));
  expect.soft(placement(destinationGroup)).toBe("insufficient-space");
  expect.soft(placement(existing)).toBe("insufficient-space");
  expect(getPaneGroup(secondKey)).toBeNull();
  await act(() => panels.setMaximized(secondRef, false));

  await act(() => {
    const result = preparePanePlacement({ kind: "group", memberKeys: [secondKey, firstKey] });
    expect(result.ok && result.commit()).toBe(true);
  });
  await expect.element(screen.getByText(`Answer 0 for ${second.id}.`)).toBeVisible();
  expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${first.id}`);
  await vi.waitFor(() => expect(previewLists).toContain(first.id));
  expect.soft(previewLists).not.toContain(second.id);
  const miniPlayers = usePreviewMiniPlayerStore.getState();
  cleanup.defer(() => miniPlayers.close(secondRef));
  await act(() => miniPlayers.open(secondRef, browserMiniPlayerSource("background-tab")));
  await vi.waitFor(() => expect(previewLists).toContain(second.id));
  await act(() => miniPlayers.close(secondRef));
  const [left, right] = [...screen.container.querySelectorAll("[data-thread-pane]")].map((node) =>
    node.getBoundingClientRect(),
  );
  expect(right!.left - left!.right).toBe(1);
  expect(right!.width).toBeCloseTo(left!.width, 1);

  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: {
        environmentId: ENVIRONMENT_ID,
        threadId: second.id,
      },
    }),
  );
  const inlinePanel = screen.container.querySelector('[data-preview-panel-mode="inline"]')!;
  await vi.waitFor(() => {
    expect(inlinePanel.getBoundingClientRect().width).toBe(640);
    expect(screen.container.querySelectorAll("[data-thread-pane]")).toHaveLength(1);
  });
  await page.viewport(2700, 1000);
  await vi.waitFor(() => {
    expect(inlinePanel.getBoundingClientRect().width).toBe(640);
    expect(screen.container.querySelectorAll("[data-thread-pane]")).toHaveLength(2);
  });

  // The track contains two 52rem lanes and their one-pixel separator at the cutoff.
  const track = screen.container.querySelector("[data-thread-pane]")!.parentElement!;
  const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
  const threshold = Math.ceil(2700 - track.getBoundingClientRect().width + 104 * rem + 1);
  await page.viewport(threshold - 1, 1000);
  await vi.waitFor(() =>
    expect(screen.container.querySelectorAll("[data-thread-pane]")).toHaveLength(1),
  );
  await page.viewport(threshold, 1000);
  await vi.waitFor(() =>
    expect(screen.container.querySelectorAll("[data-thread-pane]")).toHaveLength(2),
  );
  await act(() =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: first.id },
    }),
  );
  await page.viewport(threshold - 1, 1000);
  expect.soft(placement(existing)).toBe("insufficient-space");
  await act(() => panels.setMaximized(secondRef, true));
  expect.soft(placement(existing)).toBe("insufficient-space");
  expect(getPaneGroup(firstKey)?.members).toEqual([secondKey, firstKey]);
  const secondRow = screen.getByRole("button", { name: /^Thread capacity-second\b/ });
  const firstRow = screen.getByRole("button", { name: /^Thread capacity-first\b/ });
  const secondPath = `/${ENVIRONMENT_ID}/${second.id}`;
  await expect.element(secondRow).toBeVisible();
  await act(() => (secondRow.element() as HTMLElement).click());
  await vi.waitFor(() => expect(router.state.location.pathname).toBe(secondPath));
  await act(() => (firstRow.element() as HTMLElement).click());
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${first.id}`),
  );
  const sidebarRows = screen.getByRole("button", { name: /^Thread capacity-/ }).elements();
  const number = sidebarRows.indexOf(secondRow.element()) + 1;
  expect(number).toBeGreaterThan(0);
  const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
  await userEvent.keyboard(`{${modifier}>}${number}{/${modifier}}`);
  await vi.waitFor(() => expect(router.state.location.pathname).toBe(secondPath));
});

it("keeps an entered composer's caret while cycling with the focused drawer context", async () => {
  using _styles = installPaneLayoutStyles();
  const first = threadWithHistory("focus-first", 1);
  const secondHistory = threadWithHistory("focus-second", 2);
  const second = {
    ...secondHistory,
    runs: secondHistory.runs.map((run) =>
      run.ordinal === 2 ? { ...run, status: "running" as const, completedAt: null } : run,
    ),
  };
  using _environment = installFakeEnvironment([first, second], {
    keybindings: mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([
        {
          key: "ctrl+alt+j",
          command: "threadPane.focusNext",
          when: "terminalOpen && composerFocus && turnRunning",
        },
        { key: "ctrl+alt+h", command: "threadPane.focusNext" },
        { key: "ctrl+alt+h", command: "sidebar.toggle", when: "composerFocus" },
        { key: "ctrl+alt+k", command: "threadPane.focusNext" },
        { key: "ctrl+alt+k", command: "rightPanel.toggle", when: "composerFocus" },
      ]),
    ),
  });
  using cleanup = new DisposableStack();
  const previousSettings = getClientSettings();
  cleanup.defer(() => __setClientSettingsForTests(previousSettings));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const originalViewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(originalViewport.width, originalViewport.height),
  };
  await page.viewport(2600, 1000);
  const firstRef = scopeThreadRef(ENVIRONMENT_ID, first.id);
  const secondRef = scopeThreadRef(ENVIRONMENT_ID, second.id);
  const firstKey = scopedThreadKey(firstRef);
  const secondKey = scopedThreadKey(secondRef);
  const terminal = useTerminalUiStateStore.getState();
  terminal.ensureTerminal(secondRef, "test-drawer", { open: true, active: true });
  useComposerDraftStore.getState().setPrompt(secondRef, "Preserve this caret");
  cleanup.defer(() => {
    terminal.removeTerminalUiState(secondRef);
    useComposerDraftStore.getState().setPrompt(secondRef, "");
    removePaneMember(firstKey);
  });
  appAtomRegistry.reset();
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await act(() => openPaneGroup([firstKey, secondKey]));
  const editor = screen.getByTestId("composer-editor").filter({ hasText: "Preserve this caret" });
  await expect.element(editor).toBeVisible();
  const node = editor.element();
  const focusDrawer = vi.fn(() => true);
  cleanup.defer(
    registerTerminalFocusTarget({
      threadRef: secondRef,
      terminalId: "test-drawer",
      focus: focusDrawer,
    }),
  );
  await userEvent.click(editor, { position: { x: 20, y: 10 } });
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${second.id}`),
  );
  await expect.element(editor).toHaveFocus();
  expect(editor.element()).toBe(node);
  expect.soft(window.getSelection()?.anchorOffset).toBeLessThan("Preserve this caret".length);
  expect.soft(focusDrawer).not.toHaveBeenCalled();

  const press = (key: string) =>
    node.dispatchEvent(
      new KeyboardEvent("keydown", {
        key,
        code: `Key${key.toUpperCase()}`,
        ctrlKey: true,
        altKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  expect(press("h")).toBe(false);
  expect(press("k")).toBe(false);
  expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${second.id}`);
  expect(press("j")).toBe(false);
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${first.id}`),
  );

  const firstEditor = page
    .elementLocator(
      screen.getByText(`Answer 0 for ${first.id}.`).element().closest("[data-chat-column]")!,
    )
    .getByTestId("composer-editor");
  await expect.element(firstEditor).toHaveFocus();

  let explicitReady = false;
  const focusExplicit = vi.fn(() => explicitReady);
  cleanup.defer(
    registerTerminalFocusTarget({
      threadRef: secondRef,
      terminalId: "explicit-panel",
      focus: focusExplicit,
    }),
  );
  await act(() => {
    focusTerminalOnNavigation(secondRef, "explicit-panel");
    node.focus();
  });
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${second.id}`),
  );
  explicitReady = true;
  consumePendingTerminalFocus(secondRef, "explicit-panel");
  expect(focusExplicit.mock.results.map((result) => result.value)).toEqual([false, true]);
  expect(focusDrawer).not.toHaveBeenCalled();
});
