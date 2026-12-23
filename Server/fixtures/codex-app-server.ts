// A stand-in `codex app-server` for codex-agent.test.ts. It logs every line it receives to CODEX_FIXTURE_LOG and
// plays a turn chosen by the prompt's first word.
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

interface Params {
  threadId: string;
  turnId: string;
  expectedTurnId: string;
  cwd: string;
  cwds: string[];
  model: string;
  cursor?: string;
  input: { type: string; text?: string }[];
  toolOutput?: { output: string };
}

interface Message {
  id: string;
  method?: string;
  params: Params;
  result?: unknown;
  error?: unknown;
}

interface Terminal {
  processId: string;
  itemId: string;
  command: string;
  cwd: string;
  osPid: number;
}

const log = (entry: unknown) => appendFileSync(process.env.CODEX_FIXTURE_LOG!, JSON.stringify(entry) + "\n");
const send = (message: unknown) => process.stdout.write(JSON.stringify(message) + "\n");
const notify = (method: string, params: unknown) => send({ method, params });
const pending = new Map<string, (result: unknown) => void>();
const waiting = new Map<string, (params: Params) => void>();
let nextRequest = 0;
let archived = process.env.CODEX_FIXTURE_ARCHIVED === "1";
// The commands unified exec left running, which thread/backgroundTerminals lists.
let terminals: Terminal[] = [];

log({ argv: process.argv.slice(2), codexHome: process.env.CODEX_HOME ?? null, cwd: process.cwd(), pid: process.pid });
if (process.argv[2] === "exec") {
  const argv = process.argv.slice(2);
  const prompt = readFileSync(0, "utf8");
  const image = argv.indexOf("--image");
  log({ method: "cloud/exec", params: { argv, prompt, cwd: process.cwd(), home: process.env.CODEX_HOME,
    image: image < 0 ? undefined : readFileSync(argv[image + 1]!, "base64") } });
  if (!argv.includes("--cloud") || !argv.includes("--json")) process.exit(2);
  const thread_id = "aabbccdd-1111-2222-3333-444455556666";
  send({ type: "thread.started", thread_id });
  send({ type: "turn.started" });
  if (prompt === "refuse") {
    send({ type: "turn.failed", error: { message: "Cloud approval required" } });
    process.exit(1);
  }
  if (prompt === "wait") {
    process.on("SIGINT", () => {
      log({ method: "cloud/interrupt", params: thread_id });
      process.exit(1);
    });
    send({ type: "item.started", item: { type: "command_execution", command: "cloud command" } });
    await new Promise(resolve => setTimeout(resolve, 10_000));
  }
  send({ type: "item.completed", item: { type: "agent_message", id: "answer", text: "Cloud reply" } });
  send({ type: "turn.completed" });
  process.exit(0);
}
// Some builds print a banner before the protocol starts.
process.stdout.write("codex app-server fixture\n");

function ask(method: string, params: unknown) {
  const id = `server-${++nextRequest}`;
  send({ id, method, params });
  return new Promise<unknown>((resolve) => pending.set(id, resolve));
}

function waitFor(method: string) {
  return new Promise<Params>((resolve) => waiting.set(method, resolve));
}

const models = [
  {
    id: "gpt-test", model: "gpt-test", displayName: "gpt-test-codex", hidden: false, isDefault: true,
    defaultReasoningEffort: "medium", inputModalities: ["text", "image"],
    supportedReasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]
      .map((reasoningEffort) => ({ reasoningEffort, description: reasoningEffort })),
    additionalSpeedTiers: ["fast", "ultrafast"], defaultServiceTier: null,
    serviceTiers: [
      { id: "priority", name: "Fast", description: "2x speed, increased usage" },
      { id: "ultrafast", name: "Ultrafast", description: "The fastest available responses." },
    ],
    availableAccessPrograms: { cyber: ["standard", "daybreakBlue"], daybreakAvailability: "available" },
  },
  {
    // Codex before `serviceTiers` lists speeds by id only.
    id: "text-only", model: "text-only", displayName: "Text Only", hidden: false, isDefault: false,
    defaultReasoningEffort: "ultra", inputModalities: ["text"],
    supportedReasoningEfforts: [{ reasoningEffort: "ultra", description: "ultra" }],
    additionalSpeedTiers: ["fast"],
  },
];

