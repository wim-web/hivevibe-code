import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  generateSessionText, Session, sideChatContext, sideChatReference,
  type SessionEvent, type SessionOptions,
} from "./index";

const sidecarPath = join(import.meta.dirname, "fixtures");
const nodePath = process.execPath;
let root: string;
let sessions: Session[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "hvc-session-test-"));
  sessions = [];
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(sessions.map((session) => session.close()));
  await rm(root, { recursive: true, force: true });
});

function fixture(overrides: Partial<SessionOptions> = {}) {
  const threadID = randomUUID().toUpperCase();
  const events: SessionEvent[] = [];
  const session = new Session({
    nodePath, sidecarPath,
    env: { PATH: "/usr/bin:/bin", HOME: root, TMPDIR: root },
    secretDirectory: join(root, "secrets"),
    ...overrides,
    open: {
      cwd: root, sessionDir: join(root, "history", threadID), threadID,
      config: { provider: "local", model: "fixture", endpoint: "http://127.0.0.1:1", contextWindow: 8192 },
      toolPermission: "supervised", pullRequestTools: true,
      ...overrides.open,
    },
    onEvent: (event) => { events.push(event); overrides.onEvent?.(event); },
  });
  sessions.push(session);
  return { session, events };
}

async function eventOf<Type extends SessionEvent["type"]>(
  events: SessionEvent[], type: Type,
): Promise<Extract<SessionEvent, { type: Type }>> {
  let event: SessionEvent | undefined;
  await vi.waitFor(() => {
    event = events.findLast((candidate) => candidate.type === type);
    expect(event).toBeDefined();
  });
  return event as Extract<SessionEvent, { type: Type }>;
}

test("opens once, scopes credentials, and drops unknown command kinds", async () => {
  const threadID = randomUUID();
  const model = { provider: "openai", model: "credentials", endpoint: "", contextWindow: 8192 };
  const credential = vi.fn(async (_model: typeof model, read: boolean) =>
    read ? { key: "fixture-key" } : { exists: true });
  const { session, events } = fixture({
    credential,
    open: { cwd: root, sessionDir: join(root, "history", threadID), threadID, config: model, toolPermission: "supervised" },
  });
  const first = session.open();
  expect(first).toBe(session.open());
  expect(await first).toMatchObject({ type: "ready", supportsImages: true, commands: [{ name: "compact", source: "builtin" }] });
  expect(events.map(({ type }) => type)).toEqual(["ready"]);
  expect(credential.mock.calls).toEqual([[model, false], [model, true]]);
  await session.close();
  await expect(session.open()).rejects.toThrow("disconnected");
});

test("isolates two conversations, rejects a second turn in one, and ignores stale turn events", async () => {
  const left = fixture();
  const right = fixture();
  const turnID = randomUUID();
  const rightID = randomUUID();
  const completion = left.session.send({ turnID, text: "wait" });
  const other = right.session.send({ turnID: rightID, text: "wait" });
  expect((await eventOf(left.events, "partial")).text).toBe("🐈 cumulative");
  expect((await eventOf(right.events, "activity")).text).toBe("waiting");
  expect(left.session.inputMode).toBe("steer");
  expect(left.events.filter(({ type }) => type === "finished")).toHaveLength(0);
  expect(left.events.filter(({ type }) => type === "inputMode")).toHaveLength(1);
  await expect(left.session.send({ turnID: rightID, text: "duplicate" })).rejects.toThrow("running turn");

  const queuedID = randomUUID();
  expect(left.session.steer({ turnID: rightID, queuedID, text: "wrong turn" })).toBe(false);
  expect(left.session.steer({ turnID, queuedID, text: "queued" })).toBe(true);
  expect(left.session.steer({ turnID, queuedID, text: "duplicate" })).toBe(false);
  expect(left.session.cancel(rightID)).toBe(false);
  expect(left.session.cancel(turnID)).toBe(true);
  const finished = await completion;
  expect(finished.turnID).toBe(turnID);
  expect(finished.messages.map(({ text }) => text)).toEqual(["wait", "queued", "🐈 cumulative"]);
  expect(finished.messages[1]?.queuedID).toBe(queuedID);
  expect(finished.messages[2]?.incompleteReply).toBe("interrupted");
  expect(left.session.turnID).toBeUndefined();
  expect(right.session.turnID).toBe(rightID);
  expect(right.session.cancel(rightID)).toBe(true);
  expect((await other).messages.map(({ text }) => text)).toEqual(["wait", "🐈 cumulative"]);
  await expect(left.session.send({ turnID: turnID.toUpperCase(), text: "stale" })).rejects.toThrow("already been used");
  const next = await left.session.send({ turnID: randomUUID(), text: "next" });
  expect(next.messages.at(-1)?.text).toBe("reply next");
});

