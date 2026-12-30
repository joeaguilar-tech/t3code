import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { arrayElementsEqual, threadKey } from "@t3tools/client-runtime/state/entities";
import { threadFamilyRead, isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { environmentCatalog } from "../connection/catalog";
import {
  notifyPaneWorkspaceChanged,
  preparePanePlacement,
  type PanePlacementRejection,
  type PanePlacementRequest,
  type PaneThreadEligibility,
} from "../lib/panePlacement";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentShell } from "./shell";
import { environmentThreadShells, threadFamilies } from "./threads";

const paneThreadShellEligibilityAtom = Atom.family((key: string) => {
  const ref = parseScopedThreadKey(key);
  return Atom.make((get): PaneThreadEligibility => {
    if (!ref) return "ineligible";
    const { environmentId, threadId } = ref;
    const entry = get(environmentCatalog.catalogValueAtom).entries.get(environmentId);
    if (!entry?.enabled || entry.unsupportedReason !== undefined) return "ineligible";

    const thread = get(environmentThreadShells.environmentThreadIndexAtom(environmentId)).get(
      threadId,
    );
    if (thread === undefined) return "unknown";
    return thread.archivedAt !== null ||
      thread.deletedAt != null ||
      isShownUnderParent(
        ref,
        thread.lineage,
        get(environmentThreadShells.delegatedUnderParentAtom),
      ) ||
      get(environmentThreadShells.hiddenThreadKeysAtom).has(threadKey(ref))
      ? "ineligible"
      : "eligible";
  }).pipe(Atom.withLabel(`pane-thread-shell-eligibility:${key}`));
});

const emptyPaneMembersAtom = Atom.make<readonly string[]>([]);

export const visiblePaneMembersAtom = Atom.family((members: readonly string[] | undefined) => {
  if (!members) return emptyPaneMembersAtom;
  return Atom.make((get): readonly string[] =>
    members.filter((key) => get(paneThreadShellEligibilityAtom(key)) === "eligible"),
  ).pipe(
    Atom.withEquality<readonly string[]>(arrayElementsEqual),
    Atom.withLabel("visible-pane-members"),
  );
});

export function readPaneThreadEligibility(key: string): PaneThreadEligibility {
  const status = appAtomRegistry.get(paneThreadShellEligibilityAtom(key));
  if (status !== "unknown") return status;
  const ref = parseScopedThreadKey(key);
  if (!ref) return "ineligible";
  const { environmentId, threadId } = ref;
  const shell = appAtomRegistry.get(environmentShell.stateValueAtom(environmentId));
  return shell.removedAt.has(threadId) ||
    Option.exists(shell.snapshot, (snapshot) =>
      snapshot.archivedThreads.some((thread) => thread.id === threadId),
    )
    ? "ineligible"
    : "unknown";
}

const newPaneTargetUnavailable = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): PanePlacementRejection | undefined => {
    const entry = get(environmentCatalog.catalogValueAtom).entries.get(environmentId);
    if (!entry?.enabled || entry.unsupportedReason !== undefined) return "ineligible-thread";
    const connection = AsyncResult.getOrElse(
      get(environmentCatalog.stateAtom(environmentId)),
      () => null,
    );
    if (connection?.phase !== "connected") return "client-unavailable";
  }),
);

export const prepareAgentPanePlacement = Effect.fn("PanePlacement.prepare")(function* (
  input: PanePlacementRequest,
) {
  if (input.kind === "new" && input.threadKey !== undefined) {
    const ref = parseScopedThreadKey(input.threadKey);
    if (!ref) return { ok: false, reason: "ineligible-thread" } as const;
    const availability = newPaneTargetUnavailable(ref.environmentId);
    yield* Effect.acquireRelease(
      Effect.sync(() => appAtomRegistry.subscribe(availability, notifyPaneWorkspaceChanged)),
      (unsubscribe) => Effect.sync(unsubscribe),
    );
    return preparePanePlacement({
      ...input,
      targetUnavailable: () => appAtomRegistry.get(availability),
    });
  }
  if (input.kind !== "existing" || readPaneThreadEligibility(input.threadKey) !== "unknown") {
    return preparePanePlacement(input);
  }
  const ref = parseScopedThreadKey(input.threadKey);
  if (!ref) return { ok: false, reason: "ineligible-thread" } as const;
  const { environmentId, threadId } = ref;
  yield* Effect.acquireRelease(
    Effect.sync(() => threadFamilies.mount(appAtomRegistry, environmentId, threadId)),
    (release) => Effect.sync(release),
  );
  const read = yield* AtomRegistry.toStream(
    appAtomRegistry,
    threadFamilies.familyAtom(environmentId, threadId),
  ).pipe(
    Stream.map(threadFamilyRead),
    Stream.filter((status) => status !== "pending"),
    Stream.runHead,
    Effect.timeoutOption("15 seconds"),
  );
  if (!Option.contains(Option.flatten(read), "settled"))
    return { ok: false, reason: "client-unavailable" } as const;
  return preparePanePlacement(input);
});
