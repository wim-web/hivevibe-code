import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { ChatMessage, ModelSettings, Project, Snapshot, ToolPermission, Workspace } from "../domain";
import { permission } from "../domain";
import { agentFamily, enabled, offeredPermissions } from "../providers/model";
import {
  needsDelivery, permissionSchema, reasoningEffort, runtimeMode, terminal,
  type Capabilities, type DelegatedTask, type ModelMenu, type RemoteSnapshot,
} from "./contract";

export interface LinkedDelegation {
  environments(): { environmentId: string; label: string }[];
  capabilities(environmentID: string, search?: string, signal?: AbortSignal): Promise<Capabilities>;
  start(request: NonNullable<DelegatedTask["remoteRequest"]>, signal?: AbortSignal): Promise<RemoteSnapshot>;
  status(address: NonNullable<DelegatedTask["remoteRequest"]>["address"], signal?: AbortSignal): Promise<RemoteSnapshot>;
  cancel(address: NonNullable<DelegatedTask["remoteRequest"]>["address"], reason?: string, signal?: AbortSignal): Promise<RemoteSnapshot>;
  threadLink(environmentID: string, threadID: string, signal?: AbortSignal): Promise<string | undefined>;
}

export const permissionRank = (mode: ToolPermission) => permissionSchema.options.indexOf(mode);
export const limit = (a: ToolPermission, b: ToolPermission): ToolPermission => permissionRank(a) < permissionRank(b) ? a : b;
export const toRuntime = (mode: ToolPermission) => runtimeMode.options[permissionRank(mode)]!;
export const fromRuntime = (mode: typeof runtimeMode.options[number]) => permissionSchema.options[runtimeMode.options.indexOf(mode)]!;

export const sameID = (a?: string, b?: string): boolean => a != null && b != null && a.toLowerCase() === b.toLowerCase();

export function optionsFor(model: ModelSettings) {
  return model.thinkingLevel ? { ...model.options, reasoningEffort: model.thinkingLevel } : model.options;
}

export function selections(options: ReturnType<typeof optionsFor>) {
  return options && Object.entries(options).sort(([a], [b]) => a.localeCompare(b)).map(([id, value]) => ({ id, value }));
}

export function planSupported(model: ModelSettings) {
  const driver = agentFamily(model.provider);
  return driver === "codex" || driver === "opencode";
}

export function localCapabilities(workspace: Workspace, project: Project, menu: ModelMenu[]): Capabilities {
  const providers: Capabilities["providers"] = menu.flatMap(({ settings, label, models }) => {
    if (!enabled(workspace, settings.provider)) return [];
    const ceiling = permission(workspace, project, undefined, settings);
    const driver = agentFamily(settings.provider);
    const driverKind = driver ?? "pi";
    return [{
      providerInstanceId: settings.provider, driverKind, label, models,
      runtimeModes: offeredPermissions(settings.provider).filter((mode) => limit(mode, ceiling) === mode).map(toRuntime),
      interactionModes: planSupported(settings) ? ["default", "plan"] : ["default"],
    }];
  });
  return { providers, isolationModes: project.kind === "scratch" ? ["shared"] : ["shared", "worktree"] };
}

export function delegationModel(
  workspace: Workspace, menu: ModelMenu[], inherited: ModelSettings, providerID: string | undefined,
  modelID: string | undefined, options?: Record<string, string | boolean>,
): ModelSettings {
  const provider = providerID ?? inherited.provider;
  const entry = menu.find(({ settings }) => settings.provider === provider);
  if (!entry || !enabled(workspace, provider)) throw new Error("The requested provider is unavailable.");
  const inheritedProvider = inherited.provider === provider;
  const defaultSettings = inheritedProvider ? inherited : entry.settings;
  const model = modelID ?? defaultSettings.model;
  const settings: ModelSettings = { ...defaultSettings, model };
  if (!inheritedProvider || model !== inherited.model) {
    settings.options = undefined;
    settings.thinkingLevel = undefined;
  }
  if (options == null) return settings;
  const available = entry.models.find(({ id }) => id === model)?.options ?? [];
  const { reasoningEffort: effort, ...otherOptions } = options;
  if (effort != null) {
    const selected = reasoningEffort.parse(effort);
    const descriptor = available.find(({ id }) => id === "reasoningEffort");
    if (descriptor?.options && !descriptor.options.some(({ id }) => id === selected)) throw new Error("The model does not offer that reasoning effort.");
    settings.thinkingLevel = selected;
  } else if (!Object.keys(options).length) {
    settings.thinkingLevel = undefined;
  }
  for (const [key, value] of Object.entries(otherOptions)) {
    const descriptor = available.find(({ id }) => id === key);
    if (!descriptor) throw new Error(`The model does not offer option ${key}.`);
    if (descriptor.type === "boolean" ? typeof value !== "boolean" : !descriptor.options?.some(({ id }) => id === value)) {
      throw new Error(`Invalid value for model option ${key}.`);
    }
  }
  settings.options = Object.keys(otherOptions).length ? { ...settings.options, ...otherOptions } : undefined;
  return settings;
}

