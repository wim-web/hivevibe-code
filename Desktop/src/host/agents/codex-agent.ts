import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { AgentError, agentEnvironment, expandHome, findAgent, launchArguments, programVersion } from "./agent-exec.ts";
import { minutes, retryBudgetMs } from "./agent-failure.ts";
import { withChatInstructions } from "./chat-instructions.ts";
import { cloudEnvironments } from "./codex-environments.ts";
import { tokenCount } from "./context-usage.ts";
import { JsonRpcProcess } from "./json-rpc.ts";
import type { JsonRpcError, JsonRpcOptions } from "./json-rpc.ts";
import { createCodexSubagents, isWorkingSubagent } from "./provider-subagents.ts";
import type { CodexItem, CodexNotificationParams, CodexTurn } from "./provider-subagents.ts";
import { mentionRange, skillMentionPattern } from "./skill-mentions.ts";
import type {
  AgentOpenOptions, AgentSession, AgentSkill, BackgroundTask, ContextUsage, ForkBoundary, McpServerEntry, Mentions,
  Question, QuestionResult, SteerInput, TurnImage, TurnInput, TurnResult
} from "./agent-adapter.ts";
import type { AgentRuntime } from "./agent-adapter.ts";
import type { AgentStatusOptions, StatusInput, StatusModelInput } from "./agent-status.ts";

// Codex through `codex app-server`, as T3 Code's CodexAdapterV2 runs it: one app-server per HiveVibe Code thread, the
// permission mode sent with every turn, and Codex's approval, app access and question requests shown as HiveVibe Code cards.

type Failure = Partial<JsonRpcError> | undefined;

interface ReasoningEffortOption {
  reasoningEffort?: string;
}

export interface CodexModel {
  id?: unknown;
  model?: unknown;
  displayName?: unknown;
  serviceTiers?: unknown;
  additionalSpeedTiers?: unknown;
  defaultServiceTier?: string;
  availableAccessPrograms?: { cyber?: unknown };
  supportedReasoningEfforts?: ReasoningEffortOption[];
  defaultReasoningEffort?: string;
  isDefault?: unknown;
  inputModalities?: unknown;
}

interface ServiceTier {
  id: string;
  name: string;
  description?: string;
}

interface CodexRequirements {
  allowedWebSearchModes?: unknown;
  allowBrowserAndComputerUse?: boolean | null;
  browserUse?: unknown;
  featureRequirements?: { browser_use_external?: boolean } | null;
}

interface NodeReplConfig {
  command?: string;
  enabled?: boolean;
  args?: string[];
  env?: Record<string, string>;
  environment_id?: string;
  enabled_tools?: string[];
  disabled_tools?: string[];
}

export interface CodexConfig {
  service_tier?: unknown;
  features?: { api_key_cyber_access_programs?: unknown; browser_use_external?: boolean };
  plugins?: Record<string, { enabled?: boolean }>;
  browser_use?: unknown;
  mcp_servers?: { node_repl?: NodeReplConfig };
  daybreak?: unknown;
  model_reasoning_summary?: string;
  developer_instructions?: unknown;
  web_search?: unknown;
}

export interface CodexAccount {
  type?: string;
  planType?: string;
}

interface AccountReadResult {
  account?: CodexAccount | null;
  requiresOpenaiAuth?: boolean;
}

interface ModelOptionChoice {
  id: string;
  label: string;
  description?: string;
}

export type CodexModelOption =
  | { id: string; label: string; type: "select"; options: ModelOptionChoice[]; currentValue?: string }
  | { id: string; label: string; type: "boolean"; currentValue?: boolean };

interface ModelOptionContext {
  config?: CodexConfig;
  account?: CodexAccount | null;
}

interface RateLimitWindow {
  usedPercent?: number;
  windowDurationMins?: number;
  resetsAt?: number;
}

interface RateLimitSnapshot {
  primary?: RateLimitWindow | null;
  secondary?: RateLimitWindow | null;
  planType?: unknown;
}

interface RateLimitsResponse {
  rateLimitsByLimitId?: Record<string, RateLimitSnapshot | undefined>;
  rateLimits?: RateLimitSnapshot;
}

interface LimitSlot {
  id: string;
  kind: string;
  usedPercent: number;
  windowMinutes?: number;
  resetsAt?: string;
}

interface InitializeResult {
  userAgent?: string;
  codexHome?: string;
}

interface ConnectOptions extends Pick<JsonRpcOptions, "onNotification" | "onRequest" | "onClose"> {
  runtime?: AgentRuntime;
  spawned?: AgentOpenOptions["spawned"];
  signal?: AbortSignal;
  privateTurn?: boolean;
  cwd?: string;
  found?: { path: string; folders: string[] };
  timeoutMs?: number;
}

interface ListedSkill {
  name?: unknown;
  path?: string;
  enabled?: boolean;
  description?: string;
  scope?: string;
  shortDescription?: string;
  interface?: { displayName?: string; shortDescription?: string };
}

interface SkillsResponse {
  data?: { cwd?: string; skills?: unknown }[];
}

export interface ThreadItem extends CodexItem {
  status?: string;
  action?: { query?: unknown; queries?: unknown; url?: unknown; pattern?: unknown };
  query?: unknown;
  changes?: unknown;
  server?: unknown;
  namespace?: unknown;
  arguments?: { title?: unknown; code?: unknown };
  appContext?: { appName?: unknown; actionName?: unknown } | null;
  delivery?: string;
  questions?: unknown;
}

interface FileChange {
  path?: unknown;
  kind?: { type?: string; move_path?: unknown };
  diff?: unknown;
}

interface FileSystemPath {
  type?: string;
  path?: string;
  pattern?: string;
  value?: { kind?: string; subpath?: unknown; path?: unknown };
}

interface PermissionProfile {
  fileSystem?: { read?: unknown; write?: unknown; entries?: unknown };
  network?: { enabled?: unknown };
}

interface ElicitationField {
  oneOf?: { const?: unknown }[];
  enum?: unknown;
  type?: string;
  title?: string;
  description?: string;
  default?: unknown;
}

interface ElicitationSchema {
  type?: string;
  properties?: Record<string, ElicitationField>;
  required?: string[];
}

interface ElicitationMeta {
  app_name?: unknown;
  appName?: unknown;
  app?: unknown;
  target?: { app?: unknown; name?: unknown };
  tool_params?: { app_name?: unknown; app?: unknown };
  connector_name?: unknown;
  connectorName?: unknown;
}

interface ElicitationParams {
  mode?: string;
  requestedSchema?: ElicitationSchema;
  _meta?: ElicitationMeta;
  message?: string;
  serverName?: string;
}

export interface CodexQuestion {
  isSecret?: boolean;
  id?: string;
  header?: unknown;
  question?: unknown;
  options?: unknown;
}

interface TokenUsage {
  last?: { inputTokens?: unknown; outputTokens?: unknown; totalTokens?: unknown };
  modelContextWindow?: unknown;
  [key: string]: unknown;
}

interface BackgroundTerminal {
  processId?: unknown;
  command?: unknown;
}

export interface BackgroundTerminalsOptions {
  read(): Promise<BackgroundTerminal[] | undefined> | BackgroundTerminal[] | undefined;
  report(tasks: BackgroundTask[]): void;
  isTurnActive?(): unknown;
  clock?(): number;
  intervalMs?: number;
  schedule?(callback: () => void, delay: number): NodeJS.Timeout;
  cancel?(timer: NodeJS.Timeout): void;
}

interface CodexError {
  additionalDetails?: unknown;
  message?: unknown;
  codexErrorInfo?: unknown;
}

interface TurnRecord extends CodexTurn {
  items?: unknown;
  error?: CodexError;
}

interface HookRun {
  entries?: unknown;
  eventName?: unknown;
  source?: unknown;
  status?: string;
}

export interface NotificationParams extends CodexNotificationParams {
  turn?: TurnRecord;
  item?: ThreadItem;
  tokenUsage?: TokenUsage;
  name?: unknown;
  status?: string;
  error?: CodexError;
  review?: { rationale?: unknown; status?: string };
  run?: HookRun;
  toModel?: string;
  fromModel?: string;
  willRetry?: boolean;
}

export interface RequestParams extends ElicitationParams {
  command?: string;
  cwd?: string;
  reason?: string;
  itemId?: string;
  grantRoot?: string;
  networkApprovalContext?: { protocol?: unknown; host?: unknown };
  proposedNetworkPolicyAmendments?: unknown;
  permissions?: PermissionProfile;
  questions?: unknown;
}

interface Run {
  signal?: AbortSignal;
  onText?(reply: string): void;
  onActivity?(label: string): void;
  text: string;
  priorProgress: string;
  pendingReports: Set<string>;
  messages: Map<string, string>;
  items: Map<string, ThreadItem>;
  activities: Map<string, string>;
  done: Promise<void>;
  resolve(): void;
  started: Promise<void>;
  bound(): void;
  turnId?: string;
  ended?: boolean;
  error?: string;
  failure?: string;
  failureCode?: string;
  hookStop?: string;
  stalled?: boolean;
  retry?: { startedAt: number; details?: string };
  retryTimer?: NodeJS.Timeout;
  waitingFor?: string[];
  interruptedChildren?: Set<string>;
  interrupting?: boolean;
  beforeSteer?: Map<string, string>;
  progress?: string;
}

interface ThreadResponse {
  isolatedDynamicTools?: boolean;
  thread?: { id: string };
}

interface ThreadParams {
  cwd: string;
  model: string;
  config: Record<string, unknown>;
  sandbox?: string;
  approvalPolicy?: ReturnType<typeof turnPermissions>["approvalPolicy"];
  ephemeral?: boolean;
  isolatedDynamicTools?: boolean;
  dynamicTools?: unknown[];
  environments?: unknown[];
  selectedCapabilityRoots?: unknown[];
  baseInstructions?: string;
  developerInstructions?: string;
}

const clientInfo = { name: "hvc", title: "HiveVibe Code", version: "1.0.0" };
const label = "Codex CLI";
const subagentInstructions = "When your answer depends on a subagent that is still working, use wait_agent and " +
  "read its report before sending your final answer.";
