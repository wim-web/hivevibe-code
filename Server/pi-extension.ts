import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { piPipe } from "./pi-pipe.ts";
import type { PiModel } from "./pi-protocol.ts";

interface ToolInfo {
  name: string;
  description: string;
  exposure?: string;
  sourceInfo?: { source: string; path?: string };
}

interface ToolResult {
  content: unknown[];
  details?: unknown;
}

export interface ToolDefinition {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  annotations?: object;
  exposure?: string;
  defaultActive?: boolean;
  executionMode?: string;
  prepareLoadout?(tools: {
    registered: { name: string; executionMode?: string }[];
    getExposure(name: string): string;
  }): { descriptions: Record<string, string> } | undefined;
  execute(id: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult>;
}

interface ExtensionContext {
  cwd: string;
  signal?: AbortSignal;
  abort(): void;
  isProjectTrusted(): boolean;
  model?: PiModel;
  modelRegistry: {
    runtime?: RuntimeAccess;
    getApiKeyAndHeaders(model: PiModel): Promise<{ ok: boolean; apiKey?: string }>;
    isUsingOAuth(model: PiModel): boolean;
  };
}

interface HookEvents {
  session_start: unknown;
  input: { source: string; text: string; images?: unknown[]; streamingBehavior?: string };
  before_agent_start: { messageType: string; systemPromptOptions: { appendSystemPrompt?: string; forceSystemPrompt?: string } };
  message_end: { message: { role: string } };
  agent_settled: unknown;
  tool_call: { toolName: string; toolCallId: string; input: unknown };
  tool_result: ToolResult & { structuredContent?: unknown };
}

export interface ExtensionAPI {
  on<K extends keyof HookEvents>(event: K, handler: (event: HookEvents[K], ctx: ExtensionContext) => unknown): void;
  getActiveTools(): string[];
  setActiveTools(names: string[]): void;
  getAllTools(): ToolInfo[];
  registerTool(tool: ToolDefinition): void;
  registerProvider(name: string, config: object): void;
}

type Permission = "supervised" | "autoAcceptEdits" | "auto" | "fullAccess";
type BridgeMethod = "init" | "approveTool" | "executeTool";

export type PiBridgeTool = Omit<ToolDefinition, "execute" | "prepareLoadout">;

export interface PiBridgeInit {
  permission: Permission;
  tools?: PiBridgeTool[];
  chatInstructions: string;
  quietUntrusted?: boolean;
  provider?: { name: string; config: object };
  credentialProvider?: string;
  sharedCredentialProvider?: string;
  redactions?: string[];
  toolCatalog?: { server: string; instructions?: string; names: string[] }[];
}

export interface PiBridgeReceipt {
  queuedID?: string;
  submissionID?: string;
  automationTaskID?: string;
  input?: unknown;
  model?: unknown;
  handoff?: unknown;
}

type WorkerCommand =
  | { type: "receipt"; id: string; receipt: PiBridgeReceipt; delivery?: "prompt" | "steer" }
  | { type: "discardReceipt"; id: string }
  | { type: "redactions"; id?: string; secrets: string[] }
  | { type: "credential"; id: string; key?: string; env?: Record<string, string>; secrets?: string[] };

type BridgeNotice =
  | { type: "ready" }
  | { type: "ack"; id: string; error?: string }
  | { type: "notice"; level: "warning"; code: "projectUntrusted"; text: string };

type BridgeReply = { type: "response"; id: number; ok: true; result: unknown }
  | { type: "response"; id: number; ok: false; error?: string };

export interface PiBridge {
  readonly connected: boolean;
  request(method: BridgeMethod, params?: unknown, signal?: AbortSignal): Promise<unknown>;
  event(event: BridgeNotice): void;
  onCommand(handler: (message: WorkerCommand) => void): void;
  onDisconnect?(handler: () => void): void;
}

function openBridge(): PiBridge {
  const { input, output } = piPipe();
  const streams = new Set([input, output]);
  let connected = true;
  let nextID = 0;
  let onCommand: (message: WorkerCommand) => void = () => {};
  let onDisconnect: (() => void) | undefined;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  const lines = createInterface({ input, crlfDelay: Infinity });
  const disconnect = () => {
    if (!connected) return;
    connected = false;
    for (const { reject } of pending.values()) reject(new Error("HiveVibe Code disconnected."));
    pending.clear();
    lines.close();
    for (const stream of streams) stream.destroy();
    onDisconnect?.();
  };
  for (const stream of streams) {
    stream.on("error", disconnect);
    stream.on("close", disconnect);
  }
  lines.on("error", disconnect);
  lines.on("close", disconnect);
  lines.on("line", (line) => {
    let message: BridgeReply | WorkerCommand;
    try {
      message = JSON.parse(line);
      if (!message || typeof message !== "object") throw new Error();
    } catch {
      disconnect();
      return;
    }
    if (message.type !== "response") {
      onCommand(message);
      return;
    }
    const receiver = pending.get(message.id);
    if (message.ok === true) receiver?.resolve(message.result);
    else receiver?.reject(new Error(typeof message.error === "string" ? message.error : "HiveVibe Code request failed."));
  });
  const send = (message: object) => {
    if (!connected) throw new Error("HiveVibe Code disconnected.");
    output.write(JSON.stringify(message) + "\n");
  };
  return {
    get connected() { return connected; },
    async request(method, params, signal) {
      signal?.throwIfAborted();
      const id = ++nextID;
      let cancel: () => void;
      try {
        return await new Promise((resolve, reject) => {
          cancel = () => reject(new Error("HiveVibe Code request was cancelled."));
          pending.set(id, { resolve, reject });
          signal?.addEventListener("abort", cancel, { once: true });
          send({ type: "request", id, method, params });
        });
      } finally {
        pending.delete(id);
        signal?.removeEventListener("abort", cancel!);
      }
    },
    event: (event) => send({ type: "event", event }),
    onCommand: (handler) => { onCommand = handler; },
    onDisconnect: (handler) => { onDisconnect = handler; },
  };
}

const apiKeyRemoved = "[API key removed]";
const oauthRemoved = "[Pi login token removed]";
const readTools = new Set(["read", "find", "grep", "ls"]);
const editTools = new Set(["edit", "write"]);
const cancelled = { block: true, reason: "Tool approval was cancelled." };

function samePath(path: string, extensionPath: string) {
  if (path === extensionPath) return true;
  try { return realpathSync(path) === extensionPath; } catch { return false; }
}

function redactWith(secrets: Map<string, string>) {
  const redact: (text: string) => string = (text) => {
    for (const [secret, label] of secrets) text = text.replaceAll(secret, label);
    return text;
  };
  return function redactValue<T>(value: T): T {
    if (!secrets.size) return value;
    if (typeof value === "string") return redact(value) as T;
    if (Array.isArray(value)) return value.map(redactValue) as T;
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, item]) =>
        (value as { type?: unknown }).type === "image" && key === "data" ? [key, item] : [redact(key), redactValue(item)])) as T;
    }
    return value;
  };
}

