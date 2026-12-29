import { z } from "zod";
import { threadIDPattern } from "../../../Remote/src/shared/protocol";
import type { AppRequest, Device } from "../../../Remote/src/shared/protocol";
import type { ComposerAttachment } from "../domain";

const stateRequest = z.strictObject({ type: z.literal("status") });
const deviceID = z.string().regex(threadIDPattern);
const cloudflareAttemptID = z.uuid();

export const rtcConfig = z.strictObject({
  origin: z.string().trim().max(255).regex(/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+\/?$/i)
    .transform(value => value.replace(/\/$/, "").toLowerCase()),
  hostToken: z.string().trim().regex(/^[\w-]{32,128}$/),
  turnID: z.string().trim().regex(/^[\w-]{8,128}$/),
  turnSecret: z.string().trim().regex(/^[\w.-]{16,512}$/),
});

export const remoteRequest = z.discriminatedUnion("type", [
  stateRequest,
  z.strictObject({ type: z.literal("transport"), mode: z.enum(["tailscale", "webrtc"]) }),
  z.strictObject({ type: z.literal("saveRtc"), config: rtcConfig }),
  z.strictObject({ type: z.literal("forgetRtc") }),
  z.strictObject({ type: z.literal("setupCloudflare"), update: z.boolean() }),
  z.strictObject({ type: z.literal("chooseCloudflareAccount"), attempt: cloudflareAttemptID, id: z.string().regex(/^[\w-]{1,128}$/) }),
  z.strictObject({ type: z.literal("cancelCloudflare"), attempt: cloudflareAttemptID }),
  z.strictObject({ type: z.literal("setEnabled"), enabled: z.boolean() }),
  z.strictObject({ type: z.literal("retry") }),
  z.strictObject({ type: z.literal("startPairing") }),
  z.strictObject({ type: z.literal("cancelPairing") }),
  z.strictObject({ type: z.literal("removeDevice"), id: deviceID }),
]);

export type RemoteRequest = z.infer<typeof remoteRequest>;

export type CloudflareStep =
  | { kind: "login"; url: string; code: string }
  | { kind: "starting" | "publishing" | "turn" };

export type CloudflareSetup = {
  id: string;
  step: CloudflareStep
    | { kind: "account"; accounts: { id: string; name: string }[] }
    | { kind: "saving" | "cancelling" };
};

export class CloudflareSetupError extends Error {}

export type RemoteProblem =
  | { kind: "rtcSetup" | "rtcOffline" | "rtcTurn" }
  | { kind: "tailscaleMissing" | "tailscaleStopped" | "httpsDisabled" | "portsTaken" }
  | { kind: "tailscaleFailed" | "serverFailed"; detail: string };

export type RemotePhase =
  | { kind: "off" | "starting" }
  | { kind: "ready"; address: string }
  | { kind: "problem"; problem: RemoteProblem };

export interface RemotePairing {
  address?: string;
  code: string;
  expiresAt: number;
}

export interface RemoteDevice extends Omit<Device, "tokenHash"> {
  notifications?: boolean;
  // Timestamps in the persisted settings use seconds since 2001.
  pairedAt: number;
  lastSeenAt?: number;
}

export interface RemoteResponse {
  mode?: "tailscale" | "webrtc";
  rtcOrigin?: string;
  rtcManaged?: boolean;
  cloudflareAvailable?: boolean;
  cloudflareSetup?: CloudflareSetup;
  cloudflareError?: string;
  enabled: boolean;
  phase: RemotePhase;
  pairing?: RemotePairing;
  pairingNotice?: "attempts";
  openPages: number;
  devices: RemoteDevice[];
  saveError?: string;
}

type MessageAction = Extract<AppRequest, { type: "send" | "create" }>;
type WithAttachments<T extends MessageAction> = T extends MessageAction
  ? Omit<T, "attachments"> & { attachments: ComposerAttachment[] }
  : never;

export type RemoteAction =
  | Exclude<AppRequest, { type: "send" | "create" | "question" | "image" | "preview" | "appUpdate" | "push" }>
  | ((WithAttachments<MessageAction> | Extract<AppRequest, { type: "question" }>) & { remoteDeviceID: string });
