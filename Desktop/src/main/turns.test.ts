import { fixturePi } from "../../../scripts/fixtures/pi-cli.mjs";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test, vi } from "vitest";
import { locate, newID, now, selected, type Workspace } from "../domain";
import { workspaceRequest } from "../commands";
import { buildThreadList, RemoteThreadFeed } from "../remote/RemoteThreadFeed";
import { folderProjects, sidebarProjects } from "../workspace/project-order";
import { WorkspaceState } from "./state";
import { WorkspaceStore } from "../workspace/store";
import { createThread, sidebarRows } from "../threads";
import { Turns } from "./turns";
import { remoteCommands } from "./remote";
import { sessionOptions, workerEnvironment, type Runtime } from "./connect";
import { addFolder, createCommands, newThread, restoreSelection, type SystemActions } from "./projects";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "hvc-turns-"));
  const store = new WorkspaceStore(root);
  const project = { id: newID(), path: root, title: "Test", conversations: [], createdAt: now() };
  const workspace: Workspace = { projects: [project], model: { provider: "local", model: "test",
    endpoint: "http://127.0.0.1:1234/v1", contextWindow: 8192 } };
  const threadID = createThread(workspace, project).id;
  const state = new WorkspaceState(store, workspace);
  const runtime: Runtime = {
    nodePath: process.execPath, serverPath: join(import.meta.dirname, "../sessions/fixtures"), clonePath: "/usr/bin/false",
    env: { HOME: root, TMPDIR: root, PATH: "/usr/bin:/bin" },
    providers: {
      runtime: async () => ({ loginDirectory: root, launchArgs: undefined }),
      credential: async () => ({}),
      selectableModel: async model => model,
      validateDraft: async () => {},
    },
  };
  const turns = new Turns(state, runtime);
  return {
    state, turns, runtime, threadID, projectID: project.id,
    async [Symbol.asyncDispose]() {
      await turns.close();
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("persists a complete project order for desktop and remote without moving the selected project", async () => {
  await using f = setup();
  const { state, turns, projectID } = f;
  const command = createCommands(state, turns, {} as SystemActions);
  const one = newID(), two = newID(), empty = newID(), scratch = newID(), other = newID(), detached = newID();
  state.edit(w => {
    const add = (id: string) => ({ id, title: id, path: "/" + id, conversations: [] });
    w.projects.push({ ...add(one), pinned: true }, { ...add(two), pinned: true }, add(empty),
      { ...add(scratch), kind: "scratch" }, { ...add(other), kind: "scratch" }, { ...add(detached), detached: true });
    w.projectGroups = [{ id: newID(), name: "Work", projectIDs: [projectID, empty] }];
  });
  const ids = [two, one, empty, scratch, projectID];
  const save = (projectIDs: string[]) => command({ action: "reorderProjects", projectIDs });
  await save(ids);
  const workspace = state.store.load();
  expect(workspace.selectedProject).toBe(projectID);
  expect(sidebarProjects(workspace).map(p => p.id)).toEqual(ids);
  expect(folderProjects(workspace).map(p => p.id)).toEqual([two, one, empty, projectID]);
  const list = buildThreadList({ ...state.snapshot(), workspace }, now(), { grouped: true });
  expect(list.projects.map(p => p.id)).toEqual(ids);
  expect(list.groups?.[0]?.projects).toEqual([empty, projectID]);
  for (const bad of [ids.slice(1), [one, one, empty, scratch, projectID], [empty, two, one, scratch, projectID],
    [two, one, detached, scratch, projectID]]) await expect(save(bad)).rejects.toThrow();
  expect(state.store.load().projectOrder).toEqual(workspace.projectOrder);
  workspace.projects = workspace.projects.filter(p => p.id !== scratch);
  const added = newID();
  workspace.projects.push({ id: added, title: "New", path: "/new", conversations: [] });
  expect(sidebarProjects(workspace).map(p => p.id)).toEqual([two, one, empty, other, projectID, added]);
});

test("a phone forks a saved reply without opening the new thread on the Mac or moving its draft", async () => {
  await using f = setup();
  const { state, turns, threadID, projectID, runtime } = f;
  runtime.serverPath = join(import.meta.dirname, "../../../Server");
  runtime.env.HVC_PI_BINARY = fixturePi({ directory: state.store.root }).binary;
  state.editThread(threadID, thread => {
    thread.isDraft = false;
    thread.composerText = "still writing";
  });
  const dir = state.store.history(projectID, threadID);
  mkdirSync(dir, { recursive: true });
  const timestamp = new Date().toISOString();
  const saved = [
    { type: "session", id: threadID, version: 3, cwd: state.store.root, timestamp },
    { type: "message", id: "q", parentId: null, timestamp, message: { role: "user", content: "First" } },
    { type: "message", id: "a", parentId: "q", timestamp, message: {
      role: "assistant", content: [{ type: "text", text: "Answer" }], stopReason: "stop",
    } },
    { type: "message", id: "later", parentId: "a", timestamp, message: { role: "user", content: "Later" } },
  ];
  writeFileSync(join(dir, threadID + ".jsonl"), saved.map(entry => JSON.stringify(entry)).join("\n") + "\n");
  state.update(threadID, { messages: [
    { id: "q", role: "user", text: "First" }, { id: "a", role: "assistant", text: "Answer", canFork: true },
    { id: "later", role: "user", text: "Later" },
  ] });
  const validate = vi.fn();
  await expect(turns.forkRemote(threadID, "later", undefined, "Bad", validate)).rejects.toThrow("finished reply");
  const threadGroupID = newID();
  state.edit(w => {
    w.threadGroups = [{ id: threadGroupID, name: "Phone", folder: w.projects[0]!.id }];
    locate(w, threadID).thread.threadGroupID = threadGroupID;
  });
  const discard = vi.fn(async () => {});
  const location = { worktree: { path: join(state.store.root, "fork") } };
  runtime.forkCheckout = vi.fn(async () => ({ location, notices: ["Left behind"], discard }));
  const history = vi.spyOn(state.store, "forkHasHistory").mockReturnValueOnce(false);
  await expect(turns.forkRemote(threadID, "a", "cow", "Lost", validate)).rejects.toThrow("history is missing");
  expect(discard).toHaveBeenCalledOnce();
  history.mockRestore();
  const apart = await turns.forkRemote(threadID, "a", "cow", "Apart", validate);
  expect(runtime.forkCheckout).toHaveBeenLastCalledWith(threadID, apart, true, expect.any(AbortSignal));
  expect(locate(state.store.load(), apart).thread.location).toEqual(location);
  expect(state.thread(apart).notices).toMatchObject([{ level: "warning", text: "Left behind" }]);
  expect(discard).toHaveBeenCalledOnce();
  // Without a commit to start from, a fork by default stays where it is and a chosen worktree is an error.
  runtime.forkCheckout = vi.fn(async () => undefined);
  await expect(turns.forkRemote(threadID, "a", "worktree", "Nowhere", validate)).rejects.toThrow("Git project");
  state.edit(w => { w.defaultThreadEnvMode = "worktree"; });
  const child = await turns.forkRemote(threadID, "a", undefined, "Alternate", validate);
  expect(runtime.forkCheckout).toHaveBeenLastCalledWith(threadID, child, false, expect.any(AbortSignal));
  expect(locate(state.store.load(), child).thread.location).toEqual(locate(state.workspace(), threadID).thread.location);
  const workspace = state.store.load();
  expect(selected(workspace).thread).toMatchObject({ id: threadID, composerText: "still writing" });
  expect(locate(workspace, child).thread).toMatchObject({ title: "Alternate", threadGroupID, forkOrigin: { threadID, messageID: "a" } });
  expect(turns.connections.get(child)).toBeUndefined();
  await turns.open({ threadID: child });
  expect(state.thread(child).messages.map(m => m.text)).toEqual(["First", "Answer"]);
  expect(state.thread(threadID).messages.at(-1)?.text).toBe("Later");
}, 15_000);

test("quotes append snapshots of selected messages without opening or sending the destination draft", async () => {
  await using f = setup();
  const { state, turns, runtime, projectID, threadID } = f;
  const command = createCommands(state, turns, {} as SystemActions);
  state.editThread(threadID, thread => { thread.title = "Autosave"; thread.isDraft = false; });
  state.update(threadID, { messages: [
    { id: "before", role: "user", text: "private context" },
    { id: "reply", role: "assistant", text: "800ms後に保存" },
    { id: "next", role: "user", text: "Skip IME input", attachments: [{ id: newID(), name: "hidden", mimeType: "text/plain" }] },
  ] });
  const existing = { id: newID(), name: "notes", payload: { mimeType: "text/plain" as const, data: "eA==" } };
  const targetID = newThread(state, projectID, { select: false, prompt: "do this",
    configure: (_, thread) => { thread.composerAttachments = [existing]; } });
  const quote = (messageID: string, id: string | null = targetID) => command({
    action: "quoteMessages", threadID, messageIDs: [messageID], targetID: id,
  });
  const [first] = await Promise.all([quote("reply"), quote("next")]);
  if (first.type !== "quoted") throw new Error("Missing quote receipt");
  const saved = () => locate(state.store.load(), targetID).thread;
  expect(selected(state.workspace()).thread?.id).toBe(threadID);
  expect(saved().composerText).toBe("do this");
  expect(saved().composerAttachments?.[0]).toEqual(existing);
  const files = saved().composerAttachments!.slice(1);
  expect(files.map(file => Buffer.from(file.payload!.data, "base64").toString())).toEqual(["800ms後に保存", "Skip IME input"]);
  expect(files[0]?.name).toContain("Autosave");
  expect(files[0]?.messageQuote).toEqual({ threadID, messageID: "reply" });
  expect((await sessionOptions(state, runtime, { threadID: targetID })).open.readableThreads).toEqual([
    expect.objectContaining({ threadID, requiredLink: `://thread/v1/${state.snapshot().threadLinkScope}/${projectID}/${threadID})` }),
  ]);
  expect(turns.connections.connectedIDs()).toEqual([]);
  await expect(quote("next")).rejects.toThrow();
  await expect(quote("next", threadID)).rejects.toThrow();
  const fresh = await quote("reply", null);
  expect(fresh).toMatchObject({ type: "quoted", threadID: expect.not.stringMatching(targetID) });
  expect(selected(state.workspace()).thread?.id).toBe(threadID);
  state.update(threadID, { messages: [] });
  await expect(quote("reply")).rejects.toThrow();
  await command({ action: "removeQuotes", threadID: targetID, attachmentIDs: first.attachmentIDs });
  expect(saved().composerAttachments).toEqual([existing, files[1]]);
  expect(saved().composerText).toBe("do this");
});

test("a quote batch is atomic, in transcript order, and undone without clearing other draft content", async () => {
  await using f = setup();
  const { state, turns, projectID, threadID } = f;
  const command = createCommands(state, turns, {} as SystemActions);
  state.editThread(threadID, thread => { thread.isDraft = false; });
  state.update(threadID, { messages: [
    { id: "one", role: "user", text: "First" }, { id: "two", role: "assistant", text: "Second" },
    { id: "skip", role: "assistant", text: "Progress", isProgress: true },
    { id: "three", role: "user", text: "Third" },
  ] });
  const targetID = newThread(state, projectID, { select: false, prompt: "Keep this draft" });
  const quote = (messageIDs: string[], target: string | null = targetID) =>
    command({ action: "quoteMessages", threadID, messageIDs, targetID: target });
  const saved = (id = targetID) => locate(state.workspace(), id).thread;
  await quote(["two"]);
  for (const ids of [["one", "skip"], ["three", "two"], ["one", "one"], ["three", "deleted"]]) {
    await expect(quote(ids)).rejects.toThrow();
    expect(saved().composerAttachments).toHaveLength(1);
  }
  const result = await quote(["three", "one"]);
  if (result.type !== "quoted") throw new Error("Missing receipt");
  expect(saved().composerAttachments?.map(file => file.messageQuote?.messageID)).toEqual(["two", "one", "three"]);
  expect(result.attachmentIDs).toHaveLength(2);
  await command({ action: "removeQuotes", threadID: targetID, attachmentIDs: result.attachmentIDs });
  expect(saved().composerText).toBe("Keep this draft");
  expect(saved().composerAttachments?.map(file => file.messageQuote?.messageID)).toEqual(["two"]);
  const fresh = await quote(["three", "one"], null);
  if (fresh.type !== "quoted") throw new Error("Missing receipt");
  expect(saved(fresh.threadID).isDraft).toBe(true);
  expect(saved(fresh.threadID).composerAttachments?.map(file => file.messageQuote?.messageID)).toEqual(["one", "three"]);
  expect(turns.connections.connectedIDs()).toEqual([]);
});

test("a new thread belongs to the thread it quotes when first sent, not to the one that was open", async () => {
  await using f = setup();
  const { state, turns, projectID, threadID } = f;
  const command = createCommands(state, turns, {} as SystemActions);
  state.editThread(threadID, thread => { thread.isDraft = false; thread.title = "Source"; });
  state.update(threadID, { messages: [{ id: "one", role: "user", text: "First" }] });
  const created = await command({ action: "createThreadGroup", threadID, name: "Phone" });
  const groupID = created.type === "done" ? created.groupID : undefined;
  const saved = (id: string) => locate(state.store.load(), id).thread;
  expect(saved(threadID).threadGroupID).toBe(groupID);
  const send = async (id: string) => {
    const { composerText = "", composerAttachments = [] } = saved(id);
    await turns.chat({ threadID: id, action: "send", text: composerText, attachments: composerAttachments, mode: "send" });
    await vi.waitFor(() => expect(state.thread(id).phase).toBe("idle"));
    await vi.waitFor(() => expect(saved(id).isDraft).toBe(false));
  };
  const quoteInto = async (id: string) => {
    const result = await command({ action: "quoteMessages", threadID, messageIDs: ["one"], targetID: id });
    if (result.type !== "quoted") throw new Error("Missing receipt");
    return result.attachmentIDs;
  };

  const plain = newThread(state, projectID, { prompt: "Unrelated", reuse: false });
  await send(plain);
  expect(saved(plain).quotedFrom).toBeUndefined();
  expect(saved(plain).threadGroupID).toBeUndefined();

  const removed = newThread(state, projectID, { prompt: "Changed my mind", reuse: false });
  await command({ action: "removeQuotes", threadID: removed, attachmentIDs: await quoteInto(removed) });
  await send(removed);
  expect(saved(removed).quotedFrom).toBeUndefined();

  const child = newThread(state, projectID, { prompt: "Follow up", reuse: false });
  await quoteInto(child);
  expect(saved(child).quotedFrom).toBeUndefined();
  await send(child);
  expect(saved(child)).toMatchObject({ quotedFrom: threadID, threadGroupID: groupID });

  // Quoting into a conversation that already runs does not move it.
  await quoteInto(plain);
  await turns.chat({ threadID: plain, action: "send", text: "More", attachments: saved(plain).composerAttachments ?? [], mode: "send" });
  await vi.waitFor(() => expect(state.thread(plain).messages).toHaveLength(4));
  expect(saved(plain).quotedFrom).toBeUndefined();
});

test("thread groups move a parent with its children, drop empty groups, and survive separation", async () => {
  await using f = setup();
  const { state, turns, projectID, threadID } = f;
  const command = createCommands(state, turns, {} as SystemActions);
  const child = newID(), deep = newID(), other = newID();
  state.edit(w => {
    const add = (id: string, fields: object) => w.projects[0]!.conversations.push({ id, title: id, archived: false, ...fields });
    add(child, { forkOrigin: { threadID, messageID: "m" } });
    add(deep, { quotedFrom: child, shelf: "settled" });
    add(other, {});
  });
  const groups = () => state.store.load().threadGroups?.map(({ name, folder }) => [name, folder]);
  const groupOf = (id: string) => locate(state.store.load(), id).thread.threadGroupID;
  const create = async (id: string, name: string) => {
    const result = await command({ action: "createThreadGroup", threadID: id, name });
    return result.type === "done" ? result.groupID! : "";
  };
  const first = await create(threadID, "First");
  expect([threadID, child, deep, other].map(groupOf)).toEqual([first, first, first, undefined]);
  const second = await create(child, "Second");
  expect([threadID, child, deep].map(groupOf)).toEqual([first, second, second]);
  await command({ action: "moveToThreadGroup", threadID, groupID: second });
  expect(groups()).toEqual([["Second", projectID]]);
  await command({ action: "threadTree", threadID: child, operation: "detach" });
  await command({ action: "moveToThreadGroup", threadID, groupID: null });
  expect([threadID, child, deep].map(groupOf)).toEqual([undefined, second, second]);
  await command({ action: "renameThreadGroup", id: second, name: "Renamed" });
  await command({ action: "threadGroup", id: second, operation: "collapse" });
  expect(state.store.load().threadGroups).toMatchObject([{ name: "Renamed", collapsed: true }]);
  await command({ action: "threadTree", threadID: child, operation: "attach" });
  expect([child, deep].map(groupOf)).toEqual([undefined, undefined]);
  expect(groups()).toEqual([]);
  const last = await create(other, "Last");
  await expect(command({ action: "moveToThreadGroup", threadID, groupID: second })).rejects.toThrow(/no longer/);
  await command({ action: "threadGroup", id: last, operation: "delete" });
  expect(groupOf(other)).toBeUndefined();
  expect(locate(state.workspace(), other).thread.archived).toBe(false);
});

test("quotes reject untrusted text, oversized messages, locked drafts, and read-only targets", async () => {
  await using f = setup();
  const { state, turns, projectID, threadID } = f;
  const command = createCommands(state, turns, {} as SystemActions);
  const targetID = newThread(state, projectID, { select: false, reuse: false });
  const request = { action: "quoteMessages" as const, threadID, messageIDs: ["msg"], targetID };
  expect(workspaceRequest.parse(request)).toEqual(request);
  expect(workspaceRequest.safeParse({ ...request, text: "forged" }).success).toBe(false);
  state.update(threadID, { messages: [{ id: "msg", role: "user", text: "あ".repeat(22000) }] });
  await expect(command(request)).rejects.toThrow(/64 KB/);
  state.update(threadID, { messages: [{ id: "msg", role: "user", text: "hello" }] });
  state.editThread(targetID, draft => { draft.composerSubmission = { id: newID() }; });
  await expect(command(request)).rejects.toThrow();
  state.editThread(targetID, draft => { delete draft.composerSubmission; draft.archived = true; });
  await expect(command(request)).rejects.toThrow();
  expect(locate(state.workspace(), targetID).thread.composerAttachments).toBeUndefined();
});

test("switching a typed draft to scratch and back keeps its identity and original visibility", async () => {
  await using f = setup();
  const { threadID, projectID, state, turns } = f;
  await turns.chat({ threadID, action: "draft", text: "keep this draft", attachments: [] });
  state.edit(data => { data.defaultThreadEnvMode = "worktree"; });
  const fromDraft = { projectID, threadID };
  expect(newThread(state, null, { fromDraft })).toBe(threadID);
  const scratch = selected(state.workspace());
  expect(scratch.project?.kind).toBe("scratch");
  expect(scratch.thread?.composerText).toBe("keep this draft");
  expect(scratch.thread?.location).toBeUndefined();
  expect(sidebarRows(state.snapshot()).shelves.drafts).toEqual([]);
  expect(() => newThread(state, projectID, { fromDraft })).toThrow(/no longer/);
  expect(newThread(state, projectID, { fromDraft: { projectID: scratch.project!.id, threadID } })).toBe(threadID);
  const restored = state.store.load();
  expect(restored.projects).toHaveLength(1);
  expect(selected(restored).thread).toMatchObject({ id: threadID, composerText: "keep this draft",
    location: { newWorktree: { base: "" } } });
  expect(sidebarRows(state.snapshot()).shelves.drafts).toEqual([]);
});

test("the draft picker never abandons scratch files or replaces a submitted thread", async () => {
  await using f = setup();
  const { projectID, state } = f;
  const threadID = newThread(state, null, { prompt: "draft" });
  const scratch = selected(state.workspace()).project!;
  const fromDraft = { projectID: scratch.id, threadID };
  writeFileSync(join(scratch.path, "stay.txt"), "important");
  expect(() => newThread(state, projectID, { fromDraft })).toThrow(/scratch files/);
  expect(readFileSync(join(scratch.path, "stay.txt"), "utf8")).toBe("important");
  expect(selected(state.workspace()).project?.id).toBe(scratch.id);
  state.editThread(threadID, thread => { thread.isDraft = false; });
  expect(() => newThread(state, projectID, { fromDraft })).toThrow(/no longer/);
});

test("a hidden open draft stays hidden while editing and appears when sent", async () => {
  await using f = setup();
  const { threadID, state, turns } = f;
  await turns.chat({ threadID, action: "draft", text: "First prompt", attachments: [] });
  expect(state.store.load().projects[0]?.conversations[0]?.composerText).toBe("First prompt");
  expect(sidebarRows(state.snapshot()).shelves.drafts).toEqual([]);
  await turns.chat({ threadID, action: "send", text: "First prompt", attachments: [], mode: "send" });
  await vi.waitFor(() => expect(state.thread(threadID).messages).toHaveLength(2));
  expect(sidebarRows(state.snapshot()).shelves.active[0]?.title).toBe("First prompt");
  expect(selected(state.store.load()).thread?.composerText).toBeUndefined();
});

test("automatic titles keep the first request alongside the latest three and stop after a manual rename", async () => {
  await using f = setup();
  const { state, threadID, turns, runtime } = f;
  state.edit(w => { w.threadTitles = { enabled: true, interval: 2 }; });
  const generate = runtime.generateTitle = vi.fn(async () => "Search speed");
  const send = (text: string) => turns.send({ threadID }, { text, submissionID: newID() });
  for (const text of ["Search is slow", "Please investigate", "History tab only", "Continue", "Add tests"]) await send(text);
  expect(generate.mock.calls).toEqual([
    [threadID, ["Search is slow"]],
    [threadID, ["Search is slow", "Please investigate", "History tab only"]],
    [threadID, ["Search is slow", "History tab only", "Continue", "Add tests"]],
  ]);
  expect(locate(state.workspace(), threadID).thread.title).toBe("Search speed");
  const command = createCommands(state, turns, {} as SystemActions);
  await command({ action: "rename", threadID, title: "My title" });
  await send("Check again");
  await send("Commit");
  expect(generate).toHaveBeenCalledTimes(3);
  expect(locate(state.workspace(), threadID).thread.title).toBe("My title");
});

test("a one-off title uses tracked user messages with automatic titles off and protects a concurrent rename", async () => {
  await using f = setup();
  const { state, threadID, turns, runtime } = f;
  const command = createCommands(state, turns, {} as SystemActions);
  const request = { action: "regenerateTitle", threadID } as const;
  const pending = Promise.withResolvers<string>();
  runtime.generateTitle = vi.fn(() => pending.promise);
  await expect(command(request)).rejects.toThrow(/unavailable/);
  await turns.send({ threadID }, { text: "Fix search", submissionID: newID() });
  expect(runtime.generateTitle).not.toHaveBeenCalled();
  expect(workspaceRequest.parse(request)).toEqual(request);
  const work = command(request);
  expect(state.thread(threadID).titleGeneration).toBeDefined();
  await command(request);
  expect(runtime.generateTitle).toHaveBeenCalledExactlyOnceWith(threadID, ["Fix search"]);
  await command({ action: "rename", threadID, title: "My own title" });
  pending.resolve("Late result");
  await work;
  expect(state.thread(threadID).titleGeneration).toBeUndefined();
  expect(locate(state.store.load(), threadID).thread.title).toBe("My own title");
});

test("regenerating a manual title can retry after failure without enabling automatic renames", async () => {
  await using f = setup();
  const { state, threadID, turns, runtime } = f;
  const command = createCommands(state, turns, {} as SystemActions);
  const request = { action: "regenerateTitle", threadID } as const;
  state.editThread(threadID, thread => { thread.isDraft = false; });
  await command({ action: "rename", threadID, title: "Old name" });
  state.update(threadID, { messages: [
    ...["Opening", "Older", "One", "Two", "Three"].map(text => ({ id: newID(), text, role: "user" as const })),
    { id: newID(), text: "Response", role: "assistant" },
    { id: newID(), text: "/compact", role: "user", idleCompaction: "onReturn" },
    { id: newID(), text: "Terminal report", role: "user", queuedID: newID() },
  ] });
  runtime.generateTitle = vi.fn(async () => "New name").mockRejectedValueOnce(new Error("Model unavailable"));
  await expect(command(request)).rejects.toThrow("Model unavailable");
  expect(locate(state.workspace(), threadID).thread.title).toBe("Old name");
  expect(state.thread(threadID).titleGeneration).toBeUndefined();
  await command(request);
  expect(runtime.generateTitle).toHaveBeenLastCalledWith(threadID, ["Opening", "One", "Two", "Three"]);
  expect(locate(state.store.load(), threadID).thread).toMatchObject({ title: "New name", titleHistory: { manual: {} } });
});

test("a more recent automatic title takes precedence over a pending regeneration across windows", async () => {
  await using f = setup();
  const { state, threadID, turns, runtime } = f;
  const command = createCommands(state, turns, {} as SystemActions);
  const request = { action: "regenerateTitle", threadID } as const;
  const first = Promise.withResolvers<string>();
  const second = Promise.withResolvers<string>();
  runtime.generateTitle = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  state.edit(w => { w.threadTitles = { enabled: true, interval: 1 }; });
  await turns.send({ threadID }, { text: "Search is slow", submissionID: newID() });
  await state.in(state.openView(), () => command(request));
  expect(runtime.generateTitle).toHaveBeenCalledOnce();
  await turns.send({ threadID }, { text: "Only on mobile", submissionID: newID() });
  first.resolve("Old title");
  await first.promise;
  expect(state.thread(threadID).titleGeneration).toBeDefined();
  expect(locate(state.workspace(), threadID).thread.title).toBe("Search is slow");
  second.resolve("Mobile search speed");
  await vi.waitFor(() => expect(state.thread(threadID).titleGeneration).toBeUndefined());
  expect(locate(state.store.load(), threadID).thread.title).toBe("Mobile search speed");
});

test("only finishing, stopping or failing a turn advances the last finished turn", async () => {
  await using f = setup();
  const { state, threadID, turns } = f;
  const notify = turns.events.notify = vi.fn();
  const thread = () => state.thread(threadID);
  await turns.open({ threadID });
  expect(thread().lastFinishedTurnID).toBeUndefined();
  const first = newID();
  await turns.send({ threadID }, { text: "first", turnID: first, submissionID: newID() });
  expect(thread().lastFinishedTurnID).toBe(first);
  await turns.chat({ threadID, action: "send", text: "wait", attachments: [], mode: "send" });
  await vi.waitFor(() => expect(thread().activity).toBe("waiting"));
  const second = thread().turnID;
  expect(second).toBeDefined();
  expect(thread().lastFinishedTurnID).toBe(first);
  turns.stop(threadID);
  await turns.whenStopped(threadID);
  expect(thread().lastFinishedTurnID).toBe(second);
  const third = newID();
  await expect(turns.send({ threadID }, { text: "crash", turnID: third })).rejects.toThrow();
  expect(thread()).toMatchObject({ phase: "failed", lastFinishedTurnID: third });
  expect(notify.mock.calls).toEqual([[threadID, "done", undefined], [threadID, "failed", undefined]]);
});

test("a question notifies once without its contents, and automatic compaction stays quiet", async () => {
  await using f = setup();
  const { state, threadID, turns } = f;
  const notify = turns.events.notify = vi.fn();
  await turns.send({ threadID }, { text: "first", submissionID: newID() });
  await turns.send({ threadID }, { text: "/compact", idleCompaction: "beforeCacheExpires" });
  const pending = turns.send({ threadID }, { text: "questions" });
  await vi.waitFor(() => expect(state.thread(threadID).agentQuestions).toHaveLength(1));
  turns.stop(threadID);
  await pending;
  expect(notify.mock.calls).toEqual([[threadID, "done", undefined], [threadID, "question", undefined]]);
});

function phoneCommands({ state, turns }: ReturnType<typeof setup>) {
  return remoteCommands(state, turns, {
    cachedLimits: vi.fn(), cachedList: vi.fn(), invoke: vi.fn(), list: vi.fn(), resolveModel: vi.fn(), validateDraft: vi.fn(),
  }, {});
}

test("background work lets the next queued prompt and new messages run in order", async () => {
  await using f = setup();
  const { state, threadID, turns } = f;
  const send = (text: string) => turns.chat({ threadID, action: "send", mode: "send", text, attachments: [] });
  await send("serve");
  await turns.chat({ threadID, action: "send", mode: "queue", text: "port?", attachments: [] });
  await vi.waitFor(() => expect(state.thread(threadID).messages.at(-1)?.text).toBe("reply port?"));
  expect(state.thread(threadID).inputMode).toBe("background");
  expect(state.thread(threadID).activity).toBeUndefined();
  await send("status?");
  await vi.waitFor(() => expect(state.thread(threadID).messages.at(-1)?.text).toBe("reply status?"));
  await send("stop");
  await turns.whenStopped(threadID);
  expect(state.thread(threadID).messages.map(m => m.text)).toEqual([
    "serve", "Server started.", "port?", "reply port?", "status?", "reply status?", "stop", "Server stopped.",
  ]);
  expect(locate(state.store.load(), threadID).thread.queuedMessages ?? []).toHaveLength(0);
  expect(state.thread(threadID).phase).toBe("idle");
});

test("a phone can interrupt the displayed turn with new or queued input without touching the Mac draft", async () => {
  await using f = setup();
  const { state, turns, threadID } = f;
  const remote = phoneCommands(f);
  const request = { type: "send" as const, threadID, remoteDeviceID: newID(), attachments: [] };
  await turns.chat({ threadID, action: "send", mode: "send", text: "wait", attachments: [] });
  await vi.waitFor(() => expect(state.thread(threadID).inputMode).toBe("steer"));
  await turns.chat({ threadID, action: "draft", text: "still writing", attachments: [] });
  const turnID = state.thread(threadID).turnID!;
  const publish = vi.fn();
  const feed = new RemoteThreadFeed({ snapshot: state.snapshot }, publish);
  feed.watch(threadID);
  expect(publish.mock.lastCall?.[0].interruptTurnID).toBe(turnID);
  const saved = () => locate(state.store.load(), threadID).thread;
  const steer = vi.spyOn(turns.connections.get(threadID)!, "steer");
  expect(await remote.perform({ ...request, text: "later" })).toEqual({ ok: true });
  const queuedID = saved().queuedMessages![0]!.id;
  expect(steer).not.toHaveBeenCalled();
  expect(await remote.perform({ ...request, text: "wrong turn", interruptTurnID: newID() })).toMatchObject({ ok: false });
  expect(await remote.perform({ ...request, text: "too late", interruptTurnID: turnID }, () => false)).toEqual({ ok: false, error: "unpaired" });
  expect(await remote.perform({ ...request, text: "check now", interruptTurnID: turnID })).toEqual({ ok: true });
  await vi.waitFor(() => expect(state.thread(threadID).messages.map(m => m.text)).toEqual(["wait", "check now"]));
  feed.flush();
  expect(publish.mock.lastCall?.[0].queued).toMatchObject([{ id: queuedID, text: "later", canInterrupt: true }]);
  const interrupt = { type: "interruptQueued" as const, threadID, queuedID, interruptTurnID: turnID };
  expect(await remote.perform(interrupt)).toEqual({ ok: true });
  expect(await remote.perform(interrupt)).toMatchObject({ ok: false });
  await vi.waitFor(() => expect(state.thread(threadID).messages.map(m => m.text)).toEqual(["wait", "check now", "later"]));
  expect(steer.mock.calls.map(([input]) => input)).toMatchObject([
    { turnID, text: "check now", interrupt: true }, { turnID, queuedID, text: "later", interrupt: true },
  ]);
  expect(state.thread(threadID)).toMatchObject({ phase: "running", turnID });
  expect(saved().queuedMessages ?? []).toHaveLength(0);
  expect(saved().composerText).toBe("still writing");
  turns.stop(threadID);
  await turns.whenStopped(threadID);
  expect(await remote.perform({ ...request, text: "stale", interruptTurnID: turnID })).toMatchObject({ ok: false });
  expect(state.busy(threadID)).toBe(false);
  feed.stop();
});

test.each(["compact-wait", "questions", "approvals"])("phone interruptions cannot bypass %s", async text => {
  await using f = setup();
  const { state, turns, threadID } = f;
  await turns.chat({ threadID, action: "send", mode: "send", text, attachments: [] });
  await vi.waitFor(() => {
    const current = state.thread(threadID);
    expect(current.inputMode === "compacting" || !!current.agentQuestions?.length || !!current.toolApprovals?.length).toBe(true);
  });
  const turnID = state.thread(threadID).turnID!;
  const publish = vi.fn();
  const feed = new RemoteThreadFeed({ snapshot: state.snapshot }, publish);
  feed.watch(threadID);
  expect(publish.mock.lastCall?.[0].interruptTurnID).toBeUndefined();
  expect(() => turns.interrupt(threadID, turnID, { remoteDeviceID: newID(), text: "too late", attachments: [] })).toThrow();
  expect(state.thread(threadID)).toMatchObject({ phase: "running", turnID });
  expect(locate(state.workspace(), threadID).thread.queuedMessages).toBeUndefined();
  feed.stop();
});

test("notifications follow each request through the queue, even when devices share a thread", async () => {
  await using f = setup();
  const { state, projectID, turns } = f;
  const remote = phoneCommands(f);
  const notify = turns.events.notify = vi.fn();
  const phone = crypto.randomUUID(), tablet = crypto.randomUUID();
  const created = await remote.perform({ type: "create", projectID, remoteDeviceID: phone, text: "approvals", attachments: [] });
  if (!created.ok || !created.threadID) throw new Error("Phone could not start a thread");
  const { threadID } = created;
  await vi.waitFor(() => expect(state.thread(threadID).toolApprovals).toHaveLength(1));
  const { requestID, turnID } = state.thread(threadID).toolApprovals![0]!;
  expect(await remote.perform({ type: "send", threadID, remoteDeviceID: tablet, text: "questions", attachments: [] })).toEqual({ ok: true });
  expect(locate(state.store.load(), threadID).thread.queuedMessages?.[0]?.remoteDeviceID).toBe(tablet);
  await turns.chat({ threadID, action: "approval", requestID, turnID, decision: "approve" });
  await vi.waitFor(() => expect(state.thread(threadID).agentQuestions).toHaveLength(1));
  const { scope } = state.thread(threadID).agentQuestions![0]!;
  await turns.chat({ ...scope, action: "question", reply: { decision: "decline" } });
  await turns.whenStopped(threadID);
  expect(state.thread(threadID).remoteDeviceID).toBeUndefined();
  await turns.chat({ threadID, action: "send", mode: "send", text: "from Mac", attachments: [] });
  await turns.whenStopped(threadID);
  expect(await remote.perform({ type: "send", threadID, remoteDeviceID: phone, text: "crash", attachments: [] })).toEqual({ ok: true });
  await turns.whenStopped(threadID);
  expect(state.thread(threadID).remoteDeviceID).toBeUndefined();
  expect(notify.mock.calls).toEqual([
    [threadID, "approval", phone], [threadID, "question", tablet], [threadID, "done", tablet],
    [threadID, "done", undefined], [threadID, "failed", phone],
  ]);
});

test("a warning stays until dismissed individually or superseded by a new user turn", async () => {
  await using f = setup();
  const { state, threadID, turns } = f;
  await turns.open({ threadID });
  const warn = () => turns.events.receive(threadID, { type: "notice", level: "warning", text: "Delivery unconfirmed" }, "claude");
  warn();
  warn();
  const [first, second] = state.thread(threadID).notices!;
  const dismiss = { threadID, action: "dismissNotice", noticeID: first!.id } as const;
  await turns.chat(dismiss);
  await turns.chat(dismiss);
  await turns.chat({ threadID, action: "draft", text: "next", attachments: [] });
  expect(state.thread(threadID).notices).toEqual([second]);

  turns.events.receive(threadID, { type: "notice", level: "warning", code: "projectUntrusted" }, "pi");
  turns.events.receive(threadID, { type: "notice", level: "error", text: "Failed" }, "pi");
  await turns.chat({ threadID, action: "send", text: "next", attachments: [], mode: "send" });
  warn();
  await turns.whenStopped(threadID);
  expect(state.thread(threadID).notices).toMatchObject([
    { code: "projectUntrusted" }, { level: "error" }, { text: "Delivery unconfirmed" },
  ]);
  expect(state.thread(threadID).notices).not.toContainEqual(second);
});

test("approval is scoped to the issuing turn and queued work stays with its background thread", async () => {
  await using f = setup();
  const { state, threadID, turns } = f;
  const notify = turns.events.notify = vi.fn();
  await turns.chat({ threadID, action: "send", text: "approvals", attachments: [], mode: "send" });
  await vi.waitFor(() => expect(state.thread(threadID).toolApprovals).toHaveLength(1));
  const { requestID, turnID } = state.thread(threadID).toolApprovals![0]!;
  await turns.chat({ threadID, action: "send", text: "second", attachments: [], mode: "queue" });
  expect(selected(state.store.load()).thread?.queuedMessages?.[0]?.text).toBe("second");
  state.edit(data => { createThread(data, data.projects[0]!); });
  await expect(turns.chat({ threadID, action: "approval", requestID, turnID: newID(), decision: "approve" })).rejects.toThrow();
  await turns.chat({ threadID, action: "approval", requestID, turnID, decision: "approve" });
  await vi.waitFor(() => expect(state.thread(threadID).messages).toHaveLength(4));
  const saved = state.store.load().projects[0]!.conversations.find(t => t.id === threadID)!;
  expect(saved.queuedMessages?.length ?? 0).toBe(0);
  expect(saved.unseenTurnEnd).toBe("done");
  expect(notify.mock.calls).toEqual([[threadID, "approval", undefined], [threadID, "done", undefined]]);
  expect(state.thread(threadID).messages.filter(m => m.role === "user").map(m => m.text)).toEqual(["approvals", "second"]);
});

test("unconfirmed submissions unlock on reopen while keeping the user's draft", async () => {
  await using f = setup();
  const { threadID, state, turns } = f;
  state.editThread(threadID, thread => {
    thread.composerSubmission = { id: newID() };
    thread.composerText = "keep this";
  });
  await turns.open({ threadID });
  const saved = selected(state.store.load()).thread;
  expect(saved?.composerText).toBe("keep this");
  expect(saved?.composerSubmission).toBeUndefined();
  expect(state.thread(threadID).messages).toEqual([]);
});

test("an attachment-only prompt leaves no stray file in the composer", async () => {
  await using f = setup();
  const { threadID, state, turns } = f;
  await turns.chat({ threadID, action: "send", text: "", attachments: [
    { id: newID(), name: "memo.txt", payload: { mimeType: "text/plain", data: "bWVtbw==" } },
  ], mode: "send" });
  await turns.whenStopped(threadID);
  expect(state.thread(threadID).messages).toHaveLength(2);
  expect(selected(state.store.load()).thread?.composerAttachments).toBeUndefined();
});

test.each(["stopping", "idle"])("a phone send while %s after Stop runs once without restarting older messages", async phase => {
  await using f = setup();
  const { threadID, state, turns } = f;
  const remote = phoneCommands(f);
  const phone = newID();
  const send = (text: string) => remote.perform({ type: "send", threadID, remoteDeviceID: phone, text, attachments: [] });
  await turns.chat({ threadID, action: "send", mode: "send", text: "questions", attachments: [] });
  await vi.waitFor(() => expect(state.thread(threadID).agentQuestions).toHaveLength(1));
  if (phase === "idle") expect(await send("waiting")).toEqual({ ok: true });
  state.editThread(threadID, thread => { thread.composerText = "Mac draft"; });
  expect(await remote.perform({ type: "stop", threadID })).toEqual({ ok: true });
  if (phase === "idle") await turns.whenStopped(threadID);
  expect(state.thread(threadID).phase).toBe(phase);
  expect(await send("check")).toEqual({ ok: true });
  await turns.whenStopped(threadID);
  expect(state.thread(threadID).messages.filter(m => m.role === "user").map(m => m.text)).toEqual(["questions", "check"]);
  const saved = selected(state.store.load()).thread!;
  expect(saved.composerText).toBe("Mac draft");
  expect(saved.queuedMessages?.map(item => item.text) ?? []).toEqual(phase === "idle" ? ["waiting"] : []);
});

test("a phone can send just one paused message and remove its duplicate by ID", async () => {
  await using f = setup();
  const { threadID, state, turns } = f;
  const remote = phoneCommands(f);
  const notify = turns.events.notify = vi.fn();
  const phone = newID();
  const first = { id: newID(), text: "check", remoteDeviceID: phone };
  const second = { ...first, id: newID() };
  state.editThread(threadID, thread => {
    thread.isDraft = false;
    thread.queuedMessages = [first, second];
  });
  const publish = vi.fn();
  const feed = new RemoteThreadFeed({ snapshot: state.snapshot }, publish);
  feed.watch(threadID);
  expect(publish.mock.lastCall?.[0]).toMatchObject({ queuePaused: true, queued: [
    { id: first.id, text: first.text }, { id: second.id, text: second.text },
  ] });
  const change = (queuedID: string, action: "send" | "remove") => remote.perform({ type: "queue", threadID, queuedID, action });
  await turns.chat({ threadID, action: "beginQueueEdit", queuedID: first.id });
  expect(await change(first.id, "remove")).toMatchObject({ ok: false });
  await turns.chat({ threadID, action: "endQueueEdit", queuedID: first.id });
  expect(await change(second.id, "send")).toEqual({ ok: true });
  expect(await change(second.id, "send")).toMatchObject({ ok: false });
  await turns.whenStopped(threadID);
  expect(state.thread(threadID).messages.filter(m => m.role === "user")).toMatchObject([{ queuedID: second.id, text: second.text }]);
  expect(notify).toHaveBeenCalledExactlyOnceWith(threadID, "done", phone);
  expect(await change(second.id, "send")).toMatchObject({ ok: false });
  expect(selected(state.store.load()).thread?.queuedMessages).toEqual([first]);
  expect(await change(first.id, "remove")).toEqual({ ok: true });
  feed.flush();
  expect(publish.mock.lastCall?.[0]).toMatchObject({ queuePaused: undefined, queued: undefined });
  expect(selected(state.store.load()).thread?.queuedMessages ?? []).toEqual([]);
  feed.stop();
});

test("terminal output and phone follow-ups cannot release a paused queue", async () => {
  await using f = setup();
  const { threadID, state, turns } = f;
  state.editThread(threadID, thread => { thread.queuedMessages = [{ id: newID(), text: "waiting" }]; });
  await turns.open({ threadID });
  turns.enqueue(threadID, "terminal", [], { isTerminalReport: true });
  turns.enqueue(threadID, "mobile");
  expect(state.thread(threadID).queuePaused).toBe(true);
  expect(state.busy(threadID)).toBe(false);
  expect(selected(state.store.load()).thread?.queuedMessages?.map(m => m.text)).toEqual(["waiting", "terminal", "mobile"]);
  await turns.chat({ threadID, action: "resume" });
  await vi.waitFor(() => expect(state.thread(threadID).messages.filter(m => m.role === "user").map(m => m.text))
    .toEqual(["waiting", "terminal", "mobile"]));
});

test("removing a different row keeps the editor's lock until the edit is committed", async () => {
  await using f = setup();
  const { threadID, state, turns } = f;
  await turns.chat({ action: "send", threadID, text: "approvals", mode: "send", attachments: [] });
  await vi.waitFor(() => expect(state.thread(threadID).toolApprovals?.length).toBe(1));
  const { requestID, turnID } = state.thread(threadID).toolApprovals![0]!;
  for (const text of ["B", "C"]) await turns.chat({ threadID, action: "send", text, mode: "queue", attachments: [] });
  const [b, c] = selected(state.workspace()).thread!.queuedMessages!;
  await turns.chat({ threadID, action: "beginQueueEdit", queuedID: b!.id });
  await turns.chat({ threadID, action: "queueRemove", queuedID: c!.id });
  await turns.chat({ threadID, action: "approval", requestID, turnID, decision: "approve" });
  await turns.whenStopped(threadID);
  expect(state.busy(threadID)).toBe(false);
  expect(state.thread(threadID).messages.map(m => m.text)).toEqual(["approvals", "approve"]);
  await turns.chat({ threadID, action: "queueEdit", text: "edited B", attachments: [], queuedID: b!.id });
  await turns.whenStopped(threadID);
  expect(state.thread(threadID).messages.at(-2)?.text).toBe("edited B");
});

test("the last picked model is pinned before first-send worktree preparation", async () => {
  await using f = setup();
  const { threadID, state } = f;
  const picked = { ...state.workspace().model, model: "picked" };
  state.edit(w => { w.lastPickedModel = picked; });
  state.editThread(threadID, t => { t.worktreeLaunch = { id: newID(), prompt: "note", stage: "createCheckout" }; });
  expect(selected(state.store.load()).thread?.modelSelection).toEqual(picked);
});

test.each(["main", "side"])("a %s chat keeps the next draft written during connection", async kind => {
  await using f = setup();
  const { threadID, state, turns, runtime } = f;
  const sideChatID = kind === "side" ? newID() : undefined;
  if (sideChatID) state.editThread(threadID, thread => {
    thread.isDraft = false;
    thread.sideChats = [{ id: sideChatID, title: "Side", draft: "", model: state.workspace().model, hasStarted: false }];
  });
  const connecting = Promise.withResolvers<void>();
  const connect = runtime.providers.runtime;
  runtime.providers.runtime = async (...args) => {
    await connecting.promise;
    return connect(...args);
  };
  const scope = { threadID, sideChatID, attachments: [] };
  await turns.chat({ ...scope, action: "send", text: "最初の依頼", mode: "send" });
  try {
    await turns.chat({ ...scope, action: "draft", text: "続きの下書き" });
  } finally { connecting.resolve(); }
  await turns.whenStopped(sideChatID ?? threadID);
  expect(state.thread(sideChatID ?? threadID).messages[0]?.text).toBe("最初の依頼");
  const saved = selected(state.store.load()).thread!;
  expect(sideChatID ? saved.sideChats?.[0]?.draft : saved.composerText).toBe("続きの下書き");
});

test("side chats cut at a forkable response and leave prior side-chat references in the main draft", async () => {
  await using f = setup();
  const { threadID, state, turns } = f;
  const reference = { id: newID(), name: "Side chat: notes", sideChatReference: true,
    payload: { mimeType: "text/plain" as const, data: "bWVtbw==" } };
  state.editThread(threadID, t => {
    t.isDraft = false;
    t.composerText = "/btw why";
    t.composerAttachments = [reference];
  });
  state.update(threadID, { messages: [
    { id: "previous", role: "assistant", text: "done", canFork: true },
    { id: "current", role: "user", text: "next" },
  ] });
  const id = await turns.startSideChat(threadID, "why", []);
  await turns.whenStopped(id);
  const saved = selected(state.store.load()).thread!;
  expect(saved.sideChats?.[0]?.cutoff).toBe("previous");
  expect(saved.composerAttachments).toEqual([reference]);
  expect(saved.composerText).toBeUndefined();
});

test("a queued user prompt consumes the pending merge once", async () => {
  await using f = setup();
  const { threadID, state, turns } = f;
  const source = newID();
  state.editThread(threadID, t => {
    t.isDraft = false;
    t.contextTransfers = [{
      id: newID(), type: "merge_back", sourceThreadID: source, targetThreadID: threadID,
      sourcePoint: { threadID: source, messageID: "fork" }, basePoint: { threadID, messageID: "base" },
      status: "pending", createdAt: now(), updatedAt: now(), context: "summary",
    }];
  });
  turns.enqueue(threadID, "resume with merged context");
  await turns.whenStopped(threadID);
  const transfer = selected(state.store.load()).thread?.contextTransfers?.[0];
  expect(transfer?.status).toBe("consumed");
  expect(transfer?.context).toBeUndefined();
});

test("pending steers stay protected while other rows are sent, rejected or left for the next turn", async () => {
  await using f = setup();
  const { state, turns, threadID } = f;
  const send = (text: string, mode = "steer") => turns.chat({ action: "send", threadID, text, attachments: [], mode });
  const queue = () => selected(state.workspace()).thread!.queuedMessages ?? [];
  const current = () => state.thread(threadID);
  await send("wait", "send");
  await vi.waitFor(() => expect(current().inputMode).toBe("steer"));
  await send("later", "queue");
  await send("hold until stopped");
  const held = queue()[1]!.id;
  await vi.waitFor(() => expect(current().queueDelivery).toEqual({ [held]: "accepted" }));
  for (const action of ["queueSendNow", "queueRemove", "queueMoveFirst"]) {
    await turns.chat({ action, threadID, queuedID: held });
  }
  expect(queue().map(m => m.text)).toEqual(["later", "hold until stopped"]);
  await send("reject only this");
  await send("another steer");
  await send("send manually", "queue");
  const manual = queue().at(-1)!.id;
  await turns.chat({ action: "queueSendNow", threadID, queuedID: manual });
  await vi.waitFor(() => expect(current().messages.map(m => m.text)).toEqual(["wait", "another steer", "send manually"]));
  await turns.chat({ action: "queueSendNow", threadID, queuedID: manual });
  expect(current().queueDelivery).toEqual({ [held]: "accepted" });
  expect(current().queuePaused).toBe(true);
  await turns.chat({ action: "stop", threadID });
  await turns.whenStopped(threadID);
  expect(current().queueDelivery).toBeUndefined();
  expect(selected(state.store.load()).thread?.queuedMessages?.map(m => m.text))
    .toEqual(["later", "hold until stopped", "reject only this"]);
  await turns.chat({ action: "resume", threadID });
  await vi.waitFor(() => expect(current().messages.filter(m => m.role === "user").map(m => m.text))
    .toEqual(["wait", "another steer", "send manually", "later", "hold until stopped", "reject only this"]));
});

test("rejecting a steer leaves the message waiting for user confirmation", async () => {
  await using f = setup();
  const { state, turns, threadID } = f;
  await turns.chat({ action: "send", threadID, text: "reject-steer", attachments: [], mode: "send" });
  await vi.waitFor(() => expect(state.thread(threadID).inputMode).toBe("steer"));
  await turns.chat({ action: "send", threadID, text: "pending steer", attachments: [], mode: "steer" });
  await turns.whenStopped(threadID);
  expect(state.thread(threadID)).toMatchObject({ queuePaused: true, phase: "idle", error: "The phase changed" });
  expect(selected(state.store.load()).thread?.queuedMessages).toMatchObject([{ text: "pending steer" }]);
  expect(state.thread(threadID).messages).toHaveLength(2);
});

test("skipping compaction sends the chosen row first and only once", async () => {
  await using f = setup();
  const { state, turns, threadID } = f;
  await turns.chat({ action: "send", threadID, text: "compact-wait", attachments: [], mode: "send" });
  await vi.waitFor(() => expect(state.thread(threadID).inputMode).toBe("compacting"));
  for (const text of ["other", "inspect"]) await turns.chat({ action: "send", threadID, text, attachments: [], mode: "queue" });
  const next = selected(state.workspace()).thread!.queuedMessages![1]!;
  await turns.chat({ action: "queueSendNow", threadID, queuedID: next.id });
  await vi.waitFor(() => expect(state.thread(threadID).messages.map(m => m.text)).toEqual([
    "compact-wait", "compaction ended", "inspect", "skipped", "other", "reply other",
  ]));
});

test("a completed background run with an older paused queue reports completion and retains the queue", async () => {
  await using f = setup();
  const { state, turns, threadID } = f;
  state.editThread(threadID, t => { t.queuedMessages = [{ id: newID(), text: "waiting" }]; });
  await turns.open({ threadID });
  await expect(turns.send({ threadID }, { text: "scheduled", automationTaskID: newID() })).resolves.toBe("completed");
  expect(state.thread(threadID).queuePaused).toBe(true);
  expect(selected(state.store.load()).thread?.queuedMessages).toMatchObject([{ text: "waiting" }]);
});

test("a scratch thread offers scheduling tools when its model and thread allow them", async () => {
  await using f = setup();
  const { state, runtime } = f;
  const threadID = newThread(state, null);
  const scheduling = async () => (await sessionOptions(state, runtime, { threadID })).open.automationTools;
  expect(await scheduling()).toBe(false);
  state.editThread(threadID, thread => { thread.modelSelection = { ...state.workspace().model, localTools: true }; });
  expect(await scheduling()).toBe(true);
  state.editThread(threadID, thread => { thread.delegatedPermission = "auto"; });
  expect(await scheduling()).toBe(false);
});

test("CLI launchers receive their login-shell config paths for Codex, Claude and Pi", async () => {
  await using f = setup();
  const { state, runtime } = f;
  const root = state.store.root;
  const login = { ...runtime.env, LAUNCHER_CONFIG: join(root, "launcher.toml"), TOOL_GLOBAL_CONFIG: join(root, "tools.yaml") };
  for (const provider of ["codex", "claude", "pi-key:google"]) {
    const env = workerEnvironment(login, root, { ...state.workspace().model, provider });
    expect(env.LAUNCHER_CONFIG).toBe(login.LAUNCHER_CONFIG);
    expect(env.TOOL_GLOBAL_CONFIG).toBe(login.TOOL_GLOBAL_CONFIG);
  }
});

test("Pi sessions exclude inline config, project-relative paths and shell credentials", async () => {
  await using f = setup();
  const { state, runtime, threadID } = f;
  Object.assign(runtime.env, {
    TOOL_CONFIG: "private", OTHER_CONFIG: "./untrusted.yaml", LAUNCHER_TOKEN: "private", GEMINI_API_KEY: "private",
  });
  const { env } = await sessionOptions(state, runtime, { threadID });
  expect(env.TOOL_CONFIG).toBeUndefined();
  expect(env.OTHER_CONFIG).toBeUndefined();
  expect(env.LAUNCHER_TOKEN).toBeUndefined();
  expect(env.GEMINI_API_KEY).toBeUndefined();
});

test("side-chat permissions respect both the configured and already connected parent", async () => {
  await using f = setup();
  const { state, runtime, threadID } = f;
  const sideChatID = newID();
  state.edit(w => {
    w.providers = { local: { toolPermission: "supervised" }, opencode: { enabled: true, toolPermission: "fullAccess" } };
    selected(w).thread!.sideChats = [{ id: sideChatID, title: "Side", hasStarted: false, draft: "",
      model: { ...w.model, provider: "opencode" } }];
  });
  const scope = { threadID, sideChatID };
  expect((await sessionOptions(state, runtime, scope)).open.toolPermission).toBe("supervised");
  state.edit(w => { w.providers!.local!.toolPermission = "fullAccess"; });
  expect((await sessionOptions(state, runtime, scope, "autoAcceptEdits")).open.toolPermission).toBe("autoAcceptEdits");
  expect((await sessionOptions(state, runtime, scope, "fullAccess")).open.toolPermission).toBe("fullAccess");
});

test("live context measurements reach the session options, UI and saved record", async () => {
  await using f = setup();
  const { state, turns, runtime, threadID } = f;
  await turns.send({ threadID }, { text: "reading", submissionID: newID() });
  expect((await sessionOptions(state, runtime, { threadID })).open.contextWindows).toEqual({ reading: 100000 });
  expect(state.thread(threadID).contextUsage).toMatchObject({ usedTokens: 2410, maxTokens: 100000 });
  await turns.close();
  const records = JSON.parse(readFileSync(join(state.store.root, "context-usage.json"), "utf8"));
  expect(records[threadID]).toMatchObject({ provider: "local", reading: { usage: { usedTokens: 2410 } } });
});

test("startup preserves unfinished threads and otherwise selects a draft in the most recent project", async () => {
  await using f = setup();
  const { state, threadID } = f;
  state.editThread(threadID, t => { t.isDraft = false; t.composerText = "unfinished"; });
  restoreSelection(state);
  expect(selected(state.workspace()).thread?.id).toBe(threadID);
  state.editThread(threadID, t => { delete t.composerText; });
  restoreSelection(state);
  const draft = selected(state.workspace()).thread!;
  expect(draft.isDraft).toBe(true);
  expect(draft.id).not.toBe(threadID);
  restoreSelection(state);
  expect(selected(state.workspace()).thread?.id).toBe(draft.id);
  addFolder(state, state.store.root, true);
  expect(selected(state.workspace()).thread?.id).toBe(threadID);
  state.editThread(threadID, t => { t.shelf = "settled"; });
  addFolder(state, state.store.root, true);
  expect(selected(state.workspace()).thread?.id).toBe(draft.id);
});

test("retrying a worktree clears the old failure while the new attempt is in progress", async () => {
  await using f = setup();
  const { state, turns, runtime, threadID } = f;
  const id = newID();
  state.editThread(threadID, thread => {
    thread.location = { newWorktree: { branch: "feature", base: "main" } };
    thread.worktreeLaunch = { id, prompt: "note", stage: "createCheckout", failure: "Initial failure" };
  });
  runtime.prepare = async () => {
    expect(selected(state.workspace()).thread?.worktreeLaunch).toEqual({ id, prompt: "note", stage: "createCheckout" });
    throw new Error("Retry failed");
  };
  await expect(turns.send({ threadID }, { text: "note", submissionID: newID() })).rejects.toThrow("Retry failed");
  expect(selected(state.workspace()).thread?.worktreeLaunch?.failure).toBe("Retry failed");
});

test("an interrupted checkout offers recovery when no failure was previously saved", async () => {
  await using f = setup();
  const { state, turns, threadID } = f;
  state.editThread(threadID, thread => {
    thread.worktreeLaunch = { id: newID(), prompt: "note", stage: "createCheckout" };
  });
  await turns.open({ threadID });
  expect(state.thread(threadID).phase).toBe("failed");
  expect(selected(state.store.load()).thread?.worktreeLaunch?.failure).toBe(state.thread(threadID).error);
  expect(state.thread(threadID).error).toBeTruthy();
});

test("images are appended to the latest draft and a locked destination cannot redirect them", async () => {
  await using f = setup();
  const { state, turns, projectID, threadID } = f;
  const command = createCommands(state, turns, {} as SystemActions);
  const target = newThread(state, projectID, { select: false, prompt: "original" });
  const image = { id: newID(), name: "screenshot.png", payload: { mimeType: "image/png" as const, data: "iVBORw0KGgo=" } };
  const attach = () => command({ action: "attachImages", threadID: target, images: [image] });
  state.editThread(target, draft => { draft.composerSubmission = { id: newID() }; });
  await expect(attach()).rejects.toThrow();
  expect(selected(state.workspace()).thread?.id).toBe(threadID);
  expect(locate(state.workspace(), target).thread.composerAttachments).toBeUndefined();
  state.editThread(target, draft => { delete draft.composerSubmission; });
  const pending = attach();
  state.editThread(target, draft => { draft.composerText = "still editing"; });
  await pending;
  expect(selected(state.workspace()).thread).toMatchObject({ id: target, composerText: "still editing", composerAttachments: [image] });
});
