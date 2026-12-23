// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceInvoke } from "../commands";
import { Chat } from "../chat/Chat";
import { MessageQuotes, QuoteButton } from "../chat/MessageQuote";
import { now, type Conversation, type Project, type Snapshot } from "../domain";
import { githubRef, type GithubDetail } from "../github/contract";
import { paneDragType } from "../panes";
import { pullRequestSnapshot } from "../github/checks";
import { setLanguage } from "../i18n";
import { defaultDeviceSettings } from "../settings/contract";
import { adjacentSidebarRow, Sidebar, visibleSidebarRows, type SidebarProps } from "./Sidebar";
import { pullRequestBadge, sidebarLayout, startSidebarThread, threadRowState } from "./model";
import { customSnoozeDate, customSnoozeDuration } from "./SnoozeDialog";

const id = (n: number) => `6ED6765A-C910-4193-83B8-${n.toString(16).toUpperCase().padStart(12, "0")}`;
const alpha = id(1), beta = id(2), a = id(10), b = id(20), pin = id(21), settled = id(23), snoozed = id(24), draft = id(25);
const thread = (id: string, title: string, fields?: Partial<Conversation>): Conversation => ({ id, title, archived: false, ...fields });
const project = (id: string, title: string, conversations: Conversation[], fields?: Partial<Project>): Project =>
  ({ id, title, path: `/test/${title}`, conversations, ...fields });
const done = { type: "done" } as const;
const clock = now();
function fixture(): Snapshot {
  return {
    workspace: { model: { model: "stub", provider: "codex", endpoint: "", contextWindow: 1024 }, selectedProject: alpha,
      projects: [
        project(alpha, "Alpha", [thread(a, "Implement parser", { lastActiveAt: clock - 7200 })], { selectedConversation: a }),
        project(beta, "Beta", [thread(b, "Update docs", { lastActiveAt: clock - 360 }), thread(pin, "Pinned build", { shelf: "pinned" }),
          thread(settled, "Finished task", { shelf: "settled" }), thread(snoozed, "Later task", { snoozedUntil: clock + 300 })]),
      ],
    },
    threads: {}, revision: 1, deviceSettings: structuredClone(defaultDeviceSettings),
  };
}

function attributes(snapshot: Snapshot, invoke = vi.fn<WorkspaceInvoke>(async () => done)): SidebarProps {
  return { appName: "HiveVibe Code", snapshot, invoke, openSettings: vi.fn(), addProject: vi.fn(), openLinkedItems: vi.fn(),
    commandPalette: vi.fn(), toggleSidebar: vi.fn(), toggleScheduledTasks: vi.fn() };
}
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  setLanguage("en");
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});
async function render(node: ReactNode) { await act(async () => root.render(node)); }
function element<T extends HTMLElement>(selector: string) {
  const found = document.querySelector<T>(selector);
  if (!found) throw new Error(`Missing ${selector}`);
  return found;
}
function button(label: string, where = "button") {
  const found = [...document.querySelectorAll<HTMLButtonElement>(where)].find(el =>
    el.getAttribute("aria-label") === label || el.textContent?.trim() === label);
  if (!found) throw new Error(`Missing button '${label}'`);
  return found;
}
const testID = (name: string) => element<HTMLButtonElement>(`[data-testid="${name}"]`);
async function useClick(el: HTMLElement, options: MouseEventInit = {}) {
  await act(async () => el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, ...options })));
}
async function key(el: HTMLElement, key: string, init: KeyboardEventInit = {}) {
  await act(async () => el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })));
}
async function change(el: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function context(el: HTMLElement) {
  await act(async () => el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 30, clientY: 85 })));
}
async function submit(form: HTMLFormElement) {
  await act(async () => form.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true })));
}

it("keeps the current draft listing frozen until it is sent, with the same order for navigation", async () => {
  const snapshot = fixture();
  snapshot.workspace.projects[0]!.conversations.unshift(thread(draft, "New thread", { isDraft: true, composerText: "Current edit" }));
  snapshot.workspace.projects[0]!.selectedConversation = draft;
  snapshot.draftListing = { id: draft, title: "Title when opened", listed: false };
  const props = attributes(snapshot);
  await render(<Sidebar {...props} />);
  expect(document.querySelector(`[data-thread-row="${draft}"]`)).toBeNull();
  expect(adjacentSidebarRow(snapshot, "next")?.thread.id).toBe(pin);
  const submitting = structuredClone(snapshot);
  submitting.workspace.projects[0]!.conversations[0]!.composerSubmission = { id: id(80) };
  await render(<Sidebar {...props} snapshot={submitting} />);
  expect(testID(`thread-${draft}`)).toBeDefined();
  expect(adjacentSidebarRow(submitting, "next")?.thread.id).toBe(pin);
  await render(<Sidebar {...props} />);
  expect(document.querySelector(`[data-thread-row="${draft}"]`)).toBeNull();
  snapshot.draftListing = { ...snapshot.draftListing, listed: true };
  snapshot.revision++;
  await render(<Sidebar {...props} snapshot={{ ...snapshot }} />);
  expect(testID(`thread-${draft}`).getAttribute("aria-label")).toBe("Title when opened");
  expect(adjacentSidebarRow(snapshot, 2)?.thread.id).toBe(pin);
  const next = structuredClone(snapshot);
  next.workspace.projects[0]!.conversations[0]!.isDraft = false;
  next.workspace.projects[0]!.conversations[0]!.title = "Sent title";
  next.draftListing = undefined;
  await render(<Sidebar {...props} snapshot={next} />);
  expect(testID(`thread-${draft}`).getAttribute("aria-label")).toBe("Sent title");
});

it("edits all projects from the timer toolbar, keeping hidden folders and pin boundaries", async () => {
  const snapshot = fixture();
  snapshot.deviceSettings!.groupThreadsByProject = true;
  snapshot.workspace.projects.push(project(id(80), "Hidden app", []),
    project(id(81), "One", [], { pinned: true }), project(id(82), "Two", [], { pinned: true }));
  const props = attributes(snapshot);
  await render(<Sidebar {...props} />);
  const edit = testID("sidebar-reorder-projects");
  const order = () => Array.from(container.querySelectorAll<HTMLElement>("[data-project-order]"), el => el.dataset.projectOrder);
  expect(testID("sidebar-scheduled-tasks").nextElementSibling).toBe(edit);
  await useClick(edit);
  expect(order()).toEqual([id(81), id(82), alpha, beta, id(80)]);
  expect(element(`[data-project-order="${id(80)}"]`).textContent).toContain("Hidden");
  expect(button("Move Two down").disabled).toBe(true);
  expect(button("Move Alpha up").disabled).toBe(true);
  await useClick(button("Move Two up"));
  await useClick(button("Move Hidden app up"));
  expect(order()).toEqual([id(82), id(81), alpha, id(80), beta]);
  await useClick(button("Reset changes"));
  expect(order()).toEqual([id(81), id(82), alpha, beta, id(80)]);
  await useClick(button("Move Two up"));
  await useClick(button("Cancel"));
  expect(props.invoke).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(edit);
  await useClick(edit);
  await key(button("Move Alpha down"), "ArrowDown");
  await useClick(button("Move Hidden app up"));
  await useClick(button("Done"));
  expect(props.invoke).toHaveBeenCalledExactlyOnceWith({ action: "reorderProjects", projectIDs: [id(81), id(82), beta, id(80), alpha] });
  expect(order()).toEqual([]);

  snapshot.workspace.projectOrder = [id(81), id(82), beta, id(80), alpha];
  const folders = () => sidebarLayout(snapshot).folders.map(f => f.project.id);
  expect(folders()).toEqual([id(81), id(82), beta, alpha]);
  snapshot.workspace.projects[2]!.conversations.push(thread(id(83), "Back"));
  expect(folders()).toEqual(snapshot.workspace.projectOrder);
});

