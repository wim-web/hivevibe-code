import { fromUnixMillis, workspaceDate } from "./workspace/time";
import { z } from "zod";
import { snoozeOptionSchema } from "./remote/snoozeOption";
import { chatAttachmentSchema } from "./chat/contract";
import { cloudEnvironmentSchema } from "./providers/contract";
import { githubLinkSchema, githubWatchSchema, type GithubObservation } from "./github/contract";
import { automationRunSchema, automationTaskSchema, delegatedTaskSchema } from "./tasks/contract";
import { contextUsage, type SessionEvent } from "./sessions/protocol";

export const now = () => fromUnixMillis(Date.now());
export const date = workspaceDate;
export const newID = () => crypto.randomUUID().toUpperCase();
export const uuid = z.string().regex(/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i).toUpperCase();
const text = z.string().optional();
const flag = z.boolean().optional();
const time = z.number().optional();
const strings = z.array(z.string()).optional();
const id = uuid.optional();
const idleMode = z.enum(["off", "onReturn", "beforeCacheExpires"]).optional();
const streaming = z.enum(["turn", "paragraph"]).optional();
// A new mode goes in a field of its own: builds that don't know it refuse the whole workspace.
const environment = z.enum(["local", "worktree"]).optional();
export const permissionSchema = z.enum(["supervised", "autoAcceptEdits", "auto", "fullAccess"]);
export type ToolPermission = z.infer<typeof permissionSchema>;
const savedPermission = z.preprocess(value => value === "shellAndEdits" ? "fullAccess" : value, permissionSchema);
const permissions = z.record(z.string(), savedPermission);
export const attachmentSchema = chatAttachmentSchema.safeExtend({ id: uuid });
export type ComposerAttachment = z.infer<typeof attachmentSchema>;
const attachments = z.array(attachmentSchema);
const defaulted = <T extends z.ZodType>(schema: T, fallback: z.infer<T>) =>
  z.preprocess(value => value ?? fallback, schema);

