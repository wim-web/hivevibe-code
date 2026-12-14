import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { basename, extname, isAbsolute, join } from "node:path";
import { maxUploadBytes, threadIDPattern, type ImageRequest, type PreviewRequest, type Upload } from "../../../Remote/src/shared/protocol";
import { maxAttachmentBytes, maxImageAttachmentBytes, maxTextAttachmentBytes } from "../chat/contract";
import { newID, workingDirectory, type ComposerAttachment } from "../domain";
import { canonicalWorkspacePath, withWorkspaceFile } from "../files/disk";
import { isWorkspaceRelativePath } from "../files/links";
import { inspectFileMedia, readWorkspaceMedia } from "../files/media";
import { t } from "../i18n";
import { referencedImages, visualizationReferences } from "./markdownReferences";
import { rasterDarwin, rasterSVG } from "./raster";
import type { MessageSource } from "./RemoteThreadFeed";

export type ResizeImage = (bytes: Uint8Array, maximumEdge: number, format: "png" | "jpeg", quality?: number) =>
  Uint8Array | undefined | Promise<Uint8Array | undefined>;
export type ReadSentImage = (scope: { projectID: string; threadID: string; messageID: string; attachmentID: string }) =>
  Promise<Uint8Array | undefined>;

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const jpegSignature = Buffer.from([255, 216, 255]);
const littleEndianTIFF = Buffer.from([73, 73, 42, 0]);
const bigEndianTIFF = Buffer.from([77, 77, 0, 42]);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const openFlags = constants.O_NOFOLLOW | constants.O_NONBLOCK;
const unavailable = () => new Error(t("Attachment unavailable.", "添付ファイルを読み込めません。"));

function displayName(rawName: string): string {
  const name = basename(rawName.replaceAll("\\", "/")).replace(/\p{Cc}/gu, "").trim();
  return Array.from(name).slice(0, 120).join("") || t("Attachment", "添付ファイル");
}

