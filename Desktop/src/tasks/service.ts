import { workspaceDate } from "../workspace/time";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ChatMessage, Conversation, ModelSettings, Project, Snapshot, ToolPermission, Workspace } from "../domain";
import { effectiveModel, isCodexCloud, locate, newID, now, permission, workingDirectory } from "../domain";
import { GitRepository, localPrefix } from "../git/repository";
import { prepareWorktree, recordBranchBase } from "../git/worktree";
import { orderedProjects } from "../workspace/project-order";
import type { ProviderList } from "../providers/contract";
import { accountName, agentFamily, enabled, localModel, modelSettings, offeredPermissions } from "../providers/model";
import {
  automationInputs, boundThread, canSchedule, delegationInputs, isTaskProject, needsDelivery, parseTarget, taskRequest, taskToolCancellationSchema,
  taskToolEventSchema, terminal, type AutomationRun, type AutomationTask, type Capabilities, type DelegateInput,
  type DelegatedTask, type GitHubContext, type ModelMenu, type TaskDraft, type TaskResponse, type TaskToolEvent,
} from "./contract";
import {
  completionPrompt, delegatedResult, delegationModel, delegationPrompt, fromRuntime, limit, localCapabilities, optionsFor,
  planSupported, readDelegation, replyOf, sameID, selections, toRuntime, waitingForChildren, type LinkedDelegation,
} from "./delegation";
import { eventInvestigation, GitHubAutomationReader, pollTaskEvents, type GitHubEventReader } from "./github-events";
import {
  concludeRun, configureTask, nextRun, queued, runStatusOf, settled, triggerAsTool, triggerFromTool, waitingOnChildren,
} from "./schedule";

export type TaskTurnOptions = {
  turnID: string;
  queuedID?: string;
  freshContext?: boolean;
  automationTaskID?: string;
  interactionMode?: "default" | "plan";
};
type TurnContext = { model: ModelSettings; permission: ToolPermission };
type OnWritten = (commit: () => void) => void;

export interface TaskServiceOptions {
  root: string;
  env?: NodeJS.ProcessEnv;
  linkScheme?: string;
  workspace(): Workspace;
  edit(change: (workspace: Workspace) => void): void;
  snapshot(): Snapshot;
  send(threadID: string, text: string, options: TaskTurnOptions): Promise<void>;
  stop(threadID: string): Promise<void> | void;
  approve(threadID: string, turnID: string, requestID: string, title: string, details: string, toolName: string, signal: AbortSignal): Promise<boolean>;
  readHistory?(threadID: string): Promise<ChatMessage[]>;
  providerMenu?(projectID: string): Promise<ModelMenu[]>;
  validatePrompt?(model: ModelSettings, text: string): Promise<void> | void;
  github?: GitHubEventReader;
  linked?: LinkedDelegation;
  clock?(): number;
  onError?(error: unknown): void;
  onRunResult?(threadID: string, kind: "approval" | "failed" | "done"): void;
}

export function modelMenuFromProviders(list: ProviderList): ModelMenu[] {
  return list.entries.flatMap((entry) => {
    const settings = entry.profiles[0];
    if (!entry.enabled || !settings || (!entry.signedIn && entry.kind !== "customEndpoint" && entry.status !== "checking")) return [];
    const models = entry.models.flatMap((model) => {
      if (entry.preferences.hiddenModels?.includes(model.id)) return [];
      const options = [...model.options ?? []];
      const efforts = model.efforts ?? model.levels;
      if (efforts?.length && !options.some(({ id }) => id === "reasoningEffort")) {
        options.push({
          id: "reasoningEffort", label: "Reasoning effort", type: "select",
          options: efforts.map((id) => ({ id, label: id })), currentValue: model.defaultEffort,
        });
      }
      return [{ id: model.id, label: model.name, options }];
    });
    for (const id of [settings.model, ...entry.preferences.customModels ?? []]) {
      if (!models.some((model) => model.id === id)) models.push({ id, label: id, options: [] });
    }
    return [{ settings, label: accountName(entry), models }];
  });
}

const unavailableTask = "Choose an existing scheduled task.";
const disconnectedMessage = "The app closed before this run finished.";
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const readyPhase = (phase: string | undefined) => phase == null || phase === "idle" || phase === "failed";

export class TaskService {
  private readonly shutdown = new AbortController();
  private readonly tools = new Map<string, { event: TaskToolEvent; controller: AbortController }>();
  private readonly jobs = new Map<string, AbortController>();
  private readonly activeThreads = new Set<string>();
  private readonly automationThreads = new Set<string>();
  private readonly deliveryRetryAt = new Map<string, number>();
  private readonly errors = new Map<string, string>();
  private readonly github: GitHubEventReader;
  private pendingDrain = false;
  private timer?: ReturnType<typeof setInterval>;
  private polling = false;
  private nextPollAt = -Infinity;

  constructor(private readonly options: TaskServiceOptions) {
    this.github = options.github ?? new GitHubAutomationReader(options.env ?? process.env);
  }

  private get workspace(): Workspace { return this.options.workspace(); }
  private get time(): number { return (this.options.clock ?? now)(); }
  private get scheme(): string { return this.options.linkScheme ?? "hvc"; }
  private findTask(id: string) { return this.workspace.automationTasks?.find((task) => sameID(task.id, id)); }
  private findChild(id: string) { return this.workspace.delegatedTasks?.find((task) => sameID(task.id, id)); }

  private project(id: string) {
    const project = this.workspace.projects.find((project) => sameID(project.id, id) && isTaskProject(project));
    if (!project) throw new Error("Choose a registered project.");
    return project;
  }

  private thread(id: string) {
    for (const project of this.workspace.projects) {
      const thread = project.conversations.find((thread) => sameID(thread.id, id));
      if (thread && !project.detached && !thread.archived) return { project, thread };
    }
    throw new Error("This thread is unavailable.");
  }

  start(): void {
    if (this.timer || this.shutdown.signal.aborted) return;
    this.recover();
    const tick = () => { void this.advance().catch((error) => this.options.onError?.(error)); };
    this.timer = setInterval(tick, 5000);
    this.timer.unref();
    tick();
  }

  dispose(): void {
    this.shutdown.abort();
    for (const { controller } of this.tools.values()) controller.abort();
    for (const controller of this.jobs.values()) controller.abort();
    clearInterval(this.timer);
  }

