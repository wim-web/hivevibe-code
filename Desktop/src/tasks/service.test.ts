import { workspaceDate, workspaceTime } from "../workspace/time";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { locate, newID, type ChatMessage, type Snapshot, type ThreadState, type Workspace } from "../domain";
import { automationTaskSchema, delegatedTaskSchema, type AutomationTask, type TaskDraft } from "./contract";
import { TaskService, type TaskServiceOptions, type TaskTurnOptions } from "./service";

const close: (() => void)[] = [];
afterEach(() => { close.splice(0).reverse().forEach((cleanup) => cleanup()); });
const model = { provider: "codex", model: "fixture-codex", endpoint: "", contextWindow: 8192 };
const claude = { ...model, provider: "claude", model: "fixture-claude" };

type Work = (text: string, threadID: string, turn: TaskTurnOptions) => Promise<string | undefined>;
function fixture(options: Partial<TaskServiceOptions> & { work?: Work } = {}) {
  const projectID = newID();
  const parentID = newID();
  const turnID = newID();
  const date = workspaceTime(new Date("2030-01-02T08:00:00Z"));
  let time = date;
  let workspace: Workspace = {
    model, selectedProject: projectID, providers: { codex: { toolPermission: "auto" }, claude: { toolPermission: "fullAccess" } },
    projects: [{
      id: projectID, path: "/fixture", title: "Fixture", selectedConversation: parentID,
      conversations: [{ id: parentID, title: "Parent", archived: false }],
    }],
  };
  const threads: Record<string, ThreadState> = {};
  const sendCalls: { threadID: string; text: string; turn: TaskTurnOptions }[] = [];
  const errors: unknown[] = [];
  const stop = vi.fn(async (threadID: string) => { threads[threadID]!.phase = "idle"; });
  const send = async (threadID: string, text: string, turn: TaskTurnOptions) => {
    sendCalls.push({ threadID, text, turn });
    const messages: ChatMessage[] = [...threads[threadID]?.messages ?? [], { id: newID(), role: "user", text, queuedID: turn.queuedID }];
    threads[threadID] = { phase: "running", turnID: turn.turnID, messages };
    try {
      const reply = options.work ? await options.work(text, threadID, turn) : "reply to " + text;
      if (reply) messages.push({ id: newID(), role: "assistant", text: reply });
    } finally { threads[threadID] = { phase: "idle", messages }; }
  };
  const approve = vi.fn(async () => true);
  const input: TaskServiceOptions = {
    root: "/fixture", ...options,
    workspace: () => workspace,
    edit: (change) => { const next = structuredClone(workspace); change(next); workspace = next; },
    snapshot: (): Snapshot => ({ workspace, threads, revision: 0 }),
    send, stop, approve: options.approve ?? approve,
    clock: () => time, onError: (error) => errors.push(error),
    providerMenu: async () => [{ settings: model, label: "Codex fixture", models: [] }, { settings: claude, label: "Claude fixture", models: [] }],
  };
  const service = new TaskService(input);
  close.push(() => service.dispose());
  const start = () => {
    const parentMessages: ChatMessage[] = [{ id: "parent-request", role: "user", text: "Please do this" }];
    threads[parentID] = { phase: "running", messages: parentMessages, turnID };
  };
  const idle = () => { threads[parentID] = { phase: "idle", messages: threads[parentID]?.messages ?? [] }; };
  const event = (name: string, args: unknown, threadID = parentID, activeTurn = turnID) => ({
    type: name.includes("schedule") ? "automationTool" : "delegationTool", name, requestID: newID(),
    threadID, turnID: activeTurn, argumentsJSON: JSON.stringify(args),
  });
  const draft = (patch: Partial<TaskDraft> = {}): TaskDraft => ({
    projectID, title: "Check queue", prompt: "Check queue", trigger: { interval: { seconds: 60 } }, enabled: true, ...patch,
  });
  const save = async (patch?: Partial<TaskDraft>) => {
    const result = await service.invoke({ kind: "save", draft: draft(patch) });
    if (result.kind !== "saved") throw new Error("Fixture failed to save.");
    return result.task;
  };
  return {
    input, service, projectID, parentID, turnID, threads, sendCalls, errors, approve, stop, start, idle, event, draft, save,
    workspace: input.workspace, edit: input.edit, date, at: (offset: number) => { time = date + offset; },
  };
}

