// oxlint-disable effecttsgo/node-builtin-import -- The release workflow pipes fork tags on stdin.
import * as NodeFS from "node:fs";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";

import { nextForkNightlyVersion, nightlyTagsToPrune } from "./nightlyRelease.ts";

class NightlyVersionError extends Schema.TaggedError<
  NightlyVersionError,
  { readonly brand: unique symbol }
>()("NightlyVersionError", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

const readTags = Effect.sync(() =>
  NodeFS.readFileSync(0, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0),
);

const version = Command.make(
  "version",
  { upstreamTag: Argument.String("upstream-tag") },
  ({ upstreamTag }) =>
    readTags.pipe(
      Effect.flatMap((tags) =>
        Effect.try({
          try: () => nextForkNightlyVersion(upstreamTag, tags),
          catch: (cause) => new NightlyVersionError({ reason: String(cause) }),
        }),
      ),
      Effect.flatMap(Console.log),
    ),
);

const prune = Command.make("prune", { keep: Argument.Int("keep") }, ({ keep }) =>
  readTags.pipe(
    Effect.map((tags) => nightlyTagsToPrune(tags, keep)),
    Effect.flatMap((tags) => Effect.forEach(tags, (tag) => Console.log(tag))),
  ),
);

Command.run(Command.make("nightly-release").pipe(Command.withSubcommands([version, prune])), {
  version: "0.0.0",
}).pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
