import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Duplex } from "node:stream";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { installPiExtension, type PiBridge, type PiBridgeInit } from "./pi-extension.ts";

const extensionPath = fileURLToPath(new URL("./pi-extension.ts", import.meta.url));
const cliPath = fileURLToPath(new URL("./node_modules/.bin/pi", import.meta.url));

function fixture(init: Partial<PiBridgeInit> = {}) {
  const handlers = new Map<string, (...args: any[]) => any>();
  const tools = new Map<string, ToolDefinition>();
  const events: unknown[] = [];
  const calls: Array<{ method: string; params: unknown }> = [];
  let command: Parameters<PiBridge["onCommand"]>[0] = () => {};
  const pi = {
    on: (event: string, callback: (...args: any[]) => any) => handlers.set(event, callback),
    registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
    getAllTools: () => [
      { name: "read", sourceInfo: { source: "builtin" } },
      { name: "write", sourceInfo: { source: "builtin" } },
      { name: "ls", sourceInfo: { source: "project", path: "/tmp/another-extension.ts" } },
      ...[...tools.values()].map((tool) => ({ ...tool, sourceInfo: { source: "local", path: extensionPath } })),
    ],
  } as unknown as ExtensionAPI;
  const bridge: PiBridge = {
    connected: true,
    async request(method, params) {
      if (method === "init") return { permission: "supervised", chatInstructions: "Use shell fences.", ...init };
      calls.push({ method, params });
      if (method === "approveTool") return (params as { tool: string }).tool === "write";
      return { content: [{ type: "text", text: "fixture login-token" }], details: { saved: "login-token" } };
    },
    event: (event) => events.push(event),
    onCommand: (handler) => { command = handler; },
  };
  const ctx = { cwd: "/fixture", isProjectTrusted: () => false, modelRegistry: {} };
  return {
    tools, bridge, calls, events,
    deliver: (...args: Parameters<typeof command>) => command(...args),
    fire: (event: string, ...args: unknown[]) => handlers.get(event)!(...args, ctx),
    install: () => installPiExtension(pi, bridge, extensionPath),
  };
}

test("the Pi extension preserves the receipt and redacts completed messages", async () => {
  const pi = fixture({ redactions: ["login-token"] });
  await pi.install();
  await pi.fire("session_start", {});
  const receipt = {
    queuedID: "queued", submissionID: "submission", automationTaskID: "automation",
    input: { text: "before login-token" }, model: { provider: "local", model: "fixture" },
    handoff: { records: 3 },
  };
  pi.deliver({ type: "receipt", id: "prompt", receipt });
  pi.deliver({ type: "receipt", id: "never-used", receipt: {}, delivery: "steer" });
  pi.deliver({ type: "discardReceipt", id: "never-used" });
  pi.deliver({ type: "receipt", id: "steer", receipt: { queuedID: "steered", input: { text: "new input" } }, delivery: "steer" });
  await pi.fire("input", { text: "expanded", source: "rpc" });
  const start = { messageType: "user", systemPromptOptions: { appendSystemPrompt: "User's instructions." } };
  await pi.fire("before_agent_start", start);
  assert.equal(start.systemPromptOptions.appendSystemPrompt, "User's instructions.\n\nUse shell fences.");
  const user = { role: "user", content: [{ type: "text", text: "expanded login-token" }] };
  assert.deepEqual(await pi.fire("message_end", { message: user }), {
    message: {
      role: "user", content: [{ type: "text", text: "expanded [Pi login token removed]" }],
      workspaceQueuedID: "queued", workspaceSubmissionID: "submission", workspaceAutomationTaskID: "automation",
      workspaceInput: { text: "before [Pi login token removed]" }, workspaceModel: receipt.model, workspaceHandoff: receipt.handoff,
    },
  });
  await pi.fire("input", { text: "new input", source: "rpc", streamingBehavior: "steer" });
  assert.equal((await pi.fire("message_end", { message: user })).message.workspaceQueuedID, "steered");
  assert.deepEqual(pi.events, [
    { type: "ready" }, { type: "ack", id: "prompt" }, { type: "ack", id: "never-used" }, { type: "ack", id: "steer" },
    { type: "notice", level: "warning", code: "projectUntrusted", text: "/fixture" },
  ]);
});

test("the Pi extension gates tools and forwards HiveVibe Code results", async () => {
  const pi = fixture({
    redactions: ["login-token"],
    tools: [{ name: "bridge_tool", label: "Bridge tool", description: "Fixture", parameters: {} as ToolDefinition["parameters"] }],
  });
  await pi.install();
  const call = (tool: string) => pi.fire("tool_call", { toolName: tool, toolCallId: "call", input: { text: "login-token" } });
  assert.equal(await call("read"), undefined);
  assert.equal(await call("bridge_tool"), undefined);
  assert.equal(await call("write"), undefined);
  assert.deepEqual(await call("ls"), { block: true, reason: "The user declined this tool call." });
  assert.deepEqual(pi.calls, ["write", "ls"].map((tool) => ({
    method: "approveTool", params: { tool, toolCallId: "call", args: { text: "[Pi login token removed]" } },
  })));
  const result = await pi.tools.get("bridge_tool")!.execute("call", { value: "fixture" }, undefined, undefined, {} as never);
  assert.deepEqual(result, {
    content: [{ type: "text", text: "fixture [Pi login token removed]" }],
    details: { saved: "[Pi login token removed]" },
  });
  assert.deepEqual(await pi.fire("tool_result", { ...result, structuredContent: { token: "login-token" } }), {
    ...result, structuredContent: { token: "[Pi login token removed]" },
  });
  Object.defineProperty(pi.bridge, "connected", { value: false });
  assert.equal((await call("read")).block, true);
});