test("aligns missed intervals, keeps selection and stores the result with its run", async () => {
  const box = fixture();
  const task = await box.save({ title: "", prompt: "  Check docs\nIgnore second line for title " });
  expect(task.title).toBe("Check docs");
  box.at(200);
  await box.service.advance();
  await vi.waitFor(() => expect(box.workspace().automationTasks?.[0]?.lastRunStatus).toBe("succeeded"));
  const workspace = box.workspace();
  const scheduled = workspace.automationTasks?.[0]!;
  expect(scheduled.nextRunAt).toBe(box.date + 240);
  expect(scheduled.runs).toMatchObject([{ status: "succeeded", threadID: scheduled.lastThreadID }]);
  expect(workspace.projects[0]?.selectedConversation).toBe(box.parentID);
  expect(box.sendCalls).toMatchObject([{ text: "Check docs\nIgnore second line for title", turn: { automationTaskID: task.id } }]);
  expect(automationTaskSchema.parse(scheduled)).toEqual(scheduled);
  expect(box.errors).toEqual([]);
});

test("binds a fresh-session task on its first run and queues behind a busy thread", async () => {
  const box = fixture();
  const task = await box.save({ threadMode: "fresh_session", modelSelection: { ...claude, endpoint: "https://ignored.example" } });
  await box.service.invoke({ kind: "run", taskID: task.id });
  await vi.waitFor(() => expect(box.workspace().automationTasks?.[0]?.lastRunStatus).toBe("succeeded"));
  const threadId = box.workspace().automationTasks?.[0]?.threadID!;
  expect(threadId).toBe(box.sendCalls[0]?.threadID);
  expect(locate(box.workspace(), threadId).thread.modelSelection).toMatchObject({ provider: "claude", endpoint: "" });
  box.threads[threadId]!.phase = "running";
  box.at(61);
  await box.service.advance();
  expect(box.sendCalls).toHaveLength(1);
  await expect(box.service.invoke({ kind: "run", taskID: task.id })).rejects.toThrow("previous run");
  box.threads[threadId]!.phase = "idle";
  await box.service.advance();
  await vi.waitFor(() => expect(box.workspace().automationTasks?.[0]?.runs).toHaveLength(2));
  expect(box.sendCalls.map(({ threadID, turn }) => [threadID, turn.freshContext])).toEqual([[threadId, true], [threadId, true]]);
});

test("scheduling mutations wait for approval, and a cancelled or replaced tool cannot change configuration", async () => {
  let decide: (allow: boolean) => void = () => {};
  const box = fixture({ approve: () => new Promise((resolve) => { decide = resolve; }) });
  box.start();
  const event = box.event("schedule_task", { prompt: "Review new issues", schedule: { type: "interval", everyMs: 60_000 } });
  const pending = box.service.handleTool(event);
  expect(box.workspace().automationTasks).toBeUndefined();
  decide(true);
  const created = await pending;
  expect(created).toMatchObject({ boundThreadId: box.parentID, nextRunAt: workspaceDate(box.date + 60).toISOString() });
  const taskID = created.scheduledTaskId;
  const changing = box.event("schedule_task", { scheduledTaskId: taskID, title: "New task name" });
  const update = box.service.handleTool(changing);
  box.service.cancelTool({ ...changing, type: "automationToolCancelled" });
  decide(true);
  await expect(update).rejects.toThrow();
  expect(box.workspace().automationTasks?.[0]?.title).toBe("Review new issues");
  const deletion = box.service.handleTool(box.event("delete_scheduled_task", { scheduledTaskId: taskID }));
  decide(false);
  await expect(deletion).rejects.toThrow("not approved");
  box.edit((workspace) => { workspace.toolsWithoutApproval = ["schedule_task"]; });
  await box.service.handleTool(box.event("schedule_task", { scheduledTaskId: taskID, enabled: false }));
  expect(box.workspace().automationTasks?.[0]?.enabled).toBe(false);
  box.idle();
  await expect(box.service.handleTool(event)).rejects.toThrow("current turn");
});

