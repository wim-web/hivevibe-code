import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentError, agentEnvironment, findAgent, launchArguments, programVersion } from "./agent-exec.ts";
import { withChatInstructions } from "./chat-instructions.ts";
import { tokenCount } from "./context-usage.ts";
import { JsonRpcProcess } from "./json-rpc.ts";
import type { JsonRpcError } from "./json-rpc.ts";
import { createCopilotSubagents } from "./provider-subagents.ts";
import type { CopilotSessionEvent, CopilotToolCall } from "./provider-subagents.ts";
import type {
  AgentOpenOptions, AgentRuntime, AgentSession, ApprovalRequest, ContextUsage, McpServerEntry, Question, SteerInput,
  TurnInput, TurnResult
} from "./agent-adapter.ts";
import type { AgentStatusOptions, StatusInput } from "./agent-status.ts";
import type { LimitWindow } from "./limit-windows.ts";

// GitHub Copilot through the Copilot CLI's ACP server (`copilot --acp`), as T3 Code runs its ACP Registry agent
// "github-copilot-cli". Copilot reads, edits and runs commands itself; HiveVibe Code answers its permission requests by the
// thread's permission mode, streams its reply and hands it HiveVibe Code's MCP server over HTTP.

const programLabel = "GitHub Copilot CLI";
const label = "GitHub Copilot";
const metaKey = "github.com/copilot";
// Copilot's raw session feed identifies subagents and their text on the shared session.
const sessionEvents = [
  "subagent.started", "subagent.completed", "subagent.failed", "assistant.message_delta",
  "assistant.turn_start", "assistant.reasoning_delta", "session.compaction_complete", "tool.execution_start",
];
const sessionEventMethods = [`${metaKey}/sessionEvent`, `_${metaKey}/sessionEvent`];
// Copilot keeps failing every prompt with these until its process is replaced.
const lostSessionMarkers = [
  "session event delivery failed: session not found: ",
  "session lock unavailable during is_session_generation_current: acquisition timed out",
];
const signInPattern = /\b(?:authenticat(?:e|ed|es|ing|ion)|credentials?|log(?:[\s-]+)?in)\b/i;
const efforts = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const readKinds = ["read", "search", "think"];
const editKinds = ["edit", "write", "delete", "move"];
const permissionConfigId = "allow_all";
const startupTimeoutMs = 60_000;
const loadTimeoutMs = 120_000;
const configTimeoutMs = 30_000;
const cancelWaitMs = 15_000;
const statusBudgetMs = 25_000;
const quotaTimeoutMs = 10_000;

export const signInMessage = "Sign in to GitHub Copilot: run `copilot` in a terminal and use /login.";
const lostSessionMessage = "GitHub Copilot lost this session. Send the message again to restart it.";

type RpcFailure = Partial<JsonRpcError> | undefined;

interface ConfigChoice {
  value?: unknown;
  name?: unknown;
  description?: unknown;
  options?: ConfigChoice[];
}

interface Choice extends ConfigChoice {
  value: string;
}

export interface ConfigOption {
  id?: string;
  name?: unknown;
  description?: unknown;
  type?: string;
  category?: string;
  currentValue?: unknown;
  options?: ConfigChoice[];
}

export type SessionOption = {
  id: string;
  label: string;
  description?: string;
} & (
  | { type: "boolean"; currentValue?: boolean }
  | { type: "select"; options: { id: string; label: string; description?: string }[]; currentValue?: string }
);

interface ToolLocation {
  path?: unknown;
}

interface ToolCall extends CopilotToolCall {
  title?: unknown;
  kind?: unknown;
  locations?: ToolLocation[];
}

interface SessionUpdate extends ToolCall {
  sessionUpdate?: string;
  messageId?: string;
  configOptions?: ConfigOption[];
  content?: unknown;
  _meta?: unknown;
  used?: unknown;
  size?: unknown;
}

interface SessionEvent extends CopilotSessionEvent {
  sessionId?: string;
}

interface PermissionOption {
  kind?: string;
  optionId?: string;
}

interface AcpParams {
  mode?: string;
  message?: string;
  requestedSchema?: unknown;
  sessionId?: string;
  update?: unknown;
  options?: PermissionOption[];
  toolCall?: unknown;
}

interface AcpHandlers {
  onNotification(method: string, params: AcpParams | undefined): void;
  onRequest(method: string, params: AcpParams | undefined): unknown;
}

interface ModelState {
  availableModels?: { modelId?: unknown; name?: unknown }[];
  currentModelId?: unknown;
}

interface SessionSetup {
  sessionId?: unknown;
  configOptions?: ConfigOption[];
  models?: unknown;
}

interface InitializeResult {
  protocolVersion?: number;
  _meta?: { steering?: { supported?: boolean } };
  agentInfo?: { version?: string };
  agentCapabilities?: {
    mcpCapabilities?: { http?: boolean };
    promptCapabilities?: { image?: boolean };
    loadSession?: boolean;
    sessionCapabilities?: { delete?: unknown };
  };
}

interface MessageDelta {
  text: string;
  subagent: boolean;
  task?: string;
}

interface Connection {
  rpc: JsonRpcProcess;
  init: InitializeResult;
  configOptions: ConfigOption[];
  loading: boolean;
  sessionId?: string;
  models?: ModelState;
  delta?: MessageDelta;
  instructed?: boolean;
}

type TurnEnd = { cancelled: true } | { closed: true };

type PromptOutcome = { result: unknown; error?: undefined } | { error: JsonRpcError; result?: undefined };

interface Turn {
  reply: string;
  progress: string[];
  nextMessage?: boolean;
  messageId?: string;
  tools: Map<string, ToolCall>;
  onText?(reply: string): void;
  onActivity?(label: string): void;
  signal: AbortSignal;
  end(outcome: TurnEnd): void;
  compacted?: boolean;
}

