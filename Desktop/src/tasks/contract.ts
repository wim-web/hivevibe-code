import { z } from "zod";
import type { Conversation, Project } from "../domain";

const id = z.string().min(1).max(200);
const workspaceID = z.string().regex(/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i);
const storedID = workspaceID.toUpperCase();
const timestamp = z.number();
const text = z.string().max(100_000);
const weekday = z.number().int().min(0).max(6);
const eventKind = z.enum(["issue", "pullRequest"]);
const isolation = z.enum(["shared", "worktree"]);
export const interactionMode = z.enum(["default", "plan"]);
export const runtimeMode = z.enum(["approval-required", "auto-accept-edits", "auto", "full-access"]);
export const permissionSchema = z.enum(["supervised", "autoAcceptEdits", "auto", "fullAccess"]);
export const modelOption = z.union([z.string(), z.boolean()]);
export const reasoningEffort = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
const modelFields = {
  provider: id,
  model: z.string().min(1).max(512),
  endpoint: z.string().max(2048),
  contextWindow: z.number().int().positive(),
  localTools: z.boolean().optional(),
  localImages: z.boolean().optional(),
  thinkingLevel: reasoningEffort.optional(),
  options: z.record(id, modelOption).optional(),
  piLoginProfile: id.optional(),
};
export const taskModelSchema = z.object(modelFields).passthrough();
export const threadMode = z.enum(["new_thread", "continue", "fresh_session"]);

export const triggerSchema = z.union([
  z.strictObject({ once: z.strictObject({ _0: timestamp }) }),
  z.strictObject({ fixedTime: z.strictObject({
    hour: z.number().int().min(0).max(23), minute: z.number().int().min(0).max(59),
    weekdays: z.array(weekday).max(7), timeZone: z.string().max(120),
  }) }),
  z.strictObject({ interval: z.strictObject({ seconds: z.number().min(60).max(31_536_000) }) }),
  z.strictObject({ github: z.strictObject({ kind: eventKind, label: z.string().max(100) }) }),
]);
export type AutomationTrigger = z.infer<typeof triggerSchema>;

export const runStatus = z.enum(["never", "running", "succeeded", "failed"]);
export const githubCursorSchema = z.object({
  date: timestamp, numbers: z.array(z.number().int().positive()), repository: z.string().optional(),
}).passthrough();
export const githubContextSchema = z.object({ url: z.string(), title: z.string(), body: z.string() }).passthrough();
export type GitHubContext = z.infer<typeof githubContextSchema>;

const empty = z.strictObject({});
export const automationStageSchema = z.union([
  z.strictObject({ queued: empty }),
  z.strictObject({ investigating: z.strictObject({ _0: storedID }) }),
  z.strictObject({ waitingForInvestigationChildren: empty }),
  z.strictObject({ waitingForApproval: empty }),
  z.strictObject({ fixQueued: empty }),
  z.strictObject({ fixing: z.strictObject({ _0: storedID }) }),
  z.strictObject({ waitingForFixChildren: empty }),
  z.strictObject({ finished: empty }),
  z.strictObject({ declined: empty }),
  z.strictObject({ failed: empty }),
]);
export type AutomationStage = z.infer<typeof automationStageSchema>;

export const automationRunSchema = z.object({
  id: storedID, taskID: storedID, prompt: text, fixPrompt: text.optional(), context: githubContextSchema.optional(),
  stage: automationStageSchema, failure: z.string().optional(),
  bound: z.boolean().optional(), freshSession: z.boolean().optional(), model: taskModelSchema.optional(),
}).passthrough();
export type AutomationRun = z.infer<typeof automationRunSchema>;

const taskFields = {
  projectID: storedID,
  title: z.string().max(200),
  prompt: text,
  fixPrompt: text.optional(),
  trigger: triggerSchema,
  enabled: z.boolean(),
  threadMode: threadMode.optional(),
  threadID: storedID.optional(),
};
export const automationTaskSchema = z.object({
  ...taskFields,
  id: storedID,
  nextRunAt: timestamp.optional(),
  cursor: githubCursorSchema.optional(),
  lastThreadID: storedID.optional(),
  lastRunStatus: runStatus.optional(),
  modelSelection: taskModelSchema.optional(),
  runs: z.array(z.object({
    id: storedID, threadID: storedID, startedAt: timestamp, status: runStatus, failure: z.string().optional(),
  }).passthrough()).optional(),
}).passthrough();
export type AutomationTask = z.infer<typeof automationTaskSchema>;

