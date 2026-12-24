import { existsSync, mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { account, cloudSettings, effectiveModel, locate, permission, workingDirectory, type Conversation, type ModelSettings, type ToolPermission } from "../domain";
import type { ProviderHost } from "../providers/host";
import { agentFamily, enabled, normalizeLocalEndpoint } from "../providers/model";
import { Session, type OpenSession, type SessionEvent, type SessionToolRequest, type ThreadContext } from "../sessions";
import { canSchedule } from "../tasks/contract";
import { WorkspaceState } from "./state";

export type Scope = { threadID: string; sideChatID?: string };
export const scopeID = (scope: Scope) => scope.sideChatID ?? scope.threadID;
/** The new worktree a fork starts in, before the fork is saved. */
export interface ForkCheckout {
  location: Conversation["location"];
  /** What the fork's thread has to say about its files. */
  notices: string[];
  discard: () => Promise<void>;
}
export interface Runtime {
  nodePath: string;
  serverPath: string;
  clonePath: string;
  env: NodeJS.ProcessEnv;
  providers: Pick<ProviderHost, "runtime" | "credential" | "selectableModel" | "validateDraft">;
  handleTool?: (request: SessionToolRequest, signal: AbortSignal,
    context: { model: ModelSettings; permission: ToolPermission }, onWritten: (action: () => void) => void) => Promise<unknown>;
  prepare?: (threadID: string, signal: AbortSignal) => Promise<void>;
  /** Resolves with nothing where the source's folder has no commit to start a worktree from. */
  forkCheckout?: (source: string, fork: string, cow: boolean, signal: AbortSignal) => Promise<ForkCheckout | undefined>;
  contextWindows?: (provider: string) => Record<string, number> | undefined;
  generateTitle?: (id: string, messages: string[]) => Promise<string>;
}

export function target(state: WorkspaceState, scope: Scope) {
  const { project, thread } = locate(state.workspace(), scope.threadID);
  const side = scope.sideChatID ? thread.sideChats?.find(item => item.id === scope.sideChatID) : undefined;
  if (scope.sideChatID && !side) throw new Error("This side chat is no longer available.");
  const model = side?.model ?? effectiveModel(state.workspace(), project, thread);
  return { project, thread, side, model };
}

export function workerEnvironment(env: NodeJS.ProcessEnv, root: string, model?: ModelSettings, loginDirectory?: string, keychainService?: string) {
  const clean: NodeJS.ProcessEnv = {};
  const native = model && agentFamily(model.provider);
  for (const [key, value] of Object.entries(env)) {
    if (/^(HVC_|ELECTRON_|NODE_OPTIONS$|PI_|T3CODE_THREAD_ID$)/.test(key)) continue;
    // PATH can point to a launcher that needs its config path to locate the CLI.
    const configPath = key.endsWith("_CONFIG") && value && isAbsolute(value);
    if (native || configPath || /^(HOME|USER|LOGNAME|PATH|SHELL|TMPDIR|LANG|LC_\w+|SSH_AUTH_SOCK|XDG_\w+|GIT_CONFIG_GLOBAL|GIT_CONFIG_NOSYSTEM)$/.test(key)) {
      clean[key] = value;
    }
  }
  if (!native) {
    const config = join(root, "pi-config");
    mkdirSync(config, { recursive: true, mode: 0o700 });
    Object.assign(clean, { PI_CODING_AGENT_DIR: config, PI_OFFLINE: "1", PI_TELEMETRY: "0" });
    if (env.HVC_PI_BINARY) clean.HVC_PI_BINARY = env.HVC_PI_BINARY;
    if (keychainService) clean.HVC_KEYCHAIN_SERVICE = keychainService;
    if (loginDirectory) clean.HVC_PI_HOME = clean.HVC_LOGIN_DIR = loginDirectory;
  }
  return clean;
}

export function threadContexts(state: WorkspaceState, excluding: string,
  source: { prompt: string } | { handoff: string } | { restore: Set<string> }): ThreadContext[] {
  if ("prompt" in source && !source.prompt.includes("://thread/")) return [];
  const result: ThreadContext[] = [];
  for (const project of state.workspace().projects) {
    if (project.detached) continue;
    for (const thread of project.conversations) {
      if (thread.id === excluding || thread.isDraft || thread.importedPiSessionID || thread.providerSubagent?.nativeID) continue;
      const link = "://thread/v1/" + state.snapshot().threadLinkScope + "/" + project.id + "/" + thread.id + ")";
      if ("prompt" in source && !source.prompt.includes(link)) continue;
      if ("handoff" in source && source.handoff !== thread.id) continue;
      result.push({ threadID: thread.id, title: thread.title, sessionDir: state.store.history(project.id, thread.id),
        requiredLink: "restore" in source && !source.restore.has(thread.id) ? link : undefined });
    }
  }
  return result;
}

export async function sessionOptions(state: WorkspaceState, runtime: Runtime, scope: Scope, connectedParent?: ToolPermission) {
  const { project, thread, side, model } = target(state, scope);
  const { store } = state;
  if (project.detached || thread.providerSubagent) throw new Error("This thread cannot start an agent.");
  store.recoverRewind();
  const imported = !!thread.importedPiSessionID;
  const codexCloud = cloudSettings(thread);
  const config = imported ? undefined : { ...await runtime.providers.selectableModel(model, !!codexCloud || !!thread.historyModel) };
  if (codexCloud && (!config || agentFamily(config.provider) !== "codex" || side || thread.delegatedPermission || thread.automationRun)) {
    throw new Error("This thread cannot run on Codex Cloud.");
  }
  if (config && !enabled(state.workspace(), config.provider)) throw new Error("Enable the provider in Settings first.");
  if (config && (!config.model.trim() || (thread.historyModel && !thread.modelSelection && !side &&
    account(config) !== account(thread.historyModel)))) throw new Error("Choose the model to use in this thread.");
  if (config?.provider === "local") {
    config.endpoint = normalizeLocalEndpoint(config.endpoint);
    if (config.contextWindow < 8192 || config.contextWindow > 2_000_000) throw new Error("Invalid local context window.");
  }
  const cwd = workingDirectory(project, thread);
  const directory = store.history(project.id, thread.id);
  if (existsSync(join(directory, "codex-thread.json"))) throw new Error("This earlier Codex conversation cannot be opened.");
  const sessionDir = side ? store.sideChatHistory({ projectID: project.id, parentID: thread.id, id: side.id }) : directory;
  const tools = !codexCloud && !side && !thread.archived && !!config && (config.provider !== "local" || config.localTools === true);
  const automationContext = thread.automationRun?.context;
  const checkoutReady = !thread.location || !("newWorktree" in thread.location);
  const appTools = tools && !automationContext && checkoutReady;
  const threadID = scopeID(scope);
  const launch = config ? await runtime.providers.runtime(config) : undefined;
  const ceiling = side ? permission(state.workspace(), project, thread, undefined, connectedParent) : undefined;
  const merged = new Set(side ? [] : thread.contextTransfers?.filter(item => item.status === "consumed").map(item => item.sourceThreadID));
  const open: OpenSession = {
    cwd, sessionDir, threadID, config,
    attachmentDirectory: codexCloud ? undefined : join(store.root, "attachments"),
    codexCloud: codexCloud && { environmentID: codexCloud.environment?.id },
    toolPermission: permission(state.workspace(), project, thread, config, ceiling),
    contextWindows: config ? runtime.contextWindows?.(config.provider) : undefined,
    forkMessageID: side ? undefined : thread.forkOrigin?.messageID,
    requireHistory: side ? side.hasStarted : imported,
    sideChatSource: side ? { threadID: thread.id, sessionDir: directory, cutoff: side.cutoff } : undefined,
    readableThreads: codexCloud || imported || thread.delegatedPermission || automationContext ? [] : threadContexts(state, threadID, { restore: merged }),
    pullRequestTools: appTools, delegationTools: appTools,
    automationTools: tools && canSchedule(thread),
    automationContext, interactionMode: thread.delegatedInteractionMode,
    runtime: launch?.runtime, launchArgs: launch?.launchArgs,
  };
  return {
    open,
    credentialVersion: launch?.credentialVersion,
    env: workerEnvironment(runtime.env, store.root, config, launch?.loginDirectory, launch?.keychainService),
    nodePath: runtime.nodePath, serverPath: runtime.serverPath,
    credential: runtime.providers.credential, secretDirectory: join(store.root, "secrets"),
    processCwd: imported && !existsSync(cwd) ? store.root : cwd,
    tool: (request: SessionToolRequest, signal: AbortSignal, onWritten: (action: () => void) => void) => {
      if (!runtime.handleTool || !config || !tools) throw new Error("That tool is not enabled in this thread.");
      return runtime.handleTool(request, signal, { model: config, permission: open.toolPermission }, onWritten);
    },
  };
}

interface Connection {
  session: Session;
  key: unknown;
  open: OpenSession;
}

export class Connections {
  private readonly active = new Map<string, Connection>();
  private readonly pending = new Map<string, Promise<Session>>();
  private readonly closing = new Map<string, Promise<void>>();
  private stopped = false;

  constructor(
    private state: WorkspaceState, private runtime: Runtime,
    private receive: (id: string, event: SessionEvent) => void,
    private fail: (id: string, error: Error) => void,
    private disconnected: (id: string) => void,
  ) {}

  get(id: string) { return this.active.get(id)?.session; }
  connectedIDs() { return [...this.active.keys()]; }
  model(id: string) { return this.active.get(id)?.open.config; }

  async connect(scope: Scope): Promise<Session> {
    const id = scopeID(scope);
    const connecting = this.pending.get(id);
    if (connecting) return connecting;
    const work = this.start(scope);
    this.pending.set(id, work);
    try { return await work; }
    finally { if (this.pending.get(id) === work) this.pending.delete(id); }
  }

  private async start(scope: Scope) {
    const id = scopeID(scope);
    await this.closing.get(id);
    const parentPermission = scope.sideChatID ? this.active.get(scope.threadID)?.open.toolPermission : undefined;
    const options = await sessionOptions(this.state, this.runtime, scope, parentPermission);
    const { readableThreads: _readable, requireHistory: _history, contextWindows: _windows, ...settings } = options.open;
    const key = { ...settings, credentialVersion: options.credentialVersion };
    const previous = this.active.get(id);
    if (previous && (previous.session.turnID || isDeepStrictEqual(previous.key, key))) return previous.session;
    if (previous) await this.close(id);
    if (this.stopped) throw new Error("The workspace is closing.");
    const session = new Session({
      ...options,
      onEvent: event => {
        if (this.get(id) !== session) return;
        try { this.receive(id, event); }
        catch (error) { this.state.publish({ error: error instanceof Error ? error.message : "Could not update the thread." }); }
      },
      onDisconnect: error => {
        if (this.get(id) !== session) return;
        this.active.delete(id);
        this.state.update(id, { sessionReady: false });
        this.disconnected(id);
        this.fail(id, error);
      },
    });
    this.active.set(id, { session, key, open: options.open });
    try { await session.open(); }
    catch (error) {
      if (this.get(id) === session) await this.close(id);
      throw error;
    }
    return session;
  }

  async close(id: string) {
    const entry = this.active.get(id);
    if (!entry) return this.closing.get(id);
    this.active.delete(id);
    this.state.update(id, { sessionReady: false });
    const done = entry.session.close();
    this.disconnected(id);
    this.closing.set(id, done);
    try { await done; }
    finally { this.closing.delete(id); }
  }

  async dispose() {
    this.stopped = true;
    await Promise.allSettled([...this.active.keys()].map(id => this.close(id)));
    await Promise.allSettled([...this.pending.values(), ...this.closing.values()]);
  }
}
