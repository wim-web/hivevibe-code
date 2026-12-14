import { GithubCLI } from "./cli";
import { type GithubItemRef } from "./contract";
import { githubAttachment, githubMediaRepository, markdownWebUrl, resolveMarkdownMedia, supportedGithubMedia } from "./mediaUrl";

const imageLimit = 12 * 1024 * 1024;
const videoLimit = 64 * 1024 * 1024;
type Kind = "image" | "video" | "attachment";
export type GithubMediaData = { mimeType: string; bytes: Uint8Array };
export type GithubMediaFetch = (url: URL, init: RequestInit) => Promise<Response>;
async function bounded(response: Response, max: number): Promise<Uint8Array | undefined> {
  const declared = response.headers.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > max)) {
    await response.body?.cancel();
    return;
  }
  const stream = response.body?.getReader();
  if (!stream) return;
  let size = 0;
  const blocks: Uint8Array[] = [];
  try {
    for (;;) {
      const next = await stream.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > max) return;
      blocks.push(next.value);
    }
    let offset = 0;
    const bytes = new Uint8Array(size);
    for (const block of blocks) {
      bytes.set(block, offset);
      offset += block.byteLength;
    }
    return bytes.byteLength ? bytes : undefined;
  } finally {
    await stream.cancel().catch(() => {});
    stream.releaseLock();
  }
}

function mimeType(response: Response) { return response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? ""; }
function magic(data: Uint8Array): string | undefined {
  const head = new TextDecoder().decode(data.slice(0, 80));
  if (head.slice(4, 8) === "ftyp") {
    if (["avif", "avis"].includes(head.slice(8, 12))) return "image/avif";
    if (["heic", "mif1", "msf1"].includes(head.slice(8, 12))) return "image/heic";
    return "video/mp4";
  }
  if (head.startsWith("\uFFFDPNG") || data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return "image/png";
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (head.startsWith("GIF87a") || head.startsWith("GIF89a")) return "image/gif";
  if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") return "image/webp";
  if (/^\s*<svg\b/i.test(head)) return "image/svg+xml";
  if (data[0] === 0x1a && data[1] === 0x45 && data[2] === 0xdf && data[3] === 0xa3) return "video/webm";
  if (head.startsWith("OggS")) return "video/ogg";
}

async function download(
  fetch: GithubMediaFetch, initial: URL, kind: Kind, signal: AbortSignal,
  token?: string, mayFollowLfs = true,
): Promise<{ data?: GithubMediaData; html?: boolean }> {
  let url = initial;
  for (let redirects = 0; redirects <= 3; redirects++) {
    signal.throwIfAborted();
    if (!supportedGithubMedia(url)) return {};
    const response = await fetch(url, {
      signal, redirect: "manual", credentials: "omit",
      headers: token && redirects === 0 ? { Authorization: "Bearer " + token } : undefined,
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const next = markdownWebUrl(response.headers.get("location") ?? undefined, url.href);
      await response.body?.cancel();
      if (!next || !supportedGithubMedia(next)) return {};
      url = next;
      continue;
    }
    const type = mimeType(response);
    if (type === "text/html") {
      await response.body?.cancel();
      return { html: true };
    }
    if (!response.ok) {
      await response.body?.cancel();
      return {};
    }
    if (type === "text/plain" && mayFollowLfs && url.hostname === "raw.githubusercontent.com") {
      const bytes = await bounded(response, 4096);
      if (!bytes || !new TextDecoder().decode(bytes).startsWith("version https://git-lfs.github.com/spec/v1")) return {};
      const lfs = new URL(url);
      lfs.hostname = "media.githubusercontent.com";
      lfs.pathname = "/media" + lfs.pathname;
      return download(fetch, lfs, kind, signal, token, false);
    }
    const media = type === "application/mp4" ? "video/mp4" : type;
    const octets = media === "application/octet-stream" || !media;
    const valid = (type: string) => type.startsWith("image/") && kind !== "video" || type.startsWith("video/") && kind !== "image";
    if (!valid(media) && !octets) {
      await response.body?.cancel();
      return {};
    }
    const max = media.startsWith("image/") || kind === "image" ? imageLimit : videoLimit;
    const bytes = await bounded(response, max);
    if (!bytes) return {};
    const identified = octets ? magic(bytes) : media;
    if (identified && valid(identified) && (!identified.startsWith("image/") || bytes.byteLength <= imageLimit)) {
      return { data: { mimeType: identified, bytes } };
    }
    return {};
  }
  return {};
}

async function signedAttachment(
  fetch: GithubMediaFetch, url: URL, repository: string, token: string, signal: AbortSignal,
): Promise<URL | undefined> {
  const clean = new URL(url);
  clean.search = "";
  clean.hash = "";
  const response = await fetch(new URL("https://api.github.com/markdown"), {
    method: "POST", redirect: "manual", credentials: "omit", signal,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Accept: "text/html" },
    body: JSON.stringify({ text: "![](" + clean.href + ")", mode: "gfm", context: repository }),
  });
  if (!response.ok || mimeType(response) !== "text/html") {
    await response.body?.cancel();
    return;
  }
  const bytes = await bounded(response, 256 * 1024);
  if (!bytes) return;
  const html = new TextDecoder().decode(bytes);
  for (const match of html.matchAll(/<(?:img|video|source)\b[^>]*?\ssrc\s*=\s*["']([^"'<>]+)["'][^>]*>/gi)) {
    const candidate = markdownWebUrl(match[1]?.replaceAll("&amp;", "&"));
    if (candidate && supportedGithubMedia(candidate) && candidate.hostname === "private-user-images.githubusercontent.com" &&
        Boolean(candidate.searchParams.get("jwt")) && !candidate.hash) return candidate;
  }
}

export async function loadGithubMedia(
  cli: GithubCLI, fetch: GithubMediaFetch, ref: GithubItemRef, raw: string, kind: Kind, headRepository?: string,
): Promise<GithubMediaData | undefined> {
  const url = resolveMarkdownMedia(raw, ref.url);
  if (!url || !supportedGithubMedia(url)) return;
  const signal = cli.signal ? AbortSignal.any([cli.signal, AbortSignal.timeout(40_000)]) : AbortSignal.timeout(40_000);
  const anonymous = await download(fetch, url, kind, signal);
  if (anonymous.data) return anonymous.data;
  const attachment = githubAttachment(url);
  const fileRepository = githubMediaRepository(url);
  const authorizedRepository = (repository: string | undefined) =>
    Boolean(repository && (repository === ref.repository || repository === headRepository));
  if (!attachment && !authorizedRepository(fileRepository) || attachment?.repository && !authorizedRepository(attachment.repository)) return;
  const token = (await cli.exec("gh", ["auth", "token", "--hostname", "github.com"]).catch(() => undefined))?.stdout.trim();
  if (!token || !/^[\x21-\x7e]+$/.test(token) || token.length > 4096) return;
  const authenticated = await download(fetch, url, kind, signal, token);
  if (authenticated.data) return authenticated.data;
  if (attachment && authenticated.html) {
    const signed = await signedAttachment(fetch, url, attachment.repository ?? ref.repository, token, signal);
    if (signed) return (await download(fetch, signed, kind, signal)).data;
  }
}