const chromeInstructions = "For Google Chrome extension tasks in HiveVibe Code, use node_repl js with " +
  "const chrome = await hvcChrome(profileName) and nodeRepl.write(await chrome.documentation()). " +
  "Pass the requested profile name, or omit it for a single connected profile. Follow the plugin's safety and " +
  "confirmation guidance. If unavailable or denied, report it without switching profiles or using desktop controls.";
const initializeTimeout = 30_000;
// Session setup and turn start answer promptly; silence this long means a wedged app-server.
const requestTimeout = 120_000;
// request_secret can wait an hour; keep Codex's MCP timeout above that.
const mcpToolTimeout = 65 * 60;
const statusTimeout = 28_000;
const interruptGrace = 5_000;
// T3 Code's CODEX_CAPACITY_MAX_RETRIES: how often a turn the model was too busy for starts again.
const capacityRetries = 5;
const capacityDelay = (attempt: number) => Math.min(2_000 * 2 ** (attempt - 1), 30_000);
const maxDiff = 60_000;
const limitWindowKinds = new Map<number, string>([[5 * 60, "session"], [7 * 24 * 60, "weekly"], [30 * 24 * 60, "monthly"]]);

// HiveVibe Code's effort names and Codex's. Codex calls "off" none; efforts HiveVibe Code has no name for are left out.
const toCodexEffort: Record<string, string> = {
  off: "none", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max", ultra: "ultra",
  persistent: "persistent",
};
const fromCodexEffort = Object.fromEntries(Object.entries(toCodexEffort).map(([ours, theirs]) => [theirs, ours]));

const object = <T>(value: T): value is T & object =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;
const list = <T = unknown>(value: unknown): T[] => Array.isArray(value) ? value : [];

// The desktop app supplies cua_repl's access host. A standalone app-server can still have the Chrome
// plugin's own browser client configured on node_repl (openai/codex#57641). Use only that existing service.
function chromeBanner(config: CodexConfig, policy: CodexRequirements | null, home: string | undefined, env: NodeJS.ProcessEnv) {
  // Leave managed browser sessions and site-specific restrictions to the desktop integration.
  if (policy?.allowBrowserAndComputerUse === false || policy?.featureRequirements?.browser_use_external === false ||
      policy?.browserUse != null || config.browser_use != null || config.features?.browser_use_external === false) return;
  if (typeof home !== "string" || !isAbsolute(home) || config.plugins?.["chrome@openai-bundled"]?.enabled !== true) return;
  const repl = config.mcp_servers?.node_repl;
  if (typeof repl?.command !== "string" || basename(repl.command) !== "node_repl" || repl.enabled === false ||
      (repl.environment_id && repl.environment_id !== "local") || repl.args?.length ||
      (repl.enabled_tools && !repl.enabled_tools.includes("js")) || repl.disabled_tools?.includes("js")) return;
  const vars = repl.env;
  if (vars?.CODEX_HOME !== home || !text(vars.BROWSER_USE_AVAILABLE_BACKENDS)?.split(",").includes("chrome") ||
      vars.NODE_REPL_JS_BANNER != null || env.NODE_REPL_JS_BANNER != null ||
      vars.BROWSER_USE_ACCESS_PIPE_PATH || env.BROWSER_USE_ACCESS_PIPE_PATH) return;
  try {
    if (!text(JSON.parse(vars.NODE_REPL_TRUSTED_SERVICES ?? "")?.browser)) return;
  } catch { return; }
  const client = join(home, "plugins/cache/openai-bundled/chrome/latest/scripts/browser-client.mjs");
  if (!existsSync(client)) return;
  // The REPL evaluates its banner in a separate scope. Only the lazy entry point is shared with js calls.
  return `globalThis.hvcChrome = (() => {
    let runtime;
    return async (profileName) => {
      runtime ??= import(${JSON.stringify(pathToFileURL(client).href)}).then(m => m.setupBrowserRuntime());
      const { browsers } = await runtime;
      const matches = (await browsers.list()).filter(b => b.type === "extension" && b.family === "chrome" &&
        (profileName === undefined || b.profileName === profileName));
      if (matches.length > 1) throw new Error("Multiple Chrome profiles match. Ask which profile to use.");
      if (!matches[0]?.id) throw new Error("No matching Chrome extension profile is connected.");
      return browsers.get(matches[0].id);
    };
  })();`;
}

/** Codex's codexErrorInfo as its name: "serverOverloaded", or the key of the object that carries its details. */
function errorCode(info: unknown) {
  if (typeof info === "string") return info;
  return object(info) ? Object.keys(info)[0] : undefined;
}

const appApprovals = { granular: {
  mcp_elicitations: true, request_permissions: false, rules: false, sandbox_approval: false,
  skill_approval: false,
} };

/** The approval policy, reviewer and sandbox every turn carries for T3 Code's permission modes. */
export function turnPermissions(permission: string) {
  const workspace = { type: "workspaceWrite" };
  switch (permission) {
    case "supervised":
      return { approvalPolicy: "untrusted", approvalsReviewer: "user", sandboxPolicy: { type: "readOnly" } };
    case "autoAcceptEdits":
      return { approvalPolicy: "on-request", approvalsReviewer: "user", sandboxPolicy: workspace };
    case "auto":
      return { approvalPolicy: "on-request", approvalsReviewer: "auto_review", sandboxPolicy: workspace };
    case "fullAccess":
      return {
        // `never` also rejects browser and app access prompts before HiveVibe Code sees them.
        approvalPolicy: appApprovals,
        approvalsReviewer: "user",
        sandboxPolicy: { type: "dangerFullAccess" },
      };
  }
  throw new Error("This thread has unknown permissions.");
}

export function findCodex({ binaryPath, cwd, env }: { binaryPath?: string; cwd?: string; env: NodeJS.ProcessEnv }) {
  try {
    return findAgent("codex", { binaryPath, cwd, env, label });
  } catch (error) {
    if (binaryPath || (error as AgentError).code !== "not_installed" || process.platform !== "darwin") throw error;
    // The Codex and ChatGPT desktop apps bundle the CLI without putting it on PATH.
    const bundled = ["/Applications", join(env.HOME || homedir(), "Applications")].flatMap((folder) => [
      join(folder, "Codex.app/Contents/Resources/codex"),
      join(folder, "Codex.app/Contents/MacOS/codex"),
      join(folder, "ChatGPT.app/Contents/Resources/codex-cli/bin/codex"),
    ]);
    for (const candidate of bundled.filter((path) => existsSync(path))) {
      try { return findAgent("codex", { binaryPath: candidate, cwd, env, label }); } catch { /* try the next app */ }
    }
    throw error;
  }
}

/** Starts `codex app-server` and completes the initialize handshake. */
async function connect(
  { runtime = {}, cwd, found, onNotification, onRequest, onClose, spawned, signal, privateTurn, timeoutMs = initializeTimeout }: ConnectOptions
) {
  signal?.throwIfAborted();
  const env = runtime.env ?? process.env;
  const { path, folders } = found ?? findCodex({ binaryPath: runtime.binaryPath, cwd, env });
  // T3 unsubscribes only when it unloads a thread; Codex's own unload delay would stack on that.
  const args = ["app-server", "-c", "thread_unload_delay_secs=0", ...launchArguments(runtime.launchArgs)];
  if (privateTurn) {
    for (const feature of ["plugins", "apps", "hooks", "browser_use", "browser_use_external", "computer_use",
      "image_generation", "multi_agent", "multi_agent_v2", "skill_mcp_dependency_install", "memories", "goals"]) {
      args.push("-c", `features.${feature}=false`);
    }
    args.push("-c", 'approval_policy="never"', "-c", 'sandbox_mode="read-only"', "-c", 'allow_login_shell=false',
      "-c", 'shell_environment_policy.inherit="core"');
  }
  const extra = runtime.home ? { CODEX_HOME: expandHome(runtime.home, env) } : {};
  const childEnv = agentEnvironment({ env, folders, extra });
  function abort() { void rpc.close(); }
  const rpc = new JsonRpcProcess({
    path, args, cwd, env: childEnv, label: "Codex app-server", onNotification, onRequest,
    onClose(error) {
      signal?.removeEventListener("abort", abort);
      onClose?.(error);
    },
  });
  const pid = rpc.start();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    if (pid !== undefined) spawned?.(pid);
    let initialized: InitializeResult | undefined;
    try {
      initialized = await rpc.call<InitializeResult>("initialize", {
        clientInfo,
        capabilities: { experimentalApi: true, optOutNotificationMethods: ["turn/diff/updated"] },
      }, { timeoutMs });
    } catch (error) {
      if ((error as JsonRpcError).rpcCode !== -32600 || !/already initialized/i.test((error as JsonRpcError).message)) throw error;
    }
    await rpc.notify("initialized");
    return { rpc, path, env: childEnv, initialized: initialized ?? {} };
  } catch (error) {
    await rpc.close();
    signal?.throwIfAborted();
    throw error;
  }
}

type Connection = Awaited<ReturnType<typeof connect>>;

async function listModels(rpc: JsonRpcProcess, timeoutMs: number) {
  const models: CodexModel[] = [];
  const cursors = new Set<string | undefined>();
  let cursor: string | undefined;
  do {
    const page = await rpc.call<{ data?: unknown; nextCursor?: unknown } | undefined>("model/list", cursor ? { cursor } : {}, { timeoutMs });
    models.push(...list<CodexModel>(page?.data).filter(object));
    cursor = text(page?.nextCursor);
    if (cursors.has(cursor)) break;
    cursors.add(cursor);
  } while (cursor);
  return models;
}

const modelID = (model: CodexModel) => text(model.model) ?? text(model.id);

// T3's names: "gpt-5.5-codex" reads "GPT-5.5-Codex".
const modelName = (name: string) => name.replace(/^gpt/i, "GPT").replace(/-([a-z])/g, (_, letter) => "-" + letter.toUpperCase());

