import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ComposerAttachment } from "../domain";
import { t } from "../i18n";
import type { ChatInvoke } from "./Chat";

export interface Draft {
  text: string;
  attachments: ComposerAttachment[];
}

export const emptyDraft: Draft = { text: "", attachments: [] };

function sameDraft(left: Draft, right: Draft) {
  return left.text === right.text && left.attachments.length === right.attachments.length
    && left.attachments.every((entry, index) => {
      const other = right.attachments[index];
      return other?.id === entry.id && other.name === entry.name && other.payload?.data === entry.payload?.data
        && other.storedFile?.key === entry.storedFile?.key && other.storedFile?.sizeBytes === entry.storedFile?.sizeBytes
        && other.payload?.mimeType === entry.payload?.mimeType && other.sideChatReference === entry.sideChatReference;
    });
}

interface DraftEdit {
  value: Draft;
  write?: { invoke: ChatInvoke; error?: string };
  revision?: number;
}

const unfinished = new Map<string, DraftWriter>();
const visible = new Set<DraftWriter>();

class DraftWriter {
  private current?: DraftEdit;
  private listeners = new Set<() => void>();
  private tail = Promise.resolve();
  private queued?: () => void;
  private timer?: ReturnType<typeof setTimeout>;
  private lastWrite = 0;

  constructor(private id: string) {}

  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    visible.add(this);
    return () => {
      this.listeners.delete(notify);
      if (!this.listeners.size) {
        visible.delete(this);
        this.queued?.();
      }
    };
  };

  snapshot = () => this.current;

  private publish(edit?: DraftEdit) {
    this.current = edit;
    if (edit?.write) unfinished.set(this.id, this);
    else if (unfinished.get(this.id) === this) unfinished.delete(this.id);
    for (const notify of this.listeners) notify();
  }

  save = (value: Draft, invoke: ChatInvoke) => {
    const edit = { value, write: { invoke } };
    this.publish(edit);
    clearTimeout(this.timer);
    this.queued = () => {
      this.queued = undefined;
      clearTimeout(this.timer);
      this.lastWrite = Date.now();
      this.tail = this.tail.then(async () => {
        if (edit !== this.current) return;
        try {
          const result = await invoke({ action: "draft", ...value });
          // The workspace update can arrive after the write completes. Keep the
          // editor's value in the same snapshot until the workspace catches up.
          if (edit === this.current) this.publish({ value, revision: result?.draftRevision });
        } catch (error) {
          if (edit === this.current) {
            const message = error instanceof Error ? error.message : t("Could not save the draft.", "下書きを保存できませんでした。");
            this.publish({ value, write: { invoke, error: message } });
          }
        }
      });
    };
    const delay = 120 - (Date.now() - this.lastWrite);
    if (delay > 0 && value.text && !value.attachments.length) this.timer = setTimeout(this.queued, delay);
    else this.queued();
  };

  flush = async (retry = false) => {
    if (retry && this.current?.write?.error) this.save(this.current.value, this.current.write.invoke);
    let pending;
    do {
      this.queued?.();
      pending = this.tail;
      await pending;
    } while (pending !== this.tail || this.queued);
    if (this.current?.write?.error) throw new Error(this.current.write.error);
  };

  adopt = (value?: Draft) => {
    this.queued = undefined;
    clearTimeout(this.timer);
    this.publish(value && { value });
  };

  reconcile = (edit: DraftEdit, saved: Draft, revision?: number) => {
    if (this.current !== edit || edit.write) return;
    // Deleting and retyping can produce the same text as an older snapshot.
    if (edit.revision !== undefined && revision !== undefined
      ? revision >= edit.revision : sameDraft(edit.value, saved)) this.publish();
  };
}

export async function flushComposerEdits(mode: "visible" | "quit" | "retryQuit" = "visible") {
  const writers = mode === "visible" ? visible : unfinished.values();
  await Promise.all([...writers].map(writer => writer.flush(mode === "retryQuit")));
}

export function useDraft(id: string, saved: Draft, invoke: ChatInvoke, revision?: number) {
  const [writer] = useState(() => unfinished.get(id) ?? new DraftWriter(id));
  const edit = useSyncExternalStore(writer.subscribe, writer.snapshot, writer.snapshot);
  const draft = edit?.value ?? saved;
  const current = useRef(draft);
  current.current = draft;

  useEffect(() => {
    if (edit) writer.reconcile(edit, saved, revision);
  }, [writer, edit, saved, revision]);

  return {
    draft, current, saveError: edit?.write?.error, flush: writer.flush,
    save(value: Draft) {
      current.current = value;
      writer.save(value, invoke);
    },
    adopt(value?: Draft) {
      current.current = value ?? saved;
      writer.adopt(value);
    },
  };
}
