import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Miniflare, convertV4MiniflareOptions, type WebSocket } from "miniflare";
import { afterEach, expect, test } from "vitest";

const origin = "https://hvc-remote-0123456789abcdef01234567.test.workers.dev";
const worker = "hvc-remote";
const ownerToken = "legacy-Owner_Token-".repeat(3);
const turn = { HVC_TURN_ID: "test-turn-key", HVC_TURN_SECRET: "test-turn-secret" };
const sha256 = (input: string) => createHash("sha256").update(input, "utf8").digest("hex");
const owner = { token: ownerToken, phone: sha256(ownerToken) };
function member(token: string, name: string) {
  const phone = sha256(token);
  return { token, phone, id: sha256(phone), name };
}
const alpha = member("a".repeat(64), "作業用 Mac");
const beta = member("b".repeat(64), "Studio");
const runtimes: Miniflare[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) if (socket.readyState === 1) socket.close();
  for (const runtime of runtimes.splice(0)) await runtime.dispose();
});

function start(bindings: Record<string, string> = { HVC_HOST_TOKEN: ownerToken, ...turn },
  outbound: (request: Request) => Response | Promise<Response> = () => new Response(null, { status: 500 })) {
  const runtime = new Miniflare(convertV4MiniflareOptions({
    name: worker, cf: false, modules: true, scriptPath: fileURLToPath(new URL("../worker/worker.mjs", import.meta.url)),
    compatibilityDate: "2026-05-01", durableObjects: { SIGNAL: { className: "Signaling", useSQLite: true } },
    bindings,
    outboundService: request => outbound(request as unknown as Request),
  }));
  runtimes.push(runtime);
  return runtime;
}

