// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { type Snapshot } from "../domain";
import type { ProviderInvoke } from "../providers/contract";
import { setLanguage } from "../i18n";
import type { AutomationTask, DelegatedTask, TaskRequest } from "./contract";
import SettingsTasks, { DelegatedChildren, ThreadTasks, type TaskInvoke } from "./Tasks";

let host: HTMLDivElement;
let root: Root;
const projectID = "00000000-0000-4000-8000-000000000001";
const threadID = "00000000-0000-4000-8000-000000000002";
const childID = "00000000-0000-4000-8000-000000000003";
const taskID = "00000000-0000-4000-8000-000000000004";
const runID = "00000000-0000-4000-8000-000000000005";
const model = { provider: "codex", model: "fixture", endpoint: "", contextWindow: 8192 };
const task: AutomationTask = {
  id: taskID, title: "Daily check", prompt: "Check fixture", fixPrompt: "Apply trusted fix", projectID,
  threadMode: "continue", threadID, enabled: true, trigger: { interval: { seconds: 900 } },
  lastThreadID: threadID, lastRunStatus: "succeeded",
  runs: [{ id: runID, threadID, startedAt: 650_000_000, status: "succeeded" }],
};
const child: DelegatedTask = {
  id: "00000000-0000-4000-8000-000000000006", projectID, parentThreadID: threadID,
  parentMessageID: "message-fixture", childThreadID: childID, title: "Check fixture", status: "running",
  model, permission: "supervised", isolation: "worktree", createdAt: 650_000_000,
};
const snapshot: Snapshot = {
  revision: 0, threads: {},
  workspace: {
    automationTasks: [task], delegatedTasks: [child], model,
    projects: [{ id: projectID, path: "/fixture", title: "Fixture", conversations: [
      { id: threadID, title: "Investigation", archived: false, automationRun: {
        id: runID, taskID, prompt: task.prompt, fixPrompt: task.fixPrompt, stage: { waitingForApproval: {} },
      } },
      { id: childID, title: "Child", archived: false },
    ] }],
  },
};
const provider = vi.fn<ProviderInvoke>(async request => request.type === "providers" ? {
  type: "providers", list: { checkedAt: 1, addable: [], entries: [{
    id: "codex", name: "Codex", kind: "agentCLI", enabled: true, status: "ready", signedIn: true,
    preferences: {}, profiles: [model], defaultModel: "fixture", models: [
      { id: "fixture", name: "Fixture" },
      { id: "second", name: "Second", efforts: ["low", "high"], options: [{ type: "boolean", id: "fastMode", label: "Fast" }] },
    ],
  }] },
} : { type: "ok" });

const makeInvoker = () => {
  return vi.fn<TaskInvoke>(async (request) => {
    if (request.kind === "errors") return { kind: "errors", errors: {} };
    return { kind: "ok" };
  });
};

function findButton(label: string) {
  const button = [...document.querySelectorAll("button")].find((element) =>
    element.getAttribute("aria-label") === label || element.textContent?.trim() === label);
  if (!button) throw new Error(`Missing button ${label}`);
  return button;
}

