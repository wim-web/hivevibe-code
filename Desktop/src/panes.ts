import { z } from "zod";
import { selected, uuid, type Snapshot } from "./domain";

export const maxPanes = 4;
/** Marks a drag that a window's panes accept. */
export const paneDragType = "application/x-hvc-pane";
const smallestShare = .2;

export type PaneSide = "left" | "right" | "top" | "bottom";
/** Two parts side by side in a row, or stacked in a column. The ratio is the first part's share. */
export interface PaneSplit { direction: "row" | "column"; ratio: number; first: PaneTree; second: PaneTree }
/** What fills an area: one thread, or a split. A thread is in at most one pane of a window. */
export type PaneTree = string | PaneSplit;
/** The part of an area something covers, in fractions of its size. */
export interface PaneBox { left: number; top: number; width: number; height: number }
/** The path names a split by the parts that lead to it: "0" for the first, "1" for the second. */
export interface PaneDivider { path: string; split: PaneSplit; box: PaneBox }
/** Where a dragged thread would land. A split without a pane divides the whole area. */
export type PaneDrop = { kind: "split"; side: PaneSide; pane?: string } | { kind: "open" | "swap"; pane: string } | { kind: "quote" };

const paneSplit: z.ZodType<PaneSplit> = z.strictObject({
  direction: z.enum(["row", "column"]), ratio: z.number().min(smallestShare).max(1 - smallestShare),
  first: z.lazy(() => paneTree), second: z.lazy(() => paneTree),
});
const paneTree = z.union([uuid, paneSplit]);
export const panesSchema = paneSplit.refine(split => {
  const threads = paneThreads(split);
  return threads.length <= maxPanes && new Set(threads).size === threads.length;
});

export function paneThreads(tree?: PaneTree): string[] {
  if (!tree) return [];
  return typeof tree === "string" ? [tree] : [...paneThreads(tree.first), ...paneThreads(tree.second)];
}

/** The threads a window has on screen, starting with the active one. */
export function shownThreads({ workspace, panes }: Pick<Snapshot, "workspace" | "panes">): string[] {
  const { thread } = selected(workspace);
  return thread ? [...new Set([thread.id, ...paneThreads(panes)])] : [];
}

function mapPanes(tree: PaneTree, change: (id: string) => PaneTree): PaneTree {
  return typeof tree === "string" ? change(tree)
    : { ...tree, first: mapPanes(tree.first, change), second: mapPanes(tree.second, change) };
}

export function replacePane(tree: PaneTree, id: string, next: string) {
  return mapPanes(tree, pane => pane === id ? next : pane);
}

/** The rest of a split takes over the space of the removed pane. */
export function removePane(tree: PaneTree, id: string): PaneTree | undefined {
  if (typeof tree === "string") return tree === id ? undefined : tree;
  const first = removePane(tree.first, id), second = removePane(tree.second, id);
  return first && second ? { ...tree, first, second } : first ?? second;
}

export function resizePanes(tree: PaneTree, path: string, ratio: number): PaneTree {
  if (typeof tree === "string") return tree;
  if (!path) return { ...tree, ratio: Math.min(1 - smallestShare, Math.max(smallestShare, ratio)) };
  const part = path.startsWith("0") ? "first" : "second";
  return { ...tree, [part]: resizePanes(tree[part], path.slice(1), ratio) };
}

function beside(tree: PaneTree, side: PaneSide, id: string): PaneSplit {
  const leads = side === "left" || side === "top";
  return { direction: side === "left" || side === "right" ? "row" : "column", ratio: .5,
    first: leads ? id : tree, second: leads ? tree : id };
}

/** Puts a thread where it was dropped, taking it out of the pane it was in. */
export function dropPane(tree: PaneTree, id: string, drop: PaneDrop): PaneTree {
  switch (drop.kind) {
    case "quote": return tree;
    case "open": return replacePane(tree, drop.pane, id);
    case "swap": return mapPanes(tree, pane => pane === id ? drop.pane : pane === drop.pane ? id : pane);
    case "split": {
      const rest = removePane(tree, id);
      if (!rest) return tree;
      return drop.pane ? mapPanes(rest, pane => pane === drop.pane ? beside(pane, drop.side, id) : pane) : beside(rest, drop.side, id);
    }
  }
}

export function layOutPanes(tree: PaneTree, box: PaneBox = { left: 0, top: 0, width: 1, height: 1 }, path = ""):
  { panes: { id: string; box: PaneBox }[]; dividers: PaneDivider[] } {
  if (typeof tree === "string") return { panes: [{ id: tree, box }], dividers: [] };
  const { direction, ratio } = tree;
  const width = box.width * ratio, height = box.height * ratio;
  const [first, second] = direction === "row"
    ? [{ ...box, width }, { ...box, left: box.left + width, width: box.width - width }]
    : [{ ...box, height }, { ...box, top: box.top + height, height: box.height - height }];
  const parts = [layOutPanes(tree.first, first, path + "0"), layOutPanes(tree.second, second, path + "1")];
  return { panes: parts.flatMap(part => part.panes), dividers: [{ path, split: tree, box }, ...parts.flatMap(part => part.dividers)] };
}

const edge = { x: 24, top: 18, bottom: 14 };

/**
 * Finds what a drag at this point would do. The outer edges of a split area come first, then a composer that takes the quote.
 * Elsewhere the outer 30% of a pane splits it and its center replaces it. The area above the composer counts as the pane.
 */
export function paneDropAt(tree: PaneTree, dragged: string, options: {
  x: number; y: number; width: number; height: number; quotes: boolean; composerTop: (id: string) => number | undefined;
}): PaneDrop | undefined {
  const { x, y, width, height } = options;
  const { panes } = layOutPanes(tree);
  const moves = panes.some(pane => pane.id === dragged);
  const canSplit = moves || panes.length < maxPanes;
  if (canSplit && panes.length > 1) {
    const side = x < edge.x ? "left" : x > width - edge.x ? "right" : y < edge.top ? "top" : y > height - edge.bottom ? "bottom" : undefined;
    if (side) return { kind: "split", side };
  }
  if (options.quotes) return { kind: "quote" };
  const target = panes.find(({ box }) => x >= box.left * width && x <= (box.left + box.width) * width &&
    y >= box.top * height && y <= (box.top + box.height) * height);
  if (!target || target.id === dragged) return;
  const { id, box } = target;
  const top = box.top * height;
  const across = (x - box.left * width) / (box.width * width);
  const down = (y - top) / ((options.composerTop(id) ?? top + box.height * height) - top);
  const sides: [PaneSide, number][] = [["left", across], ["right", 1 - across], ["top", down], ["bottom", 1 - down]];
  const [side, distance] = sides.reduce((nearest, next) => next[1] < nearest[1] ? next : nearest);
  if (canSplit && distance < .3) return { kind: "split", side, pane: id };
  return { kind: moves ? "swap" : "open", pane: id };
}
