import { channel, hasSubscribers } from "node:diagnostics_channel";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fromCrossJSON, toJSONAsync } from "seroval";
import { afterEach, expect, test, vi } from "vitest";
import { cloudflareIce, startRtc } from "../src/host/rtc";
import { rtcTunnel } from "../src/host/rtcTunnel";
import { createPhone, invitation, phoneChannel } from "../src/peer/connection";
import { digest, maxFrame, randomSecret, seal, sealingKey, unseal } from "../src/shared/rtc";
import type { AppEvent } from "../src/shared/protocol";
import { functionID, host, origin, startHost, threadID } from "./harness";

const config = { origin, hostToken: randomSecret(), turnID: "demo-key", turnSecret: randomSecret() };
const ice = [{ urls: ["turn:turn.cloudflare.com:3478?transport=udp"], username: "temp", credential: "hour" }];
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function fixture() {
  const server = await startHost({ requestTimeoutMs: 2000 });
  const { hub } = server;
  hub.handle({ type: "configure", port: 0, origins: [origin], hosts: [host], rtc: config });
  hub.handle({ type: "pairing", code: "12345678", expiresAt: 2_000_000_000_000 });
  cleanup.push(() => { hub.close(); rmSync(server.uploads, { recursive: true, force: true }); });
  return server;
}

test("one invitation becomes a device, supports existing functions, files and events, then stops at revocation", async () => {
  const server = await fixture();
  const { hub } = server;
  const ticket = invitation("#hvc=" + await digest(config.hostToken) + "." + randomSecret())!;
  expect(ticket.id).toBe("invite");
  expect(invitation("#hvc=wrong")).toBeUndefined();
  let auth = ticket;
  let size = 0;
  function connect() {
    const login = auth.id;
    const channel = {
      bufferedAmount: 0,
      send(text: string) { size = Math.max(size, text.length); tunnel.receive(text); },
    } as RTCDataChannel;
    const link = phoneChannel(channel, auth, value => { auth = value!; }, () => tunnel.close());
    const tunnel = rtcTunnel(hub, origin, server.respond, () => login === "invite" && !hub.pairingOpen() ? undefined : login,
      async text => {
        size = Math.max(size, text.length);
        channel.onmessage!.call(channel, new MessageEvent("message", { data: text }));
      }, link.close);
    cleanup.push(link.close);
    return link;
  }
  let link = connect();
  async function call(name: string, data?: unknown) {
    const response = await link.request("/_serverFn/" + functionID(name), {
      method: data ? "POST" : "GET", body: data ? JSON.stringify(await toJSONAsync({ data })) : undefined,
    });
    expect(response.headers.get("x-tss-serialized")).toBe("true");
    return (fromCrossJSON(await response.json(), { refs: new Map() }) as { result: unknown }).result;
  }
  hub.handle({ type: "threads", machine: { kind: "macMini", label: "Office Mac" }, projects: [], snoozed: [], settled: [] });
  const unpaired = await call("getSession");
  expect(unpaired).toMatchObject({ paired: false });
  expect(unpaired).not.toHaveProperty("macName");
  expect(await call("pairDevice", { code: "0000" })).toMatchObject({ ok: false, error: "code" });
  expect(await call("pairDevice", { code: "1234 5678" })).toEqual({ ok: true });
  const device = server.heard("paired")[0]!.device;
  expect(device).toMatchObject({ id: auth.id, webrtc: true, tokenHash: await digest(auth.token) });
  expect(await call("getSession")).toMatchObject({ paired: true, macName: "Office Mac" });

  const file = await link.request("/api/upload", { method: "POST", body: new Blob([new Uint8Array(70_000)]) });
  const { id } = await file.json() as { id: string };
  const sending = call("sendMessage", { threadID, text: "あ".repeat(10_000), attachments: [{ id, name: "file" }] });
  await expect.poll(() => server.heard("send").length).toBe(1);
  const sent = server.heard("send")[0]!;
  expect(sent.text).toHaveLength(10000);
  expect(sent.attachments).toMatchObject([{ id, name: "file" }]);
  hub.handle({ type: "result", id: sent.id });
  expect(await sending).toEqual({ ok: true });
  const response = await link.request("/api/events?thread=" + threadID, {});
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain("retry:");
  expect(new TextDecoder().decode((await reader.read()).value)).toContain("Office Mac");
  hub.handle({ type: "thread", threadID, phase: "running", messages: [], partial: "x".repeat(45_000) });
  let text = "";
  while (!text.endsWith("\n\n")) text += new TextDecoder().decode((await reader.read()).value);
  expect(text).toContain("x".repeat(45_000));
  expect(size).toBeLessThanOrEqual(maxFrame);
  await reader.cancel();
  expect(server.heard("clients").at(-1)?.count).toBe(0);
  link.close();
  link = connect();
  expect(await call("getSession")).toMatchObject({ paired: true });
  hub.handle({ type: "configure", port: 4000, hosts: [host], origins: [origin] });
  expect(hub.authenticate("WebRTC", auth.token)).toBeUndefined();
  hub.handle({ type: "configure", port: 0, hosts: [host], origins: [origin], rtc: config });
  hub.handle({ type: "revoke", id: device.id });
  await expect(call("getSession")).rejects.toThrow("Disconnected");
});

