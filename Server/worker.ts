import { createHash } from "node:crypto";
import type { ApiKeyCredential, PiModel, OAuthCredential } from "./pi-protocol.ts";
import { refreshPiLogin } from "./pi-providers.ts";
import type { ToolDefinition } from "./pi-extension.ts";
import { connectPi } from "./pi-client.ts";
import { launchFlags } from "./launch-args.ts";
import { cliModel, preparePiLaunch, type PiConfig, type CliModel } from "./pi-launch.ts";
import { parseSessionEntries, SessionManager } from "./pi-session.ts";
import { FileAuthStorageBackend } from "./pi-auth.ts";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { prepareStoredFile } from "./attachment-files.ts";
import type { StoredFile } from "./attachment-reference.ts";
import { createAgentQuestions } from "./agent-questions.ts";
import type { AnswerReply, QuestionScope } from "./agent-questions.ts";
import { agentHistory, readAgentRecords, sentAttachment } from "./agent-transcript.ts";
import { chatInstructions } from "./chat-instructions.ts";
import { commitPrompt, formatCommitMessage } from "./commit-message.ts";
import { isSlashCommand, recoveryContext } from "./context-handoff.ts";
import { prepareRewind, rewindBoundary, rewoundRecord } from "./conversation-rewind.ts";
import { createContextUsageReporter, piCompaction, piContextUsage, piLiveContextUsage } from "./context-usage.ts";
import { reviewGuidePrompt, reviewGuideReply } from "./review-guide.ts";
import { formatPullRequestContent, pullRequestContentPrompt } from "./pull-request-content.ts";
import { threadTitlePrompt, threadTitleReply } from "./thread-title.ts";
import { createExtensionUI } from "./extension-ui.ts";
import { connectMcpTools } from "./mcp-bridge.ts";
import { startThreadMcpServers } from "./thread-mcp-servers.ts";
import { copyWidgets, createVisualizeTools, piWidget } from "./visualize-tools.ts";
import { createAutomationTools } from "./automation-tools.ts";
import { createPullRequestTools } from "./pull-request-tools.ts";
import { createDelegationTools } from "./delegation-tools.ts";
import { createSecretRequests } from "./secret-requests.ts";
import {
  agentHistoryRecords, agentHistoryType, freshContextPrevious, freshContextType, isPiRoute, isProvider,
  piMessageText as messageText, piRecords,
  piReplyStatus as forkReplyStatus, piSentImages as sentImageBlocks, visibleSessionEntries,
} from "./thread-history.ts";
import { createThreadReader, promptHandoff, quotedMessage, threadContextNote, withInlineContext } from "./thread-reader.ts";
import { parseCompactCommand } from "./hvc-extension.ts";
import { createToolApprovals, toolPermissions } from "./tool-approval.ts";
import { createWorkerOutput } from "./worker-output.ts";
import { createPiActivity, piActivityLabel } from "./pi-activity.ts";
import { offeredThinkingLevels } from "./pi-models.ts";
import type { PiAttachment, PiEntry, PiMessage } from "./thread-history.ts";
import type { AgentHistoryMessage, AgentRecord } from "./agent-transcript.ts";
import type { PromptHandoffInput, ReadableThread } from "./thread-reader.ts";
import type { Permission } from "./agent-adapter.ts";
import type { RunningMcpServer } from "./mcp-server.ts";
import type { AutomationContext } from "./automation-tools.ts";
import type { PullRequestContentInput } from "./pull-request-content.ts";
import type { CommitMessageStyle } from "./commit-message.ts";
import type { WorkerEvent } from "./worker-output.ts";

// A session entry as the worker reads it: Pi's saved entries carry the fields the app adds to its messages.
type SessionNode = PiEntry & { parentId?: string | null; message?: PiMessage; data?: unknown };
interface HistoryMessage extends Omit<AgentHistoryMessage, "id"> {
  id?: string;
}

type Manager = SessionManager;

interface Route {
  provider: string;
  model: string;
}

interface InputAttachment {
  storedFile?: StoredFile;
  messageQuote?: PiAttachment["messageQuote"];
  id?: unknown;
  name?: unknown;
  payload?: { mimeType?: string; data?: unknown };
}

interface SentInput {
  text: string;
  attachments?: PiAttachment[];
}

interface HandoffNote {
  none?: boolean;
  fromModel?: string;
  fromProvider?: string;
}

interface ReceivedHistory {
  context?: string;
  note: HandoffNote;
}

interface Receipt {
  queuedID?: string;
  submissionID?: string;
  automationTaskID?: string;
  input?: SentInput;
  model?: Route;
  handoff?: HandoffNote;
}

interface ActiveRun {
  id: string;
  mode: string;
  cancelled: boolean;
  started: boolean;
  receipt?: Receipt;
  steering?: Promise<void>;
}

interface PreparedInput {
  prompt: string;
  images: { type: "image"; mimeType: string; data: string }[];
  input: SentInput | undefined;
}

/** What the desktop app sends on stdin, one JSON line each. Only the fields a command type uses are present. */
interface WorkerCommand extends PullRequestContentInput {
  type: string;
  requestID?: string;
  key?: string;
  exists?: boolean;
  error?: unknown;
  cwd?: string;
  attachmentDirectory?: string;
  sessionDir?: string;
  threadID?: string;
  messageID?: string;
  attachmentID?: string;
  config?: PiConfig;
  toolPermission?: Permission;
  forkMessageID?: string;
  sideChatSource?: { cutoff?: string; sessionDir: string; threadID: string };
  launchArgs?: unknown;
  requireHistory?: boolean;
  readableThreads?: ReadableThread[];
  pullRequestTools?: boolean;
  delegationTools?: boolean;
  automationTools?: boolean;
  automationContext?: AutomationContext;
  turnID?: string;
  queuedID?: string;
  submissionID?: string;
  automationTaskID?: unknown;
  text?: string;
  attachments?: InputAttachment[];
  skipCompaction?: boolean;
  sideChatContext?: unknown;
  responseStreaming?: unknown;
  freshContext?: boolean;
  contextHandoff?: PromptHandoffInput | null;
  threadContexts?: { threadID: string; title: string; sessionDir?: unknown }[];
  patch?: string;
  style?: CommitMessageStyle;
  instructions?: string;
  relatedSubjects?: string;
  context?: string;
  messages?: unknown;
}

type OpenCommand = WorkerCommand & { cwd: string; sessionDir: string; threadID: string; toolPermission: Permission };
type PromptCommand = WorkerCommand & { text: string };
type TextCommand = WorkerCommand & { config: PiConfig; patch: string };

interface PromptParts {
  systemPrompt: string;
  content: string;
  guidance?: string;
  examples?: string;
}

interface StoredLogin {
  type?: string;
  access?: unknown;
  refresh?: unknown;
  expires?: unknown;
  accountId?: unknown;
}

const write = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr);

