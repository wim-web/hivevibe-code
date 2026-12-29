import { DurableObject } from "cloudflare:workers";

const originHeaders = {
  "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff",
  "cross-origin-resource-policy": "same-origin", "cross-origin-opener-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), display-capture=()",
};
const pagePolicy = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data: https:; " +
  "font-src 'self'; frame-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; ";
const previewPolicy = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
  "img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
// The phone supplies the document locally, through a port owned by this opaque,
// sandboxed frame. No preview contents or URLs pass through the Worker.
const preview = `<!doctype html><meta charset="utf-8"><script>
const channel = new MessageChannel();
channel.port1.onmessage = ({data}) => {
  channel.port1.close();
  document.open();
  document.write(data);
  document.close();
};
parent.postMessage("hvc-preview-ready", "*", [channel.port2]);
</script>`;

const utf8 = new TextEncoder();
const owner = "owner";
const ownerTokenPattern = /^[\w-]{32,128}$/;
const macIDPattern = /^[a-f0-9]{64}$/;
const peerIDPattern = /^[a-f0-9-]{36}$/;
const maxMacs = 100;
const same = (a, b) => a.length === b.length && crypto.subtle.timingSafeEqual(utf8.encode(a), utf8.encode(b));

async function digest(value) {
  const bytes = await crypto.subtle.digest("SHA-256", utf8.encode(value));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
}

function json(value, status = 200) {
  return Response.json(value, { status, headers: originHeaders });
}

const macErrors = {
  403: "Forbidden", 409: "Revoked", 429: "Mac limit reached", 503: "Unavailable",
};
const macError = status => json({ error: macErrors[status] }, status);

function macName(value) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 128 && [...value].length <= 64 &&
    !/[\p{C}\p{Zl}\p{Zp}]/u.test(value);
}

async function readBody(request, limit) {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let body = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return body + decoder.decode();
      limit -= value.byteLength;
      if (limit < 0) {
        void reader.cancel().catch(() => {});
        return;
      }
      body += decoder.decode(value, { stream: true });
    }
  } catch {
    return;
  } finally {
    reader.releaseLock();
  }
}

async function generateIce(env) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  let iceServers;
  try {
    const response = await fetch("https://rtc.live.cloudflare.com/v1/turn/keys/" +
      encodeURIComponent(env.HVC_TURN_ID) + "/credentials/generate-ice-servers", {
      method: "POST", redirect: "manual", signal: controller.signal,
      headers: { Authorization: "Bearer " + env.HVC_TURN_SECRET, "Content-Type": "application/json" },
      body: JSON.stringify({ ttl: 3600 }),
    });
    if (!response.ok) return;
    ({ iceServers } = await response.json());
  } finally {
    clearTimeout(timeout);
  }
  const servers = [];
  for (const server of [iceServers].flat()) {
    const urls = [server?.urls].flat().filter(url => typeof url === "string" &&
      /^(?:stun:stun|turns?:turn)\.cloudflare\.com:(?:3478|5349|443|80)(?:\?transport=(?:udp|tcp))?$/.test(url));
    if (typeof server?.username === "string" && server.username && typeof server.credential === "string" && server.credential) {
      if (urls.length) servers.push({ urls, username: server.username, credential: server.credential });
    } else {
      const stun = urls.filter(url => url.startsWith("stun:"));
      if (stun.length) servers.push({ urls: stun });
    }
  }
  if (servers.some(server => server.username && server.urls.some(url => url.startsWith("turn")))) return servers;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/signal" || url.pathname.startsWith("/macs/")) {
      return ctx.exports.Signaling.getByName("mac").fetch(request);
    }
    if (request.method !== "GET") return new Response(null, { status: 405 });
    if (url.pathname === "/frame") return new Response(preview, { headers: {
      ...originHeaders, "content-type": "text/html; charset=utf-8", "content-security-policy": previewPolicy,
    } });
    if (url.pathname === "/manifest.webmanifest") return Response.json({
      name: "HiveVibe Code", short_name: "HiveVibe", start_url: "/", display: "standalone",
      background_color: "#000000", theme_color: "#000000",
      icons: [180, 512].map(size => ({ src: "/icon-" + size + ".png", sizes: size + "x" + size, type: "image/png" })),
    }, { headers: originHeaders });
    const page = /^\/(?:new|t\/[0-9a-f-]{36})?$/i.test(url.pathname);
    if (!page && !/^\/(?:assets\/[^/]+|icon-(?:180|512)\.png|push\.js)$/.test(url.pathname))
      return new Response(null, { status: 404 });
    const asset = await env.ASSETS.fetch(new URL(page ? "/" : url.pathname, url.origin));
    const headers = new Headers(asset.headers);
    for (const [key, value] of Object.entries(originHeaders)) headers.set(key, value);
    headers.set("content-security-policy", pagePolicy + "connect-src 'self' wss://" + url.host);
    if (url.pathname.startsWith("/assets/")) headers.set("cache-control", "public, max-age=31536000, immutable");
    return new Response(asset.body, { headers, status: asset.status });
  },
};

