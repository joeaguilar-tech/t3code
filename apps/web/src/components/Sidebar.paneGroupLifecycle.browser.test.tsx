import { createMemoryHistory } from "@tanstack/react-router";
import { ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/components/ChatView";
import { AppRoot } from "~/AppRoot";
import { __setClientSettingsForTests, getClientSettings } from "~/hooks/useSettings";
import { getPaneGroup, openPaneGroup, removePaneMember } from "~/paneGroups";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  ENVIRONMENT_ID,
  emitShellThreadRemoval,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/hooks/useHandleNewThread"), async (original) => ({
  ...(await original()),
  useNewThreadHandler: () => () => new Promise<never>(() => {}),
}));

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

const scoped = (id: string) => `${ENVIRONMENT_ID}:${id}`;

function seedGroup(...ids: string[]) {
  const keys = ids.map(scoped);
  openPaneGroup(keys);
  return { [Symbol.dispose]: () => keys.forEach(removePaneMember) };
}

async function mountSidebar(path = "/") {
  const disposal = new AsyncDisposableStack();
  try {
    const previousSettings = getClientSettings();
    disposal.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    appAtomRegistry.reset();
    await page.viewport(2400, 1000);
    const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
    await router.load();
    const screen = disposal.use(
      await render(<AppRoot router={router} />, {
        // AppRoot brings its own router.
        router: false,
      }),
    );
    const toggle = screen.getByRole("button", { name: "Toggle main sidebar" }).first();
    if (toggle.element().getAttribute("aria-pressed") === "false") {
      await userEvent.click(toggle);
    }
    return { screen, [Symbol.asyncDispose]: () => disposal.disposeAsync() };
  } catch (error) {
    await disposal.disposeAsync();
    throw error;
  }
}

it("dissolves a group when deletion arrives from another client", async () => {
  const first = threadWithHistory("lifecycle-first", 1);
  const second = threadWithHistory("lifecycle-second", 1);
  using _environment = installFakeEnvironment([first, second]);
  using _group = seedGroup(first.id, second.id);
  await using app = await mountSidebar();
  const firstRow = app.screen.getByRole("button", { name: /^Thread lifecycle-first/ });
  const secondRow = app.screen.getByRole("button", { name: /^Thread lifecycle-second/ });
  const marker = firstRow.getByLabelText(/Pane group/);
  await expect.element(marker).toBeVisible();
  await expect.element(secondRow).toBeVisible();

  await emitShellThreadRemoval(second.id);
  await expect.element(secondRow).not.toBeInTheDocument();
  await expect.element(marker, { timeout: 3000 }).not.toBeInTheDocument();
  expect(getPaneGroup(scoped(first.id))).toBeNull();
});

it("reconciles an archive or deletion missed offline and retains an omitted active member", async () => {
  const first = threadWithHistory("recovery-first", 1);
  const omitted = { ...threadWithHistory("recovery-omitted", 1), olderSettled: true as const };
  const gone = ThreadId.make("recovery-gone");
  using _environment = installFakeEnvironment([first, omitted]);
  using _group = seedGroup(first.id, omitted.id, gone);
  await using app = await mountSidebar(`/${ENVIRONMENT_ID}/${first.id}`);
  const marker = app.screen
    .getByRole("button", { name: /^Thread recovery-first/ })
    .getByLabelText(/Pane group/);
  await expect.element(marker, { timeout: 3000 }).toHaveAccessibleName(/2 threads/);
  expect(getPaneGroup(scoped(first.id))?.members).toEqual([scoped(first.id), scoped(omitted.id)]);

  await expect.element(app.screen.getByText(`Answer 0 for ${first.id}.`)).toBeVisible();
  await expect
    .element(app.screen.getByText(`Answer 0 for ${omitted.id}.`), { timeout: 3000 })
    .toBeVisible();
});

it("describes the pane group when navigating sidebar search with arrow keys", async () => {
  const first = threadWithHistory("search-pane-one", 1);
  const second = threadWithHistory("search-pane-two", 1);
  using _environment = installFakeEnvironment([first, second]);
  using _group = seedGroup(first.id, second.id);
  await using app = await mountSidebar();

  const search = app.screen.getByRole("combobox", { name: "Search threads" });
  await userEvent.fill(search, "search-pane");
  const results = app.screen
    .getByRole("listbox", { name: "Thread search results" })
    .getByRole("option");
  await expect.element(results.nth(1)).toBeVisible();
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(search).toHaveFocus();
  const highlighted = results.nth(1);
  await expect.element(highlighted).toHaveAttribute("aria-selected", "true");
  expect(search.element().getAttribute("aria-activedescendant")).toBe(highlighted.element().id);
  const otherTitle = highlighted.element().getAttribute("aria-label")?.includes(first.title)
    ? second.title
    : first.title;
  expect(highlighted.element()).toHaveAccessibleDescription(
    new RegExp(`Pane group [A-Z]+, 2 threads.*${otherTitle}`),
  );
});
