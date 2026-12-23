import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { newID } from "../domain";
import { githubRef, type GithubKind, type GithubRequest, type GithubResponse } from "../github/contract";
import type { GithubExecution } from "../github/service";
import { modelSettings } from "../providers/model";
import { RemoteThreadFeed } from "../remote/RemoteThreadFeed";
import type { RemoteArrangement } from "../remote/threadRequests";
import { defaultDeviceSettings } from "../settings/contract";
import { WorkspaceStore } from "../workspace/store";
import { remoteCommands } from "./remote";
import { WorkspaceState } from "./state";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "hvc-remote-selection-"));
  const store = new WorkspaceStore(root);
  const id = newID();
  const model = modelSettings("codex", "fixture");
  const state = new WorkspaceState(store, {
    projects: [{id: newID(), path: root, title: "Fixture", conversations: [{id, title: "Thread", archived: false}]}],
    model,
  });
  const stop = vi.fn();
  const whenStopped = vi.fn<(id: string) => Promise<void>>();
  const stopChild = vi.fn<(id: string) => Promise<boolean>>();
  const github = vi.fn<(request: GithubRequest, execution?: GithubExecution) => Promise<GithubResponse>>();
  const forkRemote = vi.fn();
  const enqueue = vi.fn();
  const chat = vi.fn();
  const history = vi.fn(async (threadID: string) => state.thread(threadID).messages);
  const remote = remoteCommands(state, {
    chat, validateMessage: vi.fn(), enqueue, interrupt: vi.fn(), changePausedMessage: vi.fn(), stop, whenStopped, forkRemote, history,
  }, {
    cachedLimits: () => [
      { provider: "codex", name: "Codex", windows: [], checkedAt: 0 },
      { provider: "claude", name: "Claude", windows: [], checkedAt: 0 },
    ],
    cachedList: vi.fn(), invoke: vi.fn(), list: vi.fn(), resolveModel: vi.fn(), validateDraft: vi.fn(),
  }, {}, { stopChild, linkScheme: "hvc", github });
  return { state, id, remote, chat, enqueue, stop, whenStopped, stopChild, github, forkRemote, history, [Symbol.dispose]() {
    store.close();
    rmSync(root, { recursive: true, force: true });
  } };
}

test("the phone groups threads and moves them out from under their parent through the Mac's own rules", async () => {
  using f = fixture();
  const child = newID();
  f.state.edit(data => data.projects[0]!.conversations.push(
    { id: child, title: "Child", archived: false, quotedFrom: f.id }, { id: newID(), title: "Archived", archived: true }));
  const threads = () => f.state.workspace().projects[0]!.conversations;
  const arrange = (request: RemoteArrangement) => f.remote.perform({ type: "arrange", request });

  expect(await arrange({ op: "createGroup", threadID: f.id, name: "Phone" })).toEqual({ ok: true });
  const group = f.state.workspace().threadGroups![0]!;
  expect(group).toMatchObject({ name: "Phone", folder: f.state.workspace().projects[0]!.id });
  expect(threads().map(thread => thread.threadGroupID)).toEqual([group.id, group.id, undefined]);
  await arrange({ op: "renameGroup", groupID: group.id, name: "Alerts" });
  expect(f.state.workspace().threadGroups).toMatchObject([{ id: group.id, name: "Alerts" }]);

  await arrange({ op: "separate", threadID: child });
  await arrange({ op: "moveToGroup", threadID: child, groupID: null });
  expect(threads()[1]).toMatchObject({ separateFromParent: true, threadGroupID: undefined });
  await arrange({ op: "attach", threadID: child });
  expect(threads()[1]).toMatchObject({ separateFromParent: undefined, threadGroupID: group.id });

  await arrange({ op: "ungroup", groupID: group.id });
  expect(f.state.workspace().threadGroups).toEqual([]);
  expect(threads().every(thread => !thread.threadGroupID)).toBe(true);
  // What is gone by the time the phone asks says so and changes nothing.
  for (const request of [
    { op: "moveToGroup", threadID: f.id, groupID: group.id }, { op: "renameGroup", groupID: group.id, name: "Late" },
    { op: "createGroup", threadID: threads()[2]!.id, name: "Late" },
  ] satisfies RemoteArrangement[]) expect(await arrange(request)).toMatchObject({ ok: false });
  expect(f.state.workspace().threadGroups).toEqual([]);
});

