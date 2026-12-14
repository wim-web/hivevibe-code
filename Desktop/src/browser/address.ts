import type { BrowserSearchSettings } from "./contract";

const searchURLs: Record<BrowserSearchSettings["engine"], string> = {
  DuckDuckGo: "https://duckduckgo.com/?q=%s",
  Google: "https://www.google.com/search?q=%s",
  Bing: "https://www.bing.com/search?q=%s",
  "Brave Search": "https://search.brave.com/search?q=%s",
  Kagi: "https://kagi.com/search?q=%s",
  Ecosia: "https://www.ecosia.org/search?q=%s",
  Custom: "https://duckduckgo.com/?q=%s",
};

export const searchEngines = Object.keys(searchURLs) as BrowserSearchSettings["engine"][];
export const defaultBrowserSearch: BrowserSearchSettings = { engine: "DuckDuckGo", customURL: "" };

const schemePattern = /^[a-z][a-z\d+.-]*:/i;
const nonWebSchemes = new Set([
  "about:", "blob:", "chrome:", "data:", "file:", "ftp:", "javascript:", "mailto:", "sms:",
  "ssh:", "tel:", "view-source:", "ws:", "wss:",
]);

// Adapted from apps/web/src/browser/webUrl.ts at T3 Code v0.1.12 (MIT).
export function webURL(raw: string): URL | undefined {
  const authority = /^https?:\/\/([^/?#]+)/i.exec(raw)?.[1];
  if (!authority || /[@\\\s\p{Cc}]/u.test(authority) || /:$/.test(authority)) return;
  if (/\p{Cc}/u.test(raw)) return;
  try {
    const url = new URL(raw);
    if ((url.protocol === "http:" || url.protocol === "https:") && url.hostname
      && !url.username && !url.password && url.port !== "0") return url;
  } catch {
    return;
  }
}

export function searchTemplateIssue(raw: string): "tooLong" | "credentials" | "incomplete" | undefined {
  const template = raw.trim();
  if (template.length > 2048) return "tooLong";
  const example = template.replaceAll("%s", "a");
  if (/^https?:\/\/[^/?#]*@/i.test(example)) return "credentials";
  const first = webURL(example);
  const second = webURL(template.replaceAll("%s", "b"));
  if (!template.includes("%s") || !first || !second || first.host !== second.host) return "incomplete";
}

export function resolveBrowserAddress(raw: string, settings = defaultBrowserSearch): string | undefined {
  const input = raw.trim();
  if (!input) return;
  const scheme = schemePattern.exec(input)?.[0]?.toLowerCase();
  if (scheme === "http:" || scheme === "https:") return webURL(input)?.href;
  if (scheme && (nonWebSchemes.has(scheme) || input.slice(scheme.length).startsWith("//"))) return;
  if (!/\s/.test(input)) {
    const hasPort = /^[^/?#:@]+:\d+(?:[/?#]|$)/.test(input);
    if (scheme && !hasPort) return;
    const authority = input.split(/[/?#]/, 1)[0] ?? "";
    const host = (authority.split("@").at(-1) ?? "").replace(/:\d+$/, "");
    if (hasPort || host.toLowerCase() === "localhost" || /^\[[\da-f:.]+\]$|^[^.]+(?:\.[^.]+)+\.?$/i.test(host)) {
      const candidate = webURL(`https://${input}`);
      if (!candidate) return;
      const hostname = candidate.hostname.replace(/^\.+|\.+$/g, "");
      if (hostname === "localhost" || hostname === "0.0.0.0" || /^127(?:\.\d+){3}$/.test(hostname)
        || hostname === "[::1]" || hostname === "[::]") return webURL(`http://${input}`)?.href;
      return candidate.href;
    }
  }
  const template = settings.engine === "Custom" && !searchTemplateIssue(settings.customURL)
    ? settings.customURL.trim() : searchURLs[settings.engine];
  // Well-formed replacement handles pasted strings with unpaired surrogates.
  return webURL(template.replaceAll("%s", encodeURIComponent(input.toWellFormed())))?.href;
}
