import { z } from "zod";
import { threadIDPattern } from "../../../Remote/src/shared/protocol";
import type { AppRequest, Device } from "../../../Remote/src/shared/protocol";
import type { ComposerAttachment } from "../domain";

const stateRequest = z.strictObject({ type: z.literal("status") });
const deviceID = z.string().regex(threadIDPattern);

export const remoteRequest = z.discriminatedUnion("type", [
  stateRequest,
  z.strictObject({ type: z.literal("setEnabled"), enabled: z.boolean() }),
  z.strictObject({ type: z.literal("retry") }),
  z.strictObject({ type: z.literal("startPairing") }),
  z.strictObject({ type: z.literal("cancelPairing") }),
  z.strictObject({ type: z.literal("removeDevice"), id: deviceID }),
]);

export type RemoteRequest = z.infer<typeof remoteRequest>;

export type RemoteProblem =
  | { kind: "tailscaleMissing" | "tailscaleStopped" | "httpsDisabled" | "portsTaken" }
  | { kind: "tailscaleFailed" | "serverFailed"; detail: string };

export type RemotePhase =
  | { kind: "off" | "starting" }
  | { kind: "ready"; address: string }
  | { kind: "problem"; problem: RemoteProblem };

export interface RemotePairing {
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