// Pi's `DEFAULT_THINKING_LEVEL`, for a thread that has not chosen an effort. Pi moves it to the nearest level the model offers.
const defaultThinkingLevel = "medium";
// T3 Code's `DEFAULT_TEXT_GENERATION_REASONING_EFFORT`: commit messages run cheaper than conversations.
const defaultCommitThinkingLevel = "low";

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const { emit, close: closeOutput, setResponseStreaming } = createWorkerOutput(write);
const contextReporter = createContextUsageReporter(emit);
// The count of the current turn's last compaction, which stands for Pi's own reading when it has none (T3 Code's
// latestCompactionAfterTokens).
let turnCompactionTokens: number | undefined;
const pendingCredentials = new Map<string, {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
}>();
const redacted = "[API key removed]";
const savedLoginError = "Your saved sign-in is unavailable. Sign in again in Settings › Providers.";
const oauthSecrets = new Set<string>();
let nextRequest = 0;
let turnCredential: Omit<ApiKeyCredential, "type"> | undefined;
let savedLogin: (() => Promise<boolean>) | undefined;
let session: ReturnType<typeof connectPi>;
let selection: CliModel;
let sessionModel: PiModel;
let autoCompaction = true;
let disposeLaunch: (() => void) | undefined;
let launchSession: (() => Promise<void>) | undefined;
let manager!: Manager;
// The Pi account and model the thread is open on, which each message it sends keeps.
let route: Route | undefined;
let inheritedCutoff: string | undefined;
let ready = false;
let initializing = false;
let connected = true;
let active: ActiveRun | undefined;
let approvals: ReturnType<typeof createToolApprovals> | undefined;
let questions: ReturnType<typeof createAgentQuestions> | undefined;
let secrets: ReturnType<typeof createSecretRequests> | undefined;
let extensionUI: ReturnType<typeof createExtensionUI> | undefined;
let threadReader: ReturnType<typeof createThreadReader> | undefined;
let pullRequests: ReturnType<typeof createPullRequestTools> | undefined;
let delegation: ReturnType<typeof createDelegationTools> | undefined;
let automations: ReturnType<typeof createAutomationTools> | undefined;
let mcpServers: RunningMcpServer[] = [];
let mcpClients: Awaited<ReturnType<typeof connectMcpTools>>[] = [];
let textRequest: AbortController | undefined;
const validID = (id: unknown): id is string => typeof id === "string" && /^[a-f0-9-]{36}$/i.test(id);
const directMcpTools = new Set(["mcp__hvc_threads__read_thread", "mcp__hvc_secrets__request_secret"]);
let attachmentDirectory: string | undefined;
const maxAttachments = 100;
// The app shrinks images under Pi's default resize budget, strictly below 4.5 MiB of base64. Text has its own limit.
const maxAttachmentBase64 = 4.5 * 1024 * 1024;
const maxTotalAttachmentBytes = 20 * 1024 * 1024;
const maxTextAttachmentBytes = 64 * 1024;

function requestCredential(operation: string) {
  if (!connected) return Promise.reject(new Error("Host disconnected"));
  const requestID = String(++nextRequest);
  return new Promise<unknown>((resolve, reject) => {
    const timeout = setTimeout(() => {
      pendingCredentials.delete(requestID);
      reject(new Error("Keychain request timed out"));
    }, 15_000);
    pendingCredentials.set(requestID, { resolve, reject, timeout });
    emit({ type: "credential", requestID, operation });
  });
}

function redact<T extends string | undefined>(text: T): T;
function redact(text: string | undefined) {
  if (typeof text !== "string") return text;
  if (turnCredential?.key) text = text.replaceAll(turnCredential.key, redacted);
  for (const secret of oauthSecrets) text = text.replaceAll(secret, "[Pi login token removed]");
  return text;
}

function redactValue<T>(value: T): T;
function redactValue(value: unknown): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      (value as { type?: unknown }).type === "image" && key === "data" ? [key, item] : [redact(key), redactValue(item)]));
  }
  return value;
}

function sentTextFile(attachment?: Pick<PiAttachment, "mimeType" | "textData">) {
  const { mimeType, textData: data } = attachment ?? {};
  if (mimeType !== "text/plain" || typeof data !== "string" ||
      data.length > 4 * Math.ceil(maxTextAttachmentBytes / 3)) return;
  const bytes = Buffer.from(data, "base64");
  if (!bytes.length || bytes.length > maxTextAttachmentBytes ||
      bytes.includes(0) || bytes.toString("base64") !== data) return;
  try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return; }
  return { mimeType, data };
}

// After /clear the conversation continues on a new root; the app still shows what came before it.
function visibleBranch(): SessionNode[] {
  const visible = visibleSessionEntries(manager);
  return inheritedCutoff ? visible.slice(visible.findIndex(({ id }) => id === inheritedCutoff) + 1) : visible;
}

/**
 * Takes in the part of the thread an agent's program ran since this session last saw it (thread-history.ts):
 * `records` is the agent's history in the thread's folder, and the ones the session lacks go into an entry Pi keeps
 * out of the model's context. The next message hands them to the model (receivedHistory).
 */
function takeAgentHistory(records: AgentRecord[]) {
  if (!records.length) return;
  const known = new Set(piRecords(manager.getEntries()).map(({ id }) => id));
  // What the agent's history took from this session names the entry it came from.
  const added = records.filter((record) => !known.has(record.id) && !(record.source === "pi" && known.has(record.turn)));
  if (added.some(({ role }) => role === "user" || role === "assistant")) {
    manager.appendCustomEntry(agentHistoryType, { records: added });
  }
}

/** The agent's part of the thread that Pi's session holds and the model has not been told. */
function owedHistory() {
  const branch = manager.getBranch();
  const told = branch.findLastIndex((entry) => entry.type === "message" && entry.message.role === "user" &&
    entry.message.workspaceHandoff);
  const first = branch.findIndex((entry, index) => index > told && agentHistoryRecords(entry)?.length);
  if (first < 0) return;
  const visible = visibleBranch();
  const at = visible.findIndex(({ id }) => id === branch[first].id);
  return {
    records: piRecords(visible),
    // The messages the session held before the agent's part came in.
    after: at > 0 ? piRecords(visible.slice(0, at)).at(-1)?.id : undefined,
    owed: branch.slice(first).flatMap((entry) => agentHistoryRecords(entry) ?? []),
  };
}

/**
 * T3 Code's provider switch for a thread that moved here from an agent's program: the context block that goes ahead
 * of the message, with what Pi's session has not seen (context-handoff.ts), and the note the message keeps of it.
 * Undefined when nothing is owed. A fresh context asks for none, and a message that opens with a command leaves it
 * for the next one, since Pi expands a command only at the start of the text. Throws when the request leaves no room.
 */
