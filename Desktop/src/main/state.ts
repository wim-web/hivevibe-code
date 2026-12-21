import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { awaitsFirstSend, effectiveModel, findOpen, locate, selected, type Conversation, type Snapshot, type ThreadState, type Workspace } from "../domain";
import { paneThreads, removePane, replacePane, shownThreads, type PaneSplit, type PaneTree } from "../panes";
import type { WorkspaceStore } from "../workspace/store";
import { draftListing } from "../threads";

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : "The operation failed.";
}

export function isBusy(state?: ThreadState) {
  return state?.phase === "running" || state?.phase === "stopping" || state?.phase === "starting";
}

export const emptyState = (): ThreadState => ({ phase: "idle", messages: [] });

function pinStartingModels(previous: Workspace, next: Workspace) {
  if (!previous.lastPickedModel) return;
  for (const project of previous.projects) {
    const chosen = effectiveModel(previous, project);
    if (isDeepStrictEqual(chosen, project.modelOverride ?? previous.model)) continue;
    const drafts = new Set(project.conversations.filter(t => !t.modelSelection && awaitsFirstSend(t)).map(t => t.id));
    if (!drafts.size) continue;
    for (const thread of next.projects.find(p => p.id === project.id)?.conversations ?? []) {
      if (drafts.has(thread.id) && !thread.modelSelection && !awaitsFirstSend(thread)) thread.modelSelection = chosen;
    }
  }
}

type Selection = { project?: string; thread?: string };
type Shown = Pick<Snapshot, "draftListing" | "githubPullRequest" | "panes">;

/** One window's place in the workspace: the thread it has open and the state only it displays. */
export interface WindowView {
  selection: Selection;
  shown: Shown;
  /** The pane that was active last, which stays known while the window shows no thread. */
  pane?: string;
  workspace?: { base: Workspace; selection: Selection; value: Workspace };
  snapshot?: { base: Snapshot; value: Snapshot };
}

function selectionOf(workspace: Workspace): Selection {
  const project = workspace.selectedProject;
  return { project, thread: workspace.projects.find(p => p.id === project)?.selectedConversation };
}

function withSelection(workspace: Workspace, { project, thread }: Selection): Workspace {
  const target = workspace.projects.find(p => p.id === project);
  const moved = target && target.selectedConversation !== thread;
  if (workspace.selectedProject === project && !moved) return workspace;
  return { ...workspace, selectedProject: project,
    projects: moved ? workspace.projects.map(p => p === target ? { ...p, selectedConversation: thread } : p) : workspace.projects };
}

/** Another window can archive, delete or move the thread this one shows. */
function follow(previous: Workspace, next: Workspace, selection: Selection, panes?: PaneSplit): Selection {
  const owner = (workspace: Workspace, id = selection.thread) => id ? findOpen(workspace, id)?.project : undefined;
  const project = owner(next);
  if (project) return project.id === selection.project ? selection : { ...selection, project: project.id };
  if (!owner(previous)) return selection;
  for (const id of paneThreads(panes)) {
    const other = owner(next, id);
    if (other) return { project: other.id, thread: id };
  }
  const rest = next.projects.find(p => p.id === selection.project && !p.detached);
  return rest ? { project: rest.id, thread: rest.conversations.find(t => !t.archived)?.id } : {};
}

/** Shows the selected thread in the last active pane unless it already has one, and closes the panes of threads that are gone. */
function keepPanes(panes: PaneSplit, active: string | undefined, shown: string, workspace: Workspace): PaneSplit | undefined {
  const threads = paneThreads(panes);
  let tree: PaneTree | undefined = threads.includes(shown) ? panes
    : replacePane(panes, active && threads.includes(active) ? active : threads[0]!, shown);
  for (const id of paneThreads(tree)) if (tree && !findOpen(workspace, id)) tree = removePane(tree, id);
  return typeof tree === "string" ? undefined : tree;
}

/** Every window edits the same workspace and keeps its own selection in a view. */
export class WorkspaceState {
  private current: Snapshot;
  private focused: WindowView;
  private readonly views = new Set<WindowView>();
  private readonly caller = new AsyncLocalStorage<WindowView | undefined>();
  private readonly listeners = new Set<(snapshot: Snapshot) => void>();

  constructor(readonly store: WorkspaceStore, workspace: Workspace) {
    this.current = { workspace, threads: {}, revision: 0, threadLinkScope: this.scope(workspace) };
    const { thread } = selected(workspace);
    this.focused = { selection: selectionOf(workspace), shown: { draftListing: draftListing(thread) }, pane: thread?.id };
    this.views.add(this.focused);
  }

