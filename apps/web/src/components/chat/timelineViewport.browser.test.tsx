import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { attachTimelineViewport } from "./timelineViewport";

describe("attachTimelineViewport", () => {
  it("routes body scroll keys only to the focused pane and local keys to their viewport", async () => {
    await using screen = await render(
      <div style={{ display: "flex" }}>
        {[true, false].map((focused) => (
          <div
            key={String(focused)}
            data-testid={String(focused)}
            data-thread-pane-focused={focused}
            tabIndex={0}
            style={{ height: 150, width: 300, overflowY: "auto" }}
          >
            <div style={{ height: 900 }}>Message text</div>
          </div>
        ))}
      </div>,
      { router: false },
    );
    const first = screen.getByTestId("true").element();
    const second = screen.getByTestId("false").element();
    using cleanup = new DisposableStack();
    const navigated: string[] = [];
    for (const viewport of [first, second]) {
      if (!(viewport instanceof HTMLDivElement)) throw new Error("Expected a timeline scroll div");
      const attached = attachTimelineViewport(viewport);
      cleanup.defer(attached.dispose);
      attached.subscribe((input) => {
        if (input.source === "key") navigated.push(viewport.dataset.testid!);
      });
      expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight);
    }

    await userEvent.keyboard("{PageUp}");
    expect.soft(navigated.splice(0)).toEqual(["true"]);
    document.documentElement.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Home", bubbles: true }),
    );
    expect.soft(navigated.splice(0)).toEqual(["true"]);

    second.focus();
    await userEvent.keyboard("{ArrowUp}");
    expect(navigated.splice(0)).toEqual(["false"]);

    first.dataset.threadPaneFocused = "false";
    second.dataset.threadPaneFocused = "true";
    second.blur();
    await userEvent.keyboard("{PageUp}");
    expect(navigated).toEqual(["false"]);
  });

  it("reports a scrollbar press but not a click on the scroller's empty padding", async () => {
    await using screen = await render(
      <div
        data-testid="timeline"
        style={{ height: 300, width: 400, overflowY: "auto", padding: "0 42px" }}
      >
        <div style={{ height: 1200 }} />
      </div>,
      { router: false },
    );
    const timeline = screen.getByTestId("timeline").element() as HTMLElement;
    const viewport = attachTimelineViewport(timeline);
    const navigations: unknown[] = [];
    viewport.subscribe((navigation) => navigations.push(navigation));

    await userEvent.click(screen.getByTestId("timeline"), { position: { x: 10, y: 150 } });
    await userEvent.click(screen.getByTestId("timeline"), {
      position: { x: timeline.offsetWidth - 2, y: 150 },
    });

    expect(navigations).toEqual([
      { source: "pointer", onScrollbar: false },
      { source: "pointer", onScrollbar: true },
    ]);
    viewport.dispose();
  });
});