  private recover() {
    const interruptedRun = this.workspace.projects.some((project) => project.conversations.some(({ automationRun: run }) =>
      run && ("investigating" in run.stage || "fixing" in run.stage)));
    const unfinished = this.workspace.delegatedTasks?.some((task) => !task.remoteRequest && !terminal(task.status));
    if (!interruptedRun && !unfinished) return;
    this.options.edit((workspace) => {
      for (const project of workspace.projects) for (const thread of project.conversations) {
        const run = thread.automationRun;
        if (run && ("investigating" in run.stage || "fixing" in run.stage)) {
          run.stage = { failed: {} };
          run.failure = disconnectedMessage;
          updateRunRecord(workspace, thread, run);
        }
      }
      for (const task of workspace.delegatedTasks ?? []) {
        if (task.remoteRequest || terminal(task.status)) continue;
        if (task.cancelRequestedAt != null) {
          finishTask(task, "cancelled", this.time, task.cancelReason);
        } else if (task.status === "starting") {
          task.status = "queued";
        } else if (task.status !== "queued" && !task.waitingForChildResults) {
          finishTask(task, "interrupted", this.time, "The app closed while the delegated task was running.");
        }
      }
    });
  }

  async invoke(raw: unknown): Promise<TaskResponse> {
    const request = taskRequest.parse(raw);
    switch (request.kind) {
      case "save": {
        const previous = request.draft.id ? this.findTask(request.draft.id) : undefined;
        if (request.draft.id && !previous) throw new Error(unavailableTask);
        const task = await this.configured(request.draft, previous);
        this.save(task, previous);
        return { kind: "saved", task };
      }
      case "delete":
        this.delete(request.taskID);
        return { kind: "ok" };
      case "enable": {
        const existing = this.findTask(request.taskID);
        if (!existing) throw new Error(unavailableTask);
        if (existing.enabled !== request.enabled) {
          const updated = configureTask({ ...existing, enabled: request.enabled }, existing.id, existing, this.time);
          this.save(updated, existing);
        }
        return { kind: "ok" };
      }
      case "run": {
        const task = this.findTask(request.taskID);
        if (!task || "github" in task.trigger) throw new Error("Choose a scheduled task that runs by time.");
        const threadID = this.enqueue(task, true);
        if (!threadID) throw new Error("The previous run in this thread hasn’t finished yet.");
        this.wake();
        return { kind: "queued", threadID };
      }
      case "decideFix": {
        const { thread } = this.thread(request.threadID);
        const run = thread.automationRun;
        if (!run || !sameID(run.id, request.runID) || !("waitingForApproval" in run.stage) || !run.fixPrompt ||
            !readyPhase(this.options.snapshot().threads[thread.id]?.phase)) {
          throw new Error("This scheduled fix is no longer waiting for approval.");
        }
        this.updateRun(thread.id, run.id, (current) => {
          current.stage = request.approved ? { fixQueued: {} } : { declined: {} };
        });
        this.wake();
        return { kind: "ok" };
      }
      case "cancelChild": {
        const { thread } = this.thread(request.threadID);
        const task = this.findChild(request.taskID);
        if (!task || (task.parentThreadID !== thread.id && task.childThreadID !== thread.id)) {
          throw new Error("This delegated task does not belong to the thread.");
        }
        await this.cancelChild(task.id);
        return { kind: "ok" };
      }
      case "remoteThreadLink":
        return { kind: "link", url: await this.remoteThreadLink(request.threadID, request.taskID) };
      case "errors": return { kind: "errors", errors: Object.fromEntries(this.errors) };
      case "models": return { kind: "models", providers: await this.menu(this.project(request.projectID)) };
    }
  }

  private async menu(project: Project): Promise<ModelMenu[]> {
    if (this.options.providerMenu) return this.options.providerMenu(project.id);
    const workspace = this.workspace;
    const current = project.modelOverride ?? workspace.model;
    const ids = new Set([current.provider, ...Object.keys(workspace.providers ?? {})]);
    return [...ids].filter((provider) => enabled(workspace, provider)).map((provider) => {
      const model = provider === current.provider ? current.model : workspace.providers?.[provider]?.customModels?.[0];
      const settings = model
        ? provider === current.provider ? current : provider === "local" ? localModel(workspace, model) : modelSettings(provider, model)
        : undefined;
      const menu = new Set([settings?.model, ...workspace.providers?.[provider]?.customModels ?? []]);
      return settings && {
        settings, label: workspace.providers?.[provider]?.displayName ?? provider,
        models: [...menu].flatMap((id) => id ? [{ id, label: id, options: [] }] : []),
      };
    }).filter((entry) => entry != null);
  }

  private async configured(draft: TaskDraft, previous?: AutomationTask) {
    const project = this.project(draft.projectID);
    let model = draft.modelSelection;
    if (model && !isDeepStrictEqual(model, previous?.modelSelection)) {
      const entry = (await this.menu(project)).find(({ settings }) =>
        settings.provider === model?.provider && settings.piLoginProfile === model.piLoginProfile);
      if (!entry) throw new Error("Choose an available model.");
      model = delegationModel(this.workspace, [entry], entry.settings, entry.settings.provider, model.model, optionsFor(model));
    }
    return configureTask({ ...draft, projectID: project.id, modelSelection: model }, previous?.id ?? newID(), previous, this.time);
  }

  private save(task: AutomationTask, previous?: AutomationTask) {
    this.project(task.projectID);
    if (!isDeepStrictEqual(this.findTask(task.id), previous)) throw new Error("The scheduled task changed. Review it and try again.");
    const bound = boundThread(task);
    if (bound && (!sameID(bound, previous && boundThread(previous)) || previous?.projectID !== task.projectID)) {
      const { project, thread } = this.thread(bound);
      if (project.id !== task.projectID || isCodexCloud(thread) || thread.isDraft || thread.importedPiSessionID) {
        throw new Error("Choose a thread in the task’s project that isn’t archived.");
      }
      task.threadID = thread.id;
    }
    this.options.edit((workspace) => {
      const tasks = workspace.automationTasks ??= [];
      const index = tasks.findIndex(({ id }) => sameID(id, task.id));
      if (index < 0) tasks.push(task);
      else tasks[index] = task;
    });
    this.errors.delete(task.id);
  }

  private delete(id: string) {
    if (!this.findTask(id)) throw new Error(unavailableTask);
    this.options.edit((workspace) => { workspace.automationTasks = workspace.automationTasks?.filter((task) => !sameID(task.id, id)); });
    this.errors.delete(id);
  }

  private enqueue(task: AutomationTask, manual: boolean): string | undefined {
    let threadID: string | undefined;
    let unavailable: Error | undefined;
    this.options.edit((workspace) => {
      const current = workspace.automationTasks?.find(({ id }) => id === task.id);
      if (!current) return;
      const when = this.time;
      if (!manual && current.nextRunAt != null) current.nextRunAt = nextRun(current.trigger, when, current.nextRunAt);
      const project = workspace.projects.find(project => project.id === current.projectID && isTaskProject(project));
      const bound = boundThread(current);
      const existing = bound && project?.conversations.find(({ id }) => sameID(id, bound));
      if (!project || (bound && !existing) || (existing && existing.archived)) {
        const message = existing && existing.archived
          ? "The scheduled task’s thread is archived. Unarchive it to run the task there."
          : "The scheduled task’s project or thread is unavailable.";
        if (manual) throw new Error(message);
        current.lastRunStatus = "failed";
        unavailable = new Error(message);
        return;
      }
      if (existing && existing.automationRun && !settled(existing.automationRun.stage)) return;
      threadID = queueRun(project, current, when, existing || undefined);
    });
    if (unavailable) throw unavailable;
    return threadID;
  }