function receivedHistory(
  text: string, prepared: Pick<PreparedInput, "input">, command: WorkerCommand
): ReceivedHistory | undefined {
  if (command.freshContext === true || isSlashCommand(text)) return;
  const history = owedHistory();
  if (!history) return;
  const window = sessionModel?.contextWindow;
  const context = recoveryContext({
    threadID: manager.getSessionId(), records: history.records, after: history.after, userText: text,
    attachments: prepared.input?.attachments,
    modelContextWindow: Number.isInteger(window) && window! > 0 ? window : undefined,
  });
  if (!context) return { note: { none: true } };
  const previous = history.owed.findLast((record) => record.role === "user" && typeof record.model === "string");
  return {
    context: redact(context),
    note: {
      ...(previous?.model && { fromModel: previous.model }),
      ...(isProvider(previous?.provider) && { fromProvider: previous.provider }),
    },
  };
}

/** The handoff a user message of Pi's started with, as the transcript shows it (TranscriptHandoffRow). */
function sentHandoff({ workspaceModel: to, workspaceHandoff: from }: PiMessage) {
  if (!from || typeof from !== "object" || from.none === true || !isPiRoute(to?.provider) ||
      typeof to.model !== "string" || !to.model) return;
  return {
    provider: to.provider, model: to.model,
    ...(typeof from.fromModel === "string" && from.fromModel && { fromModel: from.fromModel }),
    ...(isProvider(from.fromProvider) && from.fromProvider !== to.provider && { fromProvider: from.fromProvider }),
  };
}

async function startFreshContext() {
  const previousLeaf = manager.getLeafId();
  if (!previousLeaf) return;
  await session.close();
  manager.reload();
  manager.resetLeaf();
  manager.appendCustomEntry(freshContextType, { previousLeaf });
  await launchSession!();
  contextReporter.usage(undefined);
}

function readSentAttachment({ type, requestID, messageID, attachmentID }: WorkerCommand) {
  if (!session || !validID(requestID) || !validID(attachmentID) || typeof messageID !== "string") return;
  const visible = visibleBranch();
  const entry = visible.find(({ id }) => id === messageID);
  if (!entry) {
    // A message of the part of the thread an agent ran.
    const value = sentAttachment(visible.flatMap((held) => agentHistoryRecords(held) ?? []), type, messageID, attachmentID);
    emit(type === "readSentImage" ? { type: "sentImage", requestID, image: value } : { type: "sentFile", requestID, file: value });
    return;
  }
  const message = entry?.type === "message" && entry.message.role === "user" ? entry.message : undefined;
  if (type === "readSentImage") {
    emit({ type: "sentImage", requestID, image: message && sentImageBlocks(message).get(attachmentID) });
  } else {
    const file = sentTextFile(message?.workspaceInput?.attachments?.find(({ id }) => id === attachmentID));
    emit({ type: "sentFile", requestID, file });
  }
}

function history() {
  const current = new Set(manager.getBranch().map(({ id }) => id));
  return visibleBranch().flatMap((entry): HistoryMessage[] => {
    // The part of the thread an agent ran shows as the agent's history shows it. Pi forks from its own replies.
    const held = agentHistoryRecords(entry);
    if (held) return agentHistory(held).map((message) => ({ ...message, text: redact(message.text), canFork: false }));
    if (entry.type !== "message") return [];
    // A widget shows where Pi called show_widget.
    const widget = piWidget(entry.message);
    if (widget) {
      const title = redact(widget.title);
      return [{ id: entry.id, role: "assistant", text: title, widget: { id: widget.id, title }, canFork: false }];
    }
    const { role } = entry.message;
    if (role !== "user" && role !== "assistant") return [];
    const { workspaceInput, workspaceQueuedID, workspaceSubmissionID, workspaceAutomationTaskID } = entry.message;
    const attachments = workspaceInput?.attachments;
    const text = redact(workspaceInput?.text ?? messageText(entry.message));
    const forkStatus = forkReplyStatus(entry);
    const images = sentImageBlocks(entry.message);
    const handoff = role === "user" ? sentHandoff(entry.message) : undefined;
    return text || attachments?.length ? [{
      id: entry.id, role, text, queuedID: workspaceQueuedID, submissionID: workspaceSubmissionID,
      automationTaskID: workspaceAutomationTaskID,
      ...(workspaceQueuedID && !entry.message.workspaceModel && !workspaceSubmissionID && { steered: true }),
      attachments: attachments?.map(({ id, name, mimeType, textData, messageQuote, storedFile }) => {
        const file = sentTextFile({ mimeType, textData });
        return { id, name, mimeType, hasImage: images.has(id), ...(messageQuote && { messageQuote }),
          ...(storedFile && { storedFile, sizeBytes: storedFile.sizeBytes }),
          hasText: mimeType === "text/plain" ? Boolean(file) : undefined,
          ...(file && { sizeBytes: Buffer.byteLength(textData!, "base64") }) };
      }),
      canFork: forkStatus === "replayable" && current.has(entry.id),
      incompleteReply: (["interrupted", "truncated"] as (string | undefined)[]).includes(forkStatus) ? forkStatus : undefined,
      ...(handoff && { handoffs: [handoff] }),
    }] : [];
  });
}

function savedBranchPrefix(sourceFile: string, sourceID: string, cutoff: string) {
  const [header, ...saved]: SessionNode[] = parseSessionEntries(readFileSync(sourceFile, "utf8"));
  if (header?.type !== "session" || header.id !== sourceID) throw new Error();
  const byID = new Map(saved.map((entry) => [entry.id, entry]));
  const prefix: SessionNode[] = [];
  const visited = new Set<string | undefined>();
  for (let id: string | null | undefined = cutoff; id !== null;) {
    if (!id) throw new Error();
    const entry = byID.get(id);
    if (!entry || visited.has(id)) throw new Error();
    visited.add(id);
    if (entry.type === "message") {
      const { workspaceQueuedID, workspaceSubmissionID, ...message } = entry.message;
      prefix.push({ ...entry, message });
    } else {
      prefix.push(entry);
    }
    id = entry.parentId;
  }
  if (forkReplyStatus(prefix[0]) !== "replayable") throw new Error();
  return prefix.reverse();
}

function writeBranchedSession(
  { cwd, sourceFile, threadID, destination, prefix }:
    { cwd: string; sourceFile: string; threadID: string; destination: string; prefix: SessionNode[] }
) {
  // Pi's createBranchedSession switches the active manager and chooses its own session ID.
  const header = SessionManager.inMemory(cwd, { id: threadID, parentSession: sourceFile }).getHeader();
  const contents = [header, ...prefix].map((entry) => JSON.stringify(entry) + "\n").join("");
  writeFileSync(destination, contents, { flag: "wx", mode: 0o600, flush: true });
  // The widgets the copied history shows.
  copyWidgets(dirname(sourceFile), dirname(destination),
    prefix.map((entry) => entry.type === "message" && piWidget(entry.message)?.id).filter(Boolean));
}