export function delegationPrompt(task: string, role?: string): string {
  return role && role !== "general" ? `Act as the ${role} sub-agent for this task.\n\n${task}` : task;
}

export function replyOf(messages: ChatMessage[]): string | undefined {
  const start = messages.findLastIndex(({ role }) => role === "user") + 1;
  return messages.slice(start).findLast((message) => message.role === "assistant" && !message.isProgress && !message.widget)?.text;
}

export function waitingForChildren(workspace: Workspace, threadID: string): boolean {
  return workspace.delegatedTasks?.some((task) =>
    task.parentThreadID === threadID && (!terminal(task.status) || needsDelivery(task))) ?? false;
}

export function readDelegation(task: DelegatedTask, snapshot: Snapshot): RemoteSnapshot {
  if (task.remoteRequest) return {
    ...task.remoteSnapshot, taskId: task.id, status: task.status,
    providerInstanceId: task.remoteSnapshot?.providerInstanceId ?? task.remoteRequest.providerInstanceId,
    model: task.remoteSnapshot?.model ?? task.remoteRequest.model,
    summary: task.summary,
  };
  const state = task.childThreadID && !terminal(task.status) ? snapshot.threads[task.childThreadID] : undefined;
  const approval = state?.toolApprovals?.at(0);
  return {
    taskId: task.id, status: approval || state?.agentQuestions?.length ? "waiting" : task.status,
    runId: task.runID, providerInstanceId: task.model.provider, model: task.model.model, summary: task.summary,
    hasPendingQuestion: !!state?.agentQuestions?.length,
    pendingApproval: approval ? { requestId: approval.requestID, kind: "permission", runId: approval.turnID } : undefined,
  };
}

function threadLink(workspace: Workspace, root: string, task: DelegatedTask, scheme: string) {
  if (!workspace.threadLinkID || !task.childThreadID) return;
  let path = resolve(root);
  try { path = realpathSync(root); } catch {}
  const scope = createHash("sha256").update(`${workspace.threadLinkID}/${path}`).digest("hex");
  return `${scheme}://thread/v1/${scope}/${task.projectID}/${task.childThreadID}`;
}

function resultLink(task: DelegatedTask, workspace: Workspace, root: string, scheme: string) {
  if (task.remoteRequest) return task.remoteSnapshot?.child?.link;
  const url = threadLink(workspace, root, task, scheme);
  return url && `[${task.title.replaceAll("]", "\\]")}](${url})`;
}

export function delegatedResult(task: DelegatedTask, state: Snapshot, root: string, scheme: string, timedOut = false) {
  const snapshot = readDelegation(task, state);
  const done = terminal(task.status);
  return {
    taskId: task.id, childNodeId: task.id, childThreadId: task.childThreadID ?? null,
    childRunId: snapshot.runId ?? null, status: snapshot.status,
    workState: done ? "result_available" : task.waitingForChildResults ? "waiting_for_children" : "working",
    hasPendingChildRuns: state.workspace.delegatedTasks?.some((child) =>
      child.parentThreadID === task.childThreadID && task.childThreadID != null && !terminal(child.status)) ?? false,
    latestTerminalRunId: done ? snapshot.runId ?? null : null,
    latestTerminalStatus: done ? task.status : null, latestTerminalSummary: done ? task.summary ?? null : null,
    latestTerminalResultContextTransferId: done ? task.id : null,
    providerInstanceId: snapshot.providerInstanceId,
    model: snapshot.model,
    executedModel: snapshot.executedModel ?? null,
    summary: task.summary ?? null, resultContextTransferId: done ? task.id : null,
    hasPendingQuestion: snapshot.hasPendingQuestion ?? false, pendingApproval: snapshot.pendingApproval ?? null,
    waitTimedOut: timedOut,
    options: selections(task.remoteRequest?.options ?? optionsFor(task.model)),
    remoteChild: task.remoteRequest ? snapshot.child : undefined,
    link: resultLink(task, state.workspace, root, scheme),
    next: !done && (snapshot.status !== "waiting" || task.waitingForChildResults)
      ? "Completion wakes this thread. Do not wait on it or poll it. Continue other work, and end your turn when none is left." : undefined,
  };
}

export function completionPrompt(task: DelegatedTask, workspace: Workspace, root: string, scheme: string) {
  const link = resultLink(task, workspace, root, scheme);
  return [
    "[HiveVibe Code delegated task completion]", `Task: ${task.id}`, `Title: ${task.title}`, `Status: ${task.status}`,
    ...(link ? [`Child: ${link}`] : []),
    "", "The child supplied the result below. Evaluate its findings against the original task and continue the user's work.",
    "", task.summary ?? "",
  ].join("\n");
}