  async advance(): Promise<void> {
    if (this.shutdown.signal.aborted) return;
    for (const task of this.workspace.automationTasks ?? []) {
      if (!task.enabled || task.nextRunAt == null || task.nextRunAt > this.time) continue;
      try {
        this.enqueue(task, false);
        this.errors.delete(task.id);
      } catch (error) {
        this.errors.set(task.id, errorText(error));
      }
    }
    this.drain();
    if (!this.polling && this.nextPollAt <= this.time) {
      const tasks = this.workspace.automationTasks?.filter((task) => task.enabled && "github" in task.trigger) ?? [];
      if (!tasks.length) return;
      this.nextPollAt = this.time + 60;
      this.polling = true;
      try {
        for (const task of tasks) {
          this.shutdown.signal.throwIfAborted();
          await this.pollGitHub(task);
        }
      } finally {
        this.polling = false;
        this.wake();
      }
    }
  }

  private async pollGitHub(task: AutomationTask) {
    try {
      const project = this.project(task.projectID);
      const previous = structuredClone(task);
      const path = project.path;
      const result = await pollTaskEvents(this.github, path, previous, this.shutdown.signal);
      if (!result || this.shutdown.signal.aborted || !isDeepStrictEqual(previous, this.findTask(task.id))) return;
      if (this.project(task.projectID).path !== path) return;
      if (!isDeepStrictEqual(result.cursor, previous.cursor) || result.events.length) {
        this.options.edit((workspace) => {
          const target = workspace.projects.find(({ id }) => id === project.id)!;
          const job = workspace.automationTasks!.find(({ id }) => id === task.id)!;
          job.cursor = result.cursor;
          for (const event of result.events) queueRun(target, job, this.time, undefined, event);
        });
      }
      this.errors.delete(task.id);
    } catch (error) {
      if (!this.shutdown.signal.aborted && this.findTask(task.id)) this.errors.set(task.id, errorText(error));
    }
  }

  private updateRun(threadID: string, runID: string, change: (run: AutomationRun, thread: Conversation) => void) {
    let result: "approval" | "failed" | "done" | undefined;
    this.options.edit((workspace) => {
      const { thread } = locate(workspace, threadID);
      const run = thread.automationRun;
      if (!run || run.id !== runID) return;
      change(run, thread);
      updateRunRecord(workspace, thread, run);
      if ("waitingForApproval" in run.stage) result = "approval";
      else if ("failed" in run.stage) result = "failed";
      else if ("finished" in run.stage) result = "done";
    });
    if (result) this.options.onRunResult?.(threadID, result);
  }

  private updateChild(taskID: string, change: (task: DelegatedTask, workspace: Workspace) => void) {
    this.options.edit((workspace) => {
      const task = workspace.delegatedTasks?.find(({ id }) => id === taskID);
      if (task) change(task, workspace);
    });
  }

  private ready(thread: Conversation) {
    const state = this.options.snapshot().threads[thread.id];
    return !this.activeThreads.has(thread.id) && readyPhase(state?.phase) &&
      (!thread.queuedMessages?.length || state?.queuePaused);
  }

  private wake() {
    if (this.pendingDrain || this.shutdown.signal.aborted) return;
    this.pendingDrain = true;
    queueMicrotask(() => {
      this.pendingDrain = false;
      if (this.shutdown.signal.aborted) return;
      try { this.drain(); } catch (error) { this.options.onError?.(error); }
    });
  }

  private drain() {
    const workspace = this.workspace;
    const missingBindings = workspace.automationTasks?.some((task) => {
      const bound = boundThread(task);
      return bound && !workspace.projects.find(({ id }) => id === task.projectID)?.conversations.some(({ id }) => sameID(id, bound));
    });
    if (missingBindings) {
      this.options.edit((current) => {
        current.automationTasks = current.automationTasks?.filter((task) => {
          const bound = boundThread(task);
          return !bound || current.projects.find(({ id }) => id === task.projectID)?.conversations.some(({ id }) => sameID(id, bound));
        });
      });
    }
    for (const task of workspace.delegatedTasks ?? []) {
      if (terminal(task.status) || this.jobs.has(task.id)) continue;
      if (task.remoteRequest) {
        this.launch(task.id, (signal) => this.followRemote(task.id, signal));
      } else if (task.status === "queued") {
        this.launch(task.id, (signal) => this.runChild(task.id, signal));
      }
    }
    for (const project of workspace.projects) {
      if (project.detached) continue;
      for (const thread of project.conversations) {
        if (thread.archived || !this.ready(thread)) continue;
        const parentTask = workspace.delegatedTasks?.find(({ childThreadID }) => childThreadID === thread.id);
        if (parentTask?.cancelRequestedAt) continue;
        const delivery = workspace.delegatedTasks?.find((task) => task.parentThreadID === thread.id && needsDelivery(task));
        if (delivery && !thread.queuedMessages?.length && (this.deliveryRetryAt.get(delivery.id) ?? -Infinity) <= this.time) {
          this.launchThread(thread.id, (signal) => this.deliverChild(thread.id, delivery.id, signal));
          continue;
        }
        const run = thread.automationRun;
        if (run && waitingOnChildren(run.stage) && !waitingForChildren(workspace, thread.id)) {
          this.updateRun(thread.id, run.id, (current) => { current.stage = concludeRun(current); });
        }
        if (parentTask?.waitingForChildResults && !terminal(parentTask.status) && !waitingForChildren(workspace, thread.id)) {
          this.updateChild(parentTask.id, (current) => finishTask(current, "completed", this.time, current.summary));
        }
        if (run && queued(run.stage) && this.automationThreads.size < 4) {
          this.automationThreads.add(thread.id);
          this.launchThread(thread.id, async (signal) => {
            try { await this.runAutomation(thread.id, run.id, signal); }
            finally { this.automationThreads.delete(thread.id); }
          });
        }
      }
    }
  }

  private launch(id: string, operation: (signal: AbortSignal) => Promise<void>) {
    if (this.jobs.has(id) || this.shutdown.signal.aborted) return;
    const controller = new AbortController();
    this.jobs.set(id, controller);
    void operation(controller.signal).catch((error) => {
      if (!controller.signal.aborted) this.options.onError?.(error);
    }).finally(() => {
      this.jobs.delete(id);
      this.wake();
    });
  }

  private launchThread(threadID: string, operation: (signal: AbortSignal) => Promise<void>) {
    this.activeThreads.add(threadID);
    this.launch(threadID, async (signal) => {
      try { await operation(signal); }
      finally { this.activeThreads.delete(threadID); }
    });
  }

