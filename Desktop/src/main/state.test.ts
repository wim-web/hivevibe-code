import { expect, test, vi } from "vitest";
import { newID, selected, type Conversation, type Workspace } from "../domain";
import type { PaneSplit, PaneTree } from "../panes";
import { openThread } from "../threads";
import type { WorkspaceStore } from "../workspace/store";
import { WorkspaceState, type WindowView } from "./state";

function fixture() {
  const thread = (title: string, isDraft?: boolean): Conversation => ({ id: newID(), title, archived: false, isDraft });
  const [one, two, draft, other] = [thread("One"), thread("Two"), thread("Draft", true), thread("Other")];
  const project = (title: string, conversations: Conversation[]) =>
    ({ id: newID(), title, path: "/" + title, conversations, selectedConversation: conversations[0]!.id });
  const [first, second] = [project("first", [one, two, draft]), project("second", [other])];
  const workspace: Workspace = { projects: [first, second], selectedProject: first.id,
    model: { provider: "local", model: "fixture", endpoint: "", contextWindow: 8192 } };
  const save = vi.fn<(workspace: Workspace) => void>();
  const state = new WorkspaceState({ root: "/", save } as unknown as WorkspaceStore, workspace);
  const left = state.view();
  const right = state.in(left, () => state.openView());
  return {
    state, save, left, right, one, two, draft, other, first, second,
    shown: (view: WindowView) => state.in(view, () => selected(state.workspace()).thread?.id),
    open: (view: WindowView, id: string) => state.in(view, () => state.edit(data => {
      const owner = data.projects.find(p => p.conversations.some(t => t.id === id))!;
      openThread(data, owner, owner.conversations.find(t => t.id === id)!);
    })),
  };
}

test("each window keeps its selection while both see the same edits", () => {
  const f = fixture();
  expect(f.shown(f.right)).toBe(f.one.id);
  f.open(f.right, f.two.id);
  expect([f.shown(f.left), f.shown(f.right)]).toEqual([f.one.id, f.two.id]);
  f.open(f.left, f.other.id);
  expect([f.shown(f.left), f.shown(f.right)]).toEqual([f.other.id, f.two.id]);
  expect(f.state.viewed()).toEqual(new Set([f.other.id, f.two.id]));

  f.state.in(f.right, () => f.state.editThread(f.other.id, thread => { thread.title = "Renamed"; }));
  expect(f.state.in(f.left, () => selected(f.state.workspace()).thread?.title)).toBe("Renamed");
  expect(f.state.in(f.left, f.state.snapshot)).toBe(f.state.in(f.left, f.state.snapshot));
});

test("work without a window follows the last focused one, whose selection is saved", () => {
  const f = fixture();
  const seen = vi.fn();
  f.open(f.right, f.other.id);
  expect(selected(f.save.mock.lastCall![0]).thread?.id).toBe(f.one.id);
  f.state.subscribe(snapshot => seen(selected(snapshot.workspace).thread?.id));
  f.state.focusView(f.right);
  expect(seen).toHaveBeenLastCalledWith(f.other.id);
  f.state.in(f.left, () => f.state.publish({ error: "Fixture" }));
  expect(seen).toHaveBeenLastCalledWith(f.other.id);
  f.state.edit(() => {});
  expect(selected(f.save.mock.lastCall![0]).thread?.id).toBe(f.other.id);

  // A request that outlives its window must not bring its selection back.
  f.state.closeView(f.right);
  expect(f.shown(f.right)).toBe(f.one.id);
  expect(f.state.viewed()).toEqual(new Set([f.one.id]));
  f.state.closeView(f.left);
  expect(f.shown(f.left)).toBe(f.one.id);
});

