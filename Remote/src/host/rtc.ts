import { channel } from "node:diagnostics_channel";
import type { Hub } from "./hub";
import { rtcTunnel } from "./rtcTunnel";
import { digest, randomSecret, seal, sealingKey, secretPattern, signalLimit, unseal,
  type RtcConfig, type FromPeer, type ToPeer } from "../shared/rtc";
import { threadIDPattern, type AppEvent } from "../shared/protocol";

class AccessRevoked extends Error {}

interface UpgradeRequest {
  origin: string;
  path: string;
  upgrade?: string;
  headers?: unknown;
}

// Node omits HTTP status from WebSocket errors. Undici can retry a handshake over
// HTTP/1.1 with a new request object but the same Sec-WebSocket-Key.
function handshakeID(origin: string, request: UpgradeRequest) {
  if (request.origin !== origin || request.path !== "/signal" || request.upgrade !== "websocket") return;
  const headers = request.headers;
  if (Array.isArray(headers)) {
    for (let i = 0; i < headers.length; i += 2) {
      if (headers[i] !== "sec-websocket-key") continue;
      const key: unknown = headers[i + 1];
      if (typeof key === "string") return key;
    }
  }
  return request;
}

export async function cloudflareIce(config: RtcConfig, signal: AbortSignal, request = fetch): Promise<RTCIceServer[]> {
  const direct = "turnID" in config;
  const url = direct ? "https://rtc.live.cloudflare.com/v1/turn/keys/" +
    encodeURIComponent(config.turnID) + "/credentials/generate-ice-servers" : config.origin + "/macs/ice";
  const response = await request(url, {
    method: "POST", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    headers: { Authorization: "Bearer " + (direct ? config.turnSecret : config.hostToken), "Content-Type": "application/json" },
    body: direct ? JSON.stringify({ ttl: 3600 }) : undefined,
  });
  if (!direct && response.status === 403) throw new AccessRevoked();
  if (!response.ok) throw new Error("TURN credentials unavailable");
  const result = await response.json() as { iceServers: RTCIceServer | RTCIceServer[] };
  const ice: RTCIceServer[] = [];
  for (const server of [result.iceServers].flat()) {
    const urls = [server.urls].flat().filter(url => /^(?:stun:stun|turns?:turn)\.cloudflare\.com:(?:3478|5349|443|80)(?:\?transport=(?:udp|tcp))?$/.test(url));
    if (urls.length) ice.push({ urls, username: server.username, credential: server.credential });
  }
  if (!ice.some(entry => entry.username && entry.credential && [entry.urls].flat().some(url => url.startsWith("turn"))))
    throw new Error("Missing TURN servers");
  return ice;
}

interface Options {
  config: RtcConfig;
  hub: Hub;
  respond: (request: Request) => Promise<Response>;
  emit: (event: AppEvent) => void;
  connect?: (url: string, protocols: string[]) => WebSocket;
  credentials?: typeof cloudflareIce;
}

