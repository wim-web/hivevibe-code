import { z } from "zod";
import { quoteSourceSchema, storedFileSchema } from "../chat/contract";
import type { ComposerAttachment, ModelSettings, ToolPermission } from "../domain";

export interface ThreadContext {
  threadID: string;
  title: string;
  sessionDir: string;
  requiredLink?: string;
}

export interface AgentRuntime {
  binaryPath?: string;
  launchArgs?: string;
  home?: string;
  autoCompactWindow?: string;
  idleCompaction?: string;
  serverUrl?: string;
  serverPassword?: string;
}

export interface OpenSession {
  attachmentDirectory?: string;
  cwd: string;
  codexCloud?: { environmentID?: string };
  sessionDir: string;
  threadID: string;
  config?: ModelSettings;
  toolPermission: ToolPermission;
  forkMessageID?: string;
  requireHistory?: boolean;
  sideChatSource?: { threadID: string; sessionDir: string; cutoff?: string };
  readableThreads?: ThreadContext[];
  pullRequestTools?: boolean;
  automationTools?: boolean;
  automationContext?: { url: string; title: string; body: string };
  delegationTools?: boolean;
  interactionMode?: "default" | "plan";
  launchArgs?: string[];
  runtime?: AgentRuntime;
  contextWindows?: Record<string, number>;
}

export interface PromptInput {
  turnID: string;
  text: string;
  queuedID?: string;
  skipCompaction?: boolean;
  submissionID?: string;
  attachments?: ComposerAttachment[];
  sideChatContext?: string;
  freshContext?: boolean;
  threadContexts?: ThreadContext[];
  automationTaskID?: string;
  questionResponse?: boolean;
  idleCompaction?: "beforeCacheExpires" | "onReturn";
  contextHandoff?: { context: string; thread?: ThreadContext };
  responseStreaming?: "turn" | "paragraph";
}

export interface QueuedInput {
  turnID: string;
  queuedID: string;
  interrupt?: boolean;
  text?: string;
  attachments?: ComposerAttachment[];
}

export type GenerateTextInput = { config: ModelSettings; runtime?: AgentRuntime } & (
  | { type: "generateCommitMessage"; patch: string; style: "repo_conventions" | "conventional_commits" | "custom"; instructions?: string; relatedSubjects: string }
  | { type: "generateReviewGuide"; context: string; instructions: string }
  | { type: "generatePullRequestContent"; baseBranch: string; headBranch: string; commitSummary: string; diffSummary: string; diffPatch: string }
  | { type: "generateThreadTitle"; messages: string[] }
);

export const uuid = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
const text = z.string();
const count = z.number().int().nonnegative();
const role = z.enum(["user", "assistant"]);
const optionalText = text.nullable().transform((value) => value ?? undefined).optional();
const optionalCount = count.nullable().transform((value) => value ?? undefined).optional();
const scope = z.object({ threadID: uuid, turnID: uuid, requestID: uuid });
export const attachmentPayloadSchema = z.object({ mimeType: z.enum(["image/png", "image/jpeg", "text/plain"]), data: text });
const payload = attachmentPayloadSchema;
const sentAttachment = z.looseObject({
  id: uuid, name: text, mimeType: text, hasImage: z.boolean().optional(), hasText: z.boolean().optional(),
  messageQuote: quoteSourceSchema.optional(), storedFile: storedFileSchema.optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
});
export const chatMessageSchema = z.looseObject({
  id: text, role, text,
  queuedID: uuid.optional(),
  steered: z.boolean().optional(),
  submissionID: uuid.optional(),
  automationTaskID: uuid.optional(),
  canFork: z.boolean().optional(),
  isProgress: z.boolean().optional(),
  incompleteReply: z.enum(["interrupted", "truncated"]).optional(),
  idleCompaction: z.enum(["beforeCacheExpires", "onReturn"]).optional(),
  attachments: z.array(sentAttachment).optional(),
  handoffs: z.array(z.looseObject({ provider: text, model: text, fromProvider: optionalText, fromModel: optionalText })).optional(),
  compactions: z.array(z.looseObject({ beforeTokens: optionalCount, afterTokens: optionalCount, idleAge: optionalText })).optional(),
  widget: z.looseObject({ id: uuid, title: text }).optional(),
});
const messages = z.array(chatMessageSchema);
const command = z.object({
  name: text, source: z.enum(["builtin", "extension", "prompt", "skill"]),
  displayName: optionalText, description: optionalText, scope: optionalText, path: optionalText,
});
const question = z.object({
  id: text, header: text, prompt: text, options: z.array(z.object({ label: text, description: optionalText })),
  multiSelect: z.boolean(),
});
const httpURL = z.httpUrl().safeParse;
const secret = z.object({
  label: text, reason: text, placeholder: optionalText,
  url: optionalText.transform((value) => {
    if (value && httpURL(value).success) {
      const url = new URL(value);
      if (!url.username && !url.password) return value;
    }
  }),
  fields: z.array(z.object({ name: text, label: text, placeholder: optionalText, secret: z.boolean().default(true) }))
    .nonempty().refine((fields) => new Set(fields.map(({ name }) => name)).size === fields.length).optional(),
});
const approval = scope.extend({ type: z.literal("toolApproval"), requestID: text, tool: text, details: text, title: optionalText, reason: optionalText });
const toolRequestShape = scope.extend({ name: text, argumentsJSON: text });
const toolTypes = ["automationTool", "pullRequestTool", "delegationTool"] as const;
const toolCancelTypes = ["automationToolCancelled", "pullRequestToolCancelled", "delegationToolCancelled"] as const;
export const contextUsage = z.object({
  usedTokens: count, maxTokens: optionalCount, autoCompactThreshold: optionalCount,
  promptCacheTtlMs: optionalCount, promptCacheExpiresAt: optionalCount,
});
const task = z.object({
  id: text, kind: z.enum(["command", "monitor"]), label: text.default(""), startedAt: optionalCount,
  command: optionalText, outputFile: optionalText.transform((value) =>
    value?.startsWith("/") && value.endsWith(".output") && !value.includes("\0") ? value : undefined),
});

