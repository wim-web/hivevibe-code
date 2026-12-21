import { sidebarProjects } from "../workspace/project-order";
import { openThreadGroups, threadOrigins, threadParents, threadSections } from "../workspace/thread-tree";
import { hostname } from "node:os";
import { isDeepStrictEqual } from "node:util";
import type { AccountLimits, AppCommand, LinkedItem, Machine, Message, ModelName, ShelfRow, ThreadList, ThreadRow, ThreadState as RemoteState } from "../../../Remote/src/shared/protocol";
import { worktreeProgress } from "../chat/worktreeLaunch";
import { effectiveModel, interruptibleTurn, isCodexCloud, workingDirectory, type ChatMessage, type Conversation, type ModelSettings, type Project, type Snapshot, type ThreadState } from "../domain";
import { parseGithubLocation, type GithubLinks } from "../github/contract";
import { t } from "../i18n";
import { cloudLabel } from "../providers/model";
import { visualizationReferences } from "./markdownReferences";
import { modelChip, permissionChip, providerLogo } from "./presentation";
import { projectMonogram } from "./projectMonogram";
import { canSnoozeConversation, compareSidebarOrder, remoteGithubAvailable, remoteThread, remoteTime } from "./threadRows";

export interface FeedOptions {
  snapshot: () => Snapshot;
  layout?: () => { grouped?: boolean; multiline?: boolean; machine?: Machine };
  limits?: () => AccountLimits[];
  model?: (settings: ModelSettings) => ModelName;
  watchThread?: (threadID: string) => void | Promise<void>;
  readLinks?: (threadID: string) => GithubLinks;
  clock?: () => number;
}

export interface MessageSource {
  project: Project;
  thread: Conversation;
  message: ChatMessage;
  shown: Message;
}

function monogram(project: Project): string {
  const icon = project.icon;
  if (icon && typeof icon === "object") {
    for (const key of ["emoji", "monogram"] as const) {
      const value: unknown = key in icon ? (icon as Record<string, unknown>)[key] : undefined;
      if (value && typeof value === "object" && "_0" in value && typeof value._0 === "string" && value._0) return value._0;
    }
  }
  return projectMonogram(projectTitle(project));
}

function projectTitle(project: Project): string {
  return project.kind === "scratch" && project.title === "No project" ? t("No project", "プロジェクトなし") : project.title;
}

function threadTitle(thread: Conversation): string {
  return thread.title === "New thread" || thread.title === "New conversation"
    ? t("New thread", "新しいスレッド") : thread.title;
}

function threadState(snapshot: Snapshot, thread: Conversation): ThreadState | undefined {
  return snapshot.threads[thread.id];
}

function working(state: ThreadState | undefined): boolean {
  return state?.phase === "running" || state?.phase === "stopping";
}

function rowStatus(thread: Conversation, state: ThreadState | undefined, woke: boolean, subagents: number): ThreadRow["status"] {
  if (state?.toolApprovals?.length || (thread.automationRun?.stage && "waitingForApproval" in thread.automationRun.stage)) return "approval";
  if (state?.agentQuestions?.length) return "input";
  if ((thread.worktreeLaunch && !thread.worktreeLaunch.failure) || state?.phase === "starting") return "preparing";
  if (working(state)) return "working";
  if (subagents > 0) return "waiting";
  if (thread.worktreeLaunch?.failure || thread.unseenTurnEnd === "failed" || state?.phase === "failed") return "failed";
  if (woke) return "woke";
  if (thread.unseenTurnEnd === "done") return "done";
}