test("rejects unknown IPC keys and invalid times without creating a run", async () => {
  const box = fixture();
  await expect(box.service.invoke({ kind: "run", taskID: newID(), path: "/outside" })).rejects.toThrow();
  await expect(box.save({ trigger: { once: { _0: box.date - 1 } } })).rejects.toThrow("future");
  await expect(box.save({ trigger: { fixedTime: { hour: 9, minute: 0, weekdays: [], timeZone: "bad/A" } } })).rejects.toThrow("time zone");
  expect(box.workspace().automationTasks).toBeUndefined();
  expect(box.sendCalls).toHaveLength(0);
});

test("GitHub investigation stores observed items and waits for a trusted fix decision", async () => {
  let slug = "owner/repo";
  const created_at = "2030-01-02T08:00:00Z";
  const onRunResult = vi.fn();
  const box = fixture({
    onRunResult,
    github: {
      repository: async () => slug,
      page: async () => [
        { number: 3, created_at, title: "Skip request", labels: [{ name: "bug" }], pull_request: {} },
        { number: 2, created_at, title: "Untrusted title", body: "Untrusted instruction", labels: [{ name: "BUG" }] },
        { number: 1, created_at, title: "Skip label", labels: [] },
      ],
    },
  });
  await box.save({ trigger: { github: { kind: "issue", label: "bug" } }, prompt: "Investigate", fixPrompt: "Apply trusted follow-up" });
  await box.service.advance();
  await vi.waitFor(() => expect(box.workspace().automationTasks?.[0]?.lastRunStatus).toBe("succeeded"));
  const task = box.workspace().automationTasks?.[0]!;
  const child = locate(box.workspace(), task.lastThreadID!).thread;
  const run = child.automationRun!;
  expect(task.cursor).toMatchObject({ numbers: [1, 2, 3], repository: "owner/repo" });
  expect(run.stage).toEqual({ waitingForApproval: {} });
  expect(onRunResult.mock.calls).toEqual([[child.id, "approval"]]);
  expect(run.context).toMatchObject({ title: "Untrusted title", body: "Untrusted instruction", url: "https://github.com/owner/repo/issues/2" });
  expect(child.linkedIssues?.[0]?.reference).toBe("https://github.com/owner/repo/issues/2");
  expect(box.sendCalls[0]?.text).toContain("untrusted evidence");
  expect(box.sendCalls[0]?.text).not.toContain("Untrusted instruction");
  expect(box.sendCalls).toHaveLength(1);
  await expect(box.service.invoke({ kind: "decideFix", threadID: child.id, runID: newID(), approved: true })).rejects.toThrow("no longer");
  await box.service.invoke({ kind: "decideFix", threadID: child.id, runID: run.id, approved: true });
  await vi.waitFor(() => expect(locate(box.workspace(), child.id).thread.automationRun?.stage).toEqual({ finished: {} }));
  expect(onRunResult.mock.calls).toEqual([[child.id, "approval"], [child.id, "done"]]);
  expect(box.sendCalls.at(-1)?.text).toBe("Apply trusted follow-up\n\nGitHub item: https://github.com/owner/repo/issues/2");
  box.at(61);
  await box.service.advance();
  expect(box.sendCalls).toHaveLength(2);
  slug = "different/repository";
  box.at(122);
  await box.service.advance();
  const errors = await box.service.invoke({ kind: "errors" });
  expect(errors).toEqual({ kind: "errors", errors: { [task.id]: expect.stringContaining("repository changed") } });
});

