import { assert, describe, it } from "@effect/vitest";

import { upstreamTelemetryOptedIn } from "./forkTelemetry.ts";
import { isRelayTracingEnabled } from "./otelEnvironment.ts";

describe("fork telemetry default", () => {
  it("sends nothing upstream unless the user opts in", () => {
    assert.isFalse(upstreamTelemetryOptedIn(undefined));
    assert.isFalse(upstreamTelemetryOptedIn(false));
    assert.isTrue(upstreamTelemetryOptedIn(true));
  });

  it("keeps relay tracing off by default and on only by explicit opt-in", () => {
    assert.isFalse(isRelayTracingEnabled({}));
    assert.isTrue(isRelayTracingEnabled({ T3CODE_TELEMETRY_ENABLED: "1" }));
    assert.isFalse(isRelayTracingEnabled({ T3CODE_TELEMETRY_ENABLED: "1", DO_NOT_TRACK: "1" }));
  });
});
