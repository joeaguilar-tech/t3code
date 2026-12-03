import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ScopedThreadRef } from "./environment.ts";

export const PanePlacementRejection = Schema.Literals([
  "client-unavailable",
  "insufficient-space",
  "ineligible-thread",
]);
export type PanePlacementRejection = typeof PanePlacementRejection.Type;

export const PanePlacementFailureReason = Schema.Union([
  PanePlacementRejection,
  Schema.Literals(["timed-out", "disconnected"]),
]);

const claim = { claimId: TrimmedNonEmptyString };
const expiresAt = NonNegativeInt;

export const PANE_PLACEMENT_COMMIT_CONFIRMATION_WINDOW_MS = 2_000;

export class PanePlacementQueueOverflow extends Schema.TaggedError<
  PanePlacementQueueOverflow,
  { readonly brand: unique symbol }
>()("PanePlacementQueueOverflow", {}) {}

export const PanePlacementEvent = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("ready") }),
  Schema.Struct({
    ...claim,
    kind: Schema.Literal("reserve"),
    expiresAt,
    anchor: ScopedThreadRef,
    thread: ScopedThreadRef,
    target: Schema.Literals(["new", "existing"]),
  }),
  Schema.Struct({ ...claim, kind: Schema.Literal("commit"), expiresAt }),
  Schema.Struct({ ...claim, kind: Schema.Literal("release") }),
]);
export type PanePlacementEvent = typeof PanePlacementEvent.Type;

export const PanePlacementReply = Schema.Union([
  Schema.Struct({ ...claim, kind: Schema.Literal("reserved") }),
  Schema.Struct({ ...claim, kind: Schema.Literal("confirm-commit") }),
  Schema.Struct({ ...claim, kind: Schema.Literal("applied") }),
  Schema.Struct({ ...claim, kind: Schema.Literal("revoked"), reason: PanePlacementRejection }),
  Schema.Struct({ ...claim, kind: Schema.Literal("rejected"), reason: PanePlacementRejection }),
]);
export type PanePlacementReply = typeof PanePlacementReply.Type;