  private async runAutomation(threadID: string, runID: string, signal: AbortSignal) {
    const { project, thread } = this.thread(threadID);
    const run = thread.automationRun;
    if (!run || run.id !== runID || !queued(run.stage)) return;
    const turnID = newID();
    const fix = "fixQueued" in run.stage;
    const text = fix
      ? [run.fixPrompt, run.context && `GitHub item: ${run.context.url}`].filter(Boolean).join("\n\n")
      : run.context ? eventInvestigation(run.prompt, run.context) : run.prompt;
    try {
      if (!text) throw new Error("The scheduled task’s prompt is empty.");
      this.updateRun(threadID, runID, (claimed, current) => {
        claimed.stage = fix ? { fixing: { _0: turnID } } : { investigating: { _0: turnID } };
        current.sidebarAnchorAt ??= current.lastActiveAt ?? this.time;
        current.lastActiveAt = this.time;
        if (current.shelf === "settled") current.shelf = "active";
        if (!fix && claimed.bound) current.modelSelection = claimed.model ?? project.modelOverride ?? this.workspace.model;
      });
      await this.options.send(threadID, text, {
        turnID, freshContext: !fix && run.freshSession ? true : undefined, automationTaskID: run.taskID,
      });
      if (signal.aborted) return;
      this.updateRun(threadID, runID, (current) => { current.stage = concludeRun(current, undefined, waitingForChildren(this.workspace, threadID)); });
    } catch (error) {
      if (signal.aborted) return;
      this.updateRun(threadID, runID, (current) => {
        current.failure = errorText(error);
        current.stage = concludeRun(current, current.failure);
      });
    }
  }

  private async history(threadID: string): Promise<ChatMessage[]> {
    const live = this.options.snapshot().threads[threadID]?.messages;
    return live?.length ? live : (await this.options.readHistory?.(threadID)) ?? [];
  }

  private async deliverChild(threadID: string, taskID: string, signal: AbortSignal) {
    const task = this.findChild(taskID);
    if (!task || !needsDelivery(task)) return;
    let sent = false;
    let failure: string | undefined;
    try {
      const history = await this.history(threadID);
      signal.throwIfAborted();
      sent = history.some((message) => sameID(message.queuedID, task.id));
      if (!sent) {
        const { thread } = this.thread(threadID);
        const state = this.options.snapshot().threads[threadID];
        if (!readyPhase(state?.phase) || thread.queuedMessages?.length) {
          this.deliveryRetryAt.set(task.id, this.time + 5);
          return;
        }
        const turnID = newID();
        this.options.edit((workspace) => {
          const parentTask = workspace.delegatedTasks?.find((candidate) =>
            candidate.childThreadID === threadID && !terminal(candidate.status) && candidate.waitingForChildResults);
          if (parentTask) {
            parentTask.runID = turnID;
            parentTask.status = "running";
            parentTask.waitingForChildResults = undefined;
          }
          const run = locate(workspace, threadID).thread.automationRun;
          if (run && waitingOnChildren(run.stage)) {
            run.stage = "waitingForFixChildren" in run.stage ? { fixing: { _0: turnID } } : { investigating: { _0: turnID } };
          }
        });
        try {
          await this.options.send(threadID, completionPrompt(task, this.workspace, this.options.root, this.scheme), {
            turnID, queuedID: task.id, interactionMode: thread.delegatedInteractionMode,
          });
          sent = true;
        } catch (error) {
          failure = errorText(error);
          sent = (await this.history(threadID)).some((message) => sameID(message.queuedID, task.id));
        }
      }
      signal.throwIfAborted();
      if (sent) {
        this.updateChild(task.id, (result) => { result.deliveredAt ??= this.time; });
        this.deliveryRetryAt.delete(task.id);
        await this.settleChildThread(threadID, failure);
      }
    } catch (error) {
      if (!signal.aborted) this.options.onError?.(error);
    } finally {
      if (!sent && !signal.aborted) {
        this.deliveryRetryAt.set(task.id, this.time + 5);
        this.restorePendingDelivery(threadID);
      }
    }
  }

  private restorePendingDelivery(threadID: string) {
    const { thread } = this.thread(threadID);
    const run = thread.automationRun;
    if (run && ("investigating" in run.stage || "fixing" in run.stage)) {
      this.updateRun(threadID, run.id, (current) => { current.stage = concludeRun(current, undefined, true); });
    }
    const parent = this.workspace.delegatedTasks?.find((candidate) => candidate.childThreadID === threadID && candidate.status === "running");
    if (parent) this.updateChild(parent.id, (current) => { current.status = "waiting"; current.waitingForChildResults = true; });
  }

  private async settleChildThread(threadID: string, failure?: string) {
    const thread = this.thread(threadID).thread;
    const children = waitingForChildren(this.workspace, threadID);
    const run = thread.automationRun;
    if (run && ("investigating" in run.stage || "fixing" in run.stage || waitingOnChildren(run.stage))) {
      this.updateRun(threadID, run.id, (current) => {
        current.stage = concludeRun(current, failure, children);
        current.failure = failure;
      });
    }
    const parentTask = this.workspace.delegatedTasks?.find((task) => task.childThreadID === threadID && !terminal(task.status));
    if (!parentTask) return;
    const summary = failure ?? replyOf(await this.history(threadID)) ?? parentTask.summary;
    this.updateChild(parentTask.id, (task) => {
      if (terminal(task.status)) return;
      if (task.cancelRequestedAt != null) finishTask(task, "cancelled", this.time, task.cancelReason);
      else if (failure != null) finishTask(task, "failed", this.time, summary);
      else if (children) {
        task.status = "waiting";
        task.waitingForChildResults = true;
        task.summary = summary?.slice(0, 100_000);
      } else finishTask(task, "completed", this.time, summary);
    });
  }