function knownItems<Schema extends z.ZodType>(schema: Schema) {
  return z.array(z.unknown()).default([]).transform((items): z.output<Schema>[] =>
    items.flatMap((item) => {
      const parsed = schema.safeParse(item);
      return parsed.success ? [parsed.data] : [];
    }));
}

export const wireEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("credential"), requestID: text, operation: z.enum(["exists", "read"]) }),
  z.object({
    type: z.literal("modelCatalog"), models: z.record(text, z.record(text, text)),
    thinkingLevels: z.record(text, z.record(text, z.array(text))).optional(),
  }),
  z.object({ type: z.literal("ready"), messages, commands: knownItems(command), supportsImages: z.boolean().default(false) }),
  z.object({ type: z.literal("history"), messages }),
  z.object({ type: z.literal("sentImage"), requestID: uuid, image: payload.nullish() }),
  z.object({ type: z.literal("sentFile"), requestID: uuid, file: payload.nullish() }),
  z.object({ type: z.literal("partial"), text }),
  z.object({ type: z.literal("activity"), text }),
  toolRequestShape.extend({ type: z.enum(toolTypes) }),
  scope.extend({ type: z.enum(toolCancelTypes) }),
  approval,
  z.object({ type: z.literal("toolApprovalEnded"), requestID: text }),
  z.object({
    type: z.literal("notice"), level: z.enum(["info", "warning", "error"]), text: optionalText,
    code: z.enum(["projectUntrusted", "skillUnreadable", "compacted", "secretSaved", "secretDeclined", "secretEnded"]).optional(),
  }),
  z.object({ type: z.literal("extensionStatus"), key: text, text: optionalText }),
  z.object({ type: z.literal("contextUsage"), usage: contextUsage.nullish() }),
  z.object({ type: z.literal("contextCompaction"), afterTokens: optionalCount }),
  z.object({ type: z.literal("contextWindow"), model: text, tokens: count }),
  z.object({
    type: z.literal("subagent"), nativeId: text, status: z.enum(["pending", "running", "waiting", "idle", "completed", "failed", "cancelled", "interrupted"]),
    title: optionalText, prompt: optionalText, model: optionalText, effort: optionalText, progress: optionalText,
    result: optionalText, startedAt: optionalCount, completedAt: optionalCount, stoppable: z.boolean().default(false),
  }),
  z.object({ type: z.literal("subagentMessage"), nativeId: text, id: text, role, text }),
  z.object({ type: z.literal("subagentActivity"), nativeId: text, text }),
  z.object({ type: z.literal("backgroundTasks"), tasks: knownItems(task) }),
  z.object({ type: z.literal("backgroundWorkStopFailed") }),
  z.object({
    type: z.literal("agentQuestion"), scope, questions: z.array(question).default([]), secret: secret.optional(),
    source: z.literal("extension").optional(),
  }).refine((event) => event.questions.length > 0 || event.secret !== undefined),
  z.object({ type: z.literal("agentQuestionEnded"), scope, status: z.enum(["answered", "declined", "expired", "cancelled"]) }),
  z.object({ type: z.literal("agentQuestionRejected"), scope }),
  z.object({ type: z.literal("inputMode"), turnID: uuid, mode: z.enum(["waiting", "steer", "background", "compacting"]) }),
  z.object({ type: z.literal("steerAccepted"), turnID: uuid, queuedID: uuid }),
  z.object({ type: z.literal("queueRejected"), turnID: uuid, queuedID: uuid, error: optionalText }),
  z.object({ type: z.literal("compactionSkipped"), turnID: uuid, queuedID: uuid }),
  z.object({ type: z.literal("resumeCompactionDismissed") }),
  z.object({ type: z.literal("forked"), threadID: uuid, error: optionalText }),
  z.object({ type: z.literal("rewindPrepared"), requestID: uuid, error: optionalText }),
  z.object({
    type: z.literal("finished"), turnID: uuid, messages, error: optionalText, handled: z.boolean().default(false),
    asyncQuestions: z.array(question).min(1).max(12).optional().catch(undefined),
  }),
  z.object({ type: z.literal("commitMessage"), text }),
  z.object({ type: z.literal("reviewGuide"), text }),
  z.object({ type: z.literal("threadTitle"), text }),
  z.object({ type: z.literal("pullRequestContent"), title: text, body: text }),
  z.object({ type: z.literal("fatal"), error: text }),
]);

