import { expect, it } from "vite-plus/test";

import { createMemoryStorage } from "./lib/storage";
import { createPaneGroupStore } from "./paneGroups";

const alpha = "local:alpha";
const beta = "local:beta";
const gamma = "local:gamma";
const remoteAlpha = "remote:alpha";

it("preserves the surviving group across removal and a client reload", () => {
  const storage = createMemoryStorage();
  const tab = createPaneGroupStore(() => storage);
  tab.getState().open([gamma, remoteAlpha, alpha]);

  const letter = tab.getState().groupFor(alpha)?.letter;
  expect(letter).toMatch(/^[A-Z]+$/);
  tab.getState().remove(remoteAlpha);
  const reloaded = createPaneGroupStore(() => storage);
  expect(reloaded.getState().groupFor(alpha)).toEqual({ letter, members: [gamma, alpha] });
  expect(reloaded.getState().groupFor(remoteAlpha)).toBeNull();

  reloaded.getState().remove(gamma);
  expect(reloaded.getState().groupFor(alpha)).toBeNull();
});

it("moves members between groups and preserves the identity of an expanded group", () => {
  const storage = createMemoryStorage();
  const tab = createPaneGroupStore(() => storage);
  tab.getState().open([alpha, beta]);
  const original = tab.getState().groupFor(alpha);
  expect(original?.members).toEqual([alpha, beta]);

  tab.getState().open([alpha, beta, gamma, gamma]);
  expect(tab.getState().groupFor(gamma)).toEqual({
    letter: original?.letter,
    members: [alpha, beta, gamma],
  });
  tab.getState().open([remoteAlpha, beta]);
  expect(tab.getState().groupFor(alpha)).toEqual({
    letter: original?.letter,
    members: [alpha, gamma],
  });
  const moved = tab.getState().groupFor(beta);
  expect(moved?.members).toEqual([remoteAlpha, beta]);
  expect(moved?.letter).not.toBe(original?.letter);
});

it("keeps group changes within the client storage scope", () => {
  const firstStorage = createMemoryStorage();
  const secondStorage = createMemoryStorage();
  const firstTab = createPaneGroupStore(() => firstStorage);
  const secondTab = createPaneGroupStore(() => secondStorage);
  firstTab.getState().open([beta, alpha]);

  expect(firstTab.getState().groupFor(alpha)?.members).toEqual([beta, alpha]);
  expect(secondTab.getState().groupFor(alpha)).toBeNull();
  expect(
    createPaneGroupStore(() => secondStorage)
      .getState()
      .groupFor(alpha),
  ).toBeNull();
});

const storageKey = "t3code:thread-pane-groups";

it.each(["{unfinished", '{"state":{"groups":null},"version":0}'])(
  "recovers from corrupt session data and saves the next group",
  (serialized) => {
    const storage = createMemoryStorage();
    const otherTabStorage = createMemoryStorage();
    createPaneGroupStore(() => otherTabStorage)
      .getState()
      .open([alpha, beta]);
    const originalOtherTab = otherTabStorage.getItem(storageKey);
    storage.setItem(storageKey, serialized);

    const tab = createPaneGroupStore(() => storage);
    expect(tab.getState().groups).toEqual([]);
    expect(tab.persist.hasHydrated()).toBe(true);
    expect(storage.getItem(storageKey)).toBe(serialized);
    tab.getState().open([gamma, remoteAlpha]);
    expect(
      createPaneGroupStore(() => storage)
        .getState()
        .groupFor(gamma)?.members,
    ).toEqual([gamma, remoteAlpha]);
    expect(otherTabStorage.getItem(storageKey)).toBe(originalOtherTab);
  },
);

it("repairs overlapping members and letters without losing valid group order", () => {
  const storage = createMemoryStorage();
  storage.setItem(
    storageKey,
    JSON.stringify({
      state: {
        groups: [
          { letter: "A", members: [gamma, "invalid", null, alpha, alpha] },
          { letter: "A", members: [alpha, beta, remoteAlpha] },
          { letter: "B", members: ["local:unused"] },
          { letter: "D", members: ["remote:beta", "remote:gamma"] },
        ],
        open: null,
      },
      version: 0,
    }),
  );

  const tab = createPaneGroupStore(() => storage);
  expect(tab.getState().groups).toEqual([
    { letter: "A", members: [gamma, alpha] },
    { letter: "B", members: [beta, remoteAlpha] },
    { letter: "D", members: ["remote:beta", "remote:gamma"] },
  ]);
  tab.getState().open([alpha, gamma]);
  expect(tab.getState().groupFor(gamma)?.letter).toBe("A");
});
