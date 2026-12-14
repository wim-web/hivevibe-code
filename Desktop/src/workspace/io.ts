import { randomUUID } from "node:crypto";
import {
  constants, fstatSync, fsyncSync, mkdirSync, readFileSync,
  readSync, realpathSync, writeFileSync,
} from "node:fs";
import { constants as osConstants } from "node:os";
import { join } from "node:path";
import { getSystemErrorName } from "node:util";
import koffi from "koffi";

export class WorkspaceStoreError extends Error {
  readonly missing: boolean;
  readonly canRestore: boolean;
  readonly code?: string;

  constructor(
    readonly kind: "inUse" | "access" | "invalidIndex",
    readonly path: string,
    message: string,
    options: { missing?: boolean; canRestore?: boolean; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = "WorkspaceStoreError";
    this.missing = options.missing ?? false;
    this.canRestore = options.canRestore ?? false;
    this.code = (options.cause as NodeJS.ErrnoException | undefined)?.code;
  }
}

export function access(path: string, cause: unknown): WorkspaceStoreError {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  const details = code ?? (cause instanceof Error ? cause.message : "");
  return new WorkspaceStoreError("access", path, `Could not access ${path}.${details ? ` ${details}` : ""}`, { cause });
}

// Use the same Darwin flock and directory-relative file operations as the native store.
const lib = koffi.load(null);
const flock = lib.func("int flock(int, int)");
const openDirectory = lib.func("int open(const char*, int, ...)");
const closeNative = lib.func("int close(int)");
const syncNative = lib.func("int fsync(int)");
const openat = lib.func("int openat(int, const char*, int, ...)");
const mkdirat = lib.func("int mkdirat(int, const char*, uint16_t)");
const unlinkat = lib.func("int unlinkat(int, const char*, int)");
const renameat = lib.func("int renameat(int, const char*, int, const char*)");
const renameExclusive = lib.func("int renameatx_np(int, const char*, int, const char*, uint32_t)");
const inode64 = process.arch === "x64" ? "$INODE64" : "";
const fdopendir = lib.func("fdopendir" + inode64, "void*", ["int"]);
const readdir = lib.func("readdir" + inode64, "void*", ["intptr_t"]);
const closedir = lib.func("int closedir(intptr_t)");
const fcopyfile = lib.func("int fcopyfile(int, int, void*, uint32_t)");

const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW, O_DIRECTORY, O_NONBLOCK } = constants;
const closeOnExec = 0x01000000;
const removeDirectory = 0x80;
const exclusiveRename = 0x04;
const exclusiveNonblockingLock = 2 | 4;
const copyData = 1 << 3;
const readFlags = O_RDONLY | O_NOFOLLOW | O_NONBLOCK | closeOnExec;
const directoryFlags = readFlags | O_DIRECTORY;
const errno = osConstants.errno;
const utf8 = new TextDecoder("utf-8", { fatal: true });

function closeDescriptor(fd: number, path: string) {
  if (closeNative(fd) !== 0) throw systemError(path);
}

function systemError(path: string, number = koffi.errno()): WorkspaceStoreError {
  return access(path, { code: getSystemErrorName(-number) });
}

function fileVersion(fd: number) {
  const { dev, ino, size, mtimeNs, ctimeNs } = fstatSync(fd, { bigint: true });
  return [dev, ino, size, mtimeNs, ctimeNs].join("/");
}

interface DirectoryEntry {
  name: string;
  type: "directory" | "file" | "other";
}

export class WorkspaceDirectory {
  private constructor(readonly path: string, private readonly fd: number, private readonly staged = false) {}

  static open(path: string, create = false): WorkspaceDirectory {
    try {
      if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
      const resolved = realpathSync(path);
      const fd = openDirectory(resolved, directoryFlags, "int", 0);
      if (fd === -1) throw systemError(resolved);
      return new WorkspaceDirectory(resolved, fd);
    } catch (error) {
      throw access(path, error);
    }
  }

  close(): void {
    closeDescriptor(this.fd, this.path);
  }

