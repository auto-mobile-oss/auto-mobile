import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { diffPngs } from "../../../src/features/visual/VisualDiff";
import {
  changedRegions,
  textChanges,
  type VisualTextNode,
} from "../../../src/features/visual/visualDiffSummary";
import { solidPng, type Rgba } from "../../helpers/pngFixtures";

const WHITE: Rgba = [255, 255, 255, 255];
const BLACK: Rgba = [0, 0, 0, 255];
const CAPTURED = join(import.meta.dir, "../../fixtures/accessibility-contrast");

function maskOf(width: number, rows: string[]): Uint8Array {
  return Uint8Array.from(rows.join("").slice(0, width * rows.length), (char) =>
    char === "#" ? 1 : 0,
  );
}

describe("changedRegions (#18970)", () => {
  test("groups 8-connected pixels and lists the largest first", () => {
    const mask = maskOf(6, ["##....", "#....#", "......", "..#...", "...#.."]);
    expect(changedRegions(mask, 6, 5)).toEqual({
      regions: [
        { bounds: { left: 0, top: 0, right: 2, bottom: 2 }, pixels: 3 },
        { bounds: { left: 2, top: 3, right: 4, bottom: 5 }, pixels: 2 },
        { bounds: { left: 5, top: 1, right: 6, bottom: 2 }, pixels: 1 },
      ],
      totalRegions: 3,
    });
  });

  test("caps the list but counts every region", () => {
    const mask = maskOf(9, ["#.#.#.#.#"]);
    const summary = changedRegions(mask, 9, 1, 2);
    expect(summary.regions).toHaveLength(2);
    expect(summary.totalRegions).toBe(5);
  });

  test("an empty mask has no regions", () => {
    expect(changedRegions(new Uint8Array(12), 4, 3)).toEqual({ regions: [], totalRegions: 0 });
  });
});

describe("diffPngs summary (#18970)", () => {
  test("adds regions only when asked and something differs", () => {
    const changed = solidPng(8, 8, WHITE, [
      { x: 1, y: 1, color: BLACK },
      { x: 2, y: 1, color: BLACK },
      { x: 6, y: 6, color: BLACK },
    ]);
    const summarized = diffPngs(solidPng(8, 8, WHITE), changed, { summary: true });
    const plain = diffPngs(solidPng(8, 8, WHITE), changed);
    const same = diffPngs(solidPng(8, 8, WHITE), solidPng(8, 8, WHITE), { summary: true });
    if (summarized === "size_mismatch" || plain === "size_mismatch" || same === "size_mismatch") {
      throw new Error("unexpected size mismatch");
    }
    expect(summarized.regions).toEqual({
      regions: [
        { bounds: { left: 1, top: 1, right: 3, bottom: 2 }, pixels: 2 },
        { bounds: { left: 6, top: 6, right: 7, bottom: 7 }, pixels: 1 },
      ],
      totalRegions: 2,
    });
    expect(plain.regions).toBeUndefined();
    expect(same.regions).toBeUndefined();
  });
});

interface CapturedElement {
  text?: string;
  "view-id"?: string;
  bounds: [number, number, number, number];
}

/** The captured Playground observation's text nodes (keyboard down). */
function capturedTextNodes(): VisualTextNode[] {
  const elements = JSON.parse(
    readFileSync(join(CAPTURED, "kbdown-elements.json"), "utf8"),
  ) as CapturedElement[];
  return elements.flatMap((element) =>
    element.text
      ? [
          {
            text: element.text,
            bounds: {
              left: element.bounds[0],
              top: element.bounds[1],
              right: element.bounds[2],
              bottom: element.bounds[3],
            },
            ...(element["view-id"] ? { id: element["view-id"] } : {}),
          },
        ]
      : [],
  );
}

describe("textChanges (#18970)", () => {
  test("identical screens have no text changes", () => {
    const nodes = capturedTextNodes();
    expect(nodes.length).toBeGreaterThan(2);
    expect(textChanges(nodes, nodes)).toEqual({ changes: [], totalChanges: 0 });
  });

  test("reports changed, moved, appeared and disappeared text on a captured screen", () => {
    const before = capturedTextNodes();
    const [first, second, third, ...rest] = before;
    const movedBounds = {
      ...second.bounds,
      top: second.bounds.top + 40,
      bottom: second.bounds.bottom + 40,
    };
    const added = { text: "Saved", bounds: { left: 10, top: 2000, right: 200, bottom: 2050 } };
    const after: VisualTextNode[] = [
      { ...first, text: `${first.text}!` },
      { ...second, bounds: movedBounds },
      ...rest,
      added,
    ];
    expect(textChanges(before, after)).toEqual({
      changes: [
        { kind: "changed", text: `${first.text}!`, previousText: first.text, bounds: first.bounds },
        { kind: "moved", text: second.text, bounds: movedBounds, previousBounds: second.bounds },
        { kind: "appeared", text: "Saved", bounds: added.bounds },
        { kind: "disappeared", text: third.text, bounds: third.bounds },
      ],
      totalChanges: 4,
    });
  });

  test("a node with new text at the same bounds and no identity is changed", () => {
    const bounds = { left: 0, top: 0, right: 10, bottom: 10 };
    expect(textChanges([{ text: "$3.00", bounds }], [{ text: "$4.00", bounds }]).changes).toEqual([
      { kind: "changed", text: "$4.00", previousText: "$3.00", bounds },
    ]);
  });

  test("caps the list but counts every change", () => {
    const appeared = Array.from({ length: 5 }, (_, index) => ({
      text: `t${index}`,
      bounds: { left: index, top: 0, right: index + 1, bottom: 1 },
    }));
    const summary = textChanges([], appeared, 3);
    expect(summary.changes).toHaveLength(3);
    expect(summary.totalChanges).toBe(5);
  });
});