async function click(button: Element) {
  await act(async () => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

const expectRequest = (invoke: ReturnType<typeof makeInvoker>, request: TaskRequest) =>
  expect(invoke).toHaveBeenCalledWith(request);

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  setLanguage("en");
  provider.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

test("settings opens task details, shows its history and sends explicit actions", async () => {
  const invoke = makeInvoker();
  const openThread = vi.fn();
  await act(async () => root.render(<SettingsTasks provider={provider} snapshot={snapshot} invoke={invoke} openThread={openThread}/>));
  expect(host.textContent).toContain("Every 15 min");
  await click(findButton("Pause Daily check"));
  expectRequest(invoke, { kind: "enable", taskID, enabled: false });
  await click(host.querySelector("button.tasks-entry")!);
  expect(host.textContent).toContain("Run history");
  expect(host.textContent).toContain("Apply trusted fix");
  const history = host.querySelector(".tasks-history")!;
  expect(history.textContent).toContain("Investigation");
  expect(history.querySelector('[data-slot="badge"]')?.textContent).toBe("Succeeded");
  await click(findButton("Run now"));
  expectRequest(invoke, { kind: "run", taskID });
  await click(host.querySelector(".tasks-section button.tasks-entry")!);
  expect(openThread).toHaveBeenCalledWith(threadID);
  await click(findButton("Delete task"));
  expect(host.textContent).toContain("Delete this scheduled task?");
  expect(invoke).not.toHaveBeenCalledWith({ kind: "delete", taskID });
  await click(findButton("Delete"));
  expectRequest(invoke, { kind: "delete", taskID });
});

test("task details stage model changes locally, including reasoning, options and returning to the project default", async () => {
  const invoke = makeInvoker();
  const data = { ...snapshot, workspace: { ...snapshot.workspace, automationTasks: [{ ...task, modelSelection: model }] } };
  await act(async () => root.render(<SettingsTasks provider={provider} snapshot={data} invoke={invoke} openThread={vi.fn()} taskID={taskID}/>));
  const chip = host.querySelector(".provider-model-chip")!;
  await click(chip);
  await click(document.querySelector('[role="option"][title="second"]')!);
  await click(findButton("High"));
  await click(document.querySelector('[role="switch"][aria-label="Fast"]')!);
  await click(chip);
  expect(chip.textContent).toContain("Second");
  expect(invoke).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "save" }));
  await click(findButton("Save model"));
  expect(invoke).toHaveBeenCalledWith({ kind: "save", draft: expect.objectContaining({
    id: taskID, modelSelection: expect.objectContaining({ model: "second", thinkingLevel: "high", options: { fastMode: true } }),
  }) });
  await click(chip);
  await click(findButton("Use project model"));
  await click(chip);
  expect(host.textContent).toContain("Project default");
  await click(findButton("Save model"));
  expect(invoke).toHaveBeenLastCalledWith({ kind: "save", draft: expect.objectContaining({ id: taskID, modelSelection: undefined }) });
  expect(provider.mock.calls.every(([request]) => request.type === "providers")).toBe(true);
});

test("a task with no history shows an empty state and cancelling a model change restores the inherited model", async () => {
  const invoke = makeInvoker();
  const data = { ...snapshot, workspace: { ...snapshot.workspace, automationTasks: [{ ...task, runs: [] }] } };
  await act(async () => root.render(<SettingsTasks provider={provider} snapshot={data} invoke={invoke} openThread={vi.fn()} taskID={taskID}/>));
  expect(host.querySelector(".tasks-history")?.textContent).toBe("No runs yet");
  const chip = host.querySelector(".provider-model-chip")!;
  await click(chip);
  await click(document.querySelector('[role="option"][title="second"]')!);
  await click(chip);
  await click(findButton("Cancel"));
  expect(chip.textContent).toBe("Fixture");
  expect(host.textContent).toContain("Project default");
  expect(invoke).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "save" }));
});

test("closing a task editor removes the dialog and leaves its detail page usable", async () => {
  const invoke = makeInvoker();
  const select = vi.fn();
  await act(async () => root.render(<SettingsTasks provider={provider} snapshot={snapshot} invoke={invoke} openThread={vi.fn()}
    taskID={taskID} navigation={{ select }}/>));
  await click(findButton("Edit task"));
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.querySelector<HTMLInputElement>('input[id$="-title"]')?.value).toBe("Daily check");
  await click(findButton("Cancel"));
  expect(dialog.isConnected).toBe(false);
  expect(host.textContent).toContain("Run history");
  await click(findButton("Scheduled tasks"));
  expect(select).toHaveBeenCalledWith(undefined);
  expect(invoke).not.toHaveBeenCalledWith(expect.objectContaining({kind: "save"}));
});

test("thread automation approvals and delegated card actions are scoped to the correct task", async () => {
  const invoke = makeInvoker();
  const openThread = vi.fn();
  const openScheduledTask = vi.fn();
  await act(async () => root.render(<ThreadTasks snapshot={snapshot} threadID={threadID}
    invoke={invoke} openThread={openThread} openScheduledTask={openScheduledTask}/>));
  await click(findButton("Approve"));
  expectRequest(invoke, { kind: "decideFix", threadID, runID, approved: true });
  await click(findButton("Open automation"));
  expect(openScheduledTask).toHaveBeenCalledWith(taskID);
  await click(findButton("Open child thread"));
  expect(openThread).toHaveBeenCalledWith(childID);
  await click(findButton("Stop subagent"));
  expectRequest(invoke, { kind: "cancelChild", threadID, taskID: child.id });
});

