import { spawn, spawnSync } from "node:child_process";
import type { ChildProcessByStdio } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import type { Readable } from "node:stream";
import { OpenCode } from "@opencode/client";
import { AgentError, agentEnvironment, findAgent, programVersion } from "./agent-exec.ts";
import { deniedAccessHelp } from "./agent-failure.ts";
import { chatInstructions } from "./chat-instructions.ts";
import { tokenCount } from "./context-usage.ts";
import { createSubagentRegistry } from "./provider-subagents.ts";
import { mentionRange, skillMentionPattern } from "./skill-mentions.ts";
import type {
  AgentCommand, AgentOpenOptions, AgentRuntime, AgentSession, AgentSkill, ForkBoundary, Mentions, Question,
  QuestionAnswer, QuestionResult, SteerInput, TurnImage, TurnInput, TurnResult
} from "./agent-adapter.ts";
import type { AgentStatusOptions, StatusInput, StatusOptionInput } from "./agent-status.ts";
import type { AgentTextOptions } from "./agent-text.ts";
import type { LimitWindow } from "./limit-windows.ts";
import type { DatabaseSync } from "node:sqlite";

// OpenCode 2 through its HTTP server (`opencode serve`), as T3 Code's OpenCode 2 adapter runs it: each thread's worker
// starts its own server on 127.0.0.1 with a password of its own, or attaches to the server at Settings › Providers ›
// Server URL. OpenCode reads, edits and runs commands itself; HiveVibe Code sets the session's permission rules by the
// thread's permission mode, answers what OpenCode asks with HiveVibe Code's approval and question cards, streams the reply
// from the server's event stream and hands OpenCode the thread's MCP servers.
//
// options.runtime reads { binaryPath?, serverUrl?, serverPassword?, env }, T3 Code's OpenCode settings: the server is
// started from the binary unless a server URL is set.

type Json = Record<string, unknown>;
type Timer = ReturnType<typeof setTimeout>;

/** What the OpenCode client throws, and what an AgentError of this module carries. */
interface OpenCodeError {
  _tag?: string;
  name?: string;
  message?: string;
  code?: string;
  reason?: string;
  service?: string;
  status?: unknown;
  cause?: { name?: string; status?: unknown };
}

interface ServerFailure extends AgentError {
  reason?: string;
  status?: number;
  databaseLocked?: boolean;
}

interface ModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

interface CatalogModel {
  providerID?: string;
  id?: string;
  name?: string;
  enabled?: boolean;
  variants?: ({ id?: string } | undefined)[];
  capabilities?: { input?: string[] };
  limit?: unknown;
}

interface Reasoning {
  efforts?: string[];
  defaultEffort?: string;
  options?: StatusOptionInput[];
}

interface StatusModel extends Reasoning {
  id: string;
  name: string;
  isDefault?: boolean;
}

interface PermissionRule {
  action: string;
  resource: string;
  effect: string;
}

interface SessionRulesInput {
  permission: string;
  agent: string;
  paths?: PermissionRule[];
  mcpNames?: string[];
}

interface FormOption {
  label?: unknown;
  value?: unknown;
  description?: unknown;
}

interface FormField {
  key: string;
  type?: string;
  title?: unknown;
  description?: unknown;
  url?: unknown;
  hidden?: boolean;
  when?: unknown[];
  options?: FormOption[];
}

interface Form {
  id?: string;
  sessionID?: string;
  fields?: FormField[];
}

type FormQuestions = { unsupported: string; questions?: undefined } | { questions: Question[]; unsupported?: undefined };

interface ToolContent {
  type?: string;
  text?: unknown;
}

interface Goal {
  objective?: unknown;
  status?: unknown;
  rounds?: number;
  reason?: unknown;
  [key: string]: unknown;
}

interface Located {
  path: string;
  env: NodeJS.ProcessEnv;
}

interface OpenCodeEvent {
  type: string;
  data?: unknown;
}

/** The payload of an OpenCode event or request; each kind of event fills in some of it. */
interface EventData {
  id?: string;
  sessionID?: string;
  parentID?: string;
  inboxID?: string;
  assistantMessageID?: string;
  ordinal?: number;
  form?: Form;
  goal?: unknown;
  item?: unknown;
  delta?: unknown;
  text?: unknown;
  name?: string;
  input?: unknown;
  metadata?: unknown;
  content?: ToolContent[];
  error?: unknown;
  tokens?: unknown;
  attempt?: unknown;
  action?: unknown;
  resources?: unknown[];
}

interface SkillInfo {
  id?: string;
  description?: unknown;
  path?: string;
}

interface SessionRecord {
  id?: string;
  agent?: string;
  model?: ModelRef;
  permissions?: PermissionRule[];
  location?: { directory?: string };
}

interface SessionInfo {
  agent?: string;
  model?: Partial<ModelRef>;
  rules?: PermissionRule[];
}

interface HistoryMessage {
  id?: string;
  type?: string;
  content?: ToolContent[];
  outcome?: string;
  error?: unknown;
}

interface Listed<T> {
  data?: T[];
  cursor?: { next?: unknown };
}

interface RequestOptions {
  signal?: AbortSignal;
  onActivity?: () => void;
}

interface Location {
  location?: { directory: string };
}

/** The part of OpenCode 2's client this module calls. */
interface OpenCodeClient {
  server: { info(options?: RequestOptions): Promise<{ version?: string } | undefined> };
  model: {
    list(input: unknown, options?: RequestOptions): Promise<Listed<CatalogModel> | undefined>;
    default(input: unknown, options?: RequestOptions): Promise<{ data?: unknown } | undefined>;
  };
  provider: { list(input: unknown, options?: RequestOptions): Promise<Listed<{ id?: string; name?: string }> | undefined> };
  skill: { list(input: unknown, options?: RequestOptions): Promise<Listed<SkillInfo> | undefined> };
  command: {
    list(input: unknown, options?: RequestOptions): Promise<Listed<{ name?: unknown; description?: unknown }> | undefined>;
  };
  agent: { list(input: unknown, options?: RequestOptions): Promise<Listed<{ id?: string; permissions?: PermissionRule[] }> | undefined> };
  session: {
    get(input: unknown, options?: RequestOptions): Promise<SessionRecord>;
    active(options?: RequestOptions): Promise<unknown>;
    create(input: unknown, options?: RequestOptions): Promise<SessionRecord>;
    fork(input: unknown, options?: RequestOptions): Promise<SessionRecord | undefined>;
    switchAgent(input: unknown, options?: RequestOptions): Promise<unknown>;
    switchModel(input: unknown, options?: RequestOptions): Promise<unknown>;
    update(input: unknown, options?: RequestOptions): Promise<unknown>;
    compact(input: unknown, options?: RequestOptions): Promise<unknown>;
    command(input: unknown, options?: RequestOptions): Promise<unknown>;
    prompt(input: unknown, options?: RequestOptions): Promise<unknown>;
    synthetic(input: unknown, options?: RequestOptions): Promise<unknown>;
    interrupt(input: unknown, options?: RequestOptions): Promise<unknown>;
    move(input: unknown, options?: RequestOptions): Promise<unknown>;
    remove(input: unknown, options?: RequestOptions): Promise<unknown>;
    form: {
      list(input: unknown, options?: RequestOptions): Promise<Form[]>;
      cancel(input: unknown, options?: RequestOptions): Promise<unknown>;
      reply(input: unknown, options?: RequestOptions): Promise<unknown>;
    };
    inbox: { cancel(input: unknown, options?: RequestOptions): Promise<unknown> };
  };
  permission: {
    list(input: unknown, options?: RequestOptions): Promise<EventData[]>;
    reply(input: unknown, options?: RequestOptions): Promise<unknown>;
  };
  message: { list(input: unknown, options?: RequestOptions): Promise<Listed<HistoryMessage> | undefined> };
  event: { subscribe(input: undefined, options?: RequestOptions): AsyncIterable<OpenCodeEvent> };
  rpc(definition: { id: string; methods: Record<string, unknown>; events: Record<string, unknown> }): object;
  experimental: {
    session: { instructions: { entry: { put(input: unknown, options?: RequestOptions): Promise<unknown> } } };
    mcp: {
      add(input: unknown, options?: RequestOptions): Promise<unknown>;
      remove(input: unknown, options?: RequestOptions): Promise<unknown>;
    };
    usage: { limits(input: unknown, options?: RequestOptions): Promise<{ data?: unknown } | undefined> };
  };
}

interface EventFollower {
  ready: Promise<void>;
  close(): void;
}

interface Server {
  client: OpenCodeClient;
  url: string;
  version: string;
  external: boolean;
  exited: Promise<unknown>;
  stop(): Promise<void>;
  events?: EventFollower;
  dead?: boolean;
}

interface StartedServer {
  url: string;
  exited: Promise<number | null>;
  stop(): Promise<void>;
}

/** What a turn waits for, and how it ends. */
interface Outcome {
  error?: string;
}

interface Turn {
  blocks: Map<string, string>;
  tools: Map<string | undefined, { name?: string; input: Json }>;
  steers: Map<string | undefined, string>;
  background: Set<string>;
  reports: Set<string | undefined>;
  asked: Set<string | undefined>;
  onText?: (reply: string) => void;
  onActivity?(label: string | undefined): void;
  signal: AbortSignal;
  done: boolean;
  held: boolean;
  sent: boolean;
  awaitingStart: boolean;
  busyAtSend: boolean;
  executions: number;
  retried: boolean;
  compacts: boolean;
  resolve: (outcome: Outcome) => void;
  promptID?: string;
  stopTimer?: Timer;
  lostTimer?: Timer;
}

interface UsageMeter {
  percent?: unknown;
  limited?: boolean;
  resetsAt?: unknown;
}

interface UsageBudgetModel {
  providerID?: string;
  modelID?: string;
  name?: string;
  spent: number;
}

interface UsageBudget {
  id?: string;
  limit: number;
  spent: number;
  shared?: boolean;
  scope?: string;
  per?: string;
  coverage?: string;
  resetsAt?: unknown;
  models?: UsageBudgetModel[];
}

interface UsageData {
  go?: Record<string, UsageMeter | undefined>;
  budgets?: UsageBudget[];
}

interface GenerationFailure {
  type?: string;
  status?: unknown;
}

interface LimitSlot extends Omit<LimitWindow, "kind"> {
  kind: string;
}

type LimitsReading = { windows?: LimitSlot[]; error?: string };

interface TextOutcome {
  cancelled?: boolean;
  late?: boolean;
  text?: string;
  error?: string;
}

interface GoalRpc {
  get(input: unknown, options?: unknown): Promise<unknown>;
}

const label = "OpenCode";
const programLabel = "OpenCode CLI";
const efforts = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
// OpenCode's name for a session without a variant, and the Reasoning option's choice for it.
const defaultVariant = "default";
const startupTimeoutMs = 30_000;
const infoTimeoutMs = 5_000;
const inventoryTimeoutMs = 5_000;
const catalogTimeoutMs = 10_000;
const pluginWaitMs = 120_000;
const requestTimeoutMs = 30_000;
const replyTimeoutMs = 10_000;
const interruptTimeoutMs = 10_000;
const streamTimeoutMs = 10_000;
const silenceMs = 60_000;
const lostStreamMs = 30_000;
const shellReportGraceMs = 5_000;
const textTimeoutMs = 180_000;

export const notInstalledMessage = "OpenCode CLI (`opencode`) is not installed or not on PATH.";
const stillStoppingMessage = "OpenCode is still stopping the previous turn. Send the message again in a moment.";
const lostSessionMessage = "The OpenCode session no longer exists. Send the message again to continue in a new session.";
const serverStoppedMessage = "The OpenCode server stopped. Send the message again to restart it.";
const declinedMessage = "The user declined this request.";
const dismissedMessage = "The user dismissed this question. Continue without an answer.";
const noModelsMessage = "OpenCode 2 is running, but it did not list any models yet.";
const catalogFailedMessage = "OpenCode could not load its model list.";

