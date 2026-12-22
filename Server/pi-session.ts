import { randomUUID } from "node:crypto";
import { closeSync, constants, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { SentAttachment } from "./agent-transcript.ts";

const sessionVersion = 3;

export interface PiSessionHeader {
  type: "session";
  version?: number | null;
  id: string;
  timestamp?: string;
  cwd?: string;
  parentSession?: string;
}

export interface PiAttachment {
  storedFile?: SentAttachment["storedFile"];
  id: string;
  name?: string;
  mimeType?: string;
  textData?: string;
  messageQuote?: SentAttachment["messageQuote"];
}

export interface PiBlock {
  type?: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface PiMessage {
  role?: string;
  content?: string | PiBlock[];
  stopReason?: string;
  provider?: string;
  model?: string;
  toolName?: string;
  isError?: boolean;
  workspaceInput?: { text?: string; attachments?: PiAttachment[] };
  workspaceModel?: { provider?: unknown; model?: unknown };
  workspaceHandoff?: { none?: boolean; fromProvider?: unknown; fromModel?: unknown };
  workspaceAutomationTaskID?: string;
  workspaceQueuedID?: string;
  workspaceSubmissionID?: string;
}

interface PiEntryBase {
  id: string;
  parentId: string | null;
  timestamp: string;
}

export interface PiMessageEntry extends PiEntryBase {
  type: "message";
  message: PiMessage;
}

export interface PiCustomEntry extends PiEntryBase {
  type: "custom";
  customType?: string;
  data?: unknown;
}

export interface PiOtherEntry extends PiEntryBase {
  type: "thinking_level_change" | "model_change" | "usage" | "compaction" | "branch_summary" |
    "custom_message" | "context_edit" | "label" | "session_info";
}

export type PiBranchEntry = PiMessageEntry | PiCustomEntry | PiOtherEntry;
export type PiEntry = PiSessionHeader | PiBranchEntry;

interface SessionOptions {
  id?: string;
  parentSession?: string;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function parseSessionEntries(content: string): PiEntry[] {
  const entries: PiEntry[] = [];
  for (const line of content.trimStart().split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry: unknown = JSON.parse(line);
      if (isObject(entry) && typeof entry.type === "string") entries.push(entry as unknown as PiEntry);
    } catch {
      // Pi is allowed to append to the file while the desktop reads it.
    }
  }
  return entries;
}

function newHeader(cwd: string, { id = randomUUID(), parentSession }: SessionOptions = {}): PiSessionHeader {
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(id)) throw new Error("Invalid Pi session ID.");
  return { type: "session", version: sessionVersion, id, timestamp: new Date().toISOString(), cwd,
    ...(parentSession !== undefined && { parentSession }) };
}

function recordLine(entry: PiEntry) {
  return JSON.stringify(entry) + "\n";
}

function readHeader(entry: PiEntry | undefined): PiSessionHeader {
  if (entry?.type !== "session" || typeof entry.id !== "string" || !entry.id ||
      (entry.version != null && (!Number.isInteger(entry.version) || entry.version < 1))) {
    throw new Error("Invalid Pi session header.");
  }
  return entry;
}

function legacyEntry(entry: PiBranchEntry, index: number, version: number): PiBranchEntry {
  if (version < 2) {
    entry = { ...entry, id: `legacy-${index + 1}`, parentId: index === 0 ? null : `legacy-${index}` };
    // Pi v1 compaction indexes count the header at position zero.
    if (entry.type === "compaction" && "firstKeptEntryIndex" in entry && typeof entry.firstKeptEntryIndex === "number") {
      const { firstKeptEntryIndex, ...compaction } = entry;
      entry = Object.assign(compaction, { firstKeptEntryId: `legacy-${firstKeptEntryIndex}` });
    }
  }
  return version < 3 && entry.type === "message" && entry.message?.role === "hookMessage"
    ? { ...entry, message: { ...entry.message, role: "custom" } }
    : entry;
}

/** Offline reader and writer for HiveVibe Code's custom entries in a Pi session. */
export class SessionManager {
  private readonly cwd: string;
  private readonly sessionDir: string;
  private readonly file: string | undefined;
  private header: PiSessionHeader;
  private byId = new Map<string, PiBranchEntry>();
  private leaf: string | null = null;
  private needsNewline = false;

  private constructor(
    header: PiSessionHeader, cwd = header.cwd ?? process.cwd(), sessionDir = "", file?: string,
    entries: PiEntry[] = [],
  ) {
    this.cwd = resolve(cwd);
    this.sessionDir = sessionDir;
    this.file = file;
    this.header = header;
    this.load(header, entries);
  }

  static inMemory(cwd?: string, options?: SessionOptions, entries: PiEntry[] = []) {
    const header = entries[0]?.type === "session" ? readHeader(entries[0]) : newHeader(resolve(cwd ?? process.cwd()), options);
    return new SessionManager(header, cwd, "", undefined, entries[0]?.type === "session" ? entries.slice(1) : entries);
  }

  static create(cwd: string, sessionDir: string, options?: SessionOptions) {
    sessionDir = resolve(sessionDir);
    const header = newHeader(resolve(cwd), options);
    const file = join(sessionDir, header.id + ".jsonl");
    mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
    // Persist the ID before Pi opens --session. Pi creates its own ID for an empty or missing file.
    writeFileSync(file, recordLine(header), { flag: "wx", mode: 0o600, flush: true });
    return new SessionManager(header, cwd, sessionDir, file);
  }

  static open(path: string, sessionDir?: string, cwdOverride?: string) {
    const file = resolve(path);
    const content = readFileSync(file, "utf8");
    const [first, ...entries] = parseSessionEntries(content);
    const manager = new SessionManager(readHeader(first), cwdOverride, resolve(sessionDir ?? dirname(file)), file, entries);
    manager.needsNewline = !content.endsWith("\n");
    return manager;
  }

  private load(header: PiSessionHeader, entries: PiEntry[]) {
    const version = header.version ?? 1;
    const byId = new Map<string, PiBranchEntry>();
    let leaf: string | null = null;
    for (const [index, source] of entries.entries()) {
      if (source.type === "session") throw new Error("The conversation history has an invalid branch.");
      const entry = version < sessionVersion ? legacyEntry(source, index, version) : source;
      if (typeof entry.id !== "string" || !entry.id || byId.has(entry.id) ||
          (entry.parentId !== null && !byId.has(entry.parentId)) ||
          (entry.type === "message" && !isObject(entry.message))) {
        throw new Error("The conversation history has an invalid branch.");
      }
      byId.set(entry.id, entry);
      leaf = entry.id;
    }
    this.header = header;
    this.byId = byId;
    this.leaf = leaf;
  }

  /** Pi CLI resumes in the directory stored in the header. Honor the
   * workspace's current checkout, including a relocated worktree. */
  syncWorkingDirectory() {
    if (!this.file || this.header.cwd === this.cwd) return;
    const temporary = this.file + "." + randomUUID() + ".tmp";
    const header = { ...this.header, cwd: this.cwd, version: sessionVersion };
    try {
      writeFileSync(temporary, [header, ...this.byId.values()].map(recordLine).join(""),
        { flag: "wx", mode: 0o600, flush: true });
      renameSync(temporary, this.file);
    } finally {
      rmSync(temporary, { force: true });
    }
    this.header = header;
    this.needsNewline = false;
  }

  /** Refresh after an external Pi process has written to this file. */
  reload() {
    if (!this.file) return;
    const content = readFileSync(this.file, "utf8");
    const [first, ...entries] = parseSessionEntries(content);
    const header = readHeader(first);
    if (header.id !== this.header.id) throw new Error("Conversation history does not match its ID.");
    this.load(header, entries);
    this.needsNewline = !content.endsWith("\n");
  }

  getHeader() { return this.header; }
  getCwd() { return this.cwd; }
  getSessionDir() { return this.sessionDir; }
  getSessionFile() { return this.file; }
  getSessionId() { return this.header.id; }
  getEntries() { return [...this.byId.values()]; }
  getEntry(id: string) { return this.byId.get(id); }
  getLeafId() { return this.leaf; }

  getBranch(fromId = this.leaf) {
    const path: PiBranchEntry[] = [];
    let entry = fromId === null ? undefined : this.byId.get(fromId);
    while (entry) {
      path.push(entry);
      entry = entry.parentId === null ? undefined : this.byId.get(entry.parentId);
    }
    return path.reverse();
  }

  branch(id: string) {
    if (!this.byId.has(id)) throw new Error(`Pi session entry ${id} was not found.`);
    this.leaf = id;
  }

  resetLeaf() {
    this.leaf = null;
  }

  appendCustomEntry(customType: string, data?: unknown) {
    const shortId = randomUUID().slice(0, 8);
    const id = this.byId.has(shortId) ? randomUUID() : shortId;
    const entry: PiBranchEntry = {
      type: "custom", id, parentId: this.leaf, timestamp: new Date().toISOString(), customType, data,
    };
    if (this.file) {
      if ((this.header.version ?? 1) < sessionVersion) {
        const header = { ...this.header, version: sessionVersion };
        const temp = `${this.file}.${randomUUID()}.tmp`;
        try {
          writeFileSync(temp, [header, ...this.byId.values(), entry].map(recordLine).join(""),
            { flag: "wx", mode: 0o600, flush: true });
          renameSync(temp, this.file);
        } finally {
          rmSync(temp, { force: true });
        }
        this.header = header;
      } else {
        const line = (this.needsNewline ? "\n" : "") + recordLine(entry);
        const fd = openSync(this.file, constants.O_WRONLY | constants.O_APPEND);
        try {
          writeFileSync(fd, line, { flush: true });
        } finally {
          closeSync(fd);
        }
      }
      this.needsNewline = false;
    }
    this.byId.set(id, entry);
    this.leaf = id;
    return id;
  }
}
