import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";
import { changedRegions, type ChangedRegions } from "./visualDiffSummary";

/** A pixel rectangle inside the compared image: left/top inclusive, right/bottom exclusive. */
export interface PixelRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface VisualDiffOptions {
  /** Regions to leave out of the comparison (clock, avatars, ads, system bars). */
  ignore?: readonly PixelRect[];
  /** pixelmatch per-pixel colour distance, 0-1 (default 0.1). */
  perPixelDelta?: number;
  /** Largest share of compared pixels that may differ and still match (default 0). */
  pixelRatio?: number;
  /** Also group the differing pixels into connected regions (#18970). */
  summary?: boolean;
}

export interface VisualDiffResult {
  match: boolean;
  width: number;
  height: number;
  diffPixels: number;
  comparedPixels: number;
  /** diffPixels / comparedPixels; 0 when every pixel is masked. */
  diffRatio: number;
  /** PNG of the differences, only when they do not match. */
  diffPng?: Buffer;
  /** The differing pixels' connected regions, only with `summary` and some differing pixel. */
  regions?: ChangedRegions;
}

export const DEFAULT_PER_PIXEL_DELTA = 0.1;
export const DEFAULT_PIXEL_RATIO = 0;

/** One byte per pixel; non-zero bytes are skipped by pixelmatch. */
export function buildIgnoreMask(
  width: number,
  height: number,
  rects: readonly PixelRect[],
): Uint8Array {
  const mask = new Uint8Array(width * height);
  for (const rect of rects) {
    const left = Math.max(0, Math.floor(rect.left));
    const top = Math.max(0, Math.floor(rect.top));
    const right = Math.min(width, Math.ceil(rect.right));
    const bottom = Math.min(height, Math.ceil(rect.bottom));
    for (let y = top; y < bottom; y++) {
      mask.fill(1, y * width + left, y * width + Math.max(left, right));
    }
  }
  return mask;
}

/**
 * Compare two PNGs (#14083). A size difference is a different crop or layout, never something to
 * stretch away, so it is reported as `"size_mismatch"` rather than compared.
 */
export function diffPngs(
  baseline: Buffer,
  current: Buffer,
  options: VisualDiffOptions = {},
): VisualDiffResult | "size_mismatch" {
  const a = PNG.sync.read(baseline);
  const b = PNG.sync.read(current);
  if (a.width !== b.width || a.height !== b.height) {
    return "size_mismatch";
  }
  const { width, height } = a;
  const ignoreMask = buildIgnoreMask(width, height, options.ignore ?? []);
  const ignored = ignoreMask.reduce((count, value) => count + (value === 0 ? 0 : 1), 0);
  const comparedPixels = width * height - ignored;
  const diff = new PNG({ width, height });
  const diffPixels = pixelmatch(a.data, b.data, diff.data, width, height, {
    threshold: options.perPixelDelta ?? DEFAULT_PER_PIXEL_DELTA,
    includeAA: false,
    ignoreMask,
  });
  const diffRatio = comparedPixels === 0 ? 0 : diffPixels / comparedPixels;
  const match = diffRatio <= (options.pixelRatio ?? DEFAULT_PIXEL_RATIO);
  const regions =
    options.summary && diffPixels > 0
      ? differingRegions(a.data, b.data, { width, height, ignoreMask, options })
      : undefined;
  return {
    match,
    width,
    height,
    diffPixels,
    comparedPixels,
    diffRatio,
    ...(match ? {} : { diffPng: PNG.sync.write(diff) }),
    ...(regions ? { regions } : {}),
  };
}

/**
 * The same comparison drawn as a mask: pixelmatch paints only differing pixels (anti-aliased
 * ones are left out, as in the count), so each opaque pixel is one counted difference.
 */
function differingRegions(
  baseline: Uint8Array,
  current: Uint8Array,
  {
    width,
    height,
    ignoreMask,
    options,
  }: { width: number; height: number; ignoreMask: Uint8Array; options: VisualDiffOptions },
): ChangedRegions {
  const drawn = new Uint8Array(width * height * 4);
  pixelmatch(baseline, current, drawn, width, height, {
    threshold: options.perPixelDelta ?? DEFAULT_PER_PIXEL_DELTA,
    includeAA: false,
    ignoreMask,
    diffMask: true,
  });
  const mask = new Uint8Array(width * height);
  for (let pixel = 0; pixel < mask.length; pixel++) {
    mask[pixel] = drawn[pixel * 4 + 3] === 0 ? 0 : 1;
  }
  return changedRegions(mask, width, height);
}
