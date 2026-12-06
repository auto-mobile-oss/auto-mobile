import type { ElementBounds } from "../../models/ElementBounds";
import type { PixelRect } from "./VisualDiff";

/**
 * What changed between a baseline and a capture, in a few tokens instead of a diff image (#18970):
 * the changed pixel regions, and, when both screens carry their text nodes, the text that
 * appeared, disappeared, moved or changed. OCR is out of scope: canvas and web content carry no
 * text nodes, and an OCR pass would add its own text nodes to both sides here.
 */

/** At most this many changed regions are listed, largest first. */
export const MAX_SUMMARY_REGIONS = 20;
/** At most this many text changes are listed. */
export const MAX_SUMMARY_TEXT_CHANGES = 50;

/** One connected group of changed pixels, in the compared image's pixels. */
export interface ChangedRegion {
  bounds: PixelRect;
  pixels: number;
}

export interface ChangedRegions {
  /** The largest regions, at most {@link MAX_SUMMARY_REGIONS}. */
  regions: ChangedRegion[];
  /** Every connected region, including those left out of `regions`. */
  totalRegions: number;
}

/** A text node of a screen in platform-native units, the way observe reports bounds. */
export interface VisualTextNode {
  text: string;
  bounds: ElementBounds;
  /** A stable identity (resource id or test tag), when the node has one. */
  id?: string;
}

export type VisualTextChange =
  | { kind: "appeared"; text: string; bounds: ElementBounds }
  | { kind: "disappeared"; text: string; bounds: ElementBounds }
  | { kind: "moved"; text: string; bounds: ElementBounds; previousBounds: ElementBounds }
  | { kind: "changed"; text: string; previousText: string; bounds: ElementBounds };

export interface VisualTextChanges {
  /** Changed, then moved, then appeared, then disappeared; at most {@link MAX_SUMMARY_TEXT_CHANGES}. */
  changes: VisualTextChange[];
  /** Every change, including those left out of `changes`. */
  totalChanges: number;
}

/**
 * The 8-connected groups of set pixels in a one-byte-per-pixel mask, largest first (ties top to
 * bottom, then left to right). Each pixel is visited once.
 */
export function changedRegions(
  mask: Uint8Array,
  width: number,
  height: number,
  limit = MAX_SUMMARY_REGIONS,
): ChangedRegions {
  const pending = Uint8Array.from(mask, (value) => (value === 0 ? 0 : 1));
  const stack = new Int32Array(width * height);
  const regions: ChangedRegion[] = [];
  for (let start = 0; start < pending.length; start++) {
    if (pending[start] === 1) {
      regions.push(floodRegion(pending, stack, start, { width, height }));
    }
  }
  regions.sort(
    (a, b) => b.pixels - a.pixels || a.bounds.top - b.bounds.top || a.bounds.left - b.bounds.left,
  );
  return { regions: regions.slice(0, limit), totalRegions: regions.length };
}

/** The 8 neighbours of a pixel, as x and y offsets. */
const NEIGHBOURS = [
  [-1, -1],
  [0, -1],
  [1, -1],
  [-1, 0],
  [1, 0],
  [-1, 1],
  [0, 1],
  [1, 1],
] as const;

/** Clears and measures the region holding `start`, using `stack` as its work list. */
function floodRegion(
  pending: Uint8Array,
  stack: Int32Array,
  start: number,
  { width, height }: { width: number; height: number },
): ChangedRegion {
  let top = 0;
  stack[top++] = start;
  pending[start] = 0;
  let pixels = 0;
  const bounds = { left: width, top: height, right: 0, bottom: 0 };
  while (top > 0) {
    const index = stack[--top];
    const x = index % width;
    const y = (index - x) / width;
    pixels += 1;
    bounds.left = Math.min(bounds.left, x);
    bounds.top = Math.min(bounds.top, y);
    bounds.right = Math.max(bounds.right, x + 1);
    bounds.bottom = Math.max(bounds.bottom, y + 1);
    for (const [dx, dy] of NEIGHBOURS) {
      const nx = x + dx;
      const ny = y + dy;
      const neighbour = ny * width + nx;
      if (nx >= 0 && nx < width && ny >= 0 && ny < height && pending[neighbour] === 1) {
        pending[neighbour] = 0;
        stack[top++] = neighbour;
      }
    }
  }
  return { bounds, pixels };
}

const sameBounds = (a: ElementBounds, b: ElementBounds) =>
  a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom;

const centreDistance = (a: ElementBounds, b: ElementBounds) =>
  Math.hypot(a.left + a.right - b.left - b.right, a.top + a.bottom - b.top - b.bottom) / 2;

/**
 * Pairs each remaining baseline node with the nearest remaining current node `matches` accepts,
 * removing both, and returns the pairs in baseline order.
 */
function pairNearest(
  before: VisualTextNode[],
  after: VisualTextNode[],
  matches: (a: VisualTextNode, b: VisualTextNode) => boolean,
): [VisualTextNode, VisualTextNode][] {
  const pairs: [VisualTextNode, VisualTextNode][] = [];
  for (const node of [...before]) {
    const candidates = after.filter((candidate) => matches(node, candidate));
    if (candidates.length === 0) {
      continue;
    }
    const nearest = candidates.reduce((best, candidate) =>
      centreDistance(node.bounds, candidate.bounds) < centreDistance(node.bounds, best.bounds)
        ? candidate
        : best,
    );
    before.splice(before.indexOf(node), 1);
    after.splice(after.indexOf(nearest), 1);
    pairs.push([node, nearest]);
  }
  return pairs;
}

/**
 * Text changes between two screens' text nodes. Unchanged nodes (same text and bounds) pair first;
 * then nodes with the same text and new bounds are `moved`; then nodes with the same identity or
 * the same bounds and new text are `changed`; the rest `appeared` or `disappeared`.
 */
export function textChanges(
  baseline: readonly VisualTextNode[],
  current: readonly VisualTextNode[],
  limit = MAX_SUMMARY_TEXT_CHANGES,
): VisualTextChanges {
  const before = [...baseline];
  const after = [...current];
  pairNearest(before, after, (a, b) => a.text === b.text && sameBounds(a.bounds, b.bounds));
  const moved = pairNearest(before, after, (a, b) => a.text === b.text);
  const changed = pairNearest(
    before,
    after,
    (a, b) => (a.id !== undefined && a.id === b.id) || sameBounds(a.bounds, b.bounds),
  );
  const changes: VisualTextChange[] = [
    ...changed.map(([was, now]): VisualTextChange => ({
      kind: "changed",
      text: now.text,
      previousText: was.text,
      bounds: now.bounds,
    })),
    ...moved.map(([was, now]): VisualTextChange => ({
      kind: "moved",
      text: now.text,
      bounds: now.bounds,
      previousBounds: was.bounds,
    })),
    ...after.map((node): VisualTextChange => ({
      kind: "appeared",
      text: node.text,
      bounds: node.bounds,
    })),
    ...before.map((node): VisualTextChange => ({
      kind: "disappeared",
      text: node.text,
      bounds: node.bounds,
    })),
  ];
  return { changes: changes.slice(0, limit), totalChanges: changes.length };
}
