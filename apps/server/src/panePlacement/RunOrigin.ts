import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export type RecordRunOrigin = (
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
) => Effect.Effect<void>;

export class RunOrigin extends Context.Reference<RecordRunOrigin>("t3/panePlacement/RunOrigin", {
  defaultValue: () => () => Effect.void,
}) {}
