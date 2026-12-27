import { z } from "zod";
import { attachmentKeyPattern, maxStoredFileBytes } from "../../../Server/attachment-reference";

export const maxDraftLength = 120_000;
export const maxAttachmentCount = 100;
export const maxAttachmentBytes = 20 * 1024 * 1024;
export const maxTextAttachmentBytes = 64 * 1024;
export const maxImageAttachmentBytes = (9 * 1024 * 1024 / 2 / 4 - 1) * 3;

const id = z.string().min(1).max(512).refine((value) => !value.includes("\0"));
const scope = { threadID: id, sideChatID: id.optional() };
const messageSource = z.strictObject({ ...scope, messageID: z.string().min(1).max(1024) });
export type QuoteSource = z.infer<typeof messageSource>;
// A whole-thread snapshot has no single source message. It never includes side chats.
export const quoteSourceSchema = z.union([messageSource, z.strictObject({ threadID: id, messageID: z.null() })]);
const text = z.string().max(maxDraftLength);
const mimeType = z.enum(["image/png", "image/jpeg", "text/plain"]);
const byteCount = (base64: string) =>
  base64.length / 4 * 3 - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);

export const attachmentPayloadSchema = z.strictObject({
  mimeType,
  data: z.base64().min(4).max(Math.ceil(maxImageAttachmentBytes / 3) * 4),
}).refine(({ data, mimeType }) =>
  byteCount(data) <= (mimeType === "text/plain" ? maxTextAttachmentBytes : maxImageAttachmentBytes),
  "Attachment exceeds its size limit",
);

export const storedFileSchema = z.strictObject({
  key: z.string().regex(attachmentKeyPattern),
  sizeBytes: z.number().int().positive().max(maxStoredFileBytes),
});

export const chatAttachmentSchema = z.strictObject({
  id,
  name: z.string().min(1).max(1024).refine((value) => !value.includes("\0")),
  payload: attachmentPayloadSchema.optional(),
  storedFile: storedFileSchema.optional(),
  sideChatReference: z.boolean().optional(),
  messageQuote: quoteSourceSchema.optional(),
}).refine(file => !file.storedFile || !(file.payload || file.sideChatReference || file.messageQuote), "Invalid file attachment");

const attachments = z.array(chatAttachmentSchema).max(maxAttachmentCount).superRefine((entries, context) => {
  if (entries.reduce((sum, entry) => sum + byteCount(entry.payload?.data ?? ""), 0) > maxAttachmentBytes) {
    context.addIssue({ code: "custom", message: "Attachments exceed their total size limit" });
  }
  if (new Set(entries.map((entry) => entry.id)).size !== entries.length) {
    context.addIssue({ code: "custom", message: "Attachment IDs must be unique" });
  }
});

const content = { text, attachments };
const withContent = (value: { text: string; attachments: unknown[] }) =>
  value.text.trim().length > 0 || value.attachments.length > 0;

const answer = z.discriminatedUnion("kind", [
  z.strictObject({ questionID: id, kind: z.literal("text"), text: z.string().trim().min(1).max(4_000) }),
  z.strictObject({
    questionID: id, kind: z.literal("options"),
    selected: z.array(z.number().int().nonnegative()).min(1).max(100)
      .refine((indices) => new Set(indices).size === indices.length),
  }),
]);

export const questionDecisionSchema = z.discriminatedUnion("decision", [
  z.strictObject({
    decision: z.literal("answer"),
    answers: z.array(answer).min(1).max(100)
      .refine((answers) => new Set(answers.map(({ questionID }) => questionID)).size === answers.length),
  }),
  z.strictObject({ decision: z.literal("decline") }),
]);

export const questionReplySchema = z.discriminatedUnion("decision", [
  ...questionDecisionSchema.options,
  z.strictObject({
    decision: z.literal("save"),
    values: z.array(z.string().trim().min(1).max(65_536)).min(1).max(32),
  }),
]);

export type QuestionReply = z.infer<typeof questionReplySchema>;
export type QuestionAnswer = z.infer<typeof answer>;

export const chatRequest = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("draft"), ...scope, ...content }),
  z.strictObject({
    action: z.literal("send"), ...scope, ...content,
    mode: z.enum(["send", "queue", "steer"]), newSession: z.boolean().optional(),
    keepFullHistory: z.boolean().optional(),
  }).refine(withContent, "A message needs text or an attachment"),
  z.strictObject({ action: z.literal("stop"), ...scope }),
  z.strictObject({ action: z.literal("resume"), ...scope }),
  z.strictObject({ action: z.literal("retry"), ...scope }),
  z.strictObject({ action: z.literal("dismissNotice"), ...scope, noticeID: id }),
  z.strictObject({ action: z.literal("beginQueueEdit"), ...scope, queuedID: id }),
  z.strictObject({ action: z.literal("endQueueEdit"), ...scope, queuedID: id }),
  z.strictObject({ action: z.literal("queueEdit"), ...scope, queuedID: id, ...content })
    .refine(withContent, "A message needs text or an attachment"),
  z.strictObject({ action: z.literal("queueRemove"), ...scope, queuedID: id }),
  z.strictObject({ action: z.literal("queueSendNow"), ...scope, queuedID: id }),
  z.strictObject({ action: z.literal("queueMoveFirst"), ...scope, queuedID: id }),
  z.strictObject({
    action: z.literal("approval"), ...scope, requestID: id, turnID: id,
    decision: z.enum(["approve", "decline"]),
  }),
  z.strictObject({ action: z.literal("question"), ...scope, requestID: id, turnID: id, reply: questionReplySchema }),
  /** `local` keeps the fork in its source's folder. Left out, the fork starts where the project's new threads do. */
  z.strictObject({ action: z.literal("fork"), ...scope, messageID: id, workspace: z.enum(["local", "worktree", "cow"]).optional() }),
  z.strictObject({ action: z.literal("rewind"), ...scope, messageID: id, resend: z.boolean() }),
  z.strictObject({ action: z.literal("stash"), ...scope, ...content }).refine(withContent),
  z.strictObject({ action: z.literal("unstash"), ...scope, stashID: id }),
  z.strictObject({ action: z.literal("deleteStash"), ...scope, stashID: id }),
]);

export type ChatRequest = z.infer<typeof chatRequest>;
export type ChatResult = void | { draftRevision: number };
export type ChatAction = ChatRequest extends infer Request
  ? Request extends ChatRequest ? Omit<Request, keyof typeof scope> : never
  : never;
