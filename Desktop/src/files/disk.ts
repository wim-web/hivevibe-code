import {
  closeSync, constants, fchmodSync, fchownSync, fstatSync, fsync, openSync, read, readSync, write,
  type BigIntStats,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, isAbsolute, join, normalize, relative, sep } from "node:path";
import { setImmediate as yieldEventLoop } from "node:timers/promises";
import { getSystemErrorName, promisify } from "node:util";
import koffi from "koffi";
import { fileEntryLimit, type FileEntry } from "./contract";
import { isWorkspaceRelativePath } from "./links";
import { FileError, fileErrorCode } from "./errors";

const darwin = process.platform === "darwin";
const native = koffi.load(null);
const openAt = native.func("int openat(int, const char *, int, ...)");
const renameAt = native.func("int renameat(int, const char *, int, const char *)");
const unlinkAt = native.func("int unlinkat(int, const char *, int)");
const accessAt = native.func("int faccessat(int, const char *, int, int)");
const inode64 = darwin && process.arch === "x64" ? "$INODE64" : "";
const fdOpenDir = native.func(`fdopendir${inode64}`, "void *", ["int"]);
const readDir = native.func(`readdir${inode64}`, "void *", ["void *"]);
const closeDir = native.func("int closedir(void *)");
const copyFileMetadata = darwin ? native.func("int fcopyfile(int, int, void *, uint32_t)") : undefined;
const closeOnExec = darwin ? 0x01000000 : 0x00080000;
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | closeOnExec;
const fileFlags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW | closeOnExec;
const accessFlags = darwin ? 0x0010 | 0x0020 : 0x0200 | 0x0100; // AT_EACCESS | AT_SYMLINK_NOFOLLOW
const readBytes = promisify(read);
const writeBytes = promisify(write);
const syncFile = promisify(fsync);
const names = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const sortNames = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }).compare;

function nativeError(): FileError {
  const errno = koffi.errno();
  return new FileError(fileErrorCode({ code: errno > 0 ? getSystemErrorName(-errno) : undefined }));
}

export function canonicalWorkspacePath(path: string): string {
  const canonical = normalize(path);
  return darwin && /^\/(?:var|etc|tmp)(?:\/|$)/.test(canonical) ? `/private${canonical}` : canonical;
}

export function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function sameContent(left: BigIntStats, right: BigIntStats): boolean {
  return sameFile(left, right) && left.size === right.size && left.mtimeNs === right.mtimeNs;
}

function status(descriptor: number): BigIntStats {
  return fstatSync(descriptor, { bigint: true });
}

function openDirectory(parent: number, name: string): number {
  const descriptor = openAt(parent, name, directoryFlags);
  if (descriptor < 0) throw nativeError();
  return descriptor;
}

function openWorkspaceDirectory(path: string): number {
  if (process.platform !== "darwin" && process.platform !== "linux") throw new FileError("unsupportedPath");
  if (!isAbsolute(path)) throw new FileError("unsupportedPath");
  let current = openSync(sep, directoryFlags);
  try {
    for (const component of path.split(sep).filter(Boolean)) {
      const next = openDirectory(current, component);
      closeSync(current);
      current = next;
    }
    return current;
  } catch (error) {
    closeSync(current);
    throw error;
  }
}

async function readFileBytes(descriptor: number, limit: number, position = 0): Promise<Buffer> {
  const bytes = Buffer.allocUnsafe(limit);
  let offset = 0;
  while (offset < limit) {
    const result = await readBytes(descriptor, bytes, offset, Math.min(64 * 1024, limit - offset), position + offset);
    if (!result.bytesRead) break;
    offset += result.bytesRead;
  }
  return bytes.subarray(0, offset);
}

export interface OpenWorkspaceFile {
  readonly stat: BigIntStats;
  readonly writable: boolean;
  read(limit: number, position?: number): Promise<Buffer>;
  hasSibling(suffix: string): boolean;
}

function canWrite(folder: number, name: string, stat: BigIntStats): boolean {
  return Boolean(stat.mode & 0o222n) &&
    accessAt(folder, name, constants.W_OK, accessFlags) === 0 &&
    accessAt(folder, ".", constants.W_OK | constants.X_OK, accessFlags) === 0;
}

function withOpenFile<T>(folder: number, name: string, use: (descriptor: number, stat: BigIntStats) => T): T {
  const descriptor = openAt(folder, name, fileFlags);
  if (descriptor < 0) throw nativeError();
  try {
    const stat = status(descriptor);
    if (!stat.isFile()) throw new FileError("unsupportedPath");
    return use(descriptor, stat);
  } finally {
    closeSync(descriptor);
  }
}