async function playTurn(threadId: string, turnId: string, prompt: string, cwd: string, params: Params) {
  const at = { threadId, turnId };
  const say = (itemId: string, text: string, phase?: string) => {
    notify("item/started", { ...at, item: { type: "agentMessage", id: itemId, text: "", phase } });
    notify("item/agentMessage/delta", { ...at, itemId, delta: text });
    notify("item/completed", { ...at, item: { type: "agentMessage", id: itemId, text, phase } });
  };
  const complete = (status = "completed", error?: { message: string; codexErrorInfo?: string }) => notify("turn/completed", { threadId, turn: {
    id: turnId, status, items: [], ...(error && { error }),
  } });
  notify("turn/started", { threadId, turn: { id: turnId, status: "inProgress", items: [] } });
  if (params.toolOutput) {
    const reports: { result: string }[] = JSON.parse(params.toolOutput.output);
    say("answer", reports.every(({ result }) => result === "Tests pass.") ? "The tests passed." : "Missing report.", "final_answer");
    return complete();
  }
  switch (prompt.split(/\s/, 1)[0]) {
    case "async-question":
    case "async-replay":
    case "async-failed": {
      const item = { type: "agentMessage", id: "question", phase: "final_answer", text: "Choose a color.",
        delivery: "async", questions: [{ title: "Which color?", options: ["Ocean", "Ember"] }] };
      notify("item/completed", { ...at, item });
      if (prompt === "async-failed") return complete("failed", { message: "Failed while asking" });
      const replay = prompt === "async-replay" ? { type: item.type, id: item.id, text: item.text } : item;
      return notify("turn/completed", { threadId, turn: { id: turnId, status: "completed", items: [replay] } });
    }
    case "during-answer":
    case "during-wait":
    case "late-subagent-v1":
    case "late-subagent-v2":
    case "recheck-subagent":
    case "held-subagent":
    case "failed-parent": {
      const children = prompt === "late-subagent-v2" ? ["audit", "review"] : [prompt === "failed-parent" ? "orphan" : "audit"];
      const v1 = prompt === "late-subagent-v1";
      const activity = (name: string, kind: string) => ({ type: "subAgentActivity", agentThreadId: `thread-${name}`,
        agentPath: `/root/${name}`, kind, id: `${name}-${kind}` });
      for (const name of children) {
        const child = `thread-${name}`;
        if (v1) {
          notify("item/completed", { ...at, item: { type: "collabAgentToolCall", id: "spawn", tool: "spawnAgent",
            receiverThreadIds: [child], agentsStates: { [child]: { status: "pendingInit" } } } });
        } else {
          notify("item/started", { ...at, item: activity(name, prompt === "recheck-subagent" ? "interacted" : "started") });
        }
        notify("turn/started", { threadId: child, turn: { id: `${turnId}-${name}`, rootTurnId: turnId, status: "inProgress" } });
      }
      const finishFirst = !prompt.startsWith("during-");
      if (finishFirst) {
        say("waiting", "WAITING", "final_answer");
        if (prompt === "failed-parent") return complete("failed", { message: "Parent failed." });
        complete();
      }
      for (const name of children) {
        const child = { threadId: `thread-${name}`, turnId: `${turnId}-${name}` };
        if (prompt === "held-subagent") {
          return notify("item/started", { ...child, item: { type: "commandExecution", id: "check", command: "npm test", cwd } });
        }
        notify("item/completed", { ...child, item: {
          type: "agentMessage", id: `report-${name}`, text: "Tests pass.", phase: "final_answer",
        } });
        if (!v1) notify("item/started", { ...at, item: activity(name, "completed") });
        notify("turn/completed", { threadId: child.threadId, turn: { id: child.turnId, status: "completed" } });
        if (!v1) notify("item/completed", { ...at, item: activity(name, "completed") });
      }
      if (finishFirst) return;
      if (prompt === "during-wait") {
        notify("item/completed", { ...at, item: { type: "collabAgentToolCall", tool: "wait", status: "completed",
          id: "wait", receiverThreadIds: [], agentsStates: {} } });
        say("answer", "I read the report.", "final_answer");
      } else say("waiting", "WAITING", "final_answer");
      return complete();
    }
    case "serve-and-wait":
    case "serve":
      terminals = [{ processId: "proc-1", itemId: "item-1", command: "/bin/zsh -lc 'npm run dev'", cwd, osPid: 4242 }];
      if (prompt === "serve-and-wait") {
        notify("item/started", { ...at, item: {
          type: "commandExecution", id: "item-1", command: terminals[0].command, cwd,
        } });
        notify("item/started", { ...at, item: {
          type: "mcpToolCall", id: "pr", server: "hvc_pull_requests", tool: "pull_request_read",
        } });
        await waitFor("turn/steer");
        say("m1", "Continuing.");
        return complete();
      }
      say("m1", "The dev server runs in the background.");
      return complete();
    case "phases":
      say("p1", "Checking the history.", "commentary");
      say("p2", '::browser-complete{title="Verified import"}', "commentary");
      say("answer", "Import restored.", "final_answer");
      return complete();
    case "subagents": {
      // A spawned agent works in its own thread, whose turn and items stream on the same connection.
      const child = { threadId: "thread-child", turnId: "turn-child" };
      notify("turn/started", { threadId: child.threadId, turn: { id: child.turnId, status: "inProgress", items: [] } });
      notify("item/completed", { ...at, item: {
        type: "collabAgentToolCall", id: "spawn-1", tool: "spawnAgent", status: "completed", senderThreadId: threadId,
        receiverThreadIds: [child.threadId], prompt: "Audit the tests", model: "gpt-test", reasoningEffort: "low",
        agentsStates: { [child.threadId]: { status: "pendingInit", message: null } },
      } });
      notify("item/started", { ...child, item: { type: "commandExecution", id: "child-cmd", command: "npm test", cwd } });
      notify("item/agentMessage/delta", { ...child, itemId: "child-m1", delta: "Tests pass." });
      notify("item/completed", { ...child, item: { type: "agentMessage", id: "child-m1", text: "Tests pass.", phase: "final_answer" } });
      notify("turn/completed", { threadId: child.threadId, turn: { id: child.turnId, status: "completed", items: [] } });
      notify("item/completed", { ...at, item: {
        type: "collabAgentToolCall", id: "wait-1", tool: "wait", status: "completed", senderThreadId: threadId,
        receiverThreadIds: [child.threadId], agentsStates: { [child.threadId]: { status: "completed", message: "Tests pass." } },
      } });
      say("answer", "The child says the tests pass.", "final_answer");
      return complete();
    }
    case "partial-answer":
      say("p1", "Checking.", "commentary");
      say("a1", "First result.", "partial_answer");
      say("p2", "Checking again.", "commentary");
      say("a2", "Second result.", "final_answer");
      notify("item/completed", { ...at, item: { type: "agentMessage", id: "a2", text: "Second result." } });
      return complete();
    case "no-final-phase":
      say("p1", "Checking.", "commentary");
      say("a1", "First result.", "partial_answer");
      return complete();
    case "commentary-only":
      say("p1", "I need the file to continue.", "commentary");
      return complete();
    case "usage": {
      const breakdown = (total: number) => ({ totalTokens: total, inputTokens: total - 500, cachedInputTokens: 1_000,
        outputTokens: 500, reasoningOutputTokens: 100 });
      notify("thread/tokenUsage/updated", { threadId: "thread-other", turnId,
        tokenUsage: { last: breakdown(9_999), total: breakdown(9_999), modelContextWindow: 1_000 } });
      notify("thread/tokenUsage/updated", { ...at,
        tokenUsage: { last: breakdown(45_000), total: breakdown(90_000), modelContextWindow: 258_400 } });
      notify("item/started", { ...at, item: { type: "contextCompaction", id: "compact-1" } });
      notify("item/completed", { ...at, item: { type: "contextCompaction", id: "compact-1" } });
      notify("thread/tokenUsage/updated", { ...at,
        tokenUsage: { last: breakdown(12_000), total: breakdown(102_000), modelContextWindow: null } });
      say("m1", "Counted.");
      complete();
      // Usage for no running turn, which T3 Code drops.
      notify("thread/tokenUsage/updated", { threadId, turnId,
        tokenUsage: { last: breakdown(46_000), total: breakdown(136_000), modelContextWindow: null } });
      return;
    }
    case "hello": {
      const command = { type: "commandExecution", id: "cmd-1", command: "/bin/zsh -lc 'ls -la'", cwd };
      notify("item/started", { ...at, item: command });
      notify("item/completed", { ...at, item: { ...command, status: "completed" } });
      notify("item/started", { ...at, item: { type: "agentMessage", id: "m1", text: "" } });
      notify("item/agentMessage/delta", { ...at, itemId: "m1", delta: "Hel" });
      notify("item/agentMessage/delta", { ...at, itemId: "m1", delta: "lo" });
      notify("item/completed", { ...at, item: { type: "agentMessage", id: "m1", text: "Hello" } });
      notify("item/started", { ...at, item: { type: "webSearch", id: "search-1", query: "" } });
      notify("item/completed", { ...at, item: { type: "webSearch", id: "search-1", query: "HiveVibe Code codex" } });
      notify("item/started", { ...at, item: { type: "mcpToolCall", id: "mcp-1", server: "hvc_threads", tool: "read_thread" } });
      // Codex's browser and Computer Use plugins describe each `js` call in its title.
      notify("item/started", { ...at, item: { type: "mcpToolCall", id: "mcp-2", server: "cua_repl", tool: "js",
        arguments: { code: "await cua.getState();", title: " Checking the\nopen tabs " } } });
      notify("item/started", { ...at, item: { type: "mcpToolCall", id: "mcp-3", server: "cua_repl", tool: "js",
        arguments: { code: "await cua.getState();" } } });
      notify("item/started", { ...at, item: { type: "dynamicToolCall", id: "tool-1", namespace: null, tool: "js",
        arguments: { code: "1 + 1" } } });
      notify("item/started", { ...at, item: { type: "mcpToolCall", id: "mcp-4", server: "codex_apps", tool: "github_create_issue",
        arguments: { title: "Fix the label" }, appContext: { connectorId: "github", appName: "GitHub", actionName: "Create issue" } } });
      notify("item/started", { ...at, item: { type: "commandExecution", id: "cmd-2", command: "bash -lc 'a' b" } });
      notify("item/started", { ...at, item: { type: "fileChange", id: "edit-0", changes: [
        { path: `${cwd}/src/a.txt`, kind: { type: "update" }, diff: "" },
        { path: `${cwd}/b.txt`, kind: { type: "add" }, diff: "" },
      ] } });
      // A late line from an older turn must not reach this one.
      notify("item/agentMessage/delta", { threadId, turnId: "turn-old", itemId: "x", delta: "stray" });
      say("m2", "World");
      return complete();
    }
    case "approve": {
      const command = await ask("item/commandExecution/requestApproval", {
        ...at, itemId: "cmd-1", command: "rm -rf build", cwd, reason: "Clean the build folder", startedAtMs: 1,
      });
      notify("item/started", { ...at, item: { type: "fileChange", id: "edit-1", changes: [
        { path: `${cwd}/a.txt`, kind: { type: "update" }, diff: "@@ -1 +1 @@\n-old\n+new\n" },
      ] } });
      const edit = await ask("item/fileChange/requestApproval", { ...at, itemId: "edit-1", startedAtMs: 2 });
      const permissions = { fileSystem: { write: [`${cwd}/out`] }, network: { enabled: true } };
      const granted = await ask("item/permissions/requestApproval", {
        ...at, itemId: "perm-1", cwd, permissions, reason: "Write the report", startedAtMs: 3,
      });
      const legacy = await ask("execCommandApproval", {
        conversationId: threadId, callId: "legacy", command: ["ls"], cwd, parsedCmd: [],
      });
      say("m1", JSON.stringify({ command, edit, granted, legacy }));
      return complete();
    }
    case "network": {
      const command = await ask("item/commandExecution/requestApproval", {
        ...at, itemId: "cmd-2", command: "curl example.com", cwd, startedAtMs: 1,
        networkApprovalContext: { host: "example.com", protocol: "https" },
      });
      say("m1", JSON.stringify(command));
      return complete();
    }
    case "app": {
      const response = await ask("mcpServer/elicitation/request", {
        ...at, serverName: "computer-use", mode: "form", message: "Allow ChatGPT to use Safari?",
        _meta: { app_name: "Safari", persist: ["session", "always"] },
        requestedSchema: { type: "object", properties: {
          approval: { type: "string", enum: ["once", "session", "always"] },
          always: { type: "boolean", title: "Always allow" },
        }, required: ["approval"] },
      });
      const page = await ask("mcpServer/elicitation/request", {
        ...at, serverName: "browser", mode: "url", message: "Sign in", url: "https://example.com", elicitationId: "e1",
      });
      say("m1", JSON.stringify({ response, page }));
      return complete();
    }
    case "ask": {
      const response = await ask("item/tool/requestUserInput", { ...at, itemId: "ask-1", isBlocking: true, questions: [
        { id: "q_color", header: "Color", question: "Pick one", options: [
          { label: "Red", description: "warm" }, { label: "Blue", description: "cool" },
        ] },
        { id: "q_name", header: "", question: "Your name?", isOther: true },
      ] });
      say("m1", JSON.stringify(response));
      return complete();
    }
    case "wait": {
      say("m1", "partial");
      await waitFor("turn/interrupt");
      return complete("interrupted");
    }
    case "steer": {
      notify("item/agentMessage/delta", { ...at, itemId: "m1", delta: "working" });
      const steered = await waitFor("turn/steer");
      notify("item/agentMessage/delta", { ...at, itemId: "m1", delta: ` + ${steered.input[0].text}` });
      return complete();
    }
    case "steer-between-updates": {
      say("before", "First update", "commentary");
      await waitFor("turn/steer");
      say("after", "Second update", "commentary");
      notify("item/started", { ...at, item: { type: "commandExecution", id: "cmd", command: "ls", cwd } });
      say("answer", "Final reply", "final_answer");
      return notify("turn/completed", { threadId, turn: { id: turnId, status: "completed", items: [
        { id: "before", type: "agentMessage", text: "First update", phase: "commentary" },
        { id: "after", type: "agentMessage", text: "Second update", phase: "commentary" },
        { id: "answer", type: "agentMessage", text: "Final reply", phase: "final_answer" },
      ] } });
    }
    case "fail":
      notify("error", { ...at, willRetry: true, error: { message: "Reconnecting... 1/5" } });
      notify("error", { ...at, willRetry: false, error: { message: "stream disconnected" } });
      say("m1", "Partly done");
      return complete("failed", { message: "Quota exceeded" });
    case "overloaded":
      say("m1", "Starting");
      return complete("failed", { message: "Selected model is at capacity.", codexErrorInfo: "serverOverloaded" });
    case "stall":
      notify("error", { ...at, willRetry: true, error: {
        message: "Reconnecting... 1/5", additionalDetails: "stream disconnected before completion",
      } });
      await waitFor("turn/interrupt");
      return complete("interrupted");
    case "recover":
      notify("error", { ...at, willRetry: true, error: { message: "Reconnecting... 1/5" } });
      say("m1", "Back again");
      await new Promise<void>((resolve) => setTimeout(resolve, 400));
      return complete();
    case "plan":
      say("m1", "Here is the plan.");
      notify("item/started", { ...at, item: { type: "plan", id: "p1", text: "" } });
      notify("item/plan/delta", { ...at, itemId: "p1", delta: "1. Read" });
      notify("item/completed", { ...at, item: { type: "plan", id: "p1", text: "1. Read\n2. Write" } });
      return complete();
    case "notices":
      notify("mcpServer/startupStatus/updated", { threadId, name: "linear", status: "failed", error: "connection refused" });
      notify("mcpServer/startupStatus/updated", { threadId: "thread-child", name: "child", status: "failed", error: "x" });
      notify("item/autoApprovalReview/completed", { ...at, targetItemId: "cmd-1",
        review: { status: "denied", rationale: "It deletes the build folder." } });
      notify("hook/completed", { ...at, run: { id: "h1", eventName: "Stop", source: "user", status: "stopped", entries: [
        { kind: "warning", text: "Lint is slow." }, { kind: "stop", text: "Tests must pass first." },
      ] } });
      notify("model/rerouted", { ...at, fromModel: "gpt-test", toModel: "gpt-safe", reason: "highRiskCyberActivity" });
      say("m1", "Done");
      return complete("interrupted");
    case "crash":
      process.stderr.write("Error: EPERM: operation not permitted, open '/Users/me/Documents/project'\n");
      return process.exit(1);
    default:
      if (process.env.CODEX_FIXTURE_OVERLOADED === "1") {
        return complete("failed", { message: "Selected model is at capacity.", codexErrorInfo: "serverOverloaded" });
      }
      say("m1", `echo ${prompt}`);
      return complete();
  }
}