// A running turn does not hold the fork, as T3 Code forks from a finished run while a later one runs: the fork ends at a
// reply that has finished, and Pi writes each entry to the session file as it ends, so the saved branch through that
// reply is whole while the turn adds to it.
function forkConversation({ threadID, messageID }: WorkerCommand) {
  if (!validID(threadID) || typeof messageID !== "string") return;
  const finish = (error?: string) => emit({ type: "forked", threadID, error });
  if (!session) return finish("Wait for the conversation to open before forking.");
  if (threadID === manager.getSessionId()) return finish("Choose a new conversation for the fork.");
  const branch = manager.getBranch();
  const cutoff = branch.findIndex((entry) => entry.id === messageID);
  if (forkReplyStatus(branch[cutoff]) !== "replayable") return finish("Choose a completed text response on the active conversation branch.");

  const sourceFile = manager.getSessionFile()!;
  let prefix;
  try {
    prefix = savedBranchPrefix(sourceFile, manager.getSessionId(), messageID);
    if (prefix.length !== cutoff + 1 || prefix.some(({ id }, index) => branch[index].id !== id)) throw new Error();
  } catch {
    return finish("The source history is missing or incomplete. Reconnect before trying again.");
  }

  try {
    const destination = join(dirname(manager.getSessionDir()), threadID, threadID + ".jsonl");
    writeBranchedSession({ cwd: manager.getCwd(), sourceFile, threadID, destination, prefix });
    finish();
  } catch {
    finish("Could not save the fork history. Try again.");
  }
}

/** Save the retained entries exactly as Pi saw them, including the earlier roots linked by /clear. */
function preparePiRewind(messageID: string) {
  // The visible history of a side chat omits its inherited context.
  if (inheritedCutoff) return;
  const boundary = rewindBoundary(history(), messageID);
  if (boundary === undefined) return;
  const visible = visibleBranch();
  const index = visible.findIndex(({ id }) => id === messageID);
  const message = visible[index]?.message;
  if (message?.workspaceQueuedID && !message.workspaceModel && !message.workspaceSubmissionID) return;
  if (boundary === 0 && index < 0) return () => {};
  if (message?.role !== "user") return;

  const [header, ...saved]: SessionNode[] = parseSessionEntries(readFileSync(manager.getSessionFile()!, "utf8"));
  if (header?.type !== "session" || header.id !== manager.getSessionId()) throw new Error("Invalid session header.");
  const byID = new Map(saved.map((entry) => [entry.id, entry]));
  if (byID.size !== saved.length) throw new Error("Duplicate session entry IDs.");
  let previous = null;
  const visited = new Set();
  for (const entry of visible.slice(0, index + 1)) {
    if (visited.has(entry.id) || JSON.stringify(entry) !== JSON.stringify(byID.get(entry.id)) ||
        (entry.parentId !== previous && !(entry.parentId === null && freshContextPrevious(entry) === previous))) {
      throw new Error("Conversation branch changed.");
    }
    visited.add(entry.id);
    previous = entry.id;
  }
  if (boundary === 0) return () => {};
  const prefix = visible.slice(0, index).map((entry) => {
    const records = agentHistoryRecords(entry);
    return records ? { ...entry, data: { ...(entry.data as object), records: records.map(rewoundRecord) } } : entry;
  });
  const lines = [header, ...prefix].map((entry) => JSON.stringify(entry) + "\n").join("");
  return (destination: string) => writeFileSync(join(destination, header.id + ".jsonl"), lines,
    { flag: "wx", mode: 0o600, flush: true });
}

function supportsImages() {
  return sessionModel?.input.includes("image") === true;
}