// Preserve unrecognized keys, including fields written by later builds.
export const modelSchema = z.looseObject({
  provider: defaulted(z.string().regex(/^(?:(?:codex|claude)(?::[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})?|copilot|opencode|local|openai|anthropic|pi(?:-key)?:[a-z0-9][a-z0-9-]{0,63})$/i), "openai"),
  model: defaulted(z.string(), "gpt-5-mini"),
  endpoint: defaulted(z.string(), "http://127.0.0.1:11434/v1"),
  contextWindow: defaulted(z.number().int(), 8192),
  localTools: flag, localImages: flag, piLoginProfile: text,
  thinkingLevel: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]).optional(),
  options: z.record(z.string(), z.union([z.string(), z.boolean()])).optional(),
});
export type ModelSettings = z.infer<typeof modelSchema>;
const preferences = z.looseObject({
  enabled: flag, displayName: text, accentColor: text, toolPermission: savedPermission.optional(),
  hiddenModels: strings, modelOrder: strings, customModels: strings, endpoint: text,
  contextWindow: z.number().int().optional(), localTools: flag, localImages: flag,
  launchArgs: text, binaryPath: text, homePath: text, serverUrl: text, autoCompactWindow: text,
  idleCompaction: idleMode,
});
export type ProviderPreferences = z.infer<typeof preferences>;
const queued = z.looseObject({
  id: uuid, text: z.string(), attachments: attachments.optional(), skipCompaction: flag, isTerminalReport: flag, freshContext: flag,
  remoteDeviceID: z.uuid().optional(),
});
export type QueuedMessage = z.infer<typeof queued>;
const sideChat = z.looseObject({
  id: uuid, cutoff: text, model: modelSchema, title: z.string(), draft: z.string(), attachments: attachments.optional(),
  sourceDraft: text, submissionID: id, hasStarted: z.boolean(),
});
export type SideChat = z.infer<typeof sideChat>;
export const threadContextRecordSchema = z.object({
  provider: z.string(),
  reading: z.object({ usage: contextUsage, at: z.number() }).nullable().transform(v => v ?? undefined).optional(),
  compaction: z.object({
    afterTokens: z.number().int().nullable().transform(v => v ?? undefined).optional(), at: z.number(),
  }).nullable().transform(v => v ?? undefined).optional(),
});
const providerSubagent = z.looseObject({
  parentThreadID: uuid, model: text, effort: text, nativeID: text, provider: text, prompt: text,
  status: z.enum(["pending", "running", "waiting", "idle", "completed", "failed", "cancelled", "interrupted"]).catch("interrupted").optional(),
  progress: text, result: text, startedAt: time, completedAt: time, parentMessageID: text,
});
const localLocation = z.union([
  z.strictObject({ project: z.object({}) }),
  z.strictObject({ newWorktree: z.object({ branch: z.string(), base: z.string(), cow: flag }) }),
  z.strictObject({ worktree: z.object({ path: z.string(), base: text }) }),
]);
const locationSchema = z.union([
  localLocation,
  z.strictObject({ codexCloud: z.object({
    previous: localLocation.optional(), startFromRemote: flag, environment: cloudEnvironmentSchema.optional(),
  }) }),
]);
const worktreeLaunch = z.looseObject({
  prompt: z.string(), id, originalDraft: text, stage: z.enum(["createCheckout", "openThread", "sendPrompt"]),
  failure: text, targetPath: text, interruption: z.enum(["cancel", "workLocally"]).optional(),
  checkout: z.looseObject({ path: z.string(), branch: z.string(), head: z.string(), owner: z.string(), base: text, shared: strings }).optional(),
});
const point = z.object({ threadID: uuid, messageID: z.string() });
const contextTransfer = z.looseObject({
  id: uuid, type: z.literal("merge_back"), sourceThreadID: uuid, targetThreadID: uuid,
  sourcePoint: point, basePoint: point, status: z.enum(["pending", "consumed", "superseded"]),
  error: text, context: text, createdAt: z.number(), updatedAt: z.number(), consumedAt: time,
});
const conversation = z.looseObject({
  id: uuid, title: z.string(), archived: z.boolean(), lastActiveAt: time, location: locationSchema.optional(),
  shelf: z.enum(["active", "pinned", "settled"]).optional(), isDraft: flag,
  worktreeLaunch: worktreeLaunch.optional(), worktreeStartsFromRemote: flag,
  composerText: text, composerAttachments: attachments.optional(),
  composerSubmission: z.looseObject({ previousUserMessageID: text, id }).optional(),
  queuedMessages: z.array(queued).optional(), forkOrigin: z.looseObject({
    threadID: uuid, messageID: z.string(), sourceContext: threadContextRecordSchema.optional(),
  }).optional(),
  quotedFrom: id, separateFromParent: flag, childrenCollapsed: flag, threadGroupID: id,
  dismissedPullRequests: z.array(z.string()).optional(),
  pullRequestWakes: z.array(z.looseObject({
    id: uuid, reference: z.string(), changes: z.array(z.string()),
    fixes: z.array(z.enum(["conflicts", "failedChecks", "feedback", "passedChecks", "closed"])).optional(),
  })).optional(),
  linkedPullRequests: z.array(githubLinkSchema).optional(), linkedIssues: z.array(githubLinkSchema).optional(),
  pullRequestWatches: z.array(githubWatchSchema).optional(), automationRun: automationRunSchema.optional(),
  snoozedUntil: time, modelSelection: modelSchema.optional(), historyModel: modelSchema.optional(), retainsHistoryModel: flag,
  sideChats: z.array(sideChat).optional(), importedPiSessionID: text, sidebarAnchorAt: time, sidebarPinOrder: text,
  sidebarActiveOrder: text, unseenTurnEnd: z.enum(["done", "failed"]).optional(), delegatedPermission: savedPermission.optional(),
  delegatedInteractionMode: z.enum(["default", "plan"]).optional(),
  delegatedFrom: z.looseObject({ environmentID: z.string(), threadID: z.string(), title: z.string() }).optional(),
  contextTransfers: z.array(contextTransfer).optional(),
  providerSubagent: providerSubagent.optional(), lastRewindID: id,
  titleHistory: z.union([z.object({ manual: z.object({}) }), z.object({ automatic: z.object({
    _0: z.object({ messageCount: z.number().int(), recentMessageIDs: z.array(z.string()) }),
  }) })]).optional(),
});
export type Conversation = z.infer<typeof conversation>;

