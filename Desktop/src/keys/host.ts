import { join } from "node:path";
import { WorkspaceDirectory, type WorkspaceStoreError } from "../workspace/io";
import { defaultRules, keyCommands, type KeyCommand, type KeyRule } from "./commands";
import {
  compileRules, compiledDefaults, effectiveRules, maxKeybindings, resolveCommand, resolveRule, ruleIdentity,
  type KeybindingContext,
} from "./config";
import { keyRequest, type KeybindingState, type KeyEvent, type KeyResponse } from "./contract";
import type { ShortcutEventLike } from "./matching";

const fileName = "keybindings.json";
const maxFileBytes = 1_048_576;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const commands = new Set<string>(keyCommands);

function readableRule(raw: unknown): KeyRule | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const { key, command, when } = raw as Record<string, unknown>;
  if (typeof key !== "string" || key.length > 64 || typeof command !== "string" || command.length > 64 ||
    !commands.has(command.trim()) || when !== undefined && (typeof when !== "string" || when.trim().length > 256)) return;
  const rule = { key: key.trim(), command: command.trim() as KeyCommand, when: typeof when === "string" ? when.trim() : undefined };
  return resolveRule(rule) ? rule : undefined;
}

function parseFile(contents: Uint8Array): unknown[] {
  let data: unknown;
  try {
    data = JSON.parse(utf8.decode(contents));
  } catch {
    throw new Error("Expected a JSON array in keybindings.json.");
  }
  if (!Array.isArray(data)) throw new Error("Expected a JSON array in keybindings.json.");
  return data;
}

function readFile(folder: WorkspaceDirectory): unknown[] | undefined {
  const contents = folder.readPrefix(fileName, maxFileBytes + 1);
  if (!contents) return;
  if (contents.bytes.length > maxFileBytes) throw new Error("keybindings.json exceeds 1 MB.");
  if (!contents.unchanged) throw new Error("keybindings.json changed during reading.");
  return parseFile(contents.bytes);
}

function readRules(entries: readonly unknown[]): KeyRule[] {
  return entries.flatMap(entry => {
    const rule = readableRule(entry);
    return rule ? [rule] : [];
  }).slice(-maxKeybindings);
}

function update(entries: readonly unknown[], rule: KeyRule, target?: KeyRule): unknown[] {
  const custom = readRules(entries);
  const existing = effectiveRules(custom);
  const replacement = target && ruleIdentity(target);
  const id = ruleIdentity(rule);
  if (replacement && !existing.some(saved => ruleIdentity(saved) === replacement)) {
    throw new Error("The shortcut changed on disk. Reopen the editor and try again.");
  }
  const inheritsDefaults = !custom.some(saved => saved.command === rule.command);
  const siblings = inheritsDefaults
    ? existing.filter(saved => saved.command === rule.command && ![replacement, id].includes(ruleIdentity(saved)))
    : [];
  const retained = entries.filter(raw => {
    const saved = readableRule(raw);
    return !saved || ![replacement, id].includes(ruleIdentity(saved));
  });
  if (readRules([...siblings, ...retained]).length >= maxKeybindings) {
    throw new Error("The keybinding file already contains 256 shortcuts.");
  }
  return [...siblings, ...retained, rule];
}

function writeFile(folder: WorkspaceDirectory, entries: readonly unknown[]) {
  const encoded = JSON.stringify(entries, null, 2) + "\n";
  if (Buffer.byteLength(encoded) > maxFileBytes) throw new Error("keybindings.json exceeds 1 MB.");
  folder.write(fileName, encoded);
}

export interface KeyHostOptions {
  root: string;
  openFile: (path: string) => void | string | Promise<void | string>;
  emit?: (event: KeyEvent) => void;
}

export function createKeyHost({ root, openFile, emit }: KeyHostOptions) {
  let published: string | undefined;
  let rules = compiledDefaults;

  function publish(state: KeybindingState): KeyResponse {
    const serialized = JSON.stringify(state);
    if (serialized !== published) {
      published = serialized;
      rules = compileRules(effectiveRules(state.rules));
      emit?.({ type: "changed", state });
    }
    return { type: "state", state };
  }

  function useFolder<T>(create: boolean, operation: (folder: WorkspaceDirectory) => T): T {
    const folder = WorkspaceDirectory.open(root, create);
    try { return operation(folder); }
    finally { folder.close(); }
  }

  function reload(): KeyResponse {
    try {
      return publish({ rules: useFolder(false, folder => readRules(readFile(folder) ?? [])) });
    } catch (error) {
      if ((error as WorkspaceStoreError).code === "ENOENT") return publish({ rules: [] });
      return publish({ rules: [], loadFailure: error instanceof Error ? error.message : String(error) });
    }
  }

  async function invoke(input: unknown): Promise<KeyResponse> {
    const request = keyRequest.parse(input);
    if (request.action === "read") return reload();
    if (request.action === "openFile") {
      useFolder(true, folder => {
        if (folder.fileSize(fileName, true) === undefined) writeFile(folder, defaultRules);
      });
      const error = await openFile(join(root, fileName));
      if (error) throw new Error(error);
      return reload();
    }
    try {
      useFolder(true, folder => {
        const rows = readFile(folder) ?? [];
        if (request.action === "save") writeFile(folder, update(rows, request.rule, request.replacing));
        else {
          const target = ruleIdentity(request.rule);
          const retained = rows.filter(row => {
            const rule = readableRule(row);
            return !rule || ruleIdentity(rule) !== target;
          });
          if (retained.length !== rows.length) writeFile(folder, retained);
        }
      });
    } catch (error) {
      reload();
      throw error;
    }
    return reload();
  }

  function resolveShortcut(event: ShortcutEventLike, context: KeybindingContext) {
    if (published === undefined) reload();
    return resolveCommand(event, context, rules);
  }

  return { invoke, reload, resolveShortcut };
}