const record = <T extends object = Json>(value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value) ? value as T : undefined;
const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;
const clip = (value: string, length: number) => value.length > length ? value.slice(0, length - 1) + "…" : value;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const timeout = (ms: number) => ({ signal: AbortSignal.timeout(ms) });
const tagOf = (error: OpenCodeError | undefined) => error?._tag ?? error?.name;

function firstLine(value: unknown) {
  const line = typeof value === "string" ? value.split("\n").map((part) => part.trim()).find(Boolean) : undefined;
  return line && clip(line, 120);
}

/** -1, 0 or 1 for two versions such as 2.4.5, ignoring a prerelease. */
export function compareVersions(left: unknown, right: unknown) {
  const parts = (value: unknown) => String(value ?? "").split(/[-+]/)[0].split(".").map((part) => Number.parseInt(part, 10) || 0);
  const a = parts(left);
  const b = parts(right);
  for (let index = 0; index < 3; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference) return Math.sign(difference);
  }
  return 0;
}

const oldVersionMessage = (version: string) =>
  `HiveVibe Code needs OpenCode 2 or later, and OpenCode ${version} is installed. Update it with \`opencode upgrade\`.`;

/** T3 Code's readableProviderErrorMessage: OpenCode stores `<none>` when it cannot read the provider's answer. */
export function readableProviderErrorMessage(message: unknown, status?: unknown, body?: unknown) {
  const value = typeof message === "string" ? message.trim() : "";
  if (value && value.toLowerCase() !== "<none>") return value;
  const title = typeof body === "string"
    ? body.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]?.replace(/\s+/g, " ").trim() : undefined;
  if (title) return typeof status === "number" ? `${title} (HTTP ${status}).` : title;
  if (typeof status === "number") return `The model provider failed the request (HTTP ${status}).`;
  return value ? "The model provider failed the request and did not include an error message." : undefined;
}

// MARK: Models

/** `provider/model`, as OpenCode and T3 Code name a model. */
export function parseModel(model: unknown): ModelRef | undefined {
  const value = typeof model === "string" ? model.trim() : "";
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) return;
  return { providerID: value.slice(0, slash), id: value.slice(slash + 1) };
}

const modelID = (model: { providerID?: unknown; id?: unknown }) => `${model.providerID}/${model.id}`;
const effortOfVariant = (variant: string) => variant === "none" ? "off" : variant;
const variantOfEffort = (effort: string) => effort === "off" ? "none" : effort;
const variantsOf = (model: CatalogModel | undefined) => [...new Set((Array.isArray(model?.variants) ? model.variants : [])
  .map((variant) => variant?.id).filter((id) => typeof id === "string" && id))] as string[];

function titleCase(value: string) {
  return value.split(/[-_/]+/).filter(Boolean).map((part) => part[0].toUpperCase() + part.slice(1)).join(" ");
}

const variantLabel = (value: string) => value === "xhigh" ? "Extra High" : titleCase(value);

/** T3 Code's inferDefaultVariant: the variant OpenCode's providers run without one, where it is known. */
export function inferDefaultVariant(providerID: string, variants: string[]) {
  if (variants.length === 1) return variants[0];
  if (providerID === "anthropic" || providerID.startsWith("google")) return variants.includes("high") ? "high" : undefined;
  if (["openai", "opencode", "opencode-go"].includes(providerID)) {
    return variants.includes("medium") ? "medium" : variants.includes("high") ? "high" : undefined;
  }
}

/**
 * A model's variants as HiveVibe Code's efforts (`none` is Off), with T3 Code's inferred default. A model whose variants are
 * not all efforts, or whose default is unknown, gets T3 Code's Reasoning option instead, whose Default choice sends no
 * variant.
 */
export function modelReasoning(model: CatalogModel): Reasoning {
  const variants = variantsOf(model);
  if (!variants.length) return {};
  const inferred = inferDefaultVariant(String(model.providerID ?? ""), variants);
  const mapped = variants.map(effortOfVariant);
  if (inferred !== undefined && mapped.every((effort) => efforts.includes(effort))) {
    return { efforts: efforts.filter((effort) => mapped.includes(effort)), defaultEffort: effortOfVariant(inferred) };
  }
  const choices = variants.map((id) => ({ id, label: variantLabel(id) }));
  return {
    options: [{
      id: "variant", label: "Reasoning", type: "select",
      options: inferred === undefined ? [{ id: defaultVariant, label: "Default" }, ...choices] : choices,
      currentValue: inferred ?? defaultVariant,
    }],
  };
}

/** The variant a turn sends: the Reasoning option, else the effort, else the model's inferred default. */
export function chosenVariant(
  parsed: ModelRef, entry: CatalogModel | undefined, effort?: string, modelOptions: Record<string, unknown> = {}
) {
  if (!entry) return typeof effort === "string" && effort ? variantOfEffort(effort) : undefined;
  const variants = variantsOf(entry);
  const option = modelOptions.variant;
  if (typeof option === "string" && (option === defaultVariant || variants.includes(option))) {
    return option === defaultVariant ? undefined : option;
  }
  const fromEffort = typeof effort === "string" ? variantOfEffort(effort) : undefined;
  if (fromEffort && variants.includes(fromEffort)) return fromEffort;
  return inferDefaultVariant(parsed.providerID, variants);
}

const sameModel = (left: Partial<ModelRef> | undefined, right: Partial<ModelRef> | undefined) => left?.providerID === right?.providerID && left?.id === right?.id &&
  (left?.variant ?? defaultVariant) === (right?.variant ?? defaultVariant);

/** The catalog as the status check lists it: `provider/model` ids, named with their provider unless it is OpenCode's. */
export function statusModels(
  models: CatalogModel[] | undefined, providerNames: Map<string | undefined, string | undefined> = new Map(), defaultModel?: string
) {
  const seen = new Set<string>();
  return (Array.isArray(models) ? models : []).flatMap((model): StatusModel[] => {
    if (typeof model?.id !== "string" || typeof model.providerID !== "string" || model.enabled === false) return [];
    const id = modelID(model);
    if (seen.has(id)) return [];
    seen.add(id);
    const provider = text(providerNames.get(model.providerID)) ?? model.providerID;
    const base = text(model.name) ?? model.id;
    const name = provider.toLowerCase() === "opencode" ? base : `${base} · ${provider}`;
    return [{ id, name, ...modelReasoning(model), ...(id === defaultModel && { isDefault: true }) }];
  }).sort((a, b) => a.name.localeCompare(b.name));
}

const catalogFingerprint = (models: CatalogModel[]) => models.map((model) =>
  JSON.stringify([model.providerID, model.id, model.name, variantsOf(model).sort()])).sort().join("\n");

const pluginsStarting = (error: OpenCodeError) => tagOf(error) === "ServiceUnavailableError" && error?.service === "plugin";

/**
 * The location's models, as T3 Code settles OpenCode 2's catalog: a cold location lists none or a part, so two agreeing
 * non-empty reads 250 ms apart end it, and plugins still starting are waited for.
 */
async function readCatalog(client: OpenCodeClient, location: unknown, { timeoutMs = catalogTimeoutMs } = {}) {
  const deadline = Date.now() + timeoutMs;
  const pluginDeadline = Date.now() + pluginWaitMs;
  let previous: string | undefined;
  let last: CatalogModel[] = [];
  for (;;) {
    let models: CatalogModel[];
    try {
      const listed = await client.model.list(location, timeout(Math.max(1000, deadline - Date.now())));
      models = Array.isArray(listed?.data) ? listed.data : [];
    } catch (error) {
      if (pluginsStarting(error as OpenCodeError) && Date.now() < pluginDeadline) {
        await sleep(500);
        continue;
      }
      throw error;
    }
    const fingerprint = models.length ? catalogFingerprint(models) : undefined;
    if (fingerprint && fingerprint === previous) return models;
    previous = fingerprint;
    last = models;
    if (Date.now() + 250 >= deadline) return last;
    await sleep(250);
  }
}

async function providerNames(client: OpenCodeClient, location: unknown) {
  try {
    const listed = await client.provider.list(location, timeout(3000));
    return new Map((listed?.data ?? []).map((provider) => [provider?.id, provider?.name]));
  } catch {
    return new Map();
  }
}

async function defaultModelOf(client: OpenCodeClient, location: unknown) {
  try {
    const found = record<CatalogModel>((await client.model.default(location, timeout(inventoryTimeoutMs)))?.data);
    return found && typeof found.providerID === "string" && typeof found.id === "string" ? modelID(found) : undefined;
  } catch {
    // The picker falls back to its own default.
  }
}

// MARK: Permissions, questions and output

const rule = (action: string, effect: string): PermissionRule => ({ action, resource: "*", effect });

/** An agent's own allowed paths for edits and outside folders, such as the plan agent's plan folder. */
export const agentPaths = (rules: PermissionRule[] | undefined) => (Array.isArray(rules) ? rules : []).filter((entry) => entry?.effect === "allow" &&
  entry.resource !== "*" && (entry.action === "edit" || entry.action === "external_directory"))
  .map(({ action, resource, effect }) => ({ action, resource, effect }));

/**
 * T3 Code's sessionRules for a runtime mode: Full access allows everything; otherwise OpenCode asks before commands,
 * edits (allowed under Auto-accept edits) and folders outside the project. Plan denies edits, the agent's own paths
 * stay allowed, and only this thread's HiveVibe Code tools (its servers `mcpNames`) are allowed among HiveVibe Code's.
 */
export function sessionRules({ permission, agent, paths = [], mcpNames = [] }: SessionRulesInput) {
  const plan = agent === "plan";
  const full = permission === "fullAccess";
  const rules = full ? [rule("*", "allow")] : [
    rule("shell", "ask"),
    rule("edit", permission === "autoAcceptEdits" ? "allow" : "ask"),
    rule("external_directory", "ask"),
  ];
  if (plan) rules.push(rule("edit", "deny"));
  if (!full || plan) rules.push(...paths);
  if (mcpNames.length) {
    rules.push({ action: "hvc-*", resource: "*", effect: "deny" },
      ...mcpNames.map((name) => ({ action: `${name}_*`, resource: "*", effect: "allow" })));
  }
  return rules;
}

const sameRules = (left: PermissionRule[] | undefined, right: PermissionRule[]) => Array.isArray(left) && left.length === right.length && left.every((entry, index) =>
  entry?.action === right[index].action && entry?.resource === right[index].resource && entry?.effect === right[index].effect);

const declinedNote = (action: string, resources: unknown[]) => `The user declined the ${action} request` +
  `${resources.length ? ` (${resources.join(", ")})` : ""}. Do not retry it; continue without it or ask the user how to proceed.`;

const optionLabel = (option: FormOption | undefined) => text(option?.label) ?? text(option?.value) ?? "Option";

/**
 * T3 Code's formQuestions as HiveVibe Code's question card: string and multiselect fields, each with its title, description
 * and choices. Links, other value types, hidden fields and fields that depend on another cannot show.
 */
