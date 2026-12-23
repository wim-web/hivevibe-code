// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceInvoke } from "../commands";
import type { Conversation, Project, Snapshot, ThreadState } from "../domain";
import type { GitInvoke, GitStatus } from "../git/contract";
import { setLanguage } from "../i18n";
import { defaultDeviceSettings } from "../settings/contract";
import { openThreadHeaderMenu, ThreadHeader, type ThreadHeaderProps } from "./ThreadHeader";

const thread: Conversation = { id: "00000000-0000-0000-0000-000000000001", title: "Design follow-up", archived: false };
const parent: Conversation = { id: "00000000-0000-0000-0000-000000000002", title: "Initial design", archived: false };
const child: Conversation = { id: "00000000-0000-0000-0000-000000000003", title: "Review API", archived: false,
  providerSubagent: { parentThreadID: thread.id, nativeID: "native-child", status: "running", model: "gpt-5-mini", provider: "codex" } };
const side = { id: "00000000-0000-0000-0000-000000000004", title: "Alternative approach", draft: "" };
const model = { provider: "codex", model: "gpt-5", endpoint: "", contextWindow: 100 };
const project: Project = { id: "00000000-0000-0000-0000-000000000005", path: "/synthetic/repo", title: "Example", conversations: [thread, parent] };
const idle: ThreadState = { messages: [], phase: "idle" };
const status: GitStatus = {
  isRepo: true, revision: "a".repeat(64), branch: "main", directoryPrefix: "", files: [], refs: [], remotes: [],
  isDefaultRef: true, hasUpstream: false, aheadCount: 0, behindCount: 0, aheadOfDefaultCount: 0, insertions: 0, deletions: 0,
  canCreatePullRequest: false, canPublishRepository: false, canGenerateCommit: false,
};

function fixture(active = thread, state = idle) {
  const workspaceInvoke = vi.fn<WorkspaceInvoke>(async () => ({ type: "done" }));
  const activeProject = { ...project, selectedConversation: active.id, conversations: [active, parent, child] };
  const snapshot: Snapshot = {
    workspace: { projects: [activeProject], selectedProject: activeProject.id, model, confirmThreadArchive: true },
    threads: { [active.id]: state }, revision: 0, deviceSettings: defaultDeviceSettings,
  };
  const bridge: ThreadHeaderProps["bridge"] = {
    workspace: workspaceInvoke,
    git: vi.fn<GitInvoke>(async request => {
      switch (request.action) {
        case "status": return { action: "status", status };
        case "branches": return { action: "branches", choices: { isRepo: true, revision: status.revision, workspaceMode: "local",
          canChangeWorkspace: Boolean(active.isDraft), current: "main", startFromRemote: true, refs: [], worktrees: [] } };
        case "changes": return { action: "changes", files: [], comparisonRevision: status.revision, before: "first", insertions: 2, deletions: 1 };
        default: throw new Error(`Unexpected Git action ${request.action}`);
      }
    }),
    browser: vi.fn<ThreadHeaderProps["bridge"]["browser"]>(async () => ({ type: "servers", servers: [] })),
    tasks: vi.fn<ThreadHeaderProps["bridge"]["tasks"]>(async () => { throw new Error("Unexpected task request"); }),
    provider: vi.fn<ThreadHeaderProps["bridge"]["provider"]>(async () => ({ type: "providerLimits", limits: [] })),
    settings: vi.fn<ThreadHeaderProps["bridge"]["settings"]>(async request => ({ type: "saved", device: request.action === "device"
      ? { ...defaultDeviceSettings, ...request.patch, typography: defaultDeviceSettings.typography } : defaultDeviceSettings })),
    link: vi.fn<ThreadHeaderProps["bridge"]["link"]>(async () => ({ type: "ignored" })),
  };
  return { project: activeProject, thread: active, snapshot, bridge, workspaceInvoke };
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  setLanguage("en");
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function render(element: ReactElement) {
  await act(async () => root.render(element));
}

function button(label: string, scope: ParentNode = document) {
  const found = Array.from(scope.querySelectorAll("button")).find(item =>
    (item.getAttribute("aria-label") || item.textContent?.trim()) === label);
  if (!found) throw new Error(`Could not find button ${label}`);
  return found;
}

async function click(label: string, scope?: ParentNode) {
  await act(async () => button(label, scope).click());
}

async function key(target: EventTarget, key: string, options: KeyboardEventInit = {}) {
  await act(async () => target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options })));
}

async function chooseAction(label: string) {
  await act(async () => openThreadHeaderMenu(thread.id));
  await click(label);
}