test("phone quotes resolve original messages on the Mac and refuse inaccessible or missing sources", async () => {
  using f = fixture();
  const target = newID();
  f.state.edit(data => data.projects[0]!.conversations.push({ id: target, title: "Target", archived: false }));
  f.state.update(f.id, { messages: [
    { id: "a", role: "user", text: "One" }, { id: "b", role: "assistant", text: "Two" },
  ] });
  const quotes = ["b", "a"].map(messageID => ({ threadID: f.id, messageID }));
  const remoteDeviceID = newID();
  const request = { type: "send" as const, remoteDeviceID, threadID: target, attachments: [], text: "", quotes };
  expect(await f.remote.perform(request)).toEqual({ ok: true });
  expect(f.enqueue).toHaveBeenCalledWith(target, "", [
    expect.objectContaining({ messageQuote: quotes[1], payload: { mimeType: "text/plain", data: btoa("One") } }),
    expect.objectContaining({ messageQuote: quotes[0], payload: { mimeType: "text/plain", data: btoa("Two") } }),
  ], { remoteDeviceID });
  const created = await f.remote.perform({ type: "create", remoteDeviceID, projectID: f.state.workspace().projects[0]!.id, quotes, text: "Continue", attachments: [] });
  expect(created).toMatchObject({ ok: true, threadID: expect.any(String) });
  expect(f.chat).toHaveBeenCalledWith(expect.objectContaining({
    action: "send", text: "Continue", attachments: [expect.objectContaining({ messageQuote: quotes[1] }), expect.objectContaining({ messageQuote: quotes[0] })],
  }), remoteDeviceID);
  expect((await f.remote.perform({ ...request, threadID: f.id })).ok).toBe(false);
  expect((await f.remote.perform({ ...request, quotes: [...quotes, ...quotes] })).ok).toBe(false);
  f.state.editThread(f.id, thread => { thread.archived = true; });
  expect((await f.remote.perform(request)).ok).toBe(false);
  expect(f.enqueue).toHaveBeenCalledTimes(1);
});

test("phone thread quotes resolve on send, skip progress and split long UTF-8 text without dropping content", async () => {
  using f = fixture();
  const target = newID();
  f.state.edit(data => data.projects[0]!.conversations.push({ id: target, title: "Target", archived: false }));
  const answer = "検索🔎".repeat(10_000);
  f.history.mockResolvedValue([
    { id: "q", role: "user", text: "Question" },
    { id: "p", role: "assistant", text: "Progress", isProgress: true },
    { id: "a", role: "assistant", text: answer },
  ]);
  const quotes = [{ threadID: f.id.toLowerCase(), messageID: null }];
  const request = { type: "send" as const, threadID: target, remoteDeviceID: newID(), quotes, text: "Continue", attachments: [] };
  expect(await f.remote.perform(request)).toEqual({ ok: true });
  expect(f.history).toHaveBeenCalledWith(f.id);
  const parts = f.enqueue.mock.calls[0]![2];
  expect(parts).toHaveLength(2);
  const text = parts.map((part: { payload: { data: string } }) => Buffer.from(part.payload.data, "base64").toString()).join("");
  expect(text).toContain("Question");
  expect(text).not.toContain("Progress");
  expect(text.endsWith(answer)).toBe(true);
  expect((await f.remote.perform({ ...request, threadID: f.id })).ok).toBe(false);
  expect((await f.remote.perform({ ...request, quotes: [...quotes, ...quotes] })).ok).toBe(false);
  expect((await f.remote.perform(request, () => false)).ok).toBe(false);
  f.history.mockResolvedValueOnce([]);
  expect((await f.remote.perform(request)).ok).toBe(false);
  f.state.editThread(f.id, thread => { thread.archived = true; });
  expect((await f.remote.perform(request)).ok).toBe(false);
  expect(f.enqueue).toHaveBeenCalledTimes(1);
});

