import { threadIDPattern } from "../shared/protocol";
import { chunkSize, decode, description, digest, encode, maxFrame, randomSecret, seal, sealingKey,
  secretPattern, sendFrame, signalLimit, unseal, type PeerRequest } from "../shared/rtc";

interface Access { phone: string; id: string; token: string }
const storageName = "hvc.webrtc.v1";

export function invitation(hash: string): Access | undefined {
  const parts = /^#hvc=([0-9a-f]{64})\.([\w-]{43})$/.exec(hash);
  if (parts) return { phone: parts[1]!, id: "invite", token: parts[2]! };
}

export function readAccess() {
  const fresh = invitation(location.hash);
  if (fresh) {
    sessionStorage.setItem(storageName, JSON.stringify(fresh));
    history.replaceState(history.state, "", location.pathname);
    return fresh;
  }
  try {
    for (const storage of [sessionStorage, localStorage]) {
      const item = JSON.parse(storage.getItem(storageName) ?? "null") as Access | null;
      if (item && (item.id === "invite" || threadIDPattern.test(item.id)) && secretPattern.test(item.token)
          && /^[0-9a-f]{64}$/.test(item.phone)) return item;
    }
  } catch { /* A fresh QR can replace a lost pairing. */ }
}

export function remember(access: Access | undefined) {
  sessionStorage.removeItem(storageName);
  if (access) localStorage.setItem(storageName, JSON.stringify(access));
  else localStorage.removeItem(storageName);
}

interface Pending {
  resolve(response: Response): void;
  reject(error: Error): void;
  controller?: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>;
  done(): void;
}

export function phoneChannel(channel: RTCDataChannel, access: Access, save: typeof remember, end: () => void) {
  const pending = new Map<number, Pending>();
  let next = 0;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    for (const job of pending.values()) {
      const error = new Error("Disconnected");
      job.reject(error);
      job.controller?.error(error);
      job.done();
    }
    pending.clear();
    end();
  }

  function cancel(id: number) {
    const job = pending.get(id);
    if (!job) return;
    pending.delete(id);
    job.done();
    job.reject(new DOMException("Cancelled", "AbortError"));
    void sendFrame(channel, JSON.stringify({ id, cancel: true })).catch(close);
  }

  channel.onclose = channel.onerror = close;
  channel.onmessage = ({ data }) => {
    try {
      if (typeof data !== "string" || data.length > maxFrame) return close();
      const frame = JSON.parse(data);
      const { id } = frame;
      const job = pending.get(id);
      if (!job) return;
      if (frame.status) {
        if (frame.session === null) save(undefined);
        if (frame.session && threadIDPattern.test(frame.session.id) && secretPattern.test(frame.session.token)) {
          access = { phone: access.phone, id: frame.session.id, token: frame.session.token };
          save(access);
        }
        const headers = new Headers({ "content-type": frame.type });
        if (frame.serialized) headers.set("x-tss-serialized", "true");
        const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
          start(controller) { job.controller = controller; },
          cancel: () => cancel(id),
        });
        job.resolve(new Response(body, { headers, status: frame.status }));
      } else if (frame.end) {
        job.controller!.close();
        pending.delete(id);
        job.done();
      } else job.controller!.enqueue(decode(frame.chunk));
    } catch {
      close();
    }
  };

  async function request(path: string, init: RequestInit) {
    const bytes = init.body ? new Uint8Array(await new Response(init.body).arrayBuffer()) : undefined;
    const { signal } = init;
    signal?.throwIfAborted();
    if (closed || pending.size >= 60) throw new Error("Connection unavailable");
    const id = ++next;
    const head: PeerRequest = { id, path, method: init.method ?? "GET", size: bytes?.length ?? 0,
      agent: navigator.userAgent, language: navigator.language,
      ...(access.id !== "invite" && { token: access.token }) };
    return new Promise<Response>((resolve, reject) => {
      const abort = () => {
        pending.get(id)?.controller?.error(signal?.reason);
        cancel(id);
      };
      signal?.addEventListener("abort", abort, { once: true });
      const timer = setTimeout(() => { if (!pending.get(id)?.controller) close(); }, 150_000);
      pending.set(id, { resolve, reject, done() {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      } });
      async function write() {
        await sendFrame(channel, JSON.stringify(head));
        if (bytes) for (let i = 0; i < bytes.length && pending.has(id); i += chunkSize) {
          await sendFrame(channel, JSON.stringify({ id, chunk: encode(bytes.subarray(i, i + chunkSize)) }));
        }
      }
      void write().catch(close);
    });
  }
  return { request, close };
}

