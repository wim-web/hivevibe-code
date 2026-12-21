import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, open, realpath, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { createFileAnalysis } from "./analysis";
import { isArchive } from "./archive";
import {
  fileRequest, textByteLimit, textPageLines,
  type FileLocation, type FilePreview, type FileRequest, type FileResponse,
} from "./contract";
import { WorkspaceDisk, canonicalWorkspacePath, type OpenWorkspaceFile } from "./disk";
import { FileError, fileErrorCode } from "./errors";
import { isWorkspaceRelativePath, parseFileLink, parseFileLinkDestination, splitFilePathPosition } from "./links";
import { markdownImage, type RequestImage } from "./markdownImage";
import { inspectFileMedia, mediaMimeType, previewByteLimit } from "./media";
import { filesEndingWith, searchWorkspace } from "./search";
import { decodeText, readTextPage, utf8BOM } from "./text";

export interface FileHostOptions {
  workingDirectory(threadID: string): string | Promise<string>;
  reveal?(absolutePath: string): void | Promise<void>;
  open?(absolutePath: string): void | Promise<void>;
  chooseSavePath?(name: string): Promise<string | undefined>;
  analysisWorkerPath?: string;
  requestImage?: RequestImage;
}

const sqliteSignature = Buffer.from("SQLite format 3\0");

function isSQLite(path: string, leadingBytes: Buffer): boolean {
  return leadingBytes.subarray(0, sqliteSignature.length).equals(sqliteSignature) ||
    /\.(?:db|sqlite|sqlite3)$/i.test(path);
}

function assertSQLite(file: OpenWorkspaceFile, bytes: Buffer): void {
  if (file.hasSibling("-wal") || file.hasSibling("-journal") || bytes[18] === 2 || bytes[19] === 2) {
    throw new FileError("journaledDatabase");
  }
  if (bytes.length && (bytes.length < 512 || !bytes.subarray(0, sqliteSignature.length).equals(sqliteSignature) ||
      bytes[18] !== 1 || bytes[19] !== 1)) throw new FileError("invalidDatabase");
}

async function boundedBytes(file: OpenWorkspaceFile, limit: number): Promise<Buffer> {
  if (file.stat.size > limit) throw new FileError("previewTooLarge");
  const bytes = await file.read(Number(file.stat.size) + 1);
  if (BigInt(bytes.length) !== file.stat.size) throw new FileError("changed");
  return bytes;
}

function resolveLocation(
  disk: WorkspaceDisk,
  request: Extract<FileRequest, { action: "resolve" }>,
): Extract<FileResponse, { kind: "location" }> {
  const parsed = parseFileLinkDestination(request.path);
  if (request.path.startsWith("//") || (/^[a-z][a-z\d+.-]*:/i.test(request.path) && !parsed)) {
    throw new FileError("unsupportedPath");
  }
  const baseDirectory = request.base ? dirname(disk.item(request.base).absolutePath) : disk.path;
  const candidate = (path: string, position: Omit<FileLocation, "path">) => {
    const absolute = path.startsWith("~/") ? join(homedir(), path.slice(2)) : resolve(baseDirectory, path);
    const relative = disk.relativePath(absolute);
    const item = disk.item(relative);
    return {
      kind: "location" as const,
      location: {
        path: relative,
        line: request.line ?? position.line,
        column: request.column ?? position.column,
        endLine: request.endLine ?? position.endLine,
      },
      entryKind: item.kind,
    };
  };
  if (!/^file:/i.test(request.path)) {
    try { return candidate(request.path, {}); } catch (error) {
      if (fileErrorCode(error) !== "missing") throw error;
    }
  }
  if (!parsed) throw new FileError("missing");
  try {
    return candidate(parsed.path, parsed.fragment);
  } catch (error) {
    if (fileErrorCode(error) !== "missing") throw error;
    const position = splitFilePathPosition(parsed.path);
    if (position.path === parsed.path) throw error;
    return candidate(position.path, { ...position, ...parsed.fragment });
  }
}

async function deliverPDF(destination: string, bytes: Buffer): Promise<void> {
  if (!isAbsolute(destination)) throw new FileError("unsupportedPath");
  const temporary = join(dirname(destination), `.hvc-pdf-${randomUUID()}`);
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
}