test("a phone starts a thread in a CoW worktree, by choice or as the project's default", async () => {
  using f = fixture();
  const { id: projectID, path } = f.state.workspace().projects[0]!;
  const created = async (workspace?: "worktree" | "cow") => {
    const outcome = await f.remote.perform({ type: "create", remoteDeviceID: newID(), projectID, text: "Start", attachments: [], workspace });
    return outcome.ok ? f.state.workspace().projects[0]!.conversations.find(thread => thread.id === outcome.threadID)?.location : outcome;
  };
  const places = async () => {
    const outcome = await f.remote.perform({ type: "forkWorkspace", threadID: f.id });
    return outcome.ok && { ids: outcome.workspace?.choices.map(({ id }) => id), selected: outcome.workspace?.selected };
  };
  expect(await created("cow")).toEqual({ ok: false, error: "Choose an available checkout." });
  expect(await places()).toEqual({ ids: ["local"], selected: "local" });
  execFileSync("/usr/bin/git", ["init", "-q"], { cwd: path });
  expect(await created("cow")).toEqual({ newWorktree: { branch: expect.any(String), base: "", cow: true } });
  f.state.edit(data => { data.defaultThreadEnvMode = "worktree"; data.defaultThreadEnvCow = true; });
  expect(await f.remote.perform({ type: "draftWorkspace", projectID })).toMatchObject({ ok: true, workspace: { selected: "cow" } });
  expect(await places()).toEqual({ ids: ["local", "worktree", "cow"], selected: "cow" });
  expect(await created()).toMatchObject({ newWorktree: { cow: true } });
  expect(await created("worktree")).toEqual({ newWorktree: { branch: expect.any(String), base: "" } });
});

test("publishes only the limits chosen in the workspace's device settings to paired devices", () => {
  using f = fixture();
  const visible = () => f.remote.limits?.().map(({ id }) => id);
  expect(visible()).toEqual(["codex", "claude"]);
  f.state.publish({ deviceSettings: { ...defaultDeviceSettings, sidebarLimits: "claude/weekly,pi:anthropic" } });
  expect(visible()).toEqual(["claude"]);
  f.state.publish({ deviceSettings: { ...defaultDeviceSettings, sidebarLimits: "-" } });
  expect(visible()).toEqual([]);
});

test("a phone unpaired while the turn is stopping cannot start a new turn", async () => {
  using f = fixture();
  f.state.update(f.id, { phase: "stopping" });
  let paired = true;
  f.whenStopped.mockImplementation(async () => { paired = false; });
  const request = { type: "send" as const, threadID: f.id, remoteDeviceID: newID(), text: "next", attachments: [] };
  expect(await f.remote.perform(request, () => paired)).toEqual({ ok: false, error: "unpaired" });
  expect(f.whenStopped).toHaveBeenCalledExactlyOnceWith(f.id);
  expect(f.enqueue).not.toHaveBeenCalled();
});

test("uses task cancellation before stopping a regular turn", async () => {
  using f = fixture();
  f.stopChild.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await expect(f.remote.perform({ type: "stop", threadID: f.id })).resolves.toEqual({ ok: true });
  expect(f.stopChild).toHaveBeenCalledWith(f.id);
  expect(f.stop).not.toHaveBeenCalled();
  await expect(f.remote.perform({ type: "stop", threadID: f.id })).resolves.toEqual({ ok: true });
  expect(f.stop).toHaveBeenCalledExactlyOnceWith(f.id);
});

test("sends the choices to the phone and routes answers only to the pending non-secret question", async () => {
  using f = fixture();
  const scope = { threadID: f.id, turnID: newID(), requestID: newID() };
  const questions = [{ id: "1", header: "Theme", prompt: "Which colors?", multiSelect: true,
    options: [{ label: "Blue", description: "Ocean" }, { label: "Green" }] }];
  const card = { type: "agentQuestion" as const, scope, questions };
  const publish = vi.fn();
  const feed = new RemoteThreadFeed({ snapshot: f.state.snapshot }, publish);
  f.state.update(f.id, { agentQuestions: [card], phase: "running" });
  feed.watch(f.id);
  expect(publish.mock.lastCall?.[0].question).toEqual({
    questions: ["Theme: Which colors?"], form: { requestID: scope.requestID, questions },
  });
  const remoteDeviceID = newID();
  const request = { type: "question" as const, threadID: f.id, requestID: scope.requestID, remoteDeviceID };
  const reply = { decision: "answer" as const, answers: [{ kind: "options" as const, questionID: "1", selected: [0, 1] }] };
  expect(await f.remote.perform({ ...request, reply })).toEqual({ ok: true });
  expect(f.chat).toHaveBeenCalledExactlyOnceWith({ action: "question", ...scope, reply }, remoteDeviceID);

  const next = { ...card, responseMode: "message" as const, scope: { ...scope, requestID: newID() } };
  f.state.update(f.id, { agentQuestions: [next], phase: "idle" });
  expect(await f.remote.perform({ ...request, reply })).toMatchObject({ ok: false });
  const decline = { decision: "decline" as const };
  expect(await f.remote.perform({ ...request, requestID: next.scope.requestID, reply: decline })).toEqual({ ok: true });
  expect(f.chat).toHaveBeenLastCalledWith({ action: "question", ...next.scope, reply: decline }, remoteDeviceID);

  const secret = { ...card, secret: { label: "Private", reason: "Secret reason", url: undefined } };
  f.state.update(f.id, { agentQuestions: [secret, next] });
  feed.flush();
  expect(publish.mock.lastCall?.[0].question.form.requestID).toBe(next.scope.requestID);
  f.state.update(f.id, { agentQuestions: [secret] });
  feed.flush();
  expect(publish.mock.lastCall?.[0].question).toEqual({ questions: ["The agent is asking for a secret."] });
  expect(await f.remote.perform({ ...request, reply })).toMatchObject({ ok: false });
  expect(await f.remote.perform({ ...request, reply: decline })).toMatchObject({ ok: false });
  expect(f.chat).toHaveBeenCalledTimes(2);
  feed.stop();
});

