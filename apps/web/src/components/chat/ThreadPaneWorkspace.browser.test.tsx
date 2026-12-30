import { RegistryContext } from "@effect/atom-react";
import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { Profiler } from "react";
import { expect, it, vi } from "vite-plus/test";

import { shellOf, threadWithHistory } from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";
import { environmentCatalog } from "../../connection/catalog";
import { openPaneGroup, removePaneMember } from "../../paneGroups";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { ThreadPaneWorkspace } from "./ThreadPaneWorkspace";

it.each([8, 1024])("ignores unrelated quiet-shell updates with %i threads", async (count) => {
  const environmentId = EnvironmentId.make("pane-cost");
  const threads = Array.from({ length: count }, (_, index) =>
    shellOf(threadWithHistory(`thread-${index}`, 0)),
  );
  const [first, second, unrelated] = threads;
  if (!first || !second || !unrelated) throw new Error("Expected three distinct threads");
  const focused = scopeThreadRef(environmentId, first.id);
  const focusedKey = scopedThreadKey(focused);
  const group = [focusedKey, scopedThreadKey(scopeThreadRef(environmentId, second.id))];
  using cleanup = new DisposableStack();
  cleanup.defer(() => removePaneMember(focusedKey));
  const catalog = {
    isReady: true,
    entries: new Map([
      [
        environmentId,
        {
          target: new PrimaryConnectionTarget({
            environmentId,
            label: "Pane cost",
            httpBaseUrl: "https://example.test",
            wsBaseUrl: "wss://example.test",
          }),
          profile: Option.none(),
          enabled: true,
        },
      ],
    ]),
  };
  const snapshot = {
    schemaVersion: 1 as const,
    snapshotSequence: 0,
    projects: [],
    threads,
    archivedThreads: [],
  };
  const source = Atom.make(snapshot);
  const registry = AtomRegistry.make();
  cleanup.defer(() => registry.dispose());
  using _catalog = vi.spyOn(environmentCatalog.catalogValueAtom, "read").mockReturnValue(catalog);
  using _snapshot = vi
    .spyOn(threadEnvironment.snapshotAtom(environmentId), "read")
    .mockImplementation((get) => get(source));
  using quiet = vi.spyOn(environmentThreadShells.quietThreadShellsAtom, "read");
  const index = environmentThreadShells.environmentThreadIndexAtom(environmentId);
  const readIndex = index.read;
  const lookups = vi.fn();
  using indexed = vi.spyOn(index, "read").mockImplementation((get) => {
    const rows = readIndex(get);
    const getRow = rows.get.bind(rows);
    cleanup.use(
      vi.spyOn(rows, "get").mockImplementation((id) => {
        lookups(id);
        return getRow(id);
      }),
    );
    return rows;
  });
  const commits = vi.fn();
  const workspace = (thread: typeof focused | null) => (
    <RegistryContext.Provider value={registry}>
      <Profiler id="pane-workspace" onRender={commits}>
        <ThreadPaneWorkspace active={false} focusedThread={thread} renderThread={() => "Pane"}>
          Single conversation
        </ThreadPaneWorkspace>
      </Profiler>
    </RegistryContext.Provider>
  );
  let updates = 0;
  const changeUnrelatedThread = () => {
    const next = [...threads];
    next[2] = { ...unrelated, title: `Unrelated update ${++updates}` };
    registry.set(source, { ...snapshot, threads: next });
  };

  await using screen = await render(workspace(null));
  for (const thread of [null, focused]) {
    await screen.rerender(workspace(thread));
    commits.mockClear();
    await act(changeUnrelatedThread);
    expect.soft(commits).not.toHaveBeenCalled();
  }
  expect.soft(indexed).not.toHaveBeenCalled();

  await act(() => openPaneGroup(group));
  await expect.element(screen.getByText("Pane")).toBeInTheDocument();
  commits.mockClear();
  lookups.mockClear();
  await act(changeUnrelatedThread);
  expect.soft(commits).not.toHaveBeenCalled();
  expect.soft(lookups.mock.calls.flat().sort()).toEqual([first.id, second.id].sort());
  expect(quiet.mock.results.map(({ value }) => value.length)).toEqual([]);
});
