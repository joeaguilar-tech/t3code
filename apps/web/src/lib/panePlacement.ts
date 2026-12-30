import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useSyncExternalStore } from "react";

import { getVisibleChatPanes } from "../components/chat/chatCanvasLayout";
import { getPaneGroup, openPaneGroup } from "../paneGroups";

export type PanePlacementRequest =
  | { readonly kind: "group"; readonly memberKeys: readonly string[] }
  | { readonly kind: "existing"; readonly threadKey: string; readonly anchorKey?: string }
  | {
      readonly kind: "new";
      readonly threadKey?: string;
      readonly anchorKey?: string;
      readonly targetUnavailable?: () => PanePlacementRejection | undefined;
    };

export type PanePlacementRejection =
  | "client-unavailable"
  | "insufficient-space"
  | "ineligible-thread";

export type PanePlacementLease =
  | {
      readonly ok: true;
      revocationReason?(): PanePlacementRejection | undefined;
      commit(target?: ScopedThreadRef): boolean;
      release(): void;
    }
  | { readonly ok: false; readonly reason: PanePlacementRejection };

export type PaneThreadEligibility = "eligible" | "ineligible" | "unknown";

interface PaneWorkspace {
  readonly canCycle?: boolean;
  readonly focusedThreadKey: string | null;
  readonly measureCapacity: (targetKey: string | undefined) => number;
  readonly eligibility: (key: string) => PaneThreadEligibility;
  readonly show: (target: ScopedThreadRef, anchorKey: string | null) => void;
}

let workspace: PaneWorkspace | null = null;
const cycleListeners = new Set<() => void>();
const workspaceListeners = new Set<() => void>();

interface Claim {
  readonly anchorKey: string | null;
  readonly targetKey: string | undefined;
  readonly group: boolean;
}

const claims = new Set<Claim>();

function subscribeToPaneCycling(listener: () => void) {
  cycleListeners.add(listener);
  return () => cycleListeners.delete(listener);
}

function canCyclePanes() {
  return workspace?.canCycle === true;
}

export function useCanCycleThreadPanes(): boolean {
  return useSyncExternalStore(subscribeToPaneCycling, canCyclePanes, () => false);
}

export function setPaneWorkspace(next: PaneWorkspace | null): void {
  const couldCycle = canCyclePanes();
  workspace = next;
  if (!next) claims.clear();
  if (couldCycle !== canCyclePanes()) {
    for (const listener of cycleListeners) listener();
  }
  notifyPaneWorkspaceChanged();
}

export function subscribeToPaneWorkspace(listener: () => void): () => void {
  workspaceListeners.add(listener);
  return () => workspaceListeners.delete(listener);
}

export function notifyPaneWorkspaceChanged(): void {
  for (const listener of workspaceListeners) listener();
}

