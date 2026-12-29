import { createHash } from "node:crypto";
import { z } from "zod";
import type { MemberRtcConfig, OwnerRtcConfig } from "../../../Remote/src/shared/rtc";
import { macRegistration, type RemoteRequest } from "./contract";

export type ManageMacsRequest = Extract<RemoteRequest, { type: "listMacs" | "approveMac" | "revokeMac" }>;

const macsResponse = z.strictObject({ macs: z.array(macRegistration).max(100) });
const checkResponse = macRegistration.pick({ id: true });
const responseLimit = 64 * 1024;

export class MacEnrollmentError extends Error {
  constructor(readonly kind: "denied" | "revoked" | "upgrade" | "failed") { super(kind); }
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
export const macIDForToken = (token: string) => sha256(sha256(token));

async function responseJSON(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new MacEnrollmentError("failed");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > responseLimit) throw new MacEnrollmentError("failed");
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    void reader.cancel().catch(() => {});
  }
}

async function post({ origin, hostToken }: Pick<OwnerRtcConfig, "origin" | "hostToken">,
  endpoint: "list" | "approve" | "revoke" | "check", signal: AbortSignal, body?: object): Promise<unknown> {
  try {
    const response = await fetch(`${origin}/macs/${endpoint}`, {
      method: "POST", cache: "no-store", credentials: "omit", redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      headers: { Authorization: `Bearer ${hostToken}`, ...(body && { "Content-Type": "application/json" }) },
      ...(body && { body: JSON.stringify(body) }),
    });
    if (!response.redirected && response.status === 200 && /^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
      return await responseJSON(response);
    }
    void response.body?.cancel().catch(() => {});
    if (!response.redirected) {
      if (response.status === 403) throw new MacEnrollmentError("denied");
      if (endpoint === "approve" && response.status === 409) throw new MacEnrollmentError("revoked");
      if (response.status === 404 || response.status === 405 || response.status === 503) throw new MacEnrollmentError("upgrade");
    }
    throw new MacEnrollmentError("failed");
  } catch (error) {
    if (error instanceof MacEnrollmentError) throw error;
    throw new MacEnrollmentError("failed");
  }
}

export async function checkMac(config: MemberRtcConfig, id: string, signal: AbortSignal): Promise<void> {
  const result = checkResponse.safeParse(await post(config, "check", signal));
  if (!result.success || result.data.id !== id) throw new MacEnrollmentError("failed");
}

export async function manageMacs(config: OwnerRtcConfig, request: ManageMacsRequest, signal: AbortSignal) {
  const payload = request.type === "listMacs" ? await post(config, "list", signal)
    : request.type === "approveMac" ? await post(config, "approve", signal, request.registration)
    : await post(config, "revoke", signal, { id: request.id });
  const result = macsResponse.safeParse(payload);
  if (!result.success) throw new MacEnrollmentError("failed");
  const phoneKey = sha256(config.hostToken);
  if (result.data.macs.some(mac => [mac.id, mac.name].some(value => value.includes(config.hostToken) || value.includes(phoneKey)))) {
    throw new MacEnrollmentError("failed");
  }
  return result.data.macs;
}