  private scope(workspace: Workspace) {
    return workspace.threadLinkID ? createHash("sha256")
      .update(workspace.threadLinkID + "/" + realpathSync(this.store.root)).digest("hex") : undefined;
  }

  /** The window whose request is running, or the last focused one. A closed window's work continues in the latter. */
  view = () => {
    const caller = this.caller.getStore();
    return caller && this.views.has(caller) ? caller : this.focused;
  };

  /** Runs a window's request so that it reads and changes that window's selection. */
  in<T>(view: WindowView, run: () => T): T { return this.caller.run(view, run); }

  /** Starts another window on the thread the current one has active, without its split. */
  openView(): WindowView {
    const { selection, shown: { draftListing }, pane } = this.view();
    const view: WindowView = { selection, shown: { draftListing }, pane };
    this.views.add(view);
    return view;
  }

  closeView(view: WindowView) {
    if (this.views.size === 1 || !this.views.delete(view)) return;
    if (view === this.focused) this.focused = [...this.views].at(-1)!;
    // The set of open threads changed, even if the remaining windows' selections did not.
    this.publish({ workspace: { ...this.current.workspace } });
  }

  focusView(view: WindowView) {
    if (view === this.focused || !this.views.has(view)) return;
    const { selection } = this.focused;
    this.focused = view;
    if (!isDeepStrictEqual(selection, view.selection)) this.publish({});
  }

  isOpen = (view: WindowView) => this.views.has(view);
  /** The threads on screen in any window. */
  viewed = () => new Set([...this.views].flatMap(view => shownThreads({ workspace: this.workspaceIn(view), panes: view.shown.panes })));

  private workspaceIn(view: WindowView) {
    const { selection, workspace: cached } = view;
    const base = this.current.workspace;
    if (cached?.base === base && cached.selection === selection) return cached.value;
    const value = withSelection(base, selection);
    view.workspace = { base, selection, value };
    return value;
  }

  snapshot = () => {
    const view = this.view();
    if (view.snapshot?.base !== this.current) {
      view.snapshot = { base: this.current, value: { ...this.current, ...view.shown, workspace: this.workspaceIn(view) } };
    }
    return view.snapshot!.value;
  };
  workspace = () => this.workspaceIn(this.view());
  thread = (id: string) => this.current.threads[id] ?? emptyState();
  busy = (id: string) => isBusy(this.current.threads[id]);

  subscribe(listener: (snapshot: Snapshot) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  publish(changes: Partial<Omit<Snapshot, "revision">>) {
    const view = this.view();
    const shared = { ...changes };
    for (const key of ["draftListing", "githubPullRequest", "panes"] as const) {
      if (!(key in shared)) continue;
      view.shown = { ...view.shown, [key]: shared[key] };
      delete shared[key];
    }
    this.current = { ...this.current, ...shared, revision: this.current.revision + 1 };
    // Listeners serve every window, so their timers and requests must not inherit this one's selection.
    this.caller.run(undefined, () => {
      for (const listener of this.listeners) listener(this.snapshot());
    });
  }

  update(id: string, patch: Partial<ThreadState>) {
    this.publish({ threads: { ...this.current.threads, [id]: { ...this.thread(id), ...patch } } });
  }

  edit = (change: (workspace: Workspace) => void) => {
    const caller = this.view();
    const previous = this.workspace();
    const next = structuredClone(previous);
    change(next);
    pinStartingModels(previous, next);
    if (next.projects.length && !next.threadLinkID) next.threadLinkID = crypto.randomUUID().toUpperCase();
    const selections = new Map([...this.views].map(view =>
      [view, view === caller ? selectionOf(next) : follow(previous, next, view.selection, view.shown.panes)]));
    this.store.save(withSelection(next, selections.get(this.focused)!));
    for (const [view, selection] of selections) {
      const { thread } = selected(withSelection(next, selection));
      const { draftListing: listing, panes } = view.shown;
      view.selection = selection;
      view.shown = { ...view.shown, draftListing: thread?.isDraft && thread.id === listing?.id ? listing : draftListing(thread),
        panes: thread && panes ? keepPanes(panes, view.pane, thread.id, next) : panes };
      if (thread) view.pane = thread.id;
    }
    this.publish({ workspace: next, threadLinkScope: this.scope(next) });
  };

  editThread(id: string, change: (thread: Conversation) => void) {
    this.edit(data => change(locate(data, id).thread));
  }

  writable(id: string) {
    const { project, thread } = locate(this.workspace(), id);
    if (project.detached || thread.archived || thread.providerSubagent || thread.importedPiSessionID) {
      throw new Error("This thread is unavailable or read-only.");
    }
    return { project, thread };
  }
}