function post(runtime: Miniflare, path: string, token: string, body?: unknown) {
  return runtime.dispatchFetch(origin + "/macs/" + path, {
    method: "POST",
    headers: { Authorization: "Bearer " + token, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function approve(runtime: Miniflare, { id, name }: { id: string; name: string }) {
  return post(runtime, "approve", owner.token, { id, name });
}

function upgrade(runtime: Miniflare, role: "host" | "phone", key: string, source = origin) {
  return runtime.dispatchFetch(origin + "/signal", {
    headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `hvc-${role}, key.${key}`, Origin: source },
  });
}

async function connect(runtime: Miniflare, role: "host" | "phone", key: string) {
  const response = await upgrade(runtime, role, key);
  expect(response.status).toBe(101);
  expect(response.headers.get("Sec-WebSocket-Protocol")).toBe("hvc-" + role);
  const socket = response.webSocket!;
  sockets.push(socket);
  const messages: string[] = [];
  const closed = new Promise<number>(resolve => socket.addEventListener("close", event => resolve(event.code)));
  socket.addEventListener("message", event => messages.push(String(event.data)));
  socket.accept();
  if (role === "host") await expect.poll(() => messages.shift()).toBe("ready");
  return { socket, messages, closed };
}

async function nextPacket(host: Awaited<ReturnType<typeof connect>>, data: string) {
  await expect.poll(() => host.messages.length).toBeGreaterThan(0);
  const packet = JSON.parse(host.messages.shift()!);
  expect(packet).toEqual({ id: expect.stringMatching(/^[a-f0-9-]{36}$/), data });
  return packet.id as string;
}

test("only the owner can register a Mac, with a public ID and printable name", async () => {
  const runtime = start();
  for (const token of [alpha.token, alpha.phone, alpha.id, owner.phone]) {
    expect((await post(runtime, "list", token)).status).toBe(403);
    expect((await post(runtime, "approve", token, { id: alpha.id, name: alpha.name })).status).toBe(403);
    expect((await post(runtime, "revoke", token, { id: alpha.id })).status).toBe(403);
  }
  expect((await post(runtime, "check", alpha.token)).status).toBe(403);
  expect((await post(runtime, "ice", alpha.token)).status).toBe(403);
  for (const body of [null, [], { id: alpha.id }, { id: alpha.id.toUpperCase(), name: "Mac" },
    { id: alpha.id, name: "" }, { id: alpha.id, name: "　 " }, { id: alpha.id, name: "x".repeat(65) },
    { id: alpha.id, name: "Mac\u0000" }, { id: alpha.id, name: "Mac\nName" }, { id: alpha.id, name: "Mac\u2028" },
    { id: alpha.id, name: "Mac", token: alpha.token }]) {
    const response = await post(runtime, "approve", owner.token, body);
    expect(response.status).toBe(403);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "Forbidden" });
  }
  for (const body of ["{", JSON.stringify({ id: alpha.id, name: "x".repeat(3000) })]) {
    const response = await runtime.dispatchFetch(origin + "/macs/approve", {
      method: "POST", headers: { Authorization: "Bearer " + owner.token, "Content-Type": "application/json" }, body,
    });
    expect(response.status).toBe(403);
  }
  expect((await post(runtime, "list?", owner.token)).status).toBe(403);
  expect((await post(runtime, "list", owner.token, {})).status).toBe(403);
  expect(await (await post(runtime, "list", owner.token)).json()).toEqual({ macs: [] });
  const approved = { macs: [{ id: alpha.id, name: alpha.name }] };
  expect(await (await approve(runtime, alpha)).json()).toEqual(approved);
  expect(await (await approve(runtime, { ...alpha, name: "Other name" })).json()).toEqual(approved);
  expect(await (await post(runtime, "check", alpha.token)).json()).toEqual({ id: alpha.id });
  expect((await post(runtime, "check", alpha.token, {})).status).toBe(403);
  for (const token of [alpha.phone, alpha.id, owner.token]) expect((await post(runtime, "check", token)).status).toBe(403);
});

test("signals independently for an owner and two approved Macs through hibernation and revocation", async () => {
  const runtime = start();
  expect((await upgrade(runtime, "host", alpha.token)).status).toBe(403);
  expect((await approve(runtime, alpha)).status).toBe(200);
  expect((await approve(runtime, beta)).status).toBe(200);
  expect((await upgrade(runtime, "host", owner.phone)).status).toBe(403);
  expect((await upgrade(runtime, "host", alpha.phone)).status).toBe(403);
  expect((await upgrade(runtime, "host", alpha.id)).status).toBe(403);
  expect((await upgrade(runtime, "phone", alpha.token)).status).toBe(403);
  expect((await upgrade(runtime, "phone", alpha.phone, "https://other.example")).status).toBe(403);
  const ownerHost = await connect(runtime, "host", owner.token);
  expect((await upgrade(runtime, "phone", alpha.phone)).status).toBe(503);
  const alphaHost = await connect(runtime, "host", alpha.token);
  const betaHost = await connect(runtime, "host", beta.token);
  const ownerPhone = await connect(runtime, "phone", owner.phone);
  const alphaPhone = await connect(runtime, "phone", alpha.phone);
  const betaPhone = await connect(runtime, "phone", beta.phone);
  const ownerPeer = await nextPacket(ownerHost, "join");
  const alphaPeer = await nextPacket(alphaHost, "join");
  const betaPeer = await nextPacket(betaHost, "join");
  const idlePhone = await connect(runtime, "phone", alpha.phone);
  await nextPacket(alphaHost, "join");

  await runtime.unsafeEvictDurableObject(worker, "Signaling", { name: "mac", webSockets: "hibernate" });
  ownerHost.socket.send("not a packet");
  ownerHost.socket.send("null");
  ownerHost.socket.send(JSON.stringify({ id: alphaPeer, data: "cross from owner" }));
  ownerHost.socket.send(JSON.stringify({ id: ownerPeer, data: "owner offer" }));
  await expect.poll(() => ownerPhone.messages).toEqual(["owner offer"]);
  alphaHost.socket.send(JSON.stringify({ id: ownerPeer, data: "cross from alpha" }));
  alphaHost.socket.send(JSON.stringify({ id: betaPeer, data: "cross from alpha" }));
  alphaHost.socket.send(JSON.stringify({ id: alphaPeer, data: "alpha offer" }));
  await expect.poll(() => alphaPhone.messages).toEqual(["alpha offer"]);
  expect(betaPhone.messages).toEqual([]);
  expect(ownerPhone.messages).toEqual(["owner offer"]);
  alphaPhone.socket.send("alpha answer");
  expect(await nextPacket(alphaHost, "alpha answer")).toBe(alphaPeer);
  betaPhone.socket.send("beta answer");
  expect(await nextPacket(betaHost, "beta answer")).toBe(betaPeer);
  expect(ownerHost.messages).toEqual([]);
  expect(alphaHost.messages).toEqual([]);

  expect((await post(runtime, "revoke", owner.token, { id: alpha.id, extra: true })).status).toBe(403);
  expect(await (await post(runtime, "revoke", owner.token, { id: alpha.id })).json())
    .toEqual({ macs: [{ id: beta.id, name: beta.name }] });
  await expect.poll(() => alphaHost.messages).toEqual(["revoked"]);
  await expect.poll(() => idlePhone.messages).toEqual(["bye"]);
  expect(await Promise.all([alphaHost.closed, alphaPhone.closed])).toEqual([4003, 4003]);
  betaHost.socket.send(JSON.stringify({ id: betaPeer, data: "beta offer" }));
  await expect.poll(() => betaPhone.messages).toEqual(["beta offer"]);
  ownerPhone.socket.send("owner answer");
  expect(await nextPacket(ownerHost, "owner answer")).toBe(ownerPeer);

  await runtime.unsafeEvictDurableObject(worker, "Signaling", { name: "mac", webSockets: "hibernate" });
  expect((await post(runtime, "check", alpha.token)).status).toBe(403);
  expect((await post(runtime, "ice", alpha.token)).status).toBe(403);
  expect((await upgrade(runtime, "host", alpha.token)).status).toBe(403);
  expect((await upgrade(runtime, "phone", alpha.phone)).status).toBe(403);
  expect((await approve(runtime, alpha)).status).toBe(409);
  expect((await post(runtime, "revoke", owner.token, { id: alpha.id })).status).toBe(200);
  expect(await (await post(runtime, "check", beta.token)).json()).toEqual({ id: beta.id });
  const idleHost = await connect(runtime, "host", beta.token);
  expect((await post(runtime, "revoke", owner.token, { id: beta.id })).status).toBe(200);
  await expect.poll(() => idleHost.messages).toEqual(["revoked"]);
});

test("brokers short-lived TURN credentials once per Mac and discards an issuance that races revocation", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const stun = { urls: ["stun:stun.cloudflare.com:3478"] };
  const relay = { urls: ["turn:turn.cloudflare.com:3478?transport=udp"], username: "ephemeral", credential: "signed" };
  let requests = 0;
  const runtime = start({ HVC_HOST_TOKEN: ownerToken, ...turn }, async request => {
    expect(request.url).toBe("https://rtc.live.cloudflare.com/v1/turn/keys/test-turn-key/credentials/generate-ice-servers");
    expect(request.headers.get("Authorization")).toBe("Bearer " + turn.HVC_TURN_SECRET);
    expect(request.method).toBe("POST");
    expect(await request.json()).toEqual({ ttl: 3600 });
    requests++;
    if (requests === 2) {
      entered.resolve();
      await release.promise;
    }
    return Response.json({ iceServers: [stun, { ...relay, urls: [...relay.urls, "turn:unrelated.example:3478"], extra: "ignored" }],
      extra: "ignored" });
  });
  expect((await approve(runtime, alpha)).status).toBe(200);
  expect((await approve(runtime, beta)).status).toBe(200);
  for (const key of [owner.token, alpha.phone, alpha.id]) expect((await post(runtime, "ice", key)).status).toBe(403);
  expect((await post(runtime, "ice", alpha.token, {})).status).toBe(403);
  expect(requests).toBe(0);
  const credentials = { iceServers: [stun, relay] };
  const simultaneous = await Promise.all(Array.from({ length: 4 }, () => post(runtime, "ice", alpha.token)));
  for (const response of simultaneous) {
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual(credentials);
  }
  expect(requests).toBe(1);
  await runtime.unsafeEvictDurableObject(worker, "Signaling", { name: "mac", webSockets: "hibernate" });
  expect(await (await post(runtime, "ice", alpha.token)).json()).toEqual(credentials);
  expect(requests).toBe(1);
  const pending = post(runtime, "ice", beta.token);
  try {
    await entered.promise;
    expect((await post(runtime, "revoke", owner.token, { id: beta.id })).status).toBe(200);
  } finally {
    release.resolve();
  }
  expect((await pending).status).toBe(403);
  expect((await post(runtime, "ice", beta.token)).status).toBe(403);
  expect((await approve(runtime, beta)).status).toBe(409);
  expect(requests).toBe(2);
});