interface Probe {
  configOptions: ConfigOption[];
  sessionId?: string;
}

interface ProbedModel {
  id: string;
  name: string;
  isDefault?: boolean;
  options?: SessionOption[];
  efforts?: string[];
  defaultEffort?: string;
}

interface QuotaSnapshot {
  remainingPercentage?: number;
  isUnlimitedEntitlement?: boolean;
  entitlementRequests?: number;
  resetDate?: unknown;
}

interface QuotaResult {
  quotaSnapshots?: Record<string, QuotaSnapshot | undefined>;
}

export interface CopilotOverrides {
  cancelWaitMs?: number;
}

const record = <T extends object = Record<string, unknown>>(value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value) ? value as T : undefined;

function clip(text: string, length: number) {
  return text.length > length ? text.slice(0, length - 1) + "…" : text;
}

function firstLine(value: unknown) {
  if (typeof value !== "string") return;
  const line = value.split("\n").map((part) => part.trim()).find(Boolean);
  return line && clip(line, 120);
}

function commandText(input: unknown) {
  const command = record(input)?.command;
  if (typeof command === "string" && command.trim()) return command.trim();
  if (Array.isArray(command) && command.length && command.every((part) => typeof part === "string")) {
    return command.join(" ");
  }
}

function isAuthError(error: unknown) {
  return (error as RpcFailure)?.rpcCode === -32000 ||
    ((error as RpcFailure)?.code === "rpc_error" && signInPattern.test((error as RpcFailure)!.message ?? ""));
}

function isLostSession(error: JsonRpcError) {
  return error?.rpcCode === -32603 && [error.message, record(error.data)?.details].some((text) =>
    typeof text === "string" && lostSessionMarkers.some((marker) => text.includes(marker)));
}

/** ACP's stop reasons for a turn the agent ended without finishing, in T3 Code's words. */
function unfinishedMessage(stopReason: unknown) {
  switch (stopReason) {
    case "refusal": return "GitHub Copilot refused this request.";
    case "max_tokens": return "GitHub Copilot stopped because its reply reached the output token limit.";
    case "max_turn_requests": return "GitHub Copilot stopped because it reached its request limit for this turn.";
  }
}

export function permissionDisposition(permission: string, kind: string) {
  if (permission === "auto") return "ask";
  if (permission === "fullAccess" || readKinds.includes(kind)) return "allow";
  if (permission === "autoAcceptEdits" && editKinds.includes(kind)) return "allow";
  return "ask";
}

const selected = (optionId?: string) => optionId === undefined
  ? { outcome: { outcome: "cancelled" } }
  : { outcome: { outcome: "selected", optionId } };

function permissionOption(options: PermissionOption[], ...kinds: string[]) {
  for (const kind of kinds) {
    const option = options.find((entry) => entry?.kind === kind && typeof entry.optionId === "string");
    if (option) return option.optionId;
  }
}

function approvalTool(kind: unknown) {
  if (kind === "execute") return "bash";
  if (editKinds.includes(kind as string)) return "edit";
  return typeof kind === "string" && kind && kind !== "other" ? kind : "tool";
}

function approvalDetails(toolCall: ToolCall) {
  const title = typeof toolCall.title === "string" ? toolCall.title.trim() : "";
  let detail = commandText(toolCall.rawInput);
  if (detail === undefined && toolCall.rawInput !== undefined) {
    try { detail = JSON.stringify(toolCall.rawInput, null, 2); } catch { /* shown by its title */ }
  }
  if (detail === undefined && Array.isArray(toolCall.locations)) {
    detail = toolCall.locations.map((location) => location?.path).filter((path) => typeof path === "string").join("\n");
  }
  const parts = [...new Set([title, detail?.trim()].filter(Boolean))];
  return clip(parts.join("\n"), 4000);
}

function activityLabel(update: ToolCall) {
  return firstLine(update.title) ?? firstLine(commandText(update.rawInput));
}

// A tool call's fields as they arrive over tool_call and tool_call_update; a permission request may name only its id.
function mergeToolCall(known: ToolCall = {}, update: ToolCall = {}) {
  const next: Record<string, unknown> = { ...known };
  for (const key of ["toolCallId", "title", "kind", "rawInput", "locations"] as const) {
    if (update[key] !== undefined && update[key] !== null) next[key] = update[key];
  }
  return next as ToolCall;
}

const choices = (option?: ConfigOption) => (Array.isArray(option?.options) ? option.options : [])
  .flatMap((entry) => Array.isArray(entry?.options) ? entry.options : [entry])
  .filter((entry): entry is Choice => typeof entry?.value === "string");

const modelOption = (options?: ConfigOption[]) => (Array.isArray(options) ? options : []).find((option) =>
  option?.type === "select" && option.category === "model" && typeof option.id === "string" && option.id.trim());

// Copilot names its reasoning option reasoning_effort, in the thought_level category.
const effortOption = (options?: ConfigOption[]) => (Array.isArray(options) ? options : []).find((option) =>
  option?.type === "select" && (option.category === "thought_level" || option.category === "thinking"));

// T3 Code's ACP_EMPTY_OPTION_VALUE: the id an option's empty value takes, mapped back before it is set.
const emptyChoice = "_t3/empty";
const choiceID = (value: string) => value === "" ? emptyChoice : value;
const trimmed = <F extends string | undefined = undefined>(value: unknown, fallback?: F): string | F =>
  typeof value === "string" && value.trim() ? value.trim() : fallback as F;

/**
 * An ACP usage_update as T3 Code's ACP adapters read it: `used` tokens in the context, and `size`, the window, when
 * the agent gives one.
 */
export function copilotContextUsage(update?: SessionUpdate | null): ContextUsage | undefined {
  const usedTokens = tokenCount(update?.used);
  if (usedTokens === undefined) return undefined;
  const maxTokens = tokenCount(update!.size);
  return { usedTokens, ...(maxTokens! > 0 && { maxTokens }) };
}