function assessPanePlacement(
  request: PanePlacementRequest,
  reservation?: Claim,
):
  | { readonly ok: true; readonly claim: Claim; readonly members: readonly string[] }
  | { readonly ok: false; readonly reason: PanePlacementRejection } {
  const current = workspace;
  if (!current) return { ok: false, reason: "client-unavailable" };
  const isGroup = request.kind === "group";
  const anchorKey = current.focusedThreadKey;
  const anchorMembers = getPaneGroup(anchorKey)?.members ?? (anchorKey ? [anchorKey] : []);
  const targetKey = isGroup
    ? (request.memberKeys.find((key) => key === anchorKey) ?? request.memberKeys[0])
    : request.threadKey;
  const members = isGroup ? [...new Set(request.memberKeys)] : anchorMembers;
  if (
    !isGroup &&
    (!anchorKey || (request.anchorKey && !anchorMembers.includes(request.anchorKey)))
  ) {
    return { ok: false, reason: "client-unavailable" };
  }
  if (
    (isGroup && members.length < 2) ||
    (anchorKey && !isGroup && current.eligibility(anchorKey) !== "eligible") ||
    members.some((key) => !parseScopedThreadKey(key)) ||
    (isGroup && members.some((key) => current.eligibility(key) !== "eligible")) ||
    (request.kind === "existing" && current.eligibility(request.threadKey) !== "eligible") ||
    (targetKey && !parseScopedThreadKey(targetKey))
  ) {
    return { ok: false, reason: "ineligible-thread" };
  }
  if (request.kind === "new") {
    const reason = request.targetUnavailable?.();
    if (reason !== undefined) return { ok: false, reason };
    if (targetKey && current.eligibility(targetKey) === "ineligible")
      return { ok: false, reason: "ineligible-thread" };
  }
  if (
    [...claims].some(
      (claim) =>
        claim !== reservation &&
        (claim.group || isGroup || !anchorMembers.includes(claim.anchorKey ?? "")),
    )
  ) {
    return { ok: false, reason: "client-unavailable" };
  }

  // An omitted saved member can become visible as soon as its shell or family arrives.
  const prospective = new Set(members.filter((key) => current.eligibility(key) !== "ineligible"));
  let unassigned = 0;
  for (const claim of claims) {
    if (claim === reservation) continue;
    if (claim.targetKey) prospective.add(claim.targetKey);
    else unassigned++;
  }
  if (targetKey) prospective.add(targetKey);
  else unassigned++;

  const capacity = current.measureCapacity(targetKey);
  if (request.kind === "existing" && anchorKey && anchorMembers.includes(request.threadKey)) {
    const visible = getVisibleChatPanes([...prospective], request.threadKey, capacity);
    if (visible.length < 2 || !visible.includes(anchorKey))
      return { ok: false, reason: "insufficient-space" };
  } else if (prospective.size + unassigned > capacity) {
    return { ok: false, reason: "insufficient-space" };
  }
  return { ok: true, claim: { anchorKey, targetKey, group: isGroup }, members };
}

export function canPlacePanes(request: PanePlacementRequest): boolean {
  return assessPanePlacement(request).ok;
}

export function preparePanePlacement(request: PanePlacementRequest): PanePlacementLease {
  const admission = assessPanePlacement(request);
  if (!admission.ok) return admission;
  const { claim, members } = admission;
  const { anchorKey, targetKey, group: isGroup } = claim;
  claims.add(claim);
  let committed = false;
  return {
    ok: true,
    revocationReason() {
      if (committed) return;
      const latest = getPaneGroup(anchorKey)?.members ?? (anchorKey ? [anchorKey] : []);
      if (!claims.has(claim) || !latest.includes(workspace?.focusedThreadKey ?? ""))
        return "client-unavailable";
      const current = assessPanePlacement(request, claim);
      if (!current.ok) return current.reason;
    },
    commit(target) {
      if (committed) return true;
      const current = workspace;
      if (!claims.has(claim) || !current) return false;
      const latest = getPaneGroup(anchorKey)?.members ?? (anchorKey ? [anchorKey] : []);
      if (!isGroup && !latest.includes(current.focusedThreadKey ?? "")) return false;
      const ref = target ?? (targetKey ? parseScopedThreadKey(targetKey) : null);
      if (!ref) return false;
      const key = scopedThreadKey(ref);
      if (targetKey && key !== targetKey) return false;
      if (isGroup && members.some((member) => current.eligibility(member) !== "eligible"))
        return false;
      if (!isGroup && anchorKey && current.eligibility(anchorKey) !== "eligible") return false;
      if (request.kind === "existing" && current.eligibility(key) !== "eligible") return false;
      if (
        request.kind === "new" &&
        (request.targetUnavailable?.() !== undefined || current.eligibility(key) === "ineligible")
      )
        return false;
      if (isGroup) openPaneGroup(members);
      else if (!latest.includes(key)) openPaneGroup([...latest, key]);
      claims.delete(claim);
      committed = true;
      current.show(ref, anchorKey);
      return true;
    },
    release() {
      claims.delete(claim);
    },
  };
}
