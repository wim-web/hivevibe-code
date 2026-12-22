import { z } from "zod";

const icons = ["status", "provider", "device", "pr", "issue", "terminal", "subagents", "origin", "family"] as const;
const actions = ["quote", "settle", "menu"] as const;

function slots<const T extends string>(keys: readonly T[]) {
  return z.array(z.strictObject({
    id: z.enum(keys),
    display: z.enum(["always", "hover", "hidden"]),
    reserve: z.boolean(),
  })).length(keys.length).refine(items => new Set(items.map(item => item.id)).size === keys.length);
}

const pixels = (min: number, max: number) => z.number().int().min(min).max(max);
export const sidebarRowSchema = z.strictObject({
  icons: slots(icons),
  actions: slots(actions),
  actionSide: z.enum(["left", "right"]),
  titleFirst: z.boolean(),
  titleLines: z.union([z.literal(1), z.literal(2)]),
  showTime: z.boolean(),
  titleSize: pixels(11, 18),
  iconSize: pixels(11, 18),
  iconGap: pixels(2, 12),
  rowGap: pixels(0, 8),
  padding: pixels(3, 12),
  inset: pixels(12, 40),
  actionSize: pixels(11, 18),
  actionGap: pixels(0, 10),
});
export type SidebarRowLayout = z.infer<typeof sidebarRowSchema>;
export type SidebarSlot = SidebarRowLayout["icons" | "actions"][number];
export const defaultSidebarRow: SidebarRowLayout = {
  icons: icons.map(id => ({ id, display: "always", reserve: id === "status" })),
  actions: actions.map(id => ({ id, display: "hover", reserve: id === "quote" })),
  actionSide: "right", titleFirst: false, titleLines: 2, showTime: true,
  titleSize: 13, iconSize: 14, iconGap: 6, rowGap: 2, padding: 8, inset: 28,
  actionSize: 12, actionGap: 2,
};