export function cloudSettings(thread?: Conversation) {
  return thread?.location && "codexCloud" in thread.location ? thread.location.codexCloud : undefined;
}

export function isCodexCloud(thread?: Conversation) {
  return !!cloudSettings(thread);
}

export const projectIcon = z.union([
  z.strictObject({ symbol: z.strictObject({ _0: z.string(), _1: z.string() }) }),
  z.strictObject({ monogram: z.strictObject({ _0: z.string(), _1: z.string() }) }),
  z.strictObject({ emoji: z.strictObject({ _0: z.string() }) }),
  z.strictObject({ image: z.strictObject({ png: z.base64().max(180_000) }) }),
]);
const project = z.looseObject({
  id: uuid, path: z.string(), title: z.string(), toolPermissions: permissions.optional(),
  permission: savedPermission.optional(), allowEdits: flag, supervisedTools: flag,
  detached: flag, pinned: flag, inSidebarScope: flag, sidebarFolderCollapsed: flag,
  conversations: z.array(conversation), selectedConversation: id, createdAt: time,
  modelOverride: modelSchema.optional(), kind: z.literal("scratch").optional(),
  icon: projectIcon.optional(), threadEnvMode: environment, threadEnvCow: flag, newWorktreesStartFromRemote: flag, responseStreamingMode: streaming,
});
export type Project = z.infer<typeof project>;
const folderKey = z.union([uuid, z.literal("scratch")]);
const threadGroup = z.looseObject({ id: uuid, name: z.string(), folder: folderKey, collapsed: flag });
const projectGroup = z.looseObject({
  id: uuid, name: z.string(), projectIDs: z.array(uuid), includesScratch: flag, sidebarCollapsed: flag,
});
export const workspaceSchema = z.looseObject({
  projects: z.array(project), selectedProject: id, lastUsedProject: id, model: modelSchema,
  lastPickedModel: modelSchema.optional(), newThreadModelPriority: z.enum(["lastPicked", "project"]).optional(),
  commitWriting: z.looseObject({
    style: z.enum(["repo_conventions", "conventional_commits", "custom"]), customInstructions: z.string(),
    writerModel: modelSchema.optional(),
  }).optional(),
  threadTitles: z.looseObject({ enabled: z.boolean(), interval: z.number().int(), model: modelSchema.optional() }).optional(),
  pullRequestGuide: z.looseObject({ isEnabled: z.boolean(), model: modelSchema.optional(), instructions: z.string() }).optional(),
  threadPullRequestPreferences: z.looseObject({
    proactivePanels: flag, settleOnMerge: flag, inactivityDays: z.number().int().optional(),
    watchReactions: z.record(z.string(), z.enum(["ignore", "report", "act"])).optional(),
    keepPullRequests: flag, watchNewLinksEnabled: flag,
  }).optional(),
  snoozeOptions: z.array(snoozeOptionSchema).optional(),
  welcomeCompleted: flag, addProjectBaseDirectory: text, confirmThreadArchive: flag, worktreesDirectory: text,
  newWorktreesStartFromRemote: flag, defaultThreadEnvMode: environment, defaultThreadEnvCow: flag, responseStreamingMode: streaming,
  stashedPrompts: z.array(z.looseObject({ id: uuid, createdAt: z.number(), prompt: z.string(), attachments })).optional(),
  threadLinkID: id, snoozedShelfExpanded: flag,
  favoriteModels: z.array(z.object({ account: z.string(), model: z.string() })).optional(),
  providers: z.record(z.string(), preferences).optional(), piProviders: strings, idleCompaction: idleMode,
  dismissedResumeCompaction: strings, defaultToolPermission: savedPermission.optional(), toolsWithoutApproval: strings,
  projectOrder: z.array(folderKey).optional(), threadGroups: z.array(threadGroup).optional(),
  projectGroups: z.array(projectGroup).optional(), ungroupedProjectsCollapsed: flag,
  automationTasks: z.array(automationTaskSchema).optional(), delegatedTasks: z.array(delegatedTaskSchema).optional(),
}).refine(({ projects }) => {
  const ids = projects.flatMap(p => [p.id, ...p.conversations.flatMap(c => [c.id, ...c.sideChats?.map(s => s.id) ?? []])]);
  return ids.length === new Set(ids).size;
}, "The workspace contains duplicate identifiers.");
export type Workspace = z.infer<typeof workspaceSchema>;

