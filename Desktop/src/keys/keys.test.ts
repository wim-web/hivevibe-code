import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultRules, type KeyRule } from "./commands";
import { captureShortcut, compileRules, effectiveRules, effectiveShortcutLabel, resolveCommand, ruleIdentity } from "./config";
import { createKeyHost } from "./host";
import { bindingConflicts, buildKeybindingRows, filterKeybindingGroups } from "./rows";

const chord = (key: string, flags?: Partial<KeyboardEvent>) => ({
  key, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...flags,
});
const mod = { metaKey: true };
const sidebar: KeyRule = { key: "mod+b", command: "sidebar.toggle" };
const chat: KeyRule = { key: "mod+n", command: "chat.new", when: "!terminalFocus" };
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function keyHost(openFile = vi.fn(async (_path: string) => "")) {
  const root = await mkdtemp(join(tmpdir(), "hvc-keybindings-"));
  roots.push(root);
  const emit = vi.fn();
  return { ...createKeyHost({ root, openFile, emit }), openFile, emit, path: join(root, "keybindings.json") };
}

describe("the keybinding resolver", () => {
  it("matches default shortcuts against focused terminal, preview, composer and model surfaces", () => {
    expect(resolveCommand(chord("n", mod))).toBe("chat.new");
    expect(resolveCommand(chord("n", mod), { terminalFocus: true })).toBe("terminal.new");
    expect(resolveCommand(chord("w", mod), { terminalFocus: true })).toBe("terminal.toggle");
    expect(resolveCommand(chord("d", mod))).toBe("diff.toggle");
    expect(resolveCommand(chord("∫", { ...mod, altKey: true, code: "KeyB" }))).toBe("rightPanel.toggle");
    expect(resolveCommand(chord("f", mod), { previewFocus: true })).toBe("preview.find");
    expect(resolveCommand(chord("f", mod))).toBe("chat.find");
    expect(resolveCommand(chord("{", { ...mod, shiftKey: true, code: "BracketLeft" }))).toBe("thread.previous");
    expect(resolveCommand(chord("9", mod), { modelPickerOpen: true })).toBe("modelPicker.jump.9");
    expect(resolveCommand(chord("9", mod))).toBe("thread.jump.9");
    expect(resolveCommand(chord("c"), { usagePageOpen: true })).toBe("usage.cost");
    expect(resolveCommand(chord("c"))).toBeUndefined();
    expect(resolveCommand(chord("Enter", mod), { composerFocus: true })).toBeUndefined();
    expect(resolveCommand(chord("Enter", { ...mod, shiftKey: true }), {
      composerFocus: true, turnRunning: true, composerRequiresModifier: true,
    })).toBe("composer.sendAlternate");
    expect(effectiveShortcutLabel("composer.sendAlternate", {
      composerFocus: true, turnRunning: true, composerRequiresModifier: true,
    })).toBe("⇧⌘Enter");
  });

  it("uses the last rule with a matching context and ignores unassigned rules", () => {
    const rules = compileRules(effectiveRules([
      { key: "mod+k", command: "commandPalette.toggle", when: "false" },
      { key: "mod+e", command: "chat.new", when: "!terminalFocus && (composerFocus || rightPanelOpen)" },
      { key: "mod+e", command: "commandPalette.toggle", when: "rightPanelOpen" },
    ]));
    expect(resolveCommand(chord("k", mod), {}, rules)).toBeUndefined();
    expect(resolveCommand(chord("e", mod), { composerFocus: true }, rules)).toBe("chat.new");
    expect(resolveCommand(chord("e", mod), { composerFocus: true, rightPanelOpen: true }, rules)).toBe("commandPalette.toggle");
    expect(effectiveShortcutLabel("chat.new", { composerFocus: true, rightPanelOpen: true }, rules)).toBeUndefined();
  });

  it("records unshifted keys and canonicalizes equivalent file entries", () => {
    expect(captureShortcut(chord("!", { ...mod, shiftKey: true, code: "Digit1" }))).toBe("mod+shift+1");
    expect(captureShortcut(chord(" ", { ctrlKey: true }))).toBe("ctrl+space");
    expect(captureShortcut(chord("Shift", { shiftKey: true }))).toBeUndefined();
    expect(ruleIdentity({ ...sidebar, key: " Cmd + B ", when: " ! terminalFocus " }))
      .toBe(ruleIdentity({ ...sidebar, key: "meta+b", when: "!terminalFocus" }));
  });

  it("flags overlapping contexts and displays dynamic shortcuts in the settings rows", () => {
    const rows = buildKeybindingRows(undefined, "mod-enter-multiline");
    expect(bindingConflicts(rows, { ...sidebar, key: "mod+w", when: "terminalFocus" })).toEqual(["Terminal: Toggle"]);
    expect(bindingConflicts(rows, { ...sidebar, key: "mod+f", when: "terminalFocus && !previewFocus" })).toEqual([]);
    expect(bindingConflicts(rows, { ...sidebar, key: "mod+d", when: "terminalOpen && !terminalFocus" })).toEqual(["Diff: Toggle"]);
    expect(bindingConflicts(rows, { ...sidebar, key: "mod+d", when: "false" })).toEqual([]);
    expect(rows.find(row => row.rule.command === "composer.sendAlternate")?.labels).toEqual(["⌘Enter", "⇧⌘Enter"]);
    expect(filterKeybindingGroups(rows, "mod+shift+b").flatMap(group => group.rows).map(row => row.rule.command))
      .toEqual(["threadPanel.toggle"]);
  });
});

