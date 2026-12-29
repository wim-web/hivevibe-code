// Only the Chromium peer owns the RTCPeerConnection. Signaling, authorization and
// HTTP stay in the remote process. Messages between those processes are bounded.
export interface OwnerRtcConfig {
  origin: string;
  hostToken: string;
  turnID: string;
  turnSecret: string;
}

export interface MemberRtcConfig {
  origin: string;
  hostToken: string;
  role: "member";
}

export type RtcConfig = OwnerRtcConfig | MemberRtcConfig;

export type ToPeer =
  | { op: "offer"; ice: RTCIceServer[] }
  | { op: "answer"; sdp: string }
  | { op: "send"; text: string }
  | { op: "close" };

export type FromPeer =
  | { op: "offer"; sdp: string }
  | { op: "open" | "close" | "drain" }
  | { op: "data"; text: string };

export interface PeerRequest {
  id: number;
  path: string;
  method: string;
  token?: string;
  agent: string;
  language: string;
  size: number;
}
export const maxFrame = 16_384;
export const chunkSize = 11_000;
export const secretPattern = /^[\w-]{43}$/;
export const signalLimit = 64 * 1024;

export function encode(bytes: Uint8Array) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function decode(value: string) {
  const binary = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export const randomSecret = () => encode(crypto.getRandomValues(new Uint8Array(32)));
const utf8 = new TextEncoder();
export async function digest(value: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(value)));
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

// The QR invitation and, after pairing, the device token each have 256 bits
// of entropy. Authenticate the SDP (including the DTLS fingerprints) in both
// directions, bound to fresh challenges from BOTH ends of this connection.
export async function sealingKey(hash: string) {
  return crypto.subtle.importKey("raw", Uint8Array.from(hash.match(/../g)!, pair => parseInt(pair, 16)), "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function seal(key: CryptoKey, context: string, value: unknown) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8.encode(context) },
    key, utf8.encode(JSON.stringify(value)));
  return encode(iv) + "." + encode(new Uint8Array(bytes));
}

export async function unseal(key: CryptoKey, context: string, value: string): Promise<unknown> {
  const [nonce, payload] = value.split(".");
  if (!nonce || nonce.length !== 16 || !payload) throw new Error("Invalid envelope");
  const bytes = await crypto.subtle.decrypt({ name: "AES-GCM", iv: decode(nonce), additionalData: utf8.encode(context) },
    key, decode(payload));
  return JSON.parse(new TextDecoder().decode(bytes));
}

// Gather once per connection. Both descriptions include all ICE candidates.
export async function description(pc: RTCPeerConnection, offer: boolean): Promise<string> {
  const sdp = offer ? await pc.createOffer() : await pc.createAnswer();
  await pc.setLocalDescription(sdp);
  if (pc.iceGatheringState !== "complete") await new Promise<void>(resolve => {
    const finish = () => {
      clearTimeout(timer);
      pc.removeEventListener("icegatheringstatechange", changed);
      resolve();
    };
    const changed = () => { if (pc.iceGatheringState === "complete") finish(); };
    const timer = setTimeout(finish, 6500);
    pc.addEventListener("icegatheringstatechange", changed);
    changed();
  });
  if (!pc.localDescription || pc.signalingState === "closed") throw new Error("Connection closed");
  return pc.localDescription.sdp;
}

export async function sendFrame(channel: RTCDataChannel, text: string) {
  if (text.length > maxFrame) throw new Error("Frame too large");
  if (channel.bufferedAmount > 512 * 1024) {
    channel.bufferedAmountLowThreshold = 128 * 1024;
    await new Promise<void>((resolve, reject) => {
      const done = () => {
        channel.removeEventListener("bufferedamountlow", done);
        channel.removeEventListener("close", done);
        clearTimeout(timer);
        if (channel.readyState === "open" && channel.bufferedAmount <= channel.bufferedAmountLowThreshold) resolve();
        else reject(new Error("Channel stalled"));
      };
      const timer = setTimeout(done, 15_000);
      channel.addEventListener("bufferedamountlow", done);
      channel.addEventListener("close", done);
    });
  }
  channel.send(text);
}
