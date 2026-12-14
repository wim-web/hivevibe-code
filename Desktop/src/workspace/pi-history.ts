import { workspaceEpochMs } from "./time";
import { basename } from "node:path";
import { z } from "zod";
import { encodeJSON, object, parseJSON, uuid } from "./index-format";
import { WorkspaceDirectory, WorkspaceStoreError } from "./io";
import type { PiProject, PiSession } from "./project-contract";
import { projectFolder } from "./project-paths";

const scanEntries = 4096;
const maximumHeaderBytes = 1024 * 1024;
const maximumHistoryBytes = 32 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const graphemes = new Intl.Segmenter();

const headerSchema = z.looseObject({
  type: z.literal("session"), version: z.number().int().nullish(),
  id: z.string().min(1), cwd: z.string(),
});
const contentSchema = z.union([
  z.string(), z.array(z.object({ type: z.string(), text: z.string().nullish() })),
]);
const recordSchema = z.object({ type: z.string(), id: z.string().min(1), parentId: z.string().nullable() });

interface PiSessionSource extends PiSession {
  bucket: string;
  fileName: string;
  fileID: string;
}

export interface PiProjectSource extends Omit<PiProject, "sessions" | "registered"> {
  sessions: PiSessionSource[];
}

interface PiScan {
  projects: PiProjectSource[];
  skipped: number;
  limited: boolean;
}

function sessionID(id: string): string {
  try { return uuid(id); } catch { return id; }
}

function title(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const first = value.trim().split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/, 1)[0];
  if (!first) return undefined;
  let result = "";
  let characters = 0;
  for (const { segment } of graphemes.segment(first)) {
    if (characters++ >= 120) break;
    result += segment;
  }
  return result;
}

function scanSession(directory: WorkspaceDirectory, bucket: string, name: string, budget: { bytes: number }) {
  const file = directory.readPrefix(name, Math.min(maximumHeaderBytes, budget.bytes));
  if (!file) throw new Error("Missing Pi session.");
  budget.bytes -= file.bytes.length;
  const partial = file.size > file.bytes.length;
  const complete = partial ? file.bytes.subarray(0, file.bytes.lastIndexOf(10) + 1) : file.bytes;
  const [first, ...lines] = utf8.decode(complete).split("\n").filter(Boolean);
  const header = headerSchema.parse(JSON.parse(first ?? ""));
  const version = header.version ?? 1;
  if (version < 1 || version > 3) throw new Error("Invalid Pi session version.");
  const folder = projectFolder(header.cwd);
  let sessionName: string | undefined;
  let firstMessage: string | undefined;
  for (const line of lines) {
    let entry: ReturnType<typeof object>;
    try { entry = object(JSON.parse(line)); } catch { continue; }
    if (entry?.type === "session_info") sessionName = title(entry.name);
    if (!firstMessage && entry?.type === "message") {
      const message = object(entry.message);
      if (message?.role !== "user") continue;
      const content = contentSchema.safeParse(message.content).data;
      firstMessage = title(typeof content === "string" ? content
        : content?.flatMap(({ type, text }) => type === "text" && text != null ? [text] : []).join(" "));
    }
  }
  const displayTitle = sessionName ?? firstMessage ?? "Pi session";
  const session: PiSessionSource = {
    id: sessionID(header.id), title: displayTitle, modified: file.modified - workspaceEpochMs / 1000,
    firstMessage: firstMessage === displayTitle ? undefined : firstMessage,
    bucket, fileName: name, fileID: file.fileID,
  };
  return { folder, session, partial };
}