test("only opens a peer for a fresh authenticated response and seals TURN and SDP against substitution", async () => {
  const { hub, respond } = await fixture();
  const sent: { id: string; data: string }[] = [];
  const ws = { send: (text: string) => sent.push(JSON.parse(text)), close() {}, readyState: 1 } as unknown as WebSocket;
  const output: AppEvent[] = [];
  const connect = vi.fn(() => ws);
  const rtc = startRtc({ config, hub, respond, emit: event => output.push(event), connect, credentials: async () => ice });
  cleanup.push(rtc.close);
  const ticket = randomSecret();
  rtc.pairing(ticket);
  await vi.waitFor(() => expect(ws.onmessage).toBeTypeOf("function"));
  const receive = (id: string, data: string) => ws.onmessage!.call(ws, new MessageEvent("message", { data: JSON.stringify({ id, data }) }));
  const id = crypto.randomUUID();
  receive(id, "join");
  const challenge = sent[0]!.data;
  const key = await sealingKey(await digest(ticket));
  const nonce = randomSecret();
  const proof = "invite:" + await seal(key, "hello:" + challenge, nonce);
  receive(id, proof);
  await vi.waitFor(() => expect(output).toContainEqual({ type: "rtcPeer", id, packet: { op: "offer", ice } }));
  rtc.receive(id, { op: "offer", sdp: "local sdp" });
  await vi.waitFor(() => expect(sent).toHaveLength(2));
  const offer = sent[1]!.data;
  expect(offer).not.toContain("local sdp");
  const context = challenge + ":" + nonce;
  expect(await unseal(key, "offer:" + context, offer)).toEqual({ sdp: "local sdp", ice });
  await expect(unseal(key, "answer:" + context, offer)).rejects.toThrow();
  receive(id, await seal(key, "answer:" + context, "phone sdp"));
  await vi.waitFor(() => expect(output.at(-1)).toMatchObject({ id, packet: { op: "answer", sdp: "phone sdp" } }));
  const replay = crypto.randomUUID();
  receive(replay, "join");
  receive(replay, proof);
  await vi.waitFor(() => expect(output.at(-1)).toMatchObject({ id: replay, packet: { op: "close" } }));
  rtc.pairing();
  expect(output.at(-1)).toMatchObject({ id, packet: { op: "close" } });
});