function linkedBadges(thread: Conversation): Pick<ThreadRow, "pullRequest" | "issues"> {
  const pullRequests = thread.linkedPullRequests ?? [];
  const first = pullRequests[0];
  const number = first && parseGithubLocation(first.reference)?.ref.number;
  const issues = thread.linkedIssues ?? [];
  const issue = issues[0];
  const issueNumber = issue && parseGithubLocation(issue.reference)?.ref.number;
  return {
    pullRequest: first && number ? {
      text: pullRequests.length === 1 ? `#${number}` : `+${pullRequests.length}`,
      state: first.snapshot?.state === "unknown" ? undefined : first.snapshot?.state,
      checks: first.snapshot?.checks === "none" || first.snapshot?.checks === "unknown" ? undefined : first.snapshot?.checks,
      label: pullRequests.length === 1 ? first.title : t(`${pullRequests.length} pull requests`, `${pullRequests.length}件のプルリクエスト`),
    } : undefined,
    issues: issue && issueNumber ? {
      text: issues.length === 1 ? `#${issueNumber}` : `+${issues.length}`,
      label: issues.length === 1 ? issue.title : t(`${issues.length} issues`, `${issues.length}件の Issue`),
    } : undefined,
  };
}

function linkedItems(thread: Conversation, readLinks?: FeedOptions["readLinks"]): LinkedItem[] {
  // The live checks can advance without changing the persisted sidebar badge.
  const { pullRequests, issues } = readLinks?.(thread.id) ?? { pullRequests: thread.linkedPullRequests ?? [], issues: thread.linkedIssues ?? [] };
  return [...pullRequests, ...issues].flatMap(({ reference, title, snapshot }) => {
    const ref = parseGithubLocation(reference)?.ref;
    if (!ref) return [];
    return [{ ref, title, stats: snapshot?.stats, state: snapshot?.state === "unknown" ? undefined : snapshot?.state,
      checks: snapshot?.checks === "unknown" || snapshot?.checks === "none" ? undefined : snapshot?.checks }];
  });
}

function row(
  snapshot: Snapshot, project: Project, thread: Conversation, clock: number, subagents: number,
): ThreadRow {
  const state = threadState(snapshot, thread);
  const wakesAt = thread.snoozedUntil && thread.snoozedUntil > clock ? thread.snoozedUntil : undefined;
  const woke = thread.snoozedUntil !== undefined && wakesAt === undefined && thread.shelf !== "settled";
  const status = rowStatus(thread, state, woke, subagents);
  const currentThread = snapshot.workspace.selectedProject === project.id ? project.selectedConversation : undefined;
  const unsent = currentThread !== thread.id && !thread.composerSubmission
    && (Boolean(thread.composerText?.trim()) || Boolean(thread.composerAttachments?.length));
  return {
    id: thread.id, title: threadTitle(thread), status,
    readOnly: thread.providerSubagent || thread.importedPiSessionID ? true : undefined, updatedAt: remoteTime(thread.lastActiveAt),
    receded: status !== "input" && status !== "failed" && status !== "woke" && status !== "done"
      && (status !== "approval" || (!woke && thread.unseenTurnEnd !== "done")) ? true : undefined,
    workingSince: remoteTime(state?.workingSince), wakesAt: remoteTime(wakesAt),
    pinned: thread.shelf === "pinned" ? true : undefined, unsent: unsent || undefined,
    terminals: snapshot.terminalJobs?.[thread.id] || undefined, subagents: subagents || undefined,
    ...linkedBadges(thread), provider: providerLogo(effectiveModel(snapshot.workspace, project, thread).provider),
    canSnooze: canSnoozeConversation(thread, state, currentThread === thread.id, clock) || undefined,
  };
}