async function titleInput(text: string) {
  const field = document.querySelector<HTMLInputElement>(".hvc-thread-title-field")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return field;
}

describe("thread header", () => {
  it("keeps project creation, right panel, terminal, and sidebar controls independently scoped", async () => {
    const data = fixture();
    const onToggleSidebar = vi.fn();
    const onToggleTerminal = vi.fn();
    const onToggleRightPanel = vi.fn();
    const onSurface = vi.fn();
    await render(<ThreadHeader {...data} sidebarCollapsed onToggleSidebar={onToggleSidebar} onToggleTerminal={onToggleTerminal}
      onToggleRightPanel={onToggleRightPanel} onSurface={onSurface} />);
    await click("New thread in Example");
    expect(data.workspaceInvoke).toHaveBeenCalledWith({ action: "new", projectID: project.id });
    await click("Show sidebar");
    await click("Toggle terminal drawer");
    await click("Toggle right panel");
    expect(onToggleSidebar).toHaveBeenCalledOnce();
    expect(onToggleTerminal).toHaveBeenCalledOnce();
    expect(onToggleRightPanel).toHaveBeenCalledOnce();
    await key(button("Toggle right panel"), "ArrowDown");
    await click("Files");
    expect(onSurface).toHaveBeenCalledWith("files");
  });

  it("regenerates from the button next to the title, reports failures and reflects pending work", async () => {
    const state: ThreadState = { ...idle, messages: [{ id: "q", role: "user", text: "Investigate the API" }] };
    const data = fixture(thread, state);
    const label = "Regenerate thread title";
    await render(<ThreadHeader {...data} />);
    expect(button("Thread actions for Design follow-up").nextElementSibling).toBe(button(label));
    expect(button(label).textContent).toContain(label);
    data.workspaceInvoke.mockRejectedValueOnce(new Error("Model unavailable"));
    await click(label);
    expect(data.workspaceInvoke).toHaveBeenCalledExactlyOnceWith({ action: "regenerateTitle", threadID: thread.id });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Model unavailable");
    expect(container.querySelector(".hvc-thread-title-trigger")?.getAttribute("aria-expanded")).toBe("false");
    await render(<ThreadHeader {...fixture(thread, { ...state, titleGeneration: { messageID: "q" } })} />);
    expect(button(label).disabled).toBe(true);
    expect(button(label).getAttribute("aria-busy")).toBe("true");
    expect(button(label).textContent).toContain("Regenerating…");
    expect(button(label).querySelector('[role="status"]')).not.toBeNull();
    await render(<ThreadHeader {...data} />);
    expect(button(label).disabled).toBe(false);
    await chooseAction("Rename thread");
    expect(container.querySelector(`[aria-label="${label}"]`)).toBeNull();
  });

  it("has no regeneration action on drafts or read-only threads and waits for user text", async () => {
    for (const active of [{ ...thread, isDraft: true }, child, { ...thread, archived: true }, { ...thread, location: { codexCloud: {} } }]) {
      await render(<ThreadHeader {...fixture(active)} />);
      expect(container.querySelector('[aria-label="Regenerate thread title"]')).toBeNull();
    }
    await render(<ThreadHeader {...fixture()} />);
    expect(button("Regenerate thread title").disabled).toBe(true);
  });

  it("cancels inline rename, respects composition, and retries a failed rename", async () => {
    const data = fixture();
    await render(<ThreadHeader {...data} />);
    await chooseAction("Rename thread");
    await key(await titleInput("Discard this"), "Escape");
    expect(data.workspaceInvoke).not.toHaveBeenCalled();
    await chooseAction("Rename thread");
    const field = await titleInput("  API follow-up  ");
    await key(field, "Enter", { isComposing: true });
    expect(data.workspaceInvoke).not.toHaveBeenCalled();
    data.workspaceInvoke.mockRejectedValueOnce(new Error("Try again"));
    await key(field, "Enter");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Try again");
    expect(field.value).toBe("  API follow-up  ");
    await key(field, "Enter");
    expect(data.workspaceInvoke).toHaveBeenLastCalledWith({ action: "rename", threadID: thread.id, title: "API follow-up" });
    expect(document.querySelector(".hvc-thread-title-field")).toBeNull();
  });

  it("pins, copies thread metadata, and waits for archive confirmation", async () => {
    const data = fixture();
    await render(<ThreadHeader {...data} />);
    await chooseAction("Pin thread");
    expect(data.workspaceInvoke).toHaveBeenCalledWith({ action: "row", threadID: thread.id, operation: "pin" });
    for (const [label, field] of [["Path", "path"], ["Branch", "branch"], ["Thread ID", "id"]] as const) {
      await chooseAction("Copy");
      await click(label);
      expect(data.bridge.link).toHaveBeenLastCalledWith({ action: "copyThreadField", threadID: thread.id, field });
    }
    await chooseAction("Copy");
    await click("Thread");
    expect(data.bridge.link).toHaveBeenLastCalledWith({ action: "copyThread", threadID: thread.id });
    await chooseAction("Archive thread");
    expect(data.workspaceInvoke).not.toHaveBeenCalledWith(expect.objectContaining({ action: "archive" }));
    await click("Cancel");
    await chooseAction("Archive thread");
    await click("Archive thread");
    expect(data.workspaceInvoke).toHaveBeenLastCalledWith({ action: "archive", threadID: thread.id, archived: true });
  });

  it("blocks merge back until the fork has a completed reply", async () => {
    const fork = { ...thread, forkOrigin: { threadID: parent.id, messageID: "base" } };
    const data = fixture(fork, { ...idle, messages: [{ id: "base", text: "Base", role: "assistant" }] });
    await render(<ThreadHeader {...data} />);
    await chooseAction("Lineage");
    expect(button("Merge back to Initial design").disabled).toBe(true);
    await click("Open parent: Initial design");
    expect(data.workspaceInvoke).toHaveBeenLastCalledWith({ action: "select", threadID: parent.id });
    await render(<ThreadHeader {...data} snapshot={{ ...data.snapshot, threads: { [thread.id]: { ...idle,
      messages: [{ id: "base", text: "Base", role: "assistant" }, { id: "reply", text: "Updated", role: "assistant" }],
    } } }} />);
    await chooseAction("Lineage");
    await click("Merge back to Initial design");
    expect(data.workspaceInvoke).toHaveBeenLastCalledWith({ action: "mergeBack", threadID: thread.id });
  });

  it("lets an unsent draft open project settings and disables the terminal during worktree setup", async () => {
    const draft = { ...thread, title: "New thread", isDraft: true, location: { newWorktree: { branch: "topic", base: "main" } } };
    const data = fixture(draft);
    const onOpenSettings = vi.fn();
    setLanguage("ja");
    await render(<ThreadHeader {...data} onOpenSettings={onOpenSettings} onToggleTerminal={() => {}} />);
    expect(container.querySelector("h2")?.textContent).toBe("新しいスレッド");
    expect(button("ターミナルドロワーを開閉").disabled).toBe(true);
    await chooseAction("プロジェクト設定");
    expect(onOpenSettings).toHaveBeenCalledWith("project", project.id);
    expect(data.workspaceInvoke).not.toHaveBeenCalled();
  });
});