test("reports the signaling handshake's HTTP status and retries without carrying over another socket's response", async () => {
  const { hub, respond } = await fixture();
  const responses: ServerResponse[] = [];
  const server = createServer((_request, response) => { responses.push(response); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => { server.close(); server.closeAllConnections(); });
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const connect = (url: string, protocols: string[]) => new WebSocket(url.replace(/^http:/, "ws:"), protocols);
  const emit = vi.fn();
  const subscribed = hasSubscribers("undici:request:headers");
  const rtc = startRtc({ config: { ...config, origin }, hub, respond, connect, emit, credentials: async () => ice });
  cleanup.push(rtc.close);
  await vi.waitFor(() => expect(responses).toHaveLength(1));
  responses[0]!.writeHead(500).end();
  await vi.waitFor(() => expect(emit).toHaveBeenCalledWith({ type: "rtcState", state: "offline", httpStatus: 500 }));
  expect(hasSubscribers("undici:request:headers")).toBe(subscribed);

  await vi.waitFor(() => expect(responses).toHaveLength(2), { timeout: 3000 });
  const other = connect(origin + "/signal", []);
  const rejected = once(other, "error");
  await vi.waitFor(() => expect(responses).toHaveLength(3));
  responses[2]!.writeHead(403).end();
  await rejected;
  responses[1]!.destroy();
  await vi.waitFor(() => expect(emit).toHaveBeenLastCalledWith({ type: "rtcState", state: "offline" }));
  expect(hasSubscribers("undici:request:headers")).toBe(subscribed);
});

test("keeps the handshake status when Undici retries the same WebSocket over HTTP/1.1", async () => {
  const { hub, respond } = await fixture();
  const request = { origin, path: "/signal", upgrade: "websocket", headers: ["sec-websocket-key", "socket-a"] };
  const socket = { close() {} } as WebSocket;
  const emit = vi.fn();
  const host = startRtc({ config, hub, respond, emit, credentials: async () => ice, connect: () => {
    channel("undici:request:create").publish({ request });
    return socket;
  } });
  cleanup.push(host.close);
  await vi.waitFor(() => expect(socket.onerror).toBeTypeOf("function"));
  const received = channel("undici:request:headers");
  received.publish({ request: { ...request, headers: [...request.headers] }, response: { statusCode: 500 } });
  received.publish({ request: { ...request, headers: ["sec-websocket-key", "socket-b"] }, response: { statusCode: 403 } });
  socket.onerror!.call(socket, new Event("error"));
  expect(emit).toHaveBeenCalledWith({ type: "rtcState", state: "offline", httpStatus: 500 });
});

test("limits TURN requests to Cloudflare and never passes the long-lived secret to peers", async () => {
  const request = vi.fn(async () => Response.json({ iceServers: {
    ...ice[0], urls: [...ice[0]!.urls, "turn:other.invalid:3478", "turn:turn.cloudflare.com:53?transport=udp"],
  } }));
  const result = await cloudflareIce(config, new AbortController().signal, request);
  expect(request).toHaveBeenCalledWith("https://rtc.live.cloudflare.com/v1/turn/keys/demo-key/credentials/generate-ice-servers",
    expect.objectContaining({ redirect: "error", headers: expect.objectContaining({ Authorization: "Bearer " + config.turnSecret }) }));
  expect(result).toEqual(ice);
  await expect(cloudflareIce(config, new AbortController().signal, async () => Response.json({ iceServers: [] }))).rejects.toThrow();
});

test("a second Mac gets temporary ICE credentials from the shared Worker using only its own key", async () => {
  const member = { role: "member", origin, hostToken: "1".repeat(64) } as const;
  const request = vi.fn(async () => Response.json({ iceServers: ice }));
  expect(await cloudflareIce(member, new AbortController().signal, request)).toEqual(ice);
  expect(request).toHaveBeenCalledWith(origin + "/macs/ice", expect.objectContaining({
    method: "POST", redirect: "error", headers: expect.objectContaining({ Authorization: "Bearer " + member.hostToken }),
  }));
});

test("an unregistered Mac cannot open signaling or repeatedly request TURN", async () => {
  const { hub, respond } = await fixture();
  const member = { role: "member", origin, hostToken: "1".repeat(64) } as const;
  const request = vi.fn(async () => new Response(null, { status: 403 }));
  const connect = vi.fn<() => WebSocket>();
  const emit = vi.fn();
  const host = startRtc({ config: member, hub, respond, connect, emit,
    credentials: (cfg, signal) => cloudflareIce(cfg, signal, request) });
  cleanup.push(host.close);
  await vi.waitFor(() => expect(emit).toHaveBeenCalledWith({ type: "rtcState", state: "revoked" }));
  expect(connect).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledOnce();
});

test.each([
  { mac: "primary", config },
  { mac: "additional", config: { role: "member" as const, origin, hostToken: "2".repeat(64) } },
])("the $mac Mac retires signaling after pairing, resumes on reload, and keeps connected phones working", async ({ config }) => {
  const { hub, respond } = await fixture();
  vi.useFakeTimers();
  const connect = vi.fn(() => ({ send: vi.fn(), close: vi.fn(), readyState: 1 }) as unknown as WebSocket);
  const emit = vi.fn<(event: AppEvent) => void>();
  const host = startRtc({ config, hub, emit, connect, credentials: async () => ice,
    respond: async request => {
      const response = await respond(request);
      if (response.headers.has("set-cookie")) vi.advanceTimersByTime(25_000);
      return response;
    },
  });
  cleanup.push(host.close);
  let access = { id: "invite", token: randomSecret(), phone: await digest(config.hostToken) };
  host.pairing(access.token);

  async function socket(index: number) {
    await vi.waitFor(() => expect(connect.mock.results[index]?.value?.onmessage).toBeTypeOf("function"));
    return connect.mock.results[index]!.value;
  }
  function relay(ws: WebSocket, id: string, data: string) {
    ws.onmessage!.call(ws, new MessageEvent("message", { data: JSON.stringify({ id, data }) }));
  }
  async function openPeer(ws: WebSocket, beforeOpen?: () => void) {
    const id = crypto.randomUUID();
    const sent = vi.mocked(ws.send).mock.calls.length;
    const signal = (data: string) => relay(ws, id, data);
    signal("join");
    const challenge = JSON.parse(vi.mocked(ws.send).mock.lastCall![0] as string).data;
    const key = await sealingKey(await digest(access.token));
    const nonce = randomSecret();
    signal(access.id + ":" + await seal(key, "hello:" + challenge, nonce));
    await vi.waitFor(() => expect(emit).toHaveBeenCalledWith({ type: "rtcPeer", id, packet: { op: "offer", ice } }));
    host.receive(id, { op: "offer", sdp: "offer" });
    await vi.waitFor(() => expect(ws.send).toHaveBeenCalledTimes(sent + 2));
    signal(await seal(key, "answer:" + challenge + ":" + nonce, "answer"));
    await vi.waitFor(() => expect(emit).toHaveBeenCalledWith({ type: "rtcPeer", id, packet: { op: "answer", sdp: "answer" } }));
    beforeOpen?.();
    host.receive(id, { op: "open" });

    const channel = { bufferedAmount: 0, send: (text: string) => host.receive(id, { op: "data", text }) } as RTCDataChannel;
    emit.mockImplementation(event => {
      if (event.type !== "rtcPeer" || event.id !== id || event.packet.op !== "send") return;
      channel.onmessage!.call(channel, new MessageEvent("message", { data: event.packet.text }));
      host.receive(id, { op: "drain" });
    });
    const link = phoneChannel(channel, access, value => { access = value!; }, () => host.receive(id, { op: "close" }));
    cleanup.push(link.close);
    return link;
  }

  async function pair(page: ReturnType<typeof phoneChannel>, code: string) {
    const response = await page.request("/_serverFn/" + functionID("pairDevice"), {
      method: "POST", body: JSON.stringify(await toJSONAsync({ data: { code } })),
    });
    return (fromCrossJSON(await response.json(), { refs: new Map() }) as { result: unknown }).result;
  }
  const first = await socket(0);
  const expired = await openPeer(first);
  for (let i = 0; i < 5; i++) expect(await pair(expired, "00000000")).toMatchObject({ ok: false });
  expect(hub.pairingOpen()).toBe(false);
  expect(first.close).not.toHaveBeenCalled();
  const other = crypto.randomUUID();
  relay(first, other, "join");
  expect(JSON.parse(vi.mocked(first.send).mock.lastCall![0] as string).id).toBe(other);
  relay(first, other, "bye");
  expired.close();

  hub.handle({ type: "pairing", code: "12345678", expiresAt: 2_000_000_000_000 });
  host.pairing(access.token);
  const page = await openPeer(first);
  expect(await pair(page, "1234 5678")).toEqual({ ok: true });
  expect(first.close).toHaveBeenCalledOnce();
  expect(hub.authenticate("WebRTC", access.token)?.id).toBe(access.id);
  page.close();

  const second = await socket(1);
  const staleClose = second.onclose!;
  const joining = crypto.randomUUID();
  const reloaded = await openPeer(second, () => relay(second, joining, "join"));
  expect(second.close).not.toHaveBeenCalled();
  const challenge = JSON.parse(vi.mocked(second.send).mock.lastCall![0] as string).data;
  relay(second, joining, access.id + ":" + await seal(await sealingKey(await digest(access.token)), "hello:" + challenge, randomSecret()));
  await vi.waitFor(() => expect(emit).toHaveBeenCalledWith({ type: "rtcPeer", id: joining, packet: { op: "offer", ice } }));
  host.receive(joining, { op: "close" });
  expect(second.close).toHaveBeenCalledOnce();
  const checkSession = async () => {
    const response = await reloaded.request("/_serverFn/" + functionID("getSession"), {});
    expect((fromCrossJSON(await response.json(), { refs: new Map() }) as { result: unknown }).result).toMatchObject({ paired: true });
  };
  vi.advanceTimersByTime(75_000);
  expect(connect).toHaveBeenCalledTimes(2);
  expect(second.send).not.toHaveBeenCalledWith("ping");
  await checkSession();

  hub.handle({ type: "pairing", code: "87654321", expiresAt: 2_000_000_000_000 });
  host.pairing(randomSecret());
  const pairing = await socket(2);
  staleClose.call(second, new CloseEvent("close", { code: 4003 }));
  expect(pairing.close).not.toHaveBeenCalled();
  pairing.onmessage!.call(pairing, new MessageEvent("message", { data: "revoked" }));
  pairing.onclose!.call(pairing, new CloseEvent("close", { code: 4003 }));
  expect(emit.mock.calls.flat().filter(event => event.type === "rtcState")).toEqual([]);
  await checkSession();
  vi.advanceTimersByTime(1000);
  const retry = await socket(3);
  hub.handle({ type: "pairing" });
  host.pairing();
  expect(retry.close).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(75_000);
  expect(connect).toHaveBeenCalledTimes(4);
  expect(retry.send).not.toHaveBeenCalledWith("ping");
  await checkSession();

  emit.mockClear();
  hub.handle({ type: "revoke", id: access.id });
  host.revoke(access.id);
  expect(emit.mock.calls.flat()).toContainEqual(expect.objectContaining({ type: "rtcPeer", packet: { op: "close" } }));
  await socket(4);
});

test("changing pairing during the initial credential request cannot duplicate signaling or reopen a closed host", async () => {
  const { hub, respond } = await fixture();
  const pending = Promise.withResolvers<RTCIceServer[]>();
  const credentials = vi.fn(() => pending.promise);
  const connect = vi.fn<() => WebSocket>();
  const emit = vi.fn();
  const host = startRtc({ config, hub, respond, emit, connect, credentials });
  host.pairing(randomSecret());
  host.pairing();
  expect(credentials).toHaveBeenCalledOnce();
  host.close();
  pending.resolve(ice);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(connect).not.toHaveBeenCalled();
  expect(emit).not.toHaveBeenCalled();
});

test("concurrent calls share a single dial and recovery never replays a failed write", async () => {
  vi.stubGlobal("location", new URL(origin));
  const request = vi.fn(async () => Response.json({ ok: true })).mockRejectedValueOnce(new Error("offline"));
  const close = vi.fn();
  const connect = vi.fn(async () => ({ request, close }));
  const phone = createPhone(connect, () => ({ phone: "key", token: randomSecret(), id: "invite" }));
  const first = phone.request("/api/upload", { method: "POST" });
  const second = phone.request("/api/events");
  await expect(first).rejects.toThrow("offline");
  expect((await second).ok).toBe(true);
  expect(connect).toHaveBeenCalledTimes(1);
  phone.reset();
  await phone.request("/api/events");
  expect(connect).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledTimes(3);
  await expect(phone.request("https://elsewhere.invalid/api/events")).rejects.toThrow();
});
