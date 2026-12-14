import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { locate, newID, type ChatMessage, type Conversation, type Workspace } from "../domain";
import { WorkspaceStore } from "../workspace/store";
import { ProviderChildren, settleStaleProviderChildren, type ChildEvent } from "./children";
import { WorkspaceState } from "./state";

const parentID = newID();
const projectID = newID();
const siblingID = newID();
const nativeId = "provider-task";
const time = Date.UTC(2001, 0, 1, 0, 0, 15, 250);
const snapshotFile = "transcript-snapshot.json";
const prompt: ChatMessage = { id: "prompt:0", role: "user", text: "Audit the tests" };
const reply: ChatMessage = { id: "message:0", role: "assistant", text: "Found a gap" };
const result: ChatMessage = { id: "result:0", role: "assistant", text: "Audit complete" };
type ChildReport = Extract<ChildEvent, { type: "subagent" }>;

function fixture(extra: Conversation[] = []) {
  const root = mkdtempSync(join(tmpdir(), "hvc-children-"));
  const store = new WorkspaceStore(root);
  const workspace: Workspace = {
    model: { provider: "claude", model: "parent-model", endpoint: "http://127.0.0.1:8000", contextWindow: 8192, thinkingLevel: "high" },
    selectedProject: projectID,
    projects: [{
      id: projectID, title: "Test project", path: root, selectedConversation: parentID,
      conversations: [
        { id: parentID, title: "Parent", archived: false, location: { worktree: { path: join(root, "checkout") } } },
        { id: siblingID, title: "Another parent", archived: false },
        ...extra,
      ],
    }],
  };
  store.save(workspace);
  const state = new WorkspaceState(store, store.load());
  const children = new ProviderChildren(state);
  return {
    children, state, store,
    thread(id: string) { return locate(state.workspace(), id).thread; },
    childOf(id = parentID) {
      return state.workspace().projects[0]!.conversations.find(thread => thread.providerSubagent?.parentThreadID === id)!;
    },
    report(patch: Partial<ChildReport> = {}, id = parentID) {
      children.receive(id, { type: "subagent", nativeId, status: "running", stoppable: true, ...patch }, "claude");
    },
    message(message: ChatMessage, id = parentID) {
      children.receive(id, { type: "subagentMessage", nativeId, ...message });
    },
    [Symbol.dispose]() {
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("only working reports create children scoped to their own parent and checkout", () => {
  using f = fixture();
  f.state.update(parentID, { messages: [{ id: "parent-prompt", role: "user", text: "Delegate the audit" }] });
  f.message(prompt);
  f.children.receive(parentID, { type: "subagentActivity", nativeId, text: "orphan activity" });
  f.report({ status: "completed" });
  expect(f.childOf()).toBeUndefined();

  f.report({ status: "pending", title: " \n  Audit   the tests ", prompt: "Inherited prompt", model: "agent-model", effort: "low", startedAt: time });
  const child = f.childOf();
  expect(child).toMatchObject({
    title: "Audit the tests", isDraft: false, location: f.thread(parentID).location,
    modelSelection: { provider: "claude", model: "parent-model" },
    providerSubagent: { parentThreadID: parentID, parentMessageID: "parent-prompt", model: "agent-model",
      effort: "low", prompt: "Inherited prompt", status: "pending", startedAt: 15.25 },
  });
  expect(child.modelSelection?.thinkingLevel).toBeUndefined();
  expect(f.state.thread(child.id)).toMatchObject({ phase: "running", workingSince: 15.25, stoppable: true, messages: [] });
  expect(f.state.thread(parentID).runningSubagentCount).toBe(1);

  f.report({ title: "A late title" });
  expect(f.childOf().id).toBe(child.id);
  expect(f.childOf().title).toBe("Audit the tests");
  f.report({ status: "waiting" }, siblingID);
  expect(f.childOf(siblingID).title).toBe("Another parent subagent 1");
  expect(f.childOf(siblingID).id).not.toBe(child.id);
  expect(f.state.thread(siblingID).runningSubagentCount).toBe(1);
  f.report({ nativeId: "second", title: " ", prompt: "a".repeat(68) + "👨‍👩‍👧" + "bbb" });
  const second = f.state.workspace().projects[0]!.conversations.find(thread => thread.providerSubagent?.nativeID === "second");
  expect(second?.title).toBe("a".repeat(68) + "...");
  expect(f.state.thread(parentID).runningSubagentCount).toBe(2);
});

test("a transcript replaces repeated message IDs, accepts a final result after settlement, and reopens in order", () => {
  using f = fixture();
  f.report();
  const id = f.childOf().id;
  f.message(prompt);
  f.message({ ...reply, text: "Looking" });
  f.message(reply);
  f.message(reply);
  f.report({ status: "completed", completedAt: time, result: result.text });
  f.message(result);
  expect(f.state.thread(parentID).messages).toEqual([]);
  expect(f.state.thread(parentID).runningSubagentCount).toBe(0);
  expect(f.state.thread(id)).toMatchObject({ phase: "idle", stoppable: false, messages: [prompt, reply, result] });

  const file = join(f.store.history(projectID, id), snapshotFile);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ threadID: id, messages: [prompt, reply, result] });
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const reopened = new ProviderChildren(new WorkspaceState(f.store, f.store.load()));
  expect(reopened.history(id)).toEqual([prompt, reply, result]);
});

test("live activity stays separate from saved progress until the status changes", () => {
  using f = fixture();
  f.report({ progress: "Starting" });
  const id = f.childOf().id;
  f.state.update(parentID, { phase: "idle" });
  f.children.receive(parentID, { type: "subagentActivity", nativeId, text: "npm test" });
  f.report({ progress: "Running tests" });
  expect(f.state.thread(id)).toMatchObject({ activity: "npm test", subagentProgress: "Running tests" });
  expect(locate(f.store.load(), id).thread.providerSubagent?.progress).toBe("Starting");
  expect(f.state.thread(parentID)).toMatchObject({ phase: "idle", runningSubagentCount: 1 });
  f.report({ status: "failed", result: "Tests failed", completedAt: time });
  f.children.receive(parentID, { type: "subagentActivity", nativeId, text: "late activity" });
  expect(f.state.thread(id)).toMatchObject({ phase: "idle", activity: undefined, subagentProgress: undefined });
  expect(locate(f.store.load(), id).thread.providerSubagent).toMatchObject({
    status: "failed", progress: "Running tests", completedAt: 15.25, result: "Tests failed",
  });
  f.report({ status: "running", startedAt: time + 1_000 });
  expect(f.thread(id).providerSubagent).toMatchObject({
    status: "running", completedAt: undefined, result: undefined, startedAt: 16.25,
  });
  expect(f.state.thread(parentID).runningSubagentCount).toBe(1);
});

test("Stop sends to the original provider, retries failed writes, and clears when the parent disconnects", () => {
  using f = fixture();
  f.report();
  const id = f.childOf().id;
  f.report({}, siblingID);
  const occupied = f.childOf(siblingID).id;
  const send = vi.fn<(parent: string, native: string) => boolean>().mockReturnValueOnce(false).mockReturnValue(true);
  expect(f.children.stop(id, send)).toBe(false);
  expect(f.state.thread(id).stoppable).toBe(true);
  expect(f.children.stop(id, send)).toBe(true);
  expect(f.children.stop(id, send)).toBe(false);
  expect(send.mock.calls).toEqual([[parentID, nativeId], [parentID, nativeId]]);
  f.report({ progress: "Waiting for output" });
  f.children.settle(parentID);
  expect(f.state.thread(id)).toMatchObject({ phase: "idle", stoppable: false, workingSince: undefined });
  expect(f.state.thread(parentID).runningSubagentCount).toBe(0);
  expect(locate(f.store.load(), id).thread.providerSubagent).toMatchObject({
    status: "interrupted", progress: "Waiting for output", completedAt: expect.any(Number),
  });
  expect(f.state.thread(siblingID).runningSubagentCount).toBe(1);
  expect(f.state.thread(occupied).stoppable).toBe(true);
  expect(f.children.stop(id, send)).toBe(false);
});

test("Saved transcript snapshots reopen after stale statuses settle and loaded messages survive a new report", () => {
  const id = newID();
  using f = fixture([{ id, title: "Saved child", archived: false, providerSubagent: {
    parentThreadID: parentID, nativeID: nativeId, provider: "claude", status: "running", startedAt: 10,
  } }]);
  f.store.withHistory(projectID, id, directory => directory.write(snapshotFile, JSON.stringify({
    threadID: id.toLowerCase(), messages: [prompt, reply],
  })), true);
  settleStaleProviderChildren(f.state);
  expect(locate(f.store.load(), id).thread.providerSubagent?.status).toBe("interrupted");
  expect(f.state.thread(id).phase).toBe("idle");
  expect(f.children.history(id)).toEqual([prompt, reply]);
  f.report({ startedAt: time });
  f.message(result);
  expect(f.children.history(id)).toEqual([prompt, reply, result]);
});

test("a snapshot for another thread, malformed JSON, and symlinks yield empty history", () => {
  using f = fixture();
  f.report();
  const id = f.childOf().id;
  f.store.withHistory(projectID, id, directory => {
    directory.write(snapshotFile, JSON.stringify({ threadID: siblingID, messages: [prompt] }));
  }, true);
  expect(f.children.history(id)).toEqual([]);
  f.store.withHistory(projectID, id, directory => directory.write(snapshotFile, "{"));
  expect(f.children.history(id)).toEqual([]);

  f.report({}, siblingID);
  const otherID = f.childOf(siblingID).id;
  f.store.withHistory(projectID, otherID, directory => {
    directory.write("fixture.json", JSON.stringify({ threadID: otherID, messages: [prompt] }));
    symlinkSync(join(directory.path, "fixture.json"), join(directory.path, snapshotFile));
  }, true);
  expect(f.children.history(otherID)).toEqual([]);
});

test("a failed snapshot write leaves messages visible and a replay saves them", () => {
  using f = fixture();
  f.report();
  const id = f.childOf().id;
  const path = f.store.withHistory(projectID, id, directory => join(directory.path, snapshotFile), true)!;
  mkdirSync(path);
  expect(() => f.message(prompt)).toThrow(expect.objectContaining({ kind: "access" }));
  expect(f.children.history(id)).toEqual([prompt]);
  rmdirSync(path);
  f.message(prompt);
  const reopened = new ProviderChildren(new WorkspaceState(f.store, f.store.load()));
  expect(reopened.history(id)).toEqual([prompt]);
});
