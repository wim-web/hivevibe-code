import { bodyLimit, cookieName, readCookie } from "./gate";
import type { Hub } from "./hub";
import { chunkSize, decode, encode, maxFrame, type PeerRequest } from "../shared/rtc";
import { maxUploadBytes } from "../shared/protocol";

// A small, ordered transport for the same server functions, files and event
// stream as HTTPS. Never accept a target origin, arbitrary headers or a URL
// to fetch from the peer. Responses go back over the same data channel.
export function rtcTunnel(hub: Hub, origin: string, respond: (request: Request) => Promise<Response>,
  authorized: () => string | "invite" | undefined, send: (text: string) => Promise<void>, stop: () => void,
  pairingEnded?: () => void) {
  const pending = new Map<number, {
    head: PeerRequest; body: Uint8Array<ArrayBuffer>; offset: number; running: boolean;
    cancel?: () => void;
  }>();
  let reserved = 0;
  let paired: string | undefined;

  function remove(id: number) {
    const job = pending.get(id);
    if (!job) return;
    pending.delete(id);
    reserved -= job.head.size;
    job.cancel?.();
  }

  async function serve(id: number) {
    const job = pending.get(id)!;
    job.running = true;
    const { head, body } = job;
    const identity = paired ?? authorized();
    if (!identity) throw new Error("Expired");
    const headers = new Headers({ host: new URL(origin).host, origin, "sec-fetch-site": "same-origin",
      "accept-language": /^ja\b/i.test(head.language) ? "ja" : "en",
      "user-agent": head.agent.replace(/[^ -~]/g, "").slice(0, 256),
    });
    if (identity !== "invite") {
      if (hub.authenticate("WebRTC", head.token)?.id !== identity) throw new Error("Unauthorized");
      headers.set("cookie", cookieName + "=" + head.token);
    }
    if (head.path.startsWith("/_serverFn/")) {
      headers.set("x-tsr-serverfn", "true");
      headers.set("accept", "application/json");
      headers.set("content-type", "application/json");
    }
    if (head.path.startsWith("/api/preview?")) headers.set("sec-fetch-dest", "iframe");
    const response = await respond(new Request(origin + head.path, {
      method: head.method, headers, body: head.size ? body : undefined,
    }));
    const reader = response.body?.getReader();
    job.cancel = () => { void reader?.cancel().catch(() => {}); };
    if (pending.get(id) !== job) return job.cancel();
    const cookie = readCookie(response.headers.get("set-cookie"));
    const device = cookie && hub.authenticate("WebRTC", cookie);
    if (device) paired = device.id;
    if (identity === "invite" && (device || !hub.pairingOpen())) pairingEnded?.();
    const header = { id, status: response.status, type: response.headers.get("content-type"),
      serialized: response.headers.has("x-tss-serialized"),
      ...(device ? { session: { id: device.id, token: cookie } } : cookie === "" ? { session: null } : {}) };
    await send(JSON.stringify(header));
    while (reader && pending.get(id) === job) {
      const piece = await reader.read();
      if (piece.done) break;
      for (let i = 0; i < piece.value.length && pending.get(id) === job; i += chunkSize) {
        await send(JSON.stringify({ id, chunk: encode(piece.value.subarray(i, i + chunkSize)) }));
      }
    }
    if (pending.get(id) === job) {
      await send(JSON.stringify({ id, end: true }));
      remove(id);
    }
  }

  function receive(text: string) {
    if (text.length > maxFrame) return stop();
    try {
      const packet = JSON.parse(text);
      const { id } = packet;
      if (!Number.isSafeInteger(id) || id < 0) return stop();
      if (packet.cancel === true) return remove(id);
      if ("chunk" in packet) {
        const job = pending.get(id);
        if (!job || job.running || typeof packet.chunk !== "string") return stop();
        const chunk = decode(packet.chunk);
        if (!chunk.length || job.offset + chunk.length > job.body.length) return stop();
        job.body.set(chunk, job.offset);
        job.offset += chunk.length;
        if (job.offset === job.body.length) void serve(id).catch(stop);
        return;
      }
      const head: PeerRequest = packet;
      if (pending.has(id) || pending.size >= 64 || typeof head.agent !== "string" || typeof head.language !== "string"
          || typeof head.path !== "string" || !/^\/(?:_serverFn\/[a-f0-9]{64}|api\/(?:events|upload|image|preview))(?:\?[^#\s]*)?$/.test(head.path)
          || !["POST", "GET"].includes(head.method) || !Number.isSafeInteger(head.size)
          || head.size < 0 || head.size > bodyLimit(head.path) || (head.size && head.method !== "POST")
          || reserved + head.size > 2 * maxUploadBytes) return stop();
      reserved += head.size;
      pending.set(id, { head, body: new Uint8Array(head.size), offset: 0, running: false });
      if (!head.size) void serve(id).catch(stop);
    } catch {
      stop();
    }
  }

  return { receive, device: () => paired, close() { for (const id of pending.keys()) remove(id); } };
}