function prepareInput(text: unknown, attachments: InputAttachment[] = []): PreparedInput {
  if (typeof text !== "string" || !Array.isArray(attachments) || attachments.length > maxAttachments ||
      (!text.trim() && !attachments.length)) {
    throw new Error(`Enter a message or attach up to ${maxAttachments} files.`);
  }
  const parts = [redact(text)];
  const images = [];
  const metadata = [];
  const ids = new Set();
  let bytes = 0;
  for (const attachment of attachments) {
    const { id, name, payload } = attachment ?? {};
    const { mimeType, data } = payload ?? {};
    if (!validID(id) || ids.has(id) || typeof name !== "string" || !name) {
      throw new Error("Attach the unavailable files again or remove them to send.");
    }
    if (attachment.storedFile) {
      if (payload || attachment.messageQuote) throw new Error("Invalid file attachment.");
      const file = prepareStoredFile(attachmentDirectory, id, redact(name), attachment.storedFile);
      parts.push(file.prompt);
      metadata.push(file.metadata);
      ids.add(id);
      continue;
    }
    if (typeof data !== "string" || data.length >= maxAttachmentBase64) {
      throw new Error("Attach the unavailable files again or remove them to send.");
    }
    const decoded = Buffer.from(data, "base64");
    if (!decoded.length || decoded.toString("base64") !== data) {
      throw new Error("Attach the unavailable files again or remove them to send.");
    }
    bytes += decoded.length;
    if (bytes > maxTotalAttachmentBytes) throw new Error("Attachments must total 20 MB or less.");
    const safeName = redact(name);
    let textData;
    if (mimeType === "text/plain") {
      if (decoded.length > maxTextAttachmentBytes || decoded.includes(0)) {
        throw new Error("Choose a UTF-8 text file of 64 KB or smaller.");
      }
      let content;
      try { content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(decoded); }
      catch { throw new Error("Choose a UTF-8 text file."); }
      const safeText = redact(content);
      parts.push(attachment.messageQuote ? quotedMessage(safeName, safeText) : `Attached text file ${JSON.stringify(safeName)}:\n${safeText}`);
      textData = Buffer.from(safeText, "utf8").toString("base64");
    } else if (
      (mimeType === "image/png" && decoded.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") ||
      (mimeType === "image/jpeg" && decoded.subarray(0, 3).toString("hex") === "ffd8ff")
    ) {
      if (!supportsImages()) throw new Error("This model does not support image input.");
      const limits = sessionModel?.inputLimits?.images;
      if (limits?.maxPerMessage && images.length >= limits.maxPerMessage) {
        throw new Error(`This model accepts up to ${limits.maxPerMessage} images per message.`);
      }
      images.push({ type: "image" as const, data, mimeType });
    } else {
      throw new Error("Choose a PNG, JPEG, or UTF-8 text file.");
    }
    ids.add(id);
    metadata.push({ id, name: safeName, mimeType, textData, messageQuote: attachment.messageQuote });
  }
  return {
    prompt: parts.filter(Boolean).join("\n\n"),
    images,
    input: metadata.length ? { text: redact(text), attachments: metadata } : undefined,
  };
}

function hasForkHistory(manager: Manager, cutoffID: string) {
  const visited = new Set();
  let id: string | null | undefined = manager.getLeafId();
  let found = false;
  while (id) {
    const entry: SessionNode | undefined = manager.getEntry(id);
    if (!entry || visited.has(id)) return false;
    visited.add(id);
    // Older forks can end at an interrupted or whitespace-only reply.
    if (id === cutoffID && forkReplyStatus(entry)) found = true;
    if (entry.parentId === null) return found;
    id = entry.parentId;
  }
  return false;
}

function savedLoginStore(provider: string, profile: string | undefined, project: string) {
  const loginDir = process.env.HVC_LOGIN_DIR;
  const authPath = loginDir && isAbsolute(loginDir) ? join(loginDir, "auth.json") : undefined;
  const backend = authPath ? new FileAuthStorageBackend(authPath) : undefined;
  function parse(contents: string | undefined): Record<string, StoredLogin | undefined> {
    try {
      const data = JSON.parse(contents?.replace(/^\uFEFF/, "") || "{}");
      if (data && typeof data === "object" && !Array.isArray(data)) return data;
    } catch {}
    throw new Error(savedLoginError);
  }
  function matchingLogin(current?: StoredLogin): OAuthCredential | undefined {
    if (current?.type !== "oauth" ||
        typeof current.access !== "string" || !current.access ||
        typeof current.refresh !== "string" || !current.refresh ||
        !Number.isFinite(current.expires) ||
        (current.accountId != null && typeof current.accountId !== "string")) return;
    const fingerprint = createHash("sha256").update(loginDir + "\0" + (current.accountId ?? "")).digest("hex");
    if (profile !== fingerprint) return;
    oauthSecrets.add(current.access);
    oauthSecrets.add(current.refresh);
    return current as OAuthCredential;
  }
  return async () => {
    if (!backend || !authPath || !existsSync(authPath)) return false;
    return backend.withLockAsync(async contents => {
      const data = parse(contents);
      const current = matchingLogin(data[provider]);
      if (!current) return { result: false };
      if (current.expires > Date.now() + 300_000) return { result: true };
      // Resolve and verify the account before committing a rotated token.
      const refreshed = await refreshPiLogin(provider, current, AbortSignal.timeout(60_000), project).catch(() => undefined);
      const next = refreshed && matchingLogin(refreshed);
      if (!next) return { result: false };
      return { result: true, next: JSON.stringify({ ...data, [provider]: next }, null, 2) };
    });
  };
}

// The Keychain holds a plain key, or for providers whose Pi entry asks more (Amazon Bedrock, Cloudflare and others)
// the JSON of Pi's API-key credential: an optional key and the provider's settings.
function storedCredential(value: unknown): Omit<ApiKeyCredential, "type"> | undefined {
  if (typeof value !== "string" || !value) return;
  if (!value.startsWith("{")) return { key: value };
  try {
    const { key, env } = JSON.parse(value);
    if (key !== undefined && (typeof key !== "string" || !key)) return;
    if (env !== undefined && (!env || typeof env !== "object" || Array.isArray(env) ||
        Object.values(env).some((item) => typeof item !== "string"))) return;
    return { key, env };
  } catch {}
}

async function readCredential() {
  if (savedLogin) return savedLogin();
  if (selection.shared) return true;
  turnCredential = storedCredential(await requestCredential("read"));
  return !!turnCredential;
}

async function sendCredential() {
  if (savedLogin) await session.send({ type: "redactions", secrets: [...oauthSecrets] });
  else if (turnCredential) await session.send({ type: "credential", ...turnCredential });
}

async function setup(config: PiConfig, project = process.cwd()) {
  selection = await cliModel(config, project);
  if (selection.login) savedLogin = savedLoginStore(selection.name, config.piLoginProfile, project);
}

async function stopSession() {
  try { await session?.close(); }
  finally { disposeLaunch?.(); disposeLaunch = undefined; }
}

async function generateTextResponse(command: TextCommand) {
  const { config, patch, style } = command;
  const guide = command.type === "generateReviewGuide";
  const pullRequest = command.type === "generatePullRequestContent";
  const title = command.type === "generateThreadTitle";
  textRequest = new AbortController();
  await setup(config, command.cwd);
  if (!await readCredential()) throw new Error(savedLogin ? savedLoginError : "Save an API key for this model in Settings.");
  const prompt: PromptParts = title ? threadTitlePrompt(command, redact)
    : guide ? reviewGuidePrompt(command) : pullRequest ? pullRequestContentPrompt(command) : commitPrompt(command);
  if (pullRequest) {
    if (redact(prompt.content) !== prompt.content) throw new Error(savedLogin
      ? "The pull request changes contain a saved Pi login token." : "The pull request changes contain the configured API key.");
  } else if (guide) {
    if (redact(command.context) !== command.context || redact(prompt.systemPrompt) !== prompt.systemPrompt) {
      throw new Error("The review guide input contains a configured credential.");
    }
  } else if (!title) {
    if (redact(patch) !== patch) throw new Error(savedLogin
      ? "The selected changes contain a saved Pi login token." : "The selected changes contain the configured API key.");
    if ((style === "custom" && redact(prompt.guidance) !== prompt.guidance) || redact(prompt.examples) !== prompt.examples) {
      throw new Error(savedLogin ? "The commit writing instructions or examples contain a saved Pi login token."
        : "The commit writing instructions or examples contain the configured API key.");
    }
  }
  const generation = { ...config, thinkingLevel: config.thinkingLevel ?? (guide ? "medium" as const : defaultCommitThinkingLevel) };
  const cwd = command.cwd || process.cwd();
  const launch = preparePiLaunch(cwd, generation, selection, [], undefined, prompt.systemPrompt);
  disposeLaunch = launch.remove;
  session = connectPi({
    cwd, args: launch.args, env: launch.env, tools: [],
    initialization: { ...launch.initialization, permission: "supervised", chatInstructions: "" },
    emit() {}, onSessionEvent() {}, onExit() {}, approve: async () => false,
  });
  await session.initialize(selection.name, config.model, generation.thinkingLevel);
  await sendCredential();
  const deadline = AbortSignal.any([textRequest.signal, AbortSignal.timeout(guide || pullRequest ? 180_000 : 60_000)]);
  deadline.addEventListener("abort", () => session.abort(), { once: true });
  const { assistant: reply } = await session.prompt(prompt.content, []);
  if (!reply) throw new Error("Pi returned no answer.");
  await stopSession();
  if (guide) {
    if (reply.stopReason !== "stop") {
      throw new Error(reply.errorMessage || "Review guide generation did not finish. Try again.");
    }
    emit({ type: "reviewGuide", text: reviewGuideReply(messageText(reply)) });
    return;
  }
  if (pullRequest) {
    if (reply.stopReason === "aborted") throw new Error("Pull request description generation was interrupted or timed out.");
    if (reply.stopReason !== "stop") throw new Error(reply.errorMessage || "Pull request description generation did not finish. Try again.");
    emit({ type: "pullRequestContent", ...formatPullRequestContent(messageText(reply)) });
    return;
  }
  if (title) {
    if (reply.stopReason !== "stop") throw new Error("Thread title generation did not finish.");
    const text = threadTitleReply(messageText(reply));
    if (redact(text) !== text) throw new Error("The thread title contains a configured credential.");
    emit({ type: "threadTitle", text });
    return;
  }
  if (reply.stopReason === "aborted") throw new Error("Commit message generation was interrupted or timed out.");
  if (reply.stopReason === "error") throw new Error(reply.errorMessage || "Commit message generation failed.");
  if (reply.stopReason !== "stop") throw new Error("Commit message generation did not finish. Try again or enter a message.");
  emit({ type: "commitMessage", text: formatCommitMessage(messageText(reply), style) });
}

async function open(command: OpenCommand) {
  attachmentDirectory = command.attachmentDirectory;
  const { cwd, sessionDir, threadID, config, toolPermission, forkMessageID, sideChatSource } = command;
  if (!validID(threadID)) throw new Error("This conversation has an invalid ID.");
  if (!toolPermissions.includes(toolPermission)) throw new Error("This thread has unknown permissions.");
  const launch = launchFlags(command.launchArgs);
  const requireHistory = command.requireHistory || forkMessageID || !config;
  const missingHistory = !config ? "The imported Pi transcript is missing."
    : sideChatSource ? "The side chat history is missing."
    : forkMessageID ? "The fork history is missing." : "The linked thread’s history is missing.";
  if (requireHistory) {
    if (!existsSync(sessionDir)) throw new Error(missingHistory);
  } else {
    mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  }
  const files = readdirSync(sessionDir).filter((name) => name.endsWith(".jsonl"));
  if (files.length > 1) throw new Error("This conversation has more than one history file.");
  let historyFile = files[0] && join(sessionDir, files[0]);
  // The part of the thread an agent's program ran, for a thread that moved here (thread-history.ts).
  const agentRecords = config ? readAgentRecords(sessionDir) : [];
  if (requireHistory && (!historyFile || statSync(historyFile).size === 0) && !agentRecords.length) {
    throw new Error(missingHistory);
  }
  if (!config) {
    const entries = parseSessionEntries(readFileSync(historyFile, "utf8"));
    if (entries[0]?.type !== "session" || entries[0].id !== threadID) {
      throw new Error("The imported Pi transcript is invalid.");
    }
    const reader: Manager = SessionManager.inMemory(cwd, undefined, entries);
    const messages = reader.getBranch().flatMap(entry => {
      if (entry.type !== "message") return [];
      const { role, content } = entry.message;
      if (role !== "user" && role !== "assistant") return [];
      const text = typeof content === "string" ? content : content!.map(block => {
        if (block.type === "image") return "[Image]";
        return block.type === "text" ? block.text : "";
      }).join("");
      return text ? [{ id: entry.id, role, text }] : [];
    });
    if (!messages.length) throw new Error("The imported Pi transcript has no messages to display.");
    emit({ type: "ready", messages });
    return;
  }

  await setup(config, command.cwd);
  // The open thread's route; the app has every Pi provider's models from pi-catalog.ts.
  const routes = config.provider === "local" ? [] : [config.provider];
  emit({
    type: "modelCatalog",
    models: Object.fromEntries(routes.map(route => [
      route, Object.fromEntries(selection.models.map(({ id, name }) => [id, name])),
    ])),
    // The effort levels each model offers, so the pickers list only those.
    thinkingLevels: Object.fromEntries(routes.map(route => [
      route, Object.fromEntries(selection.models.map((model) => [model.id, offeredThinkingLevels(model)])),
    ])),
  });
  inheritedCutoff = sideChatSource?.cutoff;
  if (inheritedCutoff && !historyFile) {
    try {
      const sources = readdirSync(sideChatSource!.sessionDir).filter((name) => name.endsWith(".jsonl"));
      if (sources.length !== 1) throw new Error();
      const sourceFile = join(sideChatSource!.sessionDir, sources[0]);
      const prefix = savedBranchPrefix(sourceFile, sideChatSource!.threadID, inheritedCutoff);
      historyFile = join(sessionDir, threadID + ".jsonl");
      writeBranchedSession({ cwd, sourceFile, threadID, destination: historyFile, prefix });
    } catch {
      throw new Error("Could not branch from the parent’s saved history.");
    }
  }
  try {
    manager = historyFile
      ? SessionManager.open(historyFile, sessionDir, cwd)
      : SessionManager.create(cwd, sessionDir, { id: threadID });
  } catch (error) {
    if (forkMessageID) throw new Error("The fork history is incomplete.");
    throw error;
  }
  if (manager.getSessionId() !== threadID) throw new Error("Conversation history does not match its ID.");
  route = { provider: config.provider, model: config.model };
  takeAgentHistory(agentRecords);
  const held = manager.getBranch().flatMap((entry) => agentHistoryRecords(entry) ?? []);
  // A fork made on an agent ends at a reply of the agent's.
  if (forkMessageID && !hasForkHistory(manager, forkMessageID) && !held.some(({ id }) => id === forkMessageID)) {
    throw new Error("The fork history is incomplete.");
  }
  if (command.requireHistory && !sideChatSource && !held.length &&
      !manager.getBranch().some((entry) => entry.type === "message")) {
    throw new Error(missingHistory);
  }
  if (inheritedCutoff && !hasForkHistory(manager, inheritedCutoff)) {
    throw new Error("The side chat’s starting history is incomplete.");
  }
  // The saved history shows while HiveVibe Code's tools, Pi's resources and the agent session start; `ready` follows.
  const saved = history();
  if (saved.length) emit({ type: "history", messages: saved });
  // The question tool has no filesystem or shell operations.
  // Only local models with tools explicitly enabled can ask through this bridge.
  if (config.provider === "local" && config.localTools === true) {
    questions = createAgentQuestions({ threadID, currentTurn, emit, redact, stopTurn: stopActive });
  }
  const noTools = config.provider === "local" && !config.localTools;
  if (!noTools) {
    threadReader = createThreadReader({ redact });
    threadReader.remember(command.readableThreads, saved);
    // A secret card hands the agent a file for its commands.
    secrets = createSecretRequests({ threadID, currentTurn, emit, redact });
    try {
      pullRequests = createPullRequestTools({ enabled: command.pullRequestTools === true, threadID, currentTurn, emit, redact });
      delegation = createDelegationTools({ enabled: command.delegationTools === true, threadID, currentTurn, emit, redact });
      automations = createAutomationTools({ enabled: command.automationTools === true, context: command.automationContext,
        threadID, currentTurn, emit, redact });
      const visualize = createVisualizeTools({ cwd, toolPermission, sessionDir, currentTurn });
      mcpServers = await startThreadMcpServers({ threadReader, secrets, pullRequests, delegation, automations, visualize });
      if (!connected) return closeMcp();
      const connections = await Promise.allSettled(mcpServers.map(({ config }) => connectMcpTools({ server: config.name, config })));
      mcpClients = connections.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
      if (!connected) return closeMcp();
      const failed = connections.find(({ status }) => status === "rejected");
      if (failed) throw (failed as PromiseRejectedResult).reason;
    } catch {
      closeMcp();
      if (connected) throw new Error("HiveVibe Code's tools could not start.");
      return;
    }
  }
  extensionUI = createExtensionUI({ threadID, currentTurn, emit, redact });
  const customTools = [
    ...(questions ? [questions.tool] : []),
    ...mcpClients.flatMap(({ tools }) => tools.map(tool =>
      !launch.canDefer || directMcpTools.has(tool.name) ? tool : { ...tool, exposure: "deferred" })),
  ] as ToolDefinition[];
  const toolCatalog = mcpClients.map(({ server, tools, instructions }) => ({
    server, instructions, names: tools.map(tool => tool.name),
  }));
  approvals = createToolApprovals(threadID, currentTurn, (request, args) => {
    emit({ type: "activity", text: redact(piActivityLabel(request.tool, args)) });
    emit({ type: "toolApproval", ...request, details: JSON.stringify(redactValue(args), null, 2) });
  });
  manager.syncWorkingDirectory();
  const file = manager.getSessionFile()!;
  const runtime = preparePiLaunch(cwd, config, selection, launch.args, file);
  disposeLaunch = runtime.remove;
  const activity = createPiActivity();
  const onSessionEvent: Parameters<typeof connectPi>[0]["onSessionEvent"] = event => {
    if (active) {
      if (event.type === "agent_start") {
        active.started = true;
        if (active.cancelled) session.abort();
        else setInputMode("steer");
      }
      if (event.type === "agent_end" || event.type === "compaction_end") setInputMode("waiting");
      if (event.type === "compaction_start" && active.started && !active.cancelled) setInputMode("compacting");
    }
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      emit({ type: "partial", text: redact(messageText(event.message)) });
    }
    if (event.type === "message_end") {
      manager.reload();
      emit({ type: "history", messages: history() });
    }
    // T3 Code's Pi context window: the streamed reply's usage as it grows, and each finished compaction with the count
    // it left. The reading at the end of a turn follows in prompt().
    const live = piLiveContextUsage(event, { model: sessionModel });
    if (live) contextReporter.usage(live);
    const compaction = piCompaction(event);
    if (compaction) {
      turnCompactionTokens = compaction.afterTokens;
      contextReporter.compaction(compaction.afterTokens);
    }
    const label = activity.label(event);
    if (label) emit({ type: "activity", text: redact(label) });
  };
  launchSession = async () => {
    session = connectPi({
      cwd, args: runtime.args, env: runtime.env, tools: customTools, ui: extensionUI?.uiContext,
      initialization: {
        ...runtime.initialization, permission: toolPermission, chatInstructions, toolCatalog,
      },
      emit, onSessionEvent,
      approve: (name, args) => approvals!.ask(name, args),
      onExit(error) {
        if (connected) {
          emit({ type: "fatal", error: redact(error.message) });
          input.close();
        }
      },
    });
    const opened = await session.initialize(selection.name, config.model, config.thinkingLevel ?? defaultThinkingLevel, file);
    const expected = selection.selected;
    if (expected && (opened.model.baseUrl !== expected.baseUrl || opened.model.api !== expected.api)) {
      throw new Error("Pi changed the selected model’s endpoint. Check models.json and refresh Providers in Settings.");
    }
    sessionModel = opened.model;
    autoCompaction = opened.autoCompactionEnabled;
    manager.reload();
    if (!ready) {
      ready = true;
      emit({ type: "ready", messages: history(), supportsImages: supportsImages(), commands: opened.commands });
      await reportTurnContextUsage(1);
    }
  };
  await launchSession();
}