it("commits a drag only on drop and lets the user retry a failed save", async () => {
  const invoke = vi.fn<WorkspaceInvoke>(async () => done).mockRejectedValueOnce(new Error("Save failed"));
  await render(<Sidebar {...attributes(fixture(), invoke)} />);
  await useClick(testID("sidebar-reorder-projects"));
  const transfer = { setData: vi.fn(), types: ["application/x-hvc-project"], dropEffect: "", effectAllowed: "" };
  async function drag(el: Element, type: string) {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientY: 12 });
    Object.defineProperty(event, "dataTransfer", { value: transfer });
    await act(async () => { el.dispatchEvent(event); });
  }
  const grip = element(`[data-project-order="${alpha}"] .hvc-project-grip`);
  const target = element(`[data-project-order="${beta}"]`);
  await drag(grip, "dragstart");
  await drag(target, "dragover");
  await drag(grip, "dragend");
  expect(button("Reset changes").disabled).toBe(true);
  await drag(grip, "dragstart");
  await drag(target, "drop");
  expect(invoke).not.toHaveBeenCalled();
  await useClick(button("Done"));
  expect(element('[role="alert"]').textContent).toContain("Save failed");
  await useClick(button("Done"));
  expect(invoke).toHaveBeenLastCalledWith({ action: "reorderProjects", projectIDs: [beta, alpha] });
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

it("carries out keyboard project filtering, leaves the thread open, and restores the filter button focus", async () => {
  const props = attributes(fixture());
  await render(<Sidebar {...props} />);
  await useClick(testID("thread-filters"));
  const search = element<HTMLInputElement>("[role='combobox']");
  expect(document.activeElement).toBe(search);
  await change(search, "unknown");
  expect(document.body.textContent).toContain("No matching projects.");
  await key(search, "Enter");
  expect(props.invoke).not.toHaveBeenCalled();
  await change(search, "ＢＥＴＡ");
  await key(search, "P", { code: "KeyP", metaKey: true, shiftKey: true });
  expect(props.invoke).toHaveBeenLastCalledWith({ action: "project", projectID: beta, operation: "pin" });
  await key(search, "Enter", { shiftKey: true });
  expect(props.invoke).toHaveBeenLastCalledWith({ action: "scope", projectIDs: [beta] });
  expect(document.querySelector("[role='combobox']")).toBe(search);
  await key(search, "Enter");
  expect(document.querySelector("[role='combobox']")).toBeNull();
  expect(document.activeElement).toBe(testID("thread-filters"));
  expect(testID(`thread-${a}`).getAttribute("aria-current")).toBe("true");
});

it("keeps Add project available from the project picker", async () => {
  const props = attributes(fixture());
  await render(<Sidebar {...props} />);
  await useClick(testID("thread-filters"));
  await useClick(testID("project-filter-add"));
  expect(props.addProject).toHaveBeenCalledOnce();
  expect(document.querySelector("[role='combobox']")).toBeNull();
});

it("offers group creation before the project list and can save a multi-project filter", async () => {
  const snapshot = fixture();
  const invoke = vi.fn<WorkspaceInvoke>(async request => request.action === "group" ? { ...done, groupID: id(90) } : done);
  const props = attributes(snapshot, invoke);
  await render(<Sidebar {...props} />);
  const filter = testID("thread-filters");
  expect(filter.querySelector(".lucide-list-filter")).not.toBeNull();
  await useClick(filter);
  const search = element<HTMLInputElement>("[role=combobox]");
  const choices = () => [...document.querySelectorAll<HTMLElement>("[data-option]")].map(row => row.dataset.option);
  expect(choices().slice(0, 4)).toEqual(["all", "new", alpha, beta]);
  await key(search, "ArrowDown");
  await key(search, "Enter", { shiftKey: true });
  expect(invoke).not.toHaveBeenCalled();
  await key(search, "Escape");
  const next = structuredClone(snapshot);
  for (const project of next.workspace.projects) project.inSidebarScope = true;
  await render(<Sidebar {...props} snapshot={next}/>);
  await useClick(filter);
  expect(testID("project-filter-new").textContent).toContain("Save 2 selected as a group");
  await useClick(testID("project-filter-new"));
  expect(invoke).toHaveBeenLastCalledWith({ action: "group", name: "New group", projectIDs: [alpha, beta], includesScratch: false });
  expect(button("Alpha", "[role=checkbox]").getAttribute("aria-checked")).toBe("true");
  expect(button("Beta", "[role=checkbox]").getAttribute("aria-checked")).toBe("true");
  const name = element<HTMLInputElement>("input[aria-label='Group name']");
  expect(document.activeElement).toBe(name);
  await key(name, "Escape");
  expect(document.activeElement).toBe(element("[role=combobox]"));
  await key(element("[role=combobox]"), "Escape");
  expect(document.activeElement).toBe(filter);
});

it("creates, renames, updates, and deletes project groups through the project picker", async () => {
  const groupID = id(90);
  const invoke = vi.fn<WorkspaceInvoke>(async request => request.action === "group" ? { ...done, groupID } : done);
  const props = attributes(fixture(), invoke);
  await render(<Sidebar {...props} />);
  await useClick(testID("thread-filters"));
  await useClick(testID("project-filter-new"));
  expect(invoke).toHaveBeenLastCalledWith({ action: "group", name: "New group", projectIDs: [], includesScratch: false });
  const input = element<HTMLInputElement>("input[aria-label='Group name']");
  await change(input, "Work projects");
  await useClick(button("Alpha", "[role='checkbox']"));
  expect(invoke).toHaveBeenLastCalledWith({ action: "group", id: groupID, name: "Work projects", projectIDs: [alpha], includesScratch: false });
  expect(button("Alpha", "[role='checkbox']").getAttribute("aria-checked")).toBe("true");
  await useClick(button("Delete group"));
  expect(invoke).toHaveBeenLastCalledWith({ action: "deleteGroup", id: groupID });
  expect(document.activeElement?.getAttribute("role")).toBe("combobox");
});

it("renders project folders under each group and visits a shared thread only once", async () => {
  const snapshot = fixture();
  snapshot.deviceSettings!.groupThreadsByProject = true;
  snapshot.workspace.projectGroups = [{ id: id(91), name: "Both", projectIDs: [alpha] }, { id: id(92), name: "Also Alpha", projectIDs: [alpha] }];
  snapshot.workspace.projects[1]!.sidebarFolderCollapsed = true;
  const props = attributes(snapshot);
  await render(<Sidebar {...props} />);
  expect(document.querySelectorAll(`[data-thread-row="${a}"]`)).toHaveLength(2);
  expect(document.querySelector(`[data-thread-row="${b}"]`)).toBeNull();
  expect(visibleSidebarRows(snapshot).map(row => row.thread.id)).toEqual([pin, a]);
  await useClick(button("Project settings for Beta"));
  expect(props.openSettings).toHaveBeenCalledWith("project", beta);
  expect(props.invoke).not.toHaveBeenCalled();
  await useClick(testID(`project-group-${beta}`));
  expect(props.invoke).toHaveBeenLastCalledWith({ action: "project", projectID: beta, operation: "expand" });
  await useClick(testID(`project-group-section-${id(91)}`));
  expect(props.invoke).toHaveBeenLastCalledWith({ action: "toggleGroup", id: id(91) });
  await useClick(testID(`project-new-thread-${alpha}`));
  expect(props.invoke).toHaveBeenLastCalledWith({ action: "new", projectID: alpha });
  await context(testID(`project-group-${beta}`));
  await useClick(button("Project settings", "[role='menuitem']"));
  expect(props.openSettings).toHaveBeenCalledTimes(2);
  expect(props.openSettings).toHaveBeenLastCalledWith("project", beta);
});

it("opens settings from a newly added project without starting a thread", async () => {
  const snapshot = fixture();
  snapshot.workspace.projects[0]!.conversations = [thread(draft, "New thread", { isDraft: true })];
  snapshot.workspace.projects[0]!.selectedConversation = draft;
  snapshot.draftListing = { id: draft, listed: false, title: "New thread", isFirstDraftOfAddedProject: true };
  const props = attributes(snapshot);
  await render(<Sidebar {...props} />);
  await useClick(button("Project settings for Alpha"));
  expect(props.openSettings).toHaveBeenCalledWith("project", alpha);
  expect(props.invoke).not.toHaveBeenCalled();
  await useClick(button("New thread in Alpha"));
  expect(props.invoke).toHaveBeenCalledWith({ action: "new", projectID: alpha });
});