test("only the current approval and question can be answered, with a retry after rejection", async () => {
  const { session, events } = fixture({ credential: async () => ({ key: '{"key":"fixture-key"}' }) });
  const approvalTurn = session.send({ turnID: randomUUID(), text: "approvals" });
  const approval = await eventOf(events, "toolApproval");
  expect(events.filter(({ type }) => type === "toolApproval")).toHaveLength(1);
  expect(approval.requestID).toBe("fixture-approval");
  expect(session.approve({ ...approval, turnID: randomUUID() }, "approve")).toBe(false);
  expect(session.approve(approval, "decline")).toBe(true);
  expect(session.approve(approval, "approve")).toBe(false);
  expect((await approvalTurn).messages.at(-1)?.text).toBe("decline");

  const questionTurn = session.send({ turnID: randomUUID(), text: "questions" });
  const { scope } = await eventOf(events, "agentQuestion");
  const answer = (text: string) => ({ decision: "answer" as const, answers: [{ questionID: "1", kind: "text" as const, text }] });
  expect(events.filter(({ type }) => type === "agentQuestion")).toHaveLength(1);
  await expect(session.answer({ ...scope, threadID: randomUUID() }, answer("stale"))).resolves.toBe(false);
  await expect(session.answer(scope, answer("don't send fixture-key"))).rejects.toThrow("Remove the API key");
  expect(await session.answer(scope, answer("invalid"))).toBe(true);
  expect((await eventOf(events, "agentQuestionRejected")).scope).toEqual(scope);
  expect(await session.answer(scope, answer("blue"))).toBe(true);
  expect((await questionTurn).messages.at(-1)?.text).toBe("blue");
  expect(await session.answer(scope, answer("late"))).toBe(false);
});

test("saves a scoped secret to private files, retaining only paths in the command", async () => {
  const { session, events } = fixture();
  const turn = session.send({ turnID: randomUUID(), text: "secret" });
  const { scope, secret } = await eventOf(events, "agentQuestion");
  expect(secret?.fields?.map(({ secret: masked }) => masked)).toEqual([false, true]);
  await expect(session.saveSecret({ ...scope, turnID: randomUUID() }, ["fixture-user", "fixture-secret"])).resolves.toBe(false);
  await expect(session.saveSecret(scope, ["missing"])).rejects.toThrow("each field");
  expect(await session.saveSecret(scope, [" fixture-user ", "fixture-secret"])).toBe(true);
  expect((await turn).messages.at(-1)?.text).toBe("the two files were available");
  expect(events.map((event) => JSON.stringify(event)).join()).not.toContain("fixture-secret");
  const directory = join(root, "secrets");
  expect((await stat(directory)).mode & 0o777).toBe(0o700);
  expect(await readdir(directory)).toHaveLength(2);
});

test("refuses a symlink as secrets folder and allows the user to decline", async () => {
  await symlink(root, join(root, "secrets"));
  const { session, events } = fixture();
  const turn = session.send({ turnID: randomUUID(), text: "secret" });
  const { scope } = await eventOf(events, "agentQuestion");
  await expect(session.saveSecret(scope, ["fixture-user", "fixture-secret"])).rejects.toThrow("Could not store the secret");
  expect(await readdir(root)).toEqual(["secrets"]);
  expect(await session.answer(scope, { decision: "decline" })).toBe(true);
  expect((await turn).messages.at(-1)?.text).toBe("declined");
});