  async handleTool(raw: unknown, externalSignal?: AbortSignal, context?: TurnContext, onWritten?: OnWritten): Promise<Record<string, unknown>> {
    const event = taskToolEventSchema.parse(raw);
    const key = event.requestID.toLowerCase();
    if (this.tools.has(key)) throw new Error("This tool request is already active.");
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, this.shutdown.signal, ...externalSignal ? [externalSignal] : []]);
    this.tools.set(key, { event, controller });
    try {
      const scope = this.activeScope(event, signal);
      const args: unknown = JSON.parse(event.argumentsJSON);
      if (event.type === "automationTool") {
        if (!canSchedule(scope.thread)) throw new Error("Scheduled task tools are unavailable in this thread.");
        const result = await this.scheduleTool(event, scope, args, signal);
        if (Buffer.byteLength(JSON.stringify(result)) > 2 * 1024 * 1024) {
          throw new Error("The task list is too large. Request a specific scheduled task.");
        }
        return result;
      }
      if (scope.thread.automationRun?.context || scope.thread.importedPiSessionID || (scope.thread.location && "newWorktree" in scope.thread.location)) {
        throw new Error("Delegation tools are unavailable in this thread.");
      }
      const model = context?.model ?? effectiveModel(this.workspace, scope.project, scope.thread);
      const permissions = permission(this.workspace, scope.project, scope.thread, model);
      const parentPermission = limit(permissions, context?.permission ?? permissions);
      return await this.delegationTool(event, scope, args, model, parentPermission, signal, onWritten);
    } finally { this.tools.delete(key); }
  }

  cancelTool(raw: unknown): void {
    const parsed = taskToolCancellationSchema.safeParse(raw);
    if (!parsed.success) return;
    const event = parsed.data;
    const pending = this.tools.get(event.requestID.toLowerCase());
    if (pending && event.type === `${pending.event.type}Cancelled` &&
        sameID(event.threadID, pending.event.threadID) && sameID(event.turnID, pending.event.turnID)) pending.controller.abort();
  }

  private activeScope(event: TaskToolEvent, signal: AbortSignal) {
    signal.throwIfAborted();
    const scope = this.thread(event.threadID);
    const state = this.options.snapshot().threads[scope.thread.id];
    if (state?.phase !== "running" || !sameID(state.turnID, event.turnID)) {
      throw new Error("The tool requires the thread’s current turn.");
    }
    return scope;
  }

  private async scheduleTool(
    event: TaskToolEvent, scope: { project: Project; thread: Conversation }, raw: unknown, signal: AbortSignal,
  ) {
    if (event.name === "list_scheduled_task_projects") {
      automationInputs.list_scheduled_task_projects.parse(raw);
      return { projects: orderedProjects(this.workspace).filter(isTaskProject).map(({ id, title }) => ({ projectId: id, title })) };
    }
    const targetProject = (projectId?: string) => {
      if (!projectId && scope.project.kind === "scratch") {
        throw new Error("This thread has no project. Choose a registered projectId from list_scheduled_task_projects.");
      }
      return this.project(projectId ?? scope.project.id);
    };
    if (event.name === "list_scheduled_tasks") {
      const args = automationInputs.list_scheduled_tasks.parse(raw);
      const project = targetProject(args.projectId);
      return {
        tasks: (this.workspace.automationTasks ?? []).filter((task) =>
          task.projectID === project.id && (!args.scheduledTaskId || sameID(task.id, args.scheduledTaskId)))
          .map((task) => automationFields(task, this.workspace)),
      };
    }
    if (event.name === "delete_scheduled_task") {
      const args = automationInputs.delete_scheduled_task.parse(raw);
      const project = targetProject(args.projectId);
      const task = this.findTask(args.scheduledTaskId);
      if (!task || task.projectID !== project.id) throw new Error(unavailableTask);
      const previous = structuredClone(task);
      await this.approveSchedule(
        event, scope.thread.id, "Delete this scheduled task?", `${project.title}\n\n${task.title}\n${task.prompt}`, signal,
      );
      if (!isDeepStrictEqual(previous, this.findTask(task.id))) throw new Error("The scheduled task changed. Review it and try again.");
      this.delete(task.id);
      return { scheduledTaskId: task.id, deleted: true };
    }
    if (event.name !== "schedule_task") throw new Error("Unknown scheduled task tool.");
    const args = automationInputs.schedule_task.parse(raw);
    const project = targetProject(args.projectId);
    const existing = args.scheduledTaskId ? this.findTask(args.scheduledTaskId) : undefined;
    const previous = existing?.projectID === project.id ? structuredClone(existing) : undefined;
    const prompt = args.prompt ?? previous?.prompt;
    const trigger = args.schedule ? triggerFromTool(args.schedule) : previous?.trigger;
    if ((args.scheduledTaskId && !previous) || prompt == null || !trigger) {
      throw new Error("Provide a prompt and schedule for a new task, or choose an existing task.");
    }
    const destination = toolDestination(args, scope.thread.id, scope.project.id === project.id, previous);
    const draft: TaskDraft = {
      projectID: project.id, title: args.title ?? previous?.title ?? "", prompt, trigger,
      fixPrompt: args.fixPrompt ?? previous?.fixPrompt, enabled: args.enabled ?? previous?.enabled ?? true,
      modelSelection: previous?.modelSelection, ...destination,
    };
    const task = configureTask(draft, previous?.id ?? newID(), previous, this.time);
    await this.approveSchedule(
      event, scope.thread.id, "Save this scheduled task?",
      `${project.title}\n\n${JSON.stringify(automationFields(task, this.workspace), undefined, 2)}`, signal,
    );
    this.save(task, previous);
    return automationFields(task, this.workspace);
  }

  private async approveSchedule(event: TaskToolEvent, threadID: string, title: string, details: string, signal: AbortSignal) {
    if (!this.workspace.toolsWithoutApproval?.includes(event.name)) {
      const approved = await this.options.approve(threadID, event.turnID, event.requestID, title, details, event.name, signal);
      if (!approved) throw new Error("The scheduled task change was not approved.");
    }
    const { thread } = this.activeScope(event, signal);
    if (!canSchedule(thread)) throw new Error("Scheduled task tools are unavailable in this thread.");
  }

  private async delegationTool(
    event: TaskToolEvent, scope: { project: Project; thread: Conversation }, raw: unknown,
    parentModel: ModelSettings, parentPermission: ToolPermission, signal: AbortSignal, onWritten?: OnWritten,
  ): Promise<Record<string, unknown>> {
    const { thread, project } = scope;
    if (event.name === "orchestrator_capabilities") {
      const args = delegationInputs.orchestrator_capabilities.parse(raw);
      let capabilities: Capabilities;
      const linked = this.options.linked;
      if (args.environmentId) {
        if (!linked) throw new Error("Linked environments are unavailable.");
        capabilities = await linked.capabilities(args.environmentId, args.search, signal);
      } else {
        capabilities = localCapabilities(this.workspace, project, await this.menu(project));
      }
      this.activeScope(event, signal);
      const result: Record<string, unknown> = {
        parentThreadId: thread.id,
        inheritedProviderInstanceId: parentModel.provider, inheritedModel: parentModel.model,
        inheritedOptions: selections(optionsFor(parentModel)), runtimeMode: toRuntime(parentPermission),
        interactionMode: thread.delegatedInteractionMode ?? "default",
        ...formatCapabilities(capabilities, parentPermission, args.search),
      };
      if (!args.environmentId && linked) {
        try { result.linkedEnvironments = linked.environments(); }
        catch (error) { result.linkedEnvironmentError = errorText(error); }
      }
      return result;
    }
    if (event.name === "task_status" || event.name === "task_cancel") {
      const args = event.name === "task_status" ? delegationInputs.task_status.parse(raw) : delegationInputs.task_cancel.parse(raw);
      const task = this.findChild(args.taskId);
      if (!task || task.parentThreadID !== thread.id || task.projectID !== project.id) {
        throw new Error("No delegated task with that ID belongs to this thread.");
      }
      if (event.name === "task_cancel") {
        const { reason } = delegationInputs.task_cancel.parse(raw);
        await this.cancelChild(task.id, reason);
        const status = this.findChild(task.id)?.status ?? task.status;
        return { taskId: task.id, status: terminal(status) ? status : "cancel_requested" };
      }
      return this.result(task, false, onWritten);
    }
    if (event.name !== "delegate_task") throw new Error("Unknown delegation tool.");
    const args = delegationInputs.delegate_task.parse(raw);
    const task = await this.createDelegation(args, scope, event, parentModel, parentPermission, signal);
    let timedOut = false;
    if (args.mode === "wait") {
      const deadline = performance.now() + (args.timeoutMs ?? 45_000);
      for (;;) {
        const current = this.findChild(task.id) ?? task;
        const status = readDelegation(current, this.options.snapshot()).status;
        if (terminal(status) || (status === "waiting" && !current.waitingForChildResults)) break;
        if (performance.now() >= deadline) { timedOut = true; break; }
        await delay(Math.min(100, deadline - performance.now()), undefined, { signal });
      }
    }
    this.activeScope(event, signal);
    return this.result(this.findChild(task.id) ?? task, timedOut, onWritten);
  }

  private result(task: DelegatedTask, timedOut: boolean, onWritten?: OnWritten) {
    const result = delegatedResult(task, this.options.snapshot(), this.options.root, this.scheme, timedOut);
    if (needsDelivery(task)) {
      const commit = () => {
        try {
          this.updateChild(task.id, (current) => { current.deliveredAt ??= this.time; });
          this.wake();
        } catch (error) { this.options.onError?.(error); }
      };
      if (onWritten) onWritten(commit);
      else commit();
    }
    return result;
  }

  private async createDelegation(
    args: DelegateInput, scope: { project: Project; thread: Conversation }, event: TaskToolEvent,
    inherited: ModelSettings, ceiling: ToolPermission, signal: AbortSignal,
  ): Promise<DelegatedTask> {
    const { project, thread } = scope;
    const existing = () => args.clientRequestId && this.workspace.delegatedTasks?.find((task) =>
      task.parentThreadID === thread.id && task.projectID === project.id && task.clientRequestID === args.clientRequestId);
    const prior = existing();
    if (prior) return prior;
    if (Buffer.byteLength(args.task) > 100_000) throw new Error("Enter a task of up to 100,000 bytes.");
    const target = parseTarget(args.target);
    const options = Array.isArray(target?.options)
      ? Object.fromEntries(target.options.map(({ id, value }) => [id, value])) : target?.options;
    const inheritsPermission = !args.runtimeMode || args.runtimeMode === "inherit";
    const requested = !args.runtimeMode || args.runtimeMode === "inherit" ? ceiling : fromRuntime(args.runtimeMode);
    if (limit(requested, ceiling) !== requested) throw new Error("The child cannot run with broader permissions than its parent.");
    const parentMode = thread.delegatedInteractionMode ?? "default";
    const mode = !args.interactionMode || args.interactionMode === "inherit" ? parentMode : args.interactionMode;
    if (parentMode === "plan" && mode !== "plan") throw new Error("A child of a Plan mode thread must use Plan mode.");
    const isolation = args.isolation ?? "shared";
    const title = args.title || Array.from(args.task.split(/\r?\n/)[0] ?? args.task).slice(0, 120).join("");
    const directory = workingDirectory(project, thread);
    const id = newID();
    const driver = target?.driverKind === "claudeAgent" ? "claude" : target?.driverKind;
    if (!target?.providerInstanceId && driver === "pi" && agentFamily(inherited.provider)) {
      throw new Error("Choose a Pi provider instance from orchestrator_capabilities.");
    }
    const providerID = target?.providerInstanceId ?? (driver === "pi" ? inherited.provider : driver);
    const task: DelegatedTask = {
      id, projectID: project.id, parentThreadID: thread.id, parentTurnID: event.turnID.toUpperCase(),
      clientRequestID: args.clientRequestId, title, role: args.role, model: inherited, permission: requested,
      isolation, createdAt: this.time, interactionMode: mode, status: "queued",
      parentMessageID: this.options.snapshot().threads[thread.id]?.messages.findLast(({ role }) => role === "user")?.id,
    };
    await this.options.validatePrompt?.(inherited, args.task);
    if (target?.environmentId) {
      if (!this.options.linked) throw new Error("Linked environments are unavailable.");
      const instance = providerID ?? inherited.provider;
      const inheritsProvider = instance === inherited.provider;
      const model = target.model ?? (inheritsProvider ? inherited.model : undefined);
      if (!model) throw new Error("Choose a model from the linked environment’s orchestrator_capabilities.");
      const repository = target.projectId ? undefined : await this.github.repository(directory, signal);
      const grant = requested === "auto" && (driver === "opencode" || instance === "opencode") ? "supervised" : requested;
      if (!inheritsPermission && grant !== requested) throw new Error("The requested provider does not offer that runtime mode.");
      task.permission = grant;
      task.remoteRequest = {
        address: { environmentId: target.environmentId, taskId: id }, projectId: target.projectId, repository,
        providerInstanceId: instance, model, options: options ?? (inheritsProvider && model === inherited.model ? optionsFor(inherited) : undefined),
        task: args.task, title, role: args.role, isolation, runtimeMode: toRuntime(grant), interactionMode: mode,
        inheritsRuntimeMode: inheritsPermission && grant === requested, driverKind: target.driverKind,
        delegatedFrom: { threadId: thread.id, title: thread.title },
      };
    } else {
      if (target?.projectId) throw new Error("A project target requires a linked environment.");
      if (isolation === "worktree" && project.kind === "scratch") throw new Error("A separate worktree requires a Git project.");
      task.model = delegationModel(this.workspace, await this.menu(project), inherited, providerID, target?.model, options);
      if (mode === "plan" && !planSupported(task.model)) throw new Error("The requested provider does not support Plan mode for delegated tasks.");
      const offered = offeredPermissions(task.model.provider);
      if (!inheritsPermission && !offered.includes(requested)) throw new Error("The requested provider does not offer that runtime mode.");
      task.permission = agentFamily(task.model.provider) ? requested : offered.findLast((value) => limit(value, requested) === value) ?? "supervised";
      task.childThreadID = newID();
      task.sourceDirectory = directory;
      task.initialPrompt = delegationPrompt(args.task, args.role);
    }
    const current = this.activeScope(event, signal);
    if (workingDirectory(current.project, current.thread) !== directory ||
        limit(ceiling, permission(this.workspace, current.project, current.thread, inherited)) !== ceiling) {
      throw new Error("The parent thread’s checkout or access changed. Retry delegation.");
    }
    const concurrent = existing();
    if (concurrent) return concurrent;
    this.options.edit((workspace) => {
      if (task.childThreadID) {
        const targetProject = workspace.projects.find(({ id }) => id === project.id)!;
        targetProject.conversations.push({
          id: task.childThreadID, title: task.title, archived: false, lastActiveAt: this.time, isDraft: false,
          location: isolation === "worktree" ? { newWorktree: { branch: delegationBranch(task.id), base: "HEAD" } } : current.thread.location,
          modelSelection: task.model, historyModel: task.model, delegatedPermission: task.permission, delegatedInteractionMode: mode,
          threadGroupID: targetProject.conversations.find(({ id }) => id === current.thread.id)?.threadGroupID,
        });
        workspace.threadLinkID ??= newID();
      }
      (workspace.delegatedTasks ??= []).push(task);
    });
    this.wake();
    return task;
  }

  private async runChild(id: string, signal: AbortSignal) {
    const task = this.findChild(id);
    const threadID = task?.childThreadID;
    if (!task || !threadID || !task.initialPrompt) {
      this.updateChild(id, (current) => finishTask(current, "failed", this.time, "The delegated task’s thread or prompt is unavailable."));
      return;
    }
    this.activeThreads.add(threadID);
    try {
      const { project, thread } = this.thread(threadID);
      if (task.isolation === "worktree") {
        await this.prepareChildCheckout(task, project, thread, signal);
      } else if (task.sourceDirectory && task.sourceDirectory !== workingDirectory(project, thread)) {
        throw new Error("The delegated task’s checkout changed before it started.");
      }
      signal.throwIfAborted();
      this.updateChild(id, (current) => { current.status = "starting"; });
      await this.options.validatePrompt?.(task.model, task.initialPrompt);
      signal.throwIfAborted();
      const turnID = newID();
      this.updateChild(id, (current) => {
        current.status = "running";
        current.runID = turnID;
        current.startedAt ??= this.time;
      });
      await this.options.send(threadID, task.initialPrompt, { turnID, queuedID: task.id, interactionMode: task.interactionMode });
      signal.throwIfAborted();
      await this.settleChildThread(threadID);
    } catch (error) {
      if (this.shutdown.signal.aborted) return;
      this.updateChild(id, (current) => {
        if (terminal(current.status)) return;
        if (current.cancelRequestedAt != null) finishTask(current, "cancelled", this.time, current.cancelReason);
        else finishTask(current, "failed", this.time, errorText(error));
      });
    } finally { this.activeThreads.delete(threadID); }
  }

  private async prepareChildCheckout(task: DelegatedTask, project: Project, thread: Conversation, signal: AbortSignal) {
    const source = task.sourceDirectory ?? project.path;
    const context = {
      cwd: source, projectPath: project.path, projectID: project.id,
      worktreesRoot: this.workspace.worktreesDirectory || join(this.options.root, "worktrees"),
      env: this.options.env, worktreeBranch: delegationBranch(task.id), startFromRemote: false,
    };
    const repo = new GitRepository(context);
    const head = task.pinnedCheckout?.head ?? await repo.commit("HEAD", source);
    if (!head) throw new Error("The parent checkout has no commit.");
    const parentBranch = task.pinnedCheckout ? undefined : await repo.branch(source);
    const ref = parentBranch ? localPrefix + parentBranch : undefined;
    const base = task.pinnedCheckout?.base ?? (ref && await repo.commit(ref, source) === head ? ref : undefined);
    const checkout = await prepareWorktree({ ...context, baseRef: head }, {
      threadID: thread.id, owner: task.id, checkout: task.pinnedCheckout,
    }, {
      signal, onPinned: (checkout) => this.updateChild(task.id, (current) => {
        current.pinnedCheckout = { ...checkout, base: base ?? head };
      }),
    });
    if (!checkout.location || !("worktree" in checkout.location)) throw new Error("A separate worktree requires a Git project.");
    const root = await repo.root();
    if (base && root) await recordBranchBase(repo, root, delegationBranch(task.id), base);
    signal.throwIfAborted();
    this.options.edit((workspace) => { locate(workspace, thread.id).thread.location = checkout.location; });
  }

  async stopChild(threadID: string): Promise<boolean> {
    const task = this.workspace.delegatedTasks?.find((candidate) => sameID(candidate.childThreadID, threadID) && !terminal(candidate.status));
    if (!task) return false;
    await this.cancelChild(task.id);
    return true;
  }

  private async cancelChild(taskID: string, reason?: string): Promise<void> {
    const task = this.findChild(taskID);
    if (!task || terminal(task.status) || task.cancelRequestedAt != null) return;
    this.updateChild(task.id, (current) => {
      current.cancelRequestedAt = this.time;
      current.cancelReason = reason;
    });
    if (task.remoteRequest) { this.wake(); return; }
    if (task.childThreadID) {
      const descendants = (this.workspace.delegatedTasks ?? []).filter((candidate) => candidate.parentThreadID === task.childThreadID);
      for (const child of descendants) await this.cancelChild(child.id, reason);
      this.jobs.get(task.id)?.abort();
      this.jobs.get(task.childThreadID)?.abort();
      try {
        if (!readyPhase(this.options.snapshot().threads[task.childThreadID]?.phase)) await this.options.stop(task.childThreadID);
      } finally {
        this.updateChild(task.id, (current) => { if (!terminal(current.status)) finishTask(current, "cancelled", this.time, reason); });
        this.wake();
      }
    } else {
      this.updateChild(task.id, (current) => finishTask(current, "cancelled", this.time, reason));
      this.wake();
    }
  }

  private async remoteThreadLink(threadID: string, taskID?: string) {
    const { thread } = this.thread(threadID);
    const linked = this.options.linked;
    if (!linked) throw new Error("Linked environments are unavailable.");
    const task = taskID && this.findChild(taskID);
    const child = task && task.parentThreadID === thread.id ? task.remoteSnapshot?.child : undefined;
    const origin = taskID ? child && { environmentID: child.environmentId, threadID: child.threadId } : thread.delegatedFrom;
    if (!origin) throw new Error("This linked thread is unavailable.");
    const url = await linked.threadLink(origin.environmentID, origin.threadID, this.shutdown.signal);
    if (!url) throw new Error("This linked thread is unavailable.");
    return url;
  }

  private async followRemote(id: string, signal: AbortSignal) {
    const linked = this.options.linked;
    if (!linked) {
      this.updateChild(id, (task) => finishTask(task, "failed", this.time, "Linked environments are unavailable."));
      return;
    }
    for (;;) {
      signal.throwIfAborted();
      const task = this.findChild(id);
      if (!task?.remoteRequest || terminal(task.status)) return;
      const { address } = task.remoteRequest;
      try {
        const snapshot = task.cancelRequestedAt != null
          ? await linked.cancel(address, task.cancelReason, signal)
          : task.remoteSnapshot ? await linked.status(address, signal) : await linked.start(task.remoteRequest, signal);
        signal.throwIfAborted();
        if (!sameID(snapshot.taskId, id) || (snapshot.child && snapshot.child.environmentId !== address.environmentId)) {
          this.updateChild(id, (current) => finishTask(current, "failed", this.time, "The linked environment returned a different task."));
          return;
        }
        if (!isDeepStrictEqual(task.remoteSnapshot, snapshot)) {
          this.updateChild(id, (current) => {
            current.remoteSnapshot = snapshot;
            if (terminal(snapshot.status)) finishTask(current, snapshot.status, this.time, snapshot.summary);
            else {
              current.status = snapshot.status;
              if (snapshot.status === "running" || snapshot.status === "waiting") current.startedAt ??= this.time;
            }
          });
        }
        if (terminal(snapshot.status)) return;
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof Error && "permanent" in error && error.permanent) {
          this.updateChild(id, (current) => finishTask(current,
            current.cancelRequestedAt != null && "code" in error && error.code === "missing_receipt" ? "cancelled" : "failed",
            this.time, errorText(error)));
          return;
        }
      }
      await delay(2000, undefined, { signal });
    }
  }
}