test("uses only the phone thread's scope and rechecks access before writing", async () => {
  using f = fixture();
  const child = newID();
  f.forkRemote.mockResolvedValue(child);
  const fork = { type: "fork", threadID: f.id, messageID: "reply", title: "Alternate" } as const;
  await expect(f.remote.perform(fork)).resolves.toEqual({ ok: true, threadID: child });
  expect(f.forkRemote).toHaveBeenLastCalledWith(f.id, "reply", undefined, "Alternate", expect.any(Function));
  await expect(f.remote.perform({ ...fork, workspace: "cow" })).resolves.toEqual({ ok: true, threadID: child });
  expect(f.forkRemote).toHaveBeenLastCalledWith(f.id, "reply", "cow", "Alternate", expect.any(Function));
  const github = { type: "github", threadID: f.id, request: { op: "list", kind: "issue" } } as const;
  const result = { type: "list", repository: "acme/repo", items: [] } as const;
  f.github.mockResolvedValue({ ...result, items: [] });
  let paired = true;
  await expect(f.remote.perform(github, () => paired)).resolves.toEqual({ ok: true, github: result });
  expect(f.github).toHaveBeenCalledWith({ scope: { threadId: f.id }, ...github.request, state: "all", order: "updated", limit: 20 },
    expect.objectContaining({ checkoutOnly: true, validateWrite: expect.any(Function) }));
  const check = f.github.mock.calls[0]![1]!.validateWrite!;
  paired = false;
  expect(check).toThrow("unpaired");
  paired = true;
  f.state.editThread(f.id, thread => { thread.archived = true; });
  expect(check).toThrow("available");
  await expect(f.remote.perform(github)).resolves.toMatchObject({ ok: false });
  await expect(f.remote.perform(fork)).resolves.toMatchObject({ ok: false });
  expect(f.github).toHaveBeenCalledOnce();
  expect(f.forkRemote).toHaveBeenCalledTimes(2);
});

