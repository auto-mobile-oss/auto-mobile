import { describe, expect, test } from "bun:test";
import { record, type Raw } from "../../../../src/features/prototype/prototypeTemplate";
import {
  columnSequentialChildren,
  columnTaker,
  sequentialColumnFills,
} from "../../../../src/features/prototype/web/webColumnMeasure";
import type { WebElement } from "../../../../src/features/prototype/web/webNodes";
import { renderPrototypeStill } from "../../../../src/features/prototype/web/webStill";
import { COLUMN_MEASURE_KEY } from "../../../../src/features/prototype/web/webStyle";

const measureOf = (entry: unknown) => record(record(entry)?.style)?.[COLUMN_MEASURE_KEY];
const nodes = (entries: readonly unknown[]) => entries.map((entry) => record(entry));
const filling = (fills: readonly boolean[]) => (index: number) => fills[index] === true;

describe("columnSequentialChildren (#19365)", () => {
  test("the first filling child takes the height and later siblings get none", () => {
    const entries = [{ type: "text" }, { type: "pager" }, { type: "bottomNav" }, { type: "text" }];
    const measured = columnSequentialChildren(
      entries,
      nodes(entries),
      filling([false, true, true]),
      8,
    );
    expect(measured.map(measureOf)).toEqual([
      undefined,
      { take: true },
      { zero: true, dropGap: 8 },
      { zero: true, dropGap: 8 },
    ]);
  });

  test("a weighted child gets none wherever it sits, and keeps the gap before the taker", () => {
    const entries: Raw[] = [{ type: "box", style: { weight: 1 } }, { type: "pager" }];
    const measured = columnSequentialChildren(entries, nodes(entries), filling([false, true]), 8);
    expect(measured.map(measureOf)).toEqual([{ zero: true }, { take: true }]);
  });

  test("a fill capped by a dp height or maxHeight leaves height for later siblings", () => {
    for (const style of [{ height: "fill", maxHeight: 100 }, { height: { dp: 40 } }]) {
      const entries: Raw[] = [{ type: "box", style }, { type: "bottomNav" }];
      expect(columnSequentialChildren(entries, nodes(entries), filling([true, false]), 0)).toBe(
        entries,
      );
    }
  });

  test("hidden children neither take the height nor lose theirs", () => {
    const entries = [{ type: "pager" }, { type: "bottomNav" }];
    const hidden = [undefined, record(entries[1])];
    expect(columnSequentialChildren(entries, hidden, filling([true, false]), 0)).toBe(entries);
  });

  test("fill axes are worked out only up to the first taker", () => {
    const entries = [{ type: "text" }, { type: "pager" }, { type: "pager" }];
    const asked: number[] = [];
    const fills = (index: number) => {
      asked.push(index);
      return index > 0;
    };
    columnSequentialChildren(entries, nodes(entries), fills, 0);
    expect(asked).toEqual([0, 1]);
  });

  test("with no filling child, or none after it, the column is unchanged", () => {
    const entries = [{ type: "text" }, { type: "bottomNav" }];
    expect(columnSequentialChildren(entries, nodes(entries), filling([false, false]), 0)).toBe(
      entries,
    );
    expect(columnSequentialChildren(entries, nodes(entries), filling([false, true]), 0)).toBe(
      entries,
    );
  });
});

/** The first element under `node`, depth first, whose `data-node` is `type`. */
function nodeOf(node: WebElement, type: string): WebElement | undefined {
  if (node.attrs["data-node"] === type) {
    return node;
  }
  return node.children
    .filter((child): child is WebElement => typeof child !== "string")
    .map((child) => nodeOf(child, type))
    .find((found) => found !== undefined);
}

const pagerThenNav = (wrap: (column: Raw) => Raw = (column) => column) => ({
  id: "pager-nav",
  root: wrap({
    type: "column",
    style: { spacing: 8 },
    children: [
      { type: "pager", id: "pages", children: [{ type: "text", text: "One" }] },
      { type: "bottomNav", pager: "pages", items: [{ label: "One" }, { label: "Two" }] },
    ],
  }),
});