function delegationBranch(id: string) {
  return "hvc/delegate-" + id.toLowerCase();
}

function finishTask(task: DelegatedTask, status: DelegatedTask["status"], date: number, summary?: string) {
  task.status = status;
  task.summary = summary?.slice(0, 100_000);
  task.completedAt = date;
  task.initialPrompt = undefined;
  task.waitingForChildResults = undefined;
}

function updateRunRecord(workspace: Workspace, thread: Conversation, run: AutomationRun) {
  const task = workspace.automationTasks?.find(({ id }) => id === run.taskID);
  const status = runStatusOf(run.stage);
  if (status === "failed") thread.unseenTurnEnd = "failed";
  if (!task) return;
  const record = task.runs?.find(({ id }) => id === run.id);
  if (record) { record.status = status; record.failure = run.failure; }
  if (task.lastThreadID === thread.id) task.lastRunStatus = status;
}

function queueRun(
  project: Project, task: AutomationTask, date: number, existing?: Conversation,
  event?: { context: GitHubContext; kind: "issue" | "pullRequest"; number: number },
) {
  const id = newID();
  const thread = existing ?? {
    id, title: event ? `${task.title} · #${event.number}` : task.title, archived: false, lastActiveAt: date,
    modelSelection: task.modelSelection, isDraft: false,
  };
  const bound = task.threadMode != null && task.threadMode !== "new_thread";
  thread.automationRun = {
    id, taskID: task.id, prompt: task.prompt, fixPrompt: task.fixPrompt, context: event?.context, stage: { queued: {} },
    model: task.modelSelection, bound: bound || undefined, freshSession: task.threadMode === "fresh_session" || undefined,
  };
  if (event) {
    const link = { reference: event.context.url, title: event.context.title || thread.title };
    if (event.kind === "issue") thread.linkedIssues = [link];
    else thread.linkedPullRequests = [link];
  }
  if (!existing) project.conversations.push(thread);
  if (bound) task.threadID = thread.id;
  task.lastThreadID = thread.id;
  task.lastRunStatus = "running";
  task.runs = [{ id, threadID: thread.id, startedAt: date, status: "running" as const }, ...task.runs ?? []].slice(0, 50);
  return thread.id;
}

