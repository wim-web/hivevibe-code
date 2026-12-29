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

export const managedWorkerOrigin = z.string().trim().max(120)
  .regex(/^https:\/\/hvc-remote-[0-9a-f]{24}\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev\/?$/)
  .transform(value => value.replace(/\/$/, ""));

const macID = z.string().length(64).regex(/^[0-9a-f]+$/);
export const macName = z.string().max(128).refine(name => name.trim().length > 0
  && [...name].length <= 64 && !/[\p{C}\u2028\u2029]/u.test(name));
export const macRegistration = z.strictObject({ id: macID, name: macName });
export type MacRegistration = z.infer<typeof macRegistration>;

export const memberRtcConfig = z.strictObject({
  role: z.literal("member"), origin: managedWorkerOrigin, hostToken: macID,
});

export function macFingerprint(id: string) {
  return [id.slice(0, 4), id.slice(4, 8), id.slice(8, 12)].join("-").toUpperCase();
}

export interface MacEnrollment {
  origin: string;
  registration: MacRegistration;
  expiresAt: number;
  step: "waiting" | "checking" | "saving";
}

export const remoteRequest = z.discriminatedUnion("type", [
  stateRequest,
  z.strictObject({ type: z.literal("transport"), mode: z.enum(["tailscale", "webrtc"]) }),
  z.strictObject({ type: z.literal("saveRtc"), config: rtcConfig }),
  z.strictObject({ type: z.literal("forgetRtc") }),
  z.strictObject({ type: z.literal("setupCloudflare"), update: z.boolean() }),
  z.strictObject({ type: z.literal("chooseCloudflareAccount"), attempt: cloudflareAttemptID, id: z.string().regex(/^[\w-]{1,128}$/) }),
  z.strictObject({ type: z.literal("cancelCloudflare"), attempt: cloudflareAttemptID }),
  z.strictObject({ type: z.literal("beginMacEnrollment"), origin: managedWorkerOrigin, name: macName }),
  z.strictObject({ type: z.literal("finishMacEnrollment"), id: macID }),
  z.strictObject({ type: z.literal("cancelMacEnrollment"), id: macID }),
  z.strictObject({ type: z.literal("listMacs") }),
  z.strictObject({ type: z.literal("approveMac"), registration: macRegistration }),
  z.strictObject({ type: z.literal("revokeMac"), id: macID }),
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
  | { kind: "rtcOffline"; httpStatus?: number }
  | { kind: "rtcSetup" | "rtcTurn" | "rtcRevoked" }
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
  rtcRole?: "member";
  macEnrollmentAvailable?: boolean;
  macEnrollment?: MacEnrollment;
  macEnrollmentError?: string;
  macs?: MacRegistration[];
  macsUpgradeRequired?: boolean;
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
