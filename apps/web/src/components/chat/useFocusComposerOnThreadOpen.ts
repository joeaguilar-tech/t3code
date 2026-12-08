import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useEffect } from "react";

import { restoreFocusOnThreadEnter } from "../../lib/terminalFocus";

/** Restores thread focus as soon as the composer mounts. */
export function useFocusComposerOnThreadOpen(
  threadRef: ScopedThreadRef | null,
  root: HTMLElement | null,
  enabled: boolean,
  terminalOpen: boolean,
  focusComposer: () => void,
  consumeInteractionPromotion?: (threadKey: string) => boolean,
) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores DOM focus on thread entry and after the drawer opens or closes
  useEffect(() => {
    if (!threadRef || !enabled || !root) return;
    return restoreFocusOnThreadEnter(threadRef, {
      root,
      preserveFocus: consumeInteractionPromotion?.(scopedThreadKey(threadRef)) === true,
      focusComposer: () => {
        // Keep focus on a sidebar rename input, the draft project picker trigger, or this pane.
        const active = root.ownerDocument.activeElement;
        if (
          active?.matches("[data-sidebar-row] input, [data-draft-project-trigger]") ||
          root.contains(active)
        )
          return;
        focusComposer();
      },
    });
  }, [
    threadRef,
    root,
    enabled,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Drawer visibility changes also restore focus after explicit open/close actions.
    terminalOpen,
    focusComposer,
    consumeInteractionPromotion,
  ]);
}