/**
 * Copilot's model picker options. The thread's Permissions control owns the ACP permissions option.
 */
export function sessionOptions(configOptions?: ConfigOption[]) {
  const seen = new Set<string>();
  return (Array.isArray(configOptions) ? configOptions : []).flatMap((option): SessionOption[] => {
    const id = typeof option?.id === "string" && option.id === option.id.trim() ? option.id : "";
    if (!id || id === permissionConfigId || seen.has(id) ||
        ["model", "collaboration_mode"].includes(option.category!) || effortOption([option])) return [];
    const description = trimmed(option.description);
    const base = { id, label: trimmed(option.name, id), ...(description && { description }) };
    if (option.type === "boolean") {
      seen.add(id);
      return [{ ...base, type: "boolean", ...(typeof option.currentValue === "boolean" && { currentValue: option.currentValue }) }];
    }
    if (option.type !== "select") return [];
    const listed: { id: string; label: string; description?: string }[] = [];
    for (const { value, name, description: detail } of choices(option)) {
      const choice = choiceID(value);
      if (listed.some((entry) => entry.id === choice)) continue;
      listed.push({ id: choice, label: trimmed(name, choice), ...(trimmed(detail) && { description: trimmed(detail) }) });
    }
    if (!listed.length) return [];
    seen.add(id);
    const current = typeof option.currentValue === "string" ? choiceID(option.currentValue) : undefined;
    return [{ ...base, type: "select", options: listed, ...(listed.some((entry) => entry.id === current) && { currentValue: current }) }];
  });
}

function describeEfforts(option?: ConfigOption) {
  const offered = choices(option).map(({ value }) => value);
  const list = efforts.filter((effort) => offered.includes(effort));
  if (!list.length) return;
  return { efforts: list, ...(list.includes(option!.currentValue as string) && { defaultEffort: option!.currentValue }) };
}

// Copilot CLI refuses stdio MCP servers from a client, so HiveVibe Code's servers go over HTTP, as T3 Code's mcpOverHttp.
function mcpServers(init: InitializeResult | undefined, mcp?: McpServerEntry[]) {
  if (init?.agentCapabilities?.mcpCapabilities?.http !== true) return [];
  return (mcp ?? []).filter((server) => typeof server?.url === "string").map((server) => {
    const headers = Object.entries(record(server.headers) ?? {}).filter(([, value]) => typeof value === "string")
      .map(([name, value]) => ({ name, value }));
    return { type: "http", name: server.name || "hvc", url: server.url, headers };
  });
}

type Located = ReturnType<typeof locate>;

function locate(runtime: AgentRuntime, project?: string) {
  const env = runtime.env ?? process.env;
  const { binaryPath } = runtime;
  const { path, folders } = findAgent("copilot", { binaryPath, cwd: project, env, label: programLabel });
  const extra = runtime.home ? { COPILOT_HOME: runtime.home } : {};
  return { path, env: agentEnvironment({ env, folders, extra }), args: launchArguments(runtime.launchArgs) };
}

function startCopilot({ path, env, args }: Located, cwd: string, { onNotification, onRequest }: AcpHandlers,
  spawned?: (pid: number) => void) {
  const rpc = new JsonRpcProcess({ path, args: ["--acp", ...args], cwd, env, label, jsonrpc: true, onNotification, onRequest });
  const pid = rpc.start();
  if (pid) spawned?.(pid);
  return rpc;
}

async function initialize(rpc: JsonRpcProcess, timeoutMs: number, interactive = false) {
  const init = await rpc.call<InitializeResult | undefined>("initialize", {
    protocolVersion: 1,
    // No file system or terminal: Copilot reads, edits and runs commands itself.
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      ...(interactive && { elicitation: { form: {} } }),
      _meta: { [metaKey]: { events: sessionEvents, interactive } },
    },
    clientInfo: { name: "hvc", version: "1.0.0" },
  }, { timeoutMs });
  if (init?.protocolVersion !== 1) {
    throw new AgentError("protocol_error", "This GitHub Copilot CLI speaks an ACP version HiveVibe Code does not support.");
  }
  return init;
}

