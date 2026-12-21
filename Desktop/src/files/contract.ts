import { z } from "zod";

export const textByteLimit = 1024 * 1024;
export const fileEntryLimit = 20_000;
export const textPageLines = 32;
export const sqlitePageRows = 50;

const threadID = z.string().min(1).max(128);
const path = z.string().min(1).max(4096).refine((value) => !value.includes("\0"));
const directoryPath = z.union([z.literal(""), path]);
const line = z.number().int().min(1).max(2_147_483_647);
const revision = z.string().regex(/^[0-9a-f]{64}$/);
const page = z.number().int().min(0).max(2_147_483_647);

export const fileRequest = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("tree"), threadID }),
  z.strictObject({ action: z.literal("resolve"), threadID, path, base: path.optional(), line: line.optional(), column: line.optional(), endLine: line.optional() }),
  z.strictObject({ action: z.literal("followLink"), threadID, path, external: z.boolean().optional() }),
  z.strictObject({
    action: z.literal("markdownImage"), threadID,
    href: z.string().min(1).max(16_384).refine((value) => !value.includes("\0")),
  }),
  z.strictObject({
    action: z.literal("search"), threadID, query: z.string().max(256),
    mode: z.enum(["path", "content"]).optional(),
    includeDirectories: z.boolean().optional(),
    caseSensitive: z.boolean().optional(), wholeWord: z.boolean().optional(), regex: z.boolean().optional(),
  }),
  z.strictObject({ action: z.literal("preview"), threadID, path }),
  z.strictObject({ action: z.literal("save"), threadID, path, revision, text: z.string().max(textByteLimit) }),
  z.strictObject({ action: z.literal("textPage"), threadID, path, revision, line }),
  z.strictObject({ action: z.literal("archiveEntry"), threadID, path, revision, index: page }),
  z.strictObject({ action: z.literal("sqlitePage"), threadID, path, revision, table: page, page }),
  z.strictObject({ action: z.literal("exportPdf"), threadID, path, revision }),
  z.strictObject({ action: z.literal("copyPath"), threadID, path: directoryPath }),
  z.strictObject({ action: z.literal("reveal"), threadID, path: directoryPath }),
  z.strictObject({ action: z.literal("open"), threadID, path: directoryPath }),
]);

export type FileRequest = z.infer<typeof fileRequest>;
export type FileInvoker = (request: FileRequest) => Promise<FileResponse>;

export interface FileLocation {
  path: string;
  line?: number;
  column?: number;
  endLine?: number;
}

export interface FileEntry {
  path: string;
  name: string;
  kind: "file" | "directory" | "link";
}

export interface FileSearchEntry extends FileEntry {
  line?: number;
  snippet?: string;
  matchRanges?: Array<{ start: number; end: number }>;
}

export interface ArchiveEntry {
  path: string;
  size: number;
  kind: "file" | "directory";
  index: number;
}

export interface SQLiteTable {
  name: string;
  rowCount: number;
}

export interface MediaPreview {
  kind: "image" | "pdf";
  mimeType: string;
  bytes: Uint8Array;
  width?: number;
  height?: number;
  revision: string;
}

export type TextPreview = { kind: "text"; text: string; writable: boolean; clipped?: boolean; revision: string };
export type FilePreview =
  | TextPreview
  | { kind: "largeText"; size: number; revision: string }
  | { kind: "binary"; size: number; bytes: Uint8Array }
  | { kind: "archive"; entries: ArchiveEntry[]; revision: string }
  | { kind: "sqlite"; tables: SQLiteTable[]; revision: string }
  | MediaPreview;

export type FileErrorCode =
  | "missing"
  | "unsupportedPath"
  | "readOnly"
  | "changed"
  | "editTooLarge"
  | "previewTooLarge"
  | "invalidText"
  | "lineNotFound"
  | "invalidImage"
  | "unsafeSvg"
  | "invalidPdf"
  | "invalidArchive"
  | "unsupportedArchiveEntry"
  | "invalidDatabase"
  | "journaledDatabase"
  | "unavailableTable"
  | "timedOut"
  | "failed";

export type FileResponse =
  | FilePreview
  | { kind: "tree"; entries: FileEntry[]; truncated: boolean; displayName: string }
  | { kind: "search"; entries: FileSearchEntry[]; limited: boolean; invalidRegex: boolean }
  | { kind: "location"; location: FileLocation; entryKind: "file" | "directory" }
  | { kind: "linkChoices"; locations: FileLocation[] }
  | { kind: "markdownImage"; bytes: Uint8Array; mimeType: string }
  | { kind: "textPage"; firstLine: number; lines: string[]; clipped: boolean; hasNext: boolean }
  | { kind: "sqlitePage"; columns: string[]; rows: string[][] }
  | { kind: "path"; path: string }
  | { kind: "ok" | "cancelled" }
  | { kind: "error"; code: FileErrorCode };
