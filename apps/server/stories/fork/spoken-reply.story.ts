import { assert, describe, it } from "@effect/vitest";

import { Provider, Story, Thread } from "../../testkit/story/Story.ts";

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

  it.effect("adds the spoken reply note to a steer", () => {
    const thread = Thread.ref("spoken-steer");
    return story(
      Story.runningTurn(thread, "first"),
      Story.when(Thread.steer(thread, "Look here", { context: spoken })),
      Story.call(Provider.steerTurn, {
        threadId: thread,
        text: /^Look here\n\nThis message was spoken\./,
      }),
      Story.succeed(Provider.steerTurn),
    );
  });

  it.effect("adds the spoken reply note once to a restarted turn", () => {
    const thread = Thread.ref("spoken-restart");
    return story(
      Story.runningTurn(thread, "first"),
      Story.when(Thread.restart(thread, "Start over", { context: spoken })),
      Story.turnInterrupts(thread),
      Story.turnStarts(
        thread,
        /^Start over\n\nThis message was spoken\.(?![\s\S]*This message was spoken\.)/,
      ),
    );
  });
});