/** Runs one thread on GitHub Copilot. */
export async function open(options: AgentOpenOptions, overrides: Record<string, unknown> = {}): Promise<AgentSession> {
  const { cwd, model, effort, modelOptions = {}, permission, mcp, runtime = {}, host } = options;
  const cancelWait = (overrides.cancelWaitMs as number | undefined) ?? cancelWaitMs;
  let sessionId = !options.privateTurn && typeof options.session === "string" && options.session ? options.session : undefined;
  let conn: Connection | undefined;
  let opening: Connection | undefined;
  let connecting: Promise<void> | undefined;
  const lifetime = new AbortController();
  let restart = false;
  let closed = false;
  let closing: Promise<void> | undefined;
  let run: Turn | undefined;
  let approvals = Promise.resolve();
  let warnedManual = false;
  // T3 Code's resume fallback: Copilot could not load the saved session, so the new one gets the thread's history
  // from the worker with its first prompt.
  let lost = false;
  // A start that failed while the worker prepared the turn, which the turn then reports.
  let startFailure: RpcFailure;

  const session: AgentSession = {
    supportsImages: false, turn, freshSession, close, prepare,
    get lostSession() { return lost; },
  };
  // Copilot's own subagents (its task tool), each a child thread in hvc, as T3 Code's copilotAcp.ts routes them.
  const subagents = createCopilotSubagents(host, { activityLabel });

  function connect() {
    return connecting ??= openConnection().finally(() => { connecting = undefined; });
  }

  async function openConnection() {
    lifetime.signal.throwIfAborted();
    const previous = conn;
    conn = undefined;
    await disconnect(previous);
    lifetime.signal.throwIfAborted();
    const located = locate(runtime, cwd);
    if (options.privateTurn) {
      located.args.push("--available-tools=ask_user", "--no-ask-user", "--disable-builtin-mcps");
    } else if (options.readOnly) {
      located.args.push("--deny-tool=write");
    }
    const next = { configOptions: [], loading: false } as Partial<Connection> as Connection;
    next.rpc = startCopilot(located, cwd, {
      onNotification: (method, params) => notified(next, method, params),
      onRequest(method, params) {
        if (method === "session/request_permission") return requestPermission(next, params);
        if (method === "elicitation/create") return question(next, params);
      },
    }, options.spawned);
    opening = next;
    try {
      lifetime.signal.throwIfAborted();
      next.init = await initialize(next.rpc, startupTimeoutMs, !options.privateTurn);
      session.steer = next.init._meta?.steering?.supported && !options.privateTurn ? steer : undefined;
      session.supportsImages = next.init.agentCapabilities?.promptCapabilities?.image === true;
      const servers = mcpServers(next.init, options.privateTurn ? [] : mcp);
      const setup = (sessionId && await load(next, servers)) || await create(next, servers);
      if (Array.isArray(setup.configOptions)) next.configOptions = setup.configOptions;
      next.models = record<ModelState>(setup.models);
      await configure(next);
      await configurePermissions(next);
    } catch (error) {
      await disconnect(next);
      throw isAuthError(error) ? new AgentError("unauthenticated", signInMessage) : error;
    } finally {
      if (opening === next) opening = undefined;
    }
    if (closed) {
      await disconnect(next);
      return;
    }
    conn = next;
    restart = false;
  }

  async function load(next: Connection, servers: unknown[]) {
    if (next.init.agentCapabilities?.loadSession !== true) return reopenFailed();
    // Copilot replays the session's history while it loads; HiveVibe Code keeps its own.
    next.loading = true;
    next.sessionId = sessionId;
    try {
      const params = { sessionId, cwd, mcpServers: servers };
      const loaded = await next.rpc.call("session/load", params, { timeoutMs: loadTimeoutMs });
      return record<SessionSetup>(loaded) ?? {};
    } catch (error) {
      if (next.rpc.stopped || isAuthError(error)) throw error;
      next.sessionId = undefined;
      return reopenFailed();
    } finally {
      next.loading = false;
    }
  }

  function reopenFailed(): undefined {
    lost = true;
  }

  async function create(next: Connection, servers: unknown[]) {
    const params = { cwd, mcpServers: servers };
    const created = record<SessionSetup>(await next.rpc.call("session/new", params, { timeoutMs: startupTimeoutMs }));
    if (typeof created?.sessionId !== "string" || !created.sessionId) {
      throw new AgentError("protocol_error", "GitHub Copilot did not start a session.");
    }
    next.sessionId = sessionId = created.sessionId;
    if (!options.privateTurn) host.saveSession(sessionId);
    return created;
  }

  async function setOption(next: Connection, configId: string | undefined, value: unknown) {
    const result = await next.rpc.call<SessionSetup | undefined>("session/set_config_option", { sessionId: next.sessionId, configId, value },
      { timeoutMs: configTimeoutMs });
    if (Array.isArray(result?.configOptions)) next.configOptions = result.configOptions;
  }

  const permissionConfig = (next: Connection) => next.configOptions.find((option) => option?.id === permissionConfigId);

  async function setPermissionConfig(next: Connection, value: string) {
    try {
      await setOption(next, permissionConfigId, value);
    } catch (error) {
      if ((error as RpcFailure)?.rpcCode !== -32601 && (error as RpcFailure)?.rpcCode !== -32602) throw error;
    }
    return permissionConfig(next)?.currentValue === value;
  }

  async function configurePermissions(next: Connection) {
    const option = permissionConfig(next);
    const assisted = permission === "auto" && !options.readOnly && !options.privateTurn;
    if (assisted && choices(option).some(({ value }) => value === "auto") &&
        (option!.currentValue === "auto" || await setPermissionConfig(next, "auto"))) return;
    if (option && permissionConfig(next)?.currentValue !== "off" && !await setPermissionConfig(next, "off")) {
      throw new AgentError("permission_mode_unavailable", "GitHub Copilot could not switch this session to Manual permissions.");
    }
    if (assisted && !warnedManual) {
      warnedManual = true;
      host.notice?.("warning", "GitHub Copilot could not enable Assisted approval and is using Manual permissions.");
    }
  }

  // The model is set even when it looks current: session/new reports a built-in default, not the model Copilot runs
  // (github/copilot-cli#5363). Copilot's own mode stays at its default, Agent.
  async function configure(next: Connection) {
    const option = modelOption(next.configOptions);
    if (option) {
      if (choices(option).some(({ value }) => value === model)) await setOption(next, option.id, model);
      else unavailableModel();
    } else if (Array.isArray(next.models?.availableModels)) {
      if (next.models.availableModels.some((entry) => entry?.modelId === model)) {
        const params = { sessionId: next.sessionId, modelId: model };
        await next.rpc.call("session/set_model", params, { timeoutMs: configTimeoutMs });
      } else {
        unavailableModel();
      }
    }
    // Efforts differ by model; one the model does not list keeps Copilot's default.
    const level = effortOption(next.configOptions);
    if (effort && choices(level).some(({ value }) => value === effort)) {
      try {
        await setOption(next, level!.id, effort);
      } catch (error) {
        if ((error as RpcFailure)?.rpcCode !== -32602) throw error;
      }
    }
    // The other options chosen in the picker; one the session no longer offers keeps Copilot's value.
    for (const offered of sessionOptions(next.configOptions)) {
      const value = modelOptions[offered.id];
      const known = offered.type === "boolean" ? typeof value === "boolean"
        : offered.options.some((entry) => entry.id === value);
      if (!known || value === offered.currentValue) continue;
      try {
        await setOption(next, offered.id, value === emptyChoice ? "" : value);
      } catch (error) {
        if ((error as RpcFailure)?.rpcCode !== -32602) throw error;
      }
    }
  }

  function unavailableModel(): never {
    throw new AgentError("invalid_model", "Unsupported model for this GitHub Copilot session.");
  }

  function notified(next: Connection, method: string, params: AcpParams | undefined) {
    if (sessionEventMethods.includes(method)) return sessionEvent(next, record<SessionEvent>(params));
    if (method !== "session/update" || !next.sessionId || params?.sessionId !== next.sessionId) return;
    const update = record<SessionUpdate>(params.update);
    if (!update) return;
    if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
      next.configOptions = update.configOptions;
      return;
    }
    // ACP's usage_update: Copilot sends its session's current tokens and token limit, also while a session loads.
    if (update.sessionUpdate === "usage_update") {
      const usage = copilotContextUsage(update);
      if (conn === next && usage) host.contextUsage?.(usage);
      return;
    }
    const current = conn === next && !next.loading;
    const turn = current ? run : undefined;
    const agentId = record(record(update._meta)?.[metaKey])?.agentId;
    if (update.sessionUpdate === "agent_message_chunk") {
      const delta = next.delta;
      next.delta = undefined;
      const content = record(update.content);
      if (content?.type !== "text" || typeof content.text !== "string") return;
      // A subagent's text streams on the same session; it goes to its child thread, not into the reply.
      const named = delta?.text === content.text;
      if (agentId != null || (delta?.subagent && named)) {
        const task = subagents.taskOf(agentId) ?? (named ? delta.task : undefined);
        if (current && task) subagents.childText(task, content.text);
        return;
      }
      if (!turn) return;
      if (!content.text) return;
      if (turn.reply && (turn.nextMessage || (update.messageId && turn.messageId && turn.messageId !== update.messageId))) {
        turn.progress.push(turn.reply);
        turn.reply = "";
      }
      turn.nextMessage = false;
      turn.messageId = update.messageId ?? turn.messageId;
      turn.reply += content.text;
      turn.onText?.(turn.reply);
    } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      if (typeof update.toolCallId !== "string") return;
      if (!turn) return;
      const tool = mergeToolCall(turn.tools.get(update.toolCallId), update);
      turn.tools.set(update.toolCallId, tool);
      if (update.status === "completed" && editKinds.includes(String(tool.kind))) {
        const paths = (tool.locations ?? []).map((location) => location?.path);
        const input = record(tool.rawInput);
        for (const path of new Set([...paths, input?.path, input?.file_path])) {
          if (typeof path === "string") options.onFileChange?.(path);
        }
      }
      // A subagent's own tool call shows in its child thread.
      if (agentId != null) {
        const task = subagents.taskOf(agentId);
        if (current && task) subagents.childToolCall(task, update);
        return;
      }
      if (update.sessionUpdate === "tool_call") turn.nextMessage = true;
      subagents.toolCall({ ...tool, status: update.status, rawOutput: update.rawOutput });
      const activity = activityLabel(update);
      if (activity) turn.onActivity?.(activity);
    }
  }

  function sessionEvent(next: Connection, event: SessionEvent | undefined) {
    if (!event || !next.sessionId || event.sessionId !== next.sessionId) return;
    const data = record(event.data) ?? {};
    const subagent = event.agentId != null;
    if (event.type === "assistant.turn_start" && !subagent && conn === next && run) run.nextMessage = true;
    // Each chunk follows the delta that names its sender.
    if (event.type === "assistant.message_delta") {
      if (typeof data.deltaContent === "string") {
        const parent = typeof data.parentToolCallId === "string" ? data.parentToolCallId : undefined;
        next.delta = { text: data.deltaContent, subagent: subagent || parent !== undefined,
          task: parent ?? subagents.taskOf(event.agentId) };
      }
      return;
    }
    if (event.type === "session.compaction_complete" && !subagent) {
      next.instructed = false;
      // Copilot compacted on its own, which ACP has no update for. As T3 Code reads it, only one that succeeded and
      // was applied counts; older Copilots say so without `outcome`.
      if (conn === next && data.success === true && (data.outcome === undefined || data.outcome === "applied")) {
        if (run) run.compacted = true;
        host.contextCompaction?.();
      }
    }
    if (conn === next) subagents.sessionEvent(event);
  }

  async function question(next: Connection, params: AcpParams | undefined) {
    const turn = conn === next ? run : undefined;
    if (!turn || turn.signal.aborted || options.privateTurn || !params || params.sessionId !== next.sessionId ||
        params.mode !== "form") return { action: "cancel" };
    const schema = record(params.requestedSchema);
    const properties = record(schema?.properties);
    if (schema?.type !== "object" || !properties) return { action: "cancel" };
    const questions: Question[] = [];
    const fields: { key: string; choices: Map<string, string>; multi: boolean }[] = [];
    for (const [key, property] of Object.entries(properties)) {
      const field = record(property);
      const multi = field?.type === "array";
      if (!field || (!multi && field.type !== "string")) return { action: "cancel" };
      const item = multi ? record(field.items) : field;
      const choices = new Map<string, string>();
      for (const value of Array.isArray(item?.enum) ? item.enum : []) {
        if (typeof value === "string") choices.set(value, value);
      }
      const named = multi ? item?.anyOf : item?.oneOf;
      for (const choice of Array.isArray(named) ? named : []) {
        if (typeof choice?.const === "string") choices.set(trimmed(choice.title, choice.const), choice.const);
      }
      fields.push({ key, choices, multi });
      questions.push({
        header: trimmed(field.title, "GitHub Copilot"),
        prompt: trimmed(field.description) ?? trimmed(params.message) ?? trimmed(field.title, key),
        ...(choices.size && { options: [...choices.keys()].map((label) => ({ label })) }), multiSelect: multi,
      });
    }
    if (!questions.length) return { action: "cancel" };
    const answer = await host.ask(questions, turn.signal);
    if (run !== turn || turn.signal.aborted || answer.status !== "answered") {
      return { action: answer.status === "declined" ? "decline" : "cancel" };
    }
    const content = Object.create(null) as Record<string, string | string[]>;
    for (const [index, field] of fields.entries()) {
      const reply = answer.answers?.find(({ questionID }) => questionID === String(index + 1));
      if (!reply) return { action: "cancel" };
      const values = reply.selected ?? (reply.text ? [reply.text] : []);
      if (!values.length) return { action: "cancel" };
      const mapped = values.map((value) => field.choices.get(value) ?? value);
      content[field.key] = field.multi ? mapped : mapped[0]!;
    }
    return { action: "accept", content };
  }

  async function steer({ text, images = [], onAccepted }: SteerInput) {
    const turn = run;
    const active = conn;
    if (!active || !turn || turn.signal.aborted) return false;
    const prompt: Record<string, unknown>[] = [{ type: "text", text }];
    for (const image of images) prompt.push({ type: "image", data: image.data, mimeType: image.mimeType });
    let accepted = false;
    try {
      await active.rpc.call("_session/steering", { sessionId: active.sessionId, prompt }, {
        signal: turn.signal, timeoutMs: configTimeoutMs,
        onResult(result) {
          if (record(result)?.outcome !== "injected" || run !== turn || turn.signal.aborted) return;
          accepted = onAccepted?.([...turn.progress, turn.reply].filter(Boolean).join("\n\n")) !== false;
          if (accepted) {
            turn.reply = "";
            turn.progress = [];
            turn.messageId = undefined;
          }
        },
      });
    } catch { return false; }
    return accepted;
  }

  async function requestPermission(next: Connection, params: AcpParams | undefined) {
    const turn = conn === next ? run : undefined;
    const choices = Array.isArray(params?.options) ? params.options : [];
    const request = record<ToolCall>(params?.toolCall) ?? {};
    if (!turn || turn.signal.aborted || params?.sessionId !== next.sessionId) return selected(undefined);
    const toolCall = mergeToolCall(turn?.tools.get(request.toolCallId!), request);
    if (options.privateTurn || (options.readOnly && editKinds.includes(String(toolCall.kind)))) {
      return selected(permissionOption(choices, "reject_once"));
    }
    const disposition = permissionDisposition(options.readOnly ? "supervised" : permission, typeof toolCall.kind === "string" ? toolCall.kind : "other");
    if (disposition === "allow") return selected(permissionOption(choices, "allow_once", "allow_always"));
    const card: ApprovalRequest = { tool: approvalTool(toolCall.kind), details: approvalDetails(toolCall) };
    // HiveVibe Code shows one card at a time; Copilot may ask for parallel tools together.
    const asked = approvals.then(() => turn.signal.aborted || run !== turn ? false : host.approve(card));
    approvals = asked.then(() => {}, () => {});
    const approved = await asked.catch(() => false);
    if (turn.signal.aborted || run !== turn) return selected(undefined);
    return selected(approved
      ? permissionOption(choices, "allow_once", "allow_always")
      : permissionOption(choices, "reject_once"));
  }

  // Starts Copilot again before the worker puts the prompt together, so a session it could not load is known then.
  // Returns nothing when Copilot is already up.
  function prepare() {
    if (run || closed || (conn && !conn.rpc.stopped && !restart)) return undefined;
    return connect().catch((error) => { startFailure = error; });
  }

  async function turn({ text, context, images = [], onText, onActivity, signal }: TurnInput): Promise<TurnResult> {
    if (closed) return { text: "", error: "The GitHub Copilot session is closed." };
    signal = AbortSignal.any([lifetime.signal, signal]);
    if (run) return { text: "", error: "GitHub Copilot is still answering." };
    if (startFailure) {
      const error = startFailure;
      startFailure = undefined;
      return { text: "", error: error?.message || "GitHub Copilot could not start." };
    }
    if (!conn || conn.rpc.stopped || restart) {
      try {
        await connect();
      } catch (error) {
        return { text: "", error: (error as RpcFailure)?.message || "GitHub Copilot could not start." };
      }
    }
    if (signal.aborted || !conn) return { text: "" };
    if (run) return { text: "", error: "GitHub Copilot is still answering." };
    const active = conn;
    const ended = Promise.withResolvers<TurnEnd>();
    const state: Turn = { reply: "", progress: [], tools: new Map(), onText, onActivity, signal, end: ended.resolve };
    const prompt: Record<string, unknown>[] = [{ type: "text", text }];
    if (session.supportsImages) {
      for (const image of images ?? []) prompt.push({ type: "image", data: image.data, mimeType: image.mimeType });
    }
    // ACP has no system prompt for a client to add to, so what HiveVibe Code adds goes with the first prompt Copilot gets on
    // this connection and the first after a compaction, as T3 Code's ACP adapter sends its runtime instructions. A
    // slash command stays as Copilot reads it.
    if (!active.instructed && !text.trimStart().startsWith("/")) {
      prompt.push({ type: "text", text: withChatInstructions(options.instructions) });
      active.instructed = true;
    }
    if (context) prompt.push({ type: "text", text: context });
    run = state;
    // Foreground idle can precede a shell's completion and Copilot's follow-up (github/copilot-cli#5293).
    const answered = active.rpc.call("session/prompt", { sessionId: active.sessionId, prompt })
      .then((result): PromptOutcome => ({ result }), (error: JsonRpcError): PromptOutcome => ({ error }));
    lost = false;
    let cancelTimer: NodeJS.Timeout | undefined;
    const cancel = () => {
      void active.rpc.notify("session/cancel", { sessionId: active.sessionId }).catch(() => {});
      // Copilot ends the prompt as "cancelled"; T3 Code stops waiting for it after 15 seconds. A Copilot that never
      // confirmed may still be working, and what it says later would join the next turn, so its process ends here
      // and the next turn loads the session in a new one.
      cancelTimer = setTimeout(() => {
        state.end({ cancelled: true });
        restart = true;
        subagents.settleWorking("cancelled");
        void active.rpc.close();
      }, cancelWait);
    };
    state.signal.addEventListener("abort", cancel, { once: true });
    let outcome: PromptOutcome | TurnEnd;
    try {
      outcome = await Promise.race([answered, ended.promise]);
    } finally {
      state.signal.removeEventListener("abort", cancel);
      clearTimeout(cancelTimer);
      run = undefined;
    }

    const reply = { text: state.reply, ...(state.progress.length && { progress: state.progress.join("\n\n") }) };
    // Stopping or closing the turn keeps what Copilot said.
    if (state.signal.aborted || !("result" in outcome || "error" in outcome)) return reply;
    if (outcome.error) {
      if (isLostSession(outcome.error)) {
        restart = true;
        return { ...reply, error: lostSessionMessage };
      }
      if (isAuthError(outcome.error)) {
        restart = true;
        return { ...reply, error: signInMessage };
      }
      return { ...reply, error: outcome.error.message || "GitHub Copilot could not complete the request." };
    }
    const unfinished = unfinishedMessage(record(outcome.result)?.stopReason);
    if (unfinished) return { ...reply, error: unfinished };
    // T3 Code's ACP adapter after a /compact that completed: the session's usage is gone until Copilot reports it
    // again, and a compaction stands in its place.
    if (text.trim() === "/compact" && !images?.length) {
      active.instructed = false;
      if (!state.compacted) host.contextCompaction?.();
    }
    return reply;
  }

  // A fresh session (/clear, and scheduled tasks that run in one): the next turn reconnects on a new Copilot session
  // instead of loading this one.
  async function freshSession() {
    if (run || closed) return;
    sessionId = undefined;
    restart = true;
    lost = false;
    startFailure = undefined;
    host.contextUsage?.(undefined);
  }

  async function disconnect(connection?: Connection) {
    if (!connection) return;
    const { sessionId, rpc } = connection;
    if (options.privateTurn && sessionId && !rpc.stopped) {
      connection.sessionId = undefined;
      await rpc.call("session/delete", { sessionId }, { timeoutMs: 5000 }).catch(() => {});
    }
    await rpc.close();
  }

  function close() {
    if (closing) return closing;
    closed = true;
    options.signal?.removeEventListener("abort", abortSession);
    lifetime.abort();
    subagents.settleWorking("cancelled");
    run?.end({ closed: true });
    const current = conn;
    conn = undefined;
    closing = Promise.all([disconnect(current), disconnect(opening)]).then(() => {});
    return closing;
  }

  function abortSession() { void close(); }
  options.signal?.throwIfAborted();
  options.signal?.addEventListener("abort", abortSession, { once: true });
  try {
    await connect();
  } catch (error) {
    // Signing in happens outside hvc; each turn starts Copilot again and says so until then.
    if ((error as RpcFailure)?.code !== "unauthenticated") {
      await close();
      throw error;
    }
  }
  return session;
}