it("picks a project from the header while Shift-click starts directly in the current project", async () => {
  const snapshot = fixture();
  const props = attributes(snapshot);
  await render(<Sidebar {...props} />);
  const create = testID("new-conversation");
  await useClick(create);
  expect(props.commandPalette).toHaveBeenCalledWith("newThread");
  expect(props.invoke).not.toHaveBeenCalled();
  await useClick(create, { shiftKey: true });
  expect(props.invoke).toHaveBeenLastCalledWith({ action: "new", projectID: alpha });
  await useClick(testID("sidebar-home"));
  expect(props.invoke).toHaveBeenLastCalledWith({ action: "new", projectID: beta });
  snapshot.workspace.projects[1]!.inSidebarScope = true;
  await startSidebarThread(snapshot, props.invoke, props.commandPalette, { source: "mouse" });
  expect(props.invoke).toHaveBeenLastCalledWith({ action: "new", projectID: beta });
  const previous = vi.mocked(props.invoke).mock.calls.length;
  await startSidebarThread(snapshot, props.invoke, props.commandPalette, { source: "shortcut" });
  expect(vi.mocked(props.invoke).mock.calls).toHaveLength(previous);
});

it("renames inline by keyboard, cancels edited names, and validates blank names before saving", async () => {
  const props = attributes(fixture());
  await render(<Sidebar {...props} />);
  const row = testID(`thread-${a}`);
  await key(row, "F10", { shiftKey: true });
  await useClick(button("Rename thread", "[role='menuitem']"));
  let rename = element<HTMLInputElement>("[data-testid='sidebar-inline-rename']");
  expect(rename.value).toBe("Implement parser");
  expect(document.activeElement).toBe(rename);
  await change(rename, "cancel me");
  await key(rename, "Escape");
  expect(props.invoke).not.toHaveBeenCalled();
  await context(testID(`thread-${a}`));
  await useClick(button("Rename thread", "[role='menuitem']"));
  rename = element<HTMLInputElement>("[data-testid='sidebar-inline-rename']");
  await change(rename, "   ");
  await key(rename, "Enter");
  expect(element("[role='alert']").textContent).toContain("Thread title cannot be empty");
  await context(testID(`thread-${a}`));
  await useClick(button("Rename thread", "[role='menuitem']"));
  rename = element<HTMLInputElement>("[data-testid='sidebar-inline-rename']");
  await change(rename, "  Parser complete  ");
  await key(rename, "Enter");
  expect(props.invoke).toHaveBeenLastCalledWith({ action: "rename", threadID: a, title: "Parser complete" });
});

it("uses Electron menus to invoke the selected submenu action and ignores dismissal", async () => {
  const showContextMenu = vi.fn<NonNullable<Window["hvc"]["showContextMenu"]>>(async request => {
    const copy = request.items.find(item => item.label === "Copy");
    if (!copy || !("children" in copy)) return null;
    return copy.children.find(item => item.label === "Path")?.action ?? null;
  });
  const original = window.hvc;
  window.hvc = {...original, showContextMenu};
  try {
    const props = attributes(fixture());
    await render(<Sidebar {...props} />);
    await context(testID("thread-" + a));
    expect(showContextMenu).toHaveBeenCalledTimes(1);
    expect(showContextMenu).toHaveBeenCalledWith(expect.objectContaining({source: "mouse", x: 30}));
    expect(document.querySelector(".hvc-sidebar-menu")).toBeNull();
    expect(props.invoke).toHaveBeenCalledWith({action: "copy", text: "/test/Alpha"});
    const previous = vi.mocked(props.invoke).mock.calls.length;
    showContextMenu.mockResolvedValueOnce(null);
    await context(testID("thread-" + a));
    expect(showContextMenu).toHaveBeenCalledTimes(2);
    expect(vi.mocked(props.invoke).mock.calls).toHaveLength(previous);
  } finally {
    window.hvc = original;
  }
});

it("composes the Copy submenu and asks before archiving when configured", async () => {
  const snapshot = fixture();
  snapshot.workspace.confirmThreadArchive = true;
  const props = attributes(snapshot);
  await render(<Sidebar {...props} />);
  await context(testID(`thread-${a}`));
  await useClick(button("Copy", "[role='menuitem']"));
  await useClick(button("Path", "[role='menuitem']"));
  expect(props.invoke).toHaveBeenLastCalledWith({ action: "copy", text: "/test/Alpha" });
  await context(testID(`thread-${a}`));
  await useClick(button("Archive thread", "[role='menuitem']"));
  expect(element('[aria-modal="true"]').textContent).toContain("Implement parser");
  await useClick(button("Cancel"));
  expect(vi.mocked(props.invoke).mock.calls).toHaveLength(1);
  await context(testID(`thread-${a}`));
  await useClick(button("Archive thread", "[role='menuitem']"));
  await useClick(button("Archive thread", "[aria-modal='true'] button"));
  expect(props.invoke).toHaveBeenLastCalledWith({ action: "archive", threadID: a, archived: true });
});

it("orders hidden shelves correctly, reveals a selected snooze, and persists toggles", async () => {
  const snapshot = fixture();
  snapshot.workspace.selectedProject = beta;
  snapshot.workspace.projects[1]!.selectedConversation = snoozed;
  const props = attributes(snapshot);
  await render(<Sidebar {...props} />);
  expect(visibleSidebarRows(snapshot).map(row => row.thread.id)).toEqual([pin, b, a, snoozed]);
  await useClick(testID("snoozed-shelf"));
  expect(props.invoke).toHaveBeenLastCalledWith({ action: "snoozedShelf", expanded: true });
  await useClick(testID("settled-shelf"));
  expect(testID(`thread-${settled}`)).toBeDefined();
  expect(visibleSidebarRows(snapshot).at(-1)?.thread.id).toBe(settled);
  await useClick(testID("settled-shelf"));
  expect(document.querySelector(`[data-thread-row="${settled}"]`)).toBeNull();
});

it("snoozes using a custom duration, reports bad input, and uses the host undo state", async () => {
  const snapshot = fixture();
  const props = attributes(snapshot);
  await render(<Sidebar {...props} />);
  await useClick(testID(`snooze-thread-${a}`));
  await useClick(button("Custom…", "[role='menuitem']"));
  await useClick(button("Duration"));
  const form = element<HTMLFormElement>("#hvc-sidebar-custom-snooze-form");
  const input = form.querySelector<HTMLInputElement>("input[data-slot='number-field-input']")!;
  await change(input, "0");
  await submit(form);
  expect(element("form [role='alert']").textContent).toBe("Enter a positive duration.");
  expect(props.invoke).not.toHaveBeenCalled();
  await change(input, "2");
  await submit(form);
  expect(props.invoke).toHaveBeenCalledWith({ action: "snooze", threadID: a, until: expect.any(Number) });
  expect(props.invoke).toHaveBeenCalledWith({ action: "select", threadID: pin });
  expect(document.querySelector("[aria-modal='true']")).toBeNull();
  await render(<Sidebar {...props} snapshot={{ ...snapshot, snoozeUndoCount: 2 }} />);
  expect(testID("snooze-undo-notice").textContent).toContain("Snoozed 2,");
  await useClick(button("Undo"));
  expect(props.invoke).toHaveBeenLastCalledWith({ action: "undoSnooze" });
});

it("preserves a canceled drag and moves threads to the start of a different shelf on drop", async () => {
  const props = attributes(fixture());
  await render(<Sidebar {...props} />);
  const row = element(`[data-thread-row="${b}"]`);
  const transfer = { setData: vi.fn(), types: [], effectAllowed: "", dropEffect: "" };
  async function drag(el: Element, type: string) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: transfer });
    await act(async () => el.dispatchEvent(event));
  }
  await drag(row, "dragstart");
  expect(testID("sidebar-pinned-first-drop")).toBeDefined();
  await drag(row, "dragend");
  expect(document.querySelector("[data-testid='sidebar-pinned-first-drop']")).toBeNull();
  expect(props.invoke).not.toHaveBeenCalled();
  await drag(row, "dragstart");
  const target = testID("sidebar-pinned-first-drop");
  await drag(target, "dragover");
  await drag(target, "drop");
  expect(props.invoke).toHaveBeenLastCalledWith({ action: "move", threadID: b, shelf: "pinned", position: "first" });
});