async function reportTurnContextUsage(minimum = 0) {
  const stats = await session.request({ type: "get_session_stats" }).catch(() => undefined);
  const usage = piContextUsage({ getContextUsage: () => stats?.contextUsage }, { minimum, fallbackUsedTokens: turnCompactionTokens });
  if (usage) contextReporter.usage(usage);
}

async function prompt(command: PromptCommand) {
  const { turnID, text, queuedID, skipCompaction, submissionID, attachments, sideChatContext } = command;
  if (!session || active || !validID(turnID) || (queuedID !== undefined && !validID(queuedID)) ||
      (submissionID !== undefined && !validID(submissionID))) return;
  // The scheduled task that sent the message stays on it, for the transcript's Open automation link.
  const automationTaskID = validID(command.automationTaskID) ? command.automationTaskID : undefined;
  const run: ActiveRun = { id: turnID, mode: "waiting", cancelled: false, started: false };
  active = run;
  setResponseStreaming(command.responseStreaming);
  turnCompactionTokens = undefined;
  let error: string | undefined;
  let handled = false;
  const restoreCompaction = skipCompaction === true && autoCompaction;
  const compact = attachments?.length ? null : parseCompactCommand(text);
  if (compact) {
    try {
      const authorized = await readCredential();
      if (run.cancelled) return;
      if (!authorized) {
        error = savedLogin ? savedLoginError : "Save an API key for this provider in Settings.";
        return;
      }
      await sendCredential();
      setInputMode("compacting");
      await session.request({ type: "compact", customInstructions: compact.customInstructions }, 0);
      handled = true;
      emit({ type: "notice", level: "info", code: "compacted" });
    } catch (compactError) {
      if (!run.cancelled) error = redact((compactError as Error | undefined)?.message ?? "") || "Pi could not compact the conversation.";
    } finally {
      manager.reload();
      await reportTurnContextUsage();
      active = undefined;
      emit({ type: "finished", turnID, messages: history(), error, handled });
      turnCredential = undefined;
    }
    return;
  }
  try {
    const authorized = await readCredential();
    if (run.cancelled) {
      return;
    } else if (!authorized) {
      error = savedLogin ? savedLoginError : "Save an API key for this provider in Settings.";
    }
    let prepared: PreparedInput | undefined;
    if (!error) {
      try {
        prepared = prepareInput(text, attachments);
      } catch (inputError) {
        error = (inputError as Error).message;
      }
    }
    let received: ReceivedHistory | undefined;
    if (prepared && !run.cancelled) {
      try {
        received = receivedHistory(text, prepared, command);
      } catch (budgetError) {
        error = (budgetError as Error).message;
        prepared = undefined;
      }
    }
    if (prepared && !run.cancelled) {
      if (command.freshContext === true) await startFreshContext();
      await sendCredential();
      if (run.cancelled) return;
      if (sideChatContext && typeof sideChatContext === "string" && sideChatContext.length <= 8000) {
        prepared.prompt = redact(sideChatContext) + "\n\n" + prepared.prompt;
        prepared.input ??= { text: redact(text) };
      }
      const contexts = [];
      if (received?.context) {
        // Its omitted messages stay readable with read_thread.
        threadReader?.remember([{ threadID: manager.getSessionId(), title: "", sessionDir: manager.getSessionDir() }]);
        contexts.push(received.context);
      }
      // A fork merged back into this thread: its conversation leads the prompt after any history handed over, and the
      // transcript keeps the text.
      const handoff = promptHandoff(command.contextHandoff);
      if (handoff) {
        threadReader?.remember(handoff.threads);
        contexts.push(redact(handoff.context));
      }
      if (contexts.length) {
        prepared.prompt = withInlineContext(contexts.join("\n\n"), prepared.prompt);
        prepared.input ??= { text: redact(text) };
      }
      // Threads mentioned with `@` go along as T3 Code's thread context: a note the agent follows with HiveVibe Code's read_thread.
      const threads = Array.isArray(command.threadContexts) ? command.threadContexts.slice(0, 20) : [];
      if (threadReader && threads.length) {
        threadReader.remember(threads);
        const notes = threads.filter(({ threadID, title }) => validID(threadID) && typeof title === "string")
          .map(({ threadID, title }) => threadContextNote({ threadID, title: redact(title) }));
        if (notes.length) {
          prepared.prompt += "\n\n" + notes.join("\n");
          prepared.input ??= { text: redact(text) };
        }
      }
      // Pi may expand the text (skills, prompt templates); the transcript shows what the user wrote.
      prepared.input ??= { text: redact(text) };
      run.receipt = {
        queuedID, submissionID, automationTaskID, input: prepared.input, model: route,
        ...(received && { handoff: received.note }),
      };
      if (restoreCompaction) await session.request({ type: "set_auto_compaction", enabled: false });
      const result = await session.prompt(prepared.prompt, prepared.images, run.receipt);
      handled = result.handled;
      const assistant = result.assistant;
      if (assistant?.stopReason === "error") {
        error = redact(assistant.errorMessage) || "The model request failed.";
      }
    }
  } catch {
    error = savedLogin ? savedLoginError : "Pi could not complete the request. Check the provider, model, and Keychain access.";
  } finally {
    if (restoreCompaction) await session.request({ type: "set_auto_compaction", enabled: true }).catch(() => {});
    await session.request({ type: "clear_queue" }).catch(() => {});
    questions?.cancel();
    secrets?.cancel();
    pullRequests?.cancelAll();
    delegation?.cancelAll();
    automations?.cancelAll();
    approvals?.cancel();
    extensionUI?.cancel();
    manager.reload();
    await reportTurnContextUsage();
    active = undefined;
    emit({ type: "finished", turnID, messages: history(), error, handled });
    turnCredential = undefined;
  }
}

