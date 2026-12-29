import { z } from "zod";
import { maxFilesPerMessage, maxSuggestionQuery, threadIDPattern } from "../../../Remote/src/shared/protocol";
import type { AppEvent } from "../../../Remote/src/shared/protocol";
import { remoteArrangement, remoteFork, remoteGithub, remoteQuestion, remoteQueue, remoteQuotes } from "./threadRequests";
import { pushUpdate } from "./pushSubscription";
import { updateRequest } from "./updateRequest";

const uuid = z.string().regex(threadIDPattern);
const thread = { threadID: uuid };
const project = { projectID: uuid.nullable() };
const text = z.string().max(256 * 1024);
const name = z.string().min(1).max(500);
const optionValue = z.union([z.boolean(), name]);
const level = z.string().min(1).max(32);

export const device = z.strictObject({
  id: uuid,
  webrtc: z.literal(true).optional(),
  tokenHash: z.string().regex(/^[a-f0-9]{64}$/),
  login: z.string().min(1).max(2048),
  name,
});

const modelChoice = z.strictObject({
  account: name,
  model: name,
  level: level.optional(),
  options: z.record(name, optionValue).optional(),
});

const modelChange = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("model"), account: name, model: name }),
  z.strictObject({ kind: z.literal("level"), level }),
  z.strictObject({ kind: z.literal("option"), id: name, value: optionValue }),
  z.strictObject({ kind: z.literal("favorite"), account: name, model: name }),
]);

const permissionChange = z.strictObject({
  mode: z.enum(["supervised", "autoAcceptEdits", "auto", "fullAccess"]).nullable(),
});

const trigger = z.strictObject({
  kind: z.enum(["path", "pull-request", "slash-command", "skill"]), query: z.string().max(maxSuggestionQuery), atStart: z.boolean(),
});

const attachments = z.array(z.strictObject({ id: uuid, name: z.string().max(255) })).max(maxFilesPerMessage).optional();
const request = { id: uuid, device: uuid };
const message = { ...request, ...thread, messageID: z.string().min(1).max(2048) };
const image = { type: z.literal("image"), ...message, size: z.enum(["thumb", "full"]) };
const preview = { type: z.literal("preview"), ...message };

export const port = z.number().int().min(1).max(65535);

const eventSchema = z.union([
  z.discriminatedUnion("type", [
    z.discriminatedUnion("state", [
      z.strictObject({ type: z.literal("rtcState"), state: z.enum(["ready", "turnFailed", "revoked"]) }),
      z.strictObject({ type: z.literal("rtcState"), state: z.literal("offline"), httpStatus: z.int().min(400).max(599).optional() }),
    ]),
    z.strictObject({ type: z.literal("rtcPeer"), id: uuid, packet: z.discriminatedUnion("op", [
      z.strictObject({ op: z.literal("offer"), ice: z.array(z.object({
        urls: z.array(z.string().regex(/^(?:stun:stun|turns?:turn)\.cloudflare\.com:/)),
        username: z.string().optional(), credential: z.string().optional(),
      })) }),
      z.strictObject({ op: z.literal("answer"), sdp: z.string().max(65536) }),
      z.strictObject({ op: z.literal("send"), text: z.string().max(16384) }),
      z.strictObject({ op: z.literal("close") }),
    ]) }),
    z.strictObject({ type: z.literal("listening"), port }),
    z.strictObject({ type: z.literal("failed"), code: z.enum(["portInUse", "error"]), message: z.string() }),
    z.strictObject({ type: z.literal("paired"), device }),
    z.strictObject({ type: z.literal("pairingEnded"), reason: z.enum(["used", "attempts"]) }),
    z.strictObject({ type: z.literal("unpaired"), id: uuid }),
    z.strictObject({ type: z.literal("seen"), id: uuid }),
    z.strictObject({ type: z.literal("clients"), count: z.number().int().min(0).max(32) }),
    z.strictObject({ type: z.literal("push"), ...request, ...pushUpdate.shape }),
    z.strictObject({ type: z.literal("watch"), ...thread }),
    z.strictObject({ type: z.literal("unwatch"), ...thread }),
    z.strictObject({ type: z.literal("send"), ...request, ...thread, text, attachments, quotes: remoteQuotes, interruptTurnID: uuid.optional() }),
    z.strictObject({ type: z.literal("interruptQueued"), ...request, ...thread, queuedID: uuid, interruptTurnID: uuid }),
    z.strictObject({ type: z.literal("fork"), ...request, ...thread, ...remoteFork.shape }),
    z.strictObject({ type: z.literal("forkWorkspace"), ...request, ...thread }),
    z.strictObject({ type: z.literal("github"), ...request, ...thread, request: remoteGithub }),
    z.strictObject({ type: z.literal("stop"), ...request, ...thread }),
    z.strictObject({ type: z.literal("queue"), ...request, ...remoteQueue.shape }),
    z.strictObject({ type: z.literal("approval"), ...request, ...thread, approvalID: z.string().min(1).max(2048), approve: z.boolean() }),
    z.strictObject({ type: z.literal("question"), ...request, ...remoteQuestion.shape }),
    z.strictObject({ type: z.literal("create"), ...request, ...project, text, attachments, quotes: remoteQuotes,
      model: modelChoice.optional(), workspace: z.enum(["local", "worktree", "cow", "previous"]).optional() }),
    z.strictObject({ type: z.literal("model"), ...request, ...thread, change: modelChange.optional() }),
    z.strictObject({ type: z.literal("draftModel"), ...request, ...project, choice: modelChoice.optional(), change: modelChange.optional() }),
    z.strictObject({ type: z.literal("draftWorkspace"), ...request, projectID: uuid }),
    z.strictObject({ type: z.literal("permission"), ...request, ...thread, change: permissionChange.optional() }),
    z.strictObject({ type: z.literal("draftPermission"), ...request, ...project, choice: modelChoice.optional(),
      change: permissionChange.optional() }),
    z.strictObject({ type: z.literal("refreshLimits"), ...request }),
    z.strictObject({ type: z.literal("appUpdate"), ...request, request: updateRequest }),
    z.strictObject({ type: z.literal("row"), ...request, ...thread,
      action: z.enum(["settle", "unsettle", "pin", "unpin", "wake", "dismissWoke"]) }),
    z.strictObject({ type: z.literal("arrange"), ...request, request: remoteArrangement }),
    z.strictObject({ type: z.literal("snoozeOptions"), ...request, ...thread }),
    z.strictObject({ type: z.literal("snooze"), ...request, ...thread, preset: z.string().min(1).max(100) }),
    z.strictObject({ type: z.literal("suggestions"), ...request, ...thread, trigger }),
    z.strictObject({ type: z.literal("draftSuggestions"), ...request, ...project, trigger, model: modelChoice.optional(),
      workspace: z.enum(["local", "worktree", "cow", "previous"]).optional() }),
  ]),
  z.strictObject({ ...image, path: z.string().min(1).max(4096) }),
  z.strictObject({ ...image, attachmentID: uuid }),
  z.strictObject({ ...preview, kind: z.literal("widget") }),
  z.strictObject({ ...preview, kind: z.literal("visualization"), line: z.number().int().nonnegative() }),
]) satisfies z.ZodType<AppEvent>;

export function serverEvent(line: string): AppEvent | undefined {
  try {
    const parsed = eventSchema.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}