function planLabel(planType?: string) {
  switch (planType) {
    case "free": return "ChatGPT Free Subscription";
    case "go": return "ChatGPT Go Subscription";
    case "plus": return "ChatGPT Plus Subscription";
    case "pro": return "ChatGPT Pro 200 Subscription";
    case "prolite": return "ChatGPT Pro 100 Subscription";
    case "promax": return "ChatGPT Pro 500 Subscription";
    case "self_serve_business_prolite": return "ChatGPT Business Premium Subscription";
    case "team":
    case "self_serve_business_usage_based":
    case "business": return "ChatGPT Business Subscription";
    case "ent26":
    case "enterprise_cbp_automation":
    case "enterprise_cbp_usage_based":
    case "enterprise": return "ChatGPT Enterprise Subscription";
    case "edu":
    case "edu_plus":
    case "edu_pro": return "ChatGPT Edu Subscription";
    case "unknown": return "ChatGPT Subscription";
  }
}

function accountLabel(account?: CodexAccount | null) {
  if (account?.type === "apiKey") return "OpenAI API Key";
  if (account?.type === "amazonBedrock") return "Amazon Bedrock";
  if (account?.type === "chatgpt") return planLabel(account.planType);
}

function supportsLimits(account?: CodexAccount | null) {
  return account?.type === "chatgpt";
}

function probeFolder(cwd: string | undefined, env: NodeJS.ProcessEnv) {
  return cwd && isAbsolute(cwd) && existsSync(cwd) ? cwd : env.HOME || homedir();
}

function subscriptionLimits(response?: RateLimitsResponse) {
  // rateLimits is the legacy single-bucket view. The newer map distinguishes Codex usage from other allowances.
  const snapshot = response?.rateLimitsByLimitId?.codex ?? response?.rateLimits;
  if (!object(snapshot)) return { error: "unavailable" };
  const windows: LimitSlot[] = [];
  for (const id of ["primary", "secondary"] as const) {
    const entry = snapshot[id];
    if (!Number.isFinite(entry?.usedPercent)) continue;
    const windowMinutes = entry!.windowDurationMins;
    const kind = limitWindowKinds.get(windowMinutes!) ?? "other";
    const resetsAt = Number.isSafeInteger(entry!.resetsAt) && new Date(entry!.resetsAt! * 1000).toJSON();
    windows.push({
      id, kind, usedPercent: Math.min(100, Math.max(0, entry!.usedPercent!)),
      ...(Number.isSafeInteger(windowMinutes) && windowMinutes! > 0 && { windowMinutes }),
      ...(resetsAt && { resetsAt }),
    });
  }
  const plan = text(snapshot.planType);
  return { ...(plan && { plan }), windows };
}

export async function readCloudEnvironments({ runtime, cwd }: AgentStatusOptions) {
  const { rpc } = await connect({ runtime, cwd: probeFolder(cwd, runtime.env ?? process.env), timeoutMs: 10_000 });
  try {
    return await cloudEnvironments(rpc);
  } finally {
    await rpc.close();
  }
}

export async function readLimits({ runtime = {}, cwd }: Partial<AgentStatusOptions> = {}): Promise<StatusInput> {
  const deadline = Date.now() + statusTimeout;
  const remaining = () => Math.max(1, deadline - Date.now());
  const { rpc } = await connect({ runtime, cwd: probeFolder(cwd, runtime.env ?? process.env), timeoutMs: remaining() });
  try {
    const account = await rpc.call<AccountReadResult>("account/read", { refreshToken: false }, { timeoutMs: remaining() });
    if (!account?.account && account?.requiresOpenaiAuth) return { error: "signed_out" };
    if (!supportsLimits(account?.account)) return { error: "unavailable" };
    return subscriptionLimits(await rpc.call<RateLimitsResponse>("account/rateLimits/read", undefined, { timeoutMs: remaining() }));
  } finally {
    await rpc.close();
  }
}

// Codex's id for its standard speed, which turn/start takes to switch a faster tier off.
const standardTier = "default";
// T3 Code's SERVICE_TIER_DESCRIPTIONS: its wording replaces Codex's for these tiers.
const tierDescriptions: Record<string, string> = { ultrafast: "Even faster, more expensive" };
// T3 Code's CYBER_ACCESS_PROGRAM_LABELS.
const cyberAccessLabels: Record<string, string> = { standard: "Standard", daybreakBlue: "Daybreak Blue", daybreakRed: "Daybreak Red" };

/** The faster speeds Codex lists for a model, as T3 Code's mapCodexModelCapabilities reads them. */
function serviceTiers(model: CodexModel) {
  const tiers = list<Record<string, unknown>>(model.serviceTiers).filter((tier) => object(tier) && text(tier.id));
  const listed: ServiceTier[] = tiers.length
    ? tiers.map((tier) => ({ id: text(tier.id)!, name: text(tier.name) ?? text(tier.id)!, description: text(tier.description) }))
    // Codex before `serviceTiers` named only the ids.
    : (list(model.additionalSpeedTiers).map(text).filter(Boolean) as string[]).map((id) => ({ id, name: id === "fast" ? "Fast" : id }));
  return listed.filter(({ id }) => id !== standardTier).map(({ id, name, description }) => {
    const shown = tierDescriptions[id] ?? description;
    return { id, label: name, ...(shown && { description: shown }) };
  });
}

/**
 * The speed a model runs at without a choice, as T3 Code's applyConfiguredCodexServiceTier picks it: `service_tier`
 * in the user's Codex config when the model offers it ("fast" also names Codex's "priority" tier), else the
 * catalog's default for the model, else the standard speed.
 */
function defaultServiceTier(model: CodexModel, tiers: { id: string }[], configured: unknown) {
  const ids = [standardTier, ...tiers.map(({ id }) => id)];
  const fromConfig = text(configured) && ids.find((id) => id === configured || (configured === "fast" && id === "priority"));
  return fromConfig ?? (ids.includes(model.defaultServiceTier!) ? model.defaultServiceTier : standardTier);
}

/**
 * The options Codex offers for a model besides its effort, as T3 Code's mapCodexModelCapabilities,
 * applyConfiguredCodexServiceTier and applyConfiguredCodexCyberAccess describe them: its speeds, and the cyber access
 * programs it lists unless an API key account has them turned off. `config` is the user's Codex config, when read.
 */
export function codexModelOptions(model: CodexModel | undefined, { config, account }: ModelOptionContext = {}) {
  const options: CodexModelOption[] = [];
  const tiers = serviceTiers(model ?? {});
  if (tiers.length) {
    options.push({
      id: "serviceTier", label: "Service Tier", type: "select",
      options: [{ id: standardTier, label: "Standard" }, ...tiers],
      currentValue: defaultServiceTier(model!, tiers, config?.service_tier),
    });
  }
  const programs = [...new Set(list(model?.availableAccessPrograms?.cyber).map(text).filter(Boolean) as string[])];
  const turnedOff = account?.type === "apiKey" && (!config || config.features?.api_key_cyber_access_programs === false);
  if (programs.length && !turnedOff) {
    const ids = programs.includes("standard") ? programs : ["standard", ...programs];
    // `daybreak = true` prefers a Daybreak program, Blue before Red, as Codex does.
    const daybreak = config?.daybreak === true ? ["daybreakBlue", "daybreakRed"].find((id) => ids.includes(id)) : undefined;
    options.push({
      id: "cyberAccessProgram", label: "Cyber Access", type: "select",
      options: ids.map((id) => ({ id, label: cyberAccessLabels[id] ?? id })),
      // Without the config the default is unknown, so none is marked.
      ...(config && { currentValue: daybreak ?? (programs.includes("standard") ? "standard" : programs[0]) }),
    });
  }
  return options;
}

/** The chosen value of an option the model offers, or undefined when it offers no such option or value. */
function offeredValue(options: CodexModelOption[], chosen: Record<string, unknown> | undefined, id: string) {
  const value = chosen?.[id];
  const option = options.find((entry) => entry.id === id);
  if (option?.type === "select") return option.options.some((entry) => entry.id === value) ? value : undefined;
  return option?.type === "boolean" && typeof value === "boolean" ? value : undefined;
}

function statusModel(model: CodexModel, context: ModelOptionContext) {
  const id = modelID(model);
  if (!id) return;
  const efforts = [...new Set(list<ReasoningEffortOption>(model.supportedReasoningEfforts)
    .map((option) => fromCodexEffort[option?.reasoningEffort!]).filter(Boolean))];
  const defaultEffort = fromCodexEffort[model.defaultReasoningEffort!];
  const options = codexModelOptions(model, context);
  return {
    id,
    name: modelName(text(model.displayName) ?? id),
    ...(efforts.length && { efforts }),
    ...(defaultEffort && efforts.includes(defaultEffort) && { defaultEffort }),
    ...(options.length && { options }),
    ...(model.isDefault === true && { isDefault: true }),
  };
}

/**
 * Whether Codex is installed and signed in, and its models. It reads Codex's local state and model catalog only, sends
 * no prompt, and stops the app-server before returning.
 */
