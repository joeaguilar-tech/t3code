import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { useStore } from "zustand";
import { persist, type PersistStorage } from "zustand/middleware";
import { createStore } from "zustand/vanilla";

import type { StateStorage } from "./lib/storage";

export interface PaneGroup {
  readonly letter: string;
  readonly members: readonly string[];
}

interface PaneGroupState {
  readonly groups: readonly PaneGroup[];
  groupFor: (key: string | null) => PaneGroup | null;
  open: (keys: readonly string[]) => void;
  remove: (key: string) => void;
}

function findGroup(groups: readonly PaneGroup[], key: string | null): PaneGroup | null {
  return key === null ? null : (groups.find((group) => group.members.includes(key)) ?? null);
}

function nextGroupLetter(inUse: ReadonlySet<string>): string {
  for (let index = 1; ; index++) {
    let letter = "";
    for (let remaining = index; remaining > 0; remaining = Math.floor((remaining - 1) / 26)) {
      letter = String.fromCharCode(65 + ((remaining - 1) % 26)) + letter;
    }
    if (!inUse.has(letter)) return letter;
  }
}

function validMemberKey(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    return parseScopedThreadKey(value) !== null;
  } catch {
    return false;
  }
}

function normalizeGroups(value: unknown): readonly PaneGroup[] {
  if (!Array.isArray(value)) return [];
  const seenMembers = new Set<string>();
  const groups = value.flatMap((group: unknown) => {
    if (typeof group !== "object" || group === null || !("members" in group)) return [];
    if (!Array.isArray(group.members)) return [];
    const members = [...new Set(group.members.filter(validMemberKey))].filter(
      (key) => !seenMembers.has(key),
    );
    if (members.length < 2) return [];
    for (const key of members) seenMembers.add(key);
    const letter =
      "letter" in group && typeof group.letter === "string" && /^[A-Z]+$/.test(group.letter)
        ? group.letter
        : null;
    return [{ members, letter }];
  });
  const reservedLetters = new Set(
    groups.flatMap(({ letter }) => (letter === null ? [] : [letter])),
  );
  const usedLetters = new Set<string>();
  return groups.map(({ letter, members }) => {
    const assigned =
      letter !== null && !usedLetters.has(letter) ? letter : nextGroupLetter(reservedLetters);
    reservedLetters.add(assigned);
    usedLetters.add(assigned);
    return { letter: assigned, members };
  });
}

type PersistedGroups = Pick<PaneGroupState, "groups">;

function readPersistedGroups(serialized: string | null) {
  if (serialized === null) return null;
  try {
    const envelope: unknown = JSON.parse(serialized);
    if (typeof envelope !== "object" || envelope === null || !("state" in envelope)) return null;
    const { state } = envelope;
    return {
      state: {
        groups: normalizeGroups(
          typeof state === "object" && state !== null && "groups" in state
            ? state.groups
            : undefined,
        ),
      },
      ...("version" in envelope && typeof envelope.version === "number"
        ? { version: envelope.version }
        : {}),
    };
  } catch {
    return null;
  }
}

function paneGroupStorage(
  readStorage: () => StateStorage,
): PersistStorage<PersistedGroups> | undefined {
  try {
    const storage = readStorage();
    return {
      getItem: (name) => {
        const value = storage.getItem(name);
        return value instanceof Promise
          ? value.then(readPersistedGroups)
          : readPersistedGroups(value);
      },
      setItem: (name, value) => storage.setItem(name, JSON.stringify(value)),
      removeItem: (name) => storage.removeItem(name),
    };
  } catch {
    return undefined;
  }
}

function withoutMembers(
  groups: readonly PaneGroup[],
  keys: ReadonlySet<string>,
): readonly PaneGroup[] {
  return groups.flatMap((group) => {
    const members = group.members.filter((key) => !keys.has(key));
    if (members.length === group.members.length) return [group];
    return members.length < 2 ? [] : [{ ...group, members }];
  });
}

export function createPaneGroupStore(readStorage: () => StateStorage) {
  return createStore<PaneGroupState>()(
    persist(
      (set, get) => ({
        groups: [],
        groupFor: (key) => findGroup(get().groups, key),
        open: (keys) => {
          const members = [...new Set(keys.filter(validMemberKey))];
          if (members.length < 2) return;
          const { groups } = get();
          const selected = new Set(members);
          const existing = members
            .map((key) => findGroup(groups, key))
            .find((group) => group?.members.every((key) => selected.has(key)));
          if (
            existing?.members.every((key, index) => key === members[index]) &&
            existing.members.length === members.length
          )
            return;
          const remaining = withoutMembers(groups, selected);
          const letter =
            existing?.letter ?? nextGroupLetter(new Set(groups.map((group) => group.letter)));
          set({ groups: [...remaining, { letter, members }] });
        },
        remove: (key) => {
          const { groups } = get();
          if (findGroup(groups, key)) set({ groups: withoutMembers(groups, new Set([key])) });
        },
      }),
      {
        name: "t3code:thread-pane-groups",
        storage: paneGroupStorage(readStorage),
        partialize: ({ groups }) => ({ groups }),
      },
    ),
  );
}

const paneGroups = createPaneGroupStore(() => window.sessionStorage);

export function usePaneGroups(): readonly PaneGroup[] {
  return useStore(paneGroups, (state) => state.groups);
}

export function getPaneGroup(threadKey: string | null): PaneGroup | null {
  return paneGroups.getState().groupFor(threadKey);
}

export function usePaneGroup(threadKey: string | null): PaneGroup | null {
  return useStore(paneGroups, (state) => findGroup(state.groups, threadKey));
}

export function openPaneGroup(keys: readonly string[]): void {
  paneGroups.getState().open(keys);
}

export function removePaneMember(key: string): void {
  paneGroups.getState().remove(key);
}