export function startRtc({ config, hub, respond, emit, connect = (url, protocols) => new WebSocket(url, protocols),
  credentials = cloudflareIce }: Options) {
  const controller = new AbortController();
  const { signal } = controller;
  const member = "role" in config;
  let socket: WebSocket | undefined;
  let invite: string | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let backoff = 1000;
  let cached: { ice: RTCIceServer[]; until: number } | undefined;
  const peers = new Map<string, ReturnType<typeof peer>>();

  const state = (state: Extract<AppEvent, { type: "rtcState" }>["state"]) => emit({ type: "rtcState", state });
  async function ice() {
    if (cached && cached.until > Date.now()) return cached.ice;
    const servers = await credentials(config, signal);
    cached = { ice: servers, until: Date.now() + 300_000 };
    return servers;
  }

  function peer(id: string, ws: WebSocket) {
    const challenge = randomSecret();
    let context = "";
    let key: CryptoKey;
    let servers: RTCIceServer[];
    let login: string | undefined;
    let pairing: string | undefined;
    let step: "hello" | "busy" | "offer" | "answer" | "opening" | "open" = "hello";
    let closed = false;
    let waiting: { resolve: () => void; reject: (error: Error) => void } | undefined;
    let tail = Promise.resolve();
    const timeout = setTimeout(close, 35_000);
    function signalPhone(data: string) {
      if (!closed) ws.send(JSON.stringify({ id, data }));
    }
    function renderer(packet: ToPeer) {
      emit({ type: "rtcPeer", id, packet });
    }
    function authorized() {
      if (login === "invite") return pairing && invite === pairing && hub.pairingOpen() ? login : undefined;
      return login && hub.rtcDevice(login)?.id;
    }
    const tunnel = rtcTunnel(hub, config.origin, respond, authorized, text => {
      // Bound every hop, including the process pipes, by the renderer's data channel drain.
      tail = tail.then(() => new Promise<void>((resolve, reject) => {
        if (closed) return reject(new Error("Closed"));
        waiting = { resolve, reject };
        renderer({ op: "send", text });
      }));
      return tail;
    }, close);

    function close() {
      if (closed) return;
      closed = true;
      clearTimeout(timeout);
      peers.delete(id);
      tunnel.close();
      waiting?.reject(new Error("Closed"));
      renderer({ op: "close" });
      if (ws.readyState === 1) ws.send(JSON.stringify({ id, data: "bye" }));
    }

    async function fromPhone(data: string) {
      if (data === "bye") {
        if (step !== "open" && step !== "opening") close();
        return;
      }
      if (step === "hello") {
        step = "busy";
        const [name, proof] = data.split(":");
        if (!name || !proof) return close();
        login = name;
        pairing = login === "invite" ? invite : undefined;
        const hash = pairing ? await digest(pairing) : hub.rtcDevice(login)?.tokenHash;
        if (!hash || !authorized()) return close();
        key = await sealingKey(hash);
        const nonce = await unseal(key, "hello:" + challenge, proof);
        if (typeof nonce !== "string" || !secretPattern.test(nonce)) return close();
        context = challenge + ":" + nonce;
        servers = await ice();
        if (!closed && authorized()) {
          step = "offer";
          renderer({ op: "offer", ice: servers });
        }
      } else if (step === "answer") {
        step = "busy";
        const sdp = await unseal(key, "answer:" + context, data);
        if (closed || typeof sdp !== "string" || !authorized()) return close();
        step = "opening";
        renderer({ op: "answer", sdp });
      } else close();
    }

    async function fromRenderer(packet: FromPeer) {
      if (packet.op === "offer" && step === "offer") {
        step = "busy";
        const sealed = await seal(key, "offer:" + context, { sdp: packet.sdp, ice: servers });
        step = "answer";
        signalPhone(sealed);
      } else if (packet.op === "open" && step === "opening" && authorized()) {
        clearTimeout(timeout);
        step = "open";
      } else if (packet.op === "drain" && waiting) {
        waiting.resolve();
        waiting = undefined;
      } else if (packet.op === "data" && step === "open") {
        tunnel.receive(packet.text);
      } else close();
    }
    signalPhone(challenge);
    return { close, fromRenderer, fromPhone, ready: () => step === "open", device: () => tunnel.device() ?? login };
  }

  function restart() {
    if (signal.aborted || retry) return;
    retry = setTimeout(() => { retry = undefined; void start(); }, backoff);
    backoff = Math.min(backoff * 2, 30_000);
  }

  async function start() {
    try {
      await ice();
    } catch (error) {
      if (!signal.aborted && error instanceof AccessRevoked) return state("revoked");
      if (!signal.aborted) { state("turnFailed"); restart(); }
      return;
    }
    if (signal.aborted) return;
    let handshake: ReturnType<typeof handshakeID>;
    let httpStatus: number | undefined;
    const created = channel("undici:request:create");
    const received = channel("undici:request:headers");
    function capture(message: unknown) {
      const { request } = message as { request: UpgradeRequest };
      handshake = handshakeID(config.origin, request);
    }
    function readStatus(message: unknown) {
      const { request, response } = message as { request: UpgradeRequest; response: { statusCode: number } };
      if (handshakeID(config.origin, request) !== handshake) return;
      const code = response.statusCode;
      if (Number.isInteger(code) && code >= 400 && code <= 599) httpStatus = code;
    }
    function stopWatching() {
      if (!handshake) return;
      handshake = undefined;
      received.unsubscribe(readStatus);
      signal.removeEventListener("abort", stopWatching);
    }
    let ws: WebSocket;
    created.subscribe(capture);
    try {
      ws = connect(config.origin.replace(/^https:/, "wss:") + "/signal", ["hvc-host", "key." + config.hostToken]);
    } catch {
      state("offline");
      restart();
      return;
    } finally {
      created.unsubscribe(capture);
    }
    if (handshake) {
      received.subscribe(readStatus);
      signal.addEventListener("abort", stopWatching, { once: true });
      ws.onopen = stopWatching;
    }
    socket = ws;
    let last = Date.now();
    const interval = setInterval(() => {
      if (Date.now() - last > 55_000 || ws.readyState !== 1) return lost();
      ws.send("ping");
    }, 25_000);
    function lost(code?: number) {
      stopWatching();
      clearInterval(interval);
      if (socket !== ws) return;
      socket = undefined;
      ws.close();
      if (member) cached = undefined;
      for (const p of peers.values()) if (member || !p.ready()) p.close();
      if (!signal.aborted && member && code === 4003) return state("revoked");
      if (!signal.aborted) {
        emit({ type: "rtcState", state: "offline", httpStatus });
        restart();
      }
    }
    ws.onclose = event => lost(event.code);
    ws.onerror = () => lost();
    ws.onmessage = ({ data }) => {
      if (ws !== socket || typeof data !== "string" || data.length > signalLimit) return;
      last = Date.now();
      if (data === "pong") return;
      if (member && data === "revoked") return lost(4003);
      if (data === "ready") {
        backoff = 1000;
        state("ready");
        return;
      }
      try {
        const message = JSON.parse(data);
        const id = message.id;
        if (!threadIDPattern.test(id) || typeof message.data !== "string") return;
        if (message.data === "join" && !peers.has(id) && peers.size < 12) peers.set(id, peer(id, ws));
        else {
          const p = peers.get(id);
          if (p) void p.fromPhone(message.data).catch(p.close);
        }
      } catch { /* Ignore malformed signaling. */ }
    };
  }
  void start();
  return {
    receive(id: string, packet: FromPeer) {
      const p = peers.get(id);
      if (p) void p.fromRenderer(packet).catch(p.close);
    },
    pairing(value?: string) {
      invite = value;
      for (const p of peers.values()) if (p.device() === "invite") p.close();
    },
    revoke(id: string) {
      for (const p of peers.values()) if (p.device() === id) p.close();
    },
    close() {
      controller.abort();
      clearTimeout(retry);
      socket?.close();
      for (const p of peers.values()) p.close();
    },
  };
}
