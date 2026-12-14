import { join } from "node:path";
import { z } from "zod";
import { uuid } from "../domain";
import { parseJSON } from "./index-format";
import { access, type WorkspaceDirectory } from "./io";

export const pendingRewindName = ".pending-rewind.json";
export const agentMessagesName = "messages.ndjson";
export const agentThreadName = "agent-thread.json";

const targetSchema = z.object({ project: uuid, thread: uuid, request: uuid });
const rewindSchema = z.object({
  target: targetSchema,
  original: z.array(z.string()),
  replacement: z.array(z.string()),
});

export type RewindTarget = z.infer<typeof targetSchema>;
type RewindJournal = z.infer<typeof rewindSchema>;

export function isHistoryName(name: string): boolean {
  return !name.includes("/") && !name.includes("\0") && (
    name.endsWith(".jsonl") || name === agentMessagesName || name === agentThreadName
    || name === "codex-thread.json" || name === "transcript-snapshot.json"
  );
}

function validate(journal: RewindJournal): RewindJournal {
  const { original, replacement, target } = journal;
  const result = new Set(replacement);
  const validReplacement = result.size === 0
    || (result.size === 1 && result.has(target.thread + ".jsonl"))
    || (result.size === 2 && result.has(agentMessagesName) && result.has(agentThreadName));
  if (!original.every(isHistoryName) || new Set(original).size !== original.length
    || result.size !== replacement.length || !validReplacement) {
    throw new Error("Invalid rewind history filenames.");
  }
  return journal;
}

export function readRewind(root: WorkspaceDirectory): RewindJournal | undefined {
  const bytes = root.read(pendingRewindName);
  if (!bytes) return undefined;
  try {
    return validate(rewindSchema.parse(parseJSON(bytes)));
  } catch {
    throw access(join(root.path, pendingRewindName), new Error("Invalid rewind journal."));
  }
}

function stageName(target: RewindTarget): string {
  return ".rewind-" + target.request;
}

function backupName(target: RewindTarget): string {
  return ".rewind-backup-" + target.request;
}

function requireFile(directory: WorkspaceDirectory, name: string): void {
  if (directory.fileSize(name, true) === undefined) {
    throw access(join(directory.path, name), new Error("Missing rewind history file."));
  }
}

export function prepareRewind(history: WorkspaceDirectory, target: RewindTarget, writeJournal: (journal: RewindJournal) => void): RewindJournal {
  const original = history.entries().map(({ name }) => name).filter(isHistoryName).sort();
  const journal = history.within([stageName(target)], (stage) => {
    const replacement = stage.entries().map(({ name }) => name).sort();
    const journal = validate({ target, original, replacement });
    for (const name of original) requireFile(history, name);
    for (const name of replacement) requireFile(stage, name);
    return journal;
  });
  if (!journal) throw access(history.path, new Error("Missing rewind history stage."));
  const backup = backupName(target);
  history.mkdir(backup, true);
  try {
    writeJournal(journal);
  } catch (error) {
    history.remove(backup, true);
    throw error;
  }
  return journal;
}

export function installRewindHistory(history: WorkspaceDirectory, journal: RewindJournal): void {
  const movedOriginal = history.within([backupName(journal.target)], (backup) => {
    for (const name of journal.original) {
      requireFile(history, name);
      history.move(name, backup, name, true);
    }
    return true;
  });
  const movedReplacement = movedOriginal && history.within([stageName(journal.target)], (stage) => {
    for (const name of journal.replacement) {
      requireFile(stage, name);
      stage.move(name, history, name, true);
    }
    return true;
  });
  if (!movedReplacement) throw access(history.path, new Error("Missing rewind history folder."));
}

function removeHistoryFolder(history: WorkspaceDirectory, name: string): void {
  history.within([name], (directory) => {
    for (const { name } of directory.entries()) directory.remove(name);
  });
  history.remove(name, true);
}

export function discardRewindStage(history: WorkspaceDirectory, target: RewindTarget): void {
  removeHistoryFolder(history, stageName(target));
}

export function recoverRewindHistory(history: WorkspaceDirectory, journal: RewindJournal, committed: boolean): void {
  const backup = backupName(journal.target);
  if (!committed) {
    const old = new Set(journal.original);
    const active = new Set(history.entries().map(({ name }) => name));
    for (const name of journal.replacement) {
      // An exact filename comparison preserves old lowercase names on case-insensitive volumes.
      if (!old.has(name) && active.has(name)) history.remove(name);
    }
    history.within([backup], (folder) => {
      for (const { name } of folder.entries()) {
        if (!old.has(name)) throw access(folder.path, new Error("Unexpected rewind backup filename."));
        requireFile(folder, name);
        folder.move(name, history, name, false);
      }
    });
    for (const name of journal.original) requireFile(history, name);
  }
  discardRewindStage(history, journal.target);
  removeHistoryFolder(history, backup);
}
