import { basename, dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parentPort } from "node:worker_threads";
import { WorkspaceDirectory } from "../workspace/io";
import type { AttachmentKind, AttachmentPayload } from "./protocol";
import { attachmentPayloadSchema, chatMessageSchema, uuid } from "./protocol";
import type { HistoryReply, HistoryRequest, HistoryResult, HistoryWork } from "./history";

type Row = Record<string, unknown>;
type HistoryModule = {
  agentMessagesFile: string;
  agentHistory(records: Row[]): unknown[];
  sentAttachment(records: Row[], type: AttachmentKind, messageID: string, attachmentID: string): unknown;
};
type PiHistoryModule = {
  piRecords(entries: Row[]): Row[];
  visibleSessionEntries(manager: PiManager): Row[];
};
type PiManager = { getBranch(): Row[] };
type PiSDK = {
  parseSessionEntries(text: string): unknown[];
  SessionManager: { inMemory(cwd: undefined, options: undefined, entries: Row[]): PiManager };
};

const object = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);
const moduleAt = (root: string, file: string) => pathToFileURL(join(root, file)).href;

function readFiles(path: string, agentMessagesFile: string) {
  if (!isAbsolute(path)) throw new Error("The conversation history path must be absolute.");
  let parent: WorkspaceDirectory;
  try {
    parent = WorkspaceDirectory.open(dirname(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    return parent.within([basename(path)], (directory) => {
      const piFiles = directory.entries().filter(({ name }) => name.endsWith(".jsonl"));
      if (piFiles.length > 1) throw new Error("This conversation has more than one history file.");
      const file = piFiles[0];
      return {
        agent: directory.read(agentMessagesFile)?.toString("utf8"),
        pi: file && directory.read(file.name)?.toString("utf8"),
      };
    });
  } finally {
    parent.close();
  }
}

function readRecords(text: string | undefined): Row[] {
  return text?.split("\n").flatMap((line) => {
    if (!line.trim()) return [];
    try {
      const record: unknown = JSON.parse(line);
      if (!object(record)) return [];
      if (record.attachments !== undefined) {
        record.attachments = Array.isArray(record.attachments) ? record.attachments.filter(object) : undefined;
      }
      return [record];
    } catch {
      return [];
    }
  }) ?? [];
}

// A parent is either null or an entry Pi appended earlier. Checking it here also prevents a malformed file from
// making the SDK's branch traversal loop on a cycle.
function checkedPiEntries(entries: Row[]): Row[] {
  const seen = new Set<string>();
  for (const entry of entries.slice(1)) {
    if ((typeof entry.parentId === "string" && !seen.has(entry.parentId)) ||
        (typeof entry.id === "string" && seen.has(entry.id))) {
      throw new Error("The conversation history has an invalid branch.");
    }
    if (typeof entry.id === "string") seen.add(entry.id);
  }
  return entries;
}

function importedMessages(entries: Row[]): unknown[] {
  return entries.flatMap((entry) => {
    const message = entry.message;
    if (entry.type !== "message" || !object(message) || (message.role !== "user" && message.role !== "assistant")) return [];
    const content = message.content;
    const text = typeof content === "string" ? content : Array.isArray(content)
      ? content.filter(object).map((block) => block.type === "image" ? "[Image]" : block.type === "text" ? block.text : "").join("")
      : "";
    return text ? [{ id: entry.id, role: message.role, text }] : [];
  });
}

function validAttachment(data: unknown): AttachmentPayload | undefined {
  const parsed = attachmentPayloadSchema.safeParse(data);
  if (!parsed.success || !parsed.data.data) return;
  const payload = parsed.data;
  const maxBytes = payload.mimeType === "text/plain" ? 64 * 1024 : 4 * 1024 * 1024;
  if (payload.data.length > 4 * Math.ceil(maxBytes / 3)) return;
  const bytes = Buffer.from(payload.data, "base64");
  if (!bytes.length || bytes.length > maxBytes || bytes.toString("base64") !== payload.data) return;
  if (payload.mimeType === "text/plain") {
    if (bytes.includes(0)) return;
    try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return; }
  } else if (payload.mimeType === "image/png") {
    if (bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") return;
  } else if (bytes.subarray(0, 3).toString("hex") !== "ffd8ff") {
    return;
  }
  return payload;
}

async function read(request: HistoryRequest): Promise<HistoryResult> {
  const { sidecarPath, sessionDir, options } = request;
  if (request.kind === "attachment" && options.imported) return;
  const agent: HistoryModule = await import(moduleAt(sidecarPath, "agent-transcript.mjs"));
  const files = readFiles(sessionDir, agent.agentMessagesFile);
  if (!files) return request.kind === "history" ? [] : undefined;
  const native = readRecords(files.agent);
  let records = native;
  let imported: unknown[] | undefined;
  if (files.pi) {
    const sdk: PiSDK = await import(moduleAt(sidecarPath, "node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js"));
    const entries = sdk.parseSessionEntries(files.pi).filter(object);
    if (entries[0]?.type === "session") {
      if (typeof entries[0].id !== "string" || entries[0].id.toLowerCase() !== basename(sessionDir).toLowerCase()) {
        throw new Error("Conversation history does not match its ID.");
      }
      const manager = sdk.SessionManager.inMemory(undefined, undefined, checkedPiEntries(entries));
      if (options.imported) {
        if (request.kind === "attachment") return;
        imported = importedMessages(manager.getBranch());
      } else {
        const pi: PiHistoryModule = await import(moduleAt(sidecarPath, "thread-history.mjs"));
        const visible = pi.visibleSessionEntries(manager);
        const start = options.piCutoff ? visible.findIndex(({ id }) => id === options.piCutoff) : undefined;
        if (start === -1) throw new Error("The side chat’s starting history is incomplete.");
        const own = start === undefined ? visible : visible.slice(start + 1);
        const piRecords = pi.piRecords(own);
        const queueReceipts = new Map(own.flatMap((entry) => {
          if (!object(entry.message) || !uuid.safeParse(entry.message.workspaceQueuedID).success) return [];
          return [[entry.id, entry.message.workspaceQueuedID]];
        }));
        const known = new Set(native.map(({ id }) => id));
        records = [...native, ...piRecords.flatMap((record) => known.has(record.id) ? [] : [{
          ...record, queuedID: queueReceipts.get(record.id) ?? record.queuedID,
        }])];
      }
    }
  }
  if (request.kind === "attachment") {
    const message = records.find((record) => record.id === request.messageID && record.role === "user");
    const id = Array.isArray(message?.attachments) && message.attachments.find((entry: unknown) =>
      object(entry) && typeof entry.id === "string" && entry.id.toLowerCase() === request.attachmentID.toLowerCase())?.id;
    if (typeof id !== "string") return;
    const attachment = agent.sentAttachment(records, "readSentImage", request.messageID, id) ??
      agent.sentAttachment(records, "readSentFile", request.messageID, id);
    return validAttachment(attachment);
  }
  return (imported ?? agent.agentHistory(records)).flatMap((entry) => {
    const parsed = chatMessageSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

const port = parentPort;
if (port) {
  port.on("message", async ({ id, request }: HistoryWork) => {
    let reply: HistoryReply;
    try {
      reply = { id, value: await read(request) };
    } catch (error) {
      reply = { id, error: error instanceof Error ? error.message : "Could not read the conversation history." };
    }
    port.postMessage(reply);
  });
}
