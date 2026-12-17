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

interface PendingDraft {
  invoke: ChatInvoke;
  value: Draft;
  error?: string;
}

const unfinished = new Map<string, DraftWriter>();
const visible = new Set<DraftWriter>();

class DraftWriter {
  private current?: PendingDraft;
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

  private publish(value?: PendingDraft) {
    this.current = value;
    if (value) unfinished.set(this.id, this);
    else if (unfinished.get(this.id) === this) unfinished.delete(this.id);
    for (const notify of this.listeners) notify();
  }

  save = (value: Draft, invoke: ChatInvoke) => {
    const edit = { value, invoke };
    this.publish(edit);
    clearTimeout(this.timer);
    this.queued = () => {
      this.queued = undefined;
      clearTimeout(this.timer);
      this.lastWrite = Date.now();
      this.tail = this.tail.then(async () => {
        if (edit !== this.current) return;
        try {
          await invoke({ action: "draft", ...value });
          if (edit === this.current) this.publish();
        } catch (error) {
          if (edit === this.current) {
            this.publish({ ...edit, error: error instanceof Error ? error.message : t("Could not save the draft.", "下書きを保存できませんでした。") });
          }
        }
      });
    };
    const delay = 120 - (Date.now() - this.lastWrite);
    if (delay > 0 && value.text && !value.attachments.length) this.timer = setTimeout(this.queued, delay);
    else this.queued();
  };

  flush = async (retry = false) => {
    if (retry && this.current?.error) this.save(this.current.value, this.current.invoke);
    let pending;
    do {
      this.queued?.();
      pending = this.tail;
      await pending;
    } while (pending !== this.tail || this.queued);
    if (this.current?.error) throw new Error(this.current.error);
  };

  adopt = () => {
    this.queued = undefined;
    clearTimeout(this.timer);
    this.publish();
  };
}

export async function flushComposerEdits(mode: "visible" | "quit" | "retryQuit" = "visible") {
  const writers = mode === "visible" ? visible : unfinished.values();
  await Promise.all([...writers].map(writer => writer.flush(mode === "retryQuit")));
}

export function useDraft(id: string, saved: Draft, invoke: ChatInvoke) {
  const [writer] = useState(() => unfinished.get(id) ?? new DraftWriter(id));
  const pending = useSyncExternalStore(writer.subscribe, writer.snapshot, writer.snapshot);
  const [local, setLocal] = useState<Draft>(() => writer.snapshot()?.value ?? saved);
  const [overriding, setOverriding] = useState(!!writer.snapshot());
  const draft = pending?.value ?? (overriding ? local : saved);
  const current = useRef(draft);
  current.current = draft;

  useEffect(() => {
    if (!pending && overriding && sameDraft(local, saved)) setOverriding(false);
  }, [saved, pending, local, overriding]);

  function adopt(value?: Draft) {
    setOverriding(!!value);
    if (value) {
      setLocal(value);
      current.current = value;
    }
  }

  return {
    draft, current, saveError: pending?.error, flush: writer.flush,
    save(value: Draft) {
      adopt(value);
      writer.save(value, invoke);
    },
    adopt(value?: Draft) {
      writer.adopt();
      adopt(value);
    },
  };
}