export const remoteAddressSchema = z.strictObject({ environmentId: id, taskId: storedID });
export type RemoteAddress = z.infer<typeof remoteAddressSchema>;
export const remoteStartSchema = z.object({
  address: remoteAddressSchema, projectId: id.optional(), repository: z.string().optional(),
  providerInstanceId: id, model: id, options: z.record(id, modelOption).optional(),
  task: text, title: z.string().max(120), role: z.string().optional(),
  isolation, runtimeMode, interactionMode, inheritsRuntimeMode: z.boolean().optional(),
  driverKind: id.optional(), delegatedFrom: z.strictObject({ threadId: id, title: z.string() }).optional(),
}).passthrough();
export type RemoteStart = z.infer<typeof remoteStartSchema>;

export const delegatedStatus = z.enum(["queued", "starting", "running", "waiting", "completed", "failed", "cancelled", "interrupted"]);
export type DelegatedStatus = z.infer<typeof delegatedStatus>;
export const pendingApprovalSchema = z.object({ requestId: id, kind: id, runId: id }).passthrough();
export const remoteChildSchema = z.object({ environmentId: id, threadId: id, label: z.string(), link: z.string().optional() }).passthrough();
export const remoteSnapshotSchema = z.object({
  taskId: storedID, status: delegatedStatus, child: remoteChildSchema.optional(), runId: id.optional(),
  providerInstanceId: id.optional(), model: id.optional(), executedModel: id.optional(),
  summary: z.string().optional(), hasPendingQuestion: z.boolean().optional(),
  pendingApproval: pendingApprovalSchema.optional(), driverKind: id.optional(),
}).passthrough();
export type RemoteSnapshot = z.infer<typeof remoteSnapshotSchema>;
export const delegatedTaskSchema = z.object({
  id: storedID, projectID: storedID, parentThreadID: storedID.optional(), parentTurnID: storedID.optional(), childThreadID: storedID.optional(),
  clientRequestID: id.optional(), title: z.string(), role: z.string().optional(), model: taskModelSchema,
  permission: permissionSchema, isolation, createdAt: timestamp, sourceDirectory: z.string().optional(),
  parentMessageID: id.optional(), interactionMode: interactionMode.optional(), waitingForChildResults: z.boolean().optional(),
  initialPrompt: text.optional(),
  pinnedCheckout: z.object({ path: z.string(), branch: z.string(), head: z.string(), owner: id, base: z.string().optional() }).passthrough().optional(),
  remoteRequest: remoteStartSchema.optional(), remoteSource: id.optional(), remoteSnapshot: remoteSnapshotSchema.optional(),
  status: delegatedStatus, runID: storedID.optional(), startedAt: timestamp.optional(), completedAt: timestamp.optional(),
  summary: z.string().optional(), deliveredAt: timestamp.optional(),
  cancelRequestedAt: timestamp.optional(), cancelReason: z.string().optional(),
}).passthrough();
export type DelegatedTask = z.infer<typeof delegatedTaskSchema>;

export const taskDraftSchema = z.strictObject({
  ...taskFields, id: storedID.optional(), modelSelection: z.strictObject(modelFields).optional(),
});
export type TaskDraft = z.infer<typeof taskDraftSchema>;
export const taskRequest = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("save"), draft: taskDraftSchema }),
  z.strictObject({ kind: z.literal("delete"), taskID: storedID }),
  z.strictObject({ kind: z.literal("enable"), taskID: storedID, enabled: z.boolean() }),
  z.strictObject({ kind: z.literal("run"), taskID: storedID }),
  z.strictObject({ kind: z.literal("decideFix"), threadID: storedID, runID: storedID, approved: z.boolean() }),
  z.strictObject({ kind: z.literal("cancelChild"), threadID: storedID, taskID: storedID }),
  z.strictObject({ kind: z.literal("remoteThreadLink"), threadID: storedID, taskID: storedID.optional() }),
  z.strictObject({ kind: z.literal("errors") }),
  z.strictObject({ kind: z.literal("models"), projectID: storedID }),
]);
export type TaskRequest = z.infer<typeof taskRequest>;

export const optionDescriptorSchema = z.object({
  id, label: z.string(), type: z.enum(["select", "boolean"]),
  options: z.array(z.object({ id, label: z.string() })).optional(),
  currentValue: modelOption.optional(),
}).passthrough();
export const capabilityModelSchema = z.object({
  id, label: z.string(), options: z.array(optionDescriptorSchema),
}).passthrough();
export const capabilitySchema = z.object({
  providers: z.array(z.object({
    providerInstanceId: id, driverKind: id, label: z.string(), models: z.array(capabilityModelSchema),
    runtimeModes: z.array(runtimeMode), interactionModes: z.array(interactionMode),
    omittedModels: z.number().int().nonnegative().optional(),
  }).passthrough()),
  isolationModes: z.array(isolation),
}).passthrough();
export type Capabilities = z.infer<typeof capabilitySchema>;
export type ModelMenu = { settings: z.infer<typeof taskModelSchema>; label: string; models: z.infer<typeof capabilityModelSchema>[] };
export type TaskResponse =
  | { kind: "saved"; task: AutomationTask }
  | { kind: "queued"; threadID: string }
  | { kind: "link"; url?: string }
  | { kind: "errors"; errors: Record<string, string> }
  | { kind: "models"; providers: ModelMenu[] }
  | { kind: "ok" };