function setInputMode(mode: string) {
  if (active!.mode === mode) return;
  active!.mode = mode;
  emit({ type: "inputMode", turnID: active!.id, mode });
}

function handleQueuedInput({ type, turnID, queuedID, text, attachments }: WorkerCommand) {
  if (!validID(turnID) || !validID(queuedID)) return;
  const reject = (error?: string) => emit({ type: "queueRejected", turnID, queuedID, error });
  if (active?.id !== turnID || active.cancelled) return reject();
  if (type === "skipCompaction") {
    if (active.mode !== "compacting") return reject();
    session.abort();
    setInputMode("waiting");
    emit({ type: "compactionSkipped", turnID, queuedID });
    return;
  }
  if (active.mode !== "steer") return reject();
  const run = active;
  let prepared: PreparedInput;
  try { prepared = prepareInput(text, attachments); }
  catch (error) { return reject((error as Error).message); }
  const pending = (run.steering ?? Promise.resolve()).then(async () => {
    if (active !== run || run.cancelled || run.mode !== "steer") return reject();
    const accepted = await session.steer(prepared.prompt, prepared.images, { queuedID, input: prepared.input });
    if (!accepted) return reject();
    emit({ type: "steerAccepted", turnID, queuedID });
  }).catch(() => reject()).finally(() => { if (run.steering === pending) run.steering = undefined; });
  run.steering = pending;
}