// Work only with the CLI's filtered tool set. setActiveTools records the
// selection on this branch and leaves the approval hook in charge of each call.
function registerToolSearch(pi: ExtensionAPI, init: PiBridgeInit) {
  const description = "Search for deferred tools by name or description and load matches for the next call.";
  pi.registerTool({
    name: "tool_search", label: "Tool search", description, defaultActive: true, exposure: "model-only",
    parameters: {
      type: "object", properties: { query: { type: "string", minLength: 1 }, limit: { type: "integer", minimum: 1 } },
      required: ["query"],
    },
    prepareLoadout({ registered, getExposure }) {
      const visible = new Set(registered.filter(tool => getExposure(tool.name) === "deferred").map(tool => tool.name));
      const catalog = init.toolCatalog?.flatMap(({ server, instructions, names }) => {
        const prefix = "mcp__" + server + "__";
        const listed = names.filter(name => visible.has(name)).map(name => name.slice(prefix.length));
        if (!listed.length) return [];
        const usage = listed.length === names.length && instructions ? instructions + " " : "";
        return [usage + prefix + ": " + listed.join(", ")];
      });
      if (catalog?.length) return { descriptions: { tool_search: [description, ...catalog].join("\n") } };
    },
    async execute(_id, { query, limit = 8 }) {
      if (typeof query !== "string" || !query.trim() || typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) {
        throw new Error("Provide a search query and a positive integer limit.");
      }
      const active = pi.getActiveTools();
      const terms = [...new Set(query.toLowerCase().trim().split(/\s+/))];
      const matches = pi.getAllTools().flatMap(tool => {
        if (active.includes(tool.name) || !["deferred", "codemode"].includes(tool.exposure ?? "")) return [];
        const name = tool.name.toLowerCase();
        const description = tool.description.toLowerCase();
        const score = terms.reduce((sum, term) => sum + (name === term ? 10 : name.includes(term) ? 3 : description.includes(term) ? 1 : 0), 0);
        return score ? [{ tool, score }] : [];
      }).sort((a, b) => b.score - a.score).slice(0, limit);
      const loaded = matches.map(({ tool }) => tool.name);
      if (loaded.length) pi.setActiveTools([...active, ...loaded]);
      const text = matches.map(({ tool }) => tool.name + ": " + tool.description).join("\n") || "No matching tools found.";
      return { content: [{ type: "text", text }], details: { loaded } };
    },
  });
}

