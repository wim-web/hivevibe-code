import { randomUUID } from "node:crypto";
import type { AssistantMessage, ImageContent } from "@earendil-works/pi-ai";
import type { AgentSessionEvent, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { startPiRpc, type PiEvent } from "./pi-rpc.ts";
import type { createExtensionUI } from "./extension-ui.ts";
import { sessionCommands, expandSkillChips, type SkillRef } from "./hvc-extension.ts";
import type { PiBridgeInit } from "./pi-extension.ts";
import type { WorkerEvent } from "./worker-output.ts";

interface ClientOptions {
  cwd: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  initialization: PiBridgeInit;
  tools: ToolDefinition[];
  ui?: ReturnType<typeof createExtensionUI>["uiContext"];
  approve(tool: string, args: unknown): Promise<boolean>;
  emit(event: WorkerEvent): void;
  onSessionEvent(event: AgentSessionEvent): void;
  onExit(error: Error): void;
}

// Pi's RPC owns the run. Only application-specific hooks (tools, approval,
// redaction and delivery receipts) go over the extension's private pipe.
export function connectPi(options: ClientOptions) {
  const { ui, emit } = options;
  const tools = new Map(options.tools.map(tool => [tool.name, tool]));
  let active: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let signal = new AbortController();
  let assistant: AssistantMessage | undefined;
  let text = "";
  let thought = "";
  let closed = false;
  let failed: Error | undefined;
  let booted = false;
  let skills: SkillRef[] = [];
  const pending = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  const ready = Promise.withResolvers<void>();
  pending.set("ready", ready);
  const rpc = startPiRpc({
    cwd: options.cwd, args: options.args, env: options.env,
    onEvent, onExit: fail,
    onBridge(message) {
      if (message.type === "event") {
        const event = message.event;
        if (event?.type === "ready") ready.resolve();
        if (event?.type === "ack") {
          const request = pending.get(event.id);
          if (event.error) request?.reject(new Error("The Pi extension could not apply this request."));
          else request?.resolve();
        }
        if (event?.type === "notice") emit(event);
      } else if (message.type === "request") {
        void handleBridge(message).then(
          result => rpc.bridge({ type: "response", id: message.id, ok: true, result }),
          () => rpc.bridge({ type: "response", id: message.id, ok: false, error: "HiveVibe Code could not run this tool." })
        ).catch(() => fail(new Error("The Pi extension disconnected.")));
      }
    },
  });

  function fail(error: Error) {
    if (failed) return;
    failed = error;
    signal.abort();
    active?.reject(error);
    for (const item of pending.values()) item.reject(error);
    if (booted && !closed) options.onExit(error);
  }

  async function handleBridge({ method, params }: PiEvent) {
    if (method === "init") {
      return { ...options.initialization, tools: options.tools.map(({ execute, ...tool }) => tool) };
    }
    if (!active || signal.signal.aborted || typeof params?.tool !== "string") throw new Error("No active turn.");
    if (method === "approveTool") return options.approve(params.tool, params.args);
    const tool = tools.get(params.tool);
    if (method !== "executeTool" || !tool) throw new Error("Unknown tool.");
    // These tools belong to the worker and take no Pi ExtensionContext.
    return (tool.execute as unknown as (id: string, args: unknown, signal: AbortSignal) => Promise<unknown>)(
      params.toolCallId, params.args, signal.signal);
  }

  async function extensionUI(event: PiEvent) {
    const opts = { timeout: event.timeout, signal: signal.signal };
    let value: string | undefined;
    switch (event.method) {
      case "notify": return ui?.notify(event.message, event.notifyType);
      case "setStatus": return ui?.setStatus(event.statusKey, event.statusText);
      case "select": value = await ui?.select(event.title, event.options, opts); break;
      case "input": value = await ui?.input(event.title, event.placeholder, opts); break;
      case "editor": value = await ui?.editor(event.title, event.prefill); break;
      case "confirm": {
        const confirmed = await ui?.confirm(event.title, event.message, opts);
        return rpc.extensionResponse(event.id, { confirmed: confirmed === true });
      }
      default: return;
    }
    rpc.extensionResponse(event.id, value === undefined ? { cancelled: true } : { value });
  }

  function onEvent(event: PiEvent) {
    if (event.type === "extension_ui_request") {
      void extensionUI(event).catch(() => fail(new Error("Pi extension dialog failed.")));
      return;
    }
    if (event.type === "agent_settled") active?.resolve();
    if (event.type === "message_start" && event.message?.role === "assistant") {
      text = "";
      thought = "";
    }
    if (event.type === "message_end" && event.message?.role === "assistant") assistant = event.message;
    if (event.type === "message_update") {
      // The JSON stream omits the cumulative message and sends only deltas.
      const delta = event.assistantMessageEvent;
      if (delta?.type === "text_delta") text += delta.delta;
      if (delta?.type === "thinking_delta") thought += delta.delta;
      event.message = { role: "assistant", usage: event.usage, content: [
        { type: "text", text }, { type: "thinking", thinking: thought },
      ] };
    }
    options.onSessionEvent(event as AgentSessionEvent);
  }

  async function send(data: Record<string, unknown>) {
    if (failed) throw failed;
    const id = randomUUID();
    const wait = Promise.withResolvers<void>();
    pending.set(id, wait);
    const timer = setTimeout(() => wait.reject(new Error("Pi extension timed out.")), 15_000);
    try {
      rpc.bridge({ ...data, id });
      await wait.promise;
      return id;
    } finally {
      clearTimeout(timer);
      pending.delete(id);
    }
  }

  async function initialize(provider: string, model: string, level: string, file?: string) {
    const timeout = setTimeout(() => ready.reject(new Error("Pi did not load the HiveVibe Code extension. Install Pi 1.10.0 or newer.")), 20_000);
    let state;
    try {
      [state] = await Promise.all([rpc.request({ type: "get_state" }), ready.promise]);
    } finally {
      pending.delete("ready");
      clearTimeout(timeout);
    }
    if (file && state.sessionFile !== file) throw new Error("Pi opened a different conversation.");
    if (state.model?.id !== model || state.model?.provider !== provider) {
      await rpc.request({ type: "set_model", provider, modelId: model });
    }
    await rpc.request({ type: "set_thinking_level", level });
    const selected = await rpc.request({ type: "get_state" });
    if (selected.model?.id !== model || selected.model?.provider !== provider) throw new Error("Pi did not select the requested model.");
    const catalog = sessionCommands((await rpc.request({ type: "get_commands" })).commands);
    skills = catalog.skills;
    booted = true;
    return { model: selected.model, autoCompactionEnabled: selected.autoCompactionEnabled, commands: catalog.commands };
  }

  async function prompt(message: string, images: ImageContent[], receipt?: object) {
    if (failed) throw failed;
    assistant = undefined;
    signal = new AbortController();
    const settled = Promise.withResolvers<void>();
    active = settled;
    // An exit can race preflight, before the caller starts awaiting settlement.
    void settled.promise.catch(() => {});
    const ids = new Set<string>();
    receiptIds = ids;
    try {
      if (receipt) {
        const expanded = await expandSkillChips(message, skills);
        for (const item of expanded.failed) emit({ type: "notice", level: "error", code: "skillUnreadable", text: item.filePath });
        message = expanded.text;
        ids.add(await send({ type: "receipt", receipt }));
      }
      if (signal.signal.aborted) return { handled: true };
      const { disposition } = await rpc.request({ type: "prompt", message, images }, 0);
      if (disposition === "handled") return { handled: true };
      await settled.promise;
      return { handled: false, assistant: lastAssistant() };
    } finally {
      active = undefined;
      signal.abort();
      if (!failed) for (const id of ids) rpc.bridge({ type: "discardReceipt", id });
    }
  }
  function lastAssistant() { return assistant; }
  let receiptIds = new Set<string>();

  async function steer(message: string, images: ImageContent[], receipt: object) {
    const turn = active;
    if (!turn || signal.signal.aborted) return false;
    const id = await send({ type: "receipt", receipt, delivery: "steer" });
    if (active !== turn || signal.signal.aborted) {
      rpc.bridge({ type: "discardReceipt", id });
      return false;
    }
    receiptIds.add(id);
    const result = await rpc.request({ type: "steer", message, images });
    return result.disposition !== "handled";
  }

  async function close() {
    closed = true;
    fail(new Error("Pi session closed."));
    await rpc.close();
  }
  return {
    initialize, prompt, steer, send, close, request: rpc.request,
    abort() {
      signal.abort();
      void rpc.request({ type: "abort" }).catch(() => {});
    },
  };
}