export async function status({ runtime = {}, cwd }: Partial<AgentStatusOptions> = {}): Promise<StatusInput> {
  const env = runtime.env ?? process.env;
  const folder = probeFolder(cwd, env);
  const deadline = Date.now() + statusTimeout;
  const remaining = () => Math.max(1, deadline - Date.now());
  let found: ReturnType<typeof findCodex>;
  try {
    found = findCodex({ binaryPath: runtime.binaryPath, cwd: folder, env });
  } catch (error) {
    return { installed: false, auth: "unknown", models: [], error: (error as Error).message };
  }
  const version = (connection?: Connection) => connection?.initialized.userAgent?.match(/\/(\d+\.\d+\.\d+[^\s]*)/)?.[1] ??
    programVersion(found.path, { env: connection?.env ?? agentEnvironment({ env, folders: found.folders }) });
  let connection: Connection | undefined;
  try {
    connection = await connect({ runtime, cwd: folder, found, timeoutMs: remaining() });
    const { rpc } = connection;
    const account = await rpc.call<AccountReadResult>("account/read", { refreshToken: false }, { timeoutMs: remaining() });
    const known = version(connection);
    const installed = { installed: true, ...(known && { version: known }), executablePath: found.path };
    if (!account?.account && account?.requiresOpenaiAuth) {
      const home = runtime.home && expandHome(runtime.home, env);
      const login = home ? `\`codex login\` with CODEX_HOME set to ${JSON.stringify(home)}` : "`codex login`";
      return {
        ...installed, auth: "unauthenticated", models: [],
        error: `Codex CLI is not authenticated. Run ${login} and try again.`,
      };
    }
    const authLabel = accountLabel(account?.account);
    const signedIn = {
      ...installed, auth: account?.account ? "authenticated" : "unknown", ...(authLabel && { authLabel }),
      supportsLimits: supportsLimits(account?.account),
    };
    try {
      const [models, config] = await Promise.all([
        listModels(rpc, remaining()),
        rpc.call<{ config?: CodexConfig } | undefined>("config/read", { cwd: folder, includeLayers: false }, { timeoutMs: remaining() })
          .catch(() => undefined),
      ]);
      const context = { config: object(config?.config) ? config.config : undefined, account: account?.account };
      return { ...signedIn, models: models.map((model) => statusModel(model, context)).filter(Boolean) as StatusModelInput[] };
    } catch {
      return { ...signedIn, models: [], error: "Codex did not return its model catalog in time." };
    }
  } catch (error) {
    // Old CLIs can exit before initialize reports the version.
    const known = version(connection);
    return {
      installed: true, ...(known && { version: known }), auth: "unknown", models: [],
      error: (error as Failure)?.code === "timeout" ? "Timed out while checking Codex app-server provider status."
        : `Codex app-server provider probe failed: ${String((error as Failure)?.message || "unknown error").replace(/\.$/, "")}.`,
    };
  } finally {
    await connection?.rpc.close();
  }
}

/** T3 Code's parseCodexSkillsListResponse: the skills `skills/list` found for the thread's folder. */
export function codexSkills(response: SkillsResponse | undefined, cwd: string): AgentSkill[] {
  const data = list<NonNullable<SkillsResponse["data"]>[number]>(response?.data);
  const entry = data.find((item) => item?.cwd === cwd);
  return (entry ? list<ListedSkill>(entry.skills) : data.flatMap((item) => list<ListedSkill>(item?.skills))).flatMap((skill) => {
    if (!object(skill) || typeof skill.name !== "string" || !skill.name) return [];
    const shortDescription = skill.shortDescription ?? skill.interface?.shortDescription ?? undefined;
    return [{
      name: skill.name,
      path: skill.path,
      enabled: skill.enabled,
      ...(skill.description && { description: skill.description }),
      ...(skill.scope && { scope: skill.scope }),
      ...(skill.interface?.displayName && { displayName: skill.interface.displayName }),
      ...(shortDescription && { shortDescription }),
    }];
  });
}

/**
 * Codex reads a skill only as `$name`, and the composer also takes other currency signs (T3 Code's
 * codexSkillMentionText). Only the part the user typed changes.
 */
export function codexSkillMentionText(prompt: string, range?: Mentions) {
  const { from, to } = mentionRange(range, prompt);
  return prompt.slice(0, from) + prompt.slice(from, to).replace(skillMentionPattern, "$1$$$2") + prompt.slice(to);
}

function userInput(prompt: string, images: TurnImage[] = []) {
  return [
    ...(prompt ? [{ type: "text", text: prompt, text_elements: [] }] : []),
    ...images.map(({ mimeType, data }) => ({ type: "image", url: `data:${mimeType};base64,${data}` })),
  ];
}

function shortPath(path: unknown, cwd: string) {
  if (typeof path !== "string") return "";
  const local = isAbsolute(path) ? relative(cwd, path) : path;
  return local && !local.startsWith("..") && !isAbsolute(local) ? local : path;
}

function oneLine(value: unknown, limit = 160) {
  const line = String(value).replace(/\s+/g, " ").trim();
  return line.length > limit ? line.slice(0, limit - 1) + "…" : line;
}

// Codex runs commands as `/bin/zsh -lc '…'`; show the script, as T3 Code does, when the quoting is whole.
function commandText(command: string) {
  let tokens: string[];
  try { tokens = launchArguments(command); } catch { return command; }
  const shell = tokens.length === 3 && ["bash", "zsh", "sh", "dash", "fish"].includes(basename(tokens[0]!));
  return shell && ["-c", "-lc"].includes(tokens[1]!) && tokens[2]!.trim() ? tokens[2]! : command;
}

function webSearchQuery(item: ThreadItem) {
  const action: NonNullable<ThreadItem["action"]> = object(item.action) ? item.action : {};
  return text(item.query) ?? text(action.query) ?? text(list(action.queries).join(", ")) ?? text(action.url) ??
    text(action.pattern);
}

/**
 * What a call to Codex's JavaScript REPL is doing, as T3 Code's dynamicToolTitle tells it: the browser and Computer Use
 * plugins run every step through this one tool and describe each call in its `title` argument.
 */
function replTitle(name: string | undefined, item: ThreadItem) {
  if (!name || !["js", "cua_repl/js", "node_repl/js"].includes(name)) return;
  const args: NonNullable<ThreadItem["arguments"]> = object(item.arguments) ? item.arguments : {};
  const computer = name === "cua_repl/js" ||
    typeof args.code === "string" && /\bsky\s*\.|["']@oai\/sky["']/.test(args.code);
  return oneLine(text(args.title) ?? (computer ? "Computer use" : "Run JavaScript"));
}

/** The short line the app shows while a tool runs. */
function activityLabel(item: ThreadItem | undefined, cwd: string) {
  const named = (...parts: unknown[]) => parts.filter((part) => typeof part === "string" && part).join("/") || undefined;
  switch (item?.type) {
    case "commandExecution":
      return text(item.command) && oneLine(commandText(item.command!));
    case "fileChange": {
      const paths = list<FileChange>(item.changes).map((change) => shortPath(change?.path, cwd)).filter(Boolean);
      return paths.length ? `edit ${paths[0]}` + (paths.length > 1 ? ` and ${paths.length - 1} more` : "") : "edit";
    }
    case "mcpToolCall": {
      // A connector names itself and its action, as T3 Code's mcpToolPresentation shows them.
      const app: NonNullable<ThreadItem["appContext"]> = object(item.appContext) ? item.appContext : {};
      return replTitle(named(item.server, item.tool), item) ??
        named(text(app.appName) ?? item.server, text(app.actionName) ?? item.tool);
    }
    case "dynamicToolCall": {
      const name = named(item.namespace, item.tool);
      return replTitle(name, item) ?? name;
    }
    case "webSearch": {
      const query = webSearchQuery(item);
      return query ? `web search: ${oneLine(query)}` : "web search";
    }
  }
}

function changeDetails(changes: unknown, cwd: string) {
  const lines = list<FileChange>(changes).map((change) => {
    const kind = change?.kind?.type ?? "update";
    const move = kind === "update" && change.kind!.move_path ? ` -> ${shortPath(change.kind!.move_path, cwd)}` : "";
    return `${kind} ${shortPath(change?.path, cwd)}${move}`;
  });
  if (!lines.length) return ["(changes not shown)"];
  let diff = list<FileChange>(changes).map((change) => typeof change?.diff === "string" ? change.diff.replace(/\n?$/, "\n") : "")
    .join("\n").trimEnd();
  if (diff.length > maxDiff) diff = diff.slice(0, maxDiff) + "\n… (diff shortened)";
  return [...lines, ...(diff ? ["", diff] : [])];
}

function fileSystemPath(path: FileSystemPath | string | undefined): string {
  if (typeof path === "string") return path;
  if (path?.type === "path") return path.path!;
  if (path?.type === "glob_pattern") return path.pattern!;
  const special = path?.value;
  switch (special?.kind) {
    case "root": return "/ (entire filesystem)";
    case "slash_tmp": return "/tmp";
    case "tmpdir": return "temporary directory";
    case "minimal": return "minimal system paths";
    case "project_roots": return ["project roots", special.subpath].filter(Boolean).join("/");
  }
  return [special?.path, special?.subpath].filter(Boolean).join("/") || "unknown path";
}

function permissionLines(permissions?: PermissionProfile) {
  // Codex may list a path both in the legacy read/write lists and in `entries`.
  const lines = new Set<string>();
  const files: NonNullable<PermissionProfile["fileSystem"]> = object(permissions?.fileSystem) ? permissions.fileSystem : {};
  for (const access of ["read", "write"] as const) {
    for (const path of list<FileSystemPath | string>(files[access])) lines.add(`${access} ${fileSystemPath(path)}`);
  }
  for (const entry of list<{ access?: unknown; path?: FileSystemPath | string }>(files.entries)) lines.add(`${entry?.access} ${fileSystemPath(entry?.path)}`);
  if (permissions?.network?.enabled) lines.add("network");
  return [...lines];
}

function permissionTool(lines: string[]) {
  if (lines.some((line) => line.startsWith("write "))) return "write access";
  if (lines.some((line) => line.startsWith("read "))) return "read access";
  return lines.includes("network") ? "network access" : "access";
}

// MCP elicitation answers, as T3 Code's CodexMcpElicitation.ts builds them for Computer Use and app access prompts.
function persistence(value: unknown) {
  const lower = String(value).toLowerCase();
  if (lower.includes("session")) return "session";
  if (["always", "permanent", "forever", "persistent"].some((word) => lower.includes(word))) return "always";
}

function elicitationForm(params: ElicitationParams) {
  const schema = params.requestedSchema;
  if (params.mode === "url" || !object(schema)) return;
  if (schema.properties !== undefined && !object(schema.properties)) return;
  if (schema.required != null && !Array.isArray(schema.required)) return;
  return schema;
}

function fieldOptions(field?: ElicitationField) {
  const values = Array.isArray(field?.oneOf) ? field.oneOf.map((option) => option?.const) : list(field?.enum);
  return values.filter((value): value is string => typeof value === "string");
}

const allowOnce = /^(?:once|accept|approve|allow)(?:[_\s-]*(?:once(?:[_\s-]*only)?|this[_\s-]*time))?$/i;

/** Accepts the request for this time only, or cancels it when HiveVibe Code cannot fill in the form. */
export function elicitationAcceptance(params: ElicitationParams) {
  // HiveVibe Code cannot answer a page, and `decline` would be saved as the user's refusal.
  if (params.mode === "url") return { action: "cancel" };
  const form = elicitationForm(params);
  const content: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(form?.properties ?? {})) {
    const once = fieldOptions(field).find((value) => allowOnce.test(value.trim()) && !persistence(value));
    const remembers = persistence(key) || key.toLowerCase() === "persist" || persistence(field?.title ?? "") ||
      persistence(field?.description ?? "");
    if (once) content[key] = once;
    else if (field?.type === "boolean" && remembers) content[key] = false;
    else if (field?.default !== undefined && field.default !== null) content[key] = field.default;
  }
  if (form?.required?.some((key) => !Object.hasOwn(content, key))) return { action: "cancel" };
  return { action: "accept", ...(form && { content }) };
}