test("timeline children appear under their original parent message", async () => {
  const invoke = makeInvoker();
  const common = { snapshot, threadID, invoke, openThread: vi.fn(), all: false };
  await act(async () => root.render(<DelegatedChildren {...common} parentMessageID="different"/>));
  expect(host.querySelector("details")).toBeNull();
  await act(async () => root.render(<DelegatedChildren {...common} parentMessageID="message-fixture"/>));
  expect(host.querySelector("details")?.textContent).toContain("Check fixture");
});

test("the sidebar schedule offers one create action and explains when a project is required", async () => {
  const invoke = makeInvoker();
  const render = (projects: Snapshot["workspace"]["projects"]) => {
    const empty = { ...snapshot, workspace: { ...snapshot.workspace, projects, automationTasks: [] } };
    return act(async () => root.render(<SettingsTasks provider={provider} snapshot={empty} invoke={invoke} openThread={vi.fn()} navigation={{ select: vi.fn() }}/>));
  };
  await render([]);
  expect(host.textContent).toContain("Add a project");
  expect(findButton("New task").disabled).toBe(true);
  await render(snapshot.workspace.projects);
  expect(host.querySelectorAll('[data-testid="scheduled-tasks-new"]')).toHaveLength(1);
  await click(findButton("New task"));
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
});

test("the sidebar schedule distinguishes the next run from a paused task", async () => {
  const scheduled = { ...task, nextRunAt: 650_000_000 };
  const paused = { ...scheduled, id: childID, title: "Paused check", enabled: false };
  const data = { ...snapshot, workspace: { ...snapshot.workspace, automationTasks: [scheduled, paused] } };
  await act(async () => root.render(<SettingsTasks provider={provider} snapshot={data} invoke={makeInvoker()} openThread={vi.fn()} navigation={{ select: vi.fn() }}/>));
  const times = host.querySelectorAll(".tasks-timing");
  expect(times[0]?.textContent).toMatch(/^Next run /);
  expect(times[1]?.textContent).toBe("Paused");
});

test("the empty schedule and editor expose Japanese labels", async () => {
  setLanguage("ja");
  const invoke = makeInvoker();
  const empty = { ...snapshot, workspace: { ...snapshot.workspace, automationTasks: [] } };
  await act(async () => root.render(<SettingsTasks provider={provider} snapshot={empty} invoke={invoke} openThread={vi.fn()}/>));
  expect(host.textContent).toContain("まだスケジュールタスクはありません");
  await click(findButton("新しいタスク"));
  const modal = document.querySelector('[role="dialog"]')!;
  expect(modal.textContent).toContain("名前");
  expect(modal.textContent).toContain("承認後の修正プロンプト");
  expect(findButton("タスクを作成").disabled).toBe(true);
});

test("the task editor sends the selected destination with the entered prompt", async () => {
  const invoke = makeInvoker();
  await act(async () => root.render(<SettingsTasks provider={provider} snapshot={snapshot} invoke={invoke} openThread={vi.fn()}/>));
  await click(findButton("New task"));
  const chip = document.querySelector('[role="dialog"] .provider-model-chip')!;
  await click(chip);
  await click(document.querySelector('[role="option"][title="second"]')!);
  await click(chip);
  expect(invoke).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "save" }));
  const prompt = document.querySelector<HTMLTextAreaElement>(".tasks-schedule textarea")!;
  expect(prompt).not.toBeUndefined();
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    setValue.call(prompt, "Review fixture changes");
    prompt!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(findButton("Create task").disabled).toBe(false);
  await click(findButton("Create task"));
  expect(invoke).toHaveBeenCalledWith({
    kind: "save", draft: expect.objectContaining({
      projectID, prompt: "Review fixture changes", modelSelection: expect.objectContaining({ model: "second" }),
      trigger: { fixedTime: { hour: 9, minute: 0, weekdays: [], timeZone: expect.any(String) } },
    }),
  });
});