export function buildThreadList(snapshot: Snapshot, clock: number, layout: ReturnType<NonNullable<FeedOptions["layout"]>>, chip = modelChip): ThreadList {
  const { workspace } = snapshot;
  const grouped = layout.grouped ?? false;
  const projects = workspace.projects.filter((project) => !project.detached);
  const scratch = projects.find((project) => project.kind === "scratch");
  const folders = sidebarProjects(workspace);
  const threads = projects.flatMap((project) => project.conversations.map((thread) => ({ project, thread })));
  const subagents = new Map<string, number>();
  for (const { thread } of threads) {
    const agent = thread.providerSubagent;
    if (agent && (agent.status === "pending" || agent.status === "running" || agent.status === "waiting")) {
      subagents.set(agent.parentThreadID, (subagents.get(agent.parentThreadID) ?? 0) + 1);
    }
  }

  const active: { thread: Conversation; value: ShelfRow }[] = [];
  const pinned: { thread: Conversation; value: ShelfRow }[] = [];
  const snoozed: ShelfRow[] = [];
  const settled: ShelfRow[] = [];
  const folderRows = new Map<string, { thread: Conversation; fields: ThreadRow }[]>();
  const origin = threadOrigins(workspace);
  const parentOf = threadParents(workspace);
  const groupIDs = new Set(workspace.threadGroups?.map((group) => group.id));
  threads.filter(({ thread }) => !thread.archived && !thread.isDraft && !thread.providerSubagent?.nativeID)
    .sort((a, b) => (b.thread.lastActiveAt ?? -Infinity) - (a.thread.lastActiveAt ?? -Infinity))
    .forEach(({ project, thread }) => {
      const parent = parentOf(thread);
      const fields: ThreadRow = { ...row(snapshot, project, thread, clock, subagents.get(thread.id) ?? 0),
        groupID: thread.threadGroupID && groupIDs.has(thread.threadGroupID) ? thread.threadGroupID : undefined,
        origin: parent && { kind: parent.kind, title: threadTitle(parent.thread), state: parent.state, separated: parent.separated || undefined } };
      const projectID = project.kind === "scratch" ? scratch?.id ?? project.id : project.id;
      const value: ShelfRow = { ...fields, project: projectTitle(project), projectID, monogram: monogram(project) };
      if (fields.wakesAt !== undefined) snoozed.push(value);
      else if (thread.shelf === "settled") settled.push(value);
      else if (thread.shelf === "pinned") pinned.push({ thread, value });
      else if (grouped) {
        const rows = folderRows.get(projectID) ?? [];
        rows.push({ thread, fields });
        folderRows.set(projectID, rows);
      } else active.push({ thread, value });
    });

  const groups = workspace.projectGroups?.flatMap((group) => {
    const projects = folders.filter((project) => project.kind === "scratch" ? group.includesScratch : group.projectIDs.includes(project.id))
      .map((project) => project.id);
    return projects.length ? [{ id: group.id, name: group.name, projects }] : [];
  });
  return {
    grouped, multiline: layout.multiline ?? false, machine: layout.machine ?? { kind: "server", label: hostname() || t("This Mac", "この Mac") },
    pinned: pinned.sort((a, b) => compareSidebarOrder(a.thread, b.thread, "pinned")).map(({ value }) => value),
    active: active.sort((a, b) => compareSidebarOrder(a.thread, b.thread, "active")).map(({ value }) => value),
    projects: folders.map((folder) => ({
      id: folder.id, title: projectTitle(folder), monogram: monogram(folder),
      threads: threadSections(workspace, folder, folderRows.get(folder.id) ?? [], origin).flatMap(({ nodes }) => nodes.flatMap(({ row, children }) =>
        [row.fields, ...children.map(({ fields }) => ({ ...fields, under: row.thread.id }))])),
      threadGroups: grouped ? openThreadGroups(workspace, folder).map(({ id, name }) => ({ id, name })) : undefined,
      scratch: folder === scratch ? true : undefined,
      model: folder === scratch ? undefined : chip(effectiveModel(workspace, folder)),
    })),
    snoozed: snoozed.sort((a, b) => (a.wakesAt ?? Infinity) - (b.wakesAt ?? Infinity)), settled,
    groups: groups?.length ? groups : undefined, scratchModel: chip(effectiveModel(workspace)),
  };
}

function remoteMessage(message: ChatMessage): Message | undefined {
  if (message.idleCompaction) return;
  const names = message.attachments?.map(({ name }) => name);
  const widget = message.role === "assistant" && Boolean(message.widget);
  if (!message.text && !names?.length && !widget) return;
  const images = message.role === "user" ? message.attachments?.flatMap((attachment, index) =>
    attachment.hasImage ? [{ index, id: attachment.id }] : []) : undefined;
  const visualizations = message.role === "assistant" && !widget
    ? visualizationReferences(message.text).map(({ line, title }) => ({ line, title })) : undefined;
  return {
    id: message.id, role: message.role, text: message.text, progress: message.isProgress || undefined,
    canFork: message.role === "assistant" && !widget && !message.isProgress && !message.incompleteReply && message.canFork || undefined,
    incomplete: message.incompleteReply, attachments: names?.length ? names : undefined,
    imageAttachments: images?.length ? images : undefined, widget: widget || undefined,
    visualizations: visualizations?.length ? visualizations : undefined,
  };
}