export function formQuestions(form: Form | undefined): FormQuestions {
  const fields = Array.isArray(form?.fields) ? form.fields : [];
  const questions: Question[] = [];
  for (const [index, field] of fields.entries()) {
    if (field?.type === "external") return { unsupported: "a link to open" };
    if (field?.type !== "string" && field?.type !== "multiselect") return { unsupported: `a ${field?.type ?? "custom"} value` };
    if (field.hidden === true) return { unsupported: "a hidden field" };
    if (Array.isArray(field.when) && field.when.length) return { unsupported: "a field that depends on another" };
    const header = clip(text(field.title) ?? `Question ${index + 1}`, 120);
    const options = (Array.isArray(field.options) ? field.options : []).slice(0, 9).map((option) => ({
      label: clip(optionLabel(option), 160),
      ...(text(option?.description) && { description: clip(text(option.description) as string, 500) }),
    }));
    const prompt = clip(text(field.description) ?? header, 4000);
    questions.push({ header, prompt, options, multiSelect: field.type === "multiselect" });
  }
  return { questions };
}

/** The card's answers as OpenCode's form answer: a multiselect takes its values, a string field the values joined. */
export function formAnswer(form: Form | undefined, answers: QuestionAnswer[] = []) {
  const answer: Record<string, unknown> = {};
  for (const [index, field] of (form?.fields ?? []).entries()) {
    const reply = answers.find((entry) => entry?.questionID === String(index + 1));
    const options = Array.isArray(field.options) ? field.options : [];
    const valueOf = (label: string) => options.find((option) => clip(optionLabel(option), 160) === label)?.value ?? label;
    const values = (Array.isArray(reply?.selected) ? reply.selected.map(valueOf)
      : typeof reply?.text === "string" ? [valueOf(reply.text)] : [])
      .filter((value) => typeof value === "string" && value.trim());
    if (field.type === "multiselect" && (Array.isArray(reply?.selected) || values.length)) answer[field.key] = values;
    else if (values.length) answer[field.key] = values.join(", ");
  }
  return answer;
}

const toolText = (content: ToolContent[] | undefined) => (Array.isArray(content) ? content : [])
  .flatMap((part) => part?.type === "text" && typeof part.text === "string" && part.text ? [part.text] : []).join("\n");

/** A subagent's report without OpenCode's `<subagent>` wrapper. */
export const subagentOutput = (value: string) => /^<subagent\b[^>]*>\n?([\s\S]*?)\n?<\/subagent>$/.exec(value.trim())?.[1] ?? value;

const reportStatus = (state: unknown) => state === "error" ? "failed" : state === "cancelled" ? "cancelled" : "completed";

/** A short line for what a tool does: its command, file, pattern or address, else its name. */
export function activityLabel(name: unknown, input: unknown) {
  const fields = record(input) ?? {};
  for (const key of ["command", "cmd", "filePath", "path", "file", "pattern", "query", "url", "description"]) {
    const line = firstLine(fields[key]);
    if (line) return line;
  }
  return typeof name === "string" && name ? name : undefined;
}

const commandOf = (value: string) => {
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(value.trim());
  return match ? { name: match[1], text: match[2] ?? "" } : undefined;
};

/** `/goal` alone or `/goal edit…` shows the goal; pause and clear may find none. */
function goalCommand(command: { name: string; text: string } | undefined) {
  if (command?.name !== "goal") return;
  const word = command.text.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  if (!word || word === "edit") return "show";
  return ["pause", "clear"].includes(word) ? "quiet" : "run";
}

function goalText(goal: Goal) {
  if (!record(goal) || typeof goal.objective !== "string") return "No goal is set.";
  const status = typeof goal.status === "string" ? goal.status : "active";
  const rounds = Number.isFinite(goal.rounds) ? `, ${goal.rounds} ${goal.rounds === 1 ? "round" : "rounds"}` : "";
  const reason = text(goal.reason) ? `\n\n${text(goal.reason)}` : "";
  return `Goal (${status}${rounds}): ${goal.objective}${reason}`;
}

const imageName = (image: TurnImage, index: number) => `image-${index + 1}.${image.mimeType === "image/jpeg" ? "jpg" : "png"}`;
const promptFiles = (images: TurnImage[] | undefined) => (images ?? []).map((image, index) => ({
  uri: `data:${image.mimeType};base64,${image.data}`, name: imageName(image, index),
}));

function mentionedSkills(prompt: string, mentions: Mentions | undefined, known: Set<string>) {
  const { from, to } = mentionRange(mentions, prompt);
  const names: string[] = [];
  for (const match of prompt.slice(from, to).matchAll(skillMentionPattern)) {
    if (!names.includes(match[2])) names.push(match[2]);
  }
  return { names, known: names.filter((name) => known.has(name)) };
}

// MARK: Server

const ledgerFolder = () => join(tmpdir(), "hvc-opencode-servers");
const serverArgs = ["serve", "--hostname=127.0.0.1", "--port=0"];

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as OpenCodeError | undefined)?.code === "EPERM";
  }
};

/**
 * T3 Code's OpenCodeServerLedger, in short: each server this process starts is written down, and a server whose owner
 * died without stopping it (the app force-quit) is stopped the next time one starts.
 */
function reapOrphans() {
  let names: string[];
  try { names = readdirSync(ledgerFolder()); } catch { return; }
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    const path = join(ledgerFolder(), name);
    let entry: { pid: number; owner: number };
    try { entry = JSON.parse(readFileSync(path, "utf8")); } catch { continue; }
    if (!Number.isInteger(entry?.pid) || !Number.isInteger(entry?.owner) || alive(entry.owner)) continue;
    if (alive(entry.pid)) {
      const args = spawnSync("ps", ["-ww", "-o", "args=", "-p", String(entry.pid)], {
        encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, timeout: 2000,
      }).stdout ?? "";
      if (!serverArgs.every((arg) => args.includes(arg))) continue;
      try { process.kill(-entry.pid, "SIGTERM"); } catch { /* it has exited */ }
      setTimeout(() => {
        try { process.kill(-entry.pid, "SIGKILL"); } catch { /* it has exited */ }
      }, 1000).unref();
    }
    try { unlinkSync(path); } catch { /* another process reaped it */ }
  }
}

function track(pid: number) {
  try {
    mkdirSync(ledgerFolder(), { recursive: true, mode: 0o700 });
    writeFileSync(join(ledgerFolder(), `${pid}.json`), JSON.stringify({ pid, owner: process.pid, startedAt: Date.now() }),
      { mode: 0o600 });
  } catch { /* the server still stops with this process */ }
}

function untrack(pid: number) {
  try { unlinkSync(join(ledgerFolder(), `${pid}.json`)); } catch { /* not written */ }
}

function makeClient(url: string, password?: string): OpenCodeClient {
  const authorization = `Basic ${Buffer.from(`opencode:${password ?? ""}`, "utf8").toString("base64")}`;
  return OpenCode.make({ baseUrl: url, headers: { Authorization: authorization } });
}

/** T3 Code's describeInfoFailure: only the server's info proves it is OpenCode 2, and failures name no credentials. */
function infoFailure(error: OpenCodeError | undefined) {
  if (tagOf(error) === "UnauthorizedError") return "The OpenCode server rejected the server password.";
  if (error?.name === "ClientError") {
    if (error.reason === "Transport") {
      return error.cause?.name === "TimeoutError"
        ? "Timed out waiting for the OpenCode server." : "Could not reach the OpenCode server.";
    }
    const status = Number(error.cause?.status);
    if (error.reason === "UnexpectedStatus" && status === 401) return "The OpenCode server rejected the server password.";
    if (error.reason === "UnexpectedStatus" && Number.isInteger(status)) return `The OpenCode server returned HTTP ${status}.`;
  }
  return "The server is not an OpenCode 2 server.";
}

async function verifyServer(client: OpenCodeClient) {
  let info: { version?: string } | undefined;
  try {
    info = await client.server.info(timeout(infoTimeoutMs));
  } catch (error) {
    const failure: ServerFailure = new AgentError(
      tagOf(error as OpenCodeError) === "UnauthorizedError" ? "unauthenticated" : "unavailable", infoFailure(error as OpenCodeError));
    failure.reason = (error as OpenCodeError)?.reason;
    failure.status = Number((error as OpenCodeError)?.cause?.status) || undefined;
    throw failure;
  }
  if (typeof info?.version !== "string" || !info.version) {
    throw new AgentError("protocol_error", "The server is not an OpenCode 2 server.");
  }
  return info.version;
}

function locate(runtime: AgentRuntime, cwd: string | undefined): Located {
  const env = runtime.env ?? process.env;
  let found: ReturnType<typeof findAgent>;
  try {
    found = findAgent("opencode", { binaryPath: runtime.binaryPath, cwd, env, label: programLabel });
  } catch (error) {
    throw (error as OpenCodeError)?.code === "not_installed" ? new AgentError("not_installed", notInstalledMessage) : error;
  }
  return { path: found.path, env: agentEnvironment({ env, folders: found.folders }) };
}

const tail = (output: string) => {
  const lines = output.trim().split("\n").filter(Boolean).slice(-3).join("\n");
  return lines ? `\n${clip(lines, 600)}` : "";
};

function startServerAttempt({ path, env }: Located, cwd: string | undefined) {
  reapOrphans();
  return new Promise<StartedServer>((resolve, reject) => {
    let child: ChildProcessByStdio<null, Readable, Readable>;
    try {
      child = spawn(path, serverArgs, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      reject(new AgentError("unavailable", "Could not start the OpenCode server."));
      return;
    }
    let stdout = "";
    let stderr = "";
    let ready = false;
    const signal = (name: NodeJS.Signals) => {
      if (!child.pid) return;
      try { process.kill(-child.pid, name); } catch { /* the group has exited */ }
    };
    const killOnExit = () => signal("SIGKILL");
    process.once("exit", killOnExit);
    if (child.pid) track(child.pid);
    const exited = new Promise<number | null>((done) => child.once("close", (code) => {
      process.removeListener("exit", killOnExit);
      if (child.pid) untrack(child.pid);
      done(code);
    }));
    async function stop() {
      signal("SIGTERM");
      const force = setTimeout(() => signal("SIGKILL"), 1000);
      await exited;
      clearTimeout(force);
    }
    const timer = setTimeout(() => {
      if (ready) return;
      void stop();
      reject(new AgentError("timeout", "Timed out waiting for the OpenCode server to start."));
    }, startupTimeoutMs);
    // The pipes keep draining after startup so the server never blocks on its own output.
    child.stdout.on("data", (chunk) => {
      if (ready) return;
      stdout = (stdout + chunk).slice(-16_384);
      const match = stdout.match(/server listening on\s+(https?:\/\/[^\s]+)/i);
      if (!match) return;
      ready = true;
      clearTimeout(timer);
      resolve({ url: match[1], exited, stop });
    });
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-16_384); });
    child.once("error", () => {
      if (ready) return;
      clearTimeout(timer);
      reject(new AgentError("unavailable", "Could not start the OpenCode server."));
    });
    void exited.then((code) => {
      if (ready) return;
      clearTimeout(timer);
      const help = deniedAccessHelp(stderr || stdout);
      const error: ServerFailure = new AgentError("unavailable", `OpenCode server exited before startup completed (code: ` +
        `${code ?? "unknown"}).${tail(stderr || stdout)}${help && "\n" + help}`);
      error.databaseLocked = /SQLITE_BUSY|database is locked/i.test(stderr);
      reject(error);
    });
  });
}

/**
 * Starts `opencode serve` on a free port of 127.0.0.1 with a password of its own, as T3 Code's OpenCode 2 server owner
 * does, retrying when OpenCode's database is busy with another process.
 */
