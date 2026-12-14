import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

const lifetimeMs = 24 * 60 * 60 * 1000;
const fileName = /^[a-f0-9]{32}$/;

export class SecretFiles {
  constructor(readonly directory: string) {
    if (!isAbsolute(directory)) throw new Error("The secrets folder must be an absolute path.");
  }

  async sweep(now = Date.now()): Promise<void> {
    try {
      const folder = await lstat(this.directory);
      if (!folder.isDirectory() || folder.uid !== (process.getuid?.() ?? folder.uid)) return;
      const names = await readdir(this.directory);
      await Promise.all(names.filter((name) => fileName.test(name)).map(async (name) => {
        const path = join(this.directory, name);
        try {
          const info = await lstat(path);
          if (info.isFile() && now - info.mtimeMs > lifetimeMs) await unlink(path);
        } catch {}
      }));
    } catch {}
  }

  async write(values: readonly string[]): Promise<string[]> {
    const paths: string[] = [];
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const folder = await open(this.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        const info = await folder.stat();
        if (info.uid !== (process.getuid?.() ?? info.uid)) throw new Error("The secrets folder is not owned by this user.");
        await folder.chmod(0o700);
      } finally {
        await folder.close();
      }
      for (const value of values) {
        const path = join(this.directory, randomBytes(16).toString("hex"));
        const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        paths.push(path);
        try {
          await file.writeFile(value, "utf8");
        } finally {
          await file.close();
        }
      }
      return paths;
    } catch {
      await this.remove(paths);
      throw new Error("Could not store the secret.");
    }
  }

  async remove(paths: readonly string[]): Promise<void> {
    await Promise.allSettled(paths.map((path) => unlink(path)));
  }
}

export function startSecretFileSweep(directory: string): () => void {
  const files = new SecretFiles(directory);
  void files.sweep();
  const timer = setInterval(() => { void files.sweep(); }, 60 * 60 * 1000);
  timer.unref();
  return () => clearInterval(timer);
}