it("quotes a sidebar thread into the open draft without changing selection and offers undo", async () => {
  const snapshot = fixture();
  const invoke = vi.fn<WorkspaceInvoke>(async request => request.action === "quoteThread"
    ? { type: "quoted", threadID: a, attachmentIDs: [id(91)], title: "Implement parser" } : done);
  const open = vi.fn();
  const draw = () => render(<MessageQuotes workspace={snapshot.workspace} invoke={invoke} report={vi.fn()} openThread={open}>
    <Sidebar {...attributes(snapshot, invoke)} />
  </MessageQuotes>);
  const quote = (threadID: string) => document.querySelector<HTMLButtonElement>(`[data-thread-row="${threadID}"] .hvc-sidebar-quote`);
  snapshot.workspace.projects[1]!.conversations.push(thread(draft, "Not sent", { isDraft: true, composerText: "Draft" }));
  await draw();
  expect(quote(a)).toBeNull();
  expect(quote(draft)).toBeNull();
  expect(quote(pin)?.getAttribute("aria-label")).toContain("Implement parser");
  await useClick(quote(b)!);
  expect(invoke).toHaveBeenCalledExactlyOnceWith({ action: "quoteThread", threadID: b, targetID: a });
  expect(open).not.toHaveBeenCalled();
  expect(document.querySelector(".hvc-toast")?.textContent).not.toContain("Open");
  await useClick(button("Undo"));
  expect(invoke).toHaveBeenLastCalledWith({ action: "removeQuotes", threadID: a, attachmentIDs: [id(91)] });
  snapshot.workspace.projects[0]!.conversations[0]!.composerSubmission = { id: id(92) };
  await draw();
  expect(quote(b)).toBeNull();
});

it("clicking and dragging a quote both add only the selected message to a draft", async () => {
  const snapshot = fixture();
  const source = { threadID: a, messageID: "one" };
  const invoke = vi.fn<WorkspaceInvoke>(async request => request.action === "quoteMessages"
    ? { type: "quoted", threadID: request.targetID ?? id(90), attachmentIDs: [id(91)], title: "Update docs" } : done);
  const open = vi.fn();
  const props = attributes(snapshot, invoke);
  await render(<MessageQuotes workspace={snapshot.workspace} previousID={pin} invoke={invoke} report={vi.fn()} openThread={open}>
    <Sidebar {...props} /><QuoteButton source={source} />
  </MessageQuotes>);
  const handle = button("Quote");
  await useClick(handle);
  const picker = element<HTMLElement>('[aria-label="Quote in another thread"]');
  expect(picker.textContent).not.toContain("Implement parser");
  expect(picker.querySelector(".max-h-64 button")?.textContent).toContain("Pinned build");
  await change(element<HTMLInputElement>('[aria-label="Search threads"]'), "docs");
  await useClick([...picker.querySelectorAll("button")].find(button => button.textContent?.includes("Update docs"))!);
  expect(invoke).toHaveBeenCalledExactlyOnceWith({ action: "quoteMessages", threadID: a, messageIDs: ["one"], targetID: b });
  expect(open).not.toHaveBeenCalled();
  await useClick(button("Undo"));
  expect(invoke).toHaveBeenLastCalledWith({ action: "removeQuotes", threadID: b, attachmentIDs: [id(91)] });

  const payload = new Map<string, string>();
  const dataTransfer = { setData: (k: string, v: string) => payload.set(k, v), getData: (k: string) => payload.get(k),
    get types() { return [...payload.keys()]; }, effectAllowed: "", dropEffect: "" };
  async function drag(el: Element, type: string) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
    await act(async () => { el.dispatchEvent(event); });
    return event.defaultPrevented;
  }
  await drag(handle, "dragstart");
  expect(dataTransfer.effectAllowed).toBe("copy");
  expect(await drag(testID("thread-" + a), "dragover")).toBe(false);
  const dest = testID("thread-" + pin);
  expect(await drag(dest, "dragover")).toBe(true);
  expect(dataTransfer.dropEffect).toBe("copy");
  expect(dest.closest("[data-thread-row]")?.classList.contains("is-drop-target")).toBe(true);
  await drag(handle, "dragend");
  expect(dest.closest("[data-thread-row]")?.classList.contains("is-drop-target")).toBe(false);
  expect(invoke).toHaveBeenCalledTimes(2);
  await drag(handle, "dragstart");
  await drag(dest, "drop");
  expect(invoke).toHaveBeenLastCalledWith({ action: "quoteMessages", threadID: a, messageIDs: ["one"], targetID: pin });
  expect(open).not.toHaveBeenCalled();
  await drag(handle, "dragstart");
  await drag(testID("new-conversation"), "drop");
  expect(invoke).toHaveBeenLastCalledWith({ action: "quoteMessages", threadID: a, messageIDs: ["one"], targetID: null });
  await useClick(button("Open"));
  expect(open).toHaveBeenCalledExactlyOnceWith(id(90));
});

describe("dragging a thread onto the composer", () => {
  function transfer() {
    const payload = new Map<string, string>();
    return { setData: (k: string, v: string) => payload.set(k, v), getData: (k: string) => payload.get(k) ?? "", files: [],
      get types() { return [...payload.keys()]; }, effectAllowed: "", dropEffect: "" };
  }
  async function drag(el: Element, type: string, dataTransfer: ReturnType<typeof transfer>) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
    await act(async () => { el.dispatchEvent(event); });
    return event.defaultPrevented;
  }
  async function draw(snapshot: Snapshot) {
    const invoke = vi.fn<WorkspaceInvoke>(async request => request.action === "quoteThread"
      ? { type: "quoted", threadID: request.targetID, attachmentIDs: [id(91)], title: "Implement parser" } : done);
    const [project] = snapshot.workspace.projects;
    await render(<MessageQuotes workspace={snapshot.workspace} invoke={invoke} report={vi.fn()} openThread={vi.fn()}>
      <Sidebar {...attributes(snapshot, invoke)} />
      <Chat workspace={snapshot.workspace} project={project!} thread={project!.conversations[0]!}
        state={{ messages: [], phase: "idle" }} invoke={vi.fn(async () => {})} />
    </MessageQuotes>);
    return invoke;
  }
  const row = (threadID: string) => element(`[data-thread-row="${threadID}"]`);
  const hint = () => document.querySelector(".hvc-chat-quote-drop")?.textContent;

  it.each([{ grouped: false }, { grouped: true }])(
    "quotes the whole thread when grouped by project is $grouped", async ({ grouped }) => {
      const snapshot = fixture();
      snapshot.deviceSettings!.groupThreadsByProject = grouped;
      const invoke = await draw(snapshot);
      const composer = element("[data-composer-surface]");
      const data = transfer();
      expect(row(b).draggable).toBe(true);
      await drag(row(b), "dragstart", data);
      expect(data.effectAllowed).toBe("copyMove");
      expect(document.querySelectorAll(".hvc-sidebar-drop-boundary").length > 0).toBe(!grouped);
      expect(hint()).toBeUndefined();
      expect(await drag(composer, "dragover", data)).toBe(true);
      expect(data.dropEffect).toBe("copy");
      expect(hint()).toBe("Drop here to quote");
      await drag(composer, "dragleave", data);
      expect(hint()).toBeUndefined();
      await drag(composer, "dragover", data);
      await drag(composer, "drop", data);
      await drag(row(b), "dragend", data);
      expect(hint()).toBeUndefined();
      expect(row(b).classList.contains("is-dragged")).toBe(false);
      expect(invoke).toHaveBeenCalledExactlyOnceWith({ action: "quoteThread", threadID: b, targetID: a });
    });

  it("still reorders a thread dropped on another row", async () => {
    const invoke = await draw(fixture());
    const data = transfer();
    await drag(row(b), "dragstart", data);
    await drag(row(pin), "dragover", data);
    expect(data.dropEffect).toBe("move");
    await drag(row(pin), "drop", data);
    expect(invoke).toHaveBeenCalledExactlyOnceWith({ action: "move", threadID: b, shelf: "pinned", targetID: pin });
  });

  it("reports any dragged thread to a window that can split, without offering to reorder a draft", async () => {
    const snapshot = fixture();
    snapshot.workspace.projects[1]!.conversations.push(thread(draft, "New thread", { isDraft: true, composerText: "Unsent" }));
    const onThreadDrag = vi.fn();
    await render(<Sidebar {...attributes(snapshot)} onThreadDrag={onThreadDrag} />);
    for (const [threadID, reorders, effect] of [[draft, false, "move"], [a, true, "copyMove"], [pin, true, "copyMove"]] as const) {
      const data = transfer();
      await drag(row(threadID), "dragstart", data);
      expect(data.effectAllowed).toBe(effect);
      expect(data.types).toContain(paneDragType);
      expect(onThreadDrag).toHaveBeenLastCalledWith(threadID);
      expect(document.querySelectorAll(".hvc-sidebar-drop-boundary").length > 0).toBe(reorders);
      await drag(row(threadID), "dragend", data);
      expect(onThreadDrag).toHaveBeenLastCalledWith();
    }
    await render(<Sidebar {...attributes(snapshot)} onThreadDrag={onThreadDrag} blocked />);
    expect(row(a).draggable).toBe(false);
  });

  it("refuses the open thread itself and a draft that is being sent", async () => {
    const snapshot = fixture();
    let invoke = await draw(snapshot);
    const data = transfer();
    await drag(row(a), "dragstart", data);
    await drag(element("[data-composer-surface]"), "dragover", data);
    await drag(element("[data-composer-surface]"), "drop", data);
    await drag(row(a), "dragend", data);
    expect(hint()).toBeUndefined();
    expect(invoke).not.toHaveBeenCalled();

    snapshot.workspace.projects[0]!.conversations[0]!.composerSubmission = { id: id(92) };
    invoke = await draw(snapshot);
    const other = transfer();
    await drag(row(b), "dragstart", other);
    expect(await drag(element("[data-composer-surface]"), "dragover", other)).toBe(false);
    await drag(element("[data-composer-surface]"), "drop", other);
    expect(hint()).toBeUndefined();
    expect(invoke).not.toHaveBeenCalled();
  });
});