async function startServer(located: Located, cwd: string | undefined): Promise<Server> {
  const password = randomBytes(32).toString("base64url");
  const { OPENCODE_SERVER_PASSWORD: _inherited, ...env } = located.env;
  const launch = {
    ...located,
    env: {
      ...env, OPENCODE_PASSWORD: password, OPENCODE_SERVER_PASSWORD: password,
      OPENCODE_CONFIG_CONTENT: env.OPENCODE_CONFIG_CONTENT ?? "{}",
    },
  };
  let started: StartedServer;
  for (let attempt = 1; ; attempt += 1) {
    try {
      started = await startServerAttempt(launch, cwd);
      break;
    } catch (error) {
      if (!(error as ServerFailure)?.databaseLocked || attempt >= 3) throw error;
      await sleep(250);
    }
  }
  const client = makeClient(started.url, password);
  try {
    const version = await verifyServer(client);
    return { client, url: started.url, version, external: false, exited: started.exited, stop: started.stop };
  } catch (error) {
    await started.stop();
    throw error;
  }
}

function serverAddress(serverUrl: string | undefined) {
  let url: URL | undefined;
  try { url = new URL(serverUrl as string); } catch { /* reported below */ }
  if (!url || !["http:", "https:"].includes(url.protocol)) {
    throw new AgentError("invalid_server_url", "The OpenCode server URL must start with http:// or https://.");
  }
  return url.href;
}

async function attachServer(runtime: AgentRuntime): Promise<Server> {
  const url = serverAddress(runtime.serverUrl);
  const client = makeClient(url, runtime.serverPassword);
  const version = await verifyServer(client);
  return { client, url, version, external: true, exited: new Promise(() => {}), stop: async () => {} };
}

/** The configured server, else one started from the binary; an OpenCode before 2 is refused. */
async function connectServer(runtime: AgentRuntime, cwd: string | undefined) {
  if (text(runtime.serverUrl)) return attachServer(runtime);
  const located = locate(runtime, cwd);
  const version = programVersion(located.path, { env: located.env });
  if (version && compareVersions(version, "2.0.0") < 0) throw new AgentError("unsupported_version", oldVersionMessage(version));
  return startServer(located, cwd);
}

const loopback = (url: string) => {
  try {
    return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname);
  } catch {
    return false;
  }
};

/**
 * The server's event stream, reconnecting as T3 Code's adapter does. `ready` settles at the server's first
 * `server.connected`; onRestored follows a reconnection, when events may have been missed.
 */
function followEvents(
  server: Server, onEvent: (event: OpenCodeEvent) => void,
  { onLost, onRestored }: { onLost?: () => void; onRestored?: () => void } = {}
): EventFollower {
  let closed = false;
  let controller!: AbortController;
  let connected!: () => void;
  let failed!: (reason: unknown) => void;
  let wasConnected = false;
  const ready = new Promise<void>((resolve, reject) => {
    connected = resolve;
    failed = reject;
  });
  void (async () => {
    let delay = 250;
    while (!closed && !server.dead) {
      controller = new AbortController();
      let timer: Timer | undefined;
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => controller.abort(), silenceMs);
      };
      arm();
      try {
        for await (const event of server.client.event.subscribe(undefined, { signal: controller.signal, onActivity: arm })) {
          if (event?.type === "server.connected") {
            delay = 250;
            connected();
            if (wasConnected) onRestored?.();
            wasConnected = true;
            continue;
          }
          try { onEvent(event); } catch { /* one event does not stop the stream */ }
        }
      } catch (error) {
        if (tagOf(error as OpenCodeError) === "UnauthorizedError") failed(new AgentError("unauthenticated", infoFailure(error as OpenCodeError)));
      }
      clearTimeout(timer);
      if (closed || server.dead) break;
      if (wasConnected) onLost?.();
      await sleep(delay);
      delay = Math.min(delay * 2, 5000);
    }
  })();
  let timer: Timer;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new AgentError("timeout", "OpenCode did not open its event stream.")), streamTimeoutMs);
  });
  return {
    ready: Promise.race([ready, late]).finally(() => clearTimeout(timer)),
    close() {
      closed = true;
      controller?.abort();
    },
  };
}

// MARK: Session