async function readUpload(folder: string, id: string) {
  if (!threadIDPattern.test(id)) throw unavailable();
  const file = await open(join(folder, id.toLowerCase()), constants.O_RDONLY | openFlags);
  try {
    const info = await file.stat();
    if (!info.isFile() || !info.size || info.size > maxUploadBytes) throw unavailable();
    const bytes = Buffer.allocUnsafe(info.size + 1);
    let bytesRead = 0;
    while (bytesRead < bytes.length) {
      const read = await file.read(bytes, bytesRead, bytes.length - bytesRead, bytesRead);
      if (!read.bytesRead) break;
      bytesRead += read.bytesRead;
    }
    const after = await file.stat();
    if (bytesRead !== info.size || info.size !== after.size || info.mtimeMs !== after.mtimeMs || info.ctimeMs !== after.ctimeMs) {
      throw unavailable();
    }
    return bytes.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

function singleFramePNG(bytes: Buffer): boolean {
  let index = pngSignature.length;
  while (index + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(index);
    const type = bytes.toString("ascii", index + 4, index + 8);
    if (type === "acTL") return false;
    if (type === "IDAT") return true;
    index += length + 12;
  }
  return false;
}

function singleFrameTIFF(bytes: Buffer, littleEndian: boolean): boolean {
  const int32 = (offset: number) => littleEndian ? bytes.readUInt32LE(offset) : bytes.readUInt32BE(offset);
  const int16 = (offset: number) => littleEndian ? bytes.readUInt16LE(offset) : bytes.readUInt16BE(offset);
  if (bytes.length < 14) return false;
  const directory = int32(4);
  if (directory < 8 || directory + 2 > bytes.length) return false;
  const next = directory + 2 + 12 * int16(directory);
  return next + 4 <= bytes.length && int32(next) === 0;
}

async function attachmentPayload(bytes: Buffer, resize: ResizeImage | undefined): Promise<NonNullable<ComposerAttachment["payload"]>> {
  const start = bytes.subarray(0, 4);
  const isPNG = bytes.subarray(0, 8).equals(pngSignature);
  const isJPEG = bytes.subarray(0, 3).equals(jpegSignature);
  const littleTIFF = start.equals(littleEndianTIFF);
  const isTIFF = littleTIFF || start.equals(bigEndianTIFF);
  if (!isPNG && !isJPEG && !isTIFF) {
    const sample = bytes.subarray(0, maxTextAttachmentBytes);
    try {
      if (sample.includes(0)) throw unavailable();
      new TextDecoder("utf-8", { fatal: true }).decode(sample, { stream: bytes.length > sample.length });
    } catch {
      throw new Error(t("Choose a PNG, JPEG, or UTF-8 text file.", "PNG、JPEG、または UTF-8 テキストファイルを選択してください。"));
    }
    if (bytes.length > sample.length) {
      throw new Error(t("Text files must be 64 KB or smaller.", "テキストファイルは 64 KB 以下にしてください。"));
    }
    return { mimeType: "text/plain", data: bytes.toString("base64") };
  }
  if ((isPNG && !singleFramePNG(bytes)) || (isTIFF && !singleFrameTIFF(bytes, littleTIFF))) {
    throw new Error(t("This image has multiple frames or could not be read.", "画像に複数のフレームがあるか、読み込めませんでした。"));
  }
  const media = await inspectFileMedia(isTIFF ? "attachment.tiff" : isJPEG ? "attachment.jpg" : "attachment.png", bytes);
  const format = isJPEG ? "jpeg" : "png";
  const edge = Math.max(media.width ?? 2000, media.height ?? 2000);
  const mimeType = isJPEG ? "image/jpeg" : "image/png";
  if (!isTIFF && media.bytes.length <= maxImageAttachmentBytes && edge <= 2000) {
    return { mimeType, data: Buffer.from(media.bytes).toString("base64") };
  }
  const maximumEdge = Math.min(edge, 2000);
  for (const scale of [1, 0.75, 0.55, 0.35]) {
    for (const quality of isJPEG ? [92, 85, 78, 68] : [undefined]) {
      const resized = await resize?.(media.bytes, Math.max(1, Math.round(maximumEdge * scale)), format, quality);
      if (resized && resized.length > 0 && resized.length <= maxImageAttachmentBytes) {
        return { mimeType, data: Buffer.from(resized).toString("base64") };
      }
    }
  }
  throw new Error(t("The image is too large to attach, even after compression.", "圧縮しても画像が大きすぎて添付できません。"));
}

export async function loadAttachments(folder: string, uploads: Upload[], resize?: ResizeImage): Promise<ComposerAttachment[]> {
  const attachments: ComposerAttachment[] = [];
  let total = 0;
  for (const upload of uploads) {
    const name = displayName(upload.name);
    try {
      const bytes = await readUpload(folder, upload.id);
      const payload = await attachmentPayload(bytes, resize);
      total += Buffer.from(payload.data, "base64").length;
      if (total > maxAttachmentBytes) throw new Error(t("The attachments total more than 20 MB.", "添付ファイルの合計が 20 MB を超えています。"));
      const extension = extname(name);
      const storedName = payload.mimeType === "image/png" && /^\.(?:tif|tiff)$/i.test(extension)
        ? name.slice(0, -extension.length) + ".png" : name;
      attachments.push({ id: newID(), name: storedName, payload });
    } catch (error) {
      throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return attachments;
}

function workspaceRelative(directory: string, path: string): string | undefined {
  if (!isAbsolute(directory) || path.split("/").includes("..")) return;
  if (isAbsolute(path)) {
    const prefix = canonicalWorkspacePath(directory).replace(/\/$/, "") + "/";
    const absolute = canonicalWorkspacePath(path);
    if (!absolute.startsWith(prefix)) return;
    path = absolute.slice(prefix.length);
  }
  const relative = path.split("/").filter((part) => part !== ".").join("/");
  return isWorkspaceRelativePath(relative) ? relative : undefined;
}

async function readHTML(directory: string, path: string, limit = 1024 * 1024) {
  return withWorkspaceFile(directory, path, async (file) => {
    if (file.stat.size > limit) return;
    const bytes = await file.read(limit + 1);
    if (!bytes.length || bytes.length > limit) return;
    return Buffer.from(utf8.decode(bytes));
  });
}

interface MediaOptions {
  root: string;
  folder: string;
  id: string;
  request: ImageRequest | PreviewRequest;
  source: () => MessageSource | undefined;
  available: () => boolean;
  resize?: ResizeImage;
  readSentImage?: ReadSentImage;
}

function mediaSource({ request, root, readSentImage, resize }: MediaOptions, source: MessageSource): {
  key: string;
  read: () => Promise<Uint8Array | undefined>;
} | undefined {
  const { message, project, thread, shown } = source;
  const directory = workingDirectory(project, thread);
  if (request.type === "preview") {
    if (message.role !== "assistant") return;
    if (request.kind === "widget") {
      if (!shown.widget || !message.widget || !threadIDPattern.test(message.widget.id)) return;
      const path = ["sessions", project.id, thread.id, "visualizations", message.widget.id.toUpperCase() + ".html"].join("/");
      return { key: path, read: () => readHTML(root, path, 8 * 1024 * 1024) };
    }
    const visualization = !message.widget && visualizationReferences(message.text).find(({ line }) => line === request.line);
    if (!visualization || !shown.visualizations?.some(({ line }) => line === request.line) || !/\.html?$/i.test(visualization.path)) return;
    const relative = workspaceRelative(directory, visualization.path);
    if (relative) return { key: JSON.stringify([directory, relative, message.text]), read: () => readHTML(directory, relative) };
    return;
  }

  const edge = request.size === "thumb" ? 480 : 4096;
  if (request.attachmentID) {
    if (message.role !== "user" || !readSentImage) return;
    const attachment = shown.imageAttachments?.find(({ id }) => id.toUpperCase() === request.attachmentID.toUpperCase());
    if (!attachment) return;
    const scope = { projectID: project.id, threadID: thread.id, messageID: message.id, attachmentID: attachment.id };
    return {
      key: JSON.stringify(scope),
      read: async () => {
        const bytes = await readSentImage(scope);
        if (bytes?.length) return await resize?.(bytes, edge, "png") ?? rasterDarwin(bytes, edge);
      },
    };
  }
  if (message.role !== "assistant" || !request.path || !referencedImages(message.text).has(request.path)) return;
  const relative = workspaceRelative(directory, request.path);
  if (relative) return {
    key: JSON.stringify([directory, relative, message.text]),
    read: async () => {
      const media = await readWorkspaceMedia(directory, relative);
      if (media.kind !== "image") return;
      if (media.mimeType === "image/svg+xml") return rasterSVG(media.bytes, edge);
      return await resize?.(media.bytes, edge, "png") ?? rasterDarwin(media.bytes, edge);
    },
  };
}

export async function stageMedia(options: MediaOptions): Promise<boolean> {
  const { request, id, folder, source, available } = options;
  if (!threadIDPattern.test(id)) return false;
  const current = source();
  const selected = current && mediaSource(options, current);
  if (!selected) return false;
  const stillAllowed = () => {
    if (!available()) return false;
    const latest = source();
    return Boolean(latest && mediaSource(options, latest)?.key === selected.key);
  };
  const name = request.type === "image" ? `image-${id.toLowerCase()}.png` : `preview-${id.toLowerCase()}.html`;
  try {
    const output = await selected.read();
    if (!output?.length || output.length > 68 * 1024 * 1024 || !stillAllowed()) return false;
    const file = await open(join(folder, name), constants.O_WRONLY | openFlags);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size !== 0 || !stillAllowed()) return false;
      await file.writeFile(output);
      return stillAllowed();
    } finally {
      await file.close();
    }
  } catch {
    return false;
  }
}