function automationFields(task: AutomationTask, workspace: Workspace) {
  let run: AutomationRun | undefined;
  if (task.lastThreadID) {
    try { run = locate(workspace, task.lastThreadID).thread.automationRun; } catch {}
    if (run?.taskID !== task.id) run = undefined;
  }
  return {
    scheduledTaskId: task.id, projectId: task.projectID, prompt: task.prompt, title: task.title, enabled: task.enabled,
    schedule: triggerAsTool(task.trigger), fixPrompt: task.fixPrompt ?? null, boundThreadId: boundThread(task) ?? null,
    freshSession: task.threadMode === "fresh_session", nextRunAt: task.nextRunAt == null ? null : workspaceDate(task.nextRunAt).toISOString(),
    lastThreadId: task.lastThreadID ?? null,
    lastRunStatus: run && "waitingForApproval" in run.stage ? "waitingForApproval" : task.lastRunStatus ?? (run ? runStatusOf(run.stage) : "never"),
  };
}

function toolDestination(
  args: { bindToCurrentThread?: boolean; freshSession?: boolean }, threadID: string, ownProject: boolean, previous?: AutomationTask,
): Pick<TaskDraft, "threadMode" | "threadID"> {
  const bind = args.bindToCurrentThread;
  const fresh = args.freshSession;
  if (bind && !ownProject) throw new Error("This thread belongs to a different project.");
  if (!previous) {
    const bound = bind ?? ownProject;
    return { threadMode: fresh ? "fresh_session" : bound ? "continue" : undefined, threadID: bound ? threadID : undefined };
  }
  const priorThread = boundThread(previous);
  if (bind === false && fresh && priorThread) {
    throw new Error("Unbind this task before moving it to a new thread with fresh sessions.");
  }
  const target = bind == null ? priorThread : bind ? threadID : undefined;
  if (bind == null && fresh == null) return { threadMode: previous.threadMode, threadID: target };
  if (fresh ?? (bind !== false && previous.threadMode === "fresh_session")) return { threadMode: "fresh_session", threadID: target };
  const threadMode = target || (bind !== false && previous.threadMode && previous.threadMode !== "new_thread") ? "continue" : undefined;
  return { threadMode, threadID: target };
}