/** Runs one thread on OpenCode. */
export async function open(options: AgentOpenOptions): Promise<AgentSession> {
  const { cwd, model, effort, modelOptions = {}, permission, interactionMode, mcp, runtime = {}, host } = options;
  const parsed = parseModel(model) as ModelRef;
  if (!parsed) throw new AgentError("invalid_model", `OpenCode model '${model}' must use the provider/model format.`);
  const location = { directory: cwd };
  // A shared OpenCode server holds every thread's tools. For example, `hvc_threads` becomes `hvc-<id>-threads`.
  const mcpPrefix = `hvc-${randomBytes(4).toString("hex")}`;
  const servers = (mcp ?? []).filter((server) => typeof server?.url === "string")
    .map((server) => ({ ...server, as: `${mcpPrefix}-${server.name.replace(/^hvc_/, "")}` }));
  let sessionID = typeof options.session === "string" && options.session ? options.session : undefined;
  let conn: Server | undefined;
  let connecting: Server | undefined;
  let closed = false;
  let run: Turn | undefined;
  let stopping = false;
  // The session as OpenCode has it: its agent, model and permission rules.
  let info: SessionInfo | undefined;
  let catalog = new Map<string, CatalogModel>();
  let catalogRead: Promise<void> | undefined;
  let catalogStale = false;
  let paths = new Map<string | undefined, PermissionRule[]>();
  let goal: Goal | null = null;
  let mcpAdded: Server | undefined;
  // The session that has HiveVibe Code's instruction entry.
  let instructed: string | undefined;
  let rootBusy = false;
  let approvals = Promise.resolve();
  let questions = Promise.resolve();
  // T3 Code's resume fallback: OpenCode no longer has the saved session, so the new one gets the thread's history
  // from the worker with its first prompt.
  let sessionLost = false;
  // A start that failed while the worker prepared the turn, which the turn then reports.
  let startFailure: OpenCodeError | undefined;
  // Child sessions of subagents, each with the subagent's tool call id.
  const children = new Map<string, string | undefined>();
  const childTools = new Map<string, Map<string | undefined, string | undefined>>();
  const subagentCalls = new Set<string | undefined>();
  const subagents = createSubagentRegistry(host, { stoppable: true });

  const session: AgentSession & { skills: AgentSkill[]; commands: AgentCommand[] } = {
    supportsImages: false, skills: [], commands: [], turn, steer, compacts, stopSubagent, freshSession, close, fork,
    prepare: prepareTurn,
    get lostSession() { return sessionLost; },
  };
  const goalsSupported = () => compareVersions(conn?.version, "2.2.5") >= 0;
  const mcpWanted = (server: Server | undefined): server is Server => servers.length > 0 && (!server?.external || loopback(server.url));

  async function connect() {
    const previous = conn;
    conn = undefined;
    mcpAdded = undefined;
    if (previous) await stopServer(previous);
    const next = await connectServer(runtime, cwd);
    connecting = next;
    next.events = followEvents(next, (event) => received(next, event), {
      onLost: () => lost(next),
      onRestored: () => void restored(next),
    });
    try {
      await next.events.ready;
      await loadInventory(next);
      if (sessionID) await reopen(next);
    } catch (error) {
      await stopServer(next);
      throw error;
    } finally {
      if (connecting === next) connecting = undefined;
    }
    if (closed) {
      await stopServer(next);
      return;
    }
    conn = next;
    void next.exited.then(() => {
      next.dead = true;
      next.events!.close();
      if (conn === next && run && !run.done) finish(run, { error: serverStoppedMessage });
    });
  }

  async function stopServer(server: Server) {
    server.dead = true;
    server.events?.close();
    await server.stop().catch(() => {});
  }

  function setCatalog(models: CatalogModel[]) {
    catalog = new Map(models.filter((entry) => typeof entry?.providerID === "string" && typeof entry.id === "string")
      .map((entry) => [modelID(entry), entry]));
    const entry = catalog.get(model);
    session.supportsImages = Array.isArray(entry?.capabilities?.input) && entry.capabilities.input.includes("image");
  }

  // OpenCode changes its catalog while it runs: a sign-in adds a provider, and a cold start lists none. As in T3 Code,
  // `model.updated` reads it again, and a change that arrives during a read starts one more.
  function refreshCatalog(server: Server): Promise<void> {
    if (catalogRead) {
      catalogStale = true;
      return catalogRead;
    }
    catalogRead = (async () => {
      do {
        catalogStale = false;
        const models = await readCatalog(server.client, { location }, { timeoutMs: inventoryTimeoutMs }).catch(() => []);
        // An empty list is a cold or failed read, and the catalog read before is the better one.
        if (models.length && (server === conn || server === connecting)) setCatalog(models);
      } while (catalogStale && !server.dead);
    })().finally(() => { catalogRead = undefined; });
    return catalogRead;
  }

  async function loadInventory(server: Server) {
    const { client } = server;
    try {
      setCatalog(await readCatalog(client, { location }));
    } catch {
      setCatalog([]);
    }
    const [skills, commands, agents] = await Promise.all([
      client.skill.list({ location }, timeout(inventoryTimeoutMs)).then((listed) => listed?.data ?? [], () => []),
      client.command.list({ location }, timeout(inventoryTimeoutMs)).then((listed) => listed?.data ?? [], () => []),
      client.agent.list({ location }, timeout(inventoryTimeoutMs)).then((listed) => listed?.data ?? [], () => []),
    ]);
    session.skills = listSkills(skills);
    session.commands = [{ name: "compact", builtin: true }, ...commands.flatMap((command) => {
      const name = text(command?.name);
      const description = text(command?.description);
      return name && name !== "compact" ? [{ name, ...(description && { description }) }] : [];
    })];
    paths = new Map(agents.filter((agent) => typeof agent?.id === "string")
      .map((agent) => [agent.id, agentPaths(agent.permissions)]));
  }

  function listSkills(skills: SkillInfo[]): AgentSkill[] {
    return skills.flatMap((skill) => {
      const name = text(skill?.id);
      if (!name) return [];
      const description = text(skill.description);
      return [{ name, ...(description && { description }), ...(isAbsolute(String(skill.path ?? "")) && { path: skill.path }) }];
    });
  }

  // A saved session reopens with its context; what it asked before HiveVibe Code stopped is refused, as T3 Code does.
  async function reopen(server: Server) {
    const { client } = server;
    let existing: SessionRecord;
    try {
      existing = await client.session.get({ sessionID }, timeout(requestTimeoutMs));
    } catch (error) {
      if (tagOf(error as OpenCodeError) !== "SessionNotFoundError") throw error;
      sessionLost = true;
      sessionID = undefined;
      info = undefined;
      return;
    }
    info = { agent: existing.agent, model: existing.model, rules: existing.permissions };
    const active = await client.session.active(timeout(inventoryTimeoutMs)).catch(() => ({}));
    rootBusy = Object.hasOwn(record(active) ?? {}, sessionID!);
    if (compareVersions(server.version, "2.2.5") >= 0) goal = await readGoal(server).catch(() => null);
    const [permissions, forms] = await Promise.all([
      client.permission.list({ sessionID }, timeout(inventoryTimeoutMs)).catch(() => []),
      client.session.form.list({ sessionID }, timeout(inventoryTimeoutMs)).catch(() => []),
    ]);
    for (const request of Array.isArray(permissions) ? permissions : []) {
      await client.permission.reply({ sessionID, requestID: request.id, decision: "reject" }, timeout(replyTimeoutMs))
        .catch(() => {});
    }
    for (const form of Array.isArray(forms) ? forms : []) {
      await client.session.form.cancel({ sessionID, formID: form.id }, timeout(replyTimeoutMs)).catch(() => {});
    }
  }

  // The `/goal` plugin's RPC (opencode.goal), which T3 Code reads to hold a turn while a goal is active.
  async function readGoal(server: Server) {
    const goals = server.client.rpc({ id: "opencode.goal", methods: { get: {} }, events: {} }) as GoalRpc;
    return record<Goal>(await goals.get({ sessionID }, { location, ...timeout(inventoryTimeoutMs) })) ?? null;
  }

  // MARK: Events

  function received(server: Server, event: OpenCodeEvent) {
    if (server !== conn && server !== connecting) return;
    const type = event?.type;
    const data = record<EventData>(event?.data) ?? {};
    if (type === "shell.exited" || type === "shell.deleted") return shellEnded(data.id);
    if (type === "model.updated") return void refreshCatalog(server);
    const target = type === "form.created" ? record(data.form)?.sessionID : data.sessionID;
    if (typeof target !== "string" || !sessionID) return;
    if (type === "session.created" && typeof data.parentID === "string" &&
        (data.parentID === sessionID || children.has(data.parentID))) {
      children.set(target, children.get(data.parentID));
      return;
    }
    const root = target === sessionID;
    if (!root && !children.has(target)) return;
    if (type === "permission.asked") return permissionAsked(data);
    if (type === "form.created") return formCreated(data.form as Form);
    if (!root) return childEvent(target, type, data);
    rootEvent(type, data);
  }

  function rootEvent(type: string, data: EventData) {
    if (type === "session.execution.started") rootBusy = true;
    else if (type.startsWith("session.execution.")) rootBusy = false;
    if (type === "rpc.opencode.goal.changed") {
      goal = record<Goal>(data.goal) ?? null;
      if (run) settle(run);
      return;
    }
    if (type === "session.inbox.enqueued") report(data);
    const state = run;
    if (state && !state.done) turnEvent(state, type, data);
  }

  // A background shell's or subagent's report: OpenCode adds it to the inbox and starts working on it.
  function report(data: EventData) {
    const item = record(data.item);
    if (item?.type !== "synthetic") return;
    const payload = record(item.payload) ?? {};
    const meta = record(payload.metadata) ?? {};
    let key: string | undefined;
    if (meta.source === "shell" && typeof meta.shellID === "string") key = `shell:${meta.shellID}`;
    if (meta.source === "subagent" && typeof meta.childID === "string") {
      key = `subagent:${meta.childID}`;
      const nativeId = children.get(meta.childID);
      if (nativeId && typeof payload.text === "string") {
        const result = subagentOutput(payload.text);
        subagents.update(nativeId, { status: reportStatus(meta.state), result });
        subagents.message(nativeId, subagents.resultID(nativeId), result);
      }
    }
    if (key && run?.background.delete(key)) run.reports.add(data.inboxID);
  }

  function turnEvent(state: Turn, type: string, data: EventData) {
    if (state.awaitingStart) {
      // Until OpenCode takes this turn's prompt, the session's events are from work it started before.
      if (type === "session.inbox.delivered" && data.inboxID === state.promptID) state.awaitingStart = false;
      else if (type === "session.execution.started" && !state.busyAtSend) state.awaitingStart = false;
      else return;
    }
    switch (type) {
      case "session.text.started":
      case "session.text.delta":
      case "session.text.ended": {
        const key = `${data.assistantMessageID}:${data.ordinal}`;
        const current = state.blocks.get(key) ?? "";
        const next = type === "session.text.delta" ? current + (typeof data.delta === "string" ? data.delta : "")
          : typeof data.text === "string" ? data.text : current;
        state.blocks.set(key, next);
        state.onText?.(replyOf(state));
        return;
      }
      case "session.tool.input.started":
        if (data.name === "subagent") {
          subagentCalls.add(data.id);
          return;
        }
        state.tools.set(data.id, { name: data.name, input: {} });
        if (data.name !== "question") state.onActivity?.(data.name);
        return;
      case "session.tool.called": {
        if (subagentCalls.has(data.id)) return subagentCalled(data);
        const tool = state.tools.get(data.id);
        if (tool) tool.input = record(data.input) ?? {};
        const activity = tool?.name === "question" ? undefined : activityLabel(tool?.name, data.input);
        if (activity) state.onActivity?.(activity);
        return;
      }
      case "session.tool.progress": {
        const child = text(record(data.metadata)?.sessionID);
        if (child && subagentCalls.has(data.id)) children.set(child, data.id);
        return;
      }
      case "session.tool.success":
        return toolSucceeded(state, data);
      case "session.tool.failed": {
        if (!subagentCalls.has(data.id)) return;
        const error = record(data.error) ?? {};
        subagents.update(data.id, { status: error.type === "aborted" ? "interrupted" : "failed", result: text(error.message) });
        return;
      }
      case "session.compaction.started":
        state.onActivity?.("Compacting context");
        return;
      case "session.compaction.ended":
        // T3 Code reads no usage after a compaction until the next step reports one.
        host.contextCompaction?.();
        return;
      case "session.step.ended":
      case "session.step.failed":
        return usage(data.tokens);
      case "session.retry.scheduled": {
        if (state.retried) return;
        state.retried = true;
        const error = record(data.error) ?? {};
        const reason = readableProviderErrorMessage(error.message, error.status, record(error.response)?.body) ??
          "The request failed.";
        host.notice?.("warning", `OpenCode is retrying (attempt ${Number(data.attempt) || 2}): ${clip(reason, 300)}`);
        return;
      }
      case "session.execution.started":
        state.executions += 1;
        state.held = false;
        return;
      case "session.execution.succeeded":
        state.held = true;
        return settle(state);
      case "session.execution.interrupted":
        return finish(state, {});
      case "session.execution.failed": {
        const error = record(data.error) ?? {};
        return finish(state, {
          error: readableProviderErrorMessage(error.message, error.status, record(error.response)?.body) ??
            "OpenCode could not complete the request.",
        });
      }
      case "session.inbox.delivered":
        state.steers.delete(data.inboxID);
        state.reports.delete(data.inboxID);
        return;
      case "session.inbox.cancelled": {
        const steered = state.steers.get(data.inboxID);
        state.steers.delete(data.inboxID);
        state.reports.delete(data.inboxID);
        if (steered !== undefined) {
          host.notice?.("warning", `OpenCode did not read your steer. Resend it if needed: "${clip(steered, 200)}"`);
        }
        return settle(state);
      }
    }
  }

  function toolSucceeded(state: Turn, data: EventData) {
    const metadata = record(data.metadata) ?? {};
    if (subagentCalls.has(data.id)) {
      const child = text(metadata.sessionID);
      if (child) children.set(child, data.id);
      // A background subagent reports later, and OpenCode answers its report in this turn.
      if (metadata.status === "running") {
        state.background.add(`subagent:${child ?? data.id}`);
        return;
      }
      const result = subagentOutput(toolText(data.content));
      subagents.update(data.id, { status: "completed", result });
      subagents.message(data.id as string, subagents.resultID(data.id), result);
      return;
    }
    // A shell left running in the background: OpenCode reports when it ends and answers in this turn.
    const shellID = text(metadata.shellID);
    if (shellID && state.tools.get(data.id)?.name === "shell" && metadata.exit === undefined &&
        metadata.signal === undefined && metadata.timeout !== true) {
      state.background.add(`shell:${shellID}`);
    }
  }

  function shellEnded(shellID: string | undefined) {
    const state = run;
    const key = `shell:${shellID}`;
    if (!state?.background.has(key)) return;
    // The report normally follows at once; a shell that was stopped may send none.
    setTimeout(() => {
      if (state.background.delete(key)) settle(state);
    }, shellReportGraceMs).unref?.();
  }

  function subagentCalled(data: EventData) {
    const input = record(data.input) ?? {};
    subagents.update(data.id, {
      status: "running", prompt: text(input.prompt), title: text(input.description) ?? text(input.agent),
      model: text(input.model),
    });
  }

  function childEvent(child: string, type: string, data: EventData) {
    const nativeId = children.get(child);
    if (!nativeId) return;
    const tools = childTools.get(child) ?? new Map<string | undefined, string | undefined>();
    childTools.set(child, tools);
    if (type === "session.text.ended" && typeof data.text === "string") {
      subagents.message(nativeId, `${child}:${data.assistantMessageID}:${data.ordinal}`, data.text);
    } else if (type === "session.tool.input.started") {
      tools.set(data.id, data.name);
    } else if (type === "session.tool.called") {
      subagents.activity(nativeId, activityLabel(tools.get(data.id), data.input));
    }
  }

  function usage(tokens: unknown) {
    const value = record(tokens);
    const cache = record(value?.cache) ?? {};
    const parts = [value?.input, cache.read, cache.write, value?.output].map(tokenCount);
    if (parts.some((part) => part === undefined)) return;
    const usedTokens = parts.reduce<number>((sum, part) => sum + (part as number), 0);
    const limit = record(catalog.get(modelID(info?.model ?? parsed))?.limit);
    const maxTokens = tokenCount(limit?.input) || tokenCount(limit?.context);
    host.contextUsage?.({ usedTokens, ...((maxTokens as number) > 0 && { maxTokens }) });
  }

  function permissionAsked(data: EventData) {
    const state = run;
    const resources = (Array.isArray(data.resources) ? data.resources : []).filter((value) => typeof value === "string");
    const client = conn?.client ?? connecting?.client;
    const reply = (decision: string, message?: string) => client?.permission.reply({
      sessionID: data.sessionID, requestID: data.id, decision, ...(message && { message }),
    }, timeout(replyTimeoutMs)).catch(() => {});
    if (!state || state.done || state.signal.aborted || state.awaitingStart) return void reply("reject");
    // A request read again after a reconnect is asked once.
    if (state.asked.has(data.id)) return;
    state.asked.add(data.id);
    const action = typeof data.action === "string" && data.action ? data.action : "tool";
    // The card reads "Allow bash?" for a command, as other agents' cards do, and "Allow external directory?".
    const card = {
      tool: action === "shell" ? "bash" : action.replaceAll("_", " "),
      details: clip(resources.length ? resources.join("\n") : action, 4000),
    };
    // HiveVibe Code shows one card at a time; OpenCode may ask for parallel tools together.
    const asked = approvals.then(() => state.done || state.signal.aborted || run !== state ? false : host.approve(card));
    approvals = asked.then(() => {}, () => {});
    void asked.catch(() => false).then(async (approved) => {
      if (approved && !state.done) return reply("once");
      if (state.done || state.signal.aborted) return reply("reject");
      await client?.session.synthetic({
        sessionID: data.sessionID, text: declinedNote(action, resources), delivery: "steer", resume: false,
      }, timeout(replyTimeoutMs)).catch(() => {});
      return reply("reject", declinedMessage);
    });
  }

  function formCreated(form: Form) {
    const state = run;
    if (!record(form) || typeof form.id !== "string") return;
    const client = conn?.client ?? connecting?.client;
    const child = form.sessionID !== sessionID;
    const cancel = (message?: string) => client?.session.form.cancel({
      sessionID: form.sessionID, formID: form.id, ...(message && { message }),
    }, timeout(replyTimeoutMs)).catch(() => {});
    if (!state || state.done || state.signal.aborted || state.awaitingStart) return void cancel();
    if (state.asked.has(form.id)) return;
    state.asked.add(form.id);
    const mapped = formQuestions(form);
    if (mapped.unsupported) {
      void cancel();
      void interrupt();
      return finish(state, {
        error: `OpenCode asked for ${mapped.unsupported}, which HiveVibe Code can't show. The question was declined.`,
      });
    }
    const asked: Promise<QuestionResult> = questions.then(() => state.done || state.signal.aborted || run !== state
      ? { status: "cancelled" } : host.ask(mapped.questions as Question[], state.signal));
    questions = asked.then(() => {}, () => {});
    void asked.catch((): QuestionResult => ({ status: "cancelled" })).then(async (result) => {
      if (result?.status === "answered" && !state.done) {
        try {
          const answer = formAnswer(form, result.answers);
          await client!.session.form.reply({ sessionID: form.sessionID, formID: form.id, answer }, timeout(replyTimeoutMs));
          return;
        } catch { /* cancelled below */ }
      }
      await cancel(child ? dismissedMessage : undefined);
    });
  }

  function lost(server: Server) {
    const state = run;
    if (server !== conn || !state || state.done) return;
    clearTimeout(state.lostTimer);
    state.lostTimer = setTimeout(() => finish(state, { error: "HiveVibe Code lost its connection to the OpenCode server." }),
      lostStreamMs);
  }

  /**
   * What OpenCode saved of the turn since its prompt, as T3 Code's backfill reads it after a reconnect: the text of
   * its replies, and how its last execution ended once it has. Undefined when the prompt is not in the history read.
   */
  async function backfill(server: Server, state: Turn) {
    if (!state.promptID) return undefined;
    const recent: HistoryMessage[] = [];
    let cursor: string | undefined;
    let found = false;
    for (let page = 0; page < 20 && !found; page += 1) {
      const listed = await server.client.message.list(
        { sessionID, limit: 50, ...(cursor ? { cursor } : { order: "desc" }) }, timeout(inventoryTimeoutMs));
      const data = Array.isArray(listed?.data) ? listed.data : [];
      const at = data.findIndex((message) => message?.id === state.promptID);
      found = at >= 0;
      recent.push(...(found ? data.slice(0, at) : data));
      cursor = text(listed?.cursor?.next);
      if (!cursor || !data.length) break;
    }
    if (!found || run !== state || state.done) return undefined;
    // OpenCode took the prompt, whether or not its delivery was seen.
    state.awaitingStart = false;
    for (const message of recent.toReversed()) {
      if (message?.type !== "assistant") continue;
      let ordinal = 0;
      for (const part of Array.isArray(message.content) ? message.content : []) {
        if (part?.type !== "text" || typeof part.text !== "string") continue;
        const key = `${message.id}:${ordinal++}`;
        // OpenCode saves a block's text when the block ends, so one still streaming keeps what already arrived.
        if (part.text.length >= (state.blocks.get(key) ?? "").length) state.blocks.set(key, part.text);
      }
    }
    state.onText?.(replyOf(state));
    const idle = recent.find((message) => message?.type === "idle");
    return { outcome: idle?.outcome, error: record(idle?.error) };
  }

  // Events missed while the stream was down are not replayed, so the turn catches up from what OpenCode saved, as
  // T3 Code's reconcile does: the reply and how an execution that ended unseen ended, and for one still running the
  // approvals and questions it asked meanwhile, which it would otherwise wait on for good.
  async function restored(server: Server) {
    const state = run;
    const current = () => server === conn && run === state && !state!.done;
    if (!state || !current()) return;
    clearTimeout(state.lostTimer);
    const { client } = server;
    const saved = await backfill(server, state).catch(() => undefined);
    if (!current() || state.awaitingStart) return;
    const active = record(await client.session.active(timeout(inventoryTimeoutMs)).catch(() => undefined));
    if (!current() || !active) return;
    if (!Object.hasOwn(active, sessionID!)) {
      rootBusy = false;
      if (saved?.outcome !== "failed") return finish(state, {});
      const error = saved.error ?? {};
      return finish(state, {
        error: readableProviderErrorMessage(error.message, error.status, record(error.response)?.body) ??
          "OpenCode ended the turn with an error while HiveVibe Code was reconnecting.",
      });
    }
    rootBusy = true;
    for (const id of Object.keys(active).filter((key) => key === sessionID || children.has(key))) {
      const [permissions, forms] = await Promise.all([
        client.permission.list({ sessionID: id }, timeout(inventoryTimeoutMs)).catch(() => []),
        client.session.form.list({ sessionID: id }, timeout(inventoryTimeoutMs)).catch(() => []),
      ]);
      if (!current()) return;
      for (const request of Array.isArray(permissions) ? permissions : []) {
        if (record(request) && !state.asked.has(request.id)) permissionAsked({ ...request, sessionID: id });
      }
      for (const form of Array.isArray(forms) ? forms : []) {
        if (record(form) && !state.asked.has(form.id)) formCreated({ ...form, sessionID: id });
      }
    }
  }

  // MARK: Turns

  const replyOf = (state: Turn) => [...state.blocks.values()].filter((value) => value.trim()).join("\n\n");
  const goalHolds = () => goalsSupported() && goal?.status === "active";

  /** The turn ends once OpenCode is idle with no steer, background work or active goal left to answer. */
  function settle(state: Turn) {
    if (state.done || !state.held || rootBusy) return;
    if (state.steers.size || state.background.size || state.reports.size || goalHolds()) return;
    finish(state, {});
  }

  function finish(state: Turn, outcome: Outcome) {
    if (state.done) return;
    state.done = true;
    clearTimeout(state.stopTimer);
    clearTimeout(state.lostTimer);
    state.resolve(outcome);
  }

  async function interrupt() {
    if (!sessionID || !conn) return;
    await conn.client.session.interrupt({ sessionID }, timeout(interruptTimeoutMs)).catch(() => {});
  }

  // Stopping interrupts OpenCode and waits up to 10 seconds for it to end the execution, as T3 Code does.
  async function stop(state: Turn) {
    if (state.done) return;
    if (!state.sent) return finish(state, {});
    // A prompt still waiting behind earlier work leaves OpenCode's inbox.
    if (state.awaitingStart && state.promptID && conn) {
      await conn.client.session.inbox.cancel({ sessionID, inboxID: state.promptID }, timeout(replyTimeoutMs)).catch(() => {});
    }
    state.stopTimer = setTimeout(() => {
      stopping = true;
      finish(state, {});
    }, interruptTimeoutMs);
    await interrupt();
    if (!rootBusy) finish(state, {});
  }

  // Starts OpenCode again before the worker puts the prompt together, so a session it could not reopen is known then.
  // Returns nothing when OpenCode is already up.
  function prepareTurn() {
    if (run || closed || (conn && !conn.dead)) return undefined;
    return connect().catch((error) => { startFailure = error; });
  }

  async function prepareSession() {
    const { client } = conn!;
    const agent = interactionMode === "plan" ? "plan" : "build";
    // A start that listed no models leaves the turn without its model's variants and context window.
    if (!catalog.size) await refreshCatalog(conn!);
    const variant = chosenVariant(parsed, catalog.get(model), effort, modelOptions);
    const ref = { ...parsed, ...(variant && { variant }) };
    const rules = sessionRules({ permission, agent, paths: paths.get(agent) ?? [], mcpNames: servers.map(({ as }) => as) });
    if (!sessionID) {
      const created = await client.session.create({ location, model: ref, agent, permissions: rules }, timeout(requestTimeoutMs));
      if (typeof created?.id !== "string") throw new AgentError("protocol_error", "OpenCode did not start a session.");
      sessionID = created.id;
      info = { agent, model: ref, rules };
      goal = null;
      rootBusy = false;
      host.saveSession(sessionID);
    } else {
      info ??= {};
      if (info.agent !== agent) {
        await client.session.switchAgent({ sessionID, agent }, timeout(requestTimeoutMs));
        info.agent = agent;
      }
      if (!sameRules(info.rules, rules)) {
        await client.session.update({ sessionID, permissions: rules }, timeout(requestTimeoutMs));
        info.rules = rules;
      }
      if (!sameModel(info.model, ref)) {
        await client.session.switchModel({ sessionID, model: ref }, timeout(requestTimeoutMs));
        info.model = ref;
      }
    }
    await addMcp();
    await addInstructions();
  }

  // What HiveVibe Code adds to the system prompt, as an instruction entry of the session where T3 Code puts its own. OpenCode
  // keeps the entry with the session, so each session gets it once. An OpenCode without session instructions runs the
  // thread without it.
  async function addInstructions() {
    if (instructed === sessionID) return;
    instructed = sessionID;
    await conn!.client.experimental.session.instructions.entry.put({ sessionID, key: "hvc", value: chatInstructions },
      timeout(inventoryTimeoutMs)).catch(() => {});
  }

  // Every turn, as T3 Code does: OpenCode drops a location it has not used for a while, and the tools added to it go
  // with it. Adding a server again with the same settings keeps its connection.
  async function addMcp() {
    const server = conn;
    if (!mcpWanted(server)) return;
    const first = mcpAdded !== server;
    mcpAdded = server;
    try {
      for (const { as, url, headers } of servers) {
        await server.client.experimental.mcp.add({
          server: as, location, config: { type: "remote", url, headers: record(headers) ?? {}, oauth: false },
        }, timeout(inventoryTimeoutMs));
      }
      // OpenCode before 2.2.6 reloads an added server's tools after a moment.
      if (first && compareVersions(server.version, "2.2.6") < 0) await sleep(250);
    } catch {
      host.notice?.("warning", "OpenCode could not add HiveVibe Code's tools, so this thread runs without them.");
    }
  }

  async function knownCommand(name: string) {
    if (session.commands.some((command) => command.name === name)) return true;
    const listed = await conn!.client.command.list({ location }, timeout(inventoryTimeoutMs))
      .then((value) => value?.data ?? [], () => []);
    return listed.some((command) => command?.name === name);
  }

  async function dispatch(state: Turn, prompt: string, images: TurnImage[], mentions: Mentions | undefined) {
    const { client } = conn!;
    const trimmed = prompt.trim();
    const bare = !images.length;
    const id = `msg_hvc_${randomUUID().replaceAll("-", "")}`;
    const command = bare ? commandOf(trimmed) : undefined;
    const goalAction = goalsSupported() ? goalCommand(command) : undefined;
    if (goalAction === "show") {
      state.sent = true;
      goal = await readGoal(conn!).catch(() => goal);
      state.blocks.set("goal", goalText(goal as Goal));
      state.onText?.(replyOf(state));
      return finish(state, {});
    }
    state.busyAtSend = rootBusy;
    state.awaitingStart = true;
    if (bare && trimmed === "/compact") {
      state.promptID = id;
      state.sent = true;
      await client.session.compact({ sessionID, id }, timeout(requestTimeoutMs));
      return;
    }
    if (command && await knownCommand(command.name)) {
      state.awaitingStart = rootBusy;
      state.sent = true;
      try {
        await client.session.command({ sessionID, name: command.name, text: command.text }, timeout(requestTimeoutMs));
      } catch (error) {
        // Pausing or clearing no goal is not a failure.
        if (goalAction === "quiet" && tagOf(error as OpenCodeError) === "CommandExecutionError" &&
            /no goal is set/i.test((error as OpenCodeError).message ?? "")) {
          return finish(state, {});
        }
        throw error;
      }
      // A command that starts no work, such as /goal pause, ends the turn here.
      await sleep(300);
      if (state.done || state.executions || rootBusy) return;
      const active = await client.session.active(timeout(inventoryTimeoutMs)).catch(() => undefined);
      if (active && !Object.hasOwn(record(active) ?? {}, sessionID!) && !state.executions && !rootBusy) finish(state, {});
      return;
    }
    const skills = await skillsFor(prompt, mentions);
    state.promptID = id;
    state.sent = true;
    await client.session.prompt({
      sessionID, id, text: prompt,
      ...(images.length && session.supportsImages && { files: promptFiles(images) }),
      ...(skills.length && { skills: skills.map((name) => ({ id: name })) }),
    }, timeout(requestTimeoutMs));
  }

  async function skillsFor(prompt: string, mentions: Mentions | undefined) {
    const found = mentionedSkills(prompt, mentions, new Set(session.skills.map(({ name }) => name)));
    if (found.known.length === found.names.length) return found.known;
    // A skill added since the thread opened.
    const listed = await conn!.client.skill.list({ location }, timeout(inventoryTimeoutMs))
      .then((value) => value?.data ?? [], () => []);
    session.skills = listSkills(listed);
    return mentionedSkills(prompt, mentions, new Set(session.skills.map(({ name }) => name))).known;
  }

  function turnError(error: OpenCodeError | undefined) {
    const tag = tagOf(error);
    if (tag === "SessionNotFoundError") {
      sessionLost = true;
      sessionID = undefined;
      info = undefined;
      host.contextUsage?.(undefined);
      return lostSessionMessage;
    }
    if (tag === "SessionBusyError") return stillStoppingMessage;
    if (tag === "UnauthorizedError") return "The OpenCode server rejected the server password.";
    if (error?.name === "ClientError" && error.reason === "Transport") {
      if (conn && !conn.external) conn.dead = true;
      return conn?.external
        ? "Could not reach the OpenCode server." : "OpenCode stopped responding. Send the message again to restart it.";
    }
    return error?.message || "OpenCode could not complete the request.";
  }

  async function turn({ text: prompt, images = [], mentions, onText, onActivity, signal }: TurnInput): Promise<TurnResult> {
    if (run) return { text: "", error: "OpenCode is still answering." };
    if (closed) return { text: "", error: "This conversation is closed." };
    const state = {
      blocks: new Map(), tools: new Map(), steers: new Map(), background: new Set(), reports: new Set(), asked: new Set(),
      onText, onActivity, signal: signal ?? new AbortController().signal, done: false, held: false, sent: false,
      awaitingStart: false, busyAtSend: false, executions: 0, retried: false,
      compacts: compacts(prompt) && !images?.length,
    } as Turn;
    const ended = new Promise<Outcome>((resolve) => { state.resolve = resolve; });
    const abort = () => void stop(state);
    run = state;
    state.signal.addEventListener("abort", abort, { once: true });
    try {
      if (startFailure) {
        const error = startFailure;
        startFailure = undefined;
        return { text: "", error: error?.message || "OpenCode could not start." };
      }
      if (!conn || conn.dead) {
        try {
          await connect();
        } catch (error) {
          return { text: "", error: (error as OpenCodeError)?.message || "OpenCode could not start." };
        }
      }
      if (state.signal.aborted || !conn) return { text: "" };
      if (stopping) {
        const active = await conn.client.session.active(timeout(inventoryTimeoutMs)).catch(() => undefined);
        if (sessionID && active && Object.hasOwn(record(active) ?? {}, sessionID)) {
          return { text: "", error: stillStoppingMessage };
        }
        stopping = false;
      }
      await prepareSession();
      if (state.signal.aborted) return { text: "" };
      await dispatch(state, prompt, images ?? [], mentions);
      sessionLost = false;
      const outcome = await ended;
      return { text: replyOf(state), ...cursorOf(state), ...(outcome.error && { error: outcome.error }) };
    } catch (error) {
      return { text: replyOf(state), ...cursorOf(state), error: turnError(error as OpenCodeError) };
    } finally {
      finish(state, {});
      state.signal.removeEventListener("abort", abort);
      if (run === state) run = undefined;
    }
  }

  async function steer({ text: prompt, images = [], mentions }: SteerInput) {
    const state = run;
    if (!state || state.done || !state.sent || state.compacts || !conn || !sessionID) return false;
    const id = `msg_hvc_${randomUUID().replaceAll("-", "")}`;
    // Delivery can arrive before the answer.
    state.steers.set(id, prompt);
    try {
      const skills = await skillsFor(prompt, mentions);
      await conn.client.session.prompt({
        sessionID, id, text: prompt, delivery: "steer",
        ...(images?.length && session.supportsImages && { files: promptFiles(images) }),
        ...(skills.length && { skills: skills.map((name) => ({ id: name })) }),
      }, timeout(requestTimeoutMs));
      return true;
    } catch {
      state.steers.delete(id);
      settle(state);
      return false;
    }
  }

  // The id of the turn's prompt, a message of the session: a fork that ends with the turn before it cuts the session
  // there. A compaction and a command leave no message HiveVibe Code can name.
  const cursorOf = (state: Turn) => (state.sent && state.promptID && !state.compacts ? { cursor: state.promptID } : {});

  // T3 Code's OpenCode2Adapter.forkThread: OpenCode copies the session `source` up to the prompt of the turn after
  // the fork's reply (`next`), or all of it while that reply's turn is still its latest, and the copy moves to the
  // thread's folder.
  async function fork({ session: source, latest, next }: ForkBoundary) {
    if (run || closed || sessionID || (!latest && !next)) return false;
    if (!conn || conn.dead) await connect();
    if (!conn || closed) return false;
    const { client } = conn;
    const forked = await client.session.fork({ sessionID: source, ...(!latest && { before: next }) }, timeout(requestTimeoutMs));
    if (typeof forked?.id !== "string" || !forked.id) return false;
    if (forked.location?.directory !== cwd) {
      await client.session.move({ sessionID: forked.id, directory: cwd }, timeout(requestTimeoutMs));
    }
    sessionID = forked.id;
    info = { agent: forked.agent, model: forked.model, rules: forked.permissions };
    goal = null;
    rootBusy = false;
    sessionLost = false;
    host.saveSession(sessionID);
    return true;
  }

  function compacts(value: unknown) {
    return typeof value === "string" && value.trim() === "/compact";
  }

  async function stopSubagent(nativeId: string) {
    const child = [...children].find(([, id]) => id === nativeId)?.[0];
    if (!child || !conn) return false;
    try {
      await conn.client.session.interrupt({ sessionID: child }, timeout(interruptTimeoutMs));
      return true;
    } catch {
      return false;
    }
  }

  // A fresh session (/clear, and scheduled tasks that run in one): the next turn starts a new OpenCode session.
  async function freshSession() {
    if (run || closed) return;
    sessionID = undefined;
    info = undefined;
    goal = null;
    rootBusy = false;
    sessionLost = false;
    startFailure = undefined;
    host.contextUsage?.(undefined);
  }

  async function close() {
    if (closed) return;
    closed = true;
    subagents.settleWorking("cancelled");
    const server = conn;
    if (run) finish(run, {});
    if (!server) return;
    // A shared server keeps running: HiveVibe Code's tools go, and work this thread left running stops.
    if (mcpAdded === server) {
      for (const { as } of servers) {
        await server.client.experimental.mcp.remove({ server: as, location }, timeout(5000)).catch(() => {});
      }
    }
    if (server.external && sessionID && rootBusy) {
      await server.client.session.interrupt({ sessionID }, timeout(1000)).catch(() => {});
    }
    conn = undefined;
    await stopServer(server);
  }

  await connect();
  return session;
}