type Link = ReturnType<typeof phoneChannel>;

function dial(access: Access, signal: AbortSignal, onClose: () => void) {
  return new Promise<Link>((resolve, reject) => {
    const socket = new WebSocket("wss://" + location.host + "/signal", ["hvc-phone", "key." + access.phone]);
    let pc: RTCPeerConnection | undefined;
    let link: Link | undefined;
    let context = "";
    let closed = false;
    const timeout = setTimeout(close, 32_000);
    function close() {
      if (closed) return;
      closed = true;
      clearTimeout(timeout);
      signal.removeEventListener("abort", close);
      link?.close();
      pc?.close();
      socket.close();
      onClose();
      reject(new Error("Unable to connect to Mac"));
    }
    signal.addEventListener("abort", close, { once: true });
    socket.onclose = socket.onerror = () => { if (!link) close(); };
    async function receive(data: string) {
      if (closed || typeof data !== "string" || data.length > signalLimit || data === "bye") return close();
      const key = await sealingKey(await digest(access.token));
      if (!context) {
        if (!secretPattern.test(data)) return close();
        const nonce = randomSecret();
        context = data + ":" + nonce;
        const proof = await seal(key, "hello:" + data, nonce);
        socket.send(access.id + ":" + proof);
        return;
      }
      const offer = await unseal(key, "offer:" + context, data) as { ice: RTCIceServer[]; sdp: string };
      if (pc || closed) return close();
      const peer = pc = new RTCPeerConnection({ iceServers: offer.ice });
      peer.onconnectionstatechange = () => {
        if (peer.connectionState === "failed" || peer.connectionState === "closed") close();
        if (peer.connectionState === "disconnected") setTimeout(() => {
          if (peer.connectionState === "disconnected") close();
        }, 4000);
      };
      peer.ondatachannel = ({ channel }) => {
        if (channel.label !== "hvc-v1" || link || closed) return close();
        const ready = () => {
          if (closed || link) return;
          clearTimeout(timeout);
          link = phoneChannel(channel, access, remember, close);
          socket.close();
          resolve(link);
        };
        channel.onopen = ready;
        if (channel.readyState === "open") ready();
      };
      await peer.setRemoteDescription({ type: "offer", sdp: offer.sdp });
      const answer = await description(peer, false);
      socket.send(await seal(key, "answer:" + context, answer));
    }
    socket.onmessage = ({ data }) => void receive(data).catch(close);
  });
}

export function createPhone(connect = dial, access = readAccess) {
  let current: { controller: AbortController; promise: Promise<Link> } | undefined;
  function reset() {
    current?.controller.abort();
    current = undefined;
  }
  async function request(input: RequestInfo | URL, init: RequestInit = {}) {
    const url = new URL(input instanceof Request ? input.url : input, location.origin);
    if (url.origin !== location.origin || !/^\/(?:_serverFn|api)\//.test(url.pathname)) throw new Error("Invalid path");
    if (!current) {
      const auth = access();
      if (!auth) throw new Error("Pair this device");
      const controller = new AbortController();
      const clear = () => { if (current?.controller === controller) current = undefined; };
      const promise = connect(auth, controller.signal, clear).catch(error => { clear(); throw error; });
      current = { controller, promise };
    }
    const link = await current.promise;
    return link.request(url.pathname + url.search, init);
  }
  return { request, reset };
}

export const phone = createPhone();
export const usingRtc = typeof document !== "undefined" && document.documentElement.hasAttribute("data-hvc-rtc");
export const remoteFetch: typeof fetch = (input, init) => usingRtc ? phone.request(input, init) : fetch(input, init);