it("routes dropped folders to project import and text files to a thread", async () => {
  const props = { ...attributes(fixture()), onThreadDrop: vi.fn(), onProjectDrop: vi.fn() };
  await render(<Sidebar {...props} />);
  const row = element(`[data-thread-row="${b}"]`);
  const folder = new File([], "fixtures");
  const text = new File(["sample"], "sample.txt", { type: "text/plain" });
  async function drop(file: File, isDirectory: boolean) {
    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: {
      types: ["Files"], files: [file], items: [{ kind: "file", webkitGetAsEntry: () => ({ isDirectory }) }],
    } });
    await act(async () => row.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
  }
  await drop(folder, true);
  expect(props.onProjectDrop).toHaveBeenCalledWith([folder]);
  expect(props.onThreadDrop).not.toHaveBeenCalled();
  await drop(text, false);
  expect(props.onThreadDrop).toHaveBeenCalledWith(b, [text]);
});

it("retains a failed group edit and saves it when the picker closes after retry", async () => {
  const snapshot = fixture();
  const groupID = id(89);
  snapshot.workspace.projectGroups = [{ id: groupID, name: "Before", projectIDs: [alpha] }];
  const invoke = vi.fn<WorkspaceInvoke>(async () => done).mockRejectedValueOnce(new Error("Unable to save"));
  await render(<Sidebar {...attributes(snapshot, invoke)} />);
  const filter = testID("thread-filters");
  await useClick(filter);
  await context(testID(`project-filter-group-${groupID}`));
  const name = element<HTMLInputElement>("input[aria-label='Group name']");
  await change(name, "After");
  await useClick(filter);
  expect(element("[role='alert']").textContent).toContain("Unable to save");
  expect(name.value).toBe("After");
  await useClick(filter);
  expect(invoke).toHaveBeenLastCalledWith({ action: "group", id: groupID, name: "After", projectIDs: [alpha], includesScratch: false });
  expect(document.querySelector("input[aria-label='Group name']")).toBeNull();
});

it("opens a row's pull request in the panel, with a modifier for the browser", async () => {
  const snapshot = fixture();
  const url = "https://github.com/example/repo/pull/4";
  snapshot.workspace.projects[1]!.conversations[0]!.linkedPullRequests = [{ reference: url, title: "Fix docs",
    snapshot: { title: "Fix docs", readAt: clock, state: "open", checks: "failed" } }];
  const props = { ...attributes(snapshot), openPullRequest: vi.fn() };
  await render(<Sidebar {...props} />);
  const pr = testID(`thread-row-pull-request-${b}`);
  expect(pr.title).toContain("Checks failing");
  await useClick(pr);
  expect(props.invoke).toHaveBeenLastCalledWith({ action: "select", threadID: b });
  expect(props.openPullRequest).toHaveBeenLastCalledWith(b, url);
  await useClick(pr, { metaKey: true });
  expect(props.invoke).toHaveBeenLastCalledWith({ action: "external", url });
});

it.each([["en", "Checks running"], ["ja", "チェック実行中"]] as const)("shows the open panel's running check only on matching rows in %s", async (language, label) => {
  setLanguage(language);
  const snapshot = fixture();
  const ref = githubRef("pullRequest", "example/repo", 4);
  const detail: GithubDetail = {
    ref, title: "Fix docs", state: "open", headSha: "a".repeat(40), body: "", draft: false, labels: [], assignees: [], reviewers: [],
    checksAvailable: true, checks: [{name: "Build", status: "IN_PROGRESS", phase: "pending"}],
  };
  const status = pullRequestSnapshot(detail, clock);
  snapshot.githubPullRequest = {detail, snapshot: status};
  const link = { reference: ref.url, title: detail.title, snapshot: {...status, running: undefined} };
  snapshot.workspace.projects[1]!.conversations[0]!.linkedPullRequests = [link];
  await render(<Sidebar {...attributes(snapshot)} />);
  const pr = testID(`thread-row-pull-request-${b}`);
  expect(pr.title).toContain(label);
  expect(pr.querySelector('[data-check="running"]')).toBeTruthy();
  expect(pullRequestBadge([{...link, reference: ref.url + "2"}], snapshot.githubPullRequest)?.check).toBe("pending");
  expect(pullRequestBadge([{...link, snapshot: {...link.snapshot, checks: "none"}}])?.check).toBeUndefined();
});

it("renders localized controls, draft state, and priority badges", async () => {
  setLanguage("ja");
  const snapshot = fixture();
  snapshot.workspace.projects[0]!.conversations[0]!.unseenTurnEnd = "done";
  snapshot.threads[a] = { messages: [], phase: "running" };
  await render(<Sidebar {...attributes(snapshot)} />);
  expect(button("新しいスレッド")).toBeDefined();
  expect(element("[data-status='working']").textContent).toContain("作業中");
  expect(element("[data-testid='settled-shelf']").textContent).toContain("対応済み");
});

