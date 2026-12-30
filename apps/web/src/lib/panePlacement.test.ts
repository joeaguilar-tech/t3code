import { describe, expect, it, vi } from "vite-plus/test";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { getPaneGroup, openPaneGroup, removePaneMember } from "../paneGroups";
import {
  preparePanePlacement,
  setPaneWorkspace,
  type PaneThreadEligibility,
} from "./panePlacement";

describe("sidebar group placement", () => {
  it("keeps focus on a selected member while preserving sidebar order", () => {
    const environmentId = EnvironmentId.make("local");
    const first = { environmentId, threadId: ThreadId.make("first") };
    const second = { environmentId, threadId: ThreadId.make("second") };
    const keys = [scopedThreadKey(first), scopedThreadKey(second)];
    const anchor = scopedThreadKey(second);
    const show = vi.fn();
    setPaneWorkspace({
      focusedThreadKey: anchor,
      measureCapacity: () => 2,
      eligibility: (key) => (keys.includes(key) ? "eligible" : "unknown"),
      show,
    });
    try {
      const lease = preparePanePlacement({ kind: "group", memberKeys: keys });
      expect(lease.ok && lease.commit()).toBe(true);
      expect(show).toHaveBeenCalledWith(second, anchor);
      expect(getPaneGroup(anchor)?.members).toEqual(keys);
    } finally {
      removePaneMember(anchor);
      setPaneWorkspace(null);
    }
  });
});

it("reserves capacity for concurrent placements until a claim is committed or released", () => {
  const environmentId = EnvironmentId.make("local");
  const anchor = { environmentId, threadId: ThreadId.make("anchor") };
  const first = { environmentId, threadId: ThreadId.make("first-launch") };
  const second = { environmentId, threadId: ThreadId.make("second-launch") };
  const anchorKey = scopedThreadKey(anchor);
  const firstKey = scopedThreadKey(first);
  const secondKey = scopedThreadKey(second);
  const show = vi.fn();
  setPaneWorkspace({
    focusedThreadKey: anchorKey,
    measureCapacity: () => 2,
    eligibility: (key) => (key === anchorKey ? "eligible" : "unknown"),
    show,
  });
  using _workspace = {
    [Symbol.dispose]() {
      setPaneWorkspace(null);
      removePaneMember(anchorKey);
    },
  };

  const firstLease = preparePanePlacement({ kind: "new", threadKey: firstKey });
  expect(firstLease.ok).toBe(true);
  if (!firstLease.ok) return;
  const secondRequest = { kind: "new", anchorKey, threadKey: secondKey } as const;
  expect(preparePanePlacement(secondRequest)).toEqual({ ok: false, reason: "insufficient-space" });
  firstLease.release();
  expect(firstLease.commit(first)).toBe(false);

  const secondLease = preparePanePlacement(secondRequest);
  expect(secondLease.ok).toBe(true);
  if (!secondLease.ok) return;
  expect(secondLease.commit(second)).toBe(true);
  expect(secondLease.commit(second)).toBe(true);
  expect(show).toHaveBeenCalledExactlyOnceWith(second, anchorKey);
  expect(getPaneGroup(anchorKey)?.members).toEqual([anchorKey, secondKey]);
  expect(preparePanePlacement({ kind: "new", threadKey: firstKey })).toEqual({
    ok: false,
    reason: "insufficient-space",
  });
  removePaneMember(secondKey);
  const next = preparePanePlacement({ kind: "new", threadKey: firstKey });
  expect(next.ok).toBe(true);
  if (next.ok) next.release();
});

it("counts omitted saved members while their eligibility is unknown", () => {
  const environmentId = EnvironmentId.make("local");
  const anchorKey = scopedThreadKey({ environmentId, threadId: ThreadId.make("saved-anchor") });
  const olderKey = scopedThreadKey({ environmentId, threadId: ThreadId.make("saved-older") });
  const targetKey = scopedThreadKey({ environmentId, threadId: ThreadId.make("saved-target") });
  openPaneGroup([anchorKey, olderKey]);
  let olderEligibility: PaneThreadEligibility = "unknown";
  setPaneWorkspace({
    focusedThreadKey: anchorKey,
    measureCapacity: () => 2,
    eligibility: (key) =>
      key === anchorKey ? "eligible" : key === olderKey ? olderEligibility : "unknown",
    show: vi.fn(),
  });
  try {
    expect(preparePanePlacement({ kind: "new", threadKey: targetKey })).toEqual({
      ok: false,
      reason: "insufficient-space",
    });
    olderEligibility = "ineligible";
    const next = preparePanePlacement({ kind: "new", threadKey: targetKey });
    expect(next.ok).toBe(true);
    if (next.ok) next.release();
  } finally {
    removePaneMember(anchorKey);
    setPaneWorkspace(null);
  }
});

it("rejects commit after navigating away from the reserved group", () => {
  const environmentId = EnvironmentId.make("local");
  const anchorKey = scopedThreadKey({ environmentId, threadId: ThreadId.make("from") });
  const elsewhereKey = scopedThreadKey({ environmentId, threadId: ThreadId.make("elsewhere") });
  const target = { environmentId, threadId: ThreadId.make("target") };
  const layout = {
    measureCapacity: () => 2,
    eligibility: (key: string): PaneThreadEligibility =>
      key === anchorKey || key === elsewhereKey ? "eligible" : "unknown",
    show: vi.fn(),
  };
  setPaneWorkspace({ ...layout, focusedThreadKey: anchorKey });
  try {
    const lease = preparePanePlacement({ kind: "new", threadKey: scopedThreadKey(target) });
    if (!lease.ok) throw new Error("Expected a reservation");
    setPaneWorkspace({ ...layout, focusedThreadKey: elsewhereKey });
    expect(lease.commit(target)).toBe(false);
    expect(getPaneGroup(anchorKey)).toBeNull();
    expect(layout.show).not.toHaveBeenCalled();
  } finally {
    removePaneMember(anchorKey);
    setPaneWorkspace(null);
  }
});