// MARK: Status, limits and text

/** T3 Code's probe messages for the configured server. */
function attachFailure(error: OpenCodeError | undefined, serverUrl: string) {
  if (error?.code === "invalid_server_url") return { auth: "unknown", error: error.message };
  if (error?.code === "unauthenticated" || error?.status === 401 || error?.status === 403) {
    return { auth: "unauthenticated", error: "OpenCode server rejected authentication. Check the server URL and password." };
  }
  if (error?.reason === "Transport" || error?.code === "timeout") {
    return {
      auth: "unknown",
      error: `Couldn't reach the configured OpenCode server at ${serverUrl}. ` +
        "Check that the server is running and the URL is correct.",
    };
  }
  return { auth: "unknown", error: error?.message || "Failed to connect to the configured OpenCode server." };
}

/**
 * Whether OpenCode is installed, its version and the models its server lists, with each model's efforts or Reasoning
 * option and OpenCode's default model. Starts a server in a fresh folder, or reads the configured one, and sends no
 * prompt. OpenCode's free models need no sign-in, so a listed catalog is signed in, as T3 Code's probe reads it.
 */
export async function status({ runtime = {}, cwd }: Partial<AgentStatusOptions> = {}): Promise<StatusInput> {
  const serverUrl = text(runtime.serverUrl);
  let located!: Located;
  let version: string | undefined;
  if (!serverUrl) {
    try {
      located = locate(runtime, cwd);
    } catch (error) {
      const missing = (error as OpenCodeError)?.code === "not_installed" || (error as OpenCodeError)?.code === "invalid_executable";
      return { installed: !missing, auth: "unknown", models: [], error: (error as OpenCodeError)?.message || notInstalledMessage };
    }
    version = programVersion(located.path, { env: located.env });
    if (version && compareVersions(version, "2.0.0") < 0) {
      return { installed: true, version, auth: "unknown", models: [], error: oldVersionMessage(version) };
    }
  }
  const folder = serverUrl ? undefined : mkdtempSync(join(tmpdir(), "hvc-opencode-"));
  let server: Server | undefined;
  try {
    try {
      server = serverUrl ? await attachServer(runtime) : await startServer(located, folder);
    } catch (error) {
      if (serverUrl) return { installed: true, models: [], ...attachFailure(error as OpenCodeError, serverUrl) };
      return { installed: true, version, auth: "unknown", models: [], error: (error as OpenCodeError)?.message || `${label} could not start.` };
    }
    const where = folder ? { location: { directory: folder } } : {};
    let models: CatalogModel[];
    try {
      models = await readCatalog(server.client, where);
    } catch {
      return { installed: true, version: server.version, auth: "unknown", models: [], error: catalogFailedMessage };
    }
    const [names, defaultModel, limits] = await Promise.all([
      providerNames(server.client, where), defaultModelOf(server.client, where), serverLimits(server.client, where),
    ]);
    const listed = statusModels(models, names, defaultModel);
    const supportsLimits = Array.isArray(limits?.windows) || (!serverUrl && goKeys(runtime.env ?? process.env).length > 0);
    return {
      installed: true, version: server.version, auth: listed.length ? "authenticated" : "unknown",
      ...(supportsLimits && { supportsLimits: true }), models: listed, ...(!listed.length && { error: noModelsMessage }),
    };
  } finally {
    await server?.stop().catch(() => {});
    if (folder) rmSync(folder, { recursive: true, force: true });
  }
}