type EventOf<T extends SessionEvent["type"]> = Extract<SessionEvent, { type: T }>;
export type ChatMessage = EventOf<"history">["messages"][number];
export type ToolApproval = EventOf<"toolApproval">;
export type AgentQuestion = EventOf<"agentQuestion"> & { responseMode?: "message" };
export type ThreadState = {
  messages: ChatMessage[];
  phase: "idle" | "starting" | "running" | "stopping" | "failed";
  turnID?: string;
  remoteDeviceID?: string;
  lastFinishedTurnID?: string;
  titleGeneration?: { messageID: string };
  partial?: string;
  activity?: string;
  error?: string;
  inputMode?: EventOf<"inputMode">["mode"];
  toolApprovals?: ToolApproval[];
  agentQuestions?: AgentQuestion[];
  commands?: EventOf<"ready">["commands"];
  supportsImages?: boolean;
  contextUsage?: NonNullable<EventOf<"contextUsage">["usage"]>;
  compactBeforeSendTokens?: number;
  notices?: (EventOf<"notice"> & { id: string })[];
  extensionStatuses?: Record<string, string>;
  backgroundTasks?: EventOf<"backgroundTasks">["tasks"];
  queuePaused?: boolean;
  queueDelivery?: Record<string, "sending" | "accepted" | "skipping">;
  interruptedAfter?: string;
  workingSince?: number;
  sessionReady?: boolean;
  stoppable?: boolean;
  runningSubagentCount?: number;
  subagentProgress?: string;
};
export type Snapshot = {
  workspace: Workspace;
  threads: Record<string, ThreadState>;
  revision: number;
  snoozeUndoCount?: number;
  githubLinkRevision?: number;
  githubPullRequest?: GithubObservation;
  terminalJobs?: Record<string, number>;
  deviceSettings?: import("./settings/contract").DeviceSettings;
  threadLinkScope?: string;
  draftListing?: { id: string; title: string; listed: boolean; isFirstDraftOfAddedProject?: boolean };
  /** How the window is split. The selected thread is the active pane. */
  panes?: import("./panes").PaneSplit;
  error?: string;
};

export function interruptibleTurn(thread: Conversation, state?: ThreadState) {
  if (thread.providerSubagent || thread.importedPiSessionID || thread.worktreeLaunch ||
      state?.phase !== "running" || state.inputMode !== "steer" || state.agentQuestions?.length || state.toolApprovals?.length) return;
  return state.turnID;
}

export function selected(workspace: Workspace) {
  const project = workspace.projects.find(p => p.id === workspace.selectedProject && !p.detached);
  const thread = project?.conversations.find(t => t.id === project.selectedConversation && !t.archived);
  return { project, thread };
}