test("scopes app tools, passes structured arguments, and suppresses a cancelled result", async () => {
  const aborted = vi.fn();
  const written = vi.fn();
  let callCount = 0;
  const tool: NonNullable<SessionOptions["tool"]> = vi.fn(async (_request, signal, onWritten) => {
    onWritten(written);
    callCount++;
    if (callCount === 1) return { title: "Fixture pull request" };
    return new Promise((resolve) => signal.addEventListener("abort", () => {
      aborted();
      resolve({ title: "late result" });
    }, { once: true }));
  });
  const { session } = fixture({ tool });
  const id = randomUUID();
  const read = await session.send({ turnID: id, text: "tool" });
  expect(read.messages.at(-1)?.text).toBe("Fixture pull request");
  expect(tool).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    type: "pullRequestTool", threadID: session.threadID, turnID: id, name: "pull_request_read", arguments: { number: 42 },
  }), expect.any(AbortSignal), expect.any(Function));
  const cancelled = await session.send({ turnID: randomUUID(), text: "cancel-tool" });
  expect(cancelled.messages.at(-1)?.text).toBe("tool cancelled");
  expect(tool).toHaveBeenCalledTimes(2);
  expect(aborted).toHaveBeenCalledTimes(1);
  expect(written).toHaveBeenCalledTimes(1);
});

describe("worker lifetime", () => {
  test("rejects the running turn on exit and permits recovery with a new worker", async () => {
    const disconnected = vi.fn();
    const { session } = fixture({ onDisconnect: disconnected });
    await expect(session.send({ turnID: randomUUID(), text: "crash" })).rejects.toThrow("disconnected");
    expect(disconnected).toHaveBeenCalledTimes(1);
    await session.close();
    const recovered = fixture();
    expect((await recovered.session.send({ turnID: randomUUID(), text: "retry" })).messages.at(-1)?.text).toBe("reply retry");
  });

  test("reports a stop timeout and closes without leaking a running turn", async () => {
    const { session, events } = fixture();
    const turnID = randomUUID();
    const completion = session.send({ turnID, text: "ignore stop" });
    const rejected = expect(completion).rejects.toThrow("conversation was closed");
    await eventOf(events, "partial");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    expect(session.cancel(turnID)).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(events).toContainEqual({ type: "stopTimedOut", turnID });
    expect(session.stopping).toBe(true);
    vi.useRealTimers();
    await session.close();
    await rejected;
    expect(session.turnID).toBeUndefined();
  });
});

test("generates a typed result on an isolated helper and cancels a pending generation", async () => {
  const options = { nodePath, sidecarPath, cwd: root, env: { HOME: root, TMPDIR: root } };
  const config = { provider: "local", model: "fixture", endpoint: "", contextWindow: 8192 };
  const generated = await generateSessionText(options, { type: "generateThreadTitle", config, messages: ["hello"] });
  expect(generated.text).toBe("Fixture title");
  const controller = new AbortController();
  const generation = generateSessionText({ ...options, signal: controller.signal }, {
    type: "generateThreadTitle", config, messages: ["wait"],
  });
  controller.abort(new Error("generation cancelled"));
  await expect(generation).rejects.toThrow("generation cancelled");
});

test("frames side-chat context at the cutoff and keeps UTF-8 excerpts intact", () => {
  const messages = [
    { id: "1", role: "user", text: "before cutoff" },
    { id: "2", role: "assistant", text: "途中", incompleteReply: "interrupted" },
    { id: "3", role: "assistant", text: "会話🐈".repeat(10_000) },
  ] as const;
  const context = sideChatContext(messages, "1");
  expect(context).toContain("Main thread activity since this side chat's starting point");
  expect(context).not.toMatch(/before cutoff|途中|�/);
  expect(Buffer.byteLength(context)).toBeLessThanOrEqual(8_000);
  const ref = sideChatReference("test", randomUUID(), messages);
  expect(ref.sideChatReference).toBe(true);
  const body = Buffer.from(ref.payload!.data, "base64");
  expect(body.length).toBeLessThanOrEqual(64 * 1024);
  expect(body.toString()).not.toContain("�");
});