function elicitationApp(params: ElicitationParams) {
  const meta: ElicitationMeta = object(params._meta) ? params._meta : {};
  return [
    meta.app_name, meta.appName, meta.app, meta.target?.app, meta.target?.name, meta.tool_params?.app_name,
    meta.tool_params?.app, params.message?.match(/^Allow ChatGPT to use (.+?)\?$/i)?.[1], meta.connector_name,
    meta.connectorName, params.serverName,
  ].map(text).find(Boolean) ?? "app access";
}

/** Codex's request_user_input questions as HiveVibe Code question cards. */
function askQuestions(questions: CodexQuestion[]): Question[] {
  return questions.map((question) => ({
    header: text(question.header) ?? "Question",
    prompt: text(question.question) ?? text(question.header) ?? "Codex has a question.",
    options: list<{ label?: string; description?: string }>(question.options).filter((option) => text(option?.label)).map((option) => ({
      label: option.label!, ...(text(option.description) && { description: option.description }),
    })),
  }));
}

// Newer Codex versions can include questions on the final message instead of a live tool request.
// A later turn/completed replays item/completed, so take each item only once, after the last steer.
function messageQuestions(run: Run) {
  const questions: (Question & { id: string })[] = [];
  for (const [id, item] of run.items) {
    if (item.type !== "agentMessage" || item.delivery !== "async" || run.beforeSteer?.has(id)) continue;
    for (const question of list<{ title?: unknown; options?: unknown }>(item.questions)) {
      const prompt = text(question?.title);
      if (!prompt || prompt.length > 4000 || questions.length >= 12) return [];
      const options = list(question.options).map(text) as string[];
      if (options.length > 100 || options.some(label => !label || label.length > 4000)) return [];
      questions.push({ id: String(questions.length + 1), header: "Question", prompt,
        options: options.map(label => ({ label })), multiSelect: false });
    }
  }
  return questions;
}

/** The card's answers in Codex's shape, by Codex's question ids. */
function codexAnswers(questions: CodexQuestion[], result: QuestionResult | undefined) {
  if (result?.status !== "answered") return {};
  const answers: Record<string, { answers: string[] }> = {};
  for (const answer of list<NonNullable<QuestionResult["answers"]>[number]>(result.answers)) {
    const question = questions[Number(answer?.questionID) - 1];
    if (typeof question?.id !== "string") continue;
    const values = typeof answer.text === "string" ? [answer.text] : list(answer.selected);
    answers[question.id] = { answers: values.map(String) };
  }
  return answers;
}

function mcpEntry(mcp: McpServerEntry): [string, Record<string, unknown>] {
  // Codex splits config override keys on every dot.
  const name = typeof mcp.name === "string" && /^[A-Za-z0-9_-]+$/.test(mcp.name) ? mcp.name : "hvc";
  const authorization = mcp.headers?.Authorization;
  return [`mcp_servers.${name}`, {
    url: mcp.url,
    ...(typeof authorization === "string" && { http_headers: { Authorization: authorization } }),
    tool_timeout_sec: mcpToolTimeout,
  }];
}

/**
 * How full Codex's context is, from thread/tokenUsage/updated as T3 Code reads it: the last model call's total tokens
 * (its whole input and output) against the model's context window, when Codex reports one.
 */
export function codexContextUsage(tokenUsage?: TokenUsage | null): ContextUsage | undefined {
  if (!object(tokenUsage) || !object(tokenUsage.last)) return undefined;
  const { last } = tokenUsage;
  const input = tokenCount(last.inputTokens);
  const output = tokenCount(last.outputTokens);
  const usedTokens = tokenCount(last.totalTokens) ??
    (input === undefined && output === undefined ? undefined : (input ?? 0) + (output ?? 0));
  if (usedTokens === undefined) return undefined;
  const maxTokens = tokenCount(tokenUsage.modelContextWindow);
  return { usedTokens, ...(maxTokens! > 0 && { maxTokens }) };
}

/** Opens a HiveVibe Code thread on Codex. A saved thread resumes now; a new one starts with its first turn. */
/**
 * Codex's background terminals: commands its unified exec left running past their call, which the app shows as its
 * background commands. T3 Code shows none for Codex; Codex lists them in its experimental
 * thread/backgroundTerminals API, which has no notification. Poll while a turn or terminal runs and refresh at turn
 * completion. `report` gets [{ id, kind: "command", label, startedAt, command }] whenever they change.
 * A Codex without the API reads as having none.
 */
export function codexBackgroundTerminals({ read, report, isTurnActive = () => false, clock = Date.now, intervalMs = 3000,
  schedule = setTimeout, cancel = clearTimeout }: BackgroundTerminalsOptions) {
  const firstSeen = new Map<string, number>();
  let reported = "[]";
  let timer: NodeJS.Timeout | undefined;
  let reading: Promise<void> | undefined;
  let unsupported = false;
  let stopped = false;

  function publish(terminals: BackgroundTerminal[]) {
    if (stopped) return;
    const seen = new Map<string, number>();
    const tasks: BackgroundTask[] = [];
    for (const terminal of terminals.slice(0, 50)) {
      const id = terminal?.processId;
      if (typeof id !== "string" || !id || seen.has(id)) continue;
      const command = typeof terminal.command === "string" ? terminal.command.trim() : "";
      seen.set(id, firstSeen.get(id) ?? clock());
      tasks.push({ id, kind: "command", label: command.slice(0, 500), startedAt: seen.get(id)!, ...(command && { command }) });
    }
    firstSeen.clear();
    for (const [id, at] of seen) firstSeen.set(id, at);
    const json = JSON.stringify(tasks);
    if (json !== reported) {
      reported = json;
      report(tasks);
    }
  }

  function schedulePoll() {
    if (timer || reading || unsupported || stopped || !(isTurnActive() || firstSeen.size)) return;
    timer = schedule(() => { timer = undefined; void refresh(); }, intervalMs);
    timer?.unref?.();
  }

  async function refresh() {
    if (reading) await reading;
    if (unsupported || stopped) return;
    reading ??= (async () => {
      if (timer) cancel(timer);
      timer = undefined;
      try {
        publish(await read() ?? []);
      } catch (error) {
        if ((error as Failure)?.rpcCode === -32601 || /method not found|unknown variant|experimental/i.test((error as Failure)?.message ?? "")) {
          unsupported = true;
          publish([]);
        }
      }
    })().finally(() => {
      reading = undefined;
      schedulePoll();
    });
    return reading;
  }

  return {
    refresh,
    schedulePoll,
    get unsupported() { return unsupported; },
    stop() {
      stopped = true;
      if (timer) cancel(timer);
      timer = undefined;
    },
  };
}

