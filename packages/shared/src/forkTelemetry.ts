// Fork: J3 Code sends nothing to upstream's telemetry (product analytics, relay and phone traces,
// phone crash reports) unless the user explicitly opts in. Joe's decision, 2026-12-07.
export const UPSTREAM_TELEMETRY_DEFAULT = false;

export const upstreamTelemetryOptedIn = (preference: boolean | undefined): boolean =>
  preference ?? UPSTREAM_TELEMETRY_DEFAULT;
