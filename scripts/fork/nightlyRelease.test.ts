import { describe, expect, it } from "vite-plus/test";

import { desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import { upstreamReleaseVersion } from "@t3tools/shared/forkVersion";
import { compareSemverVersions } from "@t3tools/shared/semver";

import {
  forkNightlyVersion,
  nextForkNightlyVersion,
  nightlyTagsToPrune,
} from "./nightlyRelease.ts";

const upstreamTag = "v0.1.16-nightly.20261208.5927";

describe("fork nightly versions", () => {
  it("maps an upstream nightly tag and build index to a fork nightly version", () => {
    expect(forkNightlyVersion(upstreamTag, 0)).toBe("0.1.16100-nightly.20261208.5927000");
    expect(forkNightlyVersion(upstreamTag, 12)).toBe("0.1.16100-nightly.20261208.5927012");
  });

  it("rejects stable tags and out-of-range build indexes", () => {
    expect(() => forkNightlyVersion("v0.1.15", 0)).toThrow();
    expect(() => forkNightlyVersion(upstreamTag, -1)).toThrow();
    expect(() => forkNightlyVersion(upstreamTag, 1000)).toThrow();
  });

  it("takes the next free build index for the same upstream nightly", () => {
    expect(nextForkNightlyVersion(upstreamTag, [])).toBe("0.1.16100-nightly.20261208.5927000");
    expect(
      nextForkNightlyVersion(upstreamTag, [
        "v0.1.15100",
        "v0.1.16100-nightly.20261208.5927000",
        "v0.1.16100-nightly.20261208.5927001",
        "update-feed",
      ]),
    ).toBe("0.1.16100-nightly.20261208.5927002");
    expect(nextForkNightlyVersion(upstreamTag, ["v0.1.16100-nightly.20261208.5926000"])).toBe(
      "0.1.16100-nightly.20261208.5927000",
    );
  });

  it("never reuses an index freed by pruning", () => {
    const remaining = Array.from(
      { length: 14 },
      (_, index) => `v0.1.16100-nightly.20261208.5927${String(index + 1).padStart(3, "0")}`,
    );
    expect(nextForkNightlyVersion(upstreamTag, remaining)).toBe(
      "0.1.16100-nightly.20261208.5927015",
    );
  });

  it("is a nightly between the current and next fork stable that maps back to upstream", () => {
    const version = nextForkNightlyVersion(upstreamTag, []);
    expect(desktopUpdateChannelOf(version)).toBe("nightly");
    expect(compareSemverVersions(version, "0.1.15100")).toBeGreaterThan(0);
    expect(compareSemverVersions(version, "0.1.16100")).toBeLessThan(0);
    expect(upstreamReleaseVersion(version)).toBe("0.1.16-nightly.20261208.5927");
  });
});

describe("nightly retention", () => {
  it("prunes only the oldest fork nightlies", () => {
    const nightlies = Array.from(
      { length: 16 },
      (_, day) => `v0.1.16100-nightly.202612${String(day + 10)}.${5900 + day}000`,
    );
    const pruned = nightlyTagsToPrune(["v0.1.15100", "update-feed", ...nightlies.toReversed()], 14);
    expect(pruned.toSorted()).toEqual(nightlies.slice(0, 2).toSorted());
  });
});