describe("the persisted keybindings", () => {
  it("preserves external entries and inherits other defaults when a rule is changed", async () => {
    const host = await keyHost();
    const future = { key: "mod+g", command: "future.command", extra: "kept" };
    const unreadable = { key: "mod+", command: "chat.new" };
    await writeFile(host.path, JSON.stringify([future, unreadable, 42]));
    const rule: KeyRule = { ...chat, key: "mod+m" };
    const result = await host.invoke({ action: "save", rule, replacing: chat });
    expect(result.state.rules).toEqual([{ ...chat, key: "mod+shift+o" }, rule]);
    expect(JSON.parse(await readFile(host.path, "utf8"))).toEqual([{ ...chat, key: "mod+shift+o" }, future, unreadable, 42, rule]);
    expect(host.reload()).toEqual(result);
    expect(host.emit).toHaveBeenCalledTimes(1);
    expect(resolveCommand(chord("n", mod), {}, compileRules(effectiveRules(result.state.rules)))).toBeUndefined();
  });

  it("keeps a default disabled through reload and restores it when reset", async () => {
    const host = await keyHost();
    const disabled = { ...sidebar, when: "false" };
    await host.invoke({ action: "save", rule: disabled, replacing: sidebar });
    const state = host.reload().state;
    expect(buildKeybindingRows(state).find(row => row.rule.command === "sidebar.toggle")?.unassigned).toBe(true);
    expect(resolveCommand(chord("b", mod), {}, compileRules(effectiveRules(state.rules)))).toBeUndefined();
    await host.invoke({ action: "save", rule: sidebar, replacing: disabled });
    expect(buildKeybindingRows(host.reload().state).find(row => row.rule.command === "sidebar.toggle")?.source).toBe("Default");
  });

  it("creates a file for the editor, reloads external edits, and lets users repair invalid JSON", async () => {
    const host = await keyHost();
    expect((await host.invoke({ action: "openFile" })).state.rules).toEqual(defaultRules);
    expect(host.openFile).toHaveBeenCalledWith(host.path);
    await writeFile(host.path, "{");
    const state = host.reload().state;
    expect(state).toEqual({ rules: [], loadFailure: "Expected a JSON array in keybindings.json." });
    await expect(host.invoke({ action: "save", rule: sidebar })).rejects.toThrow("Expected a JSON array");
    await host.invoke({ action: "openFile" });
    expect(await readFile(host.path, "utf8")).toBe("{");
    await writeFile(host.path, JSON.stringify([{ ...sidebar, key: "mod+e" }]));
    expect(host.reload().state.loadFailure).toBeUndefined();
    expect(host.emit.mock.calls.at(-1)?.[0]).toMatchObject({ state: { rules: [{ ...sidebar, key: "mod+e" }] } });
  });

  it("rejects malformed IPC requests and attempts to replace a stale selection", async () => {
    const host = await keyHost();
    await expect(host.invoke({ action: "openFile", path: "/tmp/other" })).rejects.toThrow();
    await expect(host.invoke({ action: "save", rule: { ...sidebar, when: "(" } })).rejects.toThrow();
    await writeFile(host.path, JSON.stringify([{ ...sidebar, key: "mod+f" }]));
    await expect(host.invoke({ action: "save", rule: { ...sidebar, key: "mod+e" }, replacing: sidebar }))
      .rejects.toThrow("shortcut changed");
    expect(JSON.parse(await readFile(host.path, "utf8"))).toEqual([{ ...sidebar, key: "mod+f" }]);
  });
});