function closeMcp() {
  for (const client of mcpClients) void client.close().catch(() => {});
  for (const server of mcpServers) server.close();
  mcpClients = [];
  mcpServers = [];
}

function currentTurn() {
  return active?.cancelled ? undefined : active?.id;
}

function cancelActive() {
  if (active) active.cancelled = true;
  void session?.request({ type: "clear_queue" }).catch(() => {});
  questions?.cancel();
  secrets?.cancel();
  pullRequests?.cancelAll();
  delegation?.cancelAll();
  automations?.cancelAll();
  approvals?.cancel();
  extensionUI?.cancel();
}

function stopActive() {
  cancelActive();
  session?.abort();
}

input.on("line", (line) => {
  if (!connected) return;
  let command;
  try { command = JSON.parse(line); } catch { return; }
  if (!command || typeof command !== "object") return;
  if (command.type === "credentialResult") {
    const pending = pendingCredentials.get(command.requestID);
    if (pending) {
      clearTimeout(pending.timeout);
      pendingCredentials.delete(command.requestID);
      if (command.error) pending.reject(new Error("Keychain is unavailable"));
      else pending.resolve(command.key ?? command.exists);
    }
  } else if (["open", "generateCommitMessage", "generateReviewGuide", "generatePullRequestContent", "generateThreadTitle"].includes(command.type)
             && !initializing) {
    initializing = true;
    const run = command.type === "open" ? open : generateTextResponse;
    void run(command).catch((error) => {
      emit({ type: "fatal", error: redact(error.message) });
      process.exitCode = 1;
      input.close();
    });
  } else if (command.type === "prompt") {
    void prompt(command).catch(() => { emit({ type: "fatal", error: "Could not update the conversation." }); input.close(); });
  } else if (command.type === "fork") {
    forkConversation(command);
  } else if (command.type === "prepareRewind") {
    prepareRewind(command, {
      emit, threadID: manager?.getSessionId(), sessionDir: manager?.getSessionDir(),
      idle: ready && !active,
      prepare: preparePiRewind,
    });
  } else if (command.type === "readSentImage" || command.type === "readSentFile") {
    readSentAttachment(command);
  } else if (command.type === "steer" || command.type === "skipCompaction") {
    handleQueuedInput(command);
  } else if (command.type === "delegationToolResult") {
    delegation?.respond(command);
  } else if (command.type === "automationToolResult") {
    automations?.respond(command);
  } else if (command.type === "pullRequestToolResult") {
    pullRequests?.respond(command);
  } else if (command.type === "toolApprovalResult") {
    if (!extensionUI?.respondApproval(command)) approvals?.respond(command);
  } else if (command.type === "agentQuestionResult") {
    if (!extensionUI?.respondQuestion(command)) {
      questions?.respond(command);
      secrets?.respond(command);
    }
  } else if (command.type === "cancel" && active && active.id === command.turnID) {
    stopActive();
  }
});
input.on("error", () => input.close());
process.stdout.on("error", () => input.close());
input.on("close", () => {
  connected = false;
  closeOutput();
  textRequest?.abort();
  cancelActive();
  closeMcp();
  for (const pending of pendingCredentials.values()) {
    clearTimeout(pending.timeout);
    pending.reject(new Error("Host disconnected"));
  }
  pendingCredentials.clear();
  void stopSession();
});