export function findPiProjects(agentDirectory: string): PiScan {
  const result: PiScan = { projects: [], skipped: 0, limited: false };
  let agent: WorkspaceDirectory;
  try {
    agent = WorkspaceDirectory.open(agentDirectory);
  } catch (error) {
    if (error instanceof WorkspaceStoreError && error.code === "ENOENT") return result;
    throw error;
  }
  const candidates = new Map<string, PiProjectSource>();
  const budget = { bytes: maximumHistoryBytes, entries: scanEntries };
  try {
    agent.within(["sessions"], (sessions) => {
      const buckets = sessions.entries(budget.entries);
      for (const { name: bucket, type } of buckets) {
        if (budget.entries === 0 || budget.bytes === 0) break;
        budget.entries--;
        if (type !== "directory" || bucket.startsWith(".")) continue;
        sessions.within([bucket], (directory) => {
          for (const { name, type } of directory.entries(budget.entries)) {
            if (budget.entries === 0 || budget.bytes === 0) break;
            budget.entries--;
            if (!name.endsWith(".jsonl") || name.startsWith(".")) continue;
            try {
              if (type !== "file") throw new Error("Expected a regular Pi session.");
              const { folder, session, partial } = scanSession(directory, bucket, name, budget);
              result.limited ||= partial;
              let candidate = candidates.get(folder.id);
              if (!candidate) {
                candidate = { id: folder.id, title: basename(folder.path) || folder.path, path: folder.path, sessions: [] };
                candidates.set(folder.id, candidate);
              }
              candidate.sessions.push(session);
            } catch {
              result.skipped++;
            }
          }
        });
      }
    });
  } finally {
    agent.close();
  }
  result.limited ||= budget.entries === 0 || budget.bytes === 0;
  result.projects = [...candidates.values()];
  for (const project of result.projects) {
    const seen = new Set<string>();
    project.sessions.sort((a, b) => b.modified - a.modified || a.id.localeCompare(b.id) || a.title.localeCompare(b.title));
    project.sessions = project.sessions.filter(({ id }) => {
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  }
  result.projects.sort((a, b) => b.sessions[0]!.modified - a.sessions[0]!.modified || a.path.localeCompare(b.path));
  return result;
}

export function checkedPiFolder(candidate: PiProjectSource): string {
  try {
    const current = projectFolder(candidate.path);
    if (current.id === candidate.id) return current.path;
  } catch {}
  throw new Error(`The folder for ${candidate.title} changed or is unavailable. Scan again to update the list.`);
}

export function snapshotPiHistory(
  agentDirectory: string, candidate: PiProjectSource, session: PiSessionSource, threadID: string,
): Buffer {
  const changed = () => new Error("The selected Pi session changed or is unavailable. Scan again to update the list.");
  const invalid = () => new Error("The selected Pi session contains invalid or incomplete history.");
  let file: ReturnType<WorkspaceDirectory["readPrefix"]>;
  try {
    const agent = WorkspaceDirectory.open(agentDirectory);
    try {
      file = agent.within(["sessions", session.bucket], (bucket) => bucket.readPrefix(session.fileName, maximumHistoryBytes));
    } finally {
      agent.close();
    }
  } catch {
    throw changed();
  }
  if (!file || file.fileID !== session.fileID) throw changed();
  if (file.size === 0 || file.size > maximumHistoryBytes) {
    throw new Error("The selected Pi session is empty or exceeds the 32 MB import limit.");
  }
  if (!file.unchanged || file.bytes.length !== file.size) throw changed();
  const newline = file.bytes.indexOf(10);
  if (newline === -1) throw invalid();

  let header: z.infer<typeof headerSchema>;
  try {
    header = headerSchema.parse(parseJSON(file.bytes.subarray(0, newline)));
  } catch {
    throw invalid();
  }
  if (header.version !== 3) throw new Error("Import requires a Pi session in version 3 format.");
  if (sessionID(header.id) !== session.id) throw changed();
  try {
    if (projectFolder(header.cwd).id !== candidate.id) throw changed();
  } catch {
    throw changed();
  }
  const records = file.bytes.subarray(newline + 1);
  const ancestry = new Map<string, { parent: string | null; visible: boolean }>();
  let leaf: string | null = null;
  try {
    for (const line of utf8.decode(records).split("\n")) {
      if (!line) continue;
      const raw = object(JSON.parse(line));
      const entry = recordSchema.parse(raw);
      if (entry.type === "session" || ancestry.has(entry.id)
        || (entry.parentId !== null && !ancestry.has(entry.parentId))) throw invalid();
      let visible = false;
      if (entry.type === "message") {
        const message = object(raw?.message);
        if (typeof message?.role !== "string") throw invalid();
        if (message.role === "user" || message.role === "assistant") {
          const content = contentSchema.parse(message.content);
          visible = typeof content === "string" ? content.length > 0
            : content.some(({ type, text }) => type === "image" || (type === "text" && Boolean(text)));
        }
      }
      ancestry.set(entry.id, { parent: entry.parentId, visible });
      leaf = entry.id;
    }
  } catch {
    throw invalid();
  }
  while (leaf !== null && !ancestry.get(leaf)?.visible) leaf = ancestry.get(leaf)?.parent ?? null;
  if (leaf === null) throw new Error("The selected Pi session has no messages to display.");
  return Buffer.concat([encodeJSON({ ...header, id: uuid(threadID) }), Buffer.from("\n"), records]);
}