/** A thread that can be on screen, so neither archived nor in a detached project. */
export function findOpen(workspace: Workspace, threadID: string) {
  for (const project of workspace.projects) {
    if (project.detached) continue;
    const thread = project.conversations.find(t => t.id === threadID && !t.archived);
    if (thread) return { project, thread };
  }
}

export function locate(workspace: Workspace, threadID: string) {
  for (const project of workspace.projects) {
    const thread = project.conversations.find(t => t.id === threadID);
    if (thread) return { project, thread };
  }
  throw new Error("This thread is no longer available.");
}

export type ThreadEnvironment = "local" | "worktree" | "cow";
const withCow = (mode?: "local" | "worktree", cow?: boolean) => mode === "worktree" && cow ? "cow" : mode;
export const workspaceEnvironment = (workspace: Workspace): ThreadEnvironment =>
  withCow(workspace.defaultThreadEnvMode, workspace.defaultThreadEnvCow) ?? "local";
/** The project's own choice, if it has one. */
export const projectEnvironment = (project?: Project): ThreadEnvironment | undefined =>
  withCow(project?.threadEnvMode, project?.threadEnvCow);

export function newThreadEnvironment(workspace: Workspace, project?: Project): ThreadEnvironment {
  return project?.kind ? "local" : projectEnvironment(project) ?? workspaceEnvironment(workspace);
}

export function newThreadsUseWorktree(workspace: Workspace, project?: Project) {
  return newThreadEnvironment(workspace, project) !== "local";
}

export function worktreesStartFromRemote(workspace: Workspace, project?: Project) {
  return project?.newWorktreesStartFromRemote ?? workspace.newWorktreesStartFromRemote ?? true;
}

export function workingDirectory(project: Project, thread?: Conversation) {
  return thread?.location && "worktree" in thread.location ? thread.location.worktree.path : project.path;
}

export function account(model: ModelSettings) {
  if (model.provider === "local") return "local:" + model.endpoint;
  return model.provider.startsWith("pi:") && model.piLoginProfile
    ? model.provider + ":" + model.piLoginProfile : model.provider;
}

export function awaitsFirstSend(thread: Conversation) {
  return !!thread.isDraft && !thread.historyModel && !thread.worktreeLaunch && !thread.composerSubmission;
}

export function effectiveModel(workspace: Workspace, project?: Project, thread?: Conversation): ModelSettings {
  const own = project?.modelOverride;
  const sticky = workspace.lastPickedModel;
  const draft = workspace.newThreadModelPriority === "project" ? own ?? sticky : sticky ?? own;
  const started = thread && !awaitsFirstSend(thread);
  const choice = thread?.modelSelection ?? (thread?.retainsHistoryModel ? thread.historyModel : undefined)
    ?? (started ? own : draft) ?? workspace.model;
  if (thread?.historyModel && !thread.modelSelection && account(thread.historyModel) !== account(choice)) {
    return thread.historyModel;
  }
  return choice;
}

export function permission(workspace: Workspace, project?: Project, thread?: Conversation,
  model = effectiveModel(workspace, project, thread), connectedParent?: ToolPermission): ToolPermission {
  const { provider } = model;
  const automatic = /^(?:codex|claude|copilot)(?::|$)/.test(provider);
  const builtin = provider === "opencode" ? "fullAccess" : automatic ? "auto" : "supervised";
  const configured = project?.toolPermissions?.[provider] ?? workspace.providers?.[provider]?.toolPermission ?? builtin;
  const ceiling = thread?.automationRun?.context ? "supervised" : thread?.delegatedPermission ?? "fullAccess";
  const modes = permissionSchema.options;
  const mode = modes[Math.min(modes.indexOf(configured), modes.indexOf(ceiling), modes.indexOf(connectedParent ?? "fullAccess"))]!;
  return mode === "auto" && !automatic ? "supervised" : mode;
}