function directoryChildren(folder: number, parent: string): { entries: FileEntry[]; truncated: boolean } {
  const descriptor = openDirectory(folder, ".");
  const stream = fdOpenDir(descriptor);
  if (!stream) {
    const error = nativeError();
    closeSync(descriptor);
    throw error;
  }
  const entries: FileEntry[] = [];
  let scanned = 0;
  try {
    while (entries.length <= fileEntryLimit && scanned++ < fileEntryLimit * 2) {
      koffi.errno(0);
      const item = readDir(stream);
      if (!item) {
        if (koffi.errno()) throw nativeError();
        break;
      }
      // Read only the fixed header and bytes inside this dirent's record.
      const typeOffset = darwin ? 20 : 18;
      const nameOffset = typeOffset + 1;
      const recordLength = koffi.decode(item, 16, "uint16_t") as number;
      const capacity = recordLength - nameOffset;
      if (capacity <= 0 || capacity > 1024) continue;
      const rawName = Buffer.from(koffi.decode(item, nameOffset, "uint8_t", capacity));
      const end = rawName.indexOf(0);
      if (end < 0) continue;
      let name: string;
      try { name = names.decode(rawName.subarray(0, end)); } catch { continue; }
      const path = parent ? `${parent}/${name}` : name;
      if (!isWorkspaceRelativePath(path)) continue;
      let type = koffi.decode(item, typeOffset, "uint8_t") as number;
      if (type === 0) {
        // Some network filesystems don't provide d_type in a directory entry.
        const descriptor = openAt(folder, name, closeOnExec | (darwin
          ? constants.O_SYMLINK | constants.O_NONBLOCK : 0x00200000 | constants.O_NOFOLLOW)); // Linux O_PATH
        if (descriptor < 0) continue;
        try {
          const metadata = status(descriptor);
          type = metadata.isDirectory() ? 4 : metadata.isFile() ? 8 : metadata.isSymbolicLink() ? 10 : 0;
        } finally {
          closeSync(descriptor);
        }
      }
      const kind = type === 4 ? "directory" : type === 8 ? "file" : type === 10 ? "link" : undefined;
      if (kind) entries.push({ path, name, kind });
    }
  } finally {
    closeDir(stream);
  }
  entries.sort((left, right) => {
    const folderOrder = Number(right.kind === "directory") - Number(left.kind === "directory");
    return folderOrder || sortNames(left.name, right.name);
  });
  return { entries: entries.slice(0, fileEntryLimit), truncated: entries.length > fileEntryLimit || scanned >= fileEntryLimit * 2 };
}

function verifyAndRename(sourceFolder: number, temporaryName: string, folder: number, name: string, stat: BigIntStats, original: Buffer) {
  withOpenFile(folder, name, (descriptor, latest) => {
    if (!sameContent(stat, latest)) throw new FileError("changed");
    if (!canWrite(folder, name, latest)) throw new FileError("readOnly");
    const check = Buffer.allocUnsafe(original.length);
    let offset = 0;
    while (offset < check.length) {
      const count = readSync(descriptor, check, offset, check.length - offset, offset);
      if (!count) throw new FileError("changed");
      offset += count;
    }
    if (!check.equals(original) || !sameContent(stat, status(descriptor))) throw new FileError("changed");
    if (renameAt(sourceFolder, temporaryName, folder, name) !== 0) throw nativeError();
  });
}

export class WorkspaceDisk {
  readonly path: string;
  readonly stat: BigIntStats;
  readonly #root: number;