function formatCapabilities(capabilities: Capabilities, ceiling: ToolPermission, search?: string) {
  const query = search?.trim().toLocaleLowerCase() ?? "";
  const maximum = query ? 40 : 12;
  const providers = capabilities.providers.map((provider) => {
    const matches = provider.models.filter(({ id, label }) => !query || `${id} ${label}`.toLocaleLowerCase().includes(query));
    return {
      providerInstanceId: provider.providerInstanceId, driverKind: provider.driverKind, displayName: provider.label,
      models: matches.slice(0, maximum).map(({ id, label, options }) => ({
        id, label, options: options.length ? options.map((option) => ({
          id: option.id, default: option.currentValue, values: option.type === "boolean" ? [false, true] : option.options?.map(({ id }) => id) ?? [],
        })) : undefined,
      })),
      omittedModels: (provider.omittedModels ?? 0) + Math.max(0, matches.length - maximum),
      runtimeModes: provider.runtimeModes.filter((mode) => limit(fromRuntime(mode), ceiling) === fromRuntime(mode)),
      interactionModes: provider.interactionModes,
      canRunChildTask: true, canRunCrossProviderChildTask: true, constraints: [],
    };
  });
  return {
    providers, isolationModes: capabilities.isolationModes,
    features: {
      appOwnedSubagents: true, asyncPolling: true, cancellation: true, batchThreadCreation: false,
      threadManagement: false, incrementalThreadRead: false, scheduledTasks: true, maxBatchThreads: 0,
    },
  };
}
