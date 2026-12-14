import { Worker } from "node:worker_threads";
import type { ArchiveEntry, FileErrorCode, FileSearchEntry, SQLiteTable } from "./contract";
import { FileError } from "./errors";

export interface ContentSearchOptions {
  query: string;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  regex?: boolean;
}

export type AnalysisInput =
  | { kind: "archive"; bytes: Uint8Array; name: string; index?: number }
  | { kind: "sqlite"; bytes: Uint8Array; table?: number; page?: number }
  | { kind: "search"; files: { path: string; name: string; text: string }[]; options: ContentSearchOptions };

export type AnalysisOutput =
  | { kind: "archive"; entries: ArchiveEntry[] }
  | { kind: "archiveEntry"; path: string; bytes: Uint8Array }
  | { kind: "sqlite"; tables: SQLiteTable[] }
  | { kind: "sqlitePage"; columns: string[]; rows: string[][] }
  | { kind: "search"; entries: FileSearchEntry[]; limited: boolean; invalidRegex: boolean }
  | { kind: "error"; code: FileErrorCode };

export function createFileAnalysis(workerPath: string) {
  let workers = 0;
  return async (input: AnalysisInput, signal?: AbortSignal): Promise<AnalysisOutput> => {
    signal?.throwIfAborted();
    if (workers >= 4) throw new FileError("timedOut");
    const worker = new Worker(workerPath, { workerData: input, resourceLimits: { maxOldGenerationSizeMb: 192 } });
    workers++;
    try {
      return await new Promise<AnalysisOutput>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new FileError("timedOut")), input.kind === "search" ? 2200 : 5000);
        const aborted = () => reject(new FileError("timedOut"));
        signal?.addEventListener("abort", aborted, { once: true });
        worker.once("message", resolve);
        worker.once("error", () => reject(new FileError("failed")));
        worker.once("exit", () => {
          clearTimeout(timeout);
          signal?.removeEventListener("abort", aborted);
          reject(new FileError("failed"));
        });
      });
    } finally {
      // A worker stuck inside a native call still counts toward the limit until it exits.
      void worker.terminate().then(() => { workers--; }, () => { workers--; });
    }
  };
}