export async function open(options: AgentOpenOptions, overrides: Record<string, unknown> = {}): Promise<AgentSession> {
  const { cwd, model, effort, modelOptions, permission, interactionMode, mcp, runtime, host } = options;
  const retryBudget = (overrides.retryBudgetMs as number | undefined) ?? retryBudgetMs;
  const retryDelay = (overrides.capacityDelay as ((attempt: number) => number) | undefined) ?? capacityDelay;
  const privateTurn = options.privateTurn === true;
  const readOnly = privateTurn || options.readOnly === true;
  const policy = readOnly
    ? { approvalPolicy: privateTurn ? "never" : appApprovals, approvalsReviewer: "user",
      sandboxPolicy: { type: "readOnly", networkAccess: !privateTurn } }
    : turnPermissions(permission);
  let codexEffort: string | undefined = toCodexEffort[effort!];
  // The chosen speed and cyber access program, sent with every turn once the catalog shows the model offers them.
  const chosenOptions: Record<string, unknown> = {};
  const fullAccess = !readOnly && permission === "fullAccess";
  let threadId: string | undefined = !privateTurn && typeof options.session === "string" && options.session ? options.session : undefined;
  // T3 Code's resume fallback: Codex could not resume the saved thread, so the first turn starts a new one, which the
  // worker gives the thread's history.
  let lost = false;
  let starting: Promise<void> | undefined;
  let active: Run | undefined;
  let closed = false;
  // Late notifications from a turn that already ended must not bind to the next one.
  const endedTurns = new Set();
  // The app shows one card at a time, and Codex can ask about parallel tool calls at once.
  let cards: Promise<unknown> = Promise.resolve();
  const oneCard = <T>(show: () => T | Promise<T>) => {
    const shown = cards.then(show);
    cards = shown.catch(() => {});
    return shown;
  };

  const running = () => active && !active.ended ? active : undefined;
  // Codex's own subagents (spawnAgent), each a child thread in hvc, as T3 Code's CodexAdapterV2 tracks them.
  const subagents = createCodexSubagents(host, { activityLabel: (item) => activityLabel(item, cwd) });
  // Its background terminals, which the app shows as background commands while they run.
  const terminals = codexBackgroundTerminals({
    isTurnActive: () => active?.turnId && !active.ended && !active.waitingFor,
    read: async () => {
      if (!threadId) return [];
      const response = await rpc.call<{ data?: BackgroundTerminal[] } | undefined>("thread/backgroundTerminals/list", { threadId, limit: 50 },
        { timeoutMs: requestTimeout });
      // Codex runs them as `/bin/zsh -lc '…'`: they show as the script, as commands do.
      return (Array.isArray(response?.data) ? response.data : [])
        .map((terminal) => typeof terminal?.command === "string" ? { ...terminal, command: commandText(terminal.command) } : terminal);
    },
    report: (tasks) => host.backgroundTasks?.(tasks),
  });

  // Codex retries a dropped stream itself and reports each attempt. As in T3 Code, the whole episode gets ten
  // minutes: only new model output ends it, and a turn still retrying by then fails with what Codex last said.
  function watchRetry(run: Run, details?: string) {
    run.retry ??= { startedAt: Date.now() };
    if (details) run.retry.details = details;
    if (run.retryTimer || run.ended) return;
    run.retryTimer = setTimeout(() => {
      run.retryTimer = undefined;
      if (run.ended) return;
      run.stalled = true;
      if (run.turnId) {
        void rpc.call("turn/interrupt", { threadId, turnId: run.turnId }, { timeoutMs: interruptGrace }).catch(() => {});
      }
      finish(run, `Codex kept retrying for ${minutes(retryBudget)} without an answer` +
        (run.retry?.details ? `: ${run.retry.details}` : "."));
    }, Math.max(0, run.retry.startedAt + retryBudget - Date.now()));
    run.retryTimer.unref?.();
  }

  function recovered(run: Run) {
    if (!run.retry) return;
    clearTimeout(run.retryTimer);
    run.retryTimer = undefined;
    run.retry = undefined;
  }

  // The user's MCP servers that failed to start, by name, until a turn shows them (T3 Code's MCP startup notice).
  const mcpFailures = new Map();
  const shownMcpFailures = new Map();
  function showMcpFailures() {
    if (!running()) return;
    for (const [name, reason] of mcpFailures) {
      mcpFailures.delete(name);
      if (shownMcpFailures.get(name) === reason) continue;
      shownMcpFailures.set(name, reason);
      host.notice?.("warning", `MCP server ${name} failed to start${reason ? `: ${reason}` : "."}`);
    }
  }

  function finish(run: Run, error?: string) {
    if (run.ended) return;
    run.ended = true;
    clearTimeout(run.retryTimer);
    run.retryTimer = undefined;
    if (run.turnId) endedTurns.add(run.turnId);
    if (error && !run.error) run.error = error;
    run.resolve();
  }

  function remainingMessages(run: Run) {
    const messages: [string, string][] = [];
    for (const [id, value] of run.messages) {
      // Codex deltas extend an item, and item/completed or turn/completed can repeat the whole item.
      const saved = run.beforeSteer?.get(id);
      const rest = saved && value.startsWith(saved) ? value.slice(saved.length) : value;
      if (rest.trim()) messages.push([id, rest]);
    }
    return messages;
  }

  function progressSoFar(run: Run) {
    return [run.priorProgress, ...remainingMessages(run).map(([, value]) => value)].filter(Boolean).join("\n\n");
  }

  function notifyText(run: Run, ended = false) {
    const messages = remainingMessages(run);
    const hasAnswer = messages.some(([id]) => {
      const phase = run.items.get(id)?.phase;
      return phase === "final_answer" || (ended && phase === "partial_answer");
    });
    const answer: string[] = [], progress: string[] = [];
    for (const [id, value] of messages) {
      if (hasAnswer && run.items.get(id)?.phase === "commentary") progress.push(value);
      else answer.push(value);
    }
    run.progress = [run.priorProgress, ...progress].filter(Boolean).join("\n\n");
    const reply = answer.join("\n\n");
    if (reply === run.text) return;
    run.text = reply;
    run.onText?.(reply);
  }

  function bind(run: Run, turnId: string) {
    run.turnId = turnId;
    terminals.schedulePoll();
    run.bound();
    showMcpFailures();
    if (run.signal?.aborted) void interrupt(run);
  }

  // The running turn a notification belongs to; the first one names the turn when turn/start has not answered yet.
  function runFor(params: NotificationParams) {
    const run = running();
    if (!run || !object(params) || params.threadId !== threadId) return;
    const turnId = params.turnId ?? params.turn?.id;
    if (typeof turnId !== "string" || endedTurns.has(turnId)) return;
    if (!run.turnId) bind(run, turnId);
    return run.turnId === turnId ? run : undefined;
  }

  function trackItem(run: Run, item: ThreadItem | undefined, completed: boolean) {
    if (!object(item) || typeof item.id !== "string") return;
    const previous = run.items.get(item.id);
    if (item.type === "agentMessage" && previous?.type === "agentMessage") {
      item = { ...item, phase: item.phase ?? previous.phase, delivery: item.delivery ?? previous.delivery,
        questions: item.questions ?? previous.questions };
    }
    run.items.set(item.id!, item);
    // Plan mode's proposed plan is an item of its own, which Codex leaves out of the message around it.
    if (item.type === "agentMessage" || item.type === "plan") {
      // A finished plan without text keeps what its deltas brought.
      if (completed && typeof item.text === "string" && (item.text || item.type === "agentMessage")) {
        run.messages.set(item.id!, item.text);
      } else if (!run.messages.has(item.id!)) {
        run.messages.set(item.id!, typeof item.text === "string" ? item.text : "");
      }
      notifyText(run);
      return;
    }
    const activity = activityLabel(item, cwd);
    if (activity && activity !== run.activities.get(item.id!)) {
      run.activities.set(item.id!, activity);
      run.onActivity?.(activity);
    }
  }

  function endTurn(run: Run, turn: TurnRecord | undefined) {
    if (run.ended || run.waitingFor) return;
    void terminals.refresh();
    for (const item of list<ThreadItem>(turn?.items)) trackItem(run, item, true);
    if (turn?.status === "failed") {
      const error = text(turn.error?.additionalDetails) ?? text(turn.error?.message);
      run.failureCode = errorCode(turn.error?.codexErrorInfo) ?? run.failureCode;
      finish(run, error ?? run.failure ?? "The Codex turn failed.");
    } else if (turn?.status === "interrupted" && !run.signal?.aborted) {
      finish(run, run.failure ?? run.hookStop ?? "Codex stopped the turn.");
    } else {
      if (turn?.status === "completed" && !run.signal?.aborted) {
        const children = subagents.workingFor(run.turnId);
        for (const child of children) run.pendingReports.add(child.threadId);
        if (run.pendingReports.size) {
          run.waitingFor = [...run.pendingReports];
          if (children.length) {
            endedTurns.add(run.turnId);
            return;
          }
        }
      }
      finish(run);
    }
  }

  function onNotification(method: string, params: NotificationParams) {
    if (closed) return;
    // T3 Code reads the thread's token usage as its running turn's, and drops what comes for no running turn.
    if (method === "thread/tokenUsage/updated") {
      const usage = runFor(params) ? codexContextUsage(params.tokenUsage) : undefined;
      if (usage) host.contextUsage?.(usage);
      return;
    }
    if (method === "mcpServer/startupStatus/updated") {
      const name = text(params?.name);
      // A subagent's thread starts the same servers again.
      if (!name || (threadId && params.threadId != null && params.threadId !== threadId)) return;
      if (params.status === "failed") {
        mcpFailures.set(name, text(params.error) ? oneLine(params.error, 500) : "");
        showMcpFailures();
      } else {
        mcpFailures.delete(name);
        if (params.status === "ready") shownMcpFailures.delete(name);
      }
      return;
    }
    // A subagent's file change is approved here too, so its diff is kept for the card.
    if ((method === "item/started" || method === "item/completed") && params?.item?.type === "fileChange") {
      running()?.items.set(params.item.id!, params.item);
      if (method === "item/completed" && params.item.status === "completed") {
        for (const change of list<FileChange>(params.item.changes)) {
          if (typeof change?.path === "string") options.onFileChange?.(change.path);
          if (typeof change?.kind?.move_path === "string") options.onFileChange?.(change.kind.move_path);
        }
      }
    }
    // A subagent's own thread goes to its child thread, never into the parent's reply.
    const child = subagents.notification(method, params, threadId);
    const waiting = running();
    if (waiting?.interruptedChildren && method === "turn/started") interruptChildren(waiting);
    if (waiting?.waitingFor?.every((id) => !isWorkingSubagent(subagents.get(id)!.status))) finish(waiting);
    if (child) return;
    const run = runFor(params);
    if (!run) return;
    switch (method) {
      case "item/agentMessage/delta":
      case "item/plan/delta":
        recovered(run);
        if (typeof params.itemId !== "string" || typeof params.delta !== "string") return;
        run.messages.set(params.itemId, (run.messages.get(params.itemId) ?? "") + params.delta);
        notifyText(run);
        return;
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
      case "turn/plan/updated":
        recovered(run);
        return;
      // T3 Code shows these with the turn: a command Codex's reviewer refused, a hook's warning or the reason it
      // stopped the turn, and a model Codex switched to on its own.
      case "item/autoApprovalReview/completed": {
        const rationale = text(params.review?.rationale);
        if (params.review?.status === "denied" && rationale) {
          host.notice?.("warning", `Auto-review denied a command: ${oneLine(rationale, 500)}`);
        }
        return;
      }
      case "hook/completed": {
        const hook: HookRun = object(params.run) ? params.run : {};
        const entries = (kind: string) => list<{ kind?: string; text?: unknown }>(hook.entries).filter((entry) => entry?.kind === kind)
          .map((entry) => text(entry.text)).filter(Boolean).join("\n");
        const name = `${text(hook.eventName) ?? "Codex"} hook${text(hook.source) ? ` (${hook.source})` : ""}`;
        const warning = entries("warning");
        if (warning) host.notice?.("warning", `${name}: ${warning.slice(0, 2000)}`);
        const stop = hook.status === "stopped" && entries("stop");
        if (stop) run.hookStop = `${name}: ${stop.slice(0, 2000)}`;
        return;
      }
      case "model/rerouted":
        if (text(params.toModel) && params.toModel !== params.fromModel) {
          host.notice?.("info", `Codex answered this turn with ${params.toModel}` +
            (text(params.fromModel) ? ` instead of ${params.fromModel}.` : "."));
        }
        return;
      case "item/started":
      case "item/completed":
        // Only new model output proves a retry recovered; a local item can complete while Codex still retries.
        if (method === "item/started" && params.item?.type !== "subAgentActivity") recovered(run);
        if (params.item?.type === "subAgentActivity" && params.item.kind === "completed") {
          if (subagents.get(params.item.agentThreadId)) run.pendingReports.add(params.item.agentThreadId!);
        } else if (method === "item/completed" && ["collabAgentToolCall", "commandExecution", "fileChange",
          "mcpToolCall", "dynamicToolCall", "webSearch"].includes(params.item?.type!)) {
          run.pendingReports.clear();
        }
        trackItem(run, params.item, method === "item/completed");
        // A finished compaction: Codex does not count what it left, so the context is unknown until the next usage.
        if (method === "item/completed" && params.item?.type === "contextCompaction") host.contextCompaction?.();
        return;
      case "error": {
        // Codex retries dropped streams itself and reports each attempt here.
        const details = text(params.error?.additionalDetails) ?? text(params.error?.message);
        if (params.willRetry === false) {
          run.failure = details ?? run.failure;
          run.failureCode = errorCode(params.error?.codexErrorInfo) ?? run.failureCode;
        } else if (params.willRetry === true) {
          watchRetry(run, details && oneLine(details, 500));
          run.onActivity?.(oneLine(`Codex is retrying${details ? `: ${details}` : ""}`));
        }
        return;
      }
      case "turn/completed":
        endTurn(run, params.turn);
    }
  }

  const approve = (tool: string, lines: string[], reason?: string) => oneCard(async () =>
    running() ? await host.approve({ tool, details: lines.join("\n"), ...(reason && { reason }) }) === true : false);

  async function onRequest(method: string, params: RequestParams = {}) {
    switch (method) {
      case "item/commandExecution/requestApproval": {
        // Full access is granular, so Codex still asks before commands it deems dangerous; those run. Managed-network
        // asks enforce the user's allowlist, so they still come to the user.
        const network = object(params.networkApprovalContext) ? params.networkApprovalContext : undefined;
        if (fullAccess && !network && !list(params.proposedNetworkPolicyAmendments).length && running()) {
          return { decision: "accept" };
        }
        const allowed = !readOnly && await approve("bash", [
          text(params.command) ?? "(command not shown)",
          ...(text(params.cwd) ? [`cwd ${params.cwd}`] : []),
          ...(network ? [`network ${network.protocol ?? ""} ${network.host ?? ""}`.trimEnd()] : []),
          ...(text(params.reason) ? ["", params.reason!.trim()] : []),
        ], text(params.reason));
        return { decision: allowed ? "accept" : "decline" };
      }
      case "item/fileChange/requestApproval": {
        // The request names the fileChange item Codex announced just before it.
        const allowed = !readOnly && await approve("edit", [
          ...(text(params.reason) ? [params.reason!.trim(), ""] : []),
          ...(text(params.grantRoot) ? [`write ${params.grantRoot}`] : []),
          ...changeDetails(active?.items.get(params.itemId!)?.changes, cwd),
        ]);
        return { decision: allowed ? "accept" : "decline" };
      }
      case "item/permissions/requestApproval": {
        const lines = permissionLines(params.permissions);
        const allowed = !readOnly && lines.length > 0 && await approve(permissionTool(lines), [
          ...lines,
          ...(text(params.cwd) ? [`cwd ${params.cwd}`] : []),
          ...(text(params.reason) ? ["", params.reason!.trim()] : []),
        ], text(params.reason));
        return { permissions: allowed ? params.permissions : {}, scope: "turn" };
      }
      case "mcpServer/elicitation/request": {
        // App access such as Computer Use asks through its MCP server.
        if (privateTurn) return { action: "cancel" };
        const acceptance = elicitationAcceptance(params);
        if (acceptance.action !== "accept" || !running()) return { action: "cancel" };
        if (permission === "fullAccess") return acceptance;
        const allowed = await approve("app access", [
          elicitationApp(params),
          text(params.message) ?? "Codex asks for access to an app.",
          ...(text(params.serverName) ? ["", `MCP server: ${params.serverName}`] : []),
        ]);
        return allowed ? acceptance : { action: "decline" };
      }
      case "execCommandApproval":
      case "applyPatchApproval":
        // Only Codex's v1 conversations send these, and HiveVibe Code starts none.
        return { decision: { denied: { rejection: "This client does not approve legacy requests." } } };
      case "item/tool/requestUserInput": {
        const run = running();
        const questions = list<CodexQuestion>(params.questions).filter(object);
        if (privateTurn || !run || !questions.length || questions.some(q => q.isSecret)) return { answers: {} };
        const result = await oneCard(() => running() === run ? host.ask(askQuestions(questions), run.signal) : undefined);
        return { answers: codexAnswers(questions, result) };
      }
      case "item/tool/call":
        return { success: false, contentItems: [{ type: "inputText", text: "HiveVibe Code does not provide this tool." }] };
    }
  }

  function onClose(error?: AgentError) {
    terminals.stop();
    if (active) finish(active, error?.message || "Codex app-server disconnected.");
    // The subagents end with Codex's app-server.
    subagents.settleWorking(closed ? "cancelled" : "failed");
  }

  function interruptChildren(run: Run) {
    for (const target of subagents.workingFor(run.turnId)) {
      if (!target.turnId || run.interruptedChildren!.has(target.turnId)) continue;
      run.interruptedChildren!.add(target.turnId);
      void rpc.call("turn/interrupt", target, { timeoutMs: interruptGrace }).catch(() => {});
    }
  }

  async function interrupt(run: Run) {
    if (!run.turnId || run.interrupting || run.ended) return;
    run.interrupting = true;
    // Wait briefly for Codex to confirm, so the next turn does not race the old one.
    const grace = setTimeout(() => finish(run), interruptGrace);
    void run.done.then(() => clearTimeout(grace));
    if (run.waitingFor) {
      run.interruptedChildren = new Set();
      interruptChildren(run);
      return;
    }
    try {
      await rpc.call("turn/interrupt", { threadId, turnId: run.turnId }, { timeoutMs: interruptGrace });
    } catch {
      finish(run);
    }
  }

  const { rpc, env, initialized } = await connect({
    runtime, cwd, onNotification, onRequest, onClose, privateTurn, spawned: options.spawned, signal: options.signal,
  });
  let summary = "auto";
  let supportsImages = true;
  let skills: AgentSkill[] = [];
  let threadParams: ThreadParams | undefined;
  try {
    const [config, requirements, models, skillList] = await Promise.all([
      rpc.call<{ config?: CodexConfig } | undefined>("config/read", { cwd, includeLayers: false }, { timeoutMs: 10_000 })
        .catch(() => undefined),
      rpc.call<{ requirements: CodexRequirements | null } | undefined>("configRequirements/read", undefined,
        { timeoutMs: 10_000 }).catch(() => undefined),
      listModels(rpc, 10_000).catch(() => []),
      // The composer's `$` and `/` menus list these, as T3 Code lists Codex's skills for a folder.
      privateTurn ? undefined : rpc.call<SkillsResponse | undefined>("skills/list", { cwds: [cwd] }, { timeoutMs: 10_000 }).catch(() => undefined),
    ]);
    skills = codexSkills(skillList, cwd);
    const userConfig = object(config?.config) ? config.config : undefined;
    // Catalogues can default summaries to "none", and turn/start overrides the user's config, so pass theirs through.
    if (text(userConfig?.model_reasoning_summary)) summary = userConfig!.model_reasoning_summary!;
    const listed = models.find((entry) => modelID(entry) === model || entry.id === model);
    if (codexEffort === "persistent" &&
        !list<ReasoningEffortOption>(listed?.supportedReasoningEfforts).some((option) => option?.reasoningEffort === codexEffort)) {
      codexEffort = undefined;
    }
    if (Array.isArray(listed?.inputModalities) && !listed.inputModalities.includes("image")) supportsImages = false;
    const offered = codexModelOptions(listed, { config: userConfig });
    for (const id of ["serviceTier", "cyberAccessProgram"]) {
      const value = offeredValue(offered, modelOptions, id);
      if (value !== undefined) chosenOptions[id] = value;
    }

    options.signal?.throwIfAborted();
    const threadConfig: Record<string, unknown> = Object.fromEntries((privateTurn ? [] : mcp ?? []).filter((server) => typeof server?.url === "string" && server.url)
      .map(mcpEntry));
    if (privateTurn && userConfig?.mcp_servers) {
      // Codex merges MCP tables, so each inherited server needs an explicit override.
      threadConfig.mcp_servers = Object.fromEntries(Object.keys(userConfig.mcp_servers).map((name) => [name, { enabled: false }]));
    }
    // Commands keep the thread HiveVibe Code started this helper for even under a shell_environment_policy that drops
    // inherited variables, as T3 Code sets it, so Thread details' Servers can find what they start.
    const appThread = (runtime?.env ?? process.env).T3CODE_THREAD_ID;
    if (typeof appThread === "string" && appThread) threadConfig["shell_environment_policy.set.T3CODE_THREAD_ID"] = appThread;
    // Live web search, unless the user's Codex config chose a mode or an administrator rules live search out.
    const allowedSearch = requirements?.requirements?.allowedWebSearchModes;
    if (!privateTurn && userConfig && requirements && userConfig.web_search == null &&
        (!Array.isArray(allowedSearch) || allowedSearch.includes("live"))) {
      threadConfig.web_search = "live";
    }
    const chrome = !privateTurn && userConfig && requirements && chromeBanner(userConfig, requirements.requirements, initialized.codexHome, env);
    if (chrome) threadConfig["mcp_servers.node_repl.env.NODE_REPL_JS_BANNER"] = chrome;
    threadParams = {
      cwd, model, config: threadConfig,
      ...(readOnly && { sandbox: "read-only", approvalPolicy: policy.approvalPolicy }),
      ...(privateTurn ? {
        ephemeral: true, isolatedDynamicTools: true, dynamicTools: [], environments: [], selectedCapabilityRoots: [],
        baseInstructions: "Respond to the user's request using the supplied context.",
        developerInstructions: options.instructions || "Answer using only the supplied information.",
      } : (userConfig || options.instructions) && {
        developerInstructions: [withChatInstructions(userConfig?.developer_instructions), subagentInstructions,
          chrome && chromeInstructions, options.instructions].filter(Boolean).join("\n\n"),
      }),
    };
    if (threadId) {
      try {
        await resumeThread();
      } catch (error) {
        options.signal?.throwIfAborted();
        // As T3 Code does, only a thread another client is writing, or a Codex that did not answer, stops the thread.
        if (/already has an active writer/i.test((error as JsonRpcError).message ?? "") || (error as JsonRpcError)?.code === "timeout") throw error;
        threadId = undefined;
        lost = true;
      }
      // A resumed Codex thread keeps its original developer message in model-visible history.
      const instructions = options.resumeInstructions ?? options.instructions;
      if (threadId && instructions) await injectDeveloper(instructions, options.signal);
    }
  } catch (error) {
    await rpc.close();
    if (/already has an active writer/i.test((error as JsonRpcError).message ?? "")) {
      throw new AgentError("thread_in_use", "This conversation is open in another Codex client, such as the Codex app, " +
        "the Codex CLI, or an IDE extension. Codex lets one client write to a conversation at a time. Quit that " +
        "client, then send your message again.");
    }
    options.signal?.throwIfAborted();
    throw error;
  }

  function injectDeveloper(value: string, signal?: AbortSignal) {
    return rpc.call("thread/inject_items", {
      threadId,
      items: [{ type: "message", role: "developer", content: [{ type: "input_text", text: value }] }],
    }, { timeoutMs: requestTimeout, signal });
  }

  async function resumeThread() {
    const params = { threadId, excludeTurns: true, ...threadParams };
    try {
      await rpc.call("thread/resume", params, { timeoutMs: requestTimeout });
    } catch (error) {
      // Codex refuses to resume a session archived elsewhere until it is unarchived.
      if (!/\bsession \S+ is archived\b|\bcodex unarchive\b/i.test((error as JsonRpcError).message ?? "")) throw error;
      await rpc.call("thread/unarchive", { threadId }, { timeoutMs: requestTimeout });
      await rpc.call("thread/resume", params, { timeoutMs: requestTimeout });
    }
  }

  // Starting with the first turn leaves nothing in Codex for a thread that never gets a message.
  async function startThread(signal?: AbortSignal) {
    const response = await rpc.call<ThreadResponse | undefined>("thread/start", threadParams, { timeoutMs: requestTimeout, signal });
    if (privateTurn && response?.isolatedDynamicTools !== true) {
      throw new AgentError("unavailable", "This Codex app-server cannot start an isolated internal conversation.");
    }
    if (!text(response?.thread?.id)) throw new AgentError("protocol_error", "Codex did not start the thread.");
    threadId = response!.thread!.id;
    lost = false;
    if (!privateTurn) host.saveSession(threadId);
  }

  return {
    supportsImages,
    skills,
    get lostSession() { return lost; },

    async turn({ text: prompt, context, images = [], mentions, onText, onActivity, signal }: TurnInput): Promise<TurnResult> {
      if (rpc.stopped) throw rpc.stopped;
      if (active) throw new AgentError("busy", "Codex is still working on the previous message.");
      function begin(priorProgress = "") {
        const run = { signal, onText, onActivity, text: "", priorProgress, pendingReports: new Set<string>(),
          messages: new Map<string, string>(), items: new Map<string, ThreadItem>(), activities: new Map<string, string>() } as Run;
        run.done = new Promise<void>((resolve) => { run.resolve = resolve; });
        run.started = new Promise<void>((resolve) => { run.bound = resolve; });
        active = run;
        return run;
      }
      let run = begin();
      let previousCursor: string | undefined;
      let capacityAttempts = 0;
      const result = (error?: string): TurnResult => {
        notifyText(run, true);
        const cursor = run.turnId ?? previousCursor;
        const asyncQuestions = error || signal?.aborted ? [] : messageQuestions(run);
        return {
          ...(asyncQuestions.length && { asyncQuestions }),
          text: run.text, ...(run.progress && { progress: run.progress }),
          // Codex's id for the turn, where a fork cuts the thread.
          ...(cursor && { cursor }), ...(error && { error }),
        };
      };
      const abort = () => void interrupt(run);
      signal?.addEventListener("abort", abort, { once: true });
      try {
        if (signal?.aborted) return { text: "" };
        if (!threadId) await (starting ??= startThread(signal).finally(() => { starting = undefined; }));
        if (signal?.aborted) return { text: "" };
        if (context) await injectDeveloper(context, signal);
        if (signal?.aborted) return { text: "" };
        const params = {
          threadId,
          cwd,
          model,
          ...(codexEffort && { effort: codexEffort }),
          ...chosenOptions,
          ...(privateTurn && { environments: [] }),
          ...(interactionMode === "plan" && {
            collaborationMode: {
              mode: "plan",
              settings: { model, ...(codexEffort && { reasoning_effort: codexEffort }) },
            },
          }),
          summary,
          ...policy,
        };
        let input: { input: unknown[]; toolOutput?: unknown } = { input: userInput(codexSkillMentionText(prompt, mentions), images) };
        for (;;) {
          const response = await rpc.call<{ turn?: TurnRecord } | undefined>("turn/start", { ...params, ...input }, { timeoutMs: requestTimeout, signal });
          const turn = response?.turn;
          if (typeof turn?.id === "string" && !run.turnId && !run.ended) bind(run, turn.id);
          if (["completed", "failed", "interrupted"].includes(turn?.status!)) endTurn(run, turn);
          await run.done;
          // T3 Code's capacity retry: a turn the model was too busy for starts again, up to five times and within
          // the retry budget. Codex kept the message, so the turn goes on from its thread with no new input.
          if (run.error && run.failureCode === "serverOverloaded" && !run.stalled && !closed && !signal?.aborted &&
              prompt.trim().toLowerCase() !== "/compact") {
            const attempt = capacityAttempts + 1;
            const delay = retryDelay(attempt);
            const startedAt = run.retry?.startedAt ?? Date.now();
            if (attempt <= capacityRetries && startedAt + retryBudget - Date.now() > delay) {
              capacityAttempts = attempt;
              onActivity?.(`The model is at capacity. Retrying (attempt ${attempt} of ${capacityRetries}).`);
              await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, delay);
                signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
              });
              if (signal?.aborted) return result();
              if (closed) return result(run.error);
              const details = run.error;
              previousCursor = run.turnId ?? previousCursor;
              run = begin(progressSoFar(run));
              run.retry = { startedAt };
              watchRetry(run, details);
              input = { input: [] };
              continue;
            }
          }
          if (!run.waitingFor || run.error || closed || signal?.aborted) return result(run.error);
          const reports = run.waitingFor.map((id) => {
            const { nativeId, title, status, result } = subagents.get(id)!;
            return { nativeId, title, status, result };
          });
          input = { input: [], toolOutput: { name: "subagent_results", namespace: null,
            output: JSON.stringify(reports), retain: true } };
          previousCursor = run.turnId;
          run = begin(progressSoFar(run));
        }
      } catch (error) {
        if (signal?.aborted) {
          if (run.turnId) await run.done;
          // Without a turn ID the server may already be working, but cannot accept turn/interrupt.
          else await rpc.close();
          return result();
        }
        if (run.text || previousCursor) return result((error as Error).message);
        throw error;
      } finally {
        finish(run);
        run.bound();
        signal?.removeEventListener("abort", abort);
        if (active === run) active = undefined;
      }
    },

    async steer({ text: prompt, images = [], mentions, onAccepted }: SteerInput) {
      const run = running();
      if (!run) return false;
      await run.started;
      if (!run.turnId || run.ended || run.waitingFor) return false;
      try {
        const input = userInput(codexSkillMentionText(prompt, mentions), images);
        let accepted = !onAccepted;
        await rpc.call("turn/steer", { threadId, expectedTurnId: run.turnId, input }, {
          timeoutMs: 30_000,
          onResult: () => {
            if (!onAccepted || run.ended) return;
            accepted = onAccepted(progressSoFar(run)) as boolean;
            if (!accepted) return;
            run.beforeSteer = new Map(run.messages);
            run.priorProgress = "";
            run.progress = "";
            run.text = "";
          },
        });
        return accepted;
      } catch {
        return false;
      }
    },

    // T3 Code's CodexAdapterV2.forkThread: Codex copies the thread `session` from disk into a new one that ends with
    // the turn `cursor` (thread/fork's inclusive lastTurnId), or holds all of it while that turn is still its latest.
    async fork({ session, cursor, latest }: ForkBoundary) {
      if (privateTurn || running() || closed || threadId || (!cursor && !latest)) return false;
      const params = { threadId: session, excludeTurns: true, ...(cursor && { lastTurnId: cursor }), ...threadParams };
      let response: ThreadResponse | undefined;
      try {
        response = await rpc.call<ThreadResponse | undefined>("thread/fork", params, { timeoutMs: requestTimeout });
      } catch (error) {
        // Codex refuses to read a session archived elsewhere until it is unarchived.
        if (!/\bsession \S+ is archived\b|\bcodex unarchive\b/i.test((error as JsonRpcError).message ?? "")) throw error;
        await rpc.call("thread/unarchive", { threadId: session }, { timeoutMs: requestTimeout });
        response = await rpc.call<ThreadResponse | undefined>("thread/fork", params, { timeoutMs: requestTimeout });
      }
      if (!text(response?.thread?.id) || closed) return false;
      threadId = response!.thread!.id;
      lost = false;
      host.saveSession(threadId);
      return true;
    },

    // Stop on background work, as T3 Code offers it: Codex ends the thread's background terminals, between
    // turns and while one runs.
    async stopBackgroundWork() {
      if (closed || terminals.unsupported) return false;
      if (!threadId) return true;
      try {
        await rpc.call("thread/backgroundTerminals/clean", { threadId }, { timeoutMs: requestTimeout });
      } catch {
        return false;
      } finally {
        await terminals.refresh();
      }
      return true;
    },

    // A fresh session (/clear, and scheduled tasks that run in one): the next turn starts a new Codex thread, which
    // saveSession then names, instead of continuing this one.
    async freshSession() {
      if (running() || closed) return;
      threadId = undefined;
      lost = false;
      host.contextUsage?.(undefined);
    },

    async close() {
      closed = true;
      terminals.stop();
      if (active) finish(active);
      await rpc.close();
    },
  };
}