test("answers what a device types after @, #, / and $ with the rows of the Mac composer's menu", async () => {
  using f = fixture();
  const root = f.state.workspace().projects[0]!.path;
  mkdirSync(join(root, "src/query"), { recursive: true });
  writeFileSync(join(root, "src/query/query plan.ts"), "");
  writeFileSync(join(root, "src/other.ts"), "");
  const other = newID();
  f.state.edit((workspace) => {
    workspace.projects[0]!.conversations.push({ id: other, title: "Query planner", archived: false },
      { id: newID(), title: "Query archive", archived: true });
    workspace.projects[0]!.conversations[0]!.linkedPullRequests = [{ title: "Plan queries", reference: "acme/app/7" }];
    workspace.projects[0]!.conversations[0]!.linkedIssues = [{ title: "Slow plan", reference: "https://github.com/acme/app/issues/5" }];
  });
  const { workspace, threadLinkScope } = f.state.snapshot();
  const project = workspace.projects[0]!;
  const ask = async (kind: "path" | "pull-request" | "slash-command" | "skill", query: string, where: { threadID: string } | { projectID: string | null } = { threadID: f.id }, atStart = true) => {
    const trigger = { kind, query, atStart };
    const outcome = await f.remote.perform("threadID" in where ? { type: "suggestions", ...where, trigger } : { type: "draftSuggestions", ...where, trigger });
    if (!outcome.ok) throw new Error(outcome.error);
    return outcome.suggestions!;
  };

  // @: the checkout's folders and files, then other threads, each with the link the composer writes.
  expect(await ask("path", "query")).toEqual([
    { id: "file:src/query", kind: "directory", label: "query", detail: "src/query", replacement: "[query](src/query)" },
    { id: "file:src/query/query plan.ts", kind: "file", label: "query plan.ts", detail: "src/query/query plan.ts",
      replacement: "[query plan.ts](src/query/query%20plan.ts)" },
    { id: "thread:" + other, kind: "thread", label: "Query planner", detail: "Fixture",
      replacement: `[Query planner](hvc://thread/v1/${threadLinkScope}/${project.id}/${other})` },
  ]);
  // A thread is not offered to itself, and threads only once two characters are typed.
  expect(await ask("path", "query planner", { threadID: other })).toEqual([]);
  expect((await ask("path", "q")).map(({ kind }) => kind)).toEqual(["directory", "file"]);
  // A thread about to start looks in its project's checkout; one without a project has threads alone.
  expect((await ask("path", "other", { projectID: project.id })).map(({ replacement }) => replacement)).toEqual(["[other.ts](src/other.ts)"]);
  expect((await ask("path", "query", { projectID: null })).map(({ label }) => label)).toEqual(["Query planner"]);

  // #: the thread's linked pull requests and issues, then what GitHub finds, each once. A failed search leaves the linked ones.
  const found = (kind: GithubKind, number: number, title: string, draft = false) => ({ ref: githubRef(kind, "acme/app", number), title, state: "open" as const, draft });
  f.github.mockImplementation(async (request) => ({ type: "list", items: "kind" in request && request.kind === "issue"
    ? [found("issue", 5, "Slow plan"), found("issue", 6, "Plan index")]
    : [found("pullRequest", 7, "Plan queries"), found("pullRequest", 9, "Plan caches", true)] }) as GithubResponse);
  expect(await ask("pull-request", "plan")).toEqual([
    { id: "pr:https://github.com/acme/app/pull/7", kind: "pull-request", label: "#7 Plan queries", badge: "Open",
      replacement: "[#7 Plan queries](https://github.com/acme/app/pull/7)" },
    { id: "issue:https://github.com/acme/app/issues/5", kind: "issue", label: "#5 Slow plan", badge: "Open",
      replacement: "[#5 Slow plan](https://github.com/acme/app/issues/5)" },
    { id: "pr:https://github.com/acme/app/pull/9", kind: "pull-request", label: "#9 Plan caches", badge: "Draft",
      replacement: "[#9 Plan caches](https://github.com/acme/app/pull/9)" },
    { id: "issue:https://github.com/acme/app/issues/6", kind: "issue", label: "#6 Plan index", badge: "Open",
      replacement: "[#6 Plan index](https://github.com/acme/app/issues/6)" },
  ]);
  expect(f.github).toHaveBeenLastCalledWith(expect.objectContaining({ op: "list", scope: { threadId: f.id }, query: "plan" }));
  f.github.mockRejectedValue(new Error("offline"));
  expect((await ask("pull-request", "plan")).map(({ label }) => label)).toEqual(["#7 Plan queries", "#5 Slow plan"]);
  await expect(ask("pull-request", "plan", { projectID: project.id })).rejects.toThrow("offline");
  expect(f.github).toHaveBeenLastCalledWith(expect.objectContaining({ scope: { projectId: project.id } }));
  expect(await ask("pull-request", "plan", { projectID: null })).toEqual([]);

  // / and $: the commands the thread's session listed. A device is offered /model, but no side chat and no fresh session.
  f.state.update(f.id, { commands: [{ name: "review", source: "builtin", description: "Review the changes" }, { name: "clear", source: "builtin" },
    { name: "skill:release-notes", source: "skill", displayName: "Release notes", scope: "user" }] });
  expect((await ask("slash-command", "")).map(({ label }) => label)).toEqual(["/model", "/review", "/skill:Release notes"]);
  expect((await ask("slash-command", "", { threadID: f.id }, false)).map(({ label }) => label)).toEqual(["/model", "/skill:Release notes"]);
  expect(await ask("skill", "rel")).toEqual([{ id: "remote:skill:skill:release-notes", kind: "skill", label: "Release notes", detail: undefined,
    replacement: "$release-notes", skill: { name: "release-notes", source: "skill", displayName: "Release notes", scope: "user" } }]);
  // A thread about to start borrows them from the project's thread on the same provider whose session is open.
  expect((await ask("skill", "", { projectID: project.id })).map(({ replacement }) => replacement)).toEqual(["$release-notes"]);
  expect((await ask("slash-command", "", { projectID: null })).map(({ label }) => label)).toEqual(["/model"]);

  await expect(f.remote.perform({ type: "suggestions", threadID: newID(), trigger: { kind: "path", query: "query", atStart: true } }))
    .resolves.toMatchObject({ ok: false });
});