function availableThreadState(snapshot: Snapshot, project: Project, thread: Conversation, options: FeedOptions): RemoteState {
  const state = threadState(snapshot, thread);
  const approval = state?.toolApprovals?.[0];
  const question = state?.agentQuestions?.find(item => !item.secret) ?? state?.agentQuestions?.[0];
  const interruptTurnID = interruptibleTurn(thread, state);
  const recorded = new Set(state?.messages.flatMap((message) => message.queuedID?.toUpperCase() ?? []) ?? []);
  const queued = thread.queuedMessages?.filter((item) => !recorded.has(item.id.toUpperCase()))
    .map((item) => ({
      id: item.id, text: item.text, attachments: item.attachments?.length ? item.attachments.map(({ name }) => name) : undefined,
      delivery: state?.queueDelivery?.[item.id],
      canInterrupt: interruptTurnID && item.remoteDeviceID && !state?.queueDelivery?.[item.id] ? true : undefined,
    }));
  const settings = effectiveModel(snapshot.workspace, project, thread);
  const providerSubagent = thread.providerSubagent;
  const current = providerSubagent?.model ? { ...settings, model: providerSubagent.model } : settings;
  const cloud = isCodexCloud(thread);
  const chip = cloud ? modelChip({ ...current, thinkingLevel: undefined, options: undefined }) : (options.model ?? modelChip)(current);
  if (providerSubagent?.effort) chip.effort = providerSubagent.effort;
  const phase = state?.phase === "starting" ? "connecting" : state?.phase === "running" || state?.phase === "stopping" ? state.phase : "ready";
  return {
    title: threadTitle(thread), project: projectTitle(project), projectID: project.kind ? null : project.id, monogram: monogram(project),
    forkOrigin: thread.forkOrigin && remoteThread(snapshot.workspace, thread.forkOrigin.threadID)?.thread.id,
    github: remoteGithubAvailable(project, thread) ? linkedItems(thread, options.readLinks) : undefined,
    phase, interruptTurnID, worktree: worktreeProgress(thread, state?.messages ?? []),
    activity: state?.activity || undefined, workingSince: remoteTime(state?.workingSince),
    approval: approval ? { id: approval.requestID, title: approval.title?.trim() || t(`Allow ${approval.tool}?`, `${approval.tool} を許可しますか？`),
      directory: workingDirectory(project, thread), details: approval.details } : undefined,
    question: question?.secret ? { questions: [t("The agent is asking for a secret.", "エージェントがシークレットを求めています。")] }
      : question ? {
        questions: question.questions.map(({ header, prompt }) => [header, prompt].filter(Boolean).join(": ")),
        form: { requestID: question.scope.requestID, questions: question.questions },
      } : undefined,
    error: state?.error !== thread.worktreeLaunch?.failure ? state?.error : undefined, queued: queued?.length ? queued : undefined,
    queuePaused: queued?.length && state?.queuePaused !== false ? true : undefined,
    model: cloud ? { ...chip, name: cloudLabel(thread) + " · " + chip.name } : chip,
    permission: permissionChip(snapshot.workspace, project, thread, settings),
    readOnly: providerSubagent ? t("Runs on its own", "独立して実行されます")
      : thread.importedPiSessionID ? t("Imported Pi session · Read only", "インポートしたPiセッション · 読み取り専用") : undefined,
  };
}

interface Watch {
  transcript?: ChatMessage[];
  messages: Message[];
  partial: string;
  state?: RemoteState;
}

export class RemoteThreadFeed {
  private readonly watched = new Map<string, Watch>();
  private listening = false;
  private timer?: NodeJS.Timeout;
  private wakes?: NodeJS.Timeout;
  private list?: ThreadList;
  private limits: AccountLimits[] = [];
  private stopped = false;

