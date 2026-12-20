import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { readThreadInlinePanelWidth } from "../../hooks/usePreviewPanelInlineSize";
import { useClientSettings } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { observeResize } from "../../lib/observeResize";
import { notifyPaneWorkspaceChanged, setPaneWorkspace } from "../../lib/panePlacement";
import { usePaneGroup } from "../../paneGroups";
import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "../../rightPanelLayout";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { registerCommands, registerMenuAction } from "../../shortcuts/dispatcher";
import { readFocusedChatShortcutContext } from "../../shortcuts/focusedChatShortcutContext";
import { readPaneThreadEligibility, visiblePaneMembersAtom } from "../../state/panePlacement";
import { buildThreadRouteParams } from "../../threadRoutes";
import { getFittingChatPanes, getVisibleChatPanes } from "./chatCanvasLayout";
import { ChatPaneContext, type PaneTerminalDrawers } from "./chatPaneContext";
import { ChatTerminalDrawers } from "./ChatTerminalDrawers";

export function ThreadPaneWorkspace({
  active,
  focusedThread,
  renderThread,
  children,
}: {
  active: boolean;
  focusedThread: ScopedThreadRef | null;
  renderThread: (thread: ScopedThreadRef) => ReactNode;
  children: ReactNode;
}) {
  const navigate = useNavigate();
  const focusedKey = focusedThread ? scopedThreadKey(focusedThread) : null;
  const groupMembers = usePaneGroup(focusedKey)?.members;
  const members = useAtomValue(visiblePaneMembersAtom(groupMembers));
  const panelMaximized = useRightPanelStore((state) => {
    const panel = selectThreadRightPanelState(state.byThreadKey, focusedThread);
    return panel.isOpen && panel.maximized === true;
  });
  const [row, setRow] = useState<HTMLDivElement | null>(null);
  const [track, setTrack] = useState<HTMLDivElement | null>(null);
  const [widthProbe, setWidthProbe] = useState<HTMLDivElement | null>(null);
  const [panelHost, setPanelHost] = useState<HTMLDivElement | null>(null);
  const [capacity, setCapacity] = useState(1);
  const [terminalDrawers, setTerminal] = useState<PaneTerminalDrawers | null>(null);
  const [terminalHost] = useState(() => {
    if (typeof document === "undefined") return null;
    const host = document.createElement("div");
    host.className = "contents";
    return host;
  });
  const setTerminalDrawers = useStableCallback((drawers: PaneTerminalDrawers) => {
    setTerminal(drawers);
    return () => setTerminal((current) => (current === drawers ? null : current));
  });
  const terminalColumn = terminalDrawers?.column;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves the existing drawer portal to the focused pane while retaining its terminal sessions
  useLayoutEffect(() => {
    if (!terminalHost || !terminalColumn) return;
    terminalColumn.append(terminalHost);
    return () => terminalHost.remove();
  }, [terminalColumn, terminalHost]);
  const pendingPlacement = useRef<{ target: ScopedThreadRef; originKey: string | null } | null>(
    null,
  );
  const measureTrackWidth = (availableWidth: number) => {
    const paneWidth = widthProbe?.getBoundingClientRect().width ?? 0;
    if (paneWidth <= 0) return 1;
    return getFittingChatPanes(availableWidth, {
      comfortableTextWidth: paneWidth,
      paneInlinePadding: 0,
      separatorWidth: 1,
    });
  };
  const measure = useStableCallback(() =>
    measureTrackWidth(track?.getBoundingClientRect().width ?? 0),
  );
  const sharedPanelWidth = useClientSettings((settings) => settings.sharedPanelWidth);
  const measureCapacity = useStableCallback((targetKey: string | undefined) => {
    if (!row) return 1;
    const rowWidth = row.getBoundingClientRect().width;
    const target = targetKey ? parseScopedThreadKey(targetKey) : null;
    const panel = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, target);
    if (panel.isOpen && panel.maximized) return 1;
    if (
      panel.isOpen &&
      targetKey &&
      !window.matchMedia(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY).matches
    ) {
      const livePanelWidth =
        targetKey === focusedKey
          ? (panelHost?.querySelector('[data-preview-panel-mode="inline"]')?.getBoundingClientRect()
              .width ?? 0)
          : 0;
      const panelWidth = Math.max(
        livePanelWidth,
        readThreadInlinePanelWidth(
          targetKey,
          row.clientWidth,
          sharedPanelWidth,
        ),
      );
      return measureTrackWidth(rowWidth - panelWidth);
    }
    return measureTrackWidth(rowWidth);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the actual track after the sidebar and inline right panel take their space
  useLayoutEffect(() => {
    if (!track || !widthProbe) return;
    const readCapacity = () => {
      setCapacity(measure());
      notifyPaneWorkspaceChanged();
    };
    readCapacity();
    return observeResize(row ? [row, track, widthProbe] : [track, widthProbe], readCapacity);
  }, [row, track, widthProbe, measure]);

  const interactionPromotion = useRef<string | null>(null);
  const consumeInteractionPromotion = useStableCallback((key: string) => {
    if (interactionPromotion.current !== key) return false;
    interactionPromotion.current = null;
    return true;
  });
  const navigateTo = useStableCallback(
    (thread: ScopedThreadRef, replace: boolean, fromInteraction = false) => {
      const key = scopedThreadKey(thread);
      if (key === focusedKey) return;
      interactionPromotion.current = fromInteraction ? key : null;
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(thread),
        replace,
      });
    },
  );
  const show = useStableCallback((target: ScopedThreadRef) => {
    if (readPaneThreadEligibility(scopedThreadKey(target)) === "eligible") {
      pendingPlacement.current = null;
      navigateTo(target, false);
    } else {
      pendingPlacement.current = { target, originKey: focusedKey };
    }
  });
  const visible =
    focusedKey !== null && members.includes(focusedKey)
      ? getVisibleChatPanes(members, focusedKey, panelMaximized ? 1 : capacity)
      : [];
  const canCycle = visible.length > 1;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the current chat track with client-local placement entry points
  useLayoutEffect(() => {
    if (!active || !track) return;
    return () => setPaneWorkspace(null);
  }, [active, track]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates the synchronous capacity snapshot used by sidebar and agent placement
  useLayoutEffect(() => {
    if (!active || !track) return;
    setPaneWorkspace({
      canCycle,
      focusedThreadKey: focusedKey,
      measureCapacity,
      eligibility: readPaneThreadEligibility,
      show,
    });
  }, [active, track, canCycle, focusedKey, measureCapacity, show]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows a committed launch when its eligible thread shell arrives
  useLayoutEffect(() => {
    const pending = pendingPlacement.current;
    if (!active || !pending) return;
    const targetKey = scopedThreadKey(pending.target);
    if (pending.originKey !== focusedKey || !groupMembers?.includes(targetKey)) {
      pendingPlacement.current = null;
    } else if (members.includes(targetKey)) {
      pendingPlacement.current = null;
      navigateTo(pending.target, false);
    }
  }, [active, focusedKey, groupMembers, members, navigateTo]);

  const cycle = useStableCallback((direction: number) => {
    if (!active || focusedKey === null || !canCycle || isCommandPaletteOpen()) return false;
    const index = visible.indexOf(focusedKey);
    const nextKey = visible[(index + direction + visible.length) % visible.length];
    const target = nextKey ? parseScopedThreadKey(nextKey) : null;
    if (!target) return false;
    navigateTo(target, true);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers pane cycling for the workspace keyboard and desktop guest forwarding
  useLayoutEffect(() => {
    if (!active || !canCycle) return;
    const unregister = registerCommands(
      {
        "threadPane.focusNext": (event) => {
          if (event.repeat || cycle(1) !== false) event.preventDefault();
          else return false;
        },
        "threadPane.focusPrevious": (event) => {
          if (event.repeat || cycle(-1) !== false) event.preventDefault();
          else return false;
        },
      },
      {
        capture: true,
        context: (event) => readFocusedChatShortcutContext(focusedKey, event.target),
      },
    );
    const unregisterNext = registerMenuAction("threadPane.focusNext", () => cycle(1));
    const unregisterPrevious = registerMenuAction("threadPane.focusPrevious", () => cycle(-1));
    return () => {
      unregister();
      unregisterNext();
      unregisterPrevious();
    };
  }, [active, canCycle, cycle, focusedKey]);

  return (
    <div ref={setRow} className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
      <div
        ref={setTrack}
        inert={panelMaximized}
        className={
          panelMaximized
            ? "relative flex w-0 overflow-hidden"
            : "relative flex min-w-0 flex-1 gap-px bg-border"
        }
      >
        <div
          ref={setWidthProbe}
          className="pointer-events-none invisible absolute h-0"
          style={{ width: "calc(var(--chat-comfortable-width, 46rem) + 6rem)" }}
        />
        {visible.length > 0 ? (
          visible.map((key) => {
            const thread = parseScopedThreadKey(key);
            if (thread === null) return null;
            const focused = key === focusedKey;
            const promote = () => {
              if (active && !focused) navigateTo(thread, true, true);
            };
            return (
              <div
                key={key}
                data-thread-pane={key}
                data-thread-pane-focused={focused}
                data-workspace-unavailable={!focused || undefined}
                className="flex min-w-0 flex-1"
                onPointerDownCapture={promote}
                onFocusCapture={promote}
              >
                <ChatPaneContext
                  value={{
                    focused,
                    panelHost,
                    row,
                    setTerminalDrawers,
                    consumeInteractionPromotion,
                  }}
                >
                  {renderThread(thread)}
                </ChatPaneContext>
              </div>
            );
          })
        ) : (
          <ChatPaneContext
            value={{
              focused: true,
              panelHost,
              row,
              setTerminalDrawers,
              consumeInteractionPromotion,
            }}
          >
            {children}
          </ChatPaneContext>
        )}
      </div>
      <div ref={setPanelHost} className="contents" />
      {terminalHost && terminalDrawers
        ? createPortal(<ChatTerminalDrawers {...terminalDrawers.props} />, terminalHost)
        : null}
    </div>
  );
}
