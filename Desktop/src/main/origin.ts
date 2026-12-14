import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { randomUUID } from "node:crypto";

export const appURL = "hvc-app://desktop/index.html";
export const frameOrigin = "hvc-frame://frame/";
export const desktopCSP = [
  "default-src 'none'", "script-src 'self' 'wasm-unsafe-eval'", "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https: http:", "media-src 'self' data: blob: https: http:",
  "font-src 'self' data: blob:", "connect-src 'self' blob:", "worker-src 'self' blob:",
  "frame-src hvc-frame:", "form-action 'none'", "base-uri 'none'", "object-src 'none'",
].join("; ");

const types: Record<string, string> = {
  ".js": "text/javascript", ".mjs": "text/javascript", ".html": "text/html; charset=utf-8",
  ".css": "text/css", ".woff2": "font/woff2", ".png": "image/png", ".svg": "image/svg+xml",
  ".wasm": "application/wasm", ".bcmap": "application/octet-stream", ".pfb": "application/octet-stream",
  ".ttf": "font/ttf", ".otf": "font/otf", ".icc": "application/octet-stream",
};

export function trustedURL(url: string) {
  return url === appURL || url.startsWith(appURL + "#");
}

// The font picker runs in the trusted app document. Embedded previews and browser tabs
// must never be able to enumerate fonts through this session.
export function allowLocalFonts(permission: string, contentsURL: string | undefined,
  details: { isMainFrame: boolean; requestingUrl?: string }) {
  return permission === "local-fonts" && details.isMainFrame && !!contentsURL && trustedURL(contentsURL)
    && !!details.requestingUrl && trustedURL(details.requestingUrl);
}

export async function serveUI(root: string, request: Request) {
  const url = new URL(request.url);
  let path: string;
  try { path = decodeURIComponent(url.pathname).slice(1); }
  catch { return new Response(null, { status: 404 }); }
  const type = types[extname(path)];
  if (request.method !== "GET" || url.protocol !== "hvc-app:" || url.host !== "desktop"
    || url.password || url.username || !type || !/^(?:index\.html|(?:assets|pdfjs)\/[\w/@.+-]+)$/.test(path)
    || path.split("/").some(s => s === "." || s === ".." || !s)) {
    return new Response(null, { status: 404 });
  }
  try {
    return new Response(await readFile(join(root, path)), { headers: {
      "Content-Type": type,
      "Content-Security-Policy": desktopCSP,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    } });
  } catch { return new Response(null, { status: 404 }); }
}

// A cross-origin sandbox keeps interactive widgets offline without relaxing the app's script policy.
export class Previews {
  private readonly pages = new Map<string, string>();

  create(html: unknown) {
    if (typeof html !== "string" || html.length > 8 * 1024 * 1024) throw new Error("HTML preview exceeds the size limit.");
    const url = frameOrigin + randomUUID();
    this.pages.set(url, html);
    return url;
  }

  release(url: string) { this.pages.delete(url); }
  clear() { this.pages.clear(); }

  serve(request: Request) {
    const page = this.pages.get(request.url);
    if (request.method !== "GET" || !page) return new Response(null, { status: 404 });
    return new Response(page, { headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "sandbox allow-scripts; default-src 'none'; base-uri 'none'; form-action 'none'; img-src data: blob:; font-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors hvc-app://desktop",
      "Referrer-Policy": "no-referrer", "Cache-Control": "no-store",
    } });
  }
}

export function externalURL(raw: string) {
  const parsed = new URL(raw);
  if (!["https:", "http:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error("Only HTTP and HTTPS links are supported.");
  }
  return parsed.href;
}
