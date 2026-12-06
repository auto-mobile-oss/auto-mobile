import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { diffPngs } from "../../../src/features/visual/VisualDiff";
import { MAX_SUMMARY_REGIONS } from "../../../src/features/visual/visualDiffSummary";

const CAPTURED = join(import.meta.dir, "../../fixtures/accessibility-contrast");

describe("diffPngs summary on captured screens (#18970)", () => {
  // Two captured API 37 Settings home screens, light theme and under the ANR dialog's scrim.
  // Decoding and comparing 1080x2400 twice takes seconds, so this is not a unit test.
  test("regions stay bounded and add up to no more than the counted differences", () => {
    const light = readFileSync(
      join(CAPTURED, "contrast-audit-settings-home-light-summary-android37.png"),
    );
    const scrim = readFileSync(join(CAPTURED, "contrast-audit-settings-home-scrim-android37.png"));
    const result = diffPngs(light, scrim, { summary: true });
    if (result === "size_mismatch") {
      throw new Error("unexpected size mismatch");
    }
    const regions = result.regions;
    expect(regions?.regions.length).toBeLessThanOrEqual(MAX_SUMMARY_REGIONS);
    expect(regions?.totalRegions).toBeGreaterThan(0);
    const listed = regions?.regions.reduce((sum, region) => sum + region.pixels, 0) ?? 0;
    expect(listed).toBeLessThanOrEqual(result.diffPixels);
    // The scrim darkens most of the screen, so the largest region spans most of its width.
    const largest = regions?.regions[0]?.bounds;
    expect((largest?.right ?? 0) - (largest?.left ?? 0)).toBeGreaterThan(result.width / 2);
  }, 60_000);
});
