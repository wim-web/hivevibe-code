import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { awaitsFirstSend, effectiveModel, locate, selected, type Conversation, type Snapshot, type ThreadState, type Workspace } from "../domain";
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

export class WorkspaceState {
  private current: Snapshot;
  private readonly listeners = new Set<(snapshot: Snapshot) => void>();

  constructor(readonly store: WorkspaceStore, workspace: Workspace) {
    const { thread } = selected(workspace);
    this.current = { workspace, threads: {}, revision: 0, threadLinkScope: this.scope(workspace), draftListing: draftListing(thread) };
  }

  private scope(workspace: Workspace) {
    return workspace.threadLinkID ? createHash("sha256")
      .update(workspace.threadLinkID + "/" + realpathSync(this.store.root)).digest("hex") : undefined;
  }

  snapshot = () => this.current;
  workspace = () => this.current.workspace;
  thread = (id: string) => this.current.threads[id] ?? emptyState();
  busy = (id: string) => isBusy(this.current.threads[id]);

  subscribe(listener: (snapshot: Snapshot) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  publish(changes: Partial<Omit<Snapshot, "revision">>) {
    this.current = { ...this.current, ...changes, revision: this.current.revision + 1 };
    for (const listener of this.listeners) listener(this.current);
  }

  update(id: string, patch: Partial<ThreadState>) {
    this.publish({ threads: { ...this.current.threads, [id]: { ...this.thread(id), ...patch } } });
  }

  edit = (change: (workspace: Workspace) => void) => {
    const previous = this.workspace();
    const next = structuredClone(previous);
    change(next);
    pinStartingModels(previous, next);
    if (next.projects.length && !next.threadLinkID) next.threadLinkID = crypto.randomUUID().toUpperCase();
    const after = selected(next).thread;
    const listing = after?.isDraft && after.id === this.current.draftListing?.id
      ? this.current.draftListing : draftListing(after);
    this.store.save(next);
    this.publish({ workspace: next, draftListing: listing, threadLinkScope: this.scope(next) });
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
