// Desktop context menu format adapted from T3 Code v0.1.16 ElectronMenu.ts (MIT).
import { z } from "zod";

const common = {
  label: z.string().min(1).max(4096),
  detail: z.string().max(4096).optional(),
  disabled: z.boolean().optional(),
  destructive: z.boolean().optional(),
  separatorBefore: z.boolean().optional(),
};
const leaf = z.strictObject({...common, action: z.number().int().min(0).max(65_535)});
const item = z.union([leaf, z.strictObject({...common, children: z.array(leaf).min(1).max(1024)})]);

export const contextMenuRequest = z.strictObject({
  x: z.number().finite(), y: z.number().finite(),
  source: z.enum(["mouse", "keyboard"]),
  items: z.array(item).min(1).max(128),
});
export type ContextMenuRequest = z.infer<typeof contextMenuRequest>;
export type ContextMenuItem = ContextMenuRequest["items"][number];
export type ShowContextMenu = (request: ContextMenuRequest) => Promise<number | null>;