let turns = 0;
let activeTurn: string | undefined;

createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  const message: Message = JSON.parse(line);
  log(message);
  const { id, method, params } = message;
  if (method === undefined) {
    pending.get(id)?.(message.result ?? { error: message.error });
    pending.delete(id);
    return;
  }
  const reply = (result: unknown) => send({ id, result });
  const fail = (code: number, text: string) => send({ id, error: { code, message: text } });
  switch (method) {
    case "initialize":
      return reply({ userAgent: "hvc/9.9.9 (Mac OS; arm64) fixture", codexHome: process.env.CODEX_HOME || "/fixture/home",
        platformFamily: "unix", platformOs: "macos" });
    case "initialized":
      return;
    case "config/read":
      if (process.env.CODEX_FIXTURE_CONFIG_UNREADABLE === "1") return fail(-32603, "config.toml could not be parsed");
      return reply({ config: {
        ...JSON.parse(process.env.CODEX_FIXTURE_CONFIG || "{}"),
        developer_instructions: process.env.CODEX_FIXTURE_DEVELOPER_INSTRUCTIONS || null,
        web_search: process.env.CODEX_FIXTURE_WEB_SEARCH || null,
        model_reasoning_summary: process.env.CODEX_FIXTURE_SUMMARY || null,
        service_tier: process.env.CODEX_FIXTURE_SERVICE_TIER || null,
        daybreak: process.env.CODEX_FIXTURE_DAYBREAK === "1" ? true : null,
      } });
    case "configRequirements/read":
      return reply({ requirements: JSON.parse(process.env.CODEX_FIXTURE_REQUIREMENTS || "null") });
    case "account/read": {
      const kind = process.env.CODEX_FIXTURE_ACCOUNT;
      const account = kind === "chatgpt" ? { type: "chatgpt", email: "user@example.test", planType: process.env.CODEX_FIXTURE_PLAN || "pro" }
        : kind === "apiKey" ? { type: "apiKey" } : null;
      return reply({ account, requiresOpenaiAuth: true });
    }
    case "account/rateLimits/read":
      return process.env.CODEX_FIXTURE_RATE_LIMITS
        ? reply(JSON.parse(process.env.CODEX_FIXTURE_RATE_LIMITS))
        : fail(-32603, "usage unavailable");
    case "model/list":
      if (process.env.CODEX_FIXTURE_MODELS === "fail") return fail(-32603, "catalog unavailable");
      return params?.cursor === "page-2" ? reply({ data: [models[1]], nextCursor: null })
        : reply({ data: [models[0]], nextCursor: "page-2" });
    case "skills/list":
      return reply({ data: params.cwds.map((cwd) => ({ cwd, errors: [], skills: [
        { name: "review", description: "Reviews every change.", path: `${cwd}/.agents/skills/review/SKILL.md`,
          interface: { displayName: "Review", shortDescription: "Review the diff" }, scope: "repo", enabled: true },
        { name: "notes", description: "Takes notes.", path: "/home/.codex/skills/notes/SKILL.md", scope: "user",
          enabled: false },
      ] })) });
    case "thread/start":
      // A server that fails while the thread starts is reported before any turn runs.
      if (process.env.CODEX_FIXTURE_MCP_FAILED) {
        notify("mcpServer/startupStatus/updated", { name: process.env.CODEX_FIXTURE_MCP_FAILED, status: "failed", error: null });
      }
      return reply({ thread: { id: "thread-new" }, model: params.model });
    case "thread/unarchive":
      archived = false;
      return reply({ thread: { id: params.threadId } });
    case "thread/resume":
      if (archived) return fail(-32600, `session ${params.threadId} is archived; run codex unarchive first`);
      if (params.threadId === "thread-busy") return fail(-32600, "thread thread-busy already has an active writer");
      if (params.threadId === "thread-gone") return fail(-32600, "no rollout found for thread id thread-gone");
      return reply({ thread: { id: params.threadId }, model: params.model });
    // Codex copies a thread it reads from disk into a new one.
    case "thread/fork":
      if (archived) return fail(-32600, `session ${params.threadId} is archived; run codex unarchive first`);
      if (params.threadId === "thread-gone") return fail(-32600, "no rollout found for thread id thread-gone");
      return reply({ thread: { id: `${params.threadId}-fork` }, model: params.model });
    case "turn/start": {
      const turnId = `turn-${++turns}`;
      activeTurn = turnId;
      reply({ turn: { id: turnId, status: "inProgress", items: [] } });
      const prompt = params.input.find((part) => part.type === "text")?.text ?? "";
      void playTurn(params.threadId, turnId, prompt, params.cwd, params).then(() => { activeTurn = undefined; });
      return;
    }
    case "thread/backgroundTerminals/list":
      if (process.env.CODEX_FIXTURE_TERMINALS === "unsupported") return fail(-32601, `unsupported ${method}`);
      return reply({ data: terminals, nextCursor: null });
    case "thread/backgroundTerminals/clean":
      terminals = [];
      return reply({});
    case "turn/interrupt":
      if (params.threadId === "thread-audit") {
        reply({});
        return notify("turn/completed", { threadId: params.threadId, turn: { id: params.turnId, status: "interrupted" } });
      }
    case "turn/steer":
      if (params.turnId !== activeTurn && params.expectedTurnId !== activeTurn) return fail(-32600, "no active turn");
      reply(method === "turn/steer" ? { turnId: activeTurn } : {});
      waiting.get(method)?.(params);
      waiting.delete(method);
      return;
    default:
      return fail(-32601, `unsupported ${method}`);
  }
});
