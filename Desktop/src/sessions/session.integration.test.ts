import { fixturePi } from "../../../scripts/fixtures/pi-cli.mjs";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ModelSettings } from "../domain";
import { generateSessionText, Session, sideChatContext, type OpenSession, type SessionEvent, type SessionOptions } from "./index";

const serverPath = join(import.meta.dirname, "../../../Server");
const agentModel: ModelSettings = { provider: "codex", model: "gpt-forks", endpoint: "", contextWindow: 8192 };
const nodePath = process.execPath;

let root: string;
let sessions: Session[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "hvc-session-integration-"));
  sessions = [];
});

afterEach(async () => {
  await Promise.all(sessions.map((session) => session.close()));
  await rm(root, { recursive: true, force: true });
});

function environment() {
  return {
    HVC_PI_BINARY: fixturePi({ directory: root }).binary,
    HOME: root, TMPDIR: root, PATH: "/usr/bin:/bin",
    PI_CODING_AGENT_DIR: join(root, "pi"), HVC_PI_HOME: join(root, "pi-home"),
    PI_OFFLINE: "1", PI_TELEMETRY: "0",
    HVC_TEST_AGENT_ADAPTER: join(serverPath, "fixtures/fake-agent.ts"),
  };
}

function makeSession(overrides: Partial<OpenSession> = {}, options: Partial<SessionOptions> = {}) {
  const threadID = overrides.threadID ?? randomUUID().toUpperCase();
  const events: SessionEvent[] = [];
  const open: OpenSession = {
    cwd: root, threadID, sessionDir: join(root, "history", threadID),
    config: agentModel, toolPermission: "auto", ...overrides,
  };
  const session = new Session({
    nodePath, serverPath, env: environment(), open, ...options,
    onEvent: (event) => { events.push(event); options.onEvent?.(event); },
  });
  sessions.push(session);
  return { session, open, events };
}

async function loopbackAvailable(): Promise<boolean> {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EPERM" || error.code === "EACCES") resolve(false);
      else reject(error);
    });
    server.listen(0, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

const hasLoopback = await loopbackAvailable();

test("a thread whose folder is gone says so instead of blaming the helper", async () => {
  const cwd = join(root, "deleted-project");
  const { session } = makeSession({ cwd });
  await expect(session.open()).rejects.toThrow(
    `This thread’s folder is missing: ${cwd}. Restore it or move it back, or start a new thread in another folder.`);
});

test("opens a read-only Pi JSONL transcript with the unchanged worker", async () => {
  const { session, open } = makeSession({ config: undefined, requireHistory: true });
  await mkdir(open.sessionDir, { recursive: true });
  const timestamp = new Date().toISOString();
  const entries = [
    { type: "session", id: open.threadID, version: 3, cwd: root, timestamp },
    { type: "message", id: "a", parentId: null, timestamp, message: {
      role: "user", content: "An imported question", timestamp: Date.now(),
    } },
    { type: "message", id: "b", parentId: "a", timestamp, message: {
      role: "assistant", content: [{ type: "text", text: "A saved answer" }], timestamp: Date.now(),
    } },
  ];
  await writeFile(join(open.sessionDir, "external.jsonl"), entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  expect((await session.open()).messages).toEqual([
    { id: "a", role: "user", text: "An imported question" },
    { id: "b", role: "assistant", text: "A saved answer" },
  ]);
  await expect(session.send({ turnID: randomUUID(), text: "send" })).rejects.toThrow("read-only");
  await session.close();

  const invalid = makeSession({ ...open, threadID: randomUUID() });
  await expect(invalid.session.open()).rejects.toThrow("transcript is invalid");
  expect(invalid.events.at(-1)?.type).toBe("fatal");
}, 15_000);

test("generates a thread title through the unchanged native worker using a synthetic executable", async () => {
  const tools = await mkdtemp(join(tmpdir(), "hvc-session-executable-"));
  const codex = join(tools, "codex");
  try {
    await writeFile(codex, `#!${nodePath}
const { readFileSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
const path = args[args.indexOf("--output-last-message") + 1];
if (!args.includes("--ephemeral") || process.env.T3CODE_THREAD_ID || !readFileSync(0,"utf8").includes("fixture question")) process.exit(2);
writeFileSync(path, '{"title":"調査した内容"}');
`, { mode: 0o700 });
    const result = await generateSessionText({ nodePath, serverPath, cwd: root, env: environment() }, {
      type: "generateThreadTitle", config: agentModel, messages: ["fixture question"], runtime: { binaryPath: codex },
    });
    expect(result.text).toBe("調査した内容");
  } finally {
    await rm(tools, { recursive: true, force: true });
  }
}, 15_000);

test.runIf(hasLoopback)("runs real agent history, context, attachments, app tools, side chat, fork, and rewind", async () => {
  const pullRequest = vi.fn(async () => ({ title: "A fixture pull request" }));
  const { session, open, events } = makeSession({ pullRequestTools: true }, { tool: pullRequest });
  expect((await session.open()).supportsImages).toBe(true);
  const file = { id: randomUUID(), name: "note.txt", payload: {
    mimeType: "text/plain" as const, data: Buffer.from("fixture note").toString("base64"),
  } };
  const one = await session.send({ turnID: randomUUID(), text: "first", attachments: [file] });
  const user = one.messages.find(({ role }) => role === "user")!;
  const reply = one.messages.find(({ role }) => role === "assistant")!;
  expect(one.error).toBeUndefined();
  expect(reply.canFork).toBe(true);
  expect(await session.readSentAttachment("readSentFile", user.id, file.id.toUpperCase())).toEqual(file.payload);
  expect(await session.readSentAttachment("readSentImage", user.id, file.id)).toBeUndefined();
  expect(await session.readSentAttachment("readSentFile", "other message", file.id)).toBeUndefined();

  const toolResponse = await session.send({ turnID: randomUUID(), text: "read-pr" });
  expect(toolResponse.messages.at(-1)?.text).toContain("A fixture pull request");
  expect(pullRequest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    type: "pullRequestTool", threadID: open.threadID, name: "pull_request_read",
  }), expect.any(AbortSignal), expect.any(Function));

  const usage = await session.send({ turnID: randomUUID(), text: "usage" });
  expect(usage.error).toBeUndefined();
  expect(events).toContainEqual(expect.objectContaining({ type: "contextUsage", usage: expect.objectContaining({ usedTokens: 84_213 }) }));
  expect(events).toContainEqual({ type: "contextWindow", model: "claude-next-1", tokens: 256_000 });
  expect(events).toContainEqual(expect.objectContaining({ type: "contextCompaction", afterTokens: 30_000 }));

  const forkID = randomUUID().toUpperCase();
  const forkDir = join(dirname(open.sessionDir), forkID);
  await mkdir(forkDir);
  await session.fork(forkID, reply.id);
  const fork = makeSession({ threadID: forkID, sessionDir: forkDir, forkMessageID: reply.id });
  expect((await fork.session.open()).messages.map(({ id }) => id)).toEqual([user.id, reply.id]);

  const side = makeSession({
    sideChatSource: { threadID: open.threadID, sessionDir: open.sessionDir },
  });
  const sideHistory = await side.session.send({
    turnID: randomUUID(), text: "side question", sideChatContext: sideChatContext(usage.messages, reply.id),
  });
  expect(sideHistory.messages[0]?.text).toBe("side question");
  expect(sideHistory.messages.at(-1)?.text).toContain("Main thread activity since this side chat's starting point");

  const secondUser = toolResponse.messages.find(({ text }) => text === "read-pr")!;
  await expect(session.prepareRewind(reply.id)).rejects.toThrow("Choose a sent message");
  const staged = await session.prepareRewind(secondUser.id);
  expect(await readdir(staged.directory)).toHaveLength(2);
  await expect(session.send({ turnID: randomUUID(), text: "blocked" })).rejects.toThrow("preparing a rewind");
  await session.close();

  const reopened = makeSession(open);
  expect((await reopened.session.open()).messages).toEqual(usage.messages);
}, 20_000);

