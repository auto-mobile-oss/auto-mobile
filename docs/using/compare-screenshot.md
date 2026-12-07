# `compareScreenshot`

| Tool                              | What it does                                                                                                                                                        | Platforms                                                                                                                                                                                                                                                                             | Needs                             |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| 🆚 <code>compareScreenshot</code> | Visual regression: record a named screenshot baseline or compare the current screen, an element, or a rectangle against it, ignoring masked regions and system bars | <span class="tool-platforms"><span role="img" aria-label="Android" title="Android">🤖</span> <span role="img" aria-label="iOS" title="iOS">🍎</span> <span role="img" aria-label="watchOS" title="watchOS">⌚</span> <span role="img" aria-label="tvOS" title="tvOS">📺</span></span> | <span class="tool-needs">—</span> |

`compareScreenshot` records a named screenshot baseline, or compares the current screen, one
element (`target.elementId`) or a rectangle (`target.rect`) against it. Baselines are kept on the
host per device profile (platform, size, density, font scale and theme), so a baseline is never
compared on a different configuration.

## Modes

| `mode`            | What it does                                                     |
| ----------------- | ---------------------------------------------------------------- |
| `record`          | Saves the capture as the baseline, replacing any earlier one.    |
| `recordIfMissing` | Records only when this profile has no baseline; else compares.   |
| `compare`         | Compares against the baseline; fails when this profile has none. |

Use `mask` for regions to leave out, such as a clock, avatar or ad. The status and navigation
bars are left out unless `ignoreSystemBars` is `false`. The `threshold.pixelRatio` field is the
largest share of compared pixels that may differ (default 0). The `threshold.perPixelDelta` field
is the colour distance treated as equal (default 0.1). A mismatch writes a diff image and returns its `diffImagePath`.

## What changed: `summary`

Pass `summary: true` with `compare` to learn what changed without reading the diff image:

- `summary.regions` lists connected groups of differing pixels, largest first, each with its
  `bounds` in the compared image's pixels and its `pixels` count. At most 20 are listed;
  `totalRegions` counts them all.
- `summary.textChanges` lists text that `changed` (`previousText`), `moved` (`previousBounds`),
  `appeared` or `disappeared`, with platform-native bounds. At most 50 are listed;
  `totalTextChanges` counts them all.

Text is compared only when both the baseline and the current capture carry the screen's text
nodes. A baseline recorded before this option existed, or from a capture without a view
hierarchy, has none: `summary.textChangesUnavailable` says so. Record the baseline again to
compare text. Text drawn into a canvas or a web view without accessibility text is not listed.