  constructor(private readonly options: FeedOptions, private readonly send: (command: AppCommand) => void) {}

  setListening(listening: boolean): void {
    if (listening === this.listening) return;
    this.listening = listening;
    clearTimeout(this.wakes);
    if (listening) this.changed();
  }

  watch(threadID: string): void {
    const id = threadID.toUpperCase();
    const snapshot = this.options.snapshot();
    this.watched.set(id, { messages: [], partial: "" });
    this.sendThread(snapshot, id);
    const scope = remoteThread(snapshot.workspace, id);
    if (!scope || !this.options.watchThread) return;
    void Promise.resolve().then(() => {
      if (this.watched.has(id)) return this.options.watchThread?.(scope.thread.id);
    }).then(() => this.changed(), () => {});
  }

  unwatch(threadID: string): void {
    this.watched.delete(threadID.toUpperCase());
  }

  changed(): void {
    if (this.stopped || this.timer || (!this.listening && !this.watched.size)) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, 150);
    this.timer.unref();
  }

  flush(): void {
    if (this.stopped) return;
    const snapshot = this.options.snapshot();
    if (this.listening) {
      const clock = this.options.clock?.() ?? Date.now();
      const list = buildThreadList(snapshot, (clock - Date.UTC(2001, 0, 1)) / 1000,
        this.options.layout?.() ?? {}, this.options.model);
      if (!isDeepStrictEqual(this.list, list)) {
        this.list = list;
        this.send({ type: "threads", ...list });
      }
      const limits = this.options.limits?.() ?? [];
      if (!isDeepStrictEqual(this.limits, limits)) {
        this.limits = limits;
        this.send({ type: "limits", accounts: limits });
      }
      clearTimeout(this.wakes);
      const next = list.snoozed[0]?.wakesAt;
      if (next !== undefined) {
        this.wakes = setTimeout(() => this.changed(), Math.max(1, Math.min(next - clock, 2_147_483_647)));
        this.wakes.unref();
      }
    }
    for (const threadID of this.watched.keys()) this.sendThread(snapshot, threadID);
  }

  private sendThread(snapshot: Snapshot, threadID: string): void {
    const watch = this.watched.get(threadID);
    if (!watch) return;
    // A new thread can be watched as soon as its first message is submitted. Until it is recorded,
    // the normal draft restrictions still apply to commands, history loading and file access.
    const scope = remoteThread(snapshot.workspace, threadID, { includeWorktreeLaunch: true });
    const data = scope ? threadState(snapshot, scope.thread) : undefined;
    const state: RemoteState = scope ? availableThreadState(snapshot, scope.project, scope.thread, this.options)
      : { missing: true, phase: "ready" };
    const transcript = data?.messages;
    const messages = transcript === watch.transcript ? watch.messages : transcript?.flatMap((message) => remoteMessage(message) ?? []) ?? [];
    let from = 0;
    while (from < Math.min(messages.length, watch.messages.length) && isDeepStrictEqual(messages[from], watch.messages[from])) from++;
    const partial = data?.partial ?? "";
    const partialFrom = partial.startsWith(watch.partial) ? watch.partial.length : 0;
    if (from !== messages.length || from !== watch.messages.length || partial !== watch.partial || !isDeepStrictEqual(state, watch.state)) {
      this.send({ type: "thread", threadID, ...state, from, messages: messages.slice(from), partialFrom, partial: partial.slice(partialFrom) });
    }
    this.watched.set(threadID, { state, transcript, messages, partial });
  }

  messageSource(threadID: string, messageID: string): MessageSource | undefined {
    const snapshot = this.options.snapshot();
    const watch = this.watched.get(threadID.toUpperCase());
    const shown = watch?.messages.find((entry) => entry.id === messageID);
    const scope = remoteThread(snapshot.workspace, threadID);
    if (!shown || !scope) return;
    const message = threadState(snapshot, scope.thread)?.messages.find((entry) => entry.id === messageID);
    if (message && isDeepStrictEqual(shown, remoteMessage(message))) return { ...scope, message, shown };
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    clearTimeout(this.wakes);
    this.watched.clear();
  }
}
