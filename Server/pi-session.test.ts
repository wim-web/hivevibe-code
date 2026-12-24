import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseSessionEntries, SessionManager } from "./pi-session.ts";
import { freshContextType, visibleSessionEntries } from "./thread-history.ts";
import { fixtureHistory } from "./fixtures/pi-history.ts";
import { fixturePi } from "../scripts/fixtures/pi-cli.mjs";
import { startPiRpc } from "./pi-rpc.ts";

test("starts a Pi session with the thread ID and follows the external writer", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "hvc-pi-session-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const sessionDir = join(cwd, "sessions");
  const id = randomUUID();
  const session = SessionManager.create(cwd, sessionDir, { id });
  const file = session.getSessionFile()!;
  assert.equal(session.getSessionId(), id);
  assert.deepEqual(parseSessionEntries(readFileSync(file, "utf8")), [session.getHeader()]);
  assert.throws(() => SessionManager.create(cwd, sessionDir, { id }), { code: "EEXIST" });

  const pi = fixtureHistory(SessionManager.open(file, sessionDir));
  assert.equal(pi.getSessionId(), id);
  const first = pi.appendMessage({ role: "user", content: "Before /clear", timestamp: Date.now() });
  session.reload();
  assert.equal(session.getLeafId(), first);

  session.resetLeaf();
  const marker = session.appendCustomEntry(freshContextType, { previousLeaf: first });
  assert.deepEqual(session.getBranch().map(({ id }) => id), [marker]);
  assert.deepEqual(visibleSessionEntries(session).map(({ id }) => id), [first, marker]);

  const reopened = fixtureHistory(SessionManager.open(file, sessionDir));
  // Opening a file in Pi can append a model or thinking-level change.
  const copy = join(cwd, "snapshot.jsonl");
  copyFileSync(file, copy);
  const cli = startPiRpc({
    cwd, args: ["--session", copy, "--session-dir", sessionDir, "--no-extensions", "--no-mcp", "--no-approve"],
    env: { HOME: cwd, HVC_PI_BINARY: fixturePi({ directory: cwd }).binary, PI_CODING_AGENT_DIR: join(cwd, "agent"), PI_OFFLINE: "1" },
    onEvent() {}, onExit() {},
  });
  try {
    assert.equal((await cli.request({ type: "get_state" })).sessionId, id);
    assert.deepEqual((await cli.request({ type: "get_messages" })).messages, []);
  } finally { await cli.close(); }
  const second = reopened.appendMessage({ role: "user", content: "After /clear", timestamp: Date.now() });
  session.reload();
  assert.deepEqual(session.getBranch().map(({ id }) => id), [marker, second]);
  assert.deepEqual(visibleSessionEntries(session).map(({ id }) => id), [first, marker, second]);
  assert.deepEqual(session.getEntries().map(({ id }) => id), [first, marker, second]);

  session.branch(first);
  assert.deepEqual(session.getBranch().map(({ id }) => id), [first]);
  assert.deepEqual(session.getBranch(second).map(({ id }) => id), [marker, second]);
  assert.equal(SessionManager.open(file, sessionDir).getLeafId(), second);
});

test("reads a partial last row and preserves it when appending a custom entry", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "hvc-pi-session-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const session = SessionManager.create(cwd, cwd);
  const file = session.getSessionFile()!;
  appendFileSync(file, '{"type":');
  const prefix = readFileSync(file, "utf8");
  session.reload();
  assert.equal(readFileSync(file, "utf8"), prefix);
  const custom = session.appendCustomEntry("hvc.test");
  assert.ok(readFileSync(file, "utf8").startsWith(prefix + "\n"));
  assert.equal(SessionManager.open(file, cwd).getLeafId(), custom);
});

test("a failed reload leaves the current branch intact and the file untouched", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "hvc-pi-session-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const session = SessionManager.create(cwd, cwd);
  const leaf = session.appendCustomEntry("hvc.test");
  const file = session.getSessionFile()!;
  const previous = readFileSync(file, "utf8");
  const duplicate = previous + JSON.stringify({ type: "custom", id: leaf, parentId: leaf }) + "\n";
  writeFileSync(file, duplicate);
  assert.throws(() => session.reload(), /invalid branch/);
  assert.throws(() => SessionManager.open(file, cwd), /invalid branch/);
  assert.equal(session.getLeafId(), leaf);
  assert.equal(readFileSync(file, "utf8"), duplicate);
});

test("rejects a /clear marker that loops back into the same branch", () => {
  const header = SessionManager.inMemory().getHeader();
  const marker = {
    type: "custom" as const, id: "root", parentId: null, timestamp: new Date().toISOString(),
    customType: freshContextType, data: { previousLeaf: "root" },
  };
  const session = SessionManager.inMemory(undefined, undefined, [header, marker]);
  assert.throws(() => visibleSessionEntries(session), /invalid branch/);
});

test("older linear Pi history stays readable and migrates when appending", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "hvc-pi-session-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const file = join(cwd, "old.jsonl");
  const timestamp = new Date().toISOString();
  const previous = [
    { type: "session", id: randomUUID(), timestamp, cwd },
    { type: "message", timestamp, message: { role: "user", content: "Question" } },
    { type: "message", timestamp, message: { role: "hookMessage", content: "Context" } },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n";
  writeFileSync(file, previous);
  const session = SessionManager.open(file, cwd);
  assert.equal(readFileSync(file, "utf8"), previous);
  assert.deepEqual(session.getBranch().map((entry) => entry.type === "message" && entry.message.role), ["user", "custom"]);
  const leaf = session.appendCustomEntry("hvc.test");
  const reopened = SessionManager.open(file, cwd);
  assert.equal(reopened.getHeader()?.version, 3);
  assert.equal(reopened.getLeafId(), leaf);
  assert.equal(reopened.getBranch().length, 3);
});

test("the CLI will resume a relocated thread in its current checkout", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-relocated-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const original = SessionManager.create(join(root, "old"), root);
  original.appendCustomEntry("hvc.agentHistory", { records: [] });
  const file = original.getSessionFile()!;
  const current = SessionManager.open(file, root, root);
  current.syncWorkingDirectory();
  const reopened = SessionManager.open(file);
  assert.equal(reopened.getSessionId(), original.getSessionId());
  assert.equal(reopened.getCwd(), root);
  assert.equal(reopened.getLeafId(), original.getLeafId());
});