export type WireEvent = z.output<typeof wireEvent>;
export type ReadyEvent = Extract<WireEvent, { type: "ready" }>;
export type FinishedEvent = Extract<WireEvent, { type: "finished" }>;
export type ApprovalEvent = z.output<typeof approval>;
export type RequestScope = z.output<typeof scope>;
export type QuestionEvent = Extract<WireEvent, { type: "agentQuestion" }>;
export type AttachmentPayload = z.output<typeof payload>;
export type AttachmentKind = "readSentImage" | "readSentFile";
export type QuestionAnswer = { questionID: string } & (
  | { kind: "text"; text: string }
  | { kind: "options"; selected: number[] }
);
export type ApprovalDecision = "approve" | "decline";
export type QuestionDecision = { decision: "answer"; answers: QuestionAnswer[] } | { decision: "decline" };
export type SessionToolType = typeof toolTypes[number];
export type SessionToolRequest = z.output<typeof toolRequestShape> & {
  type: SessionToolType;
  arguments: Record<string, unknown>;
};
export type GeneratedText = Extract<WireEvent, { type: "commitMessage" | "reviewGuide" | "threadTitle" | "pullRequestContent" }>;
export type CredentialRequest = Extract<WireEvent, { type: "credential" }>;

type ConsumedEventType =
  | "credential" | "sentImage" | "sentFile" | "forked" | "rewindPrepared"
  | SessionToolType | typeof toolCancelTypes[number] | GeneratedText["type"];
export type SessionEvent = Exclude<WireEvent, { type: ConsumedEventType }> | { type: "stopTimedOut"; turnID: string };

export type WireCommand =
  | ({ type: "open" } & OpenSession)
  | ({ type: "prompt" } & PromptInput)
  | ({ type: "steer" | "skipCompaction" } & QueuedInput)
  | { type: "cancel"; turnID: string }
  | { type: "fork"; threadID: string; messageID: string }
  | { type: "prepareRewind"; requestID: string; threadID: string; messageID: string }
  | { type: AttachmentKind; requestID: string; messageID: string; attachmentID: string }
  | { type: "stopSubagent"; nativeId: string }
  | { type: "stopBackgroundWork" }
  | ({ type: "toolApprovalResult"; decision: ApprovalDecision } & RequestScope)
  | ({ type: "agentQuestionResult"; scope: RequestScope } & (QuestionDecision | { decision: "save"; files: string[] }))
  | ({ type: "pullRequestToolResult" | "automationToolResult" | "delegationToolResult"; resultJSON?: string; error?: string } & RequestScope)
  | { type: "credentialResult"; requestID: string; key?: string; exists?: boolean; error?: boolean }
  | GenerateTextInput;
