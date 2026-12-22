import { maxStoredFileBytes, type StoredFile } from "../../../Server/attachment-reference";
import { isCodexCloud, newID, type ComposerAttachment, type Conversation } from "../domain";
import { t } from "../i18n";
import {
  maxAttachmentBytes, maxAttachmentCount, maxImageAttachmentBytes, maxTextAttachmentBytes,
} from "./contract";

export const maxSourceBytes = 50 * 1024 * 1024;
const maxImageEdge = 2_000;
export const pastedTextThreshold = 32 * 1024;

export function cloudAttachmentError(thread: Conversation, attachments: readonly ComposerAttachment[]) {
  if (isCodexCloud(thread) && attachments.some(item => item.storedFile)) {
    return t("Codex Cloud accepts inline text and images only. Remove the local file before sending.",
      "Codex Cloud に添付できるのはテキストと画像のみです。送信前にローカルファイルを取り除いてください。");
  }
}

function base64(bytes: Uint8Array) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 16384) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 16384));
  }
  return btoa(binary);
}

export function inlineAttachment(item: ComposerAttachment) {
  return !item.messageQuote && (item.payload?.mimeType === "text/plain" || !!item.storedFile);
}

export function attachmentSize(payload: NonNullable<ComposerAttachment["payload"]>) {
  const data = payload.data;
  const bytes = data.length / 4 * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
  return Math.max(1, Math.ceil(bytes / 1024)) + " KB";
}

export function attachmentText(payload: NonNullable<ComposerAttachment["payload"]>) {
  return new TextDecoder().decode(Uint8Array.from(atob(payload.data), (value) => value.charCodeAt(0)));
}

export function attachmentImage(payload: NonNullable<ComposerAttachment["payload"]>) {
  return /^(image\/png|image\/jpeg)$/.test(payload.mimeType) && /^[a-z\d+/=]+$/i.test(payload.data)
    ? `data:${payload.mimeType};base64,${payload.data}` : undefined;
}

export function pastedText(text: string): ComposerAttachment | undefined {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length < pastedTextThreshold || bytes.length > maxTextAttachmentBytes || text.includes("\0")) return;
  return {
    id: newID(), name: t("Pasted text", "貼り付けたテキスト"),
    payload: { mimeType: "text/plain", data: base64(bytes) },
  };
}

export function appendAttachments(
  current: readonly ComposerAttachment[], incoming: readonly ComposerAttachment[],
): ComposerAttachment[] {
  const next = [...current, ...incoming];
  if (next.length > maxAttachmentCount) throw new Error(t("Attach up to 100 files.", "添付できるファイルは100個までです。"));
  const total = next.reduce((sum, entry) => {
    const data = entry.payload?.data;
    return sum + (data ? data.length / 4 * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0) : 0);
  }, 0);
  if (total > maxAttachmentBytes) throw new Error(t("Attachments must total 20 MB or less.", "添付の合計は20 MB以下にしてください。"));
  return next;
}

function readBytes(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === "function") return blob.arrayBuffer();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

export function imageMime(bytes: Uint8Array) {
  if ([137, 80, 78, 71, 13, 10, 26, 10].every((value, index) => bytes[index] === value)) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
}

async function prepareImage(
  buffer: ArrayBuffer, mimeType: "image/png" | "image/jpeg",
): Promise<NonNullable<ComposerAttachment["payload"]>> {
  const blob = new Blob([buffer], { type: mimeType });
  const damaged = t("The image is damaged or too large to preview.", "画像が破損しているか、大きすぎます。");
  let image: ImageBitmap;
  try {
    image = await createImageBitmap(blob);
  } catch {
    throw new Error(damaged);
  }
  try {
    if (!image.width || !image.height || image.width * image.height > 24_000_000) throw new Error(damaged);
    if (buffer.byteLength <= maxImageAttachmentBytes && Math.max(image.width, image.height) <= maxImageEdge) {
      return { mimeType, data: base64(new Uint8Array(buffer)) };
    }
    const canvas = document.createElement("canvas");
    let scale = Math.min(1, maxImageEdge / Math.max(image.width, image.height));
    const context = canvas.getContext("2d");
    if (!context) throw new Error(damaged);
    for (let attempt = 0; attempt < 6; attempt++) {
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const reduced = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, mimeType, 0.88));
      if (reduced && reduced.size <= maxImageAttachmentBytes) {
        return { mimeType, data: base64(new Uint8Array(await readBytes(reduced))) };
      }
      scale *= 0.72;
    }
    throw new Error(damaged);
  } finally {
    image.close();
  }
}

export function isInlineText(name: string, bytes: Uint8Array) {
  if (bytes.length > maxTextAttachmentBytes || bytes.includes(0) || /\.(zip|pdf|xlsx?|docx?|pptx?|gz|7z|rar)$/i.test(name)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch { return false; }
}

export function fileSizeLabel(bytes: number) {
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(1) + " GB";
  if (bytes >= 1024 ** 2) return (bytes / 1024 ** 2).toFixed(1) + " MB";
  return Math.max(1, Math.ceil(bytes / 1024)) + " KB";
}

export async function prepareAttachment(
  file: File, supportsImages: boolean, store?: (file: File) => Promise<StoredFile>,
): Promise<ComposerAttachment> {
  if (!file.size) throw new Error(t("The file is empty.", "ファイルが空です。"));
  if (file.size > maxStoredFileBytes) throw new Error(t("Files must be 2 GB or smaller.", "ファイルは2 GB以下にしてください。"));
  const small = file.size <= maxTextAttachmentBytes;
  const buffer = await readBytes(small ? file : file.slice(0, 8));
  const bytes = new Uint8Array(buffer);
  const mimeType = imageMime(bytes);
  if (mimeType) {
    if (!supportsImages) throw new Error(t("This model does not accept images.", "このモデルは画像を受け付けません。"));
    if (file.size > maxSourceBytes) throw new Error(t("Images must be 50 MB or smaller.", "画像は50 MB以下にしてください。"));
    const payload = await prepareImage(small ? buffer : await readBytes(file), mimeType);
    return { id: newID(), name: file.name || (mimeType === "image/png" ? "image.png" : "image.jpg"), payload };
  }
  if (small && !/^(image|video|audio)\//.test(file.type) && isInlineText(file.name, bytes)) {
    return { id: newID(), name: file.name || "text.txt", payload: { mimeType: "text/plain", data: base64(bytes) } };
  }
  if (!store) throw new Error(t("File storage is unavailable.", "ファイルを保存できません。"));
  return { id: newID(), name: file.name || "Attachment", storedFile: await store(file) };
}