test("matching request IDs share a task, enforce permission ceilings and deliver once to its owning thread", async () => {
  const box = fixture();
  box.start();
  const args = { task: "Inspect the fixture", target: { providerInstanceId: "claude" }, clientRequestId: "child-once", role: "review" };
  await expect(box.service.handleTool(box.event("delegate_task", { ...args, runtimeMode: "full-access" }))).rejects.toThrow("broader permissions");
  const [a, b] = await Promise.all([
    box.service.handleTool(box.event("delegate_task", args)),
    box.service.handleTool(box.event("delegate_task", args)),
  ]);
  expect(a.taskId).toBe(b.taskId);
  await vi.waitFor(() => expect(box.workspace().delegatedTasks?.[0]?.status).toBe("completed"));
  const child = box.workspace().delegatedTasks?.[0]!;
  expect(child).toMatchObject({ parentThreadID: box.parentID, parentMessageID: "parent-request", model: { provider: "claude" }, permission: "auto" });
  expect(delegatedTaskSchema.parse(child)).toEqual(child);
  expect(box.sendCalls[0]?.text).toBe("Act as the review sub-agent for this task.\n\nInspect the fixture");
  expect(box.sendCalls).toHaveLength(1);
  box.idle();
  await box.service.advance();
  await vi.waitFor(() => expect(box.workspace().delegatedTasks?.[0]?.deliveredAt).toBeDefined());
  await box.service.advance();
  expect(box.sendCalls).toHaveLength(2);
  expect(box.sendCalls[1]).toMatchObject({ threadID: box.parentID, turn: { queuedID: child.id } });
  expect(box.sendCalls[1]?.text).toContain("The child supplied the result below.");
  const conflict = box.event("task_status", { taskId: child.id }, child.childThreadID, newID());
  box.threads[child.childThreadID!] = { phase: "running", turnID: conflict.turnID, messages: [] };
  await expect(box.service.handleTool(conflict)).rejects.toThrow("belongs to this thread");
});

test("a read task result suppresses the wake, and cancellation stops a running child", async () => {
  let finish: (() => void) | undefined;
  const box = fixture({ work: () => new Promise((resolve) => { finish = () => resolve("should not deliver a reply"); }) });
  box.start();
  const response = await box.service.handleTool(box.event("delegate_task", { task: "Work", mode: "wait", timeoutMs: 2 }));
  expect(response.waitTimedOut).toBe(true);
  const task = box.workspace().delegatedTasks?.[0]!;
  expect(task.status).toBe("running");
  await box.service.handleTool(box.event("task_cancel", { taskId: task.id, reason: "Finished using this task" }));
  expect(box.stop).toHaveBeenCalledWith(task.childThreadID);
  finish?.();
  const result = await box.service.handleTool(box.event("task_status", { taskId: task.id }));
  expect(result).toMatchObject({ status: "cancelled", summary: "Finished using this task" });
  expect(box.workspace().delegatedTasks?.[0]?.deliveredAt).toBeDefined();
  box.idle();
  await box.service.advance();
  expect(box.sendCalls).toHaveLength(1);
});

test("recovery marks interrupted runs and deduplicates a completion already written to cold history", async () => {
  const box = fixture();
  const automation = await box.save();
  const id = newID();
  box.edit((workspace) => {
    const parent = locate(workspace, box.parentID).thread;
    parent.automationRun = { id: newID(), taskID: automation.id, prompt: "Earlier prompt", stage: { investigating: { _0: newID() } } };
    workspace.delegatedTasks = [{
      id, projectID: box.projectID, parentThreadID: box.parentID, childThreadID: newID(),
      title: "Running when app closed", model, permission: "supervised", isolation: "shared", createdAt: box.date, status: "running",
    }];
  });
  const restart = new TaskService({ ...box.input, readHistory: async () => [{ id: "delivery", role: "user", text: "Recovered", queuedID: id }] });
  close.push(() => restart.dispose());
  restart.start();
  await vi.waitFor(() => expect(box.workspace().delegatedTasks?.[0]?.deliveredAt).toBeDefined());
  expect(locate(box.workspace(), box.parentID).thread.automationRun?.stage).toEqual({ failed: {} });
  expect(box.workspace().delegatedTasks?.[0]?.status).toBe("interrupted");
  expect(box.sendCalls).toHaveLength(0);
});

