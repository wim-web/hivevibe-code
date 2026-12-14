import { z } from "zod";
import { keyCommands, type KeyRule } from "./commands";
import { resolveRule } from "./config";

const keyRule = z.strictObject({
  key: z.string().trim().min(1).max(64),
  command: z.enum(keyCommands),
  when: z.string().trim().min(1).max(256).optional(),
}).refine(rule => Boolean(resolveRule(rule)), "Invalid keybinding.");

export const keyRequest = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("read") }),
  z.strictObject({ action: z.literal("save"), rule: keyRule, replacing: keyRule.optional() }),
  z.strictObject({ action: z.literal("remove"), rule: keyRule }),
  z.strictObject({ action: z.literal("openFile") }),
]);

export type KeyRequest = z.infer<typeof keyRequest>;
export interface KeybindingState {
  rules: KeyRule[];
  loadFailure?: string;
}

export type KeyResponse = { type: "state"; state: KeybindingState };
export type KeyEvent = { type: "changed"; state: KeybindingState };
export type KeyInvoke = (request: KeyRequest) => Promise<KeyResponse>;

export type { KeyCommand, KeyRule } from "./commands";
export type { KeybindingContext } from "./config";