describe("two-line project rows", () => {
  function setup() {
    const snapshot = fixture();
    const device = snapshot.deviceSettings!;
    device.groupThreadsByProject = true;
    device.sidebarFolderRowsMultiline = true;
    const project = snapshot.workspace.projects[0]!;
    const parent = project.conversations[0]!;
    const props = { ...attributes(snapshot), hostLabel: "MacBook Pro", openTerminal: vi.fn(), openPullRequest: vi.fn() };
    return { snapshot, device, project, parent, props };
  }
  const row = () => element(`[data-thread-row="${a}"]`);
  const icons = () => element(`[data-thread-row="${a}"] .hvc-sidebar-folder-icons`);

  it("keeps the default actions on the right of the icon row regardless of the available badges", async () => {
    const { snapshot, props } = setup();
    const source = snapshot.workspace.projects[1]!.conversations[0]!;
    const css = readFileSync(join(import.meta.dirname, "sidebar.css"), "utf8");
    const draw = () => render(<MessageQuotes workspace={snapshot.workspace} invoke={props.invoke} report={vi.fn()} openThread={vi.fn()}>
      <style>{css}</style>
      <Sidebar {...props} />
    </MessageQuotes>);
    await draw();
    const check = (id: string, expected: HTMLElement[]) => {
      const selector = `[data-thread-row="${id}"]`;
      const strip = element(`${selector} .hvc-sidebar-folder-strip`);
      const actions = element(`${selector} .hvc-sidebar-row-actions`);
      const badges = element(`${selector} .hvc-sidebar-folder-icons`);
      expect(strip.dataset.side).toBe("right");
      expect(strip.firstElementChild).toBe(badges);
      expect(strip.lastElementChild).toBe(actions.parentElement);
      expect(strip.nextElementSibling?.classList.contains("hvc-sidebar-thread-title")).toBe(true);
      expect([...actions.children].map(slot => slot.getAttribute("data-row-item"))).toEqual(["quote", "settle", "menu"]);
      expect([...actions.querySelectorAll("button")]).toEqual(expected);
      expect(getComputedStyle(strip).height).toBe("20px");
      for (const slot of actions.children) {
        expect(getComputedStyle(slot).width).toBe("24px");
        if (slot.firstElementChild) expect(getComputedStyle(slot.firstElementChild).pointerEvents).toBe("none");
      }
    };
    const quote = element(`[data-thread-row="${b}"] .hvc-sidebar-quote`);
    const settle = testID(`settle-thread-${b}`);
    const menu = testID(`thread-menu-${b}`);
    check(a, [testID(`settle-thread-${a}`), testID(`thread-menu-${a}`)]);
    check(b, [quote, settle, menu]);
    const title = (id: string) => getComputedStyle(element(`[data-thread-row="${id}"] .hvc-sidebar-thread-title`));
    expect(title(a).fontWeight).toBe("500");
    source.linkedIssues = [{ reference: "https://github.com/example/repo/issues/469", title: "Review" }];
    source.linkedPullRequests = [{ reference: "https://github.com/example/repo/pull/482", title: "Fix" }];
    snapshot.terminalJobs = { [b]: 1 };
    snapshot.threads[b] = { messages: [], phase: "running" };
    await draw();
    check(b, [quote, settle, menu]);
    expect(title(b).fontWeight).toBe("400");
    expect(getComputedStyle(element(".hvc-sidebar")).getPropertyValue("--folder-icon-size")).toBe("14px");
    await key(testID(`thread-${b}`), "Tab");
    await act(async () => quote.focus());
    expect(document.activeElement).toBe(quote);
    expect(getComputedStyle(quote).pointerEvents).toBe("auto");
    expect(getComputedStyle(settle).pointerEvents).toBe("auto");
    await useClick(quote);
    expect(props.invoke).toHaveBeenCalledExactlyOnceWith({ action: "quoteThread", threadID: b, targetID: a });
    await useClick(settle);
    expect(props.invoke).toHaveBeenLastCalledWith({ action: "row", threadID: b, operation: "settle" });
  });

  it("reserves the status slot across read, working, completed and snooze states", async () => {
    const { snapshot, parent, props } = setup();
    parent.linkedPullRequests = [{ reference: "https://github.com/example/repo/pull/482", title: "Review" }];
    const check = async (badge?: string) => {
      await render(<Sidebar {...props} />);
      const slot = element(".hvc-sidebar-folder-status");
      expect(icons().firstElementChild).toBe(slot);
      expect([...icons().children].slice(0, 4).map(item => item.getAttribute("data-row-item"))).toEqual(["status", "provider", "device", "pr"]);
      expect(slot.querySelector("[data-status]")?.getAttribute("data-status")).toBe(badge);
      if (!badge) expect(slot.childElementCount).toBe(0);
    };
    await check();
    snapshot.threads[a] = { messages: [], phase: "running" };
    await check("working");
    snapshot.threads[a].phase = "idle";
    parent.unseenTurnEnd = "done";
    await check("done");
    delete parent.unseenTurnEnd;
    snapshot.terminalJobs = { [a]: 1 };
    await check();
    parent.snoozedUntil = clock - 1;
    await check("woke");
    snapshot.threads[a].phase = "running";
    await check("working");
    expect(icons().querySelectorAll(".hvc-sidebar-woke")).toHaveLength(1);
  });

  it("honors left-side, reordered, always-on and hidden actions without changing the single-line menu", async () => {
    const { device, props } = setup();
    const layout = device.sidebarRowLayout;
    layout.actionSide = "left";
    layout.titleFirst = true;
    layout.titleLines = 1;
    layout.titleSize = 16;
    layout.showTime = false;
    layout.actions.reverse();
    layout.actions[0]!.display = "always";
    layout.actions[1]!.display = "hidden";
    layout.actions[2]!.reserve = false;
    layout.icons.reverse();
    layout.icons.find(item => item.id === "device")!.display = "hidden";
    layout.icons.find(item => item.id === "status")!.reserve = false;
    layout.icons.find(item => item.id === "issue")!.reserve = true;
    layout.icons.find(item => item.id === "provider")!.display = "hover";
    const css = readFileSync(join(import.meta.dirname, "sidebar.css"), "utf8");
    await render(<><style>{css}</style><Sidebar {...props}/></>);
    const strip = row().querySelector(".hvc-sidebar-folder-strip")!;
    expect(strip.previousElementSibling?.classList.contains("hvc-sidebar-thread-title")).toBe(true);
    expect(strip.firstElementChild?.classList.contains("hvc-sidebar-row-end")).toBe(true);
    expect(strip.querySelector(".hvc-sidebar-row-status")).toBeNull();
    expect(element(".hvc-sidebar").style.getPropertyValue("--folder-lines")).toBe("1");
    expect(element(".hvc-sidebar").style.getPropertyValue("--folder-title-size")).toBe("16px");
    const actions = strip.querySelector(".hvc-sidebar-row-actions")!;
    expect(actions.children).toHaveLength(1);
    const menu = testID(`thread-menu-${a}`);
    expect(actions.firstElementChild?.firstElementChild).toBe(menu);
    expect(getComputedStyle(menu).pointerEvents).toBe("auto");
    expect(getComputedStyle(menu).opacity).toBe("1");
    expect([...icons().children].map(slot => slot.getAttribute("data-row-item"))).toEqual(["issue", "provider"]);
    expect(icons().firstElementChild?.childElementCount).toBe(0);
    expect(getComputedStyle(icons().lastElementChild!).opacity).toBe("0");
    await useClick(menu);
    expect(button("Settle thread", "[role=menuitem]")).toBeTruthy();
    expect(props.invoke).not.toHaveBeenCalled();
    device.sidebarFolderRowsMultiline = false;
    await render(<Sidebar {...props}/>);
    expect(testID(`settle-thread-${a}`)).toBeTruthy();
  });

  it("keeps the whole title and icon-only markers, with labels and link targets on focus", async () => {
    const { parent, props } = setup();
    const url = "https://github.com/example/repo/pull/482";
    parent.title = "プルリクエストのレビュー待ち通知をまとめる";
    parent.linkedPullRequests = [{ reference: url, title: "Notifications",
      snapshot: { title: "Notifications", readAt: clock, state: "open", checks: "failed" } }];
    parent.linkedIssues = [{ reference: "https://github.com/example/repo/issues/469", title: "Review" }];
    parent.unseenTurnEnd = "done";
    await render(<Sidebar {...props} />);
    expect(row().querySelector(".hvc-sidebar-thread-title")?.textContent).toBe(parent.title);
    expect(icons().textContent).toBe("");
    expect(row().querySelector(".hvc-sidebar-thread-title")?.classList.contains("hvc-sidebar-ellipsis")).toBe(false);
    expect(icons().querySelector(".hvc-sidebar-device .lucide-laptop")).toBeTruthy();
    expect(icons().querySelector(".hvc-sidebar-provider")?.getAttribute("aria-label")).toBe("Codex");
    expect(icons().querySelector("[data-status=done]")?.getAttribute("aria-label")).toBe("Done");
    const pr = testID(`thread-row-pull-request-${a}`);
    expect(pr.getAttribute("aria-label")).toContain("PR #482");
    expect(pr.dataset.check).toBe("failed");
    await act(async () => testID(`thread-${a}`).focus());
    const hover = element(".hvc-sidebar-hover-card-content");
    for (const text of [parent.title, "Done", "MacBook Pro", "Codex · stub", "PR #482", "Checks failing", "Issue #469"]) {
      expect(hover.textContent).toContain(text);
    }
    await useClick(pr);
    expect(props.openPullRequest).toHaveBeenCalledWith(a, url);
    await useClick(testID(`thread-row-issues-${a}`));
    expect(props.openLinkedItems).toHaveBeenCalledWith(a);
  });

  it("applies the local icon only to this Mac's two-line rows", async () => {
    const { parent, props, device } = setup();
    device.sidebarDeviceIcon = "star";
    await render(<Sidebar {...props} />);
    expect(icons().querySelector(".hvc-sidebar-device .lucide-star")).toBeTruthy();
    expect(element(`[data-thread-row="${pin}"]`).textContent).toContain("MacBook Pro");
    device.sidebarDeviceIcon = "none";
    await render(<Sidebar {...props} />);
    expect(icons().querySelector(".hvc-sidebar-device")).toBeNull();
    parent.location = { codexCloud: {} };
    await render(<Sidebar {...props} />);
    expect(icons().querySelector(".hvc-sidebar-device .lucide-cloud")).toBeTruthy();
    device.sidebarFolderRowsMultiline = false;
    await render(<Sidebar {...props} />);
    expect(row().querySelector(".hvc-sidebar-folder-lines")).toBeNull();
    expect(row().querySelector(".hvc-sidebar-thread-line")).toBeTruthy();
  });

  it("shows work that outlives a turn without duplicating the working or waiting badge", async () => {
    const { snapshot, project, props } = setup();
    const child = id(70);
    project.conversations.push(thread(child, "Search", { providerSubagent: { parentThreadID: a, nativeID: "native", status: "running" } }));
    snapshot.threads[child] = { phase: "running", messages: [] };
    snapshot.threads[a] = { phase: "running", messages: [], backgroundTasks: [
      { kind: "monitor", label: "Tests", id: "watch", outputFile: undefined },
    ] };
    await render(<Sidebar {...props} />);
    expect(icons().querySelector("[data-status=working]")).toBeTruthy();
    expect(icons().querySelector(".hvc-sidebar-subagents, .hvc-sidebar-background")).toBeNull();
    await act(async () => testID(`thread-${a}`).focus());
    const hover = element(".hvc-sidebar-hover-card-content");
    expect(hover.textContent).toContain("1 running subagent");
    expect(hover.textContent).toContain("1 running background task");
    snapshot.threads[a].toolApprovals = [{ type: "toolApproval", threadID: a, turnID: "turn", requestID: "id", tool: "bash", details: "Run" }];
    await render(<Sidebar {...props} />);
    expect(icons().querySelector("[data-status=approval]")).toBeTruthy();
    expect(icons().querySelector(".hvc-sidebar-subagents")).toBeTruthy();
    expect(icons().querySelector(".hvc-sidebar-background")).toBeTruthy();
    snapshot.threads[a].toolApprovals = [];
    snapshot.threads[a].phase = "idle";
    await render(<Sidebar {...props} />);
    expect(icons().querySelector("[data-status]")).toBeNull();
    expect(icons().querySelector(".hvc-sidebar-subagents")).toBeTruthy();
    expect(icons().textContent).toBe("");
    snapshot.threads = { ...snapshot.threads, [child]: { phase: "idle", messages: [] } };
    await render(<Sidebar {...props} />);
    expect(icons().querySelector(".hvc-sidebar-subagents")).toBeNull();
    expect(icons().querySelector(".hvc-sidebar-background")).toBeTruthy();
    snapshot.terminalJobs = { [a]: 2 };
    await render(<Sidebar {...props} />);
    expect(icons().querySelectorAll(".lucide-terminal")).toHaveLength(1);
    await useClick(button("2 running terminals"));
    expect(props.openTerminal).toHaveBeenCalledWith(a);
  });
});

