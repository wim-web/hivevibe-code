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
const same = (a, b) => a.length === b.length && crypto.subtle.timingSafeEqual(utf8.encode(a), utf8.encode(b));

async function authorize(request, env) {
  const [role, key] = (request.headers.get("Sec-WebSocket-Protocol") ?? "").split(/,\s*/);
  if (!env.HVC_HOST_TOKEN || !/^[\w-]{32,128}$/.test(env.HVC_HOST_TOKEN) || !/^key\.[\w-]+$/.test(key ?? "")) return;
  if (role === "hvc-host" && same(key.slice(4), env.HVC_HOST_TOKEN)) return role;
  if (role !== "hvc-phone" || request.headers.get("Origin") !== new URL(request.url).origin) return;
  const digest = await crypto.subtle.digest("SHA-256", utf8.encode(env.HVC_HOST_TOKEN));
  const phone = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
  if (same(key.slice(4), phone)) return role;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method !== "GET") return new Response(null, { status: 405 });
    if (url.pathname === "/signal") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 426 });
      const role = await authorize(request, env);
      if (!role) return new Response(null, { status: 403 });
      const headers = new Headers(request.headers);
      headers.set("Sec-WebSocket-Protocol", role);
      return ctx.exports.Signaling.getByName("mac").fetch(request.url, { headers });
    }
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

// One personal deployment connects a single Mac and its phones. The object
// routes authenticated signaling only. Data channels never transit it.
export class Signaling extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }
  async fetch(request) {
    const role = request.headers.get("Sec-WebSocket-Protocol");
    const host = this.ctx.getWebSockets("host").find(ws => ws.readyState === 1);
    const [client, server] = Object.values(new WebSocketPair());
    if (role === "hvc-host") {
      if (host) host.close(4000, "Replaced");
      this.ctx.acceptWebSocket(server, ["host"]);
      server.serializeAttachment("host");
      server.send("ready");
    } else {
      if (!host) return new Response(null, { status: 503 });
      if (this.ctx.getWebSockets().length > 12) return new Response(null, { status: 429 });
      const id = crypto.randomUUID();
      this.ctx.acceptWebSocket(server, [id]);
      server.serializeAttachment(id);
      host.send(JSON.stringify({ id, data: "join" }));
    }
    return new Response(null, { status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": role } });
  }
  webSocketMessage(ws, text) {
    if (typeof text !== "string" || text.length > 65536) return ws.close(1009);
    const from = ws.deserializeAttachment();
    if (from === "host") {
      const { id, data } = JSON.parse(text);
      if (!/^[0-9a-f-]{36}$/.test(id) || typeof data !== "string") return;
      for (const phone of this.ctx.getWebSockets(id)) if (phone.readyState === 1) phone.send(data);
    } else {
      const host = this.ctx.getWebSockets("host").find(socket => socket.readyState === 1);
      if (!host) return ws.close(4001);
      host.send(JSON.stringify({ id: from, data: text }));
    }
  }
  webSocketClose(ws) {
    const id = ws.deserializeAttachment();
    if (id !== "host") {
      for (const host of this.ctx.getWebSockets("host")) if (host.readyState === 1) host.send(JSON.stringify({ id, data: "bye" }));
    }
    ws.close(1000);
  }
}
