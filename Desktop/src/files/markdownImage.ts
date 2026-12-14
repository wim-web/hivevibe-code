import { lookup } from "node:dns/promises";
import { request as http } from "node:http";
import { request as https } from "node:https";
import { BlockList, isIP } from "node:net";
import { isAbsolute } from "node:path";
import { Readable } from "node:stream";
import { githubMediaRepository, resolveMarkdownMedia } from "../github/mediaUrl";
import { rasterDarwin, rasterSVG } from "../remote/raster";
import { type WorkspaceDisk } from "./disk";
import { parseFileLinkDestination } from "./links";
import { inspectFileMedia, mediaMimeType, previewByteLimit } from "./media";

type Bitmap = { mimeType: string; bytes: Uint8Array };
type ImageReply = {
  status: number;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
};
export type RequestImage = (url: URL, signal: AbortSignal) => Promise<ImageReply>;

const remoteLimit = 12 * 1024 * 1024;
const maximumEdge = 2048;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const privateIPv4 = new BlockList();
for (const [subnet, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) privateIPv4.addSubnet(subnet, prefix);
const globalIPv6 = new BlockList();
globalIPv6.addSubnet("2000::", 3, "ipv6");
const privateIPv6 = new BlockList();
for (const [subnet, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  privateIPv6.addSubnet(subnet, prefix, "ipv6");
}

function addressAllowed(address: string) {
  switch (isIP(address)) {
    case 4: return !privateIPv4.check(address);
    case 6: return globalIPv6.check(address, "ipv6") && !privateIPv6.check(address, "ipv6");
    default: return false;
  }
}

function networkURL(url: URL) {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password &&
    (isIP(host) ? addressAllowed(host) : host.includes(".") && !/\.(?:localhost|local|internal|home\.arpa)$/.test(host));
}

const requestImage: RequestImage = async (url, signal) => {
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(hostname);
  const addresses = family ? [{ address: hostname, family }] : await lookup(hostname, { all: true });
  const destination = addresses.find(({ address }) => addressAllowed(address));
  if (!destination) throw new Error("Image host has no public address.");
  signal.throwIfAborted();
  return new Promise((fulfill, reject) => {
    const send = url.protocol === "https:" ? https : http;
    // Reuse the checked address for the socket, including after each redirect.
    const request = send(url, {
      agent: false, family: destination.family, signal,
      lookup: (_host, _options, callback) => callback(null, destination.address, destination.family),
      headers: { Accept: "image/*", "Accept-Encoding": "identity" },
    }, response => {
      const headers = new Headers();
      for (const name of ["location", "content-type", "content-length"]) {
        const value = response.headers[name];
        if (typeof value === "string") headers.set(name, value);
      }
      fulfill({ status: response.statusCode ?? 0, headers, body: Readable.toWeb(response) as ReadableStream<Uint8Array> });
    });
    request.once("error", reject);
    request.end();
  });
};

async function readResponse(response: ImageReply, maximum: number): Promise<Buffer | undefined> {
  const length = response.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximum)) {
    await response.body?.cancel();
    return;
  }
  const stream = response.body?.getReader();
  if (!stream) return;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await stream.read();
      if (done) return size > 0 ? Buffer.concat(chunks, size) : undefined;
      size += value.byteLength;
      if (size > maximum) return;
      chunks.push(value);
    }
  } finally {
    await stream.cancel().catch(() => {});
    stream.releaseLock();
  }
}

async function bitmap(bytes: Buffer, svg: boolean): Promise<Bitmap | undefined> {
  if (svg) await inspectFileMedia("image.svg", bytes);
  else if (!rasterSignature(bytes)) return;
  const png = svg ? await rasterSVG(bytes, maximumEdge) : await rasterDarwin(bytes, maximumEdge);
  if (png) return { bytes: png, mimeType: "image/png" };
  if (process.platform !== "darwin" && bytes.subarray(0, 8).equals(pngSignature)) {
    const image = await inspectFileMedia("image.png", bytes);
    if (Math.max(image.width ?? Infinity, image.height ?? Infinity) <= maximumEdge) return image;
  }
}

function rasterSignature(bytes: Buffer) {
  const start = bytes.subarray(0, 12).toString("latin1");
  return bytes.subarray(0, 8).equals(pngSignature) || start.startsWith("\xff\xd8\xff") ||
    /^GIF8[79]a|^RIFF[\s\S]{4}WEBP|^BM|^\x00\x00\x01\x00|^II\x2a\x00|^MM\x00\x2a/.test(start) ||
    /^ftyp(?:avif|avis|heic|heix|hevc|hevx|mif1|msf1)$/.test(start.slice(4));
}

async function download(initial: URL, request: RequestImage, signal: AbortSignal, lfs = true): Promise<Bitmap | undefined> {
  let url = initial;
  for (let redirects = 0; redirects <= 3; redirects++) {
    if (!networkURL(url)) return;
    const response = await request(url, signal);
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location || redirects === 3) return;
      const next = new URL(location, url);
      if (url.protocol === "https:" && next.protocol !== "https:") return;
      url = next;
      continue;
    }

    const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    const mayBeLfs = lfs && type === "text/plain" && url.hostname === "raw.githubusercontent.com" && githubMediaRepository(url);
    if (response.status !== 200 || (!mayBeLfs && type && type !== "application/octet-stream" && !type.startsWith("image/"))) {
      await response.body?.cancel();
      return;
    }
    const bytes = await readResponse(response, mayBeLfs ? 4096 : remoteLimit);
    if (!bytes) return;
    if (mayBeLfs) {
      if (!bytes.toString("utf8").startsWith("version https://git-lfs.github.com/spec/v1")) return;
      const next = new URL(url);
      next.hostname = "media.githubusercontent.com";
      next.pathname = "/media" + next.pathname;
      return download(next, request, signal, false);
    }
    return bitmap(bytes, type === "image/svg+xml" || /<svg(?:\s|>)/i.test(bytes.subarray(0, 4096).toString("utf8")));
  }
}

export async function markdownImage(disk: WorkspaceDisk, href: string, request = requestImage): Promise<Bitmap | undefined> {
  if (/^https?:\/\//i.test(href)) {
    const url = resolveMarkdownMedia(href, "");
    if (!url) return;
    url.hash = "";
    return download(url, request, AbortSignal.timeout(40_000));
  }
  const parsed = parseFileLinkDestination(href);
  if (!parsed || parsed.path.split("/").includes("..")) return;
  const path = isAbsolute(parsed.path) ? disk.relativePath(parsed.path)
    : parsed.path.split("/").filter(part => part !== ".").join("/");
  const mimeType = mediaMimeType(path);
  if (!mimeType?.startsWith("image/")) return;
  return disk.file(path, async file => {
    if (file.stat.size > previewByteLimit) return;
    const bytes = await file.read(Number(file.stat.size) + 1);
    if (BigInt(bytes.length) !== file.stat.size) return;
    return bitmap(bytes, mimeType === "image/svg+xml");
  });
}
