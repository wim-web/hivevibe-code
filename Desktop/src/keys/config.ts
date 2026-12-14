import { defaultRules, type KeyCommand, type KeyRule } from "./commands";
import {
  isMacPlatform, matchesKeybindingShortcut, resolveEventKeys, shortcutKeyFromEvent, type ShortcutEventLike,
} from "./matching";
import { parseKeybindingShortcut, parseKeybindingWhenExpression, type KeybindingShortcut, type KeybindingWhenNode } from "./parsing";

export const maxKeybindings = 256;
export const contextFlags = [
  "terminalFocus", "terminalOpen", "previewFocus", "previewOpen", "composerFocus",
  "turnRunning", "rightPanelOpen", "modelPickerOpen", "usagePageOpen",
] as const;

export type KeybindingContext = Partial<Record<typeof contextFlags[number], boolean>> & {
  composerRequiresModifier?: boolean;
  platform?: string;
};

export const knownWhenVariables = [
  "terminalFocus", "terminalOpen", "previewOpen", "isWeb", "isDesktop", "true", "false",
  "composerFocus", "isMac", "modelPickerOpen", "previewFocus", "rightPanelOpen", "turnRunning", "usagePageOpen",
] as const;

export interface ResolvedKeyRule {
  rule: KeyRule;
  shortcut: KeybindingShortcut;
  condition?: KeybindingWhenNode;
}

export function whenExpression(node: KeybindingWhenNode): string {
  const wrap = (child: KeybindingWhenNode): string => {
    const expression = whenExpression(child);
    return child.type === "and" || child.type === "or" ? `(${expression})` : expression;
  };
  switch (node.type) {
    case "identifier": return node.name;
    case "not": return `!${wrap(node.node)}`;
    case "and": return `${wrap(node.left)} && ${wrap(node.right)}`;
    case "or": return `${wrap(node.left)} || ${wrap(node.right)}`;
  }
}

export const defaultPlatform = "Mac";

export function evaluateWhen(node: KeybindingWhenNode, context: KeybindingContext): boolean {
  switch (node.type) {
    case "identifier":
      if (node.name === "isMac") return isMacPlatform(context.platform ?? defaultPlatform);
      return node.name === "true" || node.name === "isDesktop" ||
        (contextFlags.includes(node.name as typeof contextFlags[number]) && context[node.name as typeof contextFlags[number]] === true);
    case "not": return !evaluateWhen(node.node, context);
    case "and": return evaluateWhen(node.left, context) && evaluateWhen(node.right, context);
    case "or": return evaluateWhen(node.left, context) || evaluateWhen(node.right, context);
  }
}

function keyToken(key: string): string {
  return key === " " ? "space" : key === "escape" ? "esc" : key;
}

export function formatShortcut(shortcut: KeybindingShortcut): string {
  return [
    shortcut.modKey && "mod", shortcut.metaKey && "meta", shortcut.ctrlKey && "ctrl",
    shortcut.altKey && "alt", shortcut.shiftKey && "shift", keyToken(shortcut.key),
  ].filter(Boolean).join("+");
}

const keyLabels = new Map([
  [" ", "Space"], ["escape", "Esc"], ["arrowup", "Up"], ["arrowdown", "Down"],
  ["arrowleft", "Left"], ["arrowright", "Right"], ["pageup", "PageUp"], ["pagedown", "PageDown"],
]);

function keyLabel(key: string): string {
  return keyLabels.get(key) ?? (key[0]?.toUpperCase() ?? "") + key.slice(1);
}

export function shortcutModifiers(shortcut: KeybindingShortcut, platform = defaultPlatform) {
  const mac = isMacPlatform(platform);
  return {
    meta: shortcut.metaKey || shortcut.modKey && mac,
    ctrl: shortcut.ctrlKey || shortcut.modKey && !mac,
    alt: shortcut.altKey,
    shift: shortcut.shiftKey,
  };
}

export function shortcutParts(shortcut: KeybindingShortcut, platform = defaultPlatform): string[] {
  const { meta, ctrl, alt, shift } = shortcutModifiers(shortcut, platform);
  return (isMacPlatform(platform)
    ? [meta && "⌘", ctrl && "⌃", alt && "⌥", shift && "⇧", keyLabel(shortcut.key)]
    : [ctrl && "Ctrl", meta && "Meta", alt && "Alt", shift && "Shift", keyLabel(shortcut.key)]
  ).filter(value => typeof value === "string");
}

