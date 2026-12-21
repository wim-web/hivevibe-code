import { describe, expect, test } from "vitest";
import { dropPane, layOutPanes, paneDropAt, paneThreads, panesSchema, removePane, resizePanes, type PaneSplit, type PaneTree } from "./panes";

const row = (first: PaneTree, second: PaneTree, ratio = .5): PaneSplit => ({ direction: "row", ratio, first, second });
const column = (first: PaneTree, second: PaneTree, ratio = .5): PaneSplit => ({ direction: "column", ratio, first, second });
const id = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");

describe("rearranging panes", () => {
  test("a big pane on the left with two stacked on the right can be made and turned around", () => {
    let tree = dropPane("a", "b", { kind: "split", side: "bottom", pane: "a" });
    expect(tree).toEqual(column("a", "b"));
    tree = dropPane(tree, "c", { kind: "split", side: "left" });
    expect(tree).toEqual(row("c", column("a", "b")));
    // Dragging a pane onto another takes it out of its old place first.
    expect(dropPane(tree, "b", { kind: "split", side: "right", pane: "a" })).toEqual(row("c", row("a", "b")));
    expect(dropPane(tree, "c", { kind: "split", side: "top" })).toEqual(column("c", column("a", "b")));
    expect(dropPane(row("a", "b"), "a", { kind: "split", side: "bottom", pane: "b" })).toEqual(column("b", "a"));
  });

  test("a center drop replaces the thread or swaps two panes and keeps their sizes", () => {
    const tree = row("a", column("b", "c", .3), .7);
    expect(dropPane(tree, "d", { kind: "open", pane: "b" })).toEqual(row("a", column("d", "c", .3), .7));
    expect(dropPane(tree, "a", { kind: "swap", pane: "c" })).toEqual(row("c", column("b", "a", .3), .7));
    expect(dropPane("a", "a", { kind: "split", side: "left" })).toBe("a");
  });

  test("closing a pane gives its space to its neighbor", () => {
    const tree = row("a", column("b", "c"), .7);
    expect(removePane(tree, "b")).toEqual(row("a", "c", .7));
    expect(removePane(tree, "a")).toEqual(column("b", "c"));
    expect(removePane(row("a", "b"), "a")).toBe("b");
    expect(paneThreads(tree)).toEqual(["a", "b", "c"]);
  });

  test("a divider resizes its own split within limits", () => {
    const tree = row("a", column("b", "c"));
    expect(resizePanes(tree, "1", .7)).toEqual(row("a", column("b", "c", .7)));
    expect(resizePanes(tree, "", .05)).toEqual(row("a", column("b", "c"), .2));
    const { panes, dividers } = layOutPanes(resizePanes(tree, "1", .75));
    expect(panes.map(pane => [pane.id, pane.box])).toEqual([
      ["a", { left: 0, top: 0, width: .5, height: 1 }],
      ["b", { left: .5, top: 0, width: .5, height: .75 }],
      ["c", { left: .5, top: .75, width: .5, height: .25 }],
    ]);
    expect(dividers.map(({ path, box }) => [path, box.left])).toEqual([["", 0], ["1", .5]]);
  });
});

describe("finding where a drag would land", () => {
  const at = (tree: PaneTree, dragged: string, x: number, y: number, options: { quotes?: boolean; composerTop?: number } = {}) =>
    paneDropAt(tree, dragged, { x, y, width: 1000, height: 800, quotes: !!options.quotes, composerTop: () => options.composerTop });

  test("the outer 30% of a pane splits it and the center opens the thread there", () => {
    expect(at("a", "b", 100, 400)).toEqual({ kind: "split", side: "left", pane: "a" });
    expect(at("a", "b", 900, 400)).toEqual({ kind: "split", side: "right", pane: "a" });
    expect(at("a", "b", 500, 100)).toEqual({ kind: "split", side: "top", pane: "a" });
    expect(at("a", "b", 500, 700)).toEqual({ kind: "split", side: "bottom", pane: "a" });
    expect(at("a", "b", 500, 400)).toEqual({ kind: "open", pane: "a" });
    expect(at("a", "a", 500, 400)).toBeUndefined();
    // The composer is not part of the pane, so its top edge is already near the bottom.
    expect(at("a", "b", 500, 400, { composerTop: 500 })).toEqual({ kind: "split", side: "bottom", pane: "a" });
    // One pane has no outer edges of its own.
    expect(at("a", "b", 5, 400)).toEqual({ kind: "split", side: "left", pane: "a" });
  });

  test("the outer edges of a split come before a composer, and a composer before its pane", () => {
    const tree = row("a", "b");
    expect(at(tree, "c", 23, 400, { quotes: true })).toEqual({ kind: "split", side: "left" });
    expect(at(tree, "c", 977, 400)).toEqual({ kind: "split", side: "right" });
    expect(at(tree, "c", 400, 17)).toEqual({ kind: "split", side: "top" });
    expect(at(tree, "c", 400, 787)).toEqual({ kind: "split", side: "bottom" });
    expect(at(tree, "c", 30, 400, { quotes: true })).toEqual({ kind: "quote" });
    expect(at(tree, "c", 30, 400)).toEqual({ kind: "split", side: "left", pane: "a" });
    expect(at(tree, "a", 750, 400)).toEqual({ kind: "swap", pane: "b" });
    expect(at(tree, "a", 250, 400)).toBeUndefined();
  });

  test("four panes take no fifth, but can still be rearranged", () => {
    const tree = row(column("a", "b"), column("c", "d"));
    expect(at(tree, "e", 5, 200)).toEqual({ kind: "open", pane: "a" });
    expect(at(tree, "e", 990, 790)).toEqual({ kind: "open", pane: "d" });
    expect(at(tree, "a", 5, 200)).toEqual({ kind: "split", side: "left" });
    expect(at(tree, "a", 530, 600)).toEqual({ kind: "split", side: "left", pane: "d" });
  });
});

test("a request holds two to four different threads", () => {
  expect(panesSchema.safeParse(row(id(1), column(id(2), row(id(3), id(4))))).success).toBe(true);
  expect(panesSchema.safeParse(row(id(1), column(id(2), row(id(3), row(id(4), id(5)))))).success).toBe(false);
  expect(panesSchema.safeParse(row(id(1), id(1))).success).toBe(false);
  expect(panesSchema.safeParse(row(id(1), id(2), .9)).success).toBe(false);
  expect(panesSchema.safeParse(id(1)).success).toBe(false);
});