test("a window moves on when another one archives, moves or detaches its thread", () => {
  const f = fixture();
  f.open(f.right, f.two.id);
  f.state.in(f.left, () => f.state.editThread(f.two.id, thread => { thread.archived = true; }));
  expect(f.shown(f.right)).toBe(f.one.id);

  f.open(f.right, f.draft.id);
  f.state.in(f.left, () => f.state.edit(data => {
    const [from, to] = [data.projects[0]!, data.projects[1]!];
    to.conversations.push(from.conversations.find(t => t.id === f.draft.id)!);
    from.conversations = from.conversations.filter(t => t.id !== f.draft.id);
  }));
  expect(f.shown(f.right)).toBe(f.draft.id);
  expect(f.state.in(f.right, () => f.state.workspace().selectedProject)).toBe(f.second.id);

  f.state.in(f.left, () => f.state.edit(data => { data.projects[1]!.detached = true; }));
  expect(f.shown(f.right)).toBeUndefined();
  expect(f.shown(f.left)).toBe(f.one.id);
});

test("a draft's sidebar title stays put only in the window that has it open", () => {
  const f = fixture();
  f.open(f.right, f.draft.id);
  f.state.in(f.right, () => f.state.editThread(f.draft.id, thread => { thread.composerText = "Typed"; }));
  expect(f.state.in(f.right, f.state.snapshot).draftListing).toMatchObject({ id: f.draft.id, title: "Draft", listed: false });
  expect(f.state.in(f.left, f.state.snapshot).draftListing).toBeUndefined();
});

test("a failed save leaves every window as it was", () => {
  const f = fixture();
  f.save.mockImplementationOnce(() => { throw new Error("Disk full"); });
  expect(() => f.open(f.right, f.two.id)).toThrow("Disk full");
  expect([f.shown(f.left), f.shown(f.right)]).toEqual([f.one.id, f.one.id]);
});

const row = (first: PaneTree, second: PaneTree): PaneSplit => ({ direction: "row", ratio: .5, first, second });

test("every pane of a split counts as viewed, and only in its own window", () => {
  const f = fixture();
  const panes = row(f.one.id, f.other.id);
  f.state.in(f.left, () => f.state.publish({ panes }));
  expect(f.state.in(f.left, f.state.snapshot).panes).toBe(panes);
  expect(f.state.in(f.right, f.state.snapshot).panes).toBeUndefined();
  f.open(f.right, f.two.id);
  expect(f.state.viewed()).toEqual(new Set([f.one.id, f.other.id, f.two.id]));
  const copy = f.state.in(f.left, () => f.state.openView());
  expect(f.state.in(copy, f.state.snapshot).panes).toBeUndefined();
  expect(f.shown(copy)).toBe(f.one.id);
});

test("opening a thread uses the active pane, or goes to the pane that already shows it", () => {
  const f = fixture();
  const panes = () => f.state.in(f.left, f.state.snapshot).panes;
  f.state.in(f.left, () => f.state.publish({ panes: row(f.one.id, f.other.id) }));
  const before = panes();
  f.open(f.left, f.other.id);
  expect(panes()).toBe(before);
  f.open(f.left, f.two.id);
  expect(panes()).toEqual(row(f.one.id, f.two.id));

  // The home screen covers the split. The next thread opens in the pane that was active.
  f.state.in(f.left, () => f.state.edit(data => { data.selectedProject = undefined; }));
  expect(f.state.viewed()).toEqual(new Set([f.one.id]));
  f.open(f.left, f.draft.id);
  expect(panes()).toEqual(row(f.one.id, f.draft.id));
});

test("a pane closes when its thread goes away in any window", () => {
  const f = fixture();
  const panes = () => f.state.in(f.right, f.state.snapshot).panes;
  const archive = (id: string) => f.state.in(f.left, () => f.state.editThread(id, thread => { thread.archived = true; }));
  f.open(f.right, f.two.id);
  f.state.in(f.right, () => f.state.publish({ panes: row(f.two.id, row(f.draft.id, f.other.id)) }));
  archive(f.draft.id);
  expect(panes()).toEqual(row(f.two.id, f.other.id));
  // The active pane's thread goes away, so the window goes on with the other pane instead of the project's next thread.
  archive(f.two.id);
  expect(panes()).toBeUndefined();
  expect(f.shown(f.right)).toBe(f.other.id);
  expect(f.shown(f.left)).toBe(f.one.id);
});