  constructor(path: string) {
    this.path = canonicalWorkspacePath(path);
    this.#root = openWorkspaceDirectory(this.path);
    try { this.stat = status(this.#root); } catch (error) {
      closeSync(this.#root);
      throw error;
    }
  }

  close(): void {
    closeSync(this.#root);
  }

  get label(): string {
    return basename(this.path) || this.path;
  }

  assertCurrent(): void {
    let current: number;
    try { current = openWorkspaceDirectory(this.path); } catch { throw new FileError("changed"); }
    try {
      if (!sameFile(this.stat, status(current))) throw new FileError("changed");
    } finally {
      closeSync(current);
    }
  }

  #parent(path: string): { folder: number; name: string } {
    if (!isWorkspaceRelativePath(path)) throw new FileError("unsupportedPath");
    const components = path.split("/");
    const name = components.pop()!;
    let folder = openDirectory(this.#root, ".");
    try {
      for (const part of components) {
        const next = openDirectory(folder, part);
        closeSync(folder);
        folder = next;
      }
      return { folder, name };
    } catch (error) {
      closeSync(folder);
      throw error;
    }
  }

  relativePath(absolutePath: string): string {
    const path = relative(this.path, canonicalWorkspacePath(absolutePath));
    if (!isWorkspaceRelativePath(path)) throw new FileError("unsupportedPath");
    return path;
  }

  async tree(): Promise<{ entries: FileEntry[]; truncated: boolean }> {
    const entries: FileEntry[] = [];
    let truncated = false;
    const scan = async (folder: number, path: string, depth: number, reserve: number) => {
      const listing = directoryChildren(folder, path);
      truncated ||= listing.truncated;
      for (let index = 0; index < listing.entries.length; index++) {
        const entry = listing.entries[index]!;
        if (entries.length + reserve >= fileEntryLimit) {
          truncated = true;
          break;
        }
        entries.push(entry);
        if (entries.length % 128 === 0) await yieldEventLoop();
        if (entry.kind !== "directory") continue;
        if (depth >= 63) {
          truncated = true;
          continue;
        }
        let child: number;
        try { child = openDirectory(folder, entry.name); } catch { continue; }
        try {
          await scan(child, entry.path, depth + 1, reserve + listing.entries.length - index - 1);
        } finally {
          closeSync(child);
        }
      }
    };
    await scan(this.#root, "", 0, 0);
    this.assertCurrent();
    return { entries, truncated };
  }

  item(path: string): { absolutePath: string; kind: "file" | "directory" } {
    this.assertCurrent();
    if (!path) return { absolutePath: this.path, kind: "directory" };
    const { folder, name } = this.#parent(path);
    try {
      const descriptor = openAt(folder, name, fileFlags);
      if (descriptor < 0) throw nativeError();
      try {
        const metadata = status(descriptor);
        if (!metadata.isFile() && !metadata.isDirectory()) throw new FileError("unsupportedPath");
        return { absolutePath: join(this.path, path), kind: metadata.isDirectory() ? "directory" : "file" };
      } finally {
        closeSync(descriptor);
      }
    } finally {
      closeSync(folder);
    }
  }

  async file<T>(path: string, use: (file: OpenWorkspaceFile) => Promise<T>): Promise<T> {
    const { folder, name } = this.#parent(path);
    const descriptor = openAt(folder, name, fileFlags);
    try {
      if (descriptor < 0) throw nativeError();
      const stat = status(descriptor);
      if (!stat.isFile()) throw new FileError("unsupportedPath");
      const value = await use({
        stat,
        writable: canWrite(folder, name, stat),
        read: (limit, position) => readFileBytes(descriptor, limit, position),
        hasSibling: (suffix) => {
          const sibling = openAt(folder, name + suffix, fileFlags);
          if (sibling >= 0) {
            closeSync(sibling);
            return true;
          }
          return nativeError().code !== "missing";
        },
      });
      this.assertCurrent();
      const current = this.#parent(path);
      try {
        const stable = withOpenFile(current.folder, current.name, (_, now) =>
          sameContent(stat, now) && stat.ctimeNs === now.ctimeNs);
        if (!stable) throw new FileError("changed");
      } finally {
        closeSync(current.folder);
      }
      return value;
    } finally {
      if (descriptor >= 0) closeSync(descriptor);
      closeSync(folder);
    }
  }

  async replaceText(
    path: string,
    readLimit: number,
    prepare: (stat: BigIntStats, original: Buffer) => Buffer,
  ): Promise<{ stat: BigIntStats; bytes: Buffer }> {
    const { folder, name } = this.#parent(path);
    const source = openAt(folder, name, fileFlags);
    let temporary: number | undefined;
    let installed = false;
    const temporaryName = `.hvc-save-${randomUUID()}`;
    try {
      if (source < 0) throw nativeError();
      const stat = status(source);
      if (!stat.isFile()) throw new FileError("unsupportedPath");
      if (!canWrite(folder, name, stat)) throw new FileError("readOnly");
      const original = await readFileBytes(source, readLimit);
      const bytes = prepare(stat, original);
      const pending: number = openAt(folder, temporaryName, constants.O_WRONLY | constants.O_EXCL |
        constants.O_CREAT | closeOnExec, "int", 0o600);
      if (pending < 0) throw nativeError();
      temporary = pending;
      if (copyFileMetadata) {
        const COPYFILE_METADATA = 7;
        if (copyFileMetadata(source, pending, null, COPYFILE_METADATA) !== 0) throw nativeError();
      } else {
        const initial = status(pending);
        if (initial.uid !== stat.uid || initial.gid !== stat.gid) {
          fchownSync(pending, Number(stat.uid), Number(stat.gid));
        }
        fchmodSync(pending, Number(stat.mode & 0o7777n));
      }
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesWritten } = await writeBytes(pending, bytes, offset, bytes.length - offset, offset);
        if (!bytesWritten) throw new FileError("failed");
        offset += bytesWritten;
      }
      await syncFile(pending);

      this.assertCurrent();
      const current = this.#parent(path);
      try {
        if (!sameFile(status(folder), status(current.folder))) throw new FileError("changed");
        verifyAndRename(folder, temporaryName, current.folder, current.name, stat, original);
        installed = true;
        return { stat: status(pending), bytes };
      } finally {
        closeSync(current.folder);
      }
    } finally {
      if (temporary !== undefined) {
        closeSync(temporary);
        if (!installed) unlinkAt(folder, temporaryName, 0);
      }
      if (source >= 0) closeSync(source);
      closeSync(folder);
    }
  }
}

export async function withWorkspaceFile<T>(
  directory: string,
  relativePath: string,
  use: (file: OpenWorkspaceFile) => Promise<T>,
): Promise<T> {
  const disk = new WorkspaceDisk(directory);
  try {
    return await disk.file(relativePath, use);
  } finally {
    disk.close();
  }
}