test("TURN redirects never forward the Worker secret", async () => {
  const urls: string[] = [];
  const runtime = start({ HVC_HOST_TOKEN: ownerToken, ...turn }, request => {
    urls.push(request.url);
    return Response.redirect("https://unrelated.example/relay", 307);
  });
  expect((await approve(runtime, alpha)).status).toBe(200);
  expect((await post(runtime, "ice", alpha.token)).status).toBe(503);
  expect(urls).toEqual(["https://rtc.live.cloudflare.com/v1/turn/keys/test-turn-key/credentials/generate-ice-servers"]);
});

test("limits the active registry and accepts another Mac when an existing one is revoked", async () => {
  const runtime = start();
  const macs = Array.from({ length: 100 }, (_, index) => ({ id: sha256(String(index)), name: String(index) }));
  const added = await Promise.all(macs.map(mac => approve(runtime, mac)));
  expect(added.map(response => response.status)).toEqual(macs.map(() => 200));
  expect((await approve(runtime, alpha)).status).toBe(429);
  expect((await approve(runtime, macs[0]!)).status).toBe(200);
  expect((await post(runtime, "revoke", owner.token, { id: macs[0]!.id })).status).toBe(200);
  expect((await approve(runtime, alpha)).status).toBe(200);
  const { macs: active } = await (await post(runtime, "list", owner.token)).json() as { macs: typeof macs };
  expect(active).toHaveLength(100);
  expect(active).toContainEqual({ id: alpha.id, name: alpha.name });
  expect(active).not.toContainEqual(macs[0]);
});

test("keeps the previous owner protocol working on Workers without broker secrets", async () => {
  const runtime = start({ HVC_HOST_TOKEN: owner.token });
  expect((await post(runtime, "list", owner.token)).status).toBe(503);
  expect((await approve(runtime, alpha)).status).toBe(503);
  expect((await post(runtime, "check", alpha.token)).status).toBe(503);
  expect((await post(runtime, "ice", alpha.token)).status).toBe(503);
  const host = await connect(runtime, "host", owner.token);
  const phone = await connect(runtime, "phone", owner.phone);
  const id = await nextPacket(host, "join");
  host.socket.send("ping");
  await expect.poll(() => host.messages.shift()).toBe("pong");
  host.socket.send(JSON.stringify({ id, data: "offer" }));
  await expect.poll(() => phone.messages).toEqual(["offer"]);
  phone.socket.close();
  expect(await nextPacket(host, "bye")).toBe(id);
});