  private entryPath(name: string): string {
    if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\0")) {
      throw access(this.path, new Error("Invalid workspace filename."));
    }
    return join(this.path, name);
  }

  private openEntry(name: string, flags: number, mode = 0o600): number | undefined {
    const path = this.entryPath(name);
    const fd = openat(this.fd, name, flags, "int", mode);
    if (fd !== -1) return fd;
    const code = koffi.errno();
    if (code === errno.ENOENT) return undefined;
    throw systemError(path, code);
  }

  lock(): () => void {
    const name = ".lock";
    const path = this.entryPath(name);
    const fd = this.openEntry(name, O_WRONLY | O_CREAT | O_NOFOLLOW | O_NONBLOCK | closeOnExec);
    if (fd === undefined) throw systemError(path, errno.ENOENT);
    try {
      this.requireRegularFile(fd, name, true);
      if (flock(fd, exclusiveNonblockingLock) === 0) return () => closeDescriptor(fd, path);
      const code = koffi.errno();
      if (code === errno.EWOULDBLOCK) {
        throw new WorkspaceStoreError("inUse", path, "This workspace is open in another HiveVibe Code process.", {
          cause: { code: "EWOULDBLOCK" },
        });
      }
      throw systemError(path, code);
    } catch (error) {
      closeDescriptor(fd, this.entryPath(name));
      throw error;
    }
  }

  mkdir(name: string, exclusive = false): void {
    const path = this.entryPath(name);
    if (mkdirat(this.fd, name, 0o700) === 0) {
      this.sync();
      return;
    }
    const code = koffi.errno();
    if (code !== errno.EEXIST || exclusive) throw systemError(path, code);
  }

  within<T>(components: readonly string[], work: (directory: WorkspaceDirectory) => T, create = false): T | undefined {
    const [name, ...rest] = components;
    if (name === undefined) return work(this);
    if (create) this.mkdir(name);
    const fd = this.openEntry(name, directoryFlags);
    if (fd === undefined) {
      if (create) throw systemError(this.entryPath(name), errno.ENOENT);
      return undefined;
    }
    const directory = new WorkspaceDirectory(this.entryPath(name), fd, this.staged);
    try {
      return directory.within(rest, work, create);
    } finally {
      directory.close();
    }
  }

  // Private seed data is recoverable until the caller publishes the manifest.
  // Sync every inode, but reserve the drive flush for that publication boundary.
  withStagedWrites<T>(work: (directory: WorkspaceDirectory) => T): T {
    return work(new WorkspaceDirectory(this.path, this.fd, true));
  }

  entries(limit = Infinity): DirectoryEntry[] {
    // Open "." again so readdir has its own cursor and can close it.
    const copy = openat(this.fd, ".", directoryFlags, "int", 0);
    if (copy === -1) throw systemError(this.path);
    const stream = fdopendir(copy);
    if (!stream) {
      const error = systemError(this.path);
      closeDescriptor(copy, this.path);
      throw error;
    }
    try {
      const entries: DirectoryEntry[] = [];
      while (entries.length < limit) {
        koffi.errno(0);
        const pointer = readdir(stream);
        if (!pointer) {
          if (koffi.errno()) throw systemError(this.path);
          return entries;
        }
        // Darwin's 64-bit dirent has d_namlen, d_type and d_name at these offsets.
        const length = koffi.decode(pointer, 18, "uint16_t") as number;
        const type = koffi.decode(pointer, 20, "uint8_t") as number;
        const name = utf8.decode(koffi.decode(pointer, 21, "uint8_t", length) as Uint8Array);
        if (name !== "." && name !== "..") {
          entries.push({ name, type: type === 4 ? "directory" : type === 8 ? "file" : "other" });
        }
      }
      return entries;
    } finally {
      closedir(stream);
    }
  }

  private file<T>(name: string, use: (fd: number) => T): T | undefined {
    const fd = this.openEntry(name, readFlags);
    if (fd === undefined) return undefined;
    try {
      return use(fd);
    } catch (error) {
      if (error instanceof WorkspaceStoreError) throw error;
      throw access(this.entryPath(name), error);
    } finally {
      closeDescriptor(fd, this.entryPath(name));
    }
  }

  private requireRegularFile(fd: number, name: string, singleLink: boolean) {
    const info = fstatSync(fd);
    if (!info.isFile() || (singleLink && info.nlink !== 1)) {
      throw access(this.entryPath(name), new Error("Expected a regular file."));
    }
    return info;
  }

  fileSize(name: string, singleLink = false): number | undefined {
    return this.file(name, (fd) => this.requireRegularFile(fd, name, singleLink).size);
  }

  read(name: string): Buffer | undefined {
    return this.file(name, (fd) => {
      this.requireRegularFile(fd, name, false);
      return readFileSync(fd);
    });
  }

  readPrefix(name: string, maximumBytes: number) {
    return this.file(name, (fd) => {
      const before = fstatSync(fd, { bigint: true });
      if (!before.isFile() || before.nlink !== 1n) {
        throw access(this.entryPath(name), new Error("Expected a regular history file."));
      }
      const capacity = Math.min(Number(before.size), maximumBytes);
      const data = Buffer.alloc(capacity);
      let length = 0;
      while (length < capacity) {
        const count = readSync(fd, data, length, capacity - length, null);
        if (count === 0) break;
        length += count;
      }
      const after = fstatSync(fd, { bigint: true });
      return {
        bytes: data.subarray(0, length),
        size: Number(before.size),
        fileID: `${before.dev}:${before.ino}`,
        modified: Number(before.mtimeNs) / 1e9,
        unchanged: before.size === after.size && before.mtimeNs === after.mtimeNs && after.nlink === 1n,
      };
    });
  }

  write(name: string, data: Uint8Array | string, exclusive = false): void {
    this.writeAtomically(name, (fd) => writeFileSync(fd, data), 0o600, exclusive);
  }

  fileVersion(name: string) {
    return this.file(name, fileVersion);
  }

  copyFile(name: string, destination: WorkspaceDirectory) {
    return this.file(name, source => {
      const info = this.requireRegularFile(source, name, false);
      const version = fileVersion(source);
      destination.writeAtomically(name, target => {
        if (fcopyfile(source, target, null, copyData) !== 0) throw systemError(this.entryPath(name));
      }, info.mode & 0o700, true);
      return version;
    });
  }

  private writeAtomically(name: string, write: (fd: number) => void, mode: number, exclusive: boolean): void {
    const path = this.entryPath(name);
    const temporary = `.workspace-write-${randomUUID()}`;
    const fd = this.openEntry(temporary, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | closeOnExec, mode);
    if (fd === undefined) throw systemError(path, errno.ENOENT);
    try {
      try {
        write(fd);
        this.sync(fd);
      } finally {
        closeDescriptor(fd, this.entryPath(name));
      }
      this.move(temporary, this, name, exclusive);
    } catch (error) {
      try { this.remove(temporary); } catch {}
      if (error instanceof WorkspaceStoreError) throw error;
      throw access(path, error);
    }
  }

  move(name: string, to: WorkspaceDirectory, target: string, exclusive: boolean): void {
    this.entryPath(name);
    const path = to.entryPath(target);
    const result = exclusive
      ? renameExclusive(this.fd, name, to.fd, target, exclusiveRename)
      : renameat(this.fd, name, to.fd, target);
    if (result !== 0) throw systemError(path);
    to.sync();
    if (to !== this) this.sync();
  }

  remove(name: string, directory = false): void {
    const path = this.entryPath(name);
    if (unlinkat(this.fd, name, directory ? removeDirectory : 0) === 0) {
      this.sync();
      return;
    }
    const code = koffi.errno();
    if (code !== errno.ENOENT) throw systemError(path, code);
  }

  private sync(fd = this.fd): void {
    if (this.staged) {
      if (syncNative(fd) !== 0) throw systemError(this.path);
      return;
    }
    try {
      fsyncSync(fd);
    } catch (error) {
      throw access(this.path, error);
    }
  }
}
