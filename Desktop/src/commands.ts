import { z } from "zod";
import { chatAttachmentSchema, maxAttachmentCount } from "./chat/contract";
import { uuid } from "./domain";
import { panesSchema } from "./panes";
const name = z.string().trim().min(1).max(512).refine(s => !s.includes("\0"));
const threadID = uuid;
const projectID = uuid;
const sideChatID = uuid.optional();
const messageID = z.string().min(1).max(1024);

export const workspaceRequest = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("welcome") }),
  z.strictObject({ action: z.literal("new"), projectID: projectID.nullable(), prompt: z.string().max(8000).optional(),
    fromDraft: z.strictObject({ projectID, threadID }).optional() }),
  z.strictObject({ action: z.literal("select"), threadID }),
  z.strictObject({ action: z.literal("attachImages"), threadID,
    images: z.array(chatAttachmentSchema.refine(file => file.payload?.mimeType.startsWith("image/") &&
      !file.messageQuote && !file.sideChatReference)).min(1).max(maxAttachmentCount) }),
  z.strictObject({ action: z.literal("arrangePanes"), panes: panesSchema.optional(), threadID }),
  z.strictObject({ action: z.literal("home") }),
  z.strictObject({ action: z.literal("rename"), threadID, title: name }),
  z.strictObject({ action: z.literal("regenerateTitle"), threadID }),
  z.strictObject({ action: z.literal("archive"), threadID, archived: z.boolean() }),
  z.strictObject({ action: z.literal("discard"), threadID }),
  z.strictObject({ action: z.literal("convert"), threadID }),
  z.strictObject({ action: z.literal("row"), threadID, operation: z.enum(["settle", "unsettle", "pin", "unpin", "wake", "dismissWoke"]) }),
  z.strictObject({ action: z.literal("move"), threadID, shelf: z.enum(["pinned", "active"]), targetID: uuid.optional(), position: z.literal("first").optional() }),
  z.strictObject({ action: z.literal("snoozedShelf"), expanded: z.boolean() }),
  z.strictObject({ action: z.literal("undoSnooze") }),
  z.strictObject({ action: z.literal("snooze"), threadID, until: z.number() }),
  z.strictObject({ action: z.literal("project"), projectID, operation: z.enum(["pin", "unpin", "expand", "collapse", "detach", "attach", "relink"]) }),
  z.strictObject({ action: z.literal("scope"), projectIDs: z.array(uuid) }),
  z.strictObject({ action: z.literal("reorderProjects"), projectIDs: z.array(uuid) }),
  z.strictObject({ action: z.literal("group"), id: uuid.optional(), name, projectIDs: z.array(uuid), includesScratch: z.boolean() }),
  z.strictObject({ action: z.literal("deleteGroup"), id: uuid }),
  z.strictObject({ action: z.literal("toggleGroup"), id: uuid.optional() }),
  z.strictObject({ action: z.literal("createThreadGroup"), threadID, name }),
  z.strictObject({ action: z.literal("renameThreadGroup"), id: uuid, name }),
  z.strictObject({ action: z.literal("threadGroup"), id: uuid, operation: z.enum(["expand", "collapse", "delete"]) }),
  z.strictObject({ action: z.literal("moveToThreadGroup"), threadID, groupID: uuid.nullable() }),
  z.strictObject({ action: z.literal("threadTree"), threadID, operation: z.enum(["expand", "collapse", "detach", "attach"]) }),
  z.strictObject({ action: z.literal("mergeBack"), threadID }),
  z.strictObject({ action: z.literal("newSide"), threadID, text: z.string().max(120000), attachments: z.array(chatAttachmentSchema).max(100) }),
  z.strictObject({ action: z.literal("openPanel"), threadID }),
  z.strictObject({ action: z.literal("closeSide"), threadID, sideChatID: uuid }),
  z.strictObject({ action: z.literal("deleteSide"), threadID, sideChatID: uuid }),
  z.strictObject({ action: z.literal("openSide"), threadID, sideChatID: uuid }),
  z.strictObject({ action: z.literal("attachSide"), threadID, sideChatID: uuid }),
  z.strictObject({ action: z.literal("quoteMessages"), threadID, sideChatID,
    messageIDs: z.array(messageID).min(1).max(maxAttachmentCount), targetID: uuid.nullable() }),
  z.strictObject({ action: z.literal("quoteThread"), threadID, targetID: uuid }),
  z.strictObject({ action: z.literal("removeQuotes"), threadID, attachmentIDs: z.array(uuid).min(1).max(maxAttachmentCount) }),
  z.strictObject({ action: z.literal("stopBackground"), threadID }),
  z.strictObject({ action: z.literal("disconnect"), threadID }),
  z.strictObject({ action: z.literal("backgroundOutput"), threadID, taskID: name }),
  z.strictObject({ action: z.literal("stopChild"), threadID }),
  z.strictObject({ action: z.literal("worktree"), threadID, choice: z.enum(["retry", "cancel", "workLocally"]) }),
  z.strictObject({ action: z.literal("link"), threadID }),
  z.strictObject({ action: z.literal("external"), url: z.url({ protocol: z.regexes.httpProtocol }).max(16384) }),
  z.strictObject({ action: z.literal("copy"), text: z.string().max(16_777_216) }),
  z.strictObject({ action: z.literal("openFolder"), threadID, editor: z.string().max(150).optional() }),
  z.strictObject({ action: z.literal("saveDraftFile"), threadID, sideChatID, attachmentID: uuid }),
  z.strictObject({ action: z.literal("attachment"), threadID, sideChatID, messageID, attachmentID: uuid, save: z.boolean().optional() }),
  z.strictObject({ action: z.literal("widget"), threadID, sideChatID, widgetID: uuid }),
  z.strictObject({ action: z.literal("search"), threadIDs: z.array(uuid).optional(), query: z.string().trim().min(1).max(500) }),
  z.strictObject({ action: z.literal("dismissError") }),
]);

export type WorkspaceRequest = z.infer<typeof workspaceRequest>;
export interface MessageHit { threadID: string; messageID: string; excerpt: string }
export type WorkspaceResponse =
  | { type: "quoted"; threadID: string; attachmentIDs: string[]; title: string }
  | { type: "done"; threadID?: string; sideChatID?: string; groupID?: string }
  | { type: "link"; text: string }
  | { type: "attachment"; payload?: { data: string; mimeType: "image/png" | "image/jpeg" | "text/plain" } }
  | { type: "output"; text: string }
  | { type: "widget"; html?: string }
  | { type: "matches"; hits: MessageHit[] };

export type WorkspaceInvoke = (request: WorkspaceRequest) => Promise<WorkspaceResponse>;
