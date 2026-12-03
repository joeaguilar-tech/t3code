import { createContext } from "react";
import type { ChatTerminalDrawersProps } from "./ChatTerminalDrawers";

export interface PaneTerminalDrawers {
  readonly column: HTMLDivElement;
  readonly props: ChatTerminalDrawersProps;
}

export const ChatPaneContext = createContext<{
  readonly focused: boolean;
  readonly consumeInteractionPromotion: (threadKey: string) => boolean;
  readonly panelHost: HTMLElement | null;
  readonly row: HTMLElement | null;
  readonly setTerminalDrawers: (drawers: PaneTerminalDrawers) => () => void;
} | null>(null);
