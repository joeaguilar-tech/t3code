import { describe, expect, it } from "vite-plus/test";

import { resolveAppActivityGlyph, resolveForkBrand } from "./forkBrand.ts";
import { upstreamReleaseVersion } from "./forkVersion.ts";

describe("fork brand", () => {
  it("uses the upstream defaults for unset, empty, and unknown selections", () => {
    for (const selection of [undefined, "", "unknown"]) {
      expect(resolveForkBrand(selection)).toBeNull();
    }
  });

  it.each([
    [undefined, "t3-wordmark"],
    ["j3", "terminal"],
  ])("selects the app activity glyph for %s", (selection, glyph) => {
    expect(resolveAppActivityGlyph(resolveForkBrand(selection))).toBe(glyph);
  });

  it("selects the fork display name, notice, and assets", () => {
    const brand = resolveForkBrand("j3");
    expect(brand?.name).toBe("J3 Code");
    expect(brand?.statement).toBe(
      "J3 Code is an unofficial fork based on the T3 Code source code. It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.",
    );
    expect(brand?.assets.mobile.widgetMarkSvg).toBe("assets/fork/j3/widget-mark.svg");
    expect(brand?.assets.source).toBe("assets/fork/j3/icon.svg");
    expect(brand?.assets.nightlyMacIconPng).toBe("assets/fork/j3/nightly-icon-1024.png");
    expect(brand?.assets.nightlyLinuxIconPng).toBe("assets/fork/j3/nightly-icon-1024.png");
  });

  it.each([
    ["0.0.33", "0.0.33"],
    ["0.0.33100", "0.0.33"],
    ["1.2.3101", "1.2.3"],
    ["0.0.33-nightly.20261123.1", "0.0.33-nightly.20261123.1"],
    ["0.1.16100-nightly.20261208.5927000", "0.1.16-nightly.20261208.5927"],
    ["0.1.16100-nightly.20261208.5927003", "0.1.16-nightly.20261208.5927"],
    ["0.1.17100-nightly.20261220.6100999", "0.1.17-nightly.20261220.6100"],
  ])("preserves the upstream update mapping for %s", (version, upstream) => {
    expect(upstreamReleaseVersion(version)).toBe(upstream);
  });
});