describe("sidebar state projection", () => {
  it("uses the latest open pull request, aggregates check severity, and retains expired snooze marks", () => {
    const snapshot = fixture();
    const current = snapshot.workspace.projects[0]!.conversations[0]!;
    current.snoozedUntil = clock - 8;
    expect(threadRowState(snapshot, current, clock).badge).toBe("woke");
    const link = (number: number, state: "draft" | "open" | "merged", checks: "pending" | "failed", linkedAt: number) => ({
      reference: `https://github.com/example/repo/pull/${number}`, title: `PR ${number}`, linkedAt,
      snapshot: { readAt: clock, state, checks, title: `PR ${number}` },
    });
    expect(pullRequestBadge([link(1, "open", "failed", 1), link(2, "draft", "pending", 2), link(3, "merged", "failed", 3)]))
      .toMatchObject({ count: 3, state: "open", number: 2, check: "failed" });
  });
  it("allows a fresh project's placeholder row, then hides it when the first draft sends", () => {
    const snapshot = fixture();
    snapshot.workspace.projects[0]!.conversations = [thread(draft, "New thread", { isDraft: true })];
    snapshot.workspace.projects[0]!.selectedConversation = draft;
    snapshot.draftListing = { id: draft, listed: false, title: "New thread", isFirstDraftOfAddedProject: true };
    expect(sidebarLayout(snapshot, { clock }).emptyProject?.id).toBe(alpha);
    snapshot.workspace.projects[0]!.conversations[0]!.isDraft = false;
    snapshot.draftListing = undefined;
    expect(sidebarLayout(snapshot, { clock }).emptyProject).toBeUndefined();
  });
  it("strictly validates snooze dates and durations before sending them", () => {
    expect(customSnoozeDuration("2", "hours", clock)).toBe(clock + 7200);
    expect(customSnoozeDuration("1.5", "hours", clock)).toBe(clock + 5400);
    expect(customSnoozeDuration("-2", "hours", clock)).toBeUndefined();
    expect(customSnoozeDuration("2e2", "hours", clock)).toBeUndefined();
    expect(customSnoozeDate("2050-02-30", "12:05", clock)).toBeUndefined();
    expect(customSnoozeDate("2001-12-20", "12:05", clock)).toBeUndefined();
    expect(customSnoozeDate("2050-02-28", "12:05", clock)).toBeGreaterThan(clock);
  });
});

