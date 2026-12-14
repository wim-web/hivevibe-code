import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { ChatMessage } from "../domain";
import type { AttachmentPayload } from "./protocol";

export interface HistoryOptions {
  piCutoff?: string;
  imported?: boolean;
}

type HistoryLocation = { sidecarPath: string; sessionDir: string; options: HistoryOptions };
export type HistoryRequest = HistoryLocation & (
  | { kind: "history" }
  | { kind: "attachment"; messageID: string; attachmentID: string }
);
export interface HistoryWork {
  id: number;
  request: HistoryRequest;
}
export type HistoryResult = ChatMessage[] | AttachmentPayload | undefined;
export type HistoryReply = { id: number } & ({ value: HistoryResult } | { error: string });

interface Pending {
  resolve(value: HistoryResult): void;
  reject(error: Error): void;
}

export function createHistoryReader(workerPath: string) {
  let worker: Worker | undefined;
  let nextID = 0;
  const pending = new Map<number, Pending>();

  function disconnect(source: Worker, error: Error): void {
    if (worker !== source) return;
    worker = undefined;
    for (const waiting of pending.values()) waiting.reject(error);
    pending.clear();
  }

  function send(request: HistoryRequest): Promise<HistoryResult> {
    if (!worker) {
      const source = new Worker(workerPath);
      source.on("error", (error) => disconnect(source, error instanceof Error ? error : new Error("History reader failed.")));
      source.on("exit", () => disconnect(source, new Error("The history reader disconnected.")));
      source.on("message", (reply: HistoryReply) => {
        if (worker !== source) return;
        const waiting = pending.get(reply.id);
        if (!waiting) return;
        pending.delete(reply.id);
        if (!pending.size) source.unref();
        if ("error" in reply) waiting.reject(new Error(reply.error));
        else waiting.resolve(reply.value);
      });
      worker = source;
    }
    const source = worker;
    return new Promise((resolve, reject) => {
      const id = ++nextID;
      source.ref();
      pending.set(id, { resolve, reject });
      try {
        source.postMessage({ id, request } satisfies HistoryWork);
      } catch (error) {
        pending.delete(id);
        if (!pending.size) source.unref();
        reject(error);
      }
    });
  }

  return {
    async readHistory(sidecarPath: string, sessionDir: string, options: HistoryOptions = {}): Promise<ChatMessage[]> {
      const result = await send({ kind: "history", sidecarPath, sessionDir, options });
      return Array.isArray(result) ? result : [];
    },
    async readAttachment(
      sidecarPath: string, sessionDir: string, messageID: string, attachmentID: string, options: HistoryOptions = {},
    ): Promise<AttachmentPayload | undefined> {
      const result = await send({ kind: "attachment", sidecarPath, sessionDir, messageID, attachmentID, options });
      if (!Array.isArray(result)) return result;
    },
    async close(): Promise<void> {
      if (!worker) return;
      const source = worker;
      disconnect(source, new Error("The history reader was closed."));
      await source.terminate();
    },
  };
}

let reader: ReturnType<typeof createHistoryReader> | undefined;
const sharedReader = () => reader ??= createHistoryReader(join(__dirname, "history-worker.cjs"));

export function readHistory(sidecarPath: string, sessionDir: string, options?: HistoryOptions): Promise<ChatMessage[]> {
  return sharedReader().readHistory(sidecarPath, sessionDir, options);
}

export function readAttachment(
  sidecarPath: string, sessionDir: string, messageID: string, attachmentID: string, options?: HistoryOptions,
): Promise<AttachmentPayload | undefined> {
  return sharedReader().readAttachment(sidecarPath, sessionDir, messageID, attachmentID, options);
}

export async function closeHistoryReader(): Promise<void> {
  await reader?.close();
}
