import { isDeepStrictEqual } from "node:util";
import { effectiveModel, now, selected, threadContextRecordSchema, uuid, type ChatMessage } from "../domain";
import { agentFamily, enabled } from "../providers/model";
import {
  cacheCompactionWindow, isCompactionCommand, recordContextCompaction, recordContextUsage, reportedContextUsage,
  returnCompactionTokens, type SessionEvent, type ThreadContextRecord,
} from "../sessions";
import { needsDelivery } from "../tasks/contract";
import { contextUsageName as usageFile, encodeJSON, object, parseJSON } from "../workspace/index-format";
import { WorkspaceDirectory } from "../workspace/io";
import type { WorkspaceState } from "./state";

type ContextEvent = Extract<SessionEvent, { type: "contextUsage" | "contextCompaction" | "contextWindow" }>;
const maximumTimeoutMs = 2 ** 31 - 1;

export class ThreadContexts {
  private readonly files: WorkspaceDirectory;
  private readonly records = new Map<string, ThreadContextRecord>();
  private readonly modelWindows = new Map<string, Map<string, number>>();
  private readonly pending = new Map<string, { provider: string; start: number }>();
  private readonly unsubscribe: () => void;
  private timer?: ReturnType<typeof setTimeout>;
  private timerAt?: number;
  private returnCheck?: { id: string; at: number };
  private saveTimer?: ReturnType<typeof setTimeout>;
  private dirty = false;
  private disposed = false;

  constructor(
    private readonly state: WorkspaceState,
    private readonly dispatch: (threadID: string) => void,
    private readonly canDispatch: (threadID: string) => boolean = () => true,
  ) {
    this.files = WorkspaceDirectory.open(state.store.root);
    try {
      const data = this.files.read(usageFile);
      const saved = data && object(parseJSON(data));
      for (const [id, value] of Object.entries(saved ?? {})) {
        const key = uuid.safeParse(id);
        const record = threadContextRecordSchema.safeParse(value);
        if (key.success && record.success) this.records.set(key.data, record.data);
      }
    } catch {
      // A context file that cannot be read never prevents opening the workspace.
    }
    let workspace = state.workspace();
    this.unsubscribe = state.subscribe(snapshot => {
      if (workspace === snapshot.workspace) return;
      workspace = snapshot.workspace;
      const id = selected(workspace).thread?.id;
      if (id) this.hydrate(id);
      else if (this.returnCheck) {
        this.returnCheck = undefined;
        this.schedule();
      }
    });
  }

  windows(provider: string): Record<string, number> | undefined {
    const windows = this.modelWindows.get(provider);
    return windows && Object.fromEntries(windows);
  }

  receive(id: string, provider: string, event: ContextEvent) {
    if (this.disposed) return;
    if (event.type === "contextWindow") {
      if (!provider || !event.model || event.tokens <= 0) return;
      const windows = this.modelWindows.get(provider) ?? new Map<string, number>();
      windows.set(event.model, event.tokens);
      this.modelWindows.set(provider, windows);
      return;
    }
    if (!this.location(id)) return;
    const previous = this.records.get(id);
    if (event.type === "contextUsage") {
      this.set(id, provider ? recordContextUsage(previous, provider, event.usage, now()) : undefined);
    } else if (provider) {
      this.set(id, recordContextCompaction(previous, provider, event.afterTokens, now()));
    }
    this.hydrate(id);
  }

  hydrate(id: string) {
    if (this.disposed) return;
    const location = this.location(id);
    if (!location) return;
    const { thread, provider } = location;
    const candidate = this.records.get(id);
    const own = candidate?.provider === provider ? candidate : undefined;
    const source = thread.forkOrigin?.sourceContext;
    const reading = own?.reading ?? (source?.provider === provider ? source.reading : undefined);
    const usage = reportedContextUsage({ provider, reading, compaction: own?.compaction });
    const returning = this.returnRecord(id);
    const tokens = returning && returnCompactionTokens(returning.record, returning.mode, now());
    if (selected(this.state.workspace()).thread?.id === id) {
      const waiting = returning && tokens === undefined &&
        returnCompactionTokens(returning.record, returning.mode, Infinity) !== undefined;
      this.returnCheck = waiting
        ? { id, at: this.returnCheck?.id === id ? this.returnCheck.at : now() + 60 }
        : undefined;
      this.schedule();
    }
    const current = this.state.thread(id);
    if (!isDeepStrictEqual(current.contextUsage, usage) || current.compactBeforeSendTokens !== tokens) {
      this.state.update(id, { contextUsage: usage, compactBeforeSendTokens: tokens });
    }
  }

  returnTokens(id: string): number | undefined {
    const returning = this.returnRecord(id);
    return returning && returnCompactionTokens(returning.record, returning.mode, now());
  }

  forkSource(id: string, messageID: string) {
    if (this.state.busy(id) || this.state.thread(id).messages.findLast(message => message.role === "assistant")?.id !== messageID) return;
    const record = this.records.get(id);
    if (record?.reading) return { provider: record.provider, reading: record.reading, compaction: undefined };
  }

  clear(id: string) {
    if (this.disposed) return;
    this.cancel(id);
    this.set(id, undefined);
    this.hydrate(id);
  }

  cancel(id: string) {
    if (this.returnCheck?.id === id) this.returnCheck = undefined;
    this.pending.delete(id);
    this.schedule();
  }