describe("thread groups and families in a project folder", () => {
  const fork = id(30), task = id(31), quote = id(32), grandchild = id(33), orphan = id(34), group = id(40);
  function family(): Snapshot {
    const snapshot = fixture();
    snapshot.deviceSettings!.groupThreadsByProject = true;
    snapshot.deviceSettings!.sidebarFolderRowsMultiline = true;
    const { workspace } = snapshot;
    workspace.projects[1]!.inSidebarScope = true;
    workspace.projects[1]!.conversations.push(
      thread(fork, "Forked idea", { lastActiveAt: clock - 5000, forkOrigin: { threadID: b, messageID: "m" } }),
      thread(task, "Agent job", { lastActiveAt: clock - 60 }),
      thread(quote, "Quoted follow-up", { lastActiveAt: clock - 4000, quotedFrom: b }),
      thread(grandchild, "Deeper", { lastActiveAt: clock - 9000, quotedFrom: fork }),
      thread(orphan, "Outlives its parent", { lastActiveAt: clock - 200, quotedFrom: settled }),
    );
    workspace.delegatedTasks = [{ id: id(50), projectID: beta, parentThreadID: b, childThreadID: task }] as unknown as typeof workspace.delegatedTasks;
    return snapshot;
  }
  const order = () => Array.from(container.querySelectorAll<HTMLElement>(".hvc-sidebar-folder [data-thread-row]"), el => el.dataset.threadRow);
  const nested = () => Array.from(container.querySelectorAll<HTMLElement>(".is-nested"), el => el.dataset.threadRow);
  const row = (threadID: string) => element(`[data-thread-row="${threadID}"]`);
  async function drag(target: HTMLElement, type: string) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: { types: [], items: [], files: [], setData: vi.fn() } });
    await act(async () => target.dispatchEvent(event));
    return event;
  }

  it("puts forks, delegated threads and quote starts under their parent, moving with the newest of them", async () => {
    const snapshot = family();
    await render(<Sidebar {...attributes(snapshot)} />);
    // The delegated job is the newest thread, so its whole family comes before the orphan.
    expect(order()).toEqual([b, task, quote, fork, grandchild, orphan]);
    expect(nested()).toEqual([task, quote, fork, grandchild]);
    expect(visibleSidebarRows(snapshot).map(item => item.thread.id).slice(1, 7)).toEqual(order());
    expect(row(orphan).textContent).toContain("Finished task (settled)");
    expect(row(fork).textContent).not.toContain("Update docs");
    expect(container.querySelector("[data-thread-group] > .hvc-sidebar-thread-group-heading")).toBeNull();
  });

  it("folds a family, counts it and skips it in keyboard navigation", async () => {
    const snapshot = family();
    snapshot.threads[task] = { messages: [], phase: "running" };
    const props = attributes(snapshot);
    await render(<Sidebar {...props} />);
    await useClick(testID(`thread-family-${b}`));
    expect(props.invoke).toHaveBeenLastCalledWith({ action: "threadTree", threadID: b, operation: "collapse" });
    const folded = structuredClone(snapshot);
    folded.workspace.projects[1]!.conversations[0]!.childrenCollapsed = true;
    await render(<Sidebar {...props} snapshot={folded} />);
    expect(order()).toEqual([b, orphan]);
    expect(row(b).querySelector(".hvc-sidebar-family-count")?.textContent).toBe("4");
    expect(row(b).querySelector(".hvc-sidebar-dot")?.getAttribute("data-status")).toBe("working");
    expect(visibleSidebarRows(folded).map(item => item.thread.id)).not.toContain(task);
    await useClick(testID(`thread-family-${b}`));
    expect(props.invoke).toHaveBeenLastCalledWith({ action: "threadTree", threadID: b, operation: "expand" });
  });

  it("lists groups first and names the parent of a child that is in another group", async () => {
    const snapshot = family();
    snapshot.workspace.threadGroups = [{ id: group, name: "Phone", folder: beta }, { id: id(41), name: "Elsewhere", folder: alpha }];
    for (const item of snapshot.workspace.projects[1]!.conversations) if ([quote, orphan].includes(item.id)) item.threadGroupID = group;
    const props = attributes(snapshot);
    await render(<Sidebar {...props} />);
    expect(order()).toEqual([orphan, quote, b, task, fork, grandchild]);
    expect(row(quote).textContent).toContain("Update docs");
    expect(container.textContent).toContain("No group");
    expect(container.textContent).not.toContain("Elsewhere");
    await useClick(testID(`thread-group-${group}`));
    expect(props.invoke).toHaveBeenLastCalledWith({ action: "threadGroup", id: group, operation: "collapse" });
    snapshot.workspace.threadGroups[0]!.collapsed = true;
    await render(<Sidebar {...props} snapshot={{ ...snapshot }} />);
    expect(order()).toEqual([b, task, fork, grandchild]);
    expect(testID(`thread-group-${group}`).textContent).toContain("2");
  });

  it("creates a group from the row's menu and names it in place", async () => {
    const snapshot = family();
    const invoke = vi.fn<WorkspaceInvoke>(async request => request.action === "createThreadGroup" ? { ...done, groupID: group } : done);
    const props = attributes(snapshot, invoke);
    await render(<Sidebar {...props} />);
    await useClick(testID(`thread-menu-${b}`));
    await useClick(button("Add to group", "[role='menuitem']"));
    await useClick(button("New group…", "[role='menuitem']"));
    expect(invoke).toHaveBeenLastCalledWith({ action: "createThreadGroup", threadID: b, name: "New group" });
    snapshot.workspace.threadGroups = [{ id: group, name: "New group", folder: beta }];
    snapshot.workspace.projects[1]!.conversations[0]!.threadGroupID = group;
    await render(<Sidebar {...props} snapshot={{ ...snapshot }} />);
    const input = testID("sidebar-thread-group-rename") as unknown as HTMLInputElement;
    await change(input, "Release");
    await key(input, "Enter");
    expect(invoke).toHaveBeenLastCalledWith({ action: "renameThreadGroup", id: group, name: "Release" });
    await context(testID(`thread-group-${group}`));
    await useClick(button("Ungroup (keeps threads)", "[role='menuitem']"));
    expect(invoke).toHaveBeenLastCalledWith({ action: "threadGroup", id: group, operation: "delete" });
    await context(row(b));
    await useClick(button("Remove from group", "[role='menuitem']"));
    expect(invoke).toHaveBeenLastCalledWith({ action: "moveToThreadGroup", threadID: b, groupID: null });
  });

  it("separates a child from its parent and puts it back", async () => {
    const snapshot = family();
    const props = attributes(snapshot);
    await render(<Sidebar {...props} />);
    await context(row(b));
    expect([...document.querySelectorAll("[role='menuitem']")].map(el => el.textContent)).not.toContain("Separate from parent thread");
    await key(element("[role='menuitem']"), "Escape");
    await context(row(fork));
    await useClick(button("Separate from parent thread", "[role='menuitem']"));
    expect(props.invoke).toHaveBeenLastCalledWith({ action: "threadTree", threadID: fork, operation: "detach" });
    snapshot.workspace.projects[1]!.conversations.find(item => item.id === fork)!.separateFromParent = true;
    await render(<Sidebar {...props} snapshot={{ ...snapshot }} />);
    expect(nested()).toEqual([task, quote, grandchild]);
    expect(order().slice(-2)).toEqual([fork, grandchild]);
    await context(row(fork));
    await useClick(button("Put back under parent thread", "[role='menuitem']"));
    expect(props.invoke).toHaveBeenLastCalledWith({ action: "threadTree", threadID: fork, operation: "attach" });
  });

  it("drags a thread into a group and out of it, within its own project only", async () => {
    const snapshot = family();
    snapshot.workspace.projects[1]!.inSidebarScope = undefined;
    snapshot.workspace.threadGroups = [{ id: group, name: "Phone", folder: beta }];
    snapshot.workspace.projects[1]!.conversations.find(item => item.id === orphan)!.threadGroupID = group;
    const props = attributes(snapshot);
    await render(<Sidebar {...props} />);
    const named = () => element(`[data-thread-group="${group}"]`);
    await drag(row(b), "dragstart");
    expect((await drag(row(orphan), "dragover")).defaultPrevented).toBe(true);
    expect(named().classList).toContain("is-drop-target");
    expect(container.querySelector("[data-testid='sidebar-active-first-drop']")).toBeNull();
    await drag(testID(`thread-group-${group}`), "drop");
    expect(props.invoke).toHaveBeenLastCalledWith({ action: "moveToThreadGroup", threadID: b, groupID: group });
    expect(named().classList).not.toContain("is-drop-target");
    await drag(row(orphan), "dragstart");
    await drag(row(b), "drop");
    expect(props.invoke).toHaveBeenLastCalledWith({ action: "moveToThreadGroup", threadID: orphan, groupID: null });
    const calls = vi.mocked(props.invoke).mock.calls.length;
    await drag(row(a), "dragstart");
    expect((await drag(row(orphan), "dragover")).defaultPrevented).toBe(false);
    await drag(row(orphan), "drop");
    await drag(row(orphan), "dragstart");
    await drag(named(), "drop");
    expect(vi.mocked(props.invoke).mock.calls).toHaveLength(calls);
  });
});