export function shortcutLabel(shortcut: KeybindingShortcut, platform = defaultPlatform): string {
  if (!isMacPlatform(platform)) return shortcutParts(shortcut, platform).join("+");
  const { meta, ctrl, alt, shift } = shortcutModifiers(shortcut, platform);
  return (ctrl ? "⌃" : "") + (alt ? "⌥" : "") + (shift ? "⇧" : "") + (meta ? "⌘" : "") + keyLabel(shortcut.key);
}

export function conflictKey(shortcut: KeybindingShortcut, platform = defaultPlatform): string {
  const { meta, ctrl, alt, shift } = shortcutModifiers(shortcut, platform);
  return JSON.stringify([shortcut.key, meta, ctrl, alt, shift]);
}

export function captureShortcut(event: ShortcutEventLike, platform = defaultPlatform): string | undefined {
  const preferred = shortcutKeyFromEvent(event);
  const key = preferred.length === 1 || /^(?:escape|arrow(?:up|down|left|right)|enter|tab|backspace|delete|home|end|pageup|pagedown|f[1-9]\d?)$/.test(preferred)
    ? preferred : [...resolveEventKeys(event)].find(value => value.length === 1);
  if (!key) return;
  const mac = isMacPlatform(platform);
  return formatShortcut({
    key, modKey: mac ? event.metaKey : event.ctrlKey, metaKey: !mac && event.metaKey,
    ctrlKey: mac && event.ctrlKey, shiftKey: event.shiftKey, altKey: event.altKey,
  });
}

export function resolveRule(rule: KeyRule): ResolvedKeyRule | undefined {
  const shortcut = parseKeybindingShortcut(rule.key);
  const condition = rule.when === undefined ? undefined : parseKeybindingWhenExpression(rule.when);
  if (!shortcut || condition === null) return;
  return { rule, shortcut, condition };
}

export function ruleIdentity(rule: KeyRule): string {
  const resolved = resolveRule(rule);
  return JSON.stringify([
    rule.command, resolved ? formatShortcut(resolved.shortcut) : rule.key,
    resolved?.condition ? whenExpression(resolved.condition) : rule.when ?? null,
  ]);
}

export function effectiveRules(custom: readonly KeyRule[] = []): KeyRule[] {
  const overridden = new Set(custom.map(rule => rule.command));
  return [...defaultRules.filter(rule => !overridden.has(rule.command)), ...custom].slice(-maxKeybindings);
}

export function compileRules(rules: readonly KeyRule[]): ResolvedKeyRule[] {
  return rules.flatMap(rule => {
    const resolved = resolveRule(rule);
    return resolved ? [resolved] : [];
  });
}

export const compiledDefaults = compileRules(defaultRules);

// T3 Code v0.1.12, apps/web/src/keybindings.ts, adapts the opposite send chord to send preferences.
export function shortcutForContext(binding: ResolvedKeyRule, context: KeybindingContext): KeybindingShortcut {
  const { shortcut, rule } = binding;
  if (context.composerRequiresModifier && rule.command === "composer.sendAlternate" && shortcut.key === "enter" &&
    shortcut.modKey && !shortcut.metaKey && !shortcut.ctrlKey && !shortcut.altKey && !shortcut.shiftKey) {
    return { ...shortcut, shiftKey: true };
  }
  return shortcut;
}

export function resolveCommand(
  event: ShortcutEventLike,
  context: KeybindingContext = {},
  rules: readonly ResolvedKeyRule[] = compiledDefaults,
): KeyCommand | undefined {
  return rules.findLast(binding => (!binding.condition || evaluateWhen(binding.condition, context)) &&
    matchesKeybindingShortcut(
      event, shortcutForContext(binding, context), context.platform ?? defaultPlatform,
    ))?.rule.command;
}

export function effectiveShortcutLabel(
  command: KeyCommand,
  context: KeybindingContext = {},
  rules: readonly ResolvedKeyRule[] = compiledDefaults,
): string | undefined {
  const claimed = new Set<string>();
  for (const binding of [...rules].reverse()) {
    if (binding.condition && !evaluateWhen(binding.condition, context)) continue;
    const shortcut = shortcutForContext(binding, context);
    const chord = conflictKey(shortcut, context.platform);
    if (claimed.has(chord)) continue;
    if (binding.rule.command === command) return shortcutLabel(shortcut, context.platform);
    claimed.add(chord);
  }
}
