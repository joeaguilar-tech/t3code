import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useContext, useEffect } from "react";

import { environmentCatalog } from "../connection/catalog";
import { removePaneMember, usePaneGroups } from "../paneGroups";
import { serverEnvironment } from "../state/server";
import { environmentShell } from "../state/shell";
import { environmentThreadShells, threadFamilies } from "../state/threads";

const ineligiblePaneMemberAtom = Atom.family((key: string) => {
  const ref = parseScopedThreadKey(key);
  return Atom.make((get) => {
    if (ref === null) return false;
    const { environmentId, threadId } = ref;
    const entry = get(environmentCatalog.catalogValueAtom).entries.get(environmentId);
    if (!entry?.enabled || entry.unsupportedReason !== undefined) return false;

    const shell = get(environmentShell.stateValueAtom(environmentId));
    if (shell.status !== "live") return false;
    const thread = get(environmentThreadShells.environmentThreadIndexAtom(environmentId)).get(
      threadId,
    );
    if (thread !== undefined) {
      return thread.archivedAt !== null || !isListedThreadLineage(thread.lineage);
    }
    // The active shell emits a removal for both deletions and archives, even for omitted rows.
    if (shell.removedAt.has(threadId)) return true;
    if (
      Option.exists(shell.snapshot, (snapshot) =>
        snapshot.archivedThreads.some((row) => row.id === threadId),
      )
    )
      return true;

    // A fresh shell can omit active threads. Require a settled server read for this generation.
    if (get(serverEnvironment.configValueAtom(environmentId))?.shellThreadFamilies !== true)
      return false;
    const family = get(threadFamilies.familyAtom(environmentId, threadId));
    return (
      AsyncResult.isSuccess(family) &&
      !family.waiting &&
      !family.value.threads.some(
        (row) =>
          row.id === threadId && row.archivedAt === null && isListedThreadLineage(row.lineage),
      )
    );
  }).pipe(Atom.withLabel(`pane-group-member-ineligible:${key}`));
});

function PaneGroupMemberLifecycle({ memberKey }: { memberKey: string }) {
  const registry = useContext(RegistryContext);
  const atom = ineligiblePaneMemberAtom(memberKey);
  const ineligible = useAtomValue(atom);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reconcile server lifecycle with session storage
  useEffect(() => {
    if (ineligible && registry.get(atom)) removePaneMember(memberKey);
  }, [atom, ineligible, memberKey, registry]);

  return null;
}

export function PaneGroupLifecycle() {
  return usePaneGroups().flatMap((group) =>
    group.members.map((key) => <PaneGroupMemberLifecycle key={key} memberKey={key} />),
  );
}
