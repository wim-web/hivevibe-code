import { execFile } from "node:child_process";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { promisify } from "node:util";
import { withWorkspaceFile } from "./disk";
import { FileError } from "./errors";

export const previewByteLimit = 50 * 1024 * 1024;
const exec = promisify(execFile);

// T3 Code v0.1.12 packages/shared/src/mediaPreview.ts, restricted to HiveVibe Code's image and PDF formats.
const mimeTypes: Readonly<Record<string, string>> = {
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".gif": "image/gif",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
};

export interface FileMedia {
  kind: "image" | "pdf";
  mimeType: string;
  bytes: Uint8Array;
  width?: number;
  height?: number;
}

export function mediaMimeType(path: string): string | undefined {
  return mimeTypes[extname(path).toLowerCase()];
}

function verifyDimensions(width: number, height: number): void {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1 ||
      width > 16_384 || height > 16_384 || width * height > 40_000_000) throw new FileError("invalidImage");
}

function svg(bytes: Buffer): void {
  const xml = bytes.toString("utf8");
  if (!/<svg(?:\s|>)/i.test(xml)) throw new FileError("invalidImage");
  const source = xml.replace(/^\uFEFF?\s*<\?xml\s+[^?]*\?>/i, "");
  const local = source.replace(/\burl\(\s*(['"]?)#[^'")\s]+\1\s*\)/gi, "");
  if (/<!\s*(?:DOCTYPE|ENTITY)|<\?|<(?:[\w.-]+:)?(?:script|foreignObject|animate|animateMotion|animateTransform|set)(?=[\s/>])/i.test(source) ||
      /\b(?:href|src)\s*=\s*['"]\s*(?!#)[^'"]*/i.test(source) ||
      /\bxml:base\s*=|\b(?:url|src|image|image-set)\s*\(|@(?:import|font-face)\s/i.test(local)) {
    throw new FileError("unsafeSvg");
  }
  const viewBox = source.match(/\bviewBox\s*=\s*["']([^"']+)["']/i)?.[1]?.trim().split(/[\s,]+/).map(Number);
  if (viewBox?.length === 4) verifyDimensions(viewBox[2]!, viewBox[3]!);
}

async function inspectDarwinImage(path: string, bytes: Buffer, mimeType: string, icon = false): Promise<FileMedia> {
  const folder = await mkdtemp(join(tmpdir(), "hvc-image-"));
  try {
    const extension = extname(path).toLowerCase();
    const source = join(folder, `source${extension}`);
    await writeFile(source, bytes, { mode: 0o600, flag: "wx" });
    const { stdout } = await exec("/usr/bin/sips", ["-g", "pixelWidth", "-g", "pixelHeight", source],
      { timeout: 5000, maxBuffer: 16 * 1024 });
    const width = Number(stdout.match(/pixelWidth:\s*(\d+)/)?.[1]);
    const height = Number(stdout.match(/pixelHeight:\s*(\d+)/)?.[1]);
    verifyDimensions(width, height);
    if (!icon && mimeType !== "image/heic" && mimeType !== "image/heif" && mimeType !== "image/tiff") {
      return { kind: "image", mimeType, bytes, width, height };
    }
    const destination = join(folder, "preview.png");
    await exec("/usr/bin/sips", ["-s", "format", "png", "-Z", icon ? String(Math.min(128, Math.max(width, height))) : "4096", source, "--out", destination],
      { timeout: 5000, maxBuffer: 16 * 1024 });
    const output = await open(destination, "r");
    try {
      if ((await output.stat()).size > (icon ? 128 * 1024 : previewByteLimit)) throw new FileError("previewTooLarge");
      return { kind: "image", mimeType: "image/png", bytes: await output.readFile(), width, height };
    } finally {
      await output.close();
    }
  } catch (error) {
    if (error instanceof FileError) throw error;
    throw new FileError("invalidImage");
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

export async function projectIconPNG(extension: "icns" | "heic" | "heif" | "tiff" | "tif", input: Uint8Array) {
  if (!input.byteLength || input.byteLength > 8 * 1024 * 1024) throw new FileError("invalidImage");
  const bytes = Buffer.from(input);
  if (extension === "icns" && bytes.toString("ascii", 0, 4) !== "icns") throw new FileError("invalidImage");
  const image = await inspectDarwinImage("icon." + extension, bytes, "image/png", true);
  return Buffer.from(image.bytes).toString("base64");
}

export async function inspectFileMedia(path: string, bytes: Buffer): Promise<FileMedia> {
  const mimeType = mediaMimeType(path);
  if (!mimeType || !bytes.length) throw new FileError("invalidImage");
  if (bytes.length > previewByteLimit) throw new FileError("previewTooLarge");
  if (mimeType === "application/pdf") {
    if (!bytes.subarray(0, 1024).includes(Buffer.from("%PDF-"))) throw new FileError("invalidPdf");
    return { kind: "pdf", mimeType, bytes };
  }
  if (mimeType === "image/svg+xml") {
    svg(bytes);
    return { kind: "image", mimeType, bytes };
  }
  if (process.platform === "darwin") return inspectDarwinImage(path, bytes, mimeType);
  if (mimeType === "image/png") {
    if (bytes.length < 24 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
      throw new FileError("invalidImage");
    }
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    verifyDimensions(width, height);
    return { kind: "image", mimeType, bytes, width, height };
  }
  return { kind: "image", mimeType, bytes };
}

export function readWorkspaceMedia(directory: string, path: string): Promise<FileMedia> {
  return withWorkspaceFile(directory, path, async (file) => {
    if (file.stat.size > previewByteLimit) throw new FileError("previewTooLarge");
    const bytes = await file.read(Number(file.stat.size) + 1);
    if (BigInt(bytes.length) !== file.stat.size) throw new FileError("changed");
    return inspectFileMedia(path, bytes);
  });
}