describe("the still measures a column's children in order on Android (#19365)", () => {
  test("a bottomNav after a pager is measured against no height", () => {
    const { element } = renderPrototypeStill(pagerThenNav(), { chromeless: true });
    expect(nodeOf(element, "pager")!.style).toMatchObject({ flex: "1 1 auto", "min-height": "0" });
    expect(nodeOf(element, "bottomNav")!.style).toMatchObject({
      "max-height": "0px",
      "min-height": "0",
      overflow: "hidden",
      visibility: "hidden",
      "margin-top": "-8px",
    });
  });

  test("a card's content is a column too, with no spacing", () => {
    const carded = pagerThenNav((column) => ({ type: "card", children: column.children }));
    const { element } = renderPrototypeStill(carded, { chromeless: true });
    const nav = nodeOf(element, "bottomNav")!.style;
    expect(nav["max-height"]).toBe("0px");
    expect(nav["margin-top"]).toBeUndefined();
  });

  test("a sheet declared under a vertical scroll still measures against the window", () => {
    const sheet = {
      type: "bottomSheet",
      openWhen: { key: "open", equals: true },
      child: pagerThenNav().root,
    };
    const spec = {
      id: "scrolled-sheet",
      state: { open: true },
      root: { type: "scroll", child: { type: "column", children: [sheet] } },
    };
    const { element } = renderPrototypeStill(spec, { chromeless: true });
    expect(nodeOf(element, "bottomNav")!.style["max-height"]).toBe("0px");
  });

  test("the iOS skin keeps the bottomNav, as SwiftUI's VStack shares the height", () => {
    const { element } = renderPrototypeStill(pagerThenNav(), {
      chromeless: true,
      frame: "iphone-16",
    });
    expect(nodeOf(element, "bottomNav")!.style["max-height"]).toBeUndefined();
  });

  test("under a vertical scroll the height is unbounded, so nothing is zeroed", () => {
    const scrolled = pagerThenNav((column) => ({ type: "scroll", child: column }));
    const { element } = renderPrototypeStill(scrolled, { chromeless: true });
    expect(nodeOf(element, "bottomNav")!.style["max-height"]).toBeUndefined();
  });
});

describe("columnTaker (#19522)", () => {
  test("is the child the CSS hints mark as taking the height", () => {
    const nodes: Raw[] = [
      { type: "text" },
      { type: "box", style: { weight: 1 } },
      { type: "box", style: { maxHeight: 40 } },
      { type: "pager" },
      { type: "pager" },
    ];
    // Weighted and height-bounded children never take the height, even when they fill.
    const fills = (index: number) => index > 0;
    expect(columnTaker(nodes, fills)).toBe(3);
    const measured = columnSequentialChildren(nodes, nodes, fills, 0);
    expect(measured.findIndex((entry) => record(measureOf(entry))?.take === true)).toBe(3);
    expect(columnTaker([{ type: "text" }, undefined], () => true)).toBe(0);
    expect(columnTaker([{ type: "text" }], () => false)).toBe(-1);
  });
});

describe("sequentialColumnFills (#19522)", () => {
  const column: Raw = { type: "column", children: [{ type: "pager" }, { type: "text" }] };
  const fills = (_entry: unknown, index: number) => index === 0;

  test("names the filling children of a bounded Android column", () => {
    const predicate = sequentialColumnFills(column, { platform: "android" }, fills);
    expect([predicate?.(0), predicate?.(1)]).toEqual([true, false]);
  });

  test("has none on iOS, under an unbounded height, for a repeat or a lone child", () => {
    expect(sequentialColumnFills(column, { platform: "ios" }, fills)).toBeUndefined();
    expect(sequentialColumnFills(column, { unboundedHeight: true }, fills)).toBeUndefined();
    expect(sequentialColumnFills({ ...column, repeat: { items: [] } }, {}, fills)).toBeUndefined();
    expect(sequentialColumnFills({ type: "column", children: [{}] }, {}, fills)).toBeUndefined();
  });

  test("a column that bounds its own height is bounded even under a vertical scroll", () => {
    const bounded = { ...column, style: { height: { dp: 300 } } };
    expect(sequentialColumnFills(bounded, { unboundedHeight: true }, fills)).toBeDefined();
  });
});

