import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { newID, now, type ChatMessage, type Conversation, type Workspace } from "../domain";
import { WorkspaceStore } from "../workspace/store";
import { ThreadContexts } from "./context";
import { WorkspaceState } from "./state";

const startedAt = new Date("2026-10-01T12:00:00Z");
const claude = { provider: "claude", model: "sonnet", endpoint: "http://127.0.0.1:11434/v1", contextWindow: 8192 };
const user = (text = "hello"): ChatMessage => ({ id: newID(), role: "user", text });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(startedAt);
});

afterEach(() => vi.useRealTimers());

function fixture(initialUsage?: (id: string, otherID: string) => unknown) {
  const root = mkdtempSync(join(tmpdir(), "hvc-context-"));
  const store = new WorkspaceStore(root);
  const first: Conversation = { id: newID(), title: "First", archived: false };
  const second: Conversation = { id: newID(), title: "Second", archived: false };
  const project = { id: newID(), path: root, title: "Test", conversations: [first, second], selectedConversation: first.id };
  const workspace: Workspace = { projects: [project], model: claude, selectedProject: project.id };
  const file = join(root, "context-usage.json");
  if (initialUsage) writeFileSync(file, JSON.stringify(initialUsage(first.id, second.id)));
  const state = new WorkspaceState(store, workspace);
  const dispatch = vi.fn<(id: string) => void>();
  const canDispatch = vi.fn(() => true);
  const contexts = new ThreadContexts(state, dispatch, canDispatch);
  return {
    state, contexts, dispatch, canDispatch, file, id: first.id, otherID: second.id,
    [Symbol.dispose]() {
      contexts.dispose();
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("reads records individually and persists only current thread records with workspace timestamps", () => {
  const missingID = newID();
  using f = fixture((id, otherID) => ({
    [id.toLowerCase()]: {
      provider: "claude", reading: { usage: { usedTokens: 250_000, maxTokens: 1_000_000 }, at: now() - 5 },
      compaction: { afterTokens: 17_000, at: now() - 1 },
    },
    [otherID]: { provider: "claude", reading: { usage: "damaged", at: now() } },
    [missingID]: { provider: "codex", reading: { usage: { usedTokens: 2000 }, at: now() } },
  }));
  f.contexts.hydrate(f.id);
  f.contexts.hydrate(f.otherID);
  expect(f.state.thread(f.id).contextUsage).toEqual({ usedTokens: 17_000, maxTokens: 1_000_000 });
  expect(f.state.thread(f.otherID).contextUsage).toBeUndefined();

  const usage = { usedTokens: 271_000, maxTokens: 1_000_000, autoCompactThreshold: 900_000 };
  const at = now();
  f.contexts.receive(f.id, "claude", { type: "contextUsage", usage });
  vi.advanceTimersByTime(1000);
  expect(JSON.parse(readFileSync(f.file, "utf8"))).toEqual({
    [f.id]: { provider: "claude", reading: { usage, at }, compaction: { afterTokens: 17_000, at: at - 1 } },
  });
  f.contexts.dispose();
  const reopenedState = new WorkspaceState(f.state.store, f.state.workspace());
  const reopened = new ThreadContexts(reopenedState, () => {});
  try {
    reopened.hydrate(f.id);
    expect(reopenedState.thread(f.id).contextUsage).toEqual(usage);
    reopened.receive(f.id, "claude", { type: "contextUsage", usage: null });
    expect(reopenedState.thread(f.id).contextUsage).toBeUndefined();
  } finally { reopened.dispose(); }
  expect(JSON.parse(readFileSync(f.file, "utf8"))).toEqual({});
});

test("records a model's positive window on its specific provider instance", () => {
  using f = fixture();
  const account = "claude:" + newID().toLowerCase();
  f.contexts.receive(f.id, "claude", { type: "contextWindow", model: "sonnet", tokens: 200_000 });
  f.contexts.receive(f.id, account, { type: "contextWindow", model: "sonnet", tokens: 1_000_000 });
  f.contexts.receive(f.id, account, { type: "contextWindow", model: "sonnet", tokens: 0 });
  f.contexts.receive(f.id, account, { type: "contextWindow", model: "", tokens: 20_000 });
  expect(f.contexts.windows("claude")).toEqual({ sonnet: 200_000 });
  expect(f.contexts.windows(account)).toEqual({ sonnet: 1_000_000 });
  expect(f.contexts.windows("codex")).toBeUndefined();
});

test("inherits the fork-point snapshot only on its provider until it has its own reading", () => {
  using f = fixture();
  const first = { id: newID(), role: "assistant" as const, text: "Earlier reply" };
  const latest = { id: newID(), role: "assistant" as const, text: "Latest reply" };
  const sourceUsage = { usedTokens: 81_000, maxTokens: 200_000 };
  f.state.update(f.id, { messages: [first, latest], phase: "running" });
  f.contexts.receive(f.id, "claude", { type: "contextUsage", usage: sourceUsage });
  expect(f.contexts.forkSource(f.id, latest.id)).toBeUndefined();
  f.state.update(f.id, { phase: "idle" });
  expect(f.contexts.forkSource(f.id, first.id)).toBeUndefined();

  const sourceContext = f.contexts.forkSource(f.id, latest.id);
  f.state.editThread(f.otherID, thread => { thread.forkOrigin = { threadID: f.id, messageID: latest.id, sourceContext }; });
  f.contexts.hydrate(f.otherID);
  expect(f.state.thread(f.otherID).contextUsage).toEqual(sourceUsage);
  f.contexts.receive(f.id, "claude", { type: "contextUsage", usage: { usedTokens: 280_000 } });
  f.contexts.hydrate(f.otherID);
  expect(f.state.thread(f.otherID).contextUsage).toEqual(sourceUsage);
  expect(f.contexts.returnTokens(f.otherID)).toBeUndefined();

  f.state.editThread(f.otherID, thread => { thread.modelSelection = { ...claude, provider: "codex" }; });
  f.contexts.hydrate(f.otherID);
  expect(f.state.thread(f.otherID).contextUsage).toBeUndefined();
  f.state.editThread(f.otherID, thread => { thread.modelSelection = undefined; });
  vi.advanceTimersByTime(1);
  f.contexts.receive(f.otherID, "claude", { type: "contextCompaction", afterTokens: 12000 });
  expect(f.state.thread(f.otherID).contextUsage).toEqual({ usedTokens: 12000, maxTokens: 200_000 });
  f.contexts.receive(f.otherID, "claude", { type: "contextUsage", usage: { usedTokens: 18_000 } });
  expect(f.state.thread(f.otherID).contextUsage).toEqual({ usedTokens: 18_000 });
});

test("offers compaction when the selected Claude prompt has become stale and honors the account settings", () => {
  using f = fixture();
  f.contexts.receive(f.id, "claude", { type: "contextUsage", usage: { usedTokens: 203_000, promptCacheTtlMs: 300_000 } });
  vi.advanceTimersByTime(299_999);
  expect(f.contexts.returnTokens(f.id)).toBeUndefined();
  vi.advanceTimersByTime(1);
  expect(f.contexts.returnTokens(f.id)).toBe(203_000);
  expect(f.state.thread(f.id).compactBeforeSendTokens).toBe(203_000);

  f.state.edit(workspace => { workspace.providers = { claude: { idleCompaction: "off" } }; });
  expect(f.contexts.returnTokens(f.id)).toBeUndefined();
  expect(f.state.thread(f.id).compactBeforeSendTokens).toBeUndefined();
  f.state.edit(workspace => { workspace.providers = { claude: { idleCompaction: "beforeCacheExpires" } }; });
  expect(f.contexts.returnTokens(f.id)).toBe(203_000);
  f.state.edit(workspace => { workspace.dismissedResumeCompaction = ["claude"]; });
  expect(f.contexts.returnTokens(f.id)).toBeUndefined();
  expect(f.dispatch).not.toHaveBeenCalled();
});

function cacheReading(ageMs: number) {
  return { type: "contextUsage" as const, usage: { usedTokens: 200_000, promptCacheExpiresAt: Date.now() + ageMs } };
}

test("compacts two idle threads once in their own cache windows, including a changed expiry", () => {
  using f = fixture();
  f.state.edit(workspace => { workspace.idleCompaction = "beforeCacheExpires"; });
  f.contexts.receive(f.id, "claude", cacheReading(300_000));
  f.contexts.receive(f.otherID, "claude", cacheReading(540_000));
  f.contexts.arm(f.id, "claude", [user()], true);
  f.contexts.arm(f.id, "claude", [user()], true);
  f.contexts.arm(f.otherID, "claude", [user()], true);
  vi.advanceTimersByTime(60_000);
  f.contexts.receive(f.id, "claude", cacheReading(300_000));
  vi.advanceTimersByTime(179_999);
  expect(f.dispatch).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(f.dispatch.mock.calls).toEqual([[f.id]]);
  vi.advanceTimersByTime(180_000);
  expect(f.dispatch.mock.calls).toEqual([[f.id], [f.otherID]]);
  vi.advanceTimersByTime(300_000);
  expect(f.dispatch.mock.calls).toEqual([[f.id], [f.otherID]]);
});

test.each([
  "queue", "busy", "archive", "snooze", "disabled", "provider", "background work", "manual compaction",
  "cancel", "dispatch guard", "shutdown", "expired",
])("does not start a scheduled compaction after %s", reason => {
  using f = fixture();
  f.state.edit(workspace => { workspace.idleCompaction = "beforeCacheExpires"; });
  f.contexts.receive(f.id, "claude", cacheReading(300_000));
  f.contexts.arm(f.id, "claude", [user()], true);
  switch (reason) {
    case "queue": f.state.editThread(f.id, thread => { thread.queuedMessages = [{ id: newID(), text: "Send next" }]; }); break;
    case "busy": f.state.update(f.id, { phase: "running" }); break;
    case "archive": f.state.editThread(f.id, thread => { thread.archived = true; }); break;
    case "snooze": f.state.editThread(f.id, thread => { thread.snoozedUntil = now() + 3600; }); break;
    case "disabled": f.state.edit(workspace => { workspace.providers = { claude: { enabled: false } }; }); break;
    case "provider": f.state.editThread(f.id, thread => { thread.modelSelection = { ...claude, provider: "codex" }; }); break;
    case "background work":
      f.state.update(f.id, { backgroundTasks: [{ id: "task", kind: "command", label: "background", outputFile: undefined }] });
      break;
    case "manual compaction": f.contexts.receive(f.id, "claude", { type: "contextCompaction", afterTokens: 6000 }); break;
    case "cancel": f.contexts.cancel(f.id); break;
    case "dispatch guard": f.canDispatch.mockReturnValue(false); break;
    case "shutdown": f.contexts.dispose(); break;
    case "expired": vi.setSystemTime(new Date(Date.now() + 300_000)); break;
  }
  vi.advanceTimersByTime(300_000);
  expect(f.dispatch).not.toHaveBeenCalled();
});

test("skips failed turns and explicit compactions and clears a rewound thread's stored reading", () => {
  using f = fixture();
  f.state.edit(workspace => { workspace.idleCompaction = "beforeCacheExpires"; });
  f.contexts.receive(f.id, "claude", cacheReading(300_000));
  f.contexts.arm(f.id, "claude", [user()], false);
  f.contexts.receive(f.otherID, "claude", cacheReading(300_000));
  f.contexts.arm(f.otherID, "claude", [user("  /COMPACT ")], true);
  vi.advanceTimersByTime(180_000);
  expect(f.dispatch).not.toHaveBeenCalled();
  f.contexts.clear(f.id);
  f.contexts.dispose();
  expect(f.state.thread(f.id).contextUsage).toBeUndefined();
  expect(JSON.parse(readFileSync(f.file, "utf8"))).toEqual({
    [f.otherID]: { provider: "claude", reading: { usage: { usedTokens: 200_000, promptCacheExpiresAt: +startedAt + 300_000 }, at: now() - 180 } },
  });
});

test("reports a stale cache for the threads open in every window", () => {
  using f = fixture();
  const second = f.state.openView();
  f.state.in(second, () => f.state.edit(workspace => { workspace.projects[0]!.selectedConversation = f.otherID; }));
  const usage = { usedTokens: 200_000, promptCacheTtlMs: 300_000 };
  for (const id of [f.id, f.otherID]) f.contexts.receive(id, "claude", { type: "contextUsage", usage });
  expect([f.id, f.otherID].map(id => f.state.thread(id).compactBeforeSendTokens)).toEqual([undefined, undefined]);
  vi.advanceTimersByTime(300_000);
  expect([f.id, f.otherID].map(id => f.state.thread(id).compactBeforeSendTokens)).toEqual([200_000, 200_000]);
});