function hostTag(session) {
  return session === owner ? "host" : "host:" + session;
}

function attachment(ws) {
  const value = ws.deserializeAttachment();
  if (value === "host") return { session: owner };
  if (typeof value === "string" && peerIDPattern.test(value)) return { session: owner, id: value };
  return value && typeof value === "object" ? value : undefined;
}

export class Signaling extends DurableObject {
  iceRequests = new Map();

  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS macs (
      id TEXT PRIMARY KEY, name TEXT, ice TEXT, ice_until INTEGER
    )`);
  }

  async fetch(request) {
    const url = new URL(request.url);
    const ownerToken = this.env.HVC_HOST_TOKEN;
    if (url.pathname === "/signal") {
      if (request.method !== "GET") return new Response(null, { status: 405 });
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 426 });
      if (url.href.includes("?") || !ownerTokenPattern.test(ownerToken ?? "")) return new Response(null, { status: 403 });
      return this.connect(request, ownerToken, url.origin);
    }
    if (request.method !== "POST" || url.href.includes("?")) return macError(403);
    if (!ownerTokenPattern.test(ownerToken ?? "") || !this.env.HVC_TURN_ID || !this.env.HVC_TURN_SECRET) return macError(503);
    return this.manage(request, url.pathname, ownerToken);
  }

  member(id) {
    return this.ctx.storage.sql.exec("SELECT ice, ice_until FROM macs WHERE id = ? AND name IS NOT NULL", id).toArray()[0];
  }

  async manage(request, path, ownerToken) {
    const token = /^Bearer ([\w-]{32,128})$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
    if (!token) return macError(403);
    if (path === "/macs/check" || path === "/macs/ice") {
      if (!macIDPattern.test(token) || same(token, ownerToken) || await readBody(request, 0) !== "") return macError(403);
      const id = await digest(await digest(token));
      const member = this.member(id);
      if (!member) return macError(403);
      return path === "/macs/check" ? json({ id }) : this.memberIce(id, member);
    }
    if (!same(token, ownerToken)) return macError(403);
    const sql = this.ctx.storage.sql;
    const list = () => json({ macs: sql.exec("SELECT id, name FROM macs WHERE name IS NOT NULL ORDER BY id").toArray() });
    if (path === "/macs/list") return await readBody(request, 0) === "" ? list() : macError(403);
    if (path !== "/macs/approve" && path !== "/macs/revoke") return macError(403);
    if (request.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") return macError(403);
    let body;
    try { body = JSON.parse(await readBody(request, 2048)); } catch { return macError(403); }
    const id = body?.id;
    if (typeof id !== "string" || !macIDPattern.test(id)) return macError(403);
    if (path === "/macs/approve") {
      if (Object.keys(body).length !== 2 || !macName(body.name)) return macError(403);
      const existing = sql.exec("SELECT name FROM macs WHERE id = ?", id).toArray()[0];
      if (existing) return existing.name === null ? macError(409) : list();
      if (sql.exec("SELECT COUNT(*) AS total FROM macs WHERE name IS NOT NULL").one().total >= maxMacs) return macError(429);
      sql.exec("INSERT INTO macs (id, name) VALUES (?, ?)", id, body.name);
    } else {
      if (Object.keys(body).length !== 1) return macError(403);
      sql.exec(`INSERT INTO macs (id) VALUES (?)
        ON CONFLICT(id) DO UPDATE SET name = NULL, ice = NULL, ice_until = NULL`, id);
      for (const ws of this.ctx.getWebSockets(id)) {
        if (ws.readyState !== 1) continue;
        ws.send(attachment(ws)?.id ? "bye" : "revoked");
        ws.close(4003, "Revoked");
      }
    }
    return list();
  }

  async memberIce(id, member) {
    let pending = this.iceRequests.get(id);
    if (!pending) {
      if (member.ice_until > Date.now()) {
        return member.ice ? json({ iceServers: JSON.parse(member.ice) }) : macError(503);
      }
      this.ctx.storage.sql.exec("UPDATE macs SET ice = NULL, ice_until = ? WHERE id = ?", Date.now() + 30_000, id);
      pending = generateIce(this.env).catch(() => undefined);
      this.iceRequests.set(id, pending);
    }
    const iceServers = await pending;
    const current = this.member(id);
    if (this.iceRequests.get(id) === pending) {
      this.iceRequests.delete(id);
      if (current && iceServers) this.ctx.storage.sql.exec("UPDATE macs SET ice = ?, ice_until = ? WHERE id = ?",
        JSON.stringify(iceServers), Date.now() + 300_000, id);
    }
    if (!current) return macError(403);
    return iceServers ? json({ iceServers }) : macError(503);
  }

  async connect(request, ownerToken, origin) {
    const protocols = (request.headers.get("Sec-WebSocket-Protocol") ?? "").split(/,\s*/);
    const [role, key] = protocols;
    if (protocols.length !== 2 || !/^key\.[\w-]+$/.test(key ?? "")) return new Response(null, { status: 403 });
    const token = key.slice(4);
    let session;
    if (role === "hvc-host") {
      if (same(token, ownerToken)) session = owner;
      else if (macIDPattern.test(token)) session = await digest(await digest(token));
    } else if (role === "hvc-phone" && request.headers.get("Origin") === origin && macIDPattern.test(token)) {
      session = same(token, await digest(ownerToken)) ? owner : await digest(token);
    }
    if (!session || (session !== owner && !this.member(session))) return new Response(null, { status: 403 });
    const host = this.host(session);
    const [client, server] = Object.values(new WebSocketPair());
    if (role === "hvc-host") {
      if (host) host.close(4000, "Replaced");
      this.ctx.acceptWebSocket(server, [hostTag(session), session]);
      server.serializeAttachment({ session });
      server.send("ready");
    } else {
      if (!host) return new Response(null, { status: 503 });
      const sockets = session === owner ? this.ctx.getWebSockets() : this.ctx.getWebSockets(session);
      const phones = sockets.filter(ws => {
        const target = attachment(ws);
        return ws.readyState === 1 && target?.session === session && target.id;
      });
      if (phones.length >= 12) return new Response(null, { status: 429 });
      const id = crypto.randomUUID();
      this.ctx.acceptWebSocket(server, [id, session]);
      server.serializeAttachment({ session, id });
      host.send(JSON.stringify({ id, data: "join" }));
    }
    return new Response(null, { status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": role } });
  }

  host(session) {
    return this.ctx.getWebSockets(hostTag(session)).find(ws => ws.readyState === 1);
  }

  webSocketMessage(ws, text) {
    if (ws.readyState !== 1) return;
    const from = attachment(ws);
    if (!from || (from.session !== owner && !this.member(from.session))) return ws.close(4003, "Revoked");
    if (typeof text !== "string" || text.length > 65536) return ws.close(1009);
    if (from.id) {
      const host = this.host(from.session);
      if (!host) return ws.close(4001);
      host.send(JSON.stringify({ id: from.id, data: text }));
    } else {
      let packet;
      try { packet = JSON.parse(text); } catch { return; }
      if (typeof packet?.id !== "string" || !peerIDPattern.test(packet.id) || typeof packet.data !== "string") return;
      for (const phone of this.ctx.getWebSockets(packet.id)) {
        if (phone.readyState === 1 && attachment(phone)?.session === from.session) phone.send(packet.data);
      }
    }
  }

  webSocketClose(ws) {
    const from = attachment(ws);
    if (from?.id && (from.session === owner || this.member(from.session))) {
      this.host(from.session)?.send(JSON.stringify({ id: from.id, data: "bye" }));
    }
    if (ws.readyState === 2) ws.close(1000);
  }
}
