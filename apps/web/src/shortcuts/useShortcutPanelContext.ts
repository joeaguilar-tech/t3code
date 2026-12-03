import type { ScopedThreadRef } from "@t3tools/contracts";

import { usePreviewAvailable } from "../browser/previewRuntime";
import {
  selectActiveRightPanel,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../rightPanelStore";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";

export function useShortcutPanelContext(threadRef: ScopedThreadRef | null) {
  const terminalOpen = useTerminalUiStateStore(
    (state) =>
      selectThreadTerminalUiState(state.terminalUiStateByThreadKey, threadRef).terminalOpen,
  );
  const previewSelected = useRightPanelStore(
    (state) => selectActiveRightPanel(state.byThreadKey, threadRef) === "preview",
  );
  const rightPanelOpen = useRightPanelStore(
    (state) => selectThreadRightPanelState(state.byThreadKey, threadRef).isOpen,
  );
  const previewAvailable = usePreviewAvailable(threadRef?.environmentId ?? null);
  return { terminalOpen, previewOpen: previewSelected && previewAvailable, rightPanelOpen };
}
