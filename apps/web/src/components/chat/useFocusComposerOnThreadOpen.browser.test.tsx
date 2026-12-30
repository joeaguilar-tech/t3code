import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";
import { useRightPanelStore } from "../../rightPanelStore";
import { useFocusComposerOnThreadOpen } from "./useFocusComposerOnThreadOpen";

function ThreadProbe(props: { threadId: string }) {
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  useFocusComposerOnThreadOpen(
    scopeThreadRef(EnvironmentId.make("rename"), ThreadId.make(props.threadId)),
    root,
    true,
    false,
    () => composerRef.current?.focus(),
  );
  return (
    <div ref={setRoot}>
      <div data-sidebar-row="thread:beta">
        <input aria-label="Thread title" />
      </div>
      <textarea aria-label="Message" ref={composerRef} />
    </div>
  );
}

// regression: #27195 double-clicking another thread's row lost its rename field to the composer
it("keeps the sidebar rename input when a double-click opens another thread", async () => {
  // Focus lands immediately on mount and must not steal a rename input on the next frame either.
  using _frames = fakeTimers();
  await using screen = await render(<ThreadProbe threadId="alpha" />, {
    // A bare hook probe; nothing here navigates.
    router: false,
  });
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Message" }).element());

  const renameInput = screen.getByRole("textbox", { name: "Thread title" });
  renameInput.element().focus();
  await screen.rerender(<ThreadProbe threadId="beta" />);
  await act(() => vi.advanceTimersToNextFrame());
  await expect.element(renameInput).toHaveFocus();
});

function SideChatProbe(props: { threadId: string }) {
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  useFocusComposerOnThreadOpen(
    scopeThreadRef(EnvironmentId.make("side-chat"), ThreadId.make(props.threadId)),
    root,
    true,
    false,
    () => composerRef.current?.focus(),
  );
  return (
    <div ref={setRoot}>
      <div data-workspace-area="composer">
        <textarea aria-label="Message" ref={composerRef} />
      </div>
      <div data-side-chat-pane="side-thread">
        <div data-workspace-area="composer">
          <div contentEditable aria-label="Side chat message" role="textbox" />
        </div>
      </div>
    </div>
  );
}

// Fork: a pane's own focus guard must not keep upstream from returning focus to a side chat.
it("returns to a thread's side chat even while focus is in this pane's main composer", async () => {
  using _frames = fakeTimers();
  const alpha = scopeThreadRef(EnvironmentId.make("side-chat"), ThreadId.make("alpha"));
  useRightPanelStore.getState().openThread(alpha, ThreadId.make("side-thread"));
  await using screen = await render(<SideChatProbe threadId="alpha" />, { router: false });
  const message = screen.getByRole("textbox", { name: "Message" });
  const sideChat = screen.getByRole("textbox", { name: "Side chat message" });

  sideChat.element().focus();
  await screen.rerender(<SideChatProbe threadId="beta" />);
  await act(() => vi.advanceTimersToNextFrame());
  message.element().focus();
  await screen.rerender(<SideChatProbe threadId="alpha" />);
  await act(() => vi.advanceTimersToNextFrame());
  await expect.element(sideChat).toHaveFocus();
});
