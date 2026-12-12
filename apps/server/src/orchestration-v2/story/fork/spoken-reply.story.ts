import { assert, describe, it } from "@effect/vitest";

import { Story, Thread } from "../Story.ts";

const spoken = { version: 1, records: [], spoken: true } as const;

describe("Fork: spoken replies", () => {
  const story = Story.make({ name: "spoken-reply" });

  it.effect("adds the spoken reply note only to provider text", () => {
    const thread = Thread.ref("spoken");
    return story(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "Explain this", { context: spoken })),
      Story.turnStarts(thread, /^Explain this\n\nThis message was spoken\./),
      Story.projection(thread, ({ turnItems }) => {
        const message = turnItems.find((item) => item.type === "user_message");
        assert.equal(message?.text, "Explain this");
      }),
    );
  });

  it.effect("sends a spoken slash command verbatim", () => {
    const thread = Thread.ref("spoken-command");
    return story(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "/review", { context: spoken })),
      Story.turnStarts(thread, "/review"),
    );
  });
});