  arm(id: string, provider: string | undefined, history: ChatMessage[], completed: boolean) {
    if (this.disposed) return;
    this.pending.delete(id);
    const prompt = history.findLast(message => message.role === "user");
    if (completed && provider && prompt && !isCompactionCommand(prompt.text, prompt.attachments?.length)) {
      const window = this.window(id, provider, now());
      if (window) this.pending.set(id, { provider, start: window.start });
    }
    this.schedule();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribe();
    clearTimeout(this.timer);
    clearTimeout(this.saveTimer);
    this.pending.clear();
    try { this.save(); }
    finally { this.files.close(); }
  }

  private location(id: string) {
    const workspace = this.state.workspace();
    for (const project of workspace.projects) {
      const thread = project.conversations.find(candidate => candidate.id === id);
      if (!thread) continue;
      const { provider } = effectiveModel(workspace, project, thread);
      const mode = workspace.providers?.[provider]?.idleCompaction ?? workspace.idleCompaction ?? "onReturn";
      return { workspace, project, thread, provider, mode };
    }
  }

  private returnRecord(id: string) {
    if (this.disposed) return;
    const location = this.location(id);
    if (!location) return;
    const { workspace, project, thread, provider, mode } = location;
    const current = this.state.thread(id);
    const record = this.records.get(id);
    if (record?.provider !== provider || mode === "off" || !enabled(workspace, provider) ||
        workspace.dismissedResumeCompaction?.includes(provider) || project.detached || thread.archived || thread.isDraft ||
        thread.providerSubagent || thread.importedPiSessionID || thread.worktreeLaunch || thread.composerSubmission ||
        thread.queuedMessages?.length || current.phase !== "idle" || current.toolApprovals?.length || current.agentQuestions?.length) return;
    return { record, mode };
  }

  private window(id: string, expectedProvider: string, at: number) {
    const location = this.location(id);
    if (!location) return;
    const { workspace, project, thread, provider, mode } = location;
    if (project.detached || thread.isDraft || thread.importedPiSessionID || expectedProvider !== provider ||
        agentFamily(provider) !== "claude" || !enabled(workspace, provider) || mode !== "beforeCacheExpires") return;

    const record = this.records.get(id);
    const current = this.state.thread(id);
    const stage = thread.automationRun?.stage;
    const pendingRun = stage && ("queued" in stage || "fixQueued" in stage || "investigating" in stage || "fixing" in stage);
    const delegatedTasks = workspace.delegatedTasks ?? [];
    const pendingDelivery = delegatedTasks.some(task => task.projectID === project.id && task.parentThreadID === id && needsDelivery(task));
    const child = !!thread.providerSubagent || delegatedTasks.some(task => task.childThreadID === id && !!task.parentThreadID);
    const workingChild = project.conversations.some(({ providerSubagent: sub }) =>
      sub?.parentThreadID === id && (sub.status === "pending" || sub.status === "running" || sub.status === "waiting"));
    return cacheCompactionWindow(record, {
      archived: thread.archived, settled: thread.shelf === "settled", snoozed: (thread.snoozedUntil ?? -Infinity) > at, child,
      busy: current.phase !== "idle" || !!thread.queuedMessages?.length || !!thread.pullRequestWakes?.length ||
        pendingRun || pendingDelivery || !!thread.worktreeLaunch || !!thread.composerSubmission,
      waitingOnUser: !!current.toolApprovals?.length || !!current.agentQuestions?.length || !!stage && "waitingForApproval" in stage,
      pendingMergeBack: thread.contextTransfers?.some(transfer => transfer.status === "pending"),
      backgroundWork: !!current.backgroundTasks?.length || workingChild,
      onClaude: record?.provider === provider,
    }, at);
  }

  private schedule() {
    if (this.disposed) return;
    let next = this.returnCheck?.at ?? Infinity;
    for (const pending of this.pending.values()) next = Math.min(next, pending.start);
    if (next === this.timerAt) return;
    clearTimeout(this.timer);
    this.timerAt = next;
    this.timer = Number.isFinite(next)
      ? setTimeout(() => this.wake(), Math.min(maximumTimeoutMs, Math.max(0, Math.ceil((next - now()) * 1000))))
      : undefined;
    this.timer?.unref();
  }

  private wake() {
    this.timerAt = undefined;
    const at = now();
    if (this.returnCheck && this.returnCheck.at <= at) {
      const { id } = this.returnCheck;
      this.returnCheck = undefined;
      if (selected(this.state.workspace()).thread?.id === id) this.hydrate(id);
    }
    for (const [id, pending] of this.pending) {
      if (pending.start > at) continue;
      const window = this.window(id, pending.provider, now());
      if (window && window.start > at) {
        pending.start = window.start;
        continue;
      }
      this.pending.delete(id);
      if (window && this.canDispatch(id)) this.dispatch(id);
    }
    this.schedule();
  }

  private set(id: string, record: ThreadContextRecord | undefined) {
    if (record) this.records.set(id, record);
    else if (!this.records.delete(id)) return;
    this.dirty = true;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.save(), 1000);
    this.saveTimer.unref();
  }

  private save() {
    if (!this.dirty) return;
    const current = new Set(this.state.workspace().projects.flatMap(project => project.conversations.map(thread => thread.id)));
    try {
      this.files.write(usageFile, encodeJSON(Object.fromEntries([...this.records].filter(([id]) => current.has(id)))));
      this.dirty = false;
    } catch {
      // Retain the in-memory readings and retry on a later update or shutdown.
    }
  }
}
