import { execFile, spawn } from "node:child_process";
import type { ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Readable, Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { query as sdkQuery, resolveSettings as sdkResolveSettings } from "@anthropic-ai/claude-agent-sdk";
import type {
  AccountInfo, CanUseTool, Options, PermissionResult, ResolvedSettings, ResolveSettingsOptions,
  SpawnOptions, UserDialogRequest, UserDialogResult
} from "@anthropic-ai/claude-agent-sdk";
import { AgentError, claudeEnvironment, claudeSignInUnsetEnv, findAgent, launchArguments, programVersion } from "./agent-exec.ts";
import { deniedAccessHelp, exitDetail, minutes, retryBudgetMs } from "./agent-failure.ts";
import { withChatInstructions } from "./chat-instructions.ts";
import { readClaudeCredential } from "./claude-credentials.ts";
import { claudeModelAliases, compileClaudeSelection, modelList } from "./claude-models.ts";
import type { ReportedModel } from "./claude-models.ts";
import { discoverClaudeSkills, planClaudeSkillDispatch, userInvocableSkills } from "./claude-skills.ts";
import { tokenCount } from "./context-usage.ts";
import { claudeWindows } from "./limit-windows.ts";
import { getJSON, LimitsError, limitsFailure } from "./limits-request.ts";
import { createClaudeSubagents } from "./provider-subagents.ts";
import type { ClaudeContentBlock, ClaudeSubagentMessage, ClaudeSubagentsOptions } from "./provider-subagents.ts";
import type { ClaudeSkill } from "./claude-skills.ts";
import type { LimitsRequestOptions } from "./limits-request.ts";
import type { ClaudeUsage as ClaudeLimitUsage } from "./limit-windows.ts";
import type {
  AgentOpenOptions, AgentRuntime, AgentSession, ApprovalRequest, BackgroundTask, ForkBoundary, Mentions,
  QuestionResult, SteerInput, TurnImage, TurnInput, TurnResult
} from "./agent-adapter.ts";

export { modelList };

// Claude through the user's own Claude Code, driven with the Claude Agent SDK the way T3 Code's Claude provider is
// (ClaudeAdapterV2.ts for threads, ClaudeProvider.ts for status). The SDK always gets the user's `claude`; the copy of
// Claude Code it bundles is never installed into the app.

const notFound = "Claude Agent CLI (`claude`) was not found on PATH.";
const signedOut = "Claude Code is not authenticated. Run `claude auth login` and try again.";
const missingConversation = "No conversation found with session ID:";
// T3 Code's ClaudeConversationNotFoundError.
const conversationNotFound = "Claude Code could not find this conversation to resume. Send the message again to " +
  "continue in a new Claude session with this thread's history.";
const editTools = ["Edit", "Write", "MultiEdit", "NotebookEdit"];
const permissionModes: Record<string, string | undefined> = {
  supervised: "default", autoAcceptEdits: "acceptEdits", auto: "auto", fullAccess: "bypassPermissions",
};
// The SDK leaves start-up unbounded; on a loaded machine it takes about a minute.
const bootTimeout = 5 * 60_000;
const mcpTimeout = 90_000;
const interruptTimeout = 10_000;
const closeTimeout = 5_000;
const statusBudget = 28_000;
const probeTimeout = 25_000;
const claudeUsageEndpoint = "https://api.anthropic.com/api/oauth/usage";// request_secret waits up to an hour for the user; Claude's own MCP tool timeout is 60 s.
const mcpToolTimeout = 65 * 60_000;
// T3 Code's CLAUDE_AUTO_COMPACT_RESERVE_TOKENS: Claude Code compacts this far short of its auto-compact window.
const autoCompactReserve = 33_000;
// T3 Code's CLAUDE_AUTO_COMPACT_WINDOW_PATTERN: an instance's Auto-compact after, 100,000 to 1,000,000 tokens.
const autoCompactSettingPattern = /^(?:[1-9]\d{5}|1000000)$/;
// T3 Code's IDLE_COMPACTION_MODES: when an idle thread compacts; Never also answers Claude's resume prompt itself.
const idleCompactionModes: OptionalName[] = ["onReturn", "beforeCacheExpires", "off"];

type OptionalName = string | undefined;
type ClaudeCredential = Awaited<ReturnType<typeof readClaudeCredential>>;

interface CacheCreation {
  ephemeral_1h_input_tokens?: unknown;
  ephemeral_5m_input_tokens?: unknown;
}

interface UsageIteration {
  type?: string;
  input_tokens?: unknown;
  cache_creation_input_tokens?: unknown;
  cache_read_input_tokens?: unknown;
  output_tokens?: unknown;
}

/** A model call's token usage as the Anthropic API and Claude Code report it. */
export interface ClaudeTokenUsage extends UsageIteration {
  cache_creation?: CacheCreation | null;
  iterations?: UsageIteration[] | null;
}

type ToolInput = Record<string, unknown>;

interface ClaudeBlock extends Omit<ClaudeContentBlock, "input"> {
  input?: ToolInput;
}

interface StreamEvent {
  type?: string;
  index?: number;
  message?: { id?: string; usage?: ClaudeTokenUsage };
  content_block?: { type?: string; text?: string };
  delta?: { type?: string; text?: string };
  usage?: ClaudeTokenUsage;
}

interface RateLimitInfo {
  status?: string;
  rateLimitType: string;
  overageStatus?: string;
  isUsingOverage?: boolean;
  overageInUse?: boolean;
  resetsAt?: unknown;
}

interface MessageOrigin {
  kind?: string;
  runId: string;
  senderTaskId?: string;
}

interface TaskPatch {
  status?: string;
  is_backgrounded?: boolean;
  description?: string;
}

interface ListedTask {
  task_type?: string;
  ambient?: boolean;
  task_id?: string;
  description?: string;
}

/** A message of the SDK's stream: the members this adapter reads, of every kind of message. */
export interface ClaudeMessage extends ClaudeSubagentMessage {
  session_id?: string;
  message?: { id?: string; role?: string; model?: string; usage?: ClaudeTokenUsage; content?: ClaudeBlock[] | string };
  permissionMode?: string;
  errors?: unknown[];
  result?: unknown;
  event?: StreamEvent;
  compact_metadata?: { post_tokens?: unknown; pre_tokens?: unknown; trigger?: string };
  modelUsage?: Record<string, { contextWindow?: unknown } | undefined>;
  state?: string;
  command_uuid?: string;
  error?: unknown;
  attempt?: number;
  max_retries?: number;
  run_id?: string;
  parent_task_id?: string;
  ambient?: boolean;
  skip_transcript?: boolean;
  is_backgrounded?: boolean;
  spawn_depth?: number;
  patch?: TaskPatch;
  tasks?: ListedTask[];
  user_message_uuids?: unknown[];
  user_message_uuid?: unknown;
  rate_limit_info?: RateLimitInfo;
  readonly origin?: MessageOrigin;
  terminal_reason?: string;
  api_error_status?: number;
  is_error?: boolean;
  local_command_source?: unknown;
}

/** A message for Claude Code's input. */
export interface ClaudeUserMessage {
  type: "user";
  message: { role: string; content: string | UserBlock[] };
  parent_tool_use_id: string | null;
  uuid?: string;
  priority?: "now" | "next" | "later";
}

interface UserBlock {
  type: string;
  text?: string;
  source?: unknown;
}

export interface ClaudeInit {
  models?: ReportedModel[];
  account?: AccountInfo;
}

type McpServer = { type: "http"; url: string; headers?: Record<string, string>; timeout?: number };

/** The part of the SDK's `Query` this adapter drives. */
export interface ClaudeQuery extends AsyncIterable<ClaudeMessage> {
  initializationResult(): Promise<ClaudeInit>;
  getContextUsage?(options?: { detail?: "summary" | "full" }): Promise<{ rawMaxTokens?: number }>;
  setMcpServers(servers: Record<string, McpServer>): Promise<unknown>;
  interrupt(): Promise<unknown>;
  stopTask(taskId: string): Promise<void>;
  close(): void;
}

export type ClaudeQueryOptions = Omit<Options, "permissionMode" | "effort" | "settings" | "settingSources"> & {
  permissionMode?: string;
  effort?: string;
  settings?: string | ClaudeSettings;
  settingSources?: string[];
};

/** Settings Claude Code reads from a settings file or its --settings argument. */
export interface ClaudeSettings {
  env?: Record<string, string | undefined>;
  autoCompactEnabled?: unknown;
  autoCompactWindow?: number;
  modelSettings?: Record<string, { autoCompactWindow?: number | "auto" } | undefined> | null;
  permissions?: { disableBypassPermissionsMode?: unknown; disableAutoMode?: unknown };
  disableAutoMode?: unknown;
  [key: string]: unknown;
}

/** The functions of the SDK that this adapter calls. */
export interface ClaudeSdk {
  query(params: { prompt: string | AsyncIterable<ClaudeUserMessage>; options?: ClaudeQueryOptions }): ClaudeQuery;
  resolveSettings(options?: ResolveSettingsOptions): Promise<Pick<ResolvedSettings, "effective">>;
  forkSession(request: ForkRequest): Promise<string>;
}

export interface ForkRequest {
  session: string;
  cursor?: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/** What tests replace: the SDK, timings and programs. The app never passes these. */
export interface ClaudeOverrides extends Partial<ClaudeSdk> {
  now?: () => number;
  retryBudgetMs?: number;
  locateTaskOutput?: (sessionId: string | undefined, taskId: string) => string | undefined;
  findAgent?: typeof findAgent;
  programVersion?: typeof programVersion;
  readCredential?: typeof readClaudeCredential;
  limitsRequest?: LimitsRequestOptions;
}

export interface LaunchArguments {
  flags: Record<string, string | null>;
  directories: string[];
  plugins: string[];
}

interface LaunchSetup {
  settings?: ClaudeSettings;
  append?: string;
  extraArgs: Record<string, string | null>;
  directories: string[];
  plugins: string[];
}

interface Policy {
  mode: string;
  downgraded: boolean;
}

interface TaskEntry {
  state: "foreground" | "background" | "notified" | "delivered";
  agentId?: string;
}

interface InputQueue extends AsyncIterable<ClaudeUserMessage> {
  push(message: ClaudeUserMessage): void;
  close(): void;
}

/** A started Claude Code process, which settles `exited` once it is gone. */
export type ClaudeProcess = ChildProcessByStdio<Writable, Readable, Readable> & { exited: Promise<void> };

interface QueryHandle {
  input: InputQueue;
  resumed: boolean;
  ended: boolean;
  answered: boolean;
  missing: boolean;
  stderr: string;
  exited: Promise<void>;
  query: ClaudeQuery;
  done: Promise<void>;
  mode?: string;
  error?: unknown;
  closing?: boolean;
}

interface Turn {
  uuid: string;
  prompts: Set<string>;
  steers: Map<string, {
    text: string; interrupt: boolean;
    accept(lateResult: boolean): void; reject(): void; uncertain(): void;
  }>;
  segments: string[];
  blocks: Map<number | undefined, number>;
  streamed: Set<string | undefined>;
  taskCalls: Set<string | undefined>;
  tasks: Map<string, TaskEntry>;
  unattributedTasks: Map<string, TaskEntry>;
  waitingForTasks: boolean;
  onBackground?: () => void;
  onActivity?: (label: string) => void;
  done: boolean;
  stopping: boolean;
  retried: boolean;
  compacts: boolean;
  requestWatch?: ReturnType<typeof setTimeout>;
  usageLimits?: Map<string, string>;
  cursor?: string;
  failureHint?: string;
  held?: ClaudeMessage;
  result?: ClaudeMessage;
  live?: QueryHandle;
  reply(): string;
  resetReply(keepBlocks?: boolean): void;
  emitText(): void;
  finish(outcome: { error?: string }): void;
}

interface StreamUsage {
  messageId?: string;
  usage: ClaudeTokenUsage | null;
  requestedAt?: number;
}

interface StartFailure {
  code?: unknown;
  message?: string;
  handle?: { stderr?: string };
}

interface ErrorLike {
  code?: string;
  message?: string;
}

interface AskOption {
  label?: unknown;
  description?: unknown;
}

interface AskQuestion {
  question?: unknown;
  header?: unknown;
  options?: AskOption[];
  multiSelect?: unknown;
}

interface AskInput {
  questions?: AskQuestion[];
}

/**
 * T3 Code's claudeCompaction.ts: the answers of Claude Code's resume prompt (its `resume_return` dialog) and the
 * question HiveVibe Code asks with them, in T3 Code's words.
 */
export const resumeCompaction = {
  header: "Resume session",
  compact: "Compact and continue",
  keep: "Keep full history",
  never: "Don't ask again",
  question({ ageMinutes, estimatedTokens }: { ageMinutes: number; estimatedTokens: number }) {
    return `This session is ${idleAge(ageMinutes)} old and uses ${estimatedTokens.toLocaleString("en-US")} tokens. ` +
      "Compact it before continuing?";
  },
};

/** T3 Code's age in the resume question: "1h 5m", or "45m" under an hour. */
function idleAge(minutes: number) {
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`;
}

/** A message that only asks Claude Code to compact (T3 Code's isCompactionCommandMessage): its turn is the compaction. */
export function isCompactionCommand(text: unknown) {
  return typeof text === "string" && text.trim().toLowerCase() === "/compact";
}

/**
 * How long Claude keeps the prompt of a model call cached, from what the call wrote to the cache (T3 Code's
 * claudePromptCacheTtlMs): an hour on subscriptions, five minutes on API keys, unknown when it wrote nothing.
 */
export function claudePromptCacheTtlMs(cacheCreation?: CacheCreation | null) {
  if (!cacheCreation || typeof cacheCreation !== "object") return undefined;
  if ((tokenCount(cacheCreation.ephemeral_1h_input_tokens) ?? 0) > 0) return 3_600_000;
  if ((tokenCount(cacheCreation.ephemeral_5m_input_tokens) ?? 0) > 0) return 300_000;
  return undefined;
}


/** Claude Code's per-user temp root, where it writes each task's output (T3 Code's claudeTaskOutputRoot). */
export function claudeTaskOutputRoot(env: NodeJS.ProcessEnv | undefined, cwd?: string, platform = process.platform) {
  const uid = process.getuid?.();
  if (uid === undefined) return undefined;
  const fallback = platform === "darwin" ? "/tmp" : env?.TMPDIR || env?.TMP || env?.TEMP || "/tmp";
  const base = env?.CLAUDE_CODE_TMPDIR?.trim() || fallback;
  return resolve(cwd ?? ".", base, `claude-${uid}`);
}

/**
 * The file Claude Code writes a task's output to, `<root>/<project>/<session>/tasks/<task>.output`, as T3 Code's
 * ClaudeTaskOutputTail finds it. The layout is Claude Code's own and may change: then there is none.
 */
export function locateClaudeTaskOutput(root: string | undefined, sessionId: unknown, taskId: unknown) {
  const name = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9._-]{1,200}$/.test(value) && !/^\.\.?$/.test(value);
  if (!root || !name(sessionId) || !name(taskId)) return undefined;
  let projects: string[];
  try { projects = readdirSync(root); } catch { return undefined; }
  for (const project of projects) {
    const candidate = join(root, project, sessionId, "tasks", `${taskId}.output`);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * The background shells of one Claude Code process, as T3 Code's ClaudeAdapterV2 keeps its pending background tasks:
 * the `local_bash` tasks of background_tasks_changed, which lists them all, and of the task_started and
 * task_notification around each. A shell a Monitor call started is a monitor. Each is labelled with its description,
 * else its command, and carries the command and, once Claude Code has written it, the file its output goes to.
 * `report` gets [{ id, kind: "command" | "monitor", label, startedAt, command?, outputFile? }] whenever they change.
 * `locateOutput(sessionId, taskId)` finds that file; it is looked for every `retryMs` up to `attempts` times, as T3
 * Code looks for it.
 */
export interface BackgroundTaskOptions {
  clock?: () => number;
  locateOutput?: (sessionId: string | undefined, taskId: string) => string | undefined;
  retryMs?: number;
  attempts?: number;
  schedule?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  cancel?: (timer: ReturnType<typeof setTimeout>) => void;
}

export function claudeBackgroundTasks(report: (tasks: BackgroundTask[]) => void, {
  clock = Date.now, locateOutput = () => undefined, retryMs = 250, attempts = 40,
  schedule = setTimeout, cancel = clearTimeout,
}: BackgroundTaskOptions = {}) {
  // The Bash and Monitor calls, by tool use, and the shells they started, by task: the last 64 of each, as T3 keeps.
  const calls = new Map<string | undefined, { tool?: string; command: string }>();
  const shells = new Map<string, { toolUseId?: string; description: string; sessionId?: string }>();
  // Each shell's output file once found, and how often it was looked for.
  const outputs = new Map<string, string>();
  const lookups = new Map<string, number>();
  let tasks = new Map<string, BackgroundTask>();
  let reported = "[]";
  let session: string | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;

  function remember<K, V>(map: Map<K, V>, key: K, value: V) {
    map.set(key, value);
    for (const oldest of map.keys()) {
      if (map.size <= 64) break;
      map.delete(oldest);
    }
  }

  function task(id: string, description?: unknown): BackgroundTask {
    const previous = tasks.get(id);
    const call = calls.get(shells.get(id)?.toolUseId);
    const text = typeof description === "string" && description.trim() ? description.trim()
      : shells.get(id)?.description || call?.command || previous?.label || "";
    const command = call?.command || previous?.command;
    const outputFile = outputs.get(id);
    return {
      id, kind: call?.tool === "Monitor" ? "monitor" : previous?.kind ?? "command", label: text.slice(0, 500),
      startedAt: previous?.startedAt ?? clock(), ...(command && { command: command.slice(0, 4000) }),
      ...(outputFile && { outputFile }),
    };
  }

  function locate() {
    let waiting = false;
    for (const [id, entry] of tasks) {
      if (entry.outputFile) continue;
      const tries = lookups.get(id) ?? 0;
      if (tries >= attempts) continue;
      remember(lookups, id, tries + 1);
      let path: string | undefined;
      try { path = locateOutput(shells.get(id)?.sessionId ?? session, id); } catch { path = undefined; }
      if (typeof path === "string" && path) {
        remember(outputs, id, path);
        tasks.set(id, { ...entry, outputFile: path });
      } else {
        waiting = true;
      }
    }
    if (!waiting || retry) return;
    retry = schedule(() => {
      retry = undefined;
      flush();
    }, retryMs);
    retry?.unref?.();
  }

  function flush() {
    locate();
    const list = Array.from(tasks.values()).sort((a, b) => a.startedAt - b.startedAt);
    const json = JSON.stringify(list);
    if (json === reported) return;
    reported = json;
    report(list);
  }

  function receive(message: ClaudeMessage) {
    if (typeof message?.session_id === "string" && message.session_id) session = message.session_id;
    if (message?.type === "assistant" && !message.parent_tool_use_id) {
      for (const block of Array.isArray(message.message?.content) ? message.message.content : []) {
        if (block?.type !== "tool_use" || !(["Bash", "Monitor"] as OptionalName[]).includes(block.name) || typeof block.id !== "string") continue;
        const command = typeof block.input?.command === "string" ? block.input.command.trim() : "";
        remember(calls, block.id, { tool: block.name, command });
      }
      return;
    }
    if (message?.type !== "system") return;
    const id = message.task_id;
    if (message.subtype === "background_tasks_changed") {
      if (!Array.isArray(message.tasks)) return;
      const next = new Map<string, BackgroundTask>();
      for (const entry of message.tasks) {
        if (entry?.task_type !== "local_bash" || entry.ambient === true || typeof entry.task_id !== "string" ||
            !entry.task_id) continue;
        next.set(entry.task_id, task(entry.task_id, entry.description));
      }
      tasks = next;
    } else if (typeof id !== "string" || !id) {
      return;
    } else if (message.subtype === "task_started") {
      if (message.task_type !== "local_bash" || message.ambient === true || message.skip_transcript === true) return;
      remember(shells, id, {
        toolUseId: typeof message.tool_use_id === "string" ? message.tool_use_id : undefined,
        description: typeof message.description === "string" ? message.description.trim() : "",
        sessionId: typeof message.session_id === "string" && message.session_id ? message.session_id : session,
      });
      if (message.is_backgrounded !== true) return;
      tasks.set(id, task(id, message.description));
    } else if (message.subtype === "task_updated") {
      const status = message.patch?.status;
      if ((["completed", "failed", "killed"] as OptionalName[]).includes(status)) tasks.delete(id);
      else if (message.patch?.is_backgrounded === true && shells.has(id)) tasks.set(id, task(id, message.patch.description));
      else return;
    } else if (message.subtype === "task_notification") {
      tasks.delete(id);
    } else {
      return;
    }
    flush();
  }

  /** The process ended, and its shells with it. */
  function clear() {
    if (retry) cancel(retry);
    retry = undefined;
    tasks = new Map();
    flush();
  }

  return { receive, clear, ids: () => [...tasks.keys()] };
}

const forkTimeout = 30_000;

/**
 * The SDK's forkSession, as T3 Code's ClaudeAdapterV2.forkThread calls it: Claude Code's session `session` copied
 * under a new id, up to and including the message `cursor` when given. Resolves with the new session's id. The SDK
 * finds session files through CLAUDE_CONFIG_DIR, so it runs in a process with the thread's environment, as T3 Code
 * runs it in a worker for an instance with a config folder of its own.
 */
export function forkClaudeSession({ session, cursor, cwd, env }: ForkRequest) {
  const script = fileURLToPath(new URL("./claude-session-fork.ts", import.meta.url));
  return new Promise<string>((resolveFork, reject) => {
    execFile(process.execPath, [script, session, cwd, ...(cursor ? [cursor] : [])],
      { env, timeout: forkTimeout, maxBuffer: 1024 * 1024 }, (error, stdout) => {
        if (error) return reject(new AgentError("fork_failed", "Claude Code could not copy the conversation."));
        try {
          const forked = JSON.parse(stdout).session;
          if (typeof forked !== "string" || !forked) throw new Error();
          resolveFork(forked);
        } catch {
          reject(new AgentError("fork_failed", "Claude Code could not copy the conversation."));
        }
      });
  });
}

/**
 * Opens a thread on Claude Code (see agent-worker.ts for the AgentSession contract). `overrides` replaces the SDK's
 * `query` and `resolveSettings`, `forkSession`, `findAgent` and `programVersion` in tests; the app never passes it.
 */
export async function open(options: AgentOpenOptions, overrides: ClaudeOverrides = {}): Promise<AgentSession> {
  options.signal?.throwIfAborted();
  const { cwd, model, effort, modelOptions, permission, host, privateTurn, readOnly } = options;
  const mcp = privateTurn ? undefined : options.mcp;
  const selection = compileClaudeSelection({ model, effort, modelOptions });
  const runtime = options.runtime ?? {};
  const sdk: ClaudeSdk = { query: sdkQuery as ClaudeSdk["query"], resolveSettings: sdkResolveSettings, forkSession: forkClaudeSession, ...overrides };
  const clock = overrides.now ?? Date.now;
  // The instance's Compact idle threads, resolved against Settings › Providers › Advanced, for the resume prompt.
  const idleCompaction = idleCompactionModes.includes(runtime.idleCompaction) ? runtime.idleCompaction : "onReturn";
  const program = locate(runtime, cwd, overrides);
  const launch = parseLaunchArguments(runtime.launchArgs);
  const env = accountEnvironment(runtime, program.folders);
  const userHome = runtime.env?.HOME || homedir();
  const configHome = claudeHome(env, userHome);

  const saved = privateTurn ? undefined : options.session;
  let sessionID = saved ?? randomUUID();
  // Whether Claude Code may already hold the conversation, so the next query resumes it. A new session holds one
  // once it took a message: only then is it saved for the thread, so a thread that reopens before its first message
  // reached Claude Code starts a session instead of resuming one that never existed.
  let resumable = Boolean(saved);
  let unsaved = !saved;
  // T3 Code's missingNativeThreads: Claude Code did not have the conversation it was asked to resume, so the next
  // query starts a new one, which the worker gives the thread's history. It lasts until that one took a message.
  let lost = false;
  // What stopped prepare() from starting Claude Code, for the turn it ran ahead of to report.
  let startFailure: unknown;
  let setup: LaunchSetup | undefined;
  let policy!: Policy;
  let announcedDowngrade = false;
  let live: QueryHandle | undefined;
  let closing: Promise<unknown> = Promise.resolve();
  let current: Turn | undefined;
  let closed = false;
  const oneCard = oneAtATime();
  // How many cards wait for the user, whose reading is not Claude's silence.
  let asking = 0;
  const askHost = <T>(show: () => T | PromiseLike<T>) => {
    asking += 1;
    return oneCard(show).finally(() => { asking -= 1; });
  };
  const requestBudget = overrides.retryBudgetMs ?? retryBudgetMs;
  let sdkWindowAtStartup: number | undefined;
  const context: { stream: StreamUsage | undefined; compacted: number | undefined; windows: Map<string, number> } =
    { stream: undefined, compacted: undefined, windows: new Map(Object.entries(options.contextWindows ?? {})) };
  let autoCompactWindow: number | undefined;
  // How long the thread sat idle when the user chose Compact and continue at Claude's resume prompt: the compaction
  // that follows reads as T3 Code's "Context compacted after {age} idle".
  let resumedIdleAge: string | undefined;
  let aliases = new Map<string, string>();
  // Claude's own subagents (its Agent tool), each a child thread in hvc, as T3 Code's ClaudeAdapterV2 tracks them.
  const subagents = createClaudeSubagents(host, {
    parentModel: model, resolveModel: (name) => aliases.get(name) ?? name,
    activityLabel: activityLabel as ClaudeSubagentsOptions["activityLabel"],
  });
  // Its background shells and monitors, which the app shows while they run.
  const outputRoot = claudeTaskOutputRoot(env, cwd);
  const backgroundTasks = claudeBackgroundTasks((tasks) => host.backgroundTasks?.(tasks), {
    clock, locateOutput: overrides.locateTaskOutput ?? ((session, id) => locateClaudeTaskOutput(outputRoot, session, id)),
  });

  function launchSetup() {
    setup ??= readLaunchSetup(launch, { cwd, userHome });
    return setup;
  }

  // The skills Claude Code loads here, read again for each message as T3 Code does, so a new one works at once.
  function skills() {
    if (privateTurn) return [];
    try {
      return discoverClaudeSkills({
        cwd, home: runtime.home?.trim() ? configHome : undefined, env: runtime.env ?? process.env, userHome,
        addDirectories: launch.directories.map((path) => launchPath(path, { cwd, userHome })),
        pluginDirectories: launch.plugins.map((path) => launchPath(path, { cwd, userHome })),
      });
    } catch {
      return [];
    }
  }

  function skillsByName() {
    return new Map(userInvocableSkills(skills()).map((skill) => [skill.name, skill]));
  }

  async function permissionPolicy(): Promise<Policy> {
    if (policy) return policy;
    if (privateTurn) return policy = { mode: "dontAsk", downgraded: false };
    if (readOnly) return policy = { mode: "default", downgraded: false };
    const flags = launch.flags;
    const skip = "dangerously-skip-permissions" in flags &&
      [null, "true"].includes(flags["dangerously-skip-permissions"]);
    let mode = typeof flags["permission-mode"] === "string" ? flags["permission-mode"]
      : skip ? "bypassPermissions" : permissionModes[permission] ?? "default";
    let downgraded = false;
    if (mode === "bypassPermissions") {
      const availability = await bypassAvailability({
        cwd, home: configHome, customHome: Boolean(runtime.home), launchSettings: launchSetup().settings, sdk,
      }).catch(() => ({ bypassDisabled: true, autoDisabled: false }));
      if (availability.bypassDisabled) {
        mode = availability.autoDisabled ? "default" : "auto";
        downgraded = true;
      }
    }
    policy = { mode, downgraded };
    return policy;
  }

  async function canUseTool(
    toolName: string, input: Record<string, unknown>,
    { signal, toolUseID, agentID, decisionReason, matchedAskRule, title, description }: Parameters<CanUseTool>[2]
  ): Promise<PermissionResult> {
    if (privateTurn || (readOnly && editTools.includes(toolName))) {
      return { behavior: "deny", message: "This tool is unavailable for this turn.", toolUseID };
    }
    const turn = current;
    const cancelled: PermissionResult & { behavior: "deny" } = { behavior: "deny", message: "User cancelled tool execution.", interrupt: true, toolUseID };
    if (!turn || turn.done || !turn.live || (turn.waitingForTasks && !canRequestApproval(turn, agentID))) {
      return { behavior: "deny", message: "HiveVibe Code has no active turn for this tool request.", toolUseID };
    }
    if (toolName === "AskUserQuestion") {
      const questions = claudeQuestions(input);
      if (!questions.length) {
        return { behavior: "deny", message: "AskUserQuestion needs at least one question.", toolUseID };
      }
      const result = await askHost<QuestionResult>(() => (signal.aborted || turn.stopping
        ? { status: "cancelled" } : host.ask(questions.map(({ question }) => question), signal)));
      if (result?.status === "answered" && !signal.aborted && !turn.stopping) {
        const answers: Record<string, string> = {};
        for (const [index, { key }] of questions.entries()) {
          const answer = result.answers?.find(({ questionID }) => questionID === String(index + 1));
          answers[key] = Array.isArray(answer?.selected) ? answer.selected.join(", ") : answer?.text ?? "";
        }
        return { behavior: "allow", updatedInput: { questions: input.questions, answers }, toolUseID };
      }
      if (result?.status === "declined" && !signal.aborted) {
        return { behavior: "deny", message: "The user declined to answer.", toolUseID };
      }
      return cancelled;
    }
    // Claude Code's removal check in bypass mode: T3 Code rejects the command with the warning instead of asking.
    const reason = stripVTControlCharacters(decisionReason ?? "").trim();
    if (toolName === "Bash" && (turn.live.mode ?? policy.mode) === "bypassPermissions" && matchedAskRule === undefined &&
        (/^Dangerous rm(?:dir)?\b/i.test(reason) || /\bdangerous removal\b/i.test(reason) ||
         reason === "This shell -c script runs rm and could not be checked" ||
         reason === "A permission rule denies a command in this shell -c script")) {
      return {
        behavior: "deny",
        message: "Claude Code's removal safety check denied this command; the user did not reject it. The command did " +
          "not run. Do not bypass the check by splitting the removal, putting it in a script, or using another tool or " +
          "shell. If the warning below supplies a safe rewrite, use it and let the same check evaluate it. Otherwise " +
          "continue the rest of the task without the removal and tell the user what you needed to delete and why. " +
          `Warning: ${reason}`,
        toolUseID,
      };
    }
    const request: ApprovalRequest = { tool: toolName, details: approvalDetails(input, description) };
    if (typeof title === "string" && title.trim()) request.title = title.trim();
    const approved = await askHost(() => (signal.aborted || turn.stopping ? false : host.approve(request)));
    if (signal.aborted || turn.stopping) return { ...cancelled, decisionClassification: "user_reject" };
    return approved
      ? { behavior: "allow", updatedInput: input, toolUseID, decisionClassification: "user_temporary" }
      : { behavior: "deny", message: "User declined tool execution.", toolUseID, decisionClassification: "user_reject" };
  }

  /**
   * Claude Code's resume prompt (its `resume_return` dialog), which it raises when a long-idle, large conversation
   * resumes, as T3 Code's onUserDialog answers it: Never in Compact idle threads keeps the history without asking, and
   * so does a turn that compacts anyway; otherwise the user picks in HiveVibe Code's question card. Don't ask again tells
   * Claude Code to stop asking and the app to stop offering Compact before sending for this instance.
   */
  async function onUserDialog(request: UserDialogRequest, { signal }: { signal?: AbortSignal } = {}): Promise<UserDialogResult> {
    if (request?.dialogKind !== "resume_return") return { behavior: "cancelled" };
    const turn = current;
    if (idleCompaction === "off" || turn?.compacts) return { behavior: "completed", result: "continue" };
    if (!turn || turn.done || turn.stopping) return { behavior: "cancelled" };
    const whole = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0);
    const ageMinutes = whole(request.payload?.sessionAgeMinutes);
    const prompt = resumeCompaction.question({ ageMinutes, estimatedTokens: whole(request.payload?.estimatedTokens) });
    const result = await askHost<QuestionResult>(() => (signal?.aborted || turn.stopping ? { status: "cancelled" } : host.ask([{
      header: resumeCompaction.header,
      prompt,
      options: [
        { label: resumeCompaction.compact, description: "Resume with a summary and use fewer tokens." },
        { label: resumeCompaction.keep, description: "Resume without changing the conversation." },
        { label: resumeCompaction.never, description: "Keep full history and skip future resume prompts." },
      ],
      multiSelect: false,
    }], signal)));
    if (result?.status !== "answered" || signal?.aborted || turn.stopping) return { behavior: "cancelled" };
    const selected = result.answers?.find(({ questionID }) => questionID === "1")?.selected?.[0];
    if (selected === resumeCompaction.compact) {
      resumedIdleAge = idleAge(ageMinutes);
      return { behavior: "completed", result: "compact" };
    }
    if (selected === resumeCompaction.never) {
      host.resumeCompactionDismissed?.();
      return { behavior: "completed", result: "never" };
    }
    return { behavior: "completed", result: "continue" };
  }

  // Where Claude Code compacts on its own, read again for each turn as T3 Code does.
  function readAutoCompactWindow() {
    autoCompactWindow = claudeAutoCompactWindow({
      cwd, home: configHome, userHome, launchSettings: launchSetup().settings, env, model: selection.model,
      setting: runtime.autoCompactWindow,
    });
  }

  function startQuery({ resume }: { resume: boolean }) {
    const { settings: launchSettings, append, extraArgs, directories, plugins } = launchSetup();
    readAutoCompactWindow();
    // The chosen Fast Mode, Ultracode and Thinking go over the --settings launch argument, as in T3 Code, and so does
    // the instance's Auto-compact after.
    const settings = claudeQuerySettings(privateTurn ? undefined : launchSettings, selection.settings, runtime.autoCompactWindow);
    const flags = privateTurn
      ? { "safe-mode": null, restricted: null, "no-chrome": null, "disable-slash-commands": null }
      : extraArgs;
    const instructions = [append, options.instructions].filter(Boolean).join("\n\n");
    const input = inputQueue();
    const handle = {
      input, resumed: resume, ended: false, answered: false, missing: false, stderr: "", exited: Promise.resolve(),
    } as QueryHandle;
    const queryOptions: ClaudeQueryOptions = {
      cwd,
      model: selection.model,
      ...(selection.effort && { effort: selection.effort }),
      permissionMode: policy.mode,
      ...(policy.mode === "bypassPermissions" && { allowDangerouslySkipPermissions: true }),
      // Always installed, as T3 Code does: AskUserQuestion and Claude's own ask rules come through it in every mode.
      canUseTool,
      // T3 Code renders Claude Code's resume prompt, the one dialog it declares.
      onUserDialog,
      supportedDialogKinds: ["resume_return"],
      includePartialMessages: true,
      // A subagent's own words, for its child thread; the parent's reply leaves them out.
      forwardSubagentText: true,
      promptSuggestions: false,
      pathToClaudeCodeExecutable: program.path,
      env: privateTurn ? restrictedEnvironment(env, configHome, launchSettings) : env,
      // The --append-system-prompt launch arguments, then what HiveVibe Code adds.
      systemPrompt: { type: "preset", preset: "claude_code", append: withChatInstructions(instructions) },
      tools: privateTurn ? [] : { type: "preset", preset: "claude_code" },
      settingSources: privateTurn ? [] : ["user", "project", "local"],
      ...(privateTurn && { strictMcpConfig: true, mcpServers: {} }),
      ...(readOnly && !privateTurn && { disallowedTools: editTools }),
      ...(mcp?.length && { allowedTools: mcp.map(({ name }) => `mcp__${name}__*`) }),
      ...(privateTurn ? { persistSession: false } : resume ? { resume: sessionID } : { sessionId: sessionID }),
      ...(privateTurn ? { settings: { ...settings, disableAllHooks: true } } : settings && { settings }),
      ...(!privateTurn && directories.length && { additionalDirectories: directories }),
      ...(!privateTurn && plugins.length && { plugins: plugins.map((path) => ({ type: "local", path })) }),
      ...(Object.keys(flags).length && { extraArgs: flags }),
      spawnClaudeCodeProcess: (spawnOptions) => {
        const signal = options.signal ? AbortSignal.any([spawnOptions.signal, options.signal]) : spawnOptions.signal;
        const child = spawnClaudeCode({ ...spawnOptions, signal }, (text) => { handle.stderr = (handle.stderr + text).slice(-4000); });
        handle.exited = child.exited;
        if (child.pid) options.spawned?.(child.pid);
        return child;
      },
    };
    handle.query = withoutShadowedWarning(() => sdk.query({ prompt: input, options: queryOptions }));
    handle.done = consume(handle);
    return handle;
  }

  async function consume(handle: QueryHandle) {
    const pendingEdits = new Map<string, string>();
    try {
      for await (const message of handle.query) {
        handle.answered = true;
        if (message?.type === "system" && message.subtype === "init") handle.mode = message.permissionMode;
        if (message?.type === "result" && message.subtype !== "success" &&
            message.errors?.some((error) => String(error).startsWith(missingConversation))) markMissing(handle);
        trackContext(message);
        // Every subagent and background task frame counts, also those of one that outlives the turn.
        if (live === handle || current?.live === handle) {
          if (options.onFileChange && Array.isArray(message.message?.content)) {
            for (const block of message.message.content) {
              if (message.type === "assistant" && block.type === "tool_use" && block.id &&
                  editTools.includes(block.name ?? "")) {
                const path = block.input?.file_path ?? block.input?.notebook_path;
                if (typeof path === "string") pendingEdits.set(block.id, path);
              } else if (message.type === "user" && block.type === "tool_result" && block.tool_use_id) {
                const path = pendingEdits.get(block.tool_use_id);
                pendingEdits.delete(block.tool_use_id);
                if (path && !block.is_error) options.onFileChange(path);
              }
            }
          }
          subagents.receive(message);
          backgroundTasks.receive(message);
        }
        if (current?.live === handle) receive(current, message);
      }
    } catch (error) {
      handle.error = error;
    } finally {
      handle.ended = true;
      handle.input.close();
      // Claude Code's subagents and background tasks end with its process: stopped by hvc, or lost with it.
      if (handle.answered) subagents.settleWorking(handle.closing ? "cancelled" : "failed");
      backgroundTasks.clear();
      if (handle.stderr.includes(missingConversation)) markMissing(handle);
      if (live === handle) live = undefined;
      if (current?.live === handle && !current.stopping) current.finish({ error: endedError(handle) });
    }
  }

  /** Claude Code reported that it has no conversation for the session; one it was asked to resume is lost. */
  function markMissing(handle: QueryHandle) {
    handle.missing = true;
    if (handle.resumed) lost = true;
  }

  // Sends the bearer token over the CLI's stdin once it is up, as T3 Code does, so it stays out of argv and env.
  async function ready(handle: QueryHandle, signal?: AbortSignal) {
    // A Claude Code that exits while starting fails at once instead of at the start-up deadline.
    const exited = handle.done.then(() => Promise.reject(handle.error ?? new Error("Claude Code exited.")));
    const init = await within(Promise.race([handle.query.initializationResult(), exited]), bootTimeout, signal,
      "Claude Code did not start in time.");
    if (Array.isArray(init?.models)) aliases = claudeModelAliases(init.models);
    readWindow(handle);
    if (!mcp?.length) return;
    const servers = Object.fromEntries(mcp.map(({ name, type, url, headers }) =>
      [name, { type: type ?? "http", url, headers, timeout: mcpToolTimeout }]));
    try {
      await within(handle.query.setMcpServers(servers), mcpTimeout, signal);
    } catch (error) {
      // Claude carries on without HiveVibe Code's tools, as T3 Code's does.
      if (signal?.aborted) throw error;
    }
  }

  /** `lossKnown` says the worker read `lostSession` as true for the turn this query is for. */
  async function ensureQuery(signal?: AbortSignal, { lossKnown = false }: { lossKnown?: boolean } = {}): Promise<QueryHandle> {
    await closing;
    // A query that found its conversation gone ends; the turn goes on in a new one.
    if (live && !live.ended && live.missing && live.resumed) await closeQuery(live);
    if (live && !live.ended) return live;
    await permissionPolicy();
    // T3 Code's resume fallback: the conversation is gone, so this turn starts a new one under a new session id.
    if (lost && resumable) {
      // A loss found only after the worker put the prompt together fails this turn, so that the conversation does
      // not go on without the thread's history: the message sent again takes it along.
      if (!lossKnown) throw new AgentError("conversation_not_found", conversationNotFound);
      sessionID = randomUUID();
      resumable = false;
      unsaved = true;
    }
    signal?.throwIfAborted();
    const handle = startQuery({ resume: resumable });
    try {
      await ready(handle, signal);
    } catch (error) {
      await closeQuery(handle);
      // As T3 Code does, the turn fails and says so; the message sent again continues with the thread's history.
      if (handle.missing && handle.resumed && !signal?.aborted) {
        throw Object.assign(new AgentError("conversation_not_found", conversationNotFound), { handle });
      }
      throw Object.assign(error as Error, { handle });
    }
    if (closed) {
      await closeQuery(handle);
      throw new AgentError("aborted", "Stopped.");
    }
    live = handle;
    return handle;
  }

  /**
   * Starts Claude Code on the saved conversation before the worker puts the turn's prompt together. A conversation
   * Claude Code no longer has is then known for this turn, which starts a new one with the thread's history, instead
   * of failing and leaving that to the message sent again. Only a query that resumes has something to find out.
   */
  function prepare() {
    startFailure = undefined;
    if (current || closed || lost || !resumable || (live && !live.ended)) return undefined;
    return ensureQuery(options.signal).then(() => {}, (error) => {
      if (!lost) startFailure = error;
    });
  }

  /** The turn's message is on its way to the query `handle`: Claude Code keeps the conversation from here on. */
  function claimSession(handle: QueryHandle) {
    if (privateTurn) return;
    resumable = true;
    if (!handle.resumed) lost = false;
    if (!unsaved) return;
    unsaved = false;
    host.saveSession(sessionID);
  }

  function closeQuery(handle: QueryHandle) {
    handle.closing = true;
    if (live === handle) live = undefined;
    handle.input.close();
    try { handle.query.close(); } catch { /* already closed */ }
    const done = Promise.all([handle.done, handle.exited]);
    closing = within(done, closeTimeout).catch(() => {});
    return closing;
  }

  // Every root message counts, also those of a prompt Claude started on its own, such as a finished background task.
  function trackContext(message: ClaudeMessage) {
    if (!message || typeof message !== "object") return;
    if (message.type === "stream_event" && !message.parent_tool_use_id) {
      const event = message.event;
      if (event?.type === "message_start") {
        // When the call went out, which starts its prompt cache's lifetime (T3 Code's streamUsage.requestedAt).
        context.stream = { messageId: event.message?.id, usage: event.message?.usage ?? {}, requestedAt: clock() };
        reportContext(context.stream.usage, context.stream.requestedAt);
      } else if (event?.type === "message_delta" && context.stream?.usage && event.usage) {
        context.stream.usage = mergeStreamUsage(context.stream.usage, event.usage);
        reportContext(context.stream.usage, context.stream.requestedAt);
      }
    } else if (message.type === "assistant" && !message.parent_tool_use_id && message.message?.usage &&
               message.message.model !== "<synthetic>") {
      const snapshot = message.message.usage;
      const stream = context.stream;
      if (!stream || stream.messageId !== message.message.id) {
        context.stream = { messageId: message.message.id, usage: snapshot };
        reportContext(snapshot);
      } else if (stream.usage && claudeContextTokens(stream.usage).input <= 0 && claudeContextTokens(snapshot).input > 0) {
        stream.usage = {
          ...snapshot,
          output_tokens: Math.max(tokenCount(snapshot.output_tokens) ?? 0, tokenCount(stream.usage.output_tokens) ?? 0),
        };
        reportContext(stream.usage, stream.requestedAt);
      }
    } else if (message.type === "system" && message.subtype === "compact_boundary") {
      if (context.stream) context.stream.usage = null;
      const after = tokenCount(message.compact_metadata?.post_tokens);
      const before = tokenCount(message.compact_metadata?.pre_tokens);
      context.compacted = after! > 0 ? after : undefined;
      // T3 Code's completed compaction item, then the count as the turn's usage, which is the newer of the two.
      host.contextCompaction?.(context.compacted, {
        ...(before! > 0 && { beforeTokens: before }), ...(resumedIdleAge && { idleAge: resumedIdleAge }),
      });
      resumedIdleAge = undefined;
      if (context.compacted !== undefined) reportContext(context.compacted);
    } else if (message.type === "conversation_reset") {
      if (context.stream) context.stream.usage = null;
      context.compacted = 0;
      reportContext(0);
    } else if (message.type === "result") {
      let windowChanged = false;
      for (const [model, entry] of Object.entries(message.modelUsage ?? {})) {
        if (model === selection.model && sdkWindowAtStartup) continue;
        if (learnWindow(model, tokenCount(entry?.contextWindow))) windowChanged = true;
      }
      const usage = context.stream?.usage ?? context.compacted;
      if (windowChanged && usage != null) reportContext(usage, context.stream?.requestedAt);
    }
  }

  function contextWindow() {
    return sdkWindowAtStartup ?? context.windows.get(selection.model);
  }

  function learnWindow(model: string, window: number | undefined) {
    if (!window || context.windows.get(model) === window) return false;
    context.windows.set(model, window);
    host.contextWindow?.(model, window);
    return true;
  }

  /**
   * Asks the Claude Code that just started for the window of the model this thread sends: its own reading from local
   * estimates, which calls no API. The usage read so far is read again with it.
   */
  function readWindow(handle: QueryHandle) {
    handle.query.getContextUsage?.({ detail: "summary" }).then((reading) => {
      const window = tokenCount(reading?.rawMaxTokens);
      if (!window) return;
      const before = contextWindow();
      sdkWindowAtStartup = window;
      learnWindow(selection.model, window);
      const usage = context.stream?.usage ?? context.compacted;
      if (before !== window && usage != null) reportContext(usage, context.stream?.requestedAt);
    }, () => {});
  }

  // A count stands for itself (after compacting); a usage counts the whole input and the output of the model call,
  // and says how long Claude keeps its prompt cached: from `requestedAt`, when the call went out, the cache lasts
  // until `promptCacheExpiresAt` (T3 Code's claudeProviderTurnTokenUsage).
  function reportContext(usage: ClaudeTokenUsage | number | null, requestedAt?: number) {
    let usedTokens = usage as number;
    let cacheTtl: number | undefined;
    if (typeof usage !== "number") {
      const tokens = claudeContextTokens(usage);
      if (tokens.input <= 0) return;
      context.compacted = undefined;
      usedTokens = tokens.used;
      cacheTtl = claudePromptCacheTtlMs(usage!.cache_creation);
    }
    const maxTokens = contextWindow();
    host.contextUsage?.({
      usedTokens, maxTokens, autoCompactThreshold: claudeAutoCompactThreshold(autoCompactWindow, maxTokens),
      ...(cacheTtl && { promptCacheTtlMs: cacheTtl }),
      ...(cacheTtl && requestedAt && { promptCacheExpiresAt: requestedAt + cacheTtl }),
    });
  }

  // Partial messages are on, so a request Claude Code sent streams within seconds, and a gateway can hold one open
  // without ever letting Claude Code time out and retry. As in T3 Code, a turn whose request gets nothing back for
  // ten minutes stops and fails, and so does one whose latest retry does.
  function watchRequest(turn: Turn, error: string): void {
    clearTimeout(turn.requestWatch);
    turn.requestWatch = setTimeout(() => {
      if (asking) return watchRequest(turn, error);
      void stopTurn(turn, { error });
    }, requestBudget);
    turn.requestWatch.unref?.();
  }

  function watchSilence(turn: Turn, message: ClaudeMessage) {
    const system = message.type === "system" ? String(message.subtype ?? "") : undefined;
    const started = message.type === "command_lifecycle" && message.state === "started" &&
      message.command_uuid === turn.uuid;
    if (started || (system === "status" && message.status === "requesting")) {
      watchRequest(turn, `Claude sent nothing for ${minutes(requestBudget)}. The API or a gateway in front of it is ` +
        "not responding.");
    } else if (system === "api_retry") {
      const name = String(message.error ?? "error").replaceAll("_", " ");
      watchRequest(turn, `Claude kept retrying after an API ${name} and got nothing for ${minutes(requestBudget)}. ` +
        "The API or a gateway in front of it is not responding.");
    } else if (!(turn.held && turn.steers.size) && message.parent_tool_use_id == null && message.type !== "rate_limit_event" &&
               // Background tasks from earlier turns keep reporting while the root's request hangs.
               !(system?.startsWith("task_") && !(system === "task_started" && (message.spawn_depth ?? 1) <= 1))) {
      clearTimeout(turn.requestWatch);
    }
  }

  function receive(turn: Turn, message: ClaudeMessage) {
    if (!message || typeof message !== "object" || turn.done || turn.stopping) return;
    watchSilence(turn, message);
    const echoed = echoedPrompts(message);
    acceptSteers(turn, message, echoed);
    // Output Claude started for another prompt, such as a finished background task, is not this turn's.
    if (echoed.length && !echoed.some((uuid) => turn.prompts.has(uuid))) return;
    if (message.type === "system") return receiveSystem(turn, message);
    if (message.type === "result") return receiveResult(turn, message, echoed);
    if (message.type === "rate_limit_event") {
      // Claude Code reports each of the account's limits as it changes: refused, or allowed again.
      const info = message.rate_limit_info;
      const refused = info && usageLimitError(info, clock());
      if (!info) return;
      turn.usageLimits ??= new Map();
      turn.usageLimits.delete(info.rateLimitType);
      if (refused) turn.usageLimits.set(info.rateLimitType, refused);
      return;
    }
    if (message.parent_tool_use_id) return;
    if (message.type === "assistant") {
      // T3 Code's nativeMessageCursor: the turn ends at Claude's last message, where a fork cuts the session.
      if (typeof message.uuid === "string" && message.uuid) turn.cursor = message.uuid;
      const content = Array.isArray(message.message?.content) ? message.message.content : [];
      for (const block of content) {
        if (block?.type === "tool_use" && typeof block.id === "string" && (["Bash", "Agent", "Task"] as OptionalName[]).includes(block.name)) {
          turn.taskCalls.add(block.id);
        }
      }
      if (!turn.waitingForTasks) assistantMessage(turn, message);
    } else if (message.type === "stream_event" && !turn.waitingForTasks) {
      streamEvent(turn, message.event);
    }
  }

  function receiveSystem(turn: Turn, message: ClaudeMessage) {
    if (message.subtype === "status") return receiveStatus(turn, message);
    if (message.subtype !== "api_retry") return receiveTask(turn, message);
    if (turn.retried) return;
    turn.retried = true;
    const name = String(message.error ?? "error").replaceAll("_", " ");
    host.notice("warning", `Claude API ${name}. Retrying (attempt ${message.attempt} of ${message.max_retries}).`);
  }

  function receiveTask(turn: Turn, message: ClaudeMessage) {
    const id = message.run_id;
    if (typeof id !== "string" || !id) return;
    if (message.subtype === "task_started") {
      if (!(["local_bash", "local_agent"] as OptionalName[]).includes(message.task_type) || message.parent_task_id ||
          message.ambient || message.skip_transcript || !turn.taskCalls.delete(message.tool_use_id)) return;
      const tasks = turn.waitingForTasks ? turn.unattributedTasks : turn.tasks;
      tasks.set(id, {
        state: message.is_backgrounded === true ? "background" : "foreground",
        agentId: message.task_type === "local_agent" ? message.task_id : undefined,
      });
      return;
    }
    const tasks = turn.tasks.has(id) ? turn.tasks : turn.unattributedTasks;
    const task = tasks.get(id);
    if (!task) return;
    if (message.subtype === "task_updated" && message.patch?.is_backgrounded === true && task.state === "foreground") {
      task.state = "background";
    } else if (message.subtype === "task_notification") {
      if (task.state !== "foreground" && !message.ambient && !message.skip_transcript &&
          (["completed", "failed"] as OptionalName[]).includes(message.status)) {
        task.state = "notified";
      } else {
        tasks.delete(id);
        if (turn.waitingForTasks && !hasBackgroundTasks(turn) && !turn.steers.size) turn.finish({});
      }
    }
  }

  // Claude Code hands every queued notification to the model with the main thread's next request ("requesting";
  // subagents' requests send none): folded into the running turn between tool rounds, or as the prompt of the turn it
  // starts. A folded notification gets no result of its own, so waiting for one would keep the turn open for good.
  function receiveStatus(turn: Turn, message: ClaudeMessage) {
    if (message.status !== "requesting") return;
    for (const tasks of [turn.tasks, turn.unattributedTasks]) {
      for (const task of tasks.values()) if (task.state === "notified") task.state = "delivered";
    }
  }

  function hasBackgroundTasks(turn: Turn) {
    return Array.from(turn.tasks.values()).some((task) => task.state !== "foreground");
  }

  function canRequestApproval(turn: Turn, agentID?: string) {
    const tasks = Array.from(turn.tasks.values());
    if (agentID != null && tasks.some((task) => task.agentId === agentID && task.state === "background")) return true;
    if (!tasks.some(isFinishedTask)) return false;
    return agentID == null || Array.from(turn.unattributedTasks.values()).some((task) => task.agentId === agentID);
  }

  function isFinishedTask(task?: TaskEntry) {
    return task?.state === "notified" || task?.state === "delivered";
  }

  function waitForSteer(turn: Turn, message: ClaudeMessage) {
    turn.held = message;
    watchRequest(turn, "Claude did not confirm receiving the steer after the preceding request finished.");
  }

  function receiveResult(turn: Turn, message: ClaudeMessage, echoed: string[]) {
    const notification = message.origin?.kind === "task-notification";
    const completed = notification && isFinishedTask(turn.tasks.get(message.origin.runId));
    const peer = message.origin?.kind === "peer";
    const sender = message.origin?.senderTaskId;
    const taskReply = completed || (peer && sender && Array.from(turn.tasks.values()).some(
      (task) => task.state !== "foreground" && task.agentId === sender));
    if (completed) turn.tasks.delete(message.origin.runId);
    if (taskReply || echoed.length) {
      for (const [id, task] of turn.unattributedTasks) turn.tasks.set(id, task);
    }
    turn.unattributedTasks.clear();
    turn.taskCalls.clear();
    // The model read these with the request this result ends; Claude Code starts no turn for them.
    for (const [id, task] of turn.tasks) if (task.state === "delivered") turn.tasks.delete(id);
    if (!echoed.length && (turn.waitingForTasks ? !taskReply : notification || peer)) {
      if (turn.waitingForTasks && !hasBackgroundTasks(turn) && !turn.steers.size) turn.finish({});
      return;
    }
    // A priority "now" prompt can end the previous SDK turn before Claude starts reading it.
    if ((message.terminal_reason === "aborted_tools" || message.terminal_reason === "aborted_streaming") &&
        [...turn.steers.values()].some(steer => steer.interrupt)) {
      waitForSteer(turn, message);
      return;
    }
    const failure = resultError(message, turn.failureHint);
    const usageLimit = Array.from(turn.usageLimits?.values() ?? []).at(-1);
    const error = turn.live?.missing && turn.live.resumed ? conversationNotFound
      : failure === rateLimited && usageLimit ? usageLimit : failure;
    const pendingTasks = hasBackgroundTasks(turn);
    // The result identifies the task Claude answered. Earlier unlabelled text may belong to other tasks.
    const hasReply = turn.segments.some((segment) => segment.trim());
    if (!error && !turn.compacts && typeof message.result === "string" && message.result.trim() &&
        ((taskReply && turn.waitingForTasks) || (pendingTasks && !hasReply))) {
      turn.segments.push(message.result);
      turn.emitText();
    }
    turn.result = message;
    if (!error && pendingTasks) turn.waitingForTasks = true;
    // Claude answers a steer it has not read yet as its next turn, whose result then ends this one.
    if (!error && turn.steers.size && (echoed.length || taskReply)) {
      waitForSteer(turn, message);
      return;
    }
    if (error || !pendingTasks) turn.finish(error ? { error } : {});
    else if (!turn.compacts) turn.onBackground?.();
  }

  function acceptSteers(turn: Turn, message: ClaudeMessage, echoed: string[]) {
    if (!turn.steers.size) return;
    const lifecycle = message.type === "command_lifecycle" && typeof message.command_uuid === "string"
      ? { uuid: message.command_uuid, state: message.state } : undefined;
    const accepted = lifecycle ? (lifecycle.state === "started" ? [lifecycle.uuid] : []) : echoed;
    for (const uuid of accepted) {
      const steer = turn.steers.get(uuid);
      if (!steer) continue;
      turn.steers.delete(uuid);
      steer.accept(message.type === "result");
      if (turn.held) clearTimeout(turn.requestWatch);
      turn.held = undefined;
      turn.waitingForTasks = false;
    }
    if (lifecycle && (["cancelled", "discarded", "refused"] as OptionalName[]).includes(lifecycle.state) && turn.steers.has(lifecycle.uuid)) {
      const steer = turn.steers.get(lifecycle.uuid)!;
      steer.reject();
      turn.steers.delete(lifecycle.uuid);
      if (turn.held && !turn.steers.size) clearTimeout(turn.requestWatch);
      host.notice("warning", `Claude did not read your steer. Resend it if needed: "${steer.text}"`);
      if (!turn.steers.size && (turn.held || turn.waitingForTasks) && !hasBackgroundTasks(turn)) turn.finish({});
      else if (!turn.steers.size && turn.waitingForTasks) turn.onBackground?.();
    }
  }

  function streamEvent(turn: Turn, event?: StreamEvent) {
    if (event?.type === "message_start") {
      turn.blocks.clear();
      if (event.message?.id) turn.streamed.add(event.message.id);
    } else if (event?.type === "content_block_start" && event.content_block?.type === "text") {
      turn.blocks.set(event.index, turn.segments.push(event.content_block.text ?? "") - 1);
      turn.emitText();
    } else if (event?.type === "content_block_delta" && event.delta?.type === "text_delta") {
      const segment = turn.blocks.get(event.index);
      if (segment === undefined) return;
      turn.segments[segment] += event.delta.text ?? "";
      turn.emitText();
    }
  }

  function assistantMessage(turn: Turn, message: ClaudeMessage) {
    // T3 Code drops the output of the `/compact` command itself.
    if (turn.compacts && "local_command_source" in message) return;
    const content = Array.isArray(message.message?.content) ? message.message.content : [];
    for (const block of content) {
      if (block?.type === "tool_use") turn.onActivity?.(activityLabel(block.name, block.input));
    }
    const texts = content.filter((block): block is ClaudeBlock & { text: string } => block?.type === "text" && typeof block.text === "string")
      .map(({ text }) => text);
    // An API failure arrives as an assistant message whose text is the error; the result reports it.
    if (message.error) {
      turn.failureHint = texts.join("\n").trim() || undefined;
      return;
    }
    // Text streamed as deltas is already in; this covers messages Claude Code makes up without streaming.
    if (turn.streamed.has(message.message?.id) || !texts.length) return;
    turn.segments.push(...texts);
    turn.emitText();
  }

  /** Stops the turn; `outcome` carries the error of one HiveVibe Code stopped on its own. */
  async function stopTurn(turn: Turn, outcome: { error?: string } = {}) {
    if (turn.stopping || turn.done) return;
    turn.stopping = true;
    clearTimeout(turn.requestWatch);
    const unread = [...turn.steers.values()];
    for (const steer of unread) steer.uncertain();
    turn.steers.clear();
    const handle = turn.live;
    if (handle && !handle.ended) {
      // As T3 Code does: interrupt, then close; the next turn resumes the conversation in a new process.
      await within(Promise.resolve().then(() => handle.query.interrupt()), interruptTimeout).catch(() => {});
      await closeQuery(handle);
    }
    for (const { text } of unread) {
      host.notice("warning", "Claude did not confirm reading your steer before Stop. It may not have been delivered. " +
        `Resend it if needed: "${text}"`);
    }
    // A turn still starting Claude Code has no prompt out yet; its own abort handling ends it.
    turn.finish?.(outcome);
  }

  async function turn({ text, context: turnContext, images = [], mentions, onText, onBackground, onActivity, signal }: TurnInput): Promise<TurnResult> {
    if (closed) return { text: "", error: "This conversation is closed." };
    if (options.signal) signal = AbortSignal.any([options.signal, signal]);
    // What the worker read before it put this turn's prompt together.
    const lossKnown = lost;
    const run = {
      uuid: randomUUID(), prompts: new Set<string>(), steers: new Map(), segments: [] as string[],
      blocks: new Map<number | undefined, number>(), streamed: new Set<string | undefined>(), taskCalls: new Set<string | undefined>(),
      tasks: new Map<string, TaskEntry>(), unattributedTasks: new Map<string, TaskEntry>(), waitingForTasks: false,
      onActivity, done: false, stopping: false, retried: false,
      // `/compact` alone: the turn is the compaction, and Claude Code's echo of its local command is no reply.
      compacts: isCompactionCommand(text) && !images.length,
    } as Turn;
    run.prompts.add(run.uuid);
    // T3 Code reads each turn's stream and compaction afresh; the window and the reading it last sent stay.
    context.stream = undefined;
    context.compacted = undefined;
    let lastText = "";
    run.reply = () => {
      const reply = run.segments.filter((segment) => segment.trim()).join("\n\n");
      if (reply || run.compacts || run.result?.subtype !== "success" || run.result.is_error) return reply;
      return typeof run.result.result === "string" ? run.result.result : "";
    };
    run.emitText = () => {
      const reply = run.reply();
      if (reply === lastText) return;
      lastText = reply;
      onText?.(reply);
    };
    run.resetReply = (keepBlocks = false) => {
      run.segments.length = 0;
      // An ordinary steer can land in the middle of a text block. Its next delta still names the same index.
      if (keepBlocks) {
        for (const index of run.blocks.keys()) run.blocks.set(index, run.segments.push("") - 1);
      } else run.blocks.clear();
      run.result = undefined;
      lastText = "";
    };
    // A shell can outlive many native replies. Keep listening for its notifications and approvals,
    // but start the next reply with an empty stream and its own fork cursor.
    if (onBackground) run.onBackground = () => {
      onBackground(run.reply(), run.cursor);
      run.resetReply();
      run.streamed.clear();
      run.cursor = undefined;
    };
    current = run;
    try {
      let handle: QueryHandle;
      try {
        await permissionPolicy();
        if (policy.downgraded && !announcedDowngrade) {
          announcedDowngrade = true;
          host.notice("warning", "HiveVibe Code could not confirm Claude bypass permissions here, so Full access is running " +
            "with approval checks.");
        }
        if (startFailure) {
          const failure = startFailure;
          startFailure = undefined;
          throw failure;
        }
        handle = await ensureQuery(signal, { lossKnown });
        readAutoCompactWindow();
      } catch (error) {
        if (signal?.aborted) return { text: "" };
        return { text: "", error: startError(error as StartFailure) };
      }
      if (signal?.aborted) return { text: "" };
      return await new Promise<TurnResult>((resolveTurn) => {
        const abort = () => void stopTurn(run);
        run.finish = (outcome) => {
          if (run.done) return;
          run.done = true;
          for (const steer of run.steers.values()) steer.uncertain();
          run.steers.clear();
          clearTimeout(run.requestWatch);
          signal?.removeEventListener("abort", abort);
          const finalText = !run.compacts && !outcome.error && typeof run.result?.result === "string" && run.result.result.trim()
            ? run.result.result : run.reply();
          resolveTurn({ text: finalText, ...(run.cursor && { cursor: run.cursor }), ...(outcome.error && { error: outcome.error }) });
        };
        run.live = handle;
        signal?.addEventListener("abort", abort, { once: true });
        // Claude Code said its conversation is gone since the query was handed to this turn.
        if (handle.missing && handle.resumed) return run.finish({ error: conversationNotFound });
        claimSession(handle);
        handle.input.push(userMessage(text, images, { uuid: run.uuid, skills: skillsByName(), mentions, context: turnContext }));
        if (handle.ended) run.finish({ error: endedError(handle) });
      });
    } finally {
      if (current === run) current = undefined;
    }
  }

  return {
    supportsImages: true,
    skills: skills(),
    get lostSession() { return lost; },
    prepare,
    get contextWindow() { return contextWindow(); },
    // Claude Code takes `/compact` as its command: the worker shows the turn as compacting, which also stops a steer.
    compacts: isCompactionCommand,
    turn,
    async steer({ text, images = [], mentions, interrupt = false, onAccepted }: SteerInput) {
      const run = current;
      const handle = run?.live;
      if (!run || run.done || run.stopping || !handle || handle.ended || live !== handle) return false;
      const uuid = randomUUID();
      run.prompts.add(uuid);
      const receipt = Promise.withResolvers<boolean>();
      const preceding = run.reply();
      const prefix = [...run.segments];
      run.steers.set(uuid, {
        text, interrupt,
        accept(lateResult) {
          receipt.resolve(true);
          if (!onAccepted?.(lateResult ? preceding : run.reply())) return;
          if (!lateResult) {
            run.resetReply(!interrupt);
          } else {
            // Older CLIs may first echo the steer on its result, after streaming the new reply.
            for (const [i, segment] of prefix.entries()) {
              if (run.segments[i]?.startsWith(segment)) run.segments[i] = run.segments[i]!.slice(segment.length);
            }
            run.result = undefined;
            run.emitText();
          }
        },
        reject: () => receipt.resolve(false),
        uncertain: () => receipt.reject(new Error("Claude did not confirm receiving the steer.")),
      });
      // Ordinary steers wait for running tools. Only an explicit interruption may cancel them.
      handle.input.push(userMessage(text, images, { uuid, priority: interrupt ? "now" : "next", skills: skillsByName(), mentions }));
      return receipt.promise;
    },
    // T3 Code's stopSubagent: Claude Code stops the one task and reports it as stopped.
    async stopSubagent(nativeId: string) {
      const handle = live;
      if (!handle || handle.ended || !subagents.stoppable(nativeId)) return false;
      try {
        await within(Promise.resolve().then(() => handle.query.stopTask(nativeId)), interruptTimeout);
        return true;
      } catch {
        return false;
      }
    },
    // T3 Code's Stop on background work: with no turn running, Claude Code's process closes, and its background
    // shells, monitors and subagents with it, and the next message resumes the conversation in a new process.
    // While a turn runs, stop_task ends each background shell and monitor alone, as it ends a subagent, and the
    // turn goes on without them.
    async stopBackgroundWork() {
      if (closed) return false;
      if (current) {
        const handle = live;
        if (!handle || handle.ended) return false;
        let stopped = false;
        for (const id of backgroundTasks.ids()) {
          try {
            await within(Promise.resolve().then(() => handle.query.stopTask(id)), interruptTimeout);
            stopped = true;
          } catch { /* the next shell may still stop */ }
        }
        return stopped;
      }
      if (live && !live.ended) await closeQuery(live);
      return true;
    },
    // T3 Code's ClaudeAdapterV2.forkThread: the thread's session becomes a copy of `session` that ends with the turn
    // whose last message is `cursor`, or with all of it while that turn is still its latest. The next query resumes
    // the copy.
    async fork({ session, cursor, latest }: ForkBoundary) {
      if (current || closed || (!cursor && !latest)) return false;
      if (live) await closeQuery(live);
      await closing;
      const forked = await sdk.forkSession({ session, cursor, cwd, env });
      if (current || closed || typeof forked !== "string" || !forked) return false;
      sessionID = forked;
      resumable = true;
      unsaved = false;
      lost = false;
      host.saveSession(sessionID);
      return true;
    },
    // A fresh session (/clear, and scheduled tasks that run in one): the next query starts a new Claude Code
    // conversation instead of resuming this one.
    async freshSession() {
      if (current || closed) return;
      if (live) await closeQuery(live);
      await closing;
      sessionID = randomUUID();
      resumable = false;
      unsaved = false;
      lost = false;
      startFailure = undefined;
      host.saveSession(sessionID);
      context.stream = undefined;
      context.compacted = undefined;
      host.contextUsage?.(undefined);
    },
    async close() {
      closed = true;
      if (current) await stopTurn(current);
      if (live) await closeQuery(live);
      await closing;
    },
  };
}

/** What `status` reports of the Claude Code it found. */
export interface ClaudeStatus {
  installed: boolean;
  version?: string;
  executablePath?: string;
  auth: string;
  supportsLimits?: boolean;
  authLabel?: string;
  email?: string;
  models: ReturnType<typeof modelList>;
  error?: string;
}

/**
 * Claude Code's install, account and models for Settings › Providers. Starts Claude Code without a prompt, so it
 * never uses model quota.
 */
export async function status(
  { runtime = {}, cwd }: { runtime?: AgentRuntime; cwd?: string } = {}, overrides: ClaudeOverrides = {},
): Promise<ClaudeStatus> {
  const deadline = Date.now() + statusBudget;
  const sdk = { query: sdkQuery as ClaudeSdk["query"], ...overrides };
  let program: ReturnType<typeof findAgent>;
  try {
    program = locate(runtime, cwd, overrides);
  } catch (error) {
    return { installed: false, auth: "unknown", models: [], error: (error as Error).message };
  }
  const env = accountEnvironment(runtime, program.folders);
  const executablePath = program.path;
  const version = (overrides.programVersion ?? programVersion)(executablePath, { env });
  if (!version) {
    return {
      installed: true, executablePath, auth: "unknown", models: [],
      error: "Claude Agent CLI is installed but failed to run.",
    };
  }
  let info: Awaited<ReturnType<typeof probe>>;
  try {
    const timeout = Math.max(5_000, Math.min(probeTimeout, deadline - Date.now()));
    info = await probe(sdk, { path: program.path, runtime, env, cwd }, timeout);
  } catch (error) {
    return {
      installed: true, version, executablePath, auth: "unknown", models: [],
      error: (error as ErrorLike | undefined)?.code === "timeout"
        ? `Timed out after ${probeTimeout / 1000}s while checking Claude account status.`
        : "Claude Agent CLI failed while checking account status.",
    };
  }
  const { init, customEndpoint } = info;
  const models = modelList(init.models);
  const account = init.account ?? {};
  if (!customEndpoint && authStatus(account) === "unauthenticated") {
    return {
      installed: true, version, executablePath, auth: "unauthenticated", models,
      error: runtime.namedClaude
        ? "Claude could not authenticate. Use this account's sign-in command for a subscription, or check its API credentials."
        : runtime.home
          ? "Claude could not authenticate. For subscription login, run `claude auth login` with CLAUDE_CONFIG_DIR set " +
            `to ${JSON.stringify(claudeHome(env, env.HOME || homedir()))}, then start a new thread. For API-key authentication, ` +
            "check this instance's configured credentials."
          : signedOut,
    };
  }
  // A proxy's token reads as an API key; the endpoint is what it is for.
  const authLabel = account.apiProvider === "bedrock" ? "Amazon Bedrock"
    : customEndpoint ? "Custom API endpoint" : accountLabel(account);
  return {
    installed: true, version, executablePath, auth: "authenticated", supportsLimits: supportsLimits(account, customEndpoint),
    ...(authLabel && { authLabel }),
    ...(typeof account.email === "string" && account.email && { email: account.email }), models,
  };
}

/**
 * Reads the configured Claude Code account's windows from the endpoint Claude Code's /usage reads, with the sign-in
 * Claude Code saved. Asking the endpoint here keeps its answer: a 429's Retry-After holds every later read back (see
 * limits-request.ts), where Claude Code would forget it with the process. The app reads only accounts whose status
 * supports limits, so API key and cloud provider accounts never get here. Claude Code starts only when the sign-in is
 * missing or the endpoint rejects it, to renew it.
 */
export async function readLimits({ runtime = {}, cwd }: { runtime?: AgentRuntime; cwd?: string } = {}, overrides: ClaudeOverrides = {}) {
  const readCredential = overrides.readCredential ?? readClaudeCredential;
  try {
    const program = locate(runtime, cwd, overrides);
    const env = accountEnvironment(runtime, program.folders);
    const { settingEnv } = launchSettings(runtime, env, cwd);
    // Claude Code takes a token from its environment over the saved sign-in.
    const token = settingEnv("CLAUDE_CODE_OAUTH_TOKEN");
    if (!token && settingEnv("CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR")) return { error: "unavailable" };
    const signIn = async (): Promise<ClaudeCredential> => (token ? { access: token } : readCredential(env));
    // Claude Code renews its saved sign-in as it starts.
    const renew = async () => {
      const { init } = await probe({ query: overrides.query ?? sdkQuery as ClaudeSdk["query"] }, { path: program.path, runtime, env, cwd },
        probeTimeout);
      if (authStatus(init.account ?? {}) === "unauthenticated") throw new LimitsError("signed_out");
      return signIn();
    };
    let credential = await signIn();
    const renewed = !credential;
    if (renewed) credential = await renew();
    // Claude Code reads plan limits only with the profile scope; `claude setup-token` leaves it out.
    if (!credential || (credential.scopes && !credential.scopes.includes("user:profile"))) return { error: "unavailable" };
    const read = () => getJSON<ClaudeLimitUsage>(claudeUsageEndpoint, {
      authorization: `Bearer ${credential!.access}`, "anthropic-beta": "oauth-2025-04-20",
    }, undefined, overrides.limitsRequest);
    let data: ClaudeLimitUsage;
    try {
      data = await read();
    } catch (error) {
      // An expired sign-in, or one another Claude Code has since renewed. A token Claude Code was handed stays as it is.
      if ((error as ErrorLike | undefined)?.code !== "sign_in_again" || renewed || token) throw error;
      const rejected = credential.access;
      credential = await renew();
      if (!credential || credential.access === rejected) throw error;
      data = await read();
    }
    const windows = claudeWindows(data);
    if (!windows.length) return { error: "unavailable" };
    const plan = credential.plan;
    return { ...(plan && /^[\w .+-]{1,40}$/.test(plan) && { plan }), windows };
  } catch (error) {
    return limitsFailure(error);
  }
}

/**
 * The instance's settings as a prompt-free start reads them: account selection follows them. Thread-only flags such
 * as --resume or --mcp-config would change the lifecycle of that query. `settingEnv` is a variable as Claude Code
 * sees it, from the --settings env, the shell, then the local, project and user settings.
 */
function launchSettings(runtime: AgentRuntime, env: NodeJS.ProcessEnv, cwd?: string) {
  const userHome = env.HOME || homedir();
  const directory = cwd && isDirectory(cwd) ? cwd : userHome;
  const { flags } = parseLaunchArguments(runtime.launchArgs);
  const settings = readLaunchSettings(flags.settings, { cwd: directory, userHome });
  const settingSources = typeof flags["setting-sources"] === "string"
    ? flags["setting-sources"].split(",").map((source) => source.trim()).filter(Boolean) : ["user", "project", "local"];
  const configHome = claudeHome(env, userHome);
  const settingEnv = (name: string) => settings?.env?.[name] ?? env[name] ??
    (settingSources.includes("local") ? settingsEnv(join(directory, ".claude/settings.local.json"))[name] : undefined) ??
    (settingSources.includes("project") ? settingsEnv(join(directory, ".claude/settings.json"))[name] : undefined) ??
    (settingSources.includes("user") ? settingsEnv(join(configHome, "settings.json"))[name] : undefined);
  return { directory, flags, settings, settingSources, settingEnv };
}

// Starts Claude Code with a prompt that never comes, reads its account and closes it again.
async function probe(
  sdk: Pick<ClaudeSdk, "query">, { path, runtime, env, cwd }: { path: string; runtime: AgentRuntime; env: NodeJS.ProcessEnv; cwd?: string },
  timeout: number
) {
  const { directory, flags, settings, settingSources, settingEnv } = launchSettings(runtime, env, cwd);
  const customEndpoint = customEndpointHost(settingEnv("ANTHROPIC_BASE_URL")) !== undefined;
  const abort = new AbortController();
  let exited = Promise.resolve();
  const q = withoutShadowedWarning(() => sdk.query({
    prompt: (async function* () {
      await new Promise((resolveWait) => abort.signal.addEventListener("abort", resolveWait, { once: true }));
    })(),
    options: {
      persistSession: false,
      pathToClaudeCodeExecutable: path,
      abortController: abort,
      settingSources,
      ...(Object.hasOwn(flags, "bare") && { extraArgs: { bare: flags.bare ?? null } }),
      // No SessionStart hooks on every check; no MCP servers from settings or claude.ai.
      settings: { ...settings, disableAllHooks: true },
      allowedTools: [],
      mcpServers: {},
      // managed-mcp.json forbids --strict-mcp-config and already leaves the other servers out.
      ...(!existsSync("/Library/Application Support/ClaudeCode/managed-mcp.json") && { strictMcpConfig: true }),
      env: {
        ...env,
        ENABLE_CLAUDEAI_MCP_SERVERS: "false",
        CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
        CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1",
      },
      cwd: directory,
      stderr: () => {},
      spawnClaudeCodeProcess: (spawnOptions) => {
        const child = spawnClaudeCode(spawnOptions);
        exited = child.exited;
        return child;
      },
    },
  }));
  try {
    return await within(q.initializationResult().then((init) => ({ init, customEndpoint })), timeout);
  } finally {
    abort.abort();
    try { q.close(); } catch { /* already closed */ }
    await within(exited, closeTimeout).catch(() => {});
  }
}

// Restricted Claude skips settings files. Keep the selected account's credentials and endpoint
// while leaving hooks, plugins and project-supplied environment variables disabled.
function restrictedEnvironment(env: NodeJS.ProcessEnv, configHome: string, launch?: ClaudeSettings) {
  const child: NodeJS.ProcessEnv = {
    ...env, ENABLE_CLAUDEAI_MCP_SERVERS: "false", CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
    CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "0", CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1",
  };
  const account = settingsEnv(join(configHome, "settings.json"));
  for (const key of claudeSignInUnsetEnv) {
    const value = launch?.env?.[key] ?? env[key] ?? account[key];
    if (typeof value === "string") child[key] = value;
  }
  return child;
}

function accountEnvironment(runtime: AgentRuntime, folders: string[]) {
  const env = claudeEnvironment(runtime, folders);
  if (runtime.namedClaude) {
    const accountVariable = /^(ANTHROPIC_|CLAUDE_SECURESTORAGE_CONFIG_DIR$|CLAUDE_CODE_(OAUTH|API_KEY|USE_|CUSTOM_OAUTH|SECURESTORAGE_CONFIG_DIR$))/;
    for (const key of Object.keys(env)) {
      if (accountVariable.test(key)) delete env[key];
    }
  }
  return env;
}

function locate(runtime: AgentRuntime, cwd: string | undefined, overrides: Pick<ClaudeOverrides, "findAgent">) {
  try {
    return (overrides.findAgent ?? findAgent)("claude", {
      binaryPath: runtime.binaryPath, cwd, env: runtime.env, label: "Claude Agent CLI", namedClaude: runtime.namedClaude,
    });
  } catch (error) {
    if (!runtime.namedClaude && (error as ErrorLike | undefined)?.code === "not_installed") throw new AgentError("not_installed", notFound);
    throw error;
  }
}

/**
 * The tokens in Claude's context after a model call, from its last model iteration when the usage lists them (T3 Code's
 * claudeProviderTurnTokenUsage): `input` is the whole prompt, cached or not, and `used` adds the reply.
 */
export function claudeContextTokens(usage?: ClaudeTokenUsage | null) {
  const iterations = Array.isArray(usage?.iterations) ? usage.iterations : [];
  const sample: UsageIteration = iterations.findLast((iteration) => iteration?.type === "message") ?? usage ?? {};
  const input = (tokenCount(sample.input_tokens) ?? 0) + (tokenCount(sample.cache_creation_input_tokens) ?? 0) +
    (tokenCount(sample.cache_read_input_tokens) ?? 0);
  return { input, used: input + (tokenCount(sample.output_tokens) ?? 0) };
}

/** T3 Code's mergeClaudeStreamUsage: message_delta's counts replace the ones message_start gave. */
function mergeStreamUsage(current: ClaudeTokenUsage, delta: ClaudeTokenUsage) {
  const pick = <F>(key: "input_tokens" | "cache_creation_input_tokens" | "cache_read_input_tokens" | "output_tokens", fallback: F) => tokenCount(delta[key]) ?? tokenCount(current[key]) ?? fallback;
  return {
    ...current,
    iterations: delta.iterations ?? current.iterations,
    input_tokens: pick("input_tokens", 0),
    cache_creation_input_tokens: pick("cache_creation_input_tokens", null),
    cache_read_input_tokens: pick("cache_read_input_tokens", null),
    output_tokens: pick("output_tokens", 0),
  };
}

/**
 * The settings Claude Code gets over --settings: the launch argument's, the selection's Fast Mode, Ultracode and
 * Thinking, and the instance's Auto-compact after as `autoCompactWindow` and CLAUDE_CODE_AUTO_COMPACT_WINDOW, as T3
 * Code's makeClaudeQueryOptions sends them. Undefined when there is nothing to send.
 */
export function claudeQuerySettings(
  launchSettings: ClaudeSettings | undefined, selectionSettings: Record<string, unknown> = {}, autoCompactWindow?: string
) {
  const settings = Object.keys(selectionSettings).length ? { ...launchSettings, ...selectionSettings } : launchSettings;
  if (!autoCompactSettingPattern.test(autoCompactWindow ?? "")) return settings;
  return {
    ...settings,
    autoCompactWindow: Number(autoCompactWindow),
    env: { ...settings?.env, CLAUDE_CODE_AUTO_COMPACT_WINDOW: autoCompactWindow },
  };
}

/**
 * T3 Code's claudeLocalSettingsDirectory: where Claude Code reads settings.local.json, the main checkout of the
 * repository holding `cwd` (a worktree's main checkout), unless that is the home folder; `cwd` outside a repository.
 */
export function claudeLocalSettingsDirectory(cwd: string, userHome: string) {
  for (let directory = resolve(cwd); ; directory = dirname(directory)) {
    if (existsSync(join(directory, ".git"))) {
      const root = mainCheckoutRoot(directory);
      return root === userHome ? cwd : root;
    }
    if (dirname(directory) === directory) return cwd;
  }
}

function mainCheckoutRoot(checkout: string) {
  let pointer: string;
  try {
    pointer = readFileSync(join(checkout, ".git"), "utf8");
  } catch {
    return checkout;
  }
  const gitDirectory = /^gitdir:\s*(.+)$/m.exec(pointer)?.[1]?.trim();
  if (gitDirectory === undefined) return checkout;
  const worktreeGitDirectory = resolve(checkout, gitDirectory);
  try {
    const common = resolve(worktreeGitDirectory, readFileSync(join(worktreeGitDirectory, "commondir"), "utf8").trim());
    return basename(common) === ".git" ? dirname(common) : checkout;
  } catch {
    return checkout;
  }
}

/**
 * The auto-compact window Claude Code is set to, as T3 Code's resolveAutoCompactWindow finds it: nothing when
 * DISABLE_COMPACT, DISABLE_AUTO_COMPACT or `autoCompactEnabled: false` turn compaction off, else the instance's
 * Auto-compact after (`setting`), then CLAUDE_CODE_AUTO_COMPACT_WINDOW, then the model's `modelSettings` entry (where
 * "auto" means Claude's own choice, which is not known) or `autoCompactWindow`, from the --settings launch argument
 * first and then the settings files: the local settings in the main checkout and in `cwd`, the project's, then the
 * user's. Only windows from 100,000 to 1,000,000 count. Without one, Claude Code decides alone and the threshold is
 * unknown.
 */
export interface AutoCompactWindowOptions {
  cwd?: string;
  home?: string;
  userHome?: string;
  launchSettings?: ClaudeSettings;
  env?: NodeJS.ProcessEnv;
  model?: string;
  setting?: string;
}

export function claudeAutoCompactWindow(
  { cwd, home, userHome = homedir(), launchSettings, env = {}, model, setting }: AutoCompactWindowOptions
) {
  const read = (path: string): ClaudeSettings => {
    try {
      const value = JSON.parse(readFileSync(path, "utf8"));
      return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch {
      return {};
    }
  };
  const local = cwd ? claudeLocalSettingsDirectory(cwd, userHome) : undefined;
  const files = [
    ...(cwd ? [
      join(local!, ".claude", "settings.local.json"),
      ...(local === cwd ? [] : [join(cwd, ".claude", "settings.local.json")]),
      join(cwd, ".claude", "settings.json"),
    ] : []),
    ...(home ? [join(home, "settings.json")] : []),
  ];
  const sources = [launchSettings ?? {}, ...files.map(read)];
  const variable = (name: string) => {
    for (const source of sources) {
      if (typeof source.env?.[name] === "string") return source.env[name];
    }
    return env[name];
  };
  const truthy = (value: unknown) => typeof value === "string" && ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
  if (truthy(variable("DISABLE_COMPACT")) || truthy(variable("DISABLE_AUTO_COMPACT"))) return undefined;
  if (sources.map((source) => source.autoCompactEnabled).find((value) => typeof value === "boolean") === false) return undefined;
  if (autoCompactSettingPattern.test(setting ?? "")) return Number(setting);
  const valid = (value: number | undefined) => (Number.isInteger(value) && value! >= 100_000 && value! <= 1_000_000 ? value : undefined);
  const fromEnvironment = variable("CLAUDE_CODE_AUTO_COMPACT_WINDOW");
  const environmentWindow = fromEnvironment === undefined ? undefined : valid(Number(fromEnvironment));
  if (environmentWindow) return environmentWindow;
  const modelID = String(model ?? "").replace(/\[1m\]$/i, "");
  for (const source of sources) {
    const models = source.modelSettings;
    const modelWindow = models && typeof models === "object" ? models[modelID]?.autoCompactWindow : undefined;
    if (modelWindow === "auto") return undefined;
    const window = valid(modelWindow) ?? valid(source.autoCompactWindow);
    if (window) return window;
  }
  return undefined;
}

/** Where Claude Code compacts on its own: its window less the reserve, when that window is below the model's. */
export function claudeAutoCompactThreshold(window: number | undefined, maxTokens?: number) {
  return window! > 0 && (maxTokens === undefined || window! < maxTokens) ? window! - autoCompactReserve : undefined;
}

function claudeHome(env: NodeJS.ProcessEnv, userHome: string) {
  const configDir = env.CLAUDE_CONFIG_DIR?.trim();
  return configDir ? resolve(configDir) : join(userHome, ".claude");
}

function expandHome(path: string, userHome: string) {
  const value = path.trim();
  return resolve(value === "~" ? userHome : value.startsWith("~/") ? join(userHome, value.slice(2)) : value);
}

/**
 * Launch arguments as T3 Code reads them: `--flag value`, `--flag=value` or a bare `--flag`. --add-dir and --plugin-dir
 * repeat; the rest go to Claude Code as they are.
 */
export function parseLaunchArguments(text: string | undefined): LaunchArguments {
  const tokens = launchArguments(text);
  const flags: Record<string, string | null> = {};
  const directories: string[] = [];
  const plugins: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === "--") break;
    if (!token.startsWith("--")) continue;
    let name = token.slice(2);
    let value: string | null = null;
    const equals = name.indexOf("=");
    if (equals !== -1) {
      value = name.slice(equals + 1);
      name = name.slice(0, equals);
    } else if (name === "add-dir") {
      // --add-dir takes every folder up to the next flag.
      while (tokens[index + 1] !== undefined && !tokens[index + 1]!.startsWith("--")) directories.push(tokens[++index]!);
      continue;
    } else {
      const next = tokens[index + 1];
      // Claude takes the next token as --append-system-prompt's text even when it starts with `--`.
      if (next !== undefined && (name === "append-system-prompt" || !next.startsWith("--"))) {
        value = next;
        index += 1;
      }
    }
    if (name === "add-dir") {
      if (value !== null) directories.push(value);
    } else if (name === "plugin-dir") {
      if (value !== null) plugins.push(value);
    } else {
      flags[name] = value;
    }
  }
  return { flags, directories, plugins };
}

/** A folder or file named in the Launch arguments: `~` is the home folder, and a relative path is the thread's folder's. */
function launchPath(path: string, { cwd, userHome }: { cwd?: string; userHome: string }) {
  const value = path.trim();
  return value === "~" || value.startsWith("~/") ? expandHome(value, userHome) : resolve(cwd ?? userHome, value);
}

function readLaunchSettings(settingsArg: string | null | undefined, { cwd, userHome }: { cwd?: string; userHome: string }) {
  let settings: ClaudeSettings | undefined;
  if (typeof settingsArg === "string") {
    const inline = settingsArg.trim().startsWith("{");
    const path = inline ? undefined : launchPath(settingsArg, { cwd, userHome });
    try {
      settings = JSON.parse(inline ? settingsArg : readFileSync(path!, "utf8"));
    } catch {
      settings = undefined;
    }
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
      throw new AgentError("invalid_arguments", "Claude could not read the --settings launch argument" +
        `${path ? ` at ${path}` : ""} as a JSON object. Fix it in the Claude launch arguments, then send the message ` +
        "again.");
    }
  }
  return settings;
}

// The launch arguments that become SDK options: Claude Code would otherwise lose them to the SDK's own.
function readLaunchSetup(launch: LaunchArguments, { cwd, userHome }: { cwd?: string; userHome: string }): LaunchSetup {
  const {
    "permission-mode": _mode, "dangerously-skip-permissions": _skip, "append-system-prompt": appendText,
    "append-system-prompt-file": appendFile, settings: settingsArg, ...extraArgs
  } = launch.flags;
  const filePath = (path: string) => launchPath(path, { cwd, userHome });
  const settings = readLaunchSettings(settingsArg, { cwd, userHome });
  const append: string[] = [];
  if (typeof appendFile === "string") {
    const path = filePath(appendFile);
    try {
      append.push(readFileSync(path, "utf8").replace(/\r?\n$/, ""));
    } catch {
      throw new AgentError("invalid_arguments", "Claude could not read the --append-system-prompt-file launch argument " +
        `at ${path}. Fix the path in the Claude launch arguments, then send the message again.`);
    }
  }
  if (typeof appendText === "string") append.push(appendText);
  return {
    settings,
    append: append.filter(Boolean).join("\n\n") || undefined,
    extraArgs,
    directories: launch.directories.map(filePath),
    plugins: launch.plugins.map(filePath),
  };
}

// Whether Claude's settings forbid bypass permissions (and auto mode), from every place Claude Code reads them.
async function bypassAvailability(
  { cwd, home, customHome, launchSettings, sdk }: {
    cwd?: string; home: string; customHome: boolean; launchSettings?: ClaudeSettings; sdk: Pick<ClaudeSdk, "resolveSettings">;
  }
) {
  const read = (path: string): ClaudeSettings => {
    try {
      const value = JSON.parse(readFileSync(path, "utf8"));
      return value && typeof value === "object" ? value : {};
    } catch {
      return {};
    }
  };
  // The SDK reads user settings from the default folder; a custom one is read here.
  const resolved = await sdk.resolveSettings({
    ...(cwd && { cwd }), settingSources: customHome ? ["project", "local"] : ["user", "project", "local"],
  });
  const sources = [resolved?.effective, customHome ? read(join(home, "settings.json")) : {},
    read(join(home, "remote-settings.json")), launchSettings ?? {}];
  return {
    bypassDisabled: sources.some((source) => source?.permissions?.disableBypassPermissionsMode === "disable"),
    autoDisabled: sources.some((source) => source?.disableAutoMode === "disable" ||
      source?.permissions?.disableAutoMode === "disable"),
  };
}

/**
 * A user message for Claude Code: images first, then the text, as T3 Code sends them. With `skills` (by name), a `$name`
 * the user typed in `mentions` runs that skill as `/name` (planClaudeSkillDispatch).
 */
export function userMessage(
  text: string, images: TurnImage[] = [],
  { uuid, priority, skills, mentions, context }: {
    uuid?: string; priority?: "now" | "next" | "later"; skills?: Map<string, ClaudeSkill>; mentions?: Mentions; context?: string;
  } = {}
): ClaudeUserMessage {
  const dispatch = skills ? planClaudeSkillDispatch(text, skills, mentions) : undefined;
  const texts = dispatch ? [dispatch.leadingText, dispatch.commandText].filter(Boolean) as string[] : text ? [text] : [];
  const content = images.length || dispatch || context
    ? [
      ...images.map(({ mimeType, data }) => ({ type: "image", source: { type: "base64", media_type: mimeType, data } })),
      ...(context ? [{ type: "text", text: context }] : []),
      ...texts.map((value) => ({ type: "text", text: value })),
    ]
    : text;
  return {
    type: "user", message: { role: "user", content }, parent_tool_use_id: null,
    ...(uuid && { uuid }), ...(priority && { priority }),
  };
}

// Claude's AskUserQuestion input as HiveVibe Code's question card, keyed by the question text for the answer.
function claudeQuestions(input?: AskInput) {
  const list = Array.isArray(input?.questions) ? input.questions : [];
  return list.flatMap((value, index) => {
    const prompt = typeof value?.question === "string" ? value.question.trim() : "";
    if (!prompt) return [];
    const header = typeof value.header === "string" && value.header.trim()
      ? value.header.trim() : `Question ${index + 1}`;
    const options = (Array.isArray(value.options) ? value.options : []).flatMap((option) => {
      const label = typeof option?.label === "string" ? option.label.trim() : "";
      if (!label) return [];
      const description = typeof option.description === "string" ? option.description.trim() : "";
      return [{ label, ...(description && { description }) }];
    });
    return [{ key: prompt, question: { header, prompt, options, multiSelect: value.multiSelect === true } }];
  });
}

function approvalDetails(input?: ToolInput, description?: string) {
  const value = (key: string) => (typeof input?.[key] === "string" && input[key].trim() ? input[key] : undefined);
  const known = value("command") ?? value("file_path") ?? value("notebook_path") ?? value("path") ?? value("url") ??
    value("query") ?? value("pattern");
  if (known) return known;
  if (typeof description === "string" && description.trim()) return description.trim();
  const serialized = JSON.stringify(input ?? {}, null, 2);
  return serialized.length <= 4000 ? serialized : serialized.slice(0, 3997) + "...";
}

/** A short line for the turn's activity: the command, file, query or MCP tool Claude is using. */
export function activityLabel(name: unknown, input: ToolInput | null = {}) {
  const tool = typeof name === "string" && name ? name : "tool";
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
  if (mcp) return `${mcp[1]}/${mcp[2]}`;
  const value = (key: string) => (typeof input?.[key] === "string" && input[key].trim() ? input[key].trim() : undefined);
  const detail = tool === "Bash" ? value("command")
    : ["Read", "Edit", "Write", "MultiEdit", "NotebookEdit"].includes(tool) ? value("file_path") ?? value("notebook_path")
      : tool === "WebSearch" ? value("query")
        : tool === "WebFetch" ? value("url")
          : ["Glob", "Grep"].includes(tool) ? value("pattern")
            : ["Agent", "Task"].includes(tool) ? value("description")
              : undefined;
  const line = (detail ?? tool).split("\n", 1)[0]!;
  return line.length > 200 ? line.slice(0, 199) + "…" : line;
}

function echoedPrompts(message: ClaudeMessage): string[] {
  if (Array.isArray(message.user_message_uuids)) {
    return message.user_message_uuids.filter((uuid) => typeof uuid === "string");
  }
  return typeof message.user_message_uuid === "string" ? [message.user_message_uuid] : [];
}

const contextWindowFull =
  "Claude stopped: the prompt exceeds the model's context window. Run /compact or start a new thread.";

function terminalError(reason?: string, hint?: string) {
  switch (reason) {
    case "api_error": return hint ?? "Claude gave up after repeated API errors.";
    case "malformed_tool_use_exhausted": return "Claude gave up after repeated malformed tool calls.";
    case "budget_exhausted": return "Claude stopped: the turn's token budget was exhausted.";
    case "structured_output_retry_exhausted": return "Claude could not produce the requested structured output.";
    case "tool_deferred_unavailable":
      return "Claude could not resume a deferred tool call: the tool is no longer available.";
    case "turn_setup_failed": return "Claude could not start the turn.";
    case "blocking_limit": return hint ?? contextWindowFull;
    case "rapid_refill_breaker": return "Claude stopped: the context refilled too quickly after compaction.";
    case "prompt_too_long": return contextWindowFull;
    case "image_error": return "Claude stopped: an image in the conversation could not be processed.";
    case "model_error": return "Claude stopped: the model returned an error.";
    default: return undefined;
  }
}

const rateLimited = "Claude API rate limit reached. Try again later.";
const usageLimitWindows: Record<string, string | undefined> = {
  five_hour: "5-hour", seven_day: "7-day", seven_day_opus: "7-day Opus", seven_day_sonnet: "7-day Sonnet",
  seven_day_overage_included: "7-day model", overage: "overage",
};

/**
 * What a refused request says when Claude Code reported the account's usage limit: which limit, and how long until it
 * resets. Undefined when the limit allows the request, or extra usage pays for it.
 */
export function usageLimitError(info: RateLimitInfo, now: number) {
  const paid = (["allowed", "allowed_warning"] as OptionalName[]).includes(info.overageStatus) || info.isUsingOverage === true ||
    info.overageInUse === true;
  if (info.status !== "rejected" || paid) return undefined;
  const label = usageLimitWindows[info.rateLimitType];
  const wait = typeof info.resetsAt === "number" ? info.resetsAt * 1000 - now : NaN;
  // A reset further off than any of Claude's limits is a bad clock or a bad number.
  const minutesLeft = wait > 0 && wait <= 30 * 24 * 60 * 60_000 ? Math.ceil(wait / 60_000) : undefined;
  const [hours, rest] = [Math.floor((minutesLeft ?? 0) / 60), (minutesLeft ?? 0) % 60];
  const time = minutesLeft === undefined ? "" : hours === 0 ? `${rest}m` : rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
  const limit = `${label ? `${label} ` : ""}limit`;
  return "Claude usage limit reached. " + (time ? `The ${limit} resets in ${time}.` : `Wait for the ${limit} to reset.`);
}

/** The error a turn's result reports, in T3 Code's words, or undefined when it succeeded. */
export function resultError(message: ClaudeMessage, hint?: string) {
  const listed = (Array.isArray(message.errors) ? message.errors : [])
    .find((error): error is string => typeof error === "string" && !error.startsWith("[ede_diagnostic]"));
  const result = typeof message.result === "string" ? message.result : "";
  const apiError = message.subtype === "success" && message.terminal_reason === "api_error" &&
    result.trim().startsWith("API Error:") ? result.slice(0, 500) : undefined;
  const structured = message.subtype === "success" && message.api_error_status === 529
    ? "Claude API is overloaded (529). Try again shortly."
    : message.subtype === "success" && message.api_error_status === 429
      ? rateLimited
      : terminalError(message.terminal_reason, hint ?? apiError);
  if (message.subtype !== "success") {
    return listed ?? structured ?? (message.errors?.join("\n") || "Claude could not complete the request.");
  }
  if (!message.is_error && structured === undefined) return undefined;
  return listed ?? structured ?? hint ?? (result || "Claude could not complete the request.");
}

function startError(error?: StartFailure) {
  if (error instanceof AgentError && error.code !== "timeout" && error.code !== "aborted") return error.message;
  if (error?.code === "timeout") return error.message || "Claude Code did not start in time.";
  const reported = /^Claude Code returned an error result: ([\s\S]+)$/.exec(error?.message ?? "")?.[1];
  if (reported) return `Claude Code could not start: ${reported.trim().slice(0, 500)}`;
  const output = error?.handle?.stderr;
  const line = output?.trim().split("\n").at(-1)?.trim();
  const help = deniedAccessHelp(output);
  return (line ? `Claude Code could not start: ${stripVTControlCharacters(line).slice(0, 300)}`
    : "Claude Code could not start.") + (help && " " + help);
}

function endedError(handle: QueryHandle) {
  if (handle.missing && handle.resumed) return conversationNotFound;
  if (!handle.answered) return startError(Object.assign(handle.error ?? {}, { handle }));
  const detail = exitDetail(handle.stderr);
  return "Claude Code stopped before the turn finished." + (detail && " " + detail);
}

// T3 Code's reading of Claude's account: only tokenSource "none" with no key, email or plan means signed out.
function authStatus(account: AccountInfo) {
  if (account.apiProvider !== undefined && account.apiProvider !== "firstParty") return "authenticated";
  if (account.tokenSource !== "none") return "authenticated";
  return hasApiKey(account.apiKeySource) || account.email || account.subscriptionType
    ? "authenticated" : "unauthenticated";
}

function hasApiKey(source?: string) {
  return Boolean(source) && source !== "none";
}

function supportsLimits(account: AccountInfo, customEndpoint: boolean) {
  if (customEndpoint || hasApiKey(account.apiKeySource) ||
      (account.apiProvider !== undefined && account.apiProvider !== "firstParty")) return false;
  if (account.tokenSource === "claude.ai") return true;
  return typeof account.subscriptionType === "string" && Boolean(account.subscriptionType.trim()) &&
    [undefined, "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR"].includes(account.tokenSource);
}

function titleCase(value: string) {
  return value.split(/[\s_-]+/g).filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1).toLowerCase()).join(" ");
}

function subscriptionLabel(type: string) {
  const plans: Record<string, string> = {
    claudemaxsubscription: "Max", claudemax5xsubscription: "Max", claudemax20xsubscription: "Ultra",
    claudeenterprisesubscription: "Enterprise", claudeteamsubscription: "Team", claudeprosubscription: "Pro",
    claudefreesubscription: "Free", max: "Max", maxplan: "Max", max5: "Max", max20: "Ultra", enterprise: "Enterprise",
    team: "Team", pro: "Pro", free: "Free",
  };
  return plans[type.toLowerCase().replace(/[\s_-]+/g, "")] ?? titleCase(type);
}

function accountLabel(account: AccountInfo) {
  const method = account.tokenSource?.toLowerCase().replace(/[\s_-]+/g, "");
  if ((["apikey", "anthropicapikey", "anthropicauthtoken"] as OptionalName[]).includes(method) || hasApiKey(account.apiKeySource)) {
    return "Claude API Key";
  }
  if (typeof account.subscriptionType !== "string" || !account.subscriptionType) return undefined;
  const label = subscriptionLabel(account.subscriptionType);
  const normalized = label.toLowerCase().replace(/[\s_-]+/g, "");
  if (normalized.startsWith("claude") && normalized.endsWith("subscription")) return label;
  if (normalized.startsWith("claude")) return `${label} Subscription`;
  if (normalized.endsWith("subscription")) return `Claude ${label}`;
  return `Claude ${label} Subscription`;
}

function customEndpointHost(baseURL?: string) {
  const endpoint = URL.parse(baseURL?.trim() ?? "");
  return endpoint && ["http:", "https:"].includes(endpoint.protocol) && endpoint.hostname &&
    endpoint.hostname !== "api.anthropic.com" ? endpoint.hostname : undefined;
}

function settingsEnv(path: string): Record<string, string | undefined> {
  try {
    const env = JSON.parse(readFileSync(path, "utf8"))?.env;
    return env && typeof env === "object" ? env : {};
  } catch {
    return {};
  }
}


function isDirectory(path: string) {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

/**
 * Starts Claude Code in its own process group, as T3 Code does, so whatever it leaves running ends with it, also when
 * HiveVibe Code quits. `exited` settles once it is gone.
 */
export function spawnClaudeCode(
  { command, args, cwd, env, signal }: Omit<SpawnOptions, "signal"> & { signal?: AbortSignal }, onStderr: (text: string) => void = () => {}
): ClaudeProcess {
  const child = spawn(command, args, { cwd, env, signal, detached: true, stdio: ["pipe", "pipe", "pipe"] }) as ClaudeProcess;
  // Always drained, so a chatty CLI never blocks on a full pipe.
  child.stderr.setEncoding("utf8").on("data", onStderr);
  const killGroup = () => {
    if (!child.pid) return;
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* the group has exited */ }
  };
  process.once("exit", killGroup);
  child.exited = new Promise<void>((resolveExit) => {
    const done = () => {
      killGroup();
      process.removeListener("exit", killGroup);
      resolveExit();
    };
    child.once("exit", done);
    child.once("error", () => { if (child.exitCode === null && child.signalCode === null && !child.pid) done(); });
  });
  return child;
}

// query() warns when canUseTool meets bypass permissions or allowedTools; HiveVibe Code passes both on purpose, as T3 Code does.
function withoutShadowedWarning<T>(run: () => T): T {
  const emitWarning = process.emitWarning;
  process.emitWarning = function (this: unknown, warning: string | Error, ...rest: [(string | { code?: string } | Function)?, ...unknown[]]) {
    if (typeof rest[0] === "object" && rest[0]?.code === "CLAUDE_SDK_CAN_USE_TOOL_SHADOWED") return;
    return Reflect.apply(emitWarning, this, [warning, ...rest]);
  };
  try {
    return run();
  } finally {
    process.emitWarning = emitWarning;
  }
}

// The user messages a query reads, as an async iterable that waits for the next one until it is closed.
function inputQueue(): InputQueue {
  const items: ClaudeUserMessage[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  return {
    push(message: ClaudeUserMessage) {
      if (closed) return;
      items.push(message);
      wake?.();
    },
    close() {
      closed = true;
      wake?.();
    },
    async *[Symbol.asyncIterator]() {
      while (true) {
        if (items.length) {
          yield items.shift()!;
          continue;
        }
        if (closed) return;
        await new Promise<void>((resolveWake) => { wake = resolveWake; });
        wake = undefined;
      }
    },
  };
}

// HiveVibe Code shows one card at a time, and Claude can ask about parallel tool calls together.
function oneAtATime() {
  let last: Promise<unknown> = Promise.resolve();
  return <T>(show: () => T | PromiseLike<T>) => {
    const next = last.then(show, show);
    last = next.catch(() => {});
    return next;
  };
}

function within<T>(promise: PromiseLike<T>, ms: number, signal?: AbortSignal, message = "Claude Code did not answer in time.") {
  return new Promise<T>((resolveValue, reject) => {
    if (signal?.aborted) return reject(new AgentError("aborted", "Stopped."));
    const timer = setTimeout(() => reject(new AgentError("timeout", message)), ms);
    const abort = () => reject(new AgentError("aborted", "Stopped."));
    signal?.addEventListener("abort", abort, { once: true });
    Promise.resolve(promise).then(resolveValue, reject).finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    });
  });
}