test("external Pi loads the extension and accepts an in-memory credential over fd 3", { timeout: 15_000 },
  (t) => checkExternalPi(t));

test("standalone Pi can use fd 3 when Bun cannot wrap it in a Socket", { timeout: 15_000 }, async (t) => {
  const preload = `
    import net from "node:net";
    import { syncBuiltinESMExports } from "node:module";
    process.versions.bun = "1.4.4";
    net.Socket = class extends net.Socket {
      constructor(options) {
        if (options?.fd === 3) throw new Error("Socket is closed");
        super(options);
      }
    };
    syncBuiltinESMExports();
  `;
  await checkExternalPi(t, ["--import", "data:text/javascript," + encodeURIComponent(preload)]);
});

async function checkExternalPi(t: TestContext, nodeArgs: string[] = []) {
  const agentDir = await mkdtemp(join(tmpdir(), "hvc-pi-extension-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  // The distributed extension has no adjacent installation of pi-coding-agent.
  const isolatedExtension = join(await realpath(agentDir), "pi-extension.ts");
  await copyFile(extensionPath, isolatedExtension);
  const inspectPath = join(agentDir, "inspect.mjs");
  await writeFile(inspectPath, `export default (pi) => {
    pi.registerCommand("fixture-tools", {
      async handler(_args, ctx) {
        ctx.ui.notify(JSON.stringify({
          active: pi.getActiveTools(),
          search: pi.getAllTools().find(({ name }) => name === "tool_search")?.sourceInfo,
        }));
      },
    });
  };`);
  const child = spawn(process.execPath, [
    ...nodeArgs, cliPath, "--agent-dir", agentDir, "--mode", "rpc", "--no-session", "--no-mcp",
    "--no-approve", "--offline", "--extension", isolatedExtension, "--extension", inspectPath, "--model", "local/fixture",
  ], { cwd: agentDir, env: { PATH: process.env.PATH }, stdio: ["pipe", "pipe", "pipe", "pipe"] });
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  const exited = once(child, "exit");
  let diagnostics = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { diagnostics += chunk; });
  const sideband = child.stdio[3] as Duplex;
  const fd3 = createInterface({ input: sideband, crlfDelay: Infinity });
  const output = createInterface({ input: child.stdout });
  const send = (message: object) => sideband.write(JSON.stringify(message) + "\n");
  const wait = async (lines: ReturnType<typeof createInterface>, condition: (message: any) => boolean): Promise<any> => {
    const match = new Promise((resolve, reject) => {
      const read = (line: string) => {
        const message = JSON.parse(line);
        if (!condition(message)) return;
        lines.removeListener("line", read);
        resolve(message);
      };
      lines.on("line", read);
      lines.once("close", () => reject(new Error(diagnostics || "Pi exited before sending a response.")));
    });
    return match;
  };
  const init = await wait(fd3, ({ method }) => method === "init");
  const ready = wait(fd3, ({ event }) => event?.type === "ready");
  send({ type: "response", id: init.id, ok: true, result: {
    permission: "supervised", chatInstructions: "", credentialProvider: "local",
    tools: [{
      name: "mcp__fixture__probe", label: "Fixture tool", description: "Fixture tool", exposure: "deferred",
      parameters: { type: "object", properties: {} } as ToolDefinition["parameters"],
    }],
    provider: { name: "local", config: {
      api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", apiKey: "placeholder",
      models: [{
        id: "fixture", name: "Fixture", input: ["text"], reasoning: false, contextWindow: 8192, maxTokens: 1024,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }],
    } },
  } satisfies PiBridgeInit });
  await ready;
  const credential = wait(fd3, ({ event }) => event?.id === "key");
  send({ type: "credential", id: "key", key: "fixture-key" });
  assert.deepEqual((await credential).event, { type: "ack", id: "key" });
  const state = wait(output, ({ id }) => id === "state");
  child.stdin.write(JSON.stringify({ type: "get_state", id: "state" }) + "\n");
  assert.equal((await state).data.model.id, "fixture");
  const info = wait(output, ({ type, method }) => type === "extension_ui_request" && method === "notify");
  child.stdin.write(JSON.stringify({ type: "prompt", message: "/fixture-tools" }) + "\n");
  const { active, search } = JSON.parse((await info).message);
  assert(active.includes("tool_search"), JSON.stringify(active));
  assert(!active.includes("mcp__fixture__probe"), JSON.stringify(active));
  assert.equal(search.path, isolatedExtension);
  child.stdin.end();
  sideband.end();
  assert.deepEqual(await exited, [0, null], diagnostics);
}