type ModelStream = (...args: unknown[]) => AsyncIterable<{ type: string }> & { result(): Promise<unknown> };
type RuntimeAccess = {
  credentials?: {
    read(id: string, options?: object): Promise<unknown>;
  };
  isUsingOAuth?: (provider: string) => boolean;
  streamSimple?: ModelStream;
  setRuntimeApiKey?: (provider: string, key: string) => Promise<void>;
  getAuth?: (model: unknown, options?: { env?: Record<string, string> }) => Promise<{ auth?: { apiKey?: string } } | undefined>;
};

export async function installPiExtension(pi: ExtensionAPI, bridge: PiBridge, extensionPath: string) {
  const init = await bridge.request("init", undefined, AbortSignal.timeout(15_000)) as PiBridgeInit | undefined;
  if (!init || !["supervised", "autoAcceptEdits", "auto", "fullAccess"].includes(init.permission) ||
      typeof init.chatInstructions !== "string") throw new Error("Invalid HiveVibe Code session configuration.");

  const tools = init.tools ?? [];
  const bridgeTools = new Set(tools.map(({ name }) => name));
  const secrets = new Map<string, string>();
  const addSecrets = (values: string[] | undefined, label: string) => {
    for (const value of values ?? []) if (typeof value === "string" && value) secrets.set(value, label);
  };
  addSecrets(init.redactions, oauthRemoved);
  const redact = redactWith(secrets);
  const receipts = new Map<string, { receipt: PiBridgeReceipt; delivery: "prompt" | "steer"; accepted?: boolean }>();
  let initialReceipt: string | undefined;
  let runtime: RuntimeAccess | undefined;
  let firstTurn = true;
  let initialized = false;
  let credentialEnv: Record<string, string> | undefined;
  let envOnly = false;

  bridge.onCommand((command) => {
    switch (command.type) {
      case "receipt":
        receipts.set(command.id, { receipt: command.receipt, delivery: command.delivery === "steer" ? "steer" : "prompt" });
        bridge.event({ type: "ack", id: command.id });
        break;
      case "discardReceipt":
        receipts.delete(command.id);
        break;
      case "redactions":
        addSecrets(command.secrets, oauthRemoved);
        if (command.id) bridge.event({ type: "ack", id: command.id });
        break;
      case "credential":
        void (async () => {
          let error: string | undefined;
          try {
            if (!init.credentialProvider || !runtime?.setRuntimeApiKey || (!command.key && !runtime.credentials)) {
              throw new Error();
            }
            addSecrets(command.secrets, apiKeyRemoved);
            if (command.key) addSecrets([command.key], apiKeyRemoved);
            addSecrets(Object.values(command.env ?? {}), apiKeyRemoved);
            credentialEnv = command.env;
            envOnly = !command.key;
            await runtime.setRuntimeApiKey(init.credentialProvider, command.key ?? "");
          } catch {
            error = "Pi could not set the in-memory provider credential.";
          }
          if (bridge.connected) bridge.event({ type: "ack", id: command.id, error });
        })();
        break;
    }
  });

  if (init.provider) pi.registerProvider(init.provider.name, init.provider.config);
  const registerTool = (tool: PiBridgeTool) => pi.registerTool({
    ...tool,
    executionMode: "sequential",
    prepareLoadout({ registered }) {
      // In supervised sessions a command may only be approved once all
      // previously approved calls in the same batch have completed.
      if (init.permission !== "fullAccess") {
        for (const tool of registered) tool.executionMode = "sequential";
      }
      return undefined;
    },
    async execute(toolCallId, args, signal) {
      try {
        const result = await bridge.request("executeTool", { tool: tool.name, args, toolCallId }, signal) as ToolResult;
        if (!Array.isArray(result?.content)) throw new Error("HiveVibe Code returned an invalid tool result.");
        return redact(result);
      } catch (error) {
        throw new Error(redact(error instanceof Error ? error.message : "HiveVibe Code tool failed."));
      }
    },
  });
  for (const tool of tools) registerTool(tool);

  const isBuiltin = (tool: ToolInfo | undefined) => tool?.sourceInfo?.source === "builtin";
  const isBridgeTool = (tool: ToolInfo | undefined) => Boolean(tool?.sourceInfo?.path && samePath(tool.sourceInfo.path, extensionPath));
  pi.on("session_start", (_event, ctx) => {
    bridge.onDisconnect?.(() => {
      try { ctx.abort(); } catch { /* Pi has disposed this session. */ }
    });
    runtime = ctx.modelRegistry.runtime;
    // Ambient profiles (e.g. AWS) can carry only provider-scoped environment
    // fields. Do not export these settings to tools started by the CLI.
    if (runtime?.credentials && init.credentialProvider && !initialized) {
      const read = runtime.credentials.read.bind(runtime.credentials);
      runtime.credentials.read = async (id, options) => id === init.credentialProvider && envOnly
        ? { type: "api_key", env: credentialEnv } : read(id, options);
    }
    if (runtime?.getAuth && !initialized) {
      const resolveAuth = runtime.getAuth.bind(runtime);
      runtime.getAuth = async (model, options) => {
        const provider = typeof model === "string" ? model : (model as { provider?: string } | undefined)?.provider;
        const resolution = await resolveAuth(model, credentialEnv && provider === init.credentialProvider
          ? { ...options, env: { ...credentialEnv, ...options?.env } }
          : options);
        const apiKey = resolution?.auth?.apiKey;
        if (apiKey && !secrets.has(apiKey)) {
          addSecrets([apiKey], provider && runtime?.isUsingOAuth?.(provider) ? oauthRemoved : apiKeyRemoved);
        }
        return resolution;
      };
    }

    if (runtime?.streamSimple && !initialized) {
      const streamSimple = runtime.streamSimple.bind(runtime);
      runtime.streamSimple = (...args) => {
        const stream = streamSimple(...args);
        const iterate = stream[Symbol.asyncIterator].bind(stream);
        const result = stream.result.bind(stream);
        stream[Symbol.asyncIterator] = async function* () {
          for await (const event of { [Symbol.asyncIterator]: iterate }) {
            yield event.type === "done" || event.type === "error" ? redact(event) : event;
          }
        };
        stream.result = async () => redact(await result());
        return stream;
      };
    }

    const deferred = tools.filter(({ exposure }) => exposure === "deferred");
    if (deferred.length) {
      const search = pi.getAllTools().find(({ name }) => name === "tool_search");
      if (!search || isBuiltin(search) || isBridgeTool(search)) {
        if (!isBridgeTool(search)) registerToolSearch(pi, init!);
        pi.setActiveTools([...pi.getActiveTools(), "tool_search"]);
      } else {
        for (const tool of deferred) registerTool({ ...tool, exposure: "direct" });
      }
    }

    if (bridge.connected && !initialized) bridge.event({ type: "ready" });
    initialized = true;
  });

  pi.on("input", (event) => {
    if (!bridge.connected) return { action: "handled" };
    if (event.source === "rpc") {
      const delivery = event.streamingBehavior === "steer" ? "steer" : "prompt";
      const next = [...receipts.values()].find((entry) => !entry.accepted && entry.delivery === delivery);
      if (next) next.accepted = true;
    }
    const text = redact(event.text);
    if (text !== event.text) return { action: "transform", text, images: event.images };
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (!bridge.connected) ctx.abort();
    if (event.messageType === "user") {
      initialReceipt = [...receipts].find(([, entry]) => entry.accepted && entry.delivery === "prompt")?.[0];
    }
    if (firstTurn && !init.quietUntrusted && !ctx.isProjectTrusted() && bridge.connected) {
      bridge.event({ type: "notice", level: "warning", code: "projectUntrusted", text: ctx.cwd });
    }
    firstTurn = false;
    if (!runtime?.getAuth && ctx.model && ctx.model.provider === init.sharedCredentialProvider) {
      const resolution = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
      if (resolution.ok && resolution.apiKey) {
        addSecrets([resolution.apiKey], ctx.modelRegistry.isUsingOAuth(ctx.model) ? oauthRemoved : apiKeyRemoved);
      }
    }
    if (init.chatInstructions) {
      event.systemPromptOptions.appendSystemPrompt = [event.systemPromptOptions.appendSystemPrompt, init.chatInstructions]
        .filter(Boolean).join("\n\n");
      if (event.systemPromptOptions.forceSystemPrompt !== undefined) return {
        systemPrompt: event.systemPromptOptions.forceSystemPrompt + "\n\n" + init.chatInstructions,
      };
    }
  });

  pi.on("message_end", ({ message }) => {
    if (message.role !== "user") return secrets.size ? { message: redact(message) } : undefined;
    const id = initialReceipt ?? [...receipts].find(([, entry]) => entry.accepted && entry.delivery === "steer")?.[0];
    const receipt = id === undefined ? undefined : receipts.get(id)?.receipt;
    if (!receipt || id === undefined) return secrets.size ? { message: redact(message) } : undefined;
    if (id === initialReceipt) initialReceipt = undefined;
    receipts.delete(id);
    return { message: {
      ...redact(message),
      workspaceQueuedID: receipt.queuedID,
      workspaceSubmissionID: receipt.submissionID,
      workspaceAutomationTaskID: receipt.automationTaskID,
      workspaceInput: redact(receipt.input),
      workspaceModel: receipt.model,
      workspaceHandoff: receipt.handoff,
    } };
  });

  pi.on("agent_settled", () => {
    receipts.clear();
    initialReceipt = undefined;
  });

  let awaitingApproval = false;
  pi.on("tool_call", async ({ toolName: tool, toolCallId, input: args }, ctx: ExtensionContext) => {
    const { signal } = ctx;
    if (!bridge.connected || signal?.aborted) return cancelled;
    if (init.permission === "fullAccess") return;
    const registered = pi.getAllTools().find(({ name }) => name === tool);
    if (isBuiltin(registered) && (readTools.has(tool) || init.permission === "autoAcceptEdits" && editTools.has(tool))) return;
    if (isBridgeTool(registered) && (bridgeTools.has(tool) || tool === "tool_search")) return;
    if (awaitingApproval) return cancelled;

    awaitingApproval = true;
    try {
      const decision = await bridge.request("approveTool", { tool, toolCallId, args: redact(args) }, signal);
      if (!bridge.connected || signal?.aborted) return cancelled;
      if (decision === true) return;
      return { block: true, reason: "The user declined this tool call." };
    } catch {
      return cancelled;
    } finally {
      awaitingApproval = false;
    }
  });

  pi.on("tool_result", ({ content, details, structuredContent }) =>
    secrets.size ? redact({ content, details, structuredContent }) : undefined);
}

const bridgeKey = Symbol.for("hvc.pi-extension.bridge");
const processBridges = globalThis as typeof globalThis & { [bridgeKey]?: PiBridge };

export default async function hiveVibePiExtension(pi: ExtensionAPI) {
  try {
    const bridge = processBridges[bridgeKey] ??= openBridge();
    await installPiExtension(pi, bridge, realpathSync(fileURLToPath(import.meta.url)));
  } catch {
    // Pi otherwise reports a load error and continues without the permission hook.
    process.stderr.write("HiveVibe Code could not initialize its Pi extension.\n");
    process.exit(1);
  }
}