const identity = { requestID: workspaceID, threadID: workspaceID, turnID: workspaceID };
export const taskToolEventSchema = z.object({
  ...identity,
  type: z.enum(["automationTool", "delegationTool"]),
  name: id, argumentsJSON: z.string().max(1024 * 1024),
});
export type TaskToolEvent = z.infer<typeof taskToolEventSchema>;
export const taskToolCancellationSchema = z.object({
  ...identity, type: z.enum(["automationToolCancelled", "delegationToolCancelled"]),
});

export const toolSchedule = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("once"), runAt: z.iso.datetime({ offset: true }) }),
  z.strictObject({
    type: z.literal("fixed_time"), timeOfDay: z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/),
    weekdays: z.array(weekday).max(7).optional(), timeZone: z.string().max(120).optional(),
  }),
  z.strictObject({ type: z.literal("interval"), everyMs: z.number().int().min(60_000).max(31_536_000_000) }),
  z.strictObject({ type: z.literal("github"), event: eventKind, label: z.string().max(100).optional() }),
]);
export type ToolSchedule = z.infer<typeof toolSchedule>;

const scheduleTarget = { scheduledTaskId: storedID.optional(), projectId: storedID.optional() };
export const automationInputs = {
  schedule_task: z.strictObject({
    ...scheduleTarget, title: z.string().max(200).optional(), prompt: text.optional(), fixPrompt: text.optional(),
    enabled: z.boolean().optional(), schedule: toolSchedule.optional(),
    bindToCurrentThread: z.boolean().optional(), freshSession: z.boolean().optional(),
  }),
  list_scheduled_tasks: z.strictObject(scheduleTarget),
  delete_scheduled_task: z.strictObject({ ...scheduleTarget, scheduledTaskId: storedID }),
  list_scheduled_task_projects: z.strictObject({}),
};
const targetSchema = z.strictObject({
  providerInstanceId: id.optional(), driverKind: id.optional(), model: id.optional(),
  options: z.union([z.record(id, modelOption), z.array(z.strictObject({ id, value: modelOption }))]).optional(),
  environmentId: id.optional(), projectId: id.optional(),
});
export const delegationInputs = {
  orchestrator_capabilities: z.strictObject({ environmentId: id.optional(), search: z.string().max(200).optional() }),
  delegate_task: z.strictObject({
    task: text.trim().min(1).refine((value) => !value.includes("\0"), "Task contains a NUL."),
    title: z.string().trim().max(120).optional(),
    role: z.enum(["implementation", "research", "review", "design", "test", "general"]).optional(),
    isolation: isolation.optional(), mode: z.enum(["async", "wait"]).optional(),
    timeoutMs: z.number().min(0).max(45_000).optional(), clientRequestId: id.optional(),
    runtimeMode: z.union([z.literal("inherit"), runtimeMode]).optional(),
    interactionMode: z.union([z.literal("inherit"), interactionMode]).optional(),
    target: z.union([targetSchema, z.string().max(32_768)]).optional(),
  }),
  task_status: z.strictObject({ taskId: storedID }),
  task_cancel: z.strictObject({ taskId: storedID, reason: z.string().max(2000).optional(), clientRequestId: id.optional() }),
};
export const parseTarget = (target: z.infer<typeof delegationInputs.delegate_task>["target"]) =>
  typeof target === "string" ? targetSchema.parse(JSON.parse(target)) : target;
export type DelegateInput = z.infer<typeof delegationInputs.delegate_task>;

export function canSchedule(thread: Conversation): boolean {
  return !thread.importedPiSessionID && thread.delegatedPermission == null &&
    (thread.automationRun == null || thread.automationRun.bound === true);
}

export function isTaskProject(project: Project): boolean {
  return !project.detached && !project.kind;
}

export function terminal(status: DelegatedStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled" || status === "interrupted";
}

export function needsDelivery(task: DelegatedTask): boolean {
  return task.parentThreadID != null && terminal(task.status) && task.deliveredAt == null;
}

export function boundThread(task: AutomationTask): string | undefined {
  return task.threadMode == null || task.threadMode === "new_thread" ? undefined : task.threadID;
}