const outsideDocumentTypes = new Set([
  "txt", "text", "md", "markdown", "rst", "adoc", "log", "diff", "patch", "pdf",
  "csv", "tsv", "json", "jsonl", "yaml", "yml", "toml", "xml", "ini", "sqlite", "sqlite3", "db",
  "c", "cc", "cpp", "cxx", "h", "hpp", "m", "mm", "swift", "rs", "go", "py", "rb", "java", "kt",
  "cs", "js", "jsx", "ts", "tsx", "css", "scss", "sql", "vue", "svelte",
  "avif", "bmp", "gif", "heic", "heif", "ico", "jpeg", "jpg", "png", "svg", "tif", "tiff", "webp",
  "docx", "xlsx", "pptx", "odt", "ods", "odp", "rtf",
  "mp3", "wav", "aiff", "flac", "m4a", "mp4", "m4v", "mov", "webm",
]);
const outsideDocumentNames = new Set(["README", "LICENSE", "LICENCE", "NOTICE", "CHANGELOG", "Makefile", "Dockerfile"]);

async function outsideLink(disk: WorkspaceDisk, raw: string): Promise<string> {
  const parsed = parseFileLinkDestination(raw);
  if (!parsed || /^[/]{2}|[\\\p{Cc}]/u.test(parsed.path)) throw new FileError("unsupportedPath");
  const absolute = (path: string) => canonicalWorkspacePath(path.startsWith("~/")
    ? resolve(homedir(), path.slice(2)) : resolve(disk.path, path));
  const candidate = async (path: string) => {
    const file = absolute(path);
    if (!relative(disk.path, file).startsWith("../") || file.split("/").some(part => /^\.git$/i.test(part))) {
      throw new FileError("unsupportedPath");
    }
    if (await realpath(file) !== file) throw new FileError("unsupportedPath");
    const info = await lstat(file);
    const name = basename(file);
    if (!info.isFile() || (info.mode & 0o7111) ||
        (!outsideDocumentNames.has(name) && !outsideDocumentTypes.has(extname(name).slice(1).toLowerCase()))) {
      throw new FileError("unsupportedPath");
    }
    return file;
  };
  try {
    return await candidate(parsed.path);
  } catch (error) {
    if (fileErrorCode(error) !== "missing") throw error;
    const { path } = splitFilePathPosition(parsed.path);
    if (path === parsed.path) throw error;
    return candidate(path);
  }
}

async function followLink(disk: WorkspaceDisk, request: Extract<FileRequest, { action: "followLink" }>,
  openPath: FileHostOptions["open"]): Promise<FileResponse> {
  let local: ReturnType<typeof resolveLocation>;
  try {
    local = resolveLocation(disk, { action: "resolve", threadID: request.threadID, path: request.path });
  } catch (error) {
    if (openPath && fileErrorCode(error) === "unsupportedPath") {
      const file = await outsideLink(disk, request.path);
      disk.assertCurrent();
      await openPath(file);
      return { kind: "ok" };
    }
    if (fileErrorCode(error) !== "missing") throw error;
    const target = parseFileLink(request.path);
    if (!target || !isWorkspaceRelativePath(target.path) || target.path.startsWith("~/") || /\.app$/i.test(target.path)) throw error;
    const matches = await filesEndingWith(disk, target.path);
    if (!matches.length) throw error;
    if (matches.length > 1) return { kind: "linkChoices", locations: matches.map(path => ({ ...target, path })) };
    local = { kind: "location", location: { ...target, path: matches[0]! }, entryKind: "file" };
  }
  if (!request.external && local.entryKind === "file" && !/\.app$/i.test(local.location.path)) return local;
  if (!openPath) throw new FileError("unsupportedPath");
  await openPath(disk.item(local.location.path).absolutePath);
  return { kind: "ok" };
}