const clampPercent = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : undefined;
const isoTime = (value: unknown) => {
  const date = typeof value === "number" ? new Date(value) : typeof value === "string" ? new Date(value) : undefined;
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : undefined;
};
const goMeters: [string, string, number | undefined][] = [["rolling", "session", 300], ["weekly", "weekly", 10_080], ["monthly", "monthly", undefined]];

/**
 * T3 Code's OpenCode 2 usage limits: OpenCode Go's session, weekly and monthly meters, and the workspace's Console
 * budgets, as HiveVibe Code's limit windows. The model names the plan or budget.
 */
export function usageWindows(data: UsageData | undefined) {
  const go = record<Record<string, UsageMeter | undefined>>(data?.go);
  const windows: LimitSlot[] = [];
  if (go) {
    for (const [key, kind, windowMinutes] of goMeters) {
      const meter = record<UsageMeter>(go[key]);
      const used = meter?.limited === true ? 100 : clampPercent(meter?.percent);
      if (used === undefined) continue;
      const resetsAt = isoTime(meter!.resetsAt);
      windows.push({
        id: `go_${key}`, kind, usedPercent: used, ...(resetsAt && { resetsAt }), ...(windowMinutes && { windowMinutes }),
        model: "Go",
      });
    }
  }
  for (const budget of Array.isArray(data?.budgets) ? data.budgets : []) {
    if (!record(budget) || typeof budget.id !== "string") continue;
    const percent = (spent: number) => budget.limit <= 0 ? 100 : clampPercent(spent / budget.limit * 100);
    const scope = budget.shared || budget.scope === "combined" ? "Shared" : "Individual";
    const models = Array.isArray(budget.models) ? budget.models : [];
    const resetsAt = isoTime(budget.resetsAt);
    const perModel = models.length && models.every((entry) => entry?.spent !== undefined);
    if (budget.per === "model" && budget.coverage === "models" && perModel) {
      for (const entry of models) {
        const used = percent(entry.spent);
        if (used === undefined) continue;
        windows.push({
          id: `budget_${budget.id}_${entry.providerID}_${entry.modelID}`, kind: "other", usedPercent: used,
          ...(resetsAt && { resetsAt }), model: `Console · ${scope} · ${entry.name}`,
        });
      }
      continue;
    }
    const used = percent(budget.spent);
    if (used === undefined) continue;
    const covered = budget.coverage === "all" ? "All spend"
      : models.map((entry) => entry?.name).filter(Boolean).join(", ") || "Models";
    windows.push({
      id: `budget_${budget.id}`, kind: "other", usedPercent: used, ...(resetsAt && { resetsAt }),
      model: `Console · ${scope} · ${covered}${budget.per === "model" ? " · Most used model" : ""}`,
    });
  }
  return windows;
}