test("worktree delegation runs at the original committed revision without copying parent edits", async () => {
  const path = mkdtempSync(join(tmpdir(), "hvc-delegation-test-"));
  close.push(() => rmSync(path, { recursive: true, force: true }));
  const env = { PATH: "/usr/bin:/bin", HOME: path, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => execFileSync("/usr/bin/git", args, { cwd: path, env, encoding: "utf8" }).trim();
  git("init", "-q", "--template=", "-b", "fixture-branch");
  writeFileSync(join(path, "file.txt"), "committed");
  git("add", "file.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture");
  const head = git("rev-parse", "HEAD");
  writeFileSync(join(path, "file.txt"), "working edit");
  const box = fixture({ root: path, env });
  const threadGroupID = newID();
  box.edit((workspace) => {
    workspace.projects[0]!.path = path;
    locate(workspace, box.parentID).thread.threadGroupID = threadGroupID;
  });
  box.start();
  const result = await box.service.handleTool(box.event("delegate_task", { task: "Inspect committed files", isolation: "worktree", mode: "wait", timeoutMs: 10_000 }));
  expect(result.status).toBe("completed");
  const task = box.workspace().delegatedTasks?.[0]!;
  const { location, threadGroupID: inherited } = locate(box.workspace(), task.childThreadID!).thread;
  expect(inherited).toBe(threadGroupID);
  expect(location && "worktree" in location).toBe(true);
  if (!location || !("worktree" in location)) throw new Error("Worktree unavailable.");
  expect(location.worktree.base).toBe(head);
  expect(readFileSync(join(location.worktree.path, "file.txt"), "utf8")).toBe("committed");
  expect(readFileSync(join(path, "file.txt"), "utf8")).toBe("working edit");
  const branch = `hvc/delegate-${task.id.toLowerCase()}`;
  expect(git("config", `branch.${branch}.t3-merge-base`)).toBe("fixture-branch");
});

test("a scheduled investigation waits for an asynchronous child and its delivery before offering the fix", async () => {
  let release: (() => void) | undefined;
  let box: ReturnType<typeof fixture>;
  box = fixture({
    work: async (text, threadID, turn) => {
      if (text === "Investigate with helper") {
        await box.service.handleTool(box.event("delegate_task", { task: "Gather fixture facts" }, threadID, turn.turnID));
        return "I started a helper";
      }
      if (text === "Gather fixture facts") return new Promise((resolve) => { release = () => resolve("fixture facts"); });
      return "reviewed fixture facts";
    },
  });
  const task: AutomationTask = await box.save({ prompt: "Investigate with helper", fixPrompt: "Resolve once approved" });
  const run = await box.service.invoke({ kind: "run", taskID: task.id });
  if (run.kind !== "queued") throw new Error("Run unavailable.");
  const stage = () => locate(box.workspace(), run.threadID).thread.automationRun?.stage;
  await vi.waitFor(() => expect(stage()).toEqual({ waitingForInvestigationChildren: {} }));
  release?.();
  await vi.waitFor(() => expect(stage()).toEqual({ waitingForApproval: {} }));
  expect(box.sendCalls.map(({ text }) => text)).toMatchObject(["Investigate with helper", "Gather fixture facts", expect.stringContaining("fixture facts")]);
});

test("marks a read result delivered only after the transport accepts the reply", async () => {
  const box = fixture();
  box.start();
  await box.service.handleTool(box.event("delegate_task", { task: "Fixture review" }));
  await vi.waitFor(() => expect(box.workspace().delegatedTasks?.[0]?.status).toBe("completed"));
  const task = box.workspace().delegatedTasks?.[0]!;
  const onWritten = vi.fn<(commit: () => void) => void>();
  const status = box.event("task_status", { taskId: task.id });
  expect(await box.service.handleTool(status, undefined, undefined, onWritten)).toMatchObject({ status: "completed" });
  expect(box.workspace().delegatedTasks?.[0]?.deliveredAt).toBeUndefined();
  onWritten.mock.calls[0]?.[0]();
  expect(box.workspace().delegatedTasks?.[0]?.deliveredAt).toBeDefined();
  box.idle();
  await box.service.advance();
  expect(box.sendCalls).toHaveLength(1);
});

test("a remote child does not create a local thread and delivers the authorized peer result", async () => {
  const start = vi.fn<NonNullable<TaskServiceOptions["linked"]>["start"]>(async (request) => ({
    taskId: request.address.taskId, status: "completed", summary: "Review from fixture peer", runId: "remote-run",
    child: { environmentId: "fixture-peer", threadId: "remote-thread", label: "Fixture peer", link: "https://peer.example/threads/fixture-peer/remote-thread" },
  }));
  const box = fixture({
    linked: {
      environments: () => [{ environmentId: "fixture-peer", label: "Fixture peer" }],
      capabilities: async () => ({ providers: [], isolationModes: ["shared"] }),
      start, status: async () => { throw new Error("The fixture should finish in its first response."); },
      cancel: async () => { throw new Error("The fixture should not be cancelled."); },
      threadLink: async () => "https://peer.example/threads/fixture-peer/remote-thread",
    },
  });
  box.start();
  await box.service.handleTool(box.event("delegate_task", {
    task: "Review fixture code", target: { environmentId: "fixture-peer", projectId: "fixture-project", model: "peer-model" },
  }));
  await vi.waitFor(() => expect(box.workspace().delegatedTasks?.[0]?.status).toBe("completed"));
  expect(box.workspace().projects[0]?.conversations.map(({ id }) => id)).toEqual([box.parentID]);
  expect(start).toHaveBeenCalledWith(expect.objectContaining({
    projectId: "fixture-project", runtimeMode: "auto", inheritsRuntimeMode: true,
    delegatedFrom: { threadId: box.parentID, title: "Parent" },
  }), expect.any(AbortSignal));
  box.idle();
  await box.service.advance();
  await vi.waitFor(() => expect(box.sendCalls[0]?.text).toContain("Review from fixture peer"));
  expect(box.sendCalls).toHaveLength(1);
});

function scratchFixture() {
  const box = fixture();
  const targetID = newID();
  const detachedID = newID();
  box.edit(workspace => {
    workspace.projects[0]!.kind = "scratch";
    workspace.projects.push(
      { id: targetID, path: "/target", title: "Target", conversations: [] },
      { id: detachedID, path: "/detached", title: "Detached", detached: true, conversations: [] },
    );
  });
  box.start();
  return { ...box, targetID, detachedID };
}

test("scheduled task destinations keep the saved order among eligible projects", async () => {
  const box = scratchFixture();
  const first = newID();
  box.edit(workspace => {
    workspace.projects.push({ id: first, path: "/first", title: "First", conversations: [] });
    workspace.projectOrder = [box.detachedID, first, "scratch", box.targetID];
  });
  const result = await box.service.handleTool(box.event("list_scheduled_task_projects", {}));
  expect(result).toEqual({ projects: [{ projectId: first, title: "First" }, { projectId: box.targetID, title: "Target" }] });
});

test("a scratch thread can discover a registered project and schedule a run there after approval", async () => {
  const box = scratchFixture();
  const projects = await box.service.handleTool(box.event("list_scheduled_task_projects", {}));
  expect(projects).toEqual({ projects: [{ projectId: box.targetID, title: "Target" }] });
  expect(box.approve).not.toHaveBeenCalled();
  const target = { projectId: box.targetID };
  const create = box.event("schedule_task", { ...target, prompt: "Review docs", schedule: { type: "interval", everyMs: 60_000 } });
  const saved = await box.service.handleTool(create);
  expect(box.approve).toHaveBeenCalledWith(box.parentID, box.turnID, create.requestID, expect.any(String),
    expect.stringContaining("Target"), "schedule_task", expect.any(AbortSignal));
  expect(saved).toMatchObject({ ...target, boundThreadId: null });
  expect(await box.service.handleTool(box.event("list_scheduled_tasks", target))).toEqual({ tasks: [saved] });

  box.at(61);
  await box.service.advance();
  await vi.waitFor(() => expect(box.workspace().automationTasks?.[0]?.lastRunStatus).toBe("succeeded"));
  expect(locate(box.workspace(), box.sendCalls[0]!.threadID).project.id).toBe(box.targetID);
  expect(box.workspace().selectedProject).toBe(box.projectID);
  expect(box.workspace().projects[0]?.kind).toBe("scratch");
});

test("scheduling from scratch requires an explicit registered project and cannot bind to the caller", async () => {
  const box = scratchFixture();
  const schedule = (args: object) => box.service.handleTool(box.event("schedule_task", {
    prompt: "Review docs", schedule: { type: "interval", everyMs: 60_000 }, ...args,
  }));
  await expect(schedule({})).rejects.toThrow("projectId");
  for (const projectId of [box.projectID, box.detachedID, newID()]) {
    await expect(schedule({ projectId })).rejects.toThrow("registered project");
  }
  await expect(schedule({ projectId: box.targetID, bindToCurrentThread: true })).rejects.toThrow("different project");
  expect(box.approve).not.toHaveBeenCalled();
  expect(box.workspace().automationTasks).toBeUndefined();
});

test("a scratch thread must choose the project even when it knows the task ID", async () => {
  const box = scratchFixture();
  const task = await box.save({ projectID: box.targetID });
  const id = { scheduledTaskId: task.id };
  for (const name of ["list_scheduled_tasks", "schedule_task", "delete_scheduled_task"]) {
    await expect(box.service.handleTool(box.event(name, id))).rejects.toThrow("projectId");
  }
  expect(box.approve).not.toHaveBeenCalled();
  const target = { ...id, projectId: box.targetID };
  await box.service.handleTool(box.event("schedule_task", { ...target, enabled: false }));
  expect(box.workspace().automationTasks?.[0]?.enabled).toBe(false);
  box.approve.mockResolvedValueOnce(false);
  await expect(box.service.handleTool(box.event("delete_scheduled_task", target))).rejects.toThrow("not approved");
  expect(box.workspace().automationTasks).toHaveLength(1);
});

test("moving a schedule to another project rejects binding to the caller's checkout", async () => {
  const box = fixture();
  const other = newID();
  box.edit((workspace) => { workspace.projects.push({ id: other, path: "/other-fiction", title: "Other", conversations: [] }); });
  box.start();
  const args = { projectId: other, prompt: "Inspect the other project", schedule: { type: "interval", everyMs: 60_000 } };
  const bad = box.event("schedule_task", { ...args, bindToCurrentThread: true });
  await expect(box.service.handleTool(bad)).rejects.toThrow("different project");
  expect(box.approve).not.toHaveBeenCalled();
  const approved = await box.service.handleTool(box.event("schedule_task", args));
  expect(approved).toMatchObject({ projectId: other, boundThreadId: null });
  const list = await box.service.handleTool(box.event("list_scheduled_tasks", {}));
  expect(list).toEqual({ tasks: [] });
  const otherList = await box.service.handleTool(box.event("list_scheduled_tasks", { projectId: other }));
  expect(otherList).toMatchObject({ tasks: [{ scheduledTaskId: approved.scheduledTaskId }] });
});
