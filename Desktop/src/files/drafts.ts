import { useSyncExternalStore } from "react";
import { textByteLimit, type FileErrorCode, type FileInvoker, type TextPreview } from "./contract";
import { FileError } from "./errors";

interface Draft {
  threadID: string;
  path: string;
  original: TextPreview;
  text: string;
  invoke: FileInvoker;
  timer?: ReturnType<typeof setTimeout>;
  inFlight?: Promise<void>;
  issue?: FileErrorCode;
}

const drafts = new Map<string, Draft>();
const saved = new Map<string, { from: string; preview: TextPreview }>();
const listeners = new Set<() => void>();
const utf8 = new TextEncoder();
let version = 0;
const draftKey = (threadID: string, path: string) => JSON.stringify([threadID, path]);

function publish(): void {
  version++;
  for (const listener of listeners) listener();
}

export function useFileDrafts(threadID: string): Draft[] {
  useSyncExternalStore(
    (listen) => {
      listeners.add(listen);
      return () => { listeners.delete(listen); };
    },
    () => version,
    () => version,
  );
  return [...drafts.values()].filter((draft) => draft.threadID === threadID);
}

export function displayedFileText(threadID: string, path: string, preview: TextPreview): TextPreview {
  const latest = saved.get(draftKey(threadID, path));
  return latest?.from === preview.revision ? latest.preview : preview;
}

function schedule(draft: Draft, delay = 500): void {
  clearTimeout(draft.timer);
  draft.timer = setTimeout(() => {
    draft.timer = undefined;
    void save(draft);
  }, delay);
}

function save(draft: Draft): Promise<void> {
  if (draft.inFlight) return draft.inFlight;
  const key = draftKey(draft.threadID, draft.path);
  if (drafts.get(key) !== draft) return Promise.resolve();
  const { original, text, threadID, path, invoke } = draft;
  const pending = async () => {
    if (utf8.encode(text).length > textByteLimit) {
      draft.issue = "editTooLarge";
      return;
    }
    try {
      const response = await invoke({ action: "save", threadID, path, revision: original.revision, text });
      if (response.kind !== "text") {
        draft.issue = response.kind === "error" ? response.code : "failed";
        if (draft.issue === "readOnly") schedule(draft, 1000);
        return;
      }
      const prior = saved.get(key);
      const from = prior?.preview.revision === original.revision ? prior.from : original.revision;
      saved.delete(key);
      saved.set(key, { from, preview: response });
      if (saved.size > 20) saved.delete(saved.keys().next().value!);
      draft.original = response;
      draft.issue = undefined;
      if (draft.text === text) {
        clearTimeout(draft.timer);
        drafts.delete(key);
      } else {
        schedule(draft);
      }
    } catch {
      draft.issue = "failed";
    }
  };
  draft.inFlight = pending().finally(() => {
    draft.inFlight = undefined;
    publish();
  });
  publish();
  return draft.inFlight;
}

export function editFileText(
  threadID: string,
  path: string,
  original: TextPreview,
  text: string,
  invoke: FileInvoker,
): void {
  const key = draftKey(threadID, path);
  const draft = drafts.get(key) ?? { threadID, path, original, text, invoke };
  draft.text = text;
  draft.invoke = invoke;
  if (!draft.inFlight && text === draft.original.text) {
    clearTimeout(draft.timer);
    drafts.delete(key);
  } else {
    drafts.set(key, draft);
    schedule(draft);
  }
  publish();
}

export function discardFileEdits(threadID: string, path: string): void {
  const key = draftKey(threadID, path);
  const draft = drafts.get(key);
  if (draft?.inFlight) return;
  clearTimeout(draft?.timer);
  drafts.delete(key);
  saved.delete(key);
  publish();
}

async function flushDraft(draft: Draft): Promise<void> {
  const key = draftKey(draft.threadID, draft.path);
  while (drafts.get(key) === draft) {
    clearTimeout(draft.timer);
    draft.timer = undefined;
    await save(draft);
    if (draft.issue) throw new FileError(draft.issue);
  }
}

export function flushFileEdits(threadID?: string): Promise<void> {
  return Promise.all([...drafts.values()].filter((draft) => !threadID || draft.threadID === threadID)
    .map(flushDraft)).then(() => {});
}

export function flushFileEdit(threadID: string, path: string): Promise<void> {
  const draft = drafts.get(draftKey(threadID, path));
  return draft ? flushDraft(draft) : Promise.resolve();
}

// A textarea exposes normalized LF. Preserve the existing line terminators for lines outside an edit.
export function restoreFileLineEndings(original: string, input: string): string {
  if (!original.includes("\r")) return input;
  const endings = original.match(/\r\n|\r|\n/g) ?? [];
  const normalized = original.replace(/\r\n?/g, "\n");
  if (normalized === input) return original;
  let prefix = 0;
  while (prefix < Math.min(normalized.length, input.length) && normalized[prefix] === input[prefix]) prefix++;
  let suffix = 0;
  while (suffix < Math.min(normalized.length, input.length) - prefix &&
         normalized[normalized.length - 1 - suffix] === input[input.length - 1 - suffix]) suffix++;
  const countLines = (text: string) => (text.match(/\n/g) ?? []).length;
  const unchangedHead = countLines(normalized.slice(0, prefix));
  const unchangedTail = countLines(normalized.slice(normalized.length - suffix));
  const outputLines = countLines(input);
  const commonEnding = endings.find((ending) => ending !== "\n") ?? "\n";
  let index = 0;
  return input.replace(/\n/g, () => {
    const current = index++;
    if (current < unchangedHead) return endings[current] ?? commonEnding;
    if (current >= outputLines - unchangedTail) return endings[endings.length - outputLines + current] ?? commonEnding;
    return endings[Math.min(current, endings.length - unchangedTail - 1)] ?? commonEnding;
  });
}