export function createFileHost(options: FileHostOptions) {
  const secret = randomBytes(32);
  const analyze = createFileAnalysis(options.analysisWorkerPath ?? join(__dirname, "file-analysis-worker.cjs"));
  const searches = new Map<string, AbortController>();
  const textOffsets = new Map<string, Map<number, number>>();
  const revision = (disk: WorkspaceDisk, path: string, stat: BigIntStats, contents?: Buffer): string => {
    const token = createHmac("sha256", secret).update(JSON.stringify([
      disk.stat.dev.toString(), disk.stat.ino.toString(), path,
      stat.dev.toString(), stat.ino.toString(), stat.birthtimeNs.toString(),
      stat.size.toString(), stat.mtimeNs.toString(), contents ? "text" : stat.ctimeNs.toString(),
    ]));
    if (contents) token.update(contents);
    return token.digest("hex");
  };

  async function preview(disk: WorkspaceDisk, path: string): Promise<FileResponse> {
    return disk.file(path, async (file) => {
      const header = await file.read(sqliteSignature.length);
      const token = revision(disk, path, file.stat);
      if (isSQLite(path, header)) {
        const bytes = await boundedBytes(file, previewByteLimit);
        assertSQLite(file, bytes);
        const result = await analyze({ kind: "sqlite", bytes });
        assertSQLite(file, bytes);
        if (result.kind === "error") return result;
        if (result.kind !== "sqlite") throw new FileError("failed");
        return { ...result, revision: token };
      }
      if (isArchive(path)) {
        const bytes = await boundedBytes(file, previewByteLimit);
        const result = await analyze({ kind: "archive", name: basename(path), bytes });
        if (result.kind === "error") return result;
        if (result.kind !== "archive") throw new FileError("failed");
        return { ...result, revision: token };
      }
      if (mediaMimeType(path)) {
        const bytes = await boundedBytes(file, previewByteLimit);
        return { ...await inspectFileMedia(path, bytes), revision: token };
      }
      const large = file.stat.size > textByteLimit;
      const bytes = await file.read(Math.min(Number(file.stat.size) + 1, textByteLimit + 1));
      if (!large && BigInt(bytes.length) !== file.stat.size) throw new FileError("changed");
      const text = decodeText(bytes.subarray(0, textByteLimit), large);
      if (text === undefined) return { kind: "binary", size: Number(file.stat.size), bytes: new Uint8Array(bytes.subarray(0, 4096)) };
      if (large) return { kind: "largeText", size: Number(file.stat.size), revision: token };
      return { kind: "text", text, writable: file.writable, revision: revision(disk, path, file.stat, bytes) };
    });
  }

  return async (input: unknown): Promise<FileResponse> => {
    const request = fileRequest.parse(input);
    let search: AbortController | undefined;
    if (request.action === "search" && request.mode === "content") {
      searches.get(request.threadID)?.abort();
      search = new AbortController();
      searches.set(request.threadID, search);
    }
    let disk: WorkspaceDisk | undefined;
    try {
      disk = new WorkspaceDisk(await options.workingDirectory(request.threadID));
      const checkout = disk;
      switch (request.action) {
        case "tree":
          return { kind: "tree", ...await checkout.tree(), displayName: checkout.label };
        case "search":
          return await searchWorkspace(checkout, request, analyze, search?.signal);
        case "resolve":
          return resolveLocation(checkout, request);
        case "followLink":
          return await followLink(checkout, request, options.open);
        case "markdownImage": {
          const result = await markdownImage(checkout, request.href, options.requestImage);
          return result ? { kind: "markdownImage", ...result } : { kind: "error", code: "invalidImage" };
        }
        case "preview":
          return await preview(checkout, request.path);
        case "save": {
          const bytes = Buffer.from(request.text);
          if (bytes.length > textByteLimit) throw new FileError("editTooLarge");
          const saved = await checkout.replaceText(request.path, textByteLimit + 1, (stat, original) => {
            if (stat.size > textByteLimit || original.length !== Number(stat.size) ||
                revision(checkout, request.path, stat, original) !== request.revision ||
                decodeText(original) === undefined) throw new FileError("changed");
            const withBOM = original.subarray(0, 3).equals(utf8BOM) ? Buffer.concat([utf8BOM, bytes]) : bytes;
            if (withBOM.length > textByteLimit) throw new FileError("editTooLarge");
            if (decodeText(withBOM) === undefined) throw new FileError("invalidText");
            return withBOM;
          });
          return { kind: "text", text: decodeText(saved.bytes)!, writable: true, revision: revision(checkout, request.path, saved.stat, saved.bytes) };
        }
        case "textPage":
          return await checkout.file(request.path, async (file) => {
            if (request.revision !== revision(checkout, request.path, file.stat)) throw new FileError("changed");
            if (file.stat.size <= textByteLimit) throw new FileError("unsupportedPath");
            const firstLine = request.line - (request.line - 1) % textPageLines;
            const offsets = textOffsets.get(request.revision) ?? new Map<number, number>();
            const page = await readTextPage(file, request.line, offsets.get(firstLine));
            if (page.result.hasNext) {
              if (textOffsets.size >= 32 && !textOffsets.has(request.revision)) textOffsets.delete(textOffsets.keys().next().value!);
              if (offsets.size >= 1024) offsets.delete(offsets.keys().next().value!);
              offsets.set(firstLine + textPageLines, page.nextOffset);
              textOffsets.set(request.revision, offsets);
            }
            return page.result;
          });
        case "archiveEntry":
          return await checkout.file(request.path, async (file): Promise<FileResponse> => {
            if (request.revision !== revision(checkout, request.path, file.stat)) throw new FileError("changed");
            if (!isArchive(request.path)) throw new FileError("invalidArchive");
            const bytes = await boundedBytes(file, previewByteLimit);
            const entry = await analyze({ kind: "archive", name: basename(request.path), bytes, index: request.index });
            if (entry.kind === "error") return entry;
            if (entry.kind !== "archiveEntry") throw new FileError("failed");
            const content = Buffer.from(entry.bytes);
            if (mediaMimeType(entry.path)?.startsWith("image/")) return {
              ...await inspectFileMedia(entry.path, content), revision: request.revision,
            };
            const clipped = content.length > textByteLimit;
            const text = decodeText(content.subarray(0, textByteLimit), clipped);
            if (text === undefined) throw new FileError("unsupportedArchiveEntry");
            return { kind: "text", text, writable: false, clipped, revision: request.revision } satisfies FilePreview;
          });
        case "sqlitePage":
          return await checkout.file(request.path, async (file) => {
            if (request.revision !== revision(checkout, request.path, file.stat)) throw new FileError("changed");
            const bytes = await boundedBytes(file, previewByteLimit);
            if (!isSQLite(request.path, bytes)) throw new FileError("invalidDatabase");
            assertSQLite(file, bytes);
            const result = await analyze({ kind: "sqlite", bytes, table: request.table, page: request.page });
            assertSQLite(file, bytes);
            if (result.kind === "error" || result.kind === "sqlitePage") return result;
            throw new FileError("failed");
          });
        case "exportPdf": {
          if (!options.chooseSavePath || mediaMimeType(request.path) !== "application/pdf") throw new FileError("unsupportedPath");
          checkout.item(request.path);
          const destination = await options.chooseSavePath(basename(request.path));
          if (!destination) return { kind: "cancelled" };
          const bytes = await checkout.file(request.path, async (file) => {
            if (request.revision !== revision(checkout, request.path, file.stat)) throw new FileError("changed");
            const bytes = await boundedBytes(file, previewByteLimit);
            await inspectFileMedia(request.path, bytes);
            return bytes;
          });
          if (resolve(destination) !== resolve(checkout.path, request.path)) await deliverPDF(destination, bytes);
          return { kind: "ok" };
        }
        case "copyPath":
          return { kind: "path", path: checkout.item(request.path).absolutePath };
        case "open":
        case "reveal": {
          const callback = request.action === "open" ? options.open : options.reveal;
          if (!callback) throw new FileError("unsupportedPath");
          await callback(checkout.item(request.path).absolutePath);
          return { kind: "ok" };
        }
      }
    } catch (error) {
      return search?.signal.aborted ? { kind: "cancelled" } : { kind: "error", code: fileErrorCode(error) };
    } finally {
      disk?.close();
      if (search && searches.get(request.threadID) === search) searches.delete(request.threadID);
    }
  };
}