describe("thread details", () => {
  it("refreshes the changes summary after a turn even when HEAD stays the same", async () => {
    const data = fixture();
    const git = vi.mocked(data.bridge.git);
    const show = (state: ThreadState, lastActiveAt: number) => render(<ThreadHeader {...data} detailsOpen
      thread={{ ...thread, lastActiveAt }} snapshot={{ ...data.snapshot, threads: { [thread.id]: state } }} />);
    await show(idle, 1);
    git.mockClear();
    await show({ ...idle, phase: "starting", turnID: "first" }, 1);
    await show({ ...idle, phase: "running", turnID: "first" }, 2);
    expect(git).not.toHaveBeenCalled();
    await show({ ...idle, lastFinishedTurnID: "first" }, 2);
    expect(git.mock.calls.filter(([request]) => request.action === "changes")).toHaveLength(1);
  });

  it("shows the scoped model, context, linked items, subagents, side chats and disconnect action", async () => {
    const link = { reference: "https://github.com/example/repo/pull/5", title: "Improve output" };
    const data = fixture({ ...thread, linkedPullRequests: [link], sideChats: [{ ...side, model, hasStarted: true }] }, { ...idle,
      sessionReady: true, contextUsage: { usedTokens: 82, maxTokens: 100, autoCompactThreshold: 90 },
    });
    data.snapshot.deviceSettings = { ...defaultDeviceSettings, threadDetailsHiddenItems: "+context" };
    const onOpenLinkedItem = vi.fn();
    const onOpenSideChat = vi.fn();
    const onOpenChildThread = vi.fn();
    await render(<ThreadHeader {...data} detailsOpen machine="Build workstation" onOpenLinkedItem={onOpenLinkedItem}
      onOpenSideChat={onOpenSideChat} onOpenChildThread={onOpenChildThread} />);
    const dialog = document.querySelector('[role="dialog"][aria-label="Thread details"]')!;
    expect(dialog.textContent).toContain("Build workstation");
    expect(dialog.textContent).toContain("gpt-5");
    expect(dialog.textContent).toContain("82%");
    await click("#5 · Improve output", dialog);
    expect(onOpenLinkedItem).toHaveBeenCalledWith(link);
    await click("Open side chat: Alternative approach", dialog);
    expect(onOpenSideChat).toHaveBeenCalledWith(side.id);
    await click("Open subagent: Review API", dialog);
    expect(onOpenChildThread).toHaveBeenCalledWith(child.id, false);
    await click("Disconnect agent session", dialog);
    expect(data.workspaceInvoke).toHaveBeenLastCalledWith({ action: "disconnect", threadID: thread.id });
  });

  it("persists an editor preference before opening the scoped checkout and dismisses with Escape", async () => {
    const data = fixture();
    const editors = [{ id: "zed", label: "Zed" }, { id: "file-manager", label: "Finder" }];
    await render(<ThreadHeader {...data} editors={editors} />);
    await click("Toggle thread details panel");
    await click("Choose editor");
    await click("Finder");
    expect(data.bridge.settings).toHaveBeenCalledWith({ action: "device", patch: { preferredEditor: "file-manager" } });
    expect(data.workspaceInvoke).not.toHaveBeenCalled();
    await click("Open in Finder");
    expect(data.workspaceInvoke).toHaveBeenCalledWith({ action: "openFolder", threadID: thread.id, editor: "file-manager" });
    await key(document.activeElement!, "Escape");
    expect(document.querySelector('[role="dialog"][aria-label="Thread details"]')).toBeNull();
    expect(document.activeElement).toBe(button("Toggle thread details panel"));
  });

  it("closes the nested branch picker first and dismisses details when a right panel surface opens", async () => {
    const data = fixture();
    const onSurface = vi.fn();
    await render(<ThreadHeader {...data} onSurface={onSurface} />);
    await click("Toggle thread details panel");
    await click("Branch: main");
    const search = document.querySelector<HTMLInputElement>('[aria-label="Search refs"]')!;
    expect(search).not.toBeNull();
    await key(search, "Escape");
    expect(document.querySelector('[aria-label="Search refs"]')).toBeNull();
    const details = document.querySelector('[role="dialog"][aria-label="Thread details"]')!;
    expect(details).not.toBeNull();
    const changes = [...details.querySelectorAll("button")].find(item => item.textContent?.startsWith("Changes"));
    expect(changes?.textContent).toContain("+2");
    await act(async () => changes!.click());
    expect(onSurface).toHaveBeenCalledWith("changes");
    expect(document.querySelector('[role="dialog"][aria-label="Thread details"]')).toBeNull();
  });

  it("persists section visibility when opened by keyboard", async () => {
    const data = fixture(thread, { ...idle, contextUsage: { usedTokens: 20, maxTokens: 100 } });
    await render(<ThreadHeader {...data} />);
    await click("Toggle thread details panel");
    await key(button("Open in File manager"), "F10", { shiftKey: true });
    const context = Array.from(document.querySelectorAll("label")).find(item => item.textContent === "Context window");
    expect(context).toBeDefined();
    await act(async () => context!.querySelector("input")!.click());
    expect(data.bridge.settings).toHaveBeenCalledWith({ action: "device", patch: { threadDetailsHiddenItems: "+context" } });
    expect(document.querySelector('section[aria-label="Context window"]')?.textContent).toContain("20%");
  });

  it("opens task output with a task ID and stops background work", async () => {
    const outputFile = "/synthetic/private/build.output";
    const data = fixture(thread, { ...idle, backgroundTasks: [{ id: "build-1", kind: "command", label: "Build", command: "npm run build", outputFile }] });
    data.workspaceInvoke.mockImplementation(async request => request.action === "backgroundOutput"
      ? { type: "output", text: "Completed 3 steps" } : { type: "done" });
    await render(<ThreadHeader {...data} detailsOpen />);
    await click("Show background work details");
    const dialog = document.querySelector('[role="dialog"].hvc-chat-dialog')!;
    expect(dialog.textContent).toContain("Completed 3 steps");
    expect(dialog.textContent).toContain("npm run build");
    expect(dialog.textContent).not.toContain(outputFile);
    expect(data.workspaceInvoke).toHaveBeenCalledWith({ action: "backgroundOutput", threadID: thread.id, taskID: "build-1" });
    await click("Stop background work", dialog);
    expect(data.workspaceInvoke).toHaveBeenCalledWith({ action: "stopBackground", threadID: thread.id });
  });
});