function quotaWindows(result?: QuotaResult) {
  if (!record(result?.quotaSnapshots)) return { error: "unavailable" };
  const windows: LimitWindow[] = [];
  for (const [key, id] of [["premium_interactions", "premium"], ["chat", "chat"]] as const) {
    const snapshot = result?.quotaSnapshots?.[key];
    const remaining = snapshot?.remainingPercentage;
    if (!snapshot || snapshot.isUnlimitedEntitlement === true || snapshot.entitlementRequests === -1 ||
        !Number.isFinite(remaining) || remaining! < 0 || remaining! > 100) continue;
    const reset = typeof snapshot.resetDate === "string" && Date.parse(snapshot.resetDate);
    windows.push({
      id, kind: "monthly", usedPercent: 100 - remaining!,
      ...((reset as number) > Date.now() && { resetsAt: new Date(reset as number).toISOString() }),
    });
  }
  return { windows };
}

function canReadQuota({ env, args }: Located) {
  const customProvider = env.COPILOT_PROVIDER_BASE_URL && !env.COPILOT_PROVIDERS_CONFIG;
  return !customProvider && !args.some((arg) => /^(?:--(?:prompt|interactive)(?:=|$)|-[pi])/.test(arg));
}

async function probeQuota({ path, env, args }: Located, cwd: string | undefined, timeoutMs: number) {
  const rpc = new JsonRpcProcess({
    path, args: [...args, "--headless", "--no-auto-update", "--stdio"], env, cwd: cwd || env.HOME || tmpdir(),
    label: programLabel, jsonrpc: true, contentLength: true,
  });
  const deadline = Date.now() + timeoutMs;
  const options = () => ({ timeoutMs: Math.max(1, deadline - Date.now()) });
  rpc.start();
  try {
    const connected = await rpc.call<{ ok?: boolean } | undefined>("connect", {}, options());
    if (connected?.ok !== true) return { error: "unavailable" };
    return quotaWindows(await rpc.call<QuotaResult>("account.getQuota", {}, options()));
  } catch (error) {
    if (/\bnot authenticated\b/i.test((error as Error).message)) return { error: "signed_out" };
    if (/\bbad credentials\b|\b(?:token|credentials?) (?:has |have )?expired\b/i.test((error as Error).message)) {
      return { error: "sign_in_again" };
    }
    return { error: "unavailable" };
  } finally {
    await rpc.close();
  }
}