/** The server's reading: windows, an error, or undefined when the server has no limits endpoint. */
async function serverLimits(client: OpenCodeClient, where: unknown): Promise<LimitsReading | undefined> {
  let result: { data?: unknown } | undefined;
  try {
    result = await client.experimental.usage.limits(where, timeout(inventoryTimeoutMs));
  } catch (error) {
    const status = Number((error as OpenCodeError)?.cause?.status);
    if ((error as OpenCodeError)?.name === "ClientError" && ([404, 405].includes(status) ||
        (error as OpenCodeError).reason === "MalformedResponse" ||
        (error as OpenCodeError).reason === "UnsupportedContentType")) return;
    return { error: "unavailable" };
  }
  const data = record<UsageData>(result?.data);
  if (!data) return { error: "unavailable" };
  const windows = usageWindows(data);
  return windows.length ? { windows } : { error: "unavailable" };
}

/** The OpenCode Go keys on this Mac: auth.json's, OPENCODE_API_KEY, then OpenCode's stored credentials. */
function goKeys(env: NodeJS.ProcessEnv, { stored = false } = {}) {
  const dataHome = env.XDG_DATA_HOME && isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME
    : join(env.HOME || homedir(), ".local", "share");
  let auth: Json = {};
  try {
    auth = JSON.parse(env.OPENCODE_AUTH_CONTENT || readFileSync(join(dataHome, "opencode", "auth.json"), "utf8")) ?? {};
  } catch { /* no saved keys */ }
  const apiAuth = record(auth["opencode-go"]);
  const goKey = (apiAuth?.type === "api" && typeof apiAuth.key === "string" ? apiAuth.key : env.OPENCODE_API_KEY)?.trim();
  const keys: string[] = [];
  const databaseFile = env.OPENCODE_DB ?? "opencode.db";
  if (stored && !env.OPENCODE_AUTH_CONTENT && databaseFile !== ":memory:") {
    keys.push(...storedKeys(resolvePath(dataHome, "opencode", databaseFile)));
  }
  if (goKey) keys.push(goKey);
  return [...new Set(keys.filter(Boolean))];
}

let sqlite: typeof import("node:sqlite") | undefined;
function storedKeys(databasePath: string) {
  if (!sqlite) return [];
  const keys: string[] = [];
  for (const integration of ["opencode", "opencode-go"]) {
    let database: DatabaseSync | undefined;
    try {
      database = new sqlite.DatabaseSync(databasePath, { readOnly: true });
      database.exec("PRAGMA busy_timeout = 100");
      const row = database.prepare(`SELECT value FROM credential WHERE integration_id = ? AND active IS NOT 0
        ORDER BY active DESC, time_created DESC, id DESC LIMIT 1`).get(integration);
      const stored = typeof row?.value === "string" ? record(JSON.parse(row.value)) : undefined;
      const server = record(stored?.metadata)?.server;
      if (typeof server === "string") {
        const url = new URL(server);
        if (`${url.origin}${url.pathname.replace(/\/+$/, "")}` !== "https://opencode.ai/console") continue;
      }
      if (stored?.type === "key" && typeof stored.key === "string" && stored.key.trim()) keys.push(stored.key.trim());
    } catch {
      // No credentials table, or OpenCode holds the database.
    } finally {
      try { database?.close(); } catch { /* closed */ }
    }
  }
  return keys;
}

/** T3 Code's legacy reader: OpenCode Go's usage from opencode.ai with this Mac's Go key, never for a configured server. */
async function goLimits(env: NodeJS.ProcessEnv) {
  try { sqlite ??= await import("node:sqlite"); } catch { /* stored keys stay unread */ }
  const keys = goKeys(env, { stored: true });
  if (!keys.length) return { error: "unavailable" };
  try {
    let response!: Response;
    for (const key of keys) {
      const headers = { Authorization: `Bearer ${key}` };
      response = await fetch("https://opencode.ai/zen/go/v1/usage", { headers, ...timeout(5000) });
      if (response.status !== 401 && response.status !== 403) break;
    }
    if (response.status === 401) return { error: "sign_in_again" };
    if (!response.ok) return { error: "unavailable" };
    const usage = record(((await response.json()) as { usage?: unknown } | undefined)?.usage);
    const windows = usageWindows({ go: Object.fromEntries(goMeters.map(([key]) => {
      const meter = record(usage?.[key]);
      return [key, meter && { percent: meter.percent, limited: false, resetsAt: meter.resetsAt }];
    })) });
    return windows.length ? { windows } : { error: "unavailable" };
  } catch {
    return { error: "unavailable" };
  }
}

/**
 * OpenCode's usage limits: OpenCode Go's key on this Mac first, which needs no server, else the server's workspace
 * usage. A configured server owns its credentials, so only its own reading counts.
 */
export async function readLimits({ runtime = {}, cwd }: Partial<AgentStatusOptions> = {}): Promise<StatusInput> {
  const env = runtime.env ?? process.env;
  const serverUrl = text(runtime.serverUrl);
  if (!serverUrl && goKeys(env).length) return goLimits(env);
  const folder = serverUrl ? undefined : mkdtempSync(join(tmpdir(), "hvc-opencode-"));
  let server: Server | undefined;
  try {
    server = serverUrl ? await attachServer(runtime) : await startServer(locate(runtime, cwd), folder);
    const reading = await serverLimits(server.client, folder ? { location: { directory: folder } } : {});
    if (reading) return reading;
    return serverUrl ? { error: "unavailable" } : goLimits(env);
  } catch (error) {
    return { error: (error as OpenCodeError)?.code === "unauthenticated" ? "sign_in_again" : "unavailable" };
  } finally {
    await server?.stop().catch(() => {});
    if (folder) rmSync(folder, { recursive: true, force: true });
  }
}

/**
 * T3 Code's openCodePromptResponseErrorDetail for a generation OpenCode failed: credentials, limits, a prompt too long,
 * else the provider's status.
 */
export function generationFailure(error: GenerationFailure | undefined) {
  const type = typeof error?.type === "string" ? error.type.toLowerCase() : "";
  const status = typeof error?.status === "number" ? error.status : undefined;
  if (status === 401 || status === 403 || /auth/.test(type)) {
    return "The model provider rejected the credentials. Check the provider's sign-in or API key in OpenCode.";
  }
  if (status === 429 || /rate-limit|quota/.test(type)) {
    return "The model provider's usage or rate limit was reached. Try again later.";
  }
  if (/context|overflow/.test(type)) return "The prompt is too long for the selected model's context window.";
  if (status !== undefined) return `The model provider failed the request (HTTP ${status}).`;
  return "OpenCode could not generate the text.";
}

/**
 * One-off text such as a commit message, as T3 Code's OpenCode 2 text generation runs it: a session of its own in the
 * folder whose every tool request is refused, its text read from the event stream, removed afterwards.
 */
export async function generateOpenCodeText(options: Omit<AgentTextOptions, "schema"> & { schema?: unknown }): Promise<string> {
  const { model, effort, modelOptions = {}, runtime = {}, cwd, systemPrompt, prompt, signal, promptOnly } = options;
  const parsed = parseModel(model);
  if (!parsed) throw new AgentError("invalid_model", "OpenCode model selection must use the 'provider/model' format.");
  const cancelled = () => new AgentError("cancelled", "Commit message generation was interrupted or timed out.");
  if (signal?.aborted) throw cancelled();
  const server = await connectServer(runtime, cwd);
  let sessionID: string | undefined;
  let events: EventFollower | undefined;
  let timer: Timer | undefined;
  const texts = new Map<string, string>();
  let settle!: (value: TextOutcome) => void;
  const outcome = new Promise<TextOutcome>((resolve) => { settle = resolve; });
  const abort = () => settle({ cancelled: true });
  signal?.addEventListener("abort", abort, { once: true });
  try {
    events = followEvents(server, (event) => {
      const data = record<EventData>(event?.data) ?? {};
      const target = event?.type === "form.created" ? record(data.form)?.sessionID : data.sessionID;
      if (!sessionID || target !== sessionID) return;
      switch (event.type) {
        case "session.text.ended":
          texts.set(`${data.assistantMessageID}:${data.ordinal}`, typeof data.text === "string" ? data.text : "");
          return;
        case "permission.asked":
          void server.client.permission.reply({
            sessionID, requestID: data.id, decision: "reject", message: "Tools are not available while generating text.",
          }, timeout(replyTimeoutMs)).catch(() => {});
          return;
        case "form.created":
          void server.client.session.form.cancel({ sessionID, formID: data.form!.id }, timeout(replyTimeoutMs)).catch(() => {});
          return;
        case "session.execution.succeeded":
          return settle({ text: [...texts.values()].join("\n").trim() });
        case "session.execution.failed":
          return settle({ error: generationFailure(record<GenerationFailure>(data.error)) });
        case "session.execution.interrupted":
          return settle({ error: "OpenCode stopped the generation." });
      }
    }, { onLost: () => settle({ error: "The OpenCode event stream was lost." }) });
    const started = (async () => {
      await events.ready;
      let variant: string | undefined;
      try {
        const models = await readCatalog(server.client, { location: { directory: cwd } }, { timeoutMs: 5000 });
        const entry = models.find((listed) => listed?.providerID === parsed.providerID && listed.id === parsed.id);
        variant = chosenVariant(parsed, entry, effort, modelOptions);
      } catch { /* the model's default */ }
      const session = await server.client.session.create({
        title: "HiveVibe Code text generation", location: { directory: cwd }, model: { ...parsed, ...(variant && { variant }) },
        permissions: [rule("*", promptOnly ? "deny" : "ask")],
      }, timeout(requestTimeoutMs));
      sessionID = session.id;
      await server.client.session.prompt({
        sessionID, id: `msg_hvc_${randomUUID().replaceAll("-", "")}`, text: `${systemPrompt}\n\n${prompt}`,
      }, timeout(requestTimeoutMs));
    })();
    const result = await Promise.race([
      started.then(() => outcome, (error): TextOutcome => ({ error: error?.message || "OpenCode could not generate the text." })),
      outcome.then((value) => value.cancelled ? value : new Promise<never>(() => {})),
      new Promise<TextOutcome>((resolve) => {
        timer = setTimeout(() => resolve({ error: "OpenCode did not finish generating in time.", late: true }), textTimeoutMs);
      }),
    ]);
    if ((result.cancelled || result.late) && sessionID) {
      await server.client.session.interrupt({ sessionID }, timeout(5000)).catch(() => {});
    }
    if (result.cancelled) throw cancelled();
    if (result.error) throw new AgentError("failed", result.error);
    if (!result.text) throw new AgentError("failed", "OpenCode returned empty output.");
    return result.text;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    events?.close();
    if (sessionID) await server.client.session.remove({ sessionID }, timeout(5000)).catch(() => {});
    await server.stop().catch(() => {});
  }
}