test.runIf(hasLoopback)("skips a running native compaction and starts the retained queue message", async () => {
  const { session, events } = makeSession({ config: { ...agentModel, model: "gpt-slow-compact" } });
  const turnID = randomUUID();
  const queuedID = randomUUID();
  const compaction = session.send({ turnID, text: "/compact", idleCompaction: "onReturn" });
  await vi.waitFor(() => expect(session.inputMode).toBe("compacting"));
  expect(session.skipCompaction({ turnID, queuedID })).toBe(true);
  expect((await compaction).messages[0]?.idleCompaction).toBe("onReturn");
  expect(events).toContainEqual({ type: "compactionSkipped", turnID, queuedID });
  expect((await session.send({ turnID: randomUUID(), queuedID, text: "queued", skipCompaction: true })).messages[1]?.queuedID).toBe(queuedID);
}, 15_000);

test.runIf(hasLoopback)("runs a real Pi turn against a local model, then reopens its history", async () => {
  const requests: unknown[] = [];
  const model = "fixture-pi";
  const server = createServer(async (request, response) => {
    const body = await new Response(request as unknown as BodyInit).json();
    requests.push(body);
    const chunk = (delta: { role?: string; content?: string }, finish: string | null = null) =>
      response.write(`data: ${JSON.stringify({
        id: "fixture", object: "chat.completion.chunk", created: 1,
        model, choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    chunk({ role: "assistant", content: "π" });
    chunk({ content: " answers" });
    chunk({}, "stop");
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const config = { provider: "local", model, endpoint, contextWindow: 8192 };
    const credential = vi.fn(async (_config: ModelSettings, read: boolean) =>
      read ? { key: "fixture-key" } : { exists: true });
    const { session, open } = makeSession({ config, toolPermission: "fullAccess" }, { credential });
    const result = await session.send({ turnID: randomUUID(), text: "question", responseStreaming: "turn" });
    expect(result.error).toBeUndefined();
    expect(result.messages.map(({ text }) => text)).toEqual(["question", "π answers"]);
    expect(requests).toHaveLength(1);
    expect(credential).toHaveBeenCalledWith(config, true);
    await session.close();
    const reopened = makeSession(open, { credential });
    expect((await reopened.session.open()).messages).toEqual(result.messages);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 20_000);