export async function readLimits({ runtime = {}, cwd }: Partial<AgentStatusOptions> = {}): Promise<StatusInput> {
  try {
    const located = locate(runtime, cwd);
    if (!canReadQuota(located)) return { error: "unavailable" };
    return await probeQuota(located, cwd, quotaTimeoutMs);
  } catch {
    return { error: "unavailable" };
  }
}

/**
 * Whether Copilot is installed and signed in, and the models it offers with each model's efforts. Starts a session in
 * a fresh folder without sending a prompt, so it uses no quota.
 */
export async function status({ runtime = {}, cwd }: Partial<AgentStatusOptions> = {}): Promise<StatusInput> {
  const deadline = Date.now() + statusBudgetMs;
  const remaining = (cap: number) => Math.max(1, Math.min(cap, deadline - Date.now()));
  let located: Located;
  try {
    located = locate(runtime, cwd);
  } catch (error) {
    const missing = (error as RpcFailure)?.code === "not_installed" || (error as RpcFailure)?.code === "invalid_executable";
    return { installed: !missing, auth: "unknown", models: [], error: (error as RpcFailure)?.message || `${programLabel} was not found.` };
  }
  const version = programVersion(located.path, { env: located.env });
  const folder = mkdtempSync(join(tmpdir(), "hvc-copilot-"));
  const probe: Probe = { configOptions: [] };
  let rpc: JsonRpcProcess | undefined;
  let init: InitializeResult | undefined;
  try {
    rpc = startCopilot(located, folder, {
      onNotification(method, params) {
        const update = record<SessionUpdate>(params?.update);
        if (method === "session/update" && probe.sessionId && params!.sessionId === probe.sessionId &&
            update?.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
          probe.configOptions = update.configOptions;
        }
      },
      onRequest: (method) => method === "session/request_permission" ? selected(undefined) : undefined,
    });
    init = await initialize(rpc, remaining(startupTimeoutMs));
    let created: SessionSetup | undefined;
    try {
      const params = { cwd: folder, mcpServers: [] };
      created = record<SessionSetup>(await rpc.call("session/new", params, { timeoutMs: remaining(startupTimeoutMs) }));
    } catch (error) {
      if (!isAuthError(error)) throw error;
      return { installed: true, version, auth: "unauthenticated", models: [], error: signInMessage };
    }
    if (typeof created?.sessionId !== "string") {
      throw new AgentError("protocol_error", "GitHub Copilot did not start a session.");
    }
    probe.sessionId = created.sessionId;
    if (Array.isArray(created.configOptions)) probe.configOptions = created.configOptions;
    const models = await probeModels(rpc, probe, record<ModelState>(created.models), deadline);
    return {
      installed: true, version: version ?? init.agentInfo?.version, auth: "authenticated",
      supportsLimits: canReadQuota(located), models,
    };
  } catch (error) {
    return { installed: true, version, auth: "unknown", models: [], error: statusError(error) };
  } finally {
    if (probe.sessionId && init?.agentCapabilities?.sessionCapabilities?.delete != null && !rpc!.stopped) {
      await rpc!.call("session/delete", { sessionId: probe.sessionId }, { timeoutMs: 5000 }).catch(() => {});
    }
    await rpc?.close();
    rmSync(folder, { recursive: true, force: true });
  }
}

