import { useLayoutEffect } from "react";
import { useStore } from "zustand";
import { shallow } from "zustand/vanilla/shallow";
import { createStore } from "zustand/vanilla";

import type { ShortcutMatchContext } from "../keybindings";

type ReadContext = (target: EventTarget | null) => ShortcutMatchContext;

interface FocusedChatShortcutContext {
  readonly threadKey: string;
  readonly read: ReadContext;
  readonly guest: ShortcutMatchContext | null;
}

const focusedChat = createStore<FocusedChatShortcutContext | null>()(() => null);

export const guestShortcutFocus = {
  previewFocus: true,
  terminalFocus: false,
  editableFocus: false,
  composerFocus: false,
  modelPickerOpen: false,
  isDesktop: true,
  isWeb: false,
} as const;

export function usePublishFocusedChatShortcutContext(threadKey: string | null, read: ReadContext) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the published reader when this conversation gives up keyboard ownership
  useLayoutEffect(
    () => () => {
      const current = focusedChat.getState();
      if (current?.threadKey === threadKey && current.read === read) {
        focusedChat.setState(null, true);
      }
    },
    [threadKey, read],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates desktop shortcut forwarding when the focused chat's committed context changes
  useLayoutEffect(() => {
    if (threadKey === null) return;
    const guest = window.desktopBridge?.preview ? { ...read(null), ...guestShortcutFocus } : null;
    const current = focusedChat.getState();
    if (
      current?.threadKey === threadKey &&
      current.read === read &&
      shallow(current.guest, guest)
    ) {
      return;
    }
    focusedChat.setState({ threadKey, read, guest }, true);
  });
}

export function readFocusedChatShortcutContext(
  threadKey: string | null,
  target: EventTarget | null,
) {
  const current = focusedChat.getState();
  return current?.threadKey === threadKey ? current.read(target) : undefined;
}

export function useGuestChatShortcutContext(threadKey: string | null) {
  return useStore(focusedChat, (current) =>
    current?.threadKey === threadKey ? current.guest : null,
  );
}
