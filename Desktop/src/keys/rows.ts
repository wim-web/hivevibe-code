import { t } from "../i18n";
import type { DeviceSettings } from "../settings/contract";
import { commandTitle, commandTitles, compareCommands, keyCommands, type KeyRule } from "./commands";
import {
  compileRules, compiledDefaults, conflictKey, contextFlags, effectiveRules, evaluateWhen, formatShortcut, ruleIdentity,
  shortcutForContext, shortcutLabel, whenExpression, type KeybindingContext, type ResolvedKeyRule,
} from "./config";
import type { KeybindingState } from "./contract";
import { parseKeybindingShortcut, parseKeybindingWhenExpression, type KeybindingWhenNode } from "./parsing";

export interface KeybindingRow extends ResolvedKeyRule {
  id: string;
  savedRule: KeyRule;
  source: "Default" | "Custom";
  unassigned: boolean;
  original?: KeyRule;
  labels: string[];
}

const defaultByID = new Map(compiledDefaults.map(binding => [ruleIdentity(binding.rule), binding.rule]));

function canonicalRule(binding: ResolvedKeyRule): KeyRule {
  return {
    command: binding.rule.command,
    key: formatShortcut(binding.shortcut),
    when: binding.condition && whenExpression(binding.condition),
  };
}

function defaultFor(binding: ResolvedKeyRule, sameCommand: readonly ResolvedKeyRule[], assigned: ReadonlySet<string>) {
  const exact = defaultByID.get(ruleIdentity(binding.rule));
  if (exact) return exact;
  const rule = canonicalRule(binding);
  const find = (matches: (candidate: ResolvedKeyRule) => boolean) =>
    sameCommand.find(candidate => matches(candidate) && !assigned.has(ruleIdentity(candidate.rule))) ??
    sameCommand.find(matches);
  const original = (rule.when === "false" ? find(candidate => formatShortcut(candidate.shortcut) === rule.key) : undefined) ??
    find(candidate => canonicalRule(candidate).when === rule.when) ?? find(() => true);
  return original?.rule;
}

export function buildKeybindingRows(
  state?: KeybindingState,
  sendShortcut: DeviceSettings["sendShortcut"] = "enter",
  platform?: string,
): KeybindingRow[] {
  const bindings = compileRules(effectiveRules(state?.rules));
  const modes = sendShortcut === "mod-enter-multiline" ? [false, true] : [sendShortcut === "mod-enter"];
  const rows = new Map<string, KeybindingRow>();
  const assigned = new Set(bindings.map(binding => ruleIdentity(binding.rule)));
  for (const binding of bindings) {
    const rule = canonicalRule(binding);
    const id = ruleIdentity(rule);
    const defaults = compiledDefaults.filter(candidate => candidate.rule.command === rule.command);
    const original = defaultFor(binding, defaults, assigned);
    const originalShortcut = original && parseKeybindingShortcut(original.key);
    const unassigned = rule.when === "false" && !!originalShortcut && rule.key === formatShortcut(originalShortcut);
    const labels = unassigned ? [] : [...new Set(modes.map(composerRequiresModifier =>
      shortcutLabel(shortcutForContext(binding, { composerRequiresModifier }), platform),
    ))];
    rows.set(id, { ...binding, savedRule: binding.rule, rule, id, original,
      unassigned, labels, source: defaultByID.has(id) ? "Default" : "Custom" });
  }
  return Array.from(rows.values()).sort((left, right) =>
    compareCommands(left.rule.command, right.rule.command, command => command) || left.rule.key.localeCompare(right.rule.key),
  );
}

function contextNames(node: KeybindingWhenNode | undefined, names: Set<string>) {
  if (!node) return;
  if (node.type === "identifier") { names.add(node.name); return; }
  if (node.type === "not") contextNames(node.node, names);
  else {
    contextNames(node.left, names);
    contextNames(node.right, names);
  }
}

function overlap(left: KeybindingWhenNode | undefined, right: KeybindingWhenNode | undefined, platform?: string) {
  const candidates = new Set<string>();
  contextNames(left, candidates);
  contextNames(right, candidates);
  const flags = contextFlags.filter(name => candidates.has(name));
  const context: KeybindingContext = { platform };
  for (let mask = 0; mask < 1 << flags.length; mask++) {
    flags.forEach((flag, index) => { context[flag] = !!(mask & (1 << index)); });
    if ((!left || evaluateWhen(left, context)) && (!right || evaluateWhen(right, context))) return true;
  }
  return false;
}

export function bindingConflicts(
  rows: readonly KeybindingRow[],
  rule: KeyRule,
  replacing?: string,
  platform?: string,
  sendShortcut: DeviceSettings["sendShortcut"] = "enter",
): string[] {
  const shortcut = parseKeybindingShortcut(rule.key);
  const condition = rule.when === undefined ? undefined : parseKeybindingWhenExpression(rule.when);
  if (!shortcut || condition === null) return [];
  const modes = sendShortcut === "mod-enter-multiline" ? [false, true] : [sendShortcut === "mod-enter"];
  return [...new Set(rows.flatMap(row => {
    if (row.id === replacing || row.rule.command === rule.command || row.unassigned) return [];
    const matchingKey = modes.some(composerRequiresModifier => {
      const context = { composerRequiresModifier };
      return conflictKey(shortcutForContext({ shortcut, rule }, context), platform) ===
        conflictKey(shortcutForContext(row, context), platform);
    });
    return matchingKey && overlap(condition, row.condition, platform) ? [commandTitle(row.rule.command)] : [];
  }))].sort((a, b) => a.localeCompare(b));
}

const groups = [
  { title: ["Navigation", "ナビゲーション"], prefixes: ["sidebar", "rightPanel", "commandPalette", "filePicker", "projectSearch", "navigation"] },
  { title: ["Threads", "スレッド"], prefixes: ["thread", "chat", "pullRequest"] },
  { title: ["Composer", "入力欄"], prefixes: ["composer", "modelPicker"] },
  { title: ["Terminal", "ターミナル"], prefixes: ["terminal"] },
  { title: ["Preview & diff", "プレビューと差分"], prefixes: ["preview", "diff"] },
  { title: ["Other", "その他"], prefixes: ["usage", "threadPanel"] },
] as const;

export function filterKeybindingGroups(rows: readonly KeybindingRow[], query: string) {
  const needle = query.trim().toLowerCase();
  const shown = rows.filter(row => [
    ...commandTitles(row.rule.command), row.rule.command, row.rule.key, row.rule.when ?? "", row.source,
    row.source === "Default" ? "既定" : "カスタム", ...row.labels,
  ].some(value => value.toLowerCase().includes(needle)));
  return groups.flatMap(group => {
    const assigned = shown.filter(({ rule }) => group.prefixes.some(prefix => rule.command.startsWith(prefix + ".")));
    return assigned.length ? [{ id: group.title[0], title: t(group.title[0], group.title[1]), rows: assigned }] : [];
  });
}

export function buildKeybindingSearchRows(state?: KeybindingState) {
  const rows = buildKeybindingRows(state);
  return [...keyCommands].sort((a, b) => compareCommands(a, b, commandTitle)).map(command => ({
    command,
    title: commandTitle(command),
    keywords: [
      ...commandTitles(command), command,
      ...rows.filter(row => row.rule.command === command).flatMap(row =>
        [row.rule.key, row.rule.when ?? "", ...row.labels],
      ),
    ].join(" "),
  }));
}