function statusError(error: unknown) {
  if ((error as RpcFailure)?.code === "timeout") return "GitHub Copilot did not answer in time.";
  if ((error as RpcFailure)?.code === "rpc_error") return `GitHub Copilot could not start a session: ${clip((error as Error).message, 200)}`;
  return (error as RpcFailure)?.message || "GitHub Copilot could not start.";
}

async function probeModels(rpc: JsonRpcProcess, probe: Probe, models: ModelState | undefined, deadline: number) {
  const option = modelOption(probe.configOptions);
  const listed = option
    ? choices(option).map(({ value, name }) => ({ id: value, name }))
    : (Array.isArray(models?.availableModels) ? models.availableModels : [])
      .map((entry) => ({ id: entry?.modelId, name: entry?.name }));
  const current = option ? option.currentValue : models?.currentModelId;
  // Every model offers the session's options, as T3 Code lists them for each of an ACP agent's models.
  const shared = sessionOptions(probe.configOptions);
  const result: ProbedModel[] = [];
  for (const { id, name } of listed) {
    // Copilot lists Auto twice.
    if (typeof id !== "string" || !id || result.some((entry) => entry.id === id)) continue;
    const shown = typeof name === "string" && name.trim() ? name.trim() : id;
    result.push({ id, name: shown, ...(id === current && { isDefault: true }), ...(shared.length && { options: shared }) });
  }
  if (!option) {
    const level = describeEfforts(effortOption(probe.configOptions));
    const entry = result.find(({ isDefault }) => isDefault);
    if (entry && level) Object.assign(entry, level);
    return result;
  }
  // Copilot lists efforts only for the session's current model, so the probe switches to each model, the current one
  // first, as a thread sets its model on a session that starts there.
  const order = [...result].sort((a, b) => Number(b.isDefault === true) - Number(a.isDefault === true));
  let switched = false;
  try {
    for (const entry of order) {
      if (deadline - Date.now() < 1000) break;
      try {
        const params = { sessionId: probe.sessionId, configId: option.id, value: entry.id };
        const timeoutMs = Math.min(5000, deadline - Date.now());
        const answer = await rpc.call<SessionSetup | undefined>("session/set_config_option", params, { timeoutMs });
        if (entry.id !== current) switched = true;
        const options = Array.isArray(answer?.configOptions) ? answer.configOptions : probe.configOptions;
        const level = describeEfforts(effortOption(options));
        if (level) Object.assign(entry, level);
        const own = sessionOptions(options);
        if (own.length) entry.options = own;
      } catch (error) {
        // A model Copilot refuses keeps no efforts; a Copilot that stopped answering ends the probe.
        if (rpc.stopped || (error as RpcFailure)?.code === "timeout") break;
      }
    }
  } finally {
    // Some agents save the chosen model as the user's default, so the probe puts it back, as T3 Code's does.
    if (switched && typeof current === "string" && !rpc.stopped) {
      await rpc.call("session/set_config_option", { sessionId: probe.sessionId, configId: option.id, value: current },
        { timeoutMs: 5000 }).catch(() => {});
    }
  }
  return result;
}
