import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, realpath, rename, stat, unlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { AuthOperationOptions } from "@earendil-works/pi-ai";

const { lock } = createRequire(import.meta.url)("proper-lockfile") as {
  lock(path: string, options: { stale: number; onCompromised(error: Error): void }): Promise<() => Promise<void>>;
};

const stale = 30_000;

async function acquire(path: string, onCompromised: (error: Error) => void, signal?: AbortSignal) {
  const deadline = Date.now() + stale;
  let retry = 0;
  let permissionRetries = 0;
  for (;;) {
    signal?.throwIfAborted();
    try {
      return await lock(path, { stale, onCompromised });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const retryable = code === "ELOCKED" || (code === "EPERM" && process.platform === "win32" && ++permissionRetries <= 5);
      const remaining = deadline - Date.now();
      if (!retryable || remaining <= 0) throw error;
      await delay(Math.min(remaining, Math.min(1_000, 10 * 2 ** retry++) * (1 + Math.random())), undefined, { signal });
    }
  }
}

export class FileAuthStorageBackend {
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  async withLockAsync<T>(
    fn: (current: string | undefined) => { result: T; next?: string } | Promise<{ result: T; next?: string }>,
    { signal }: AuthOperationOptions = {}
  ): Promise<T> {
    signal?.throwIfAborted();
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    try {
      await (await open(this.path, "wx", 0o600)).close();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }

    // Pi also resolves aliases before acquiring auth.json.lock. Replace the target so aliases still work.
    const path = await realpath(this.path);
    let compromised: Error | undefined;
    const release = await acquire(path, error => { compromised = error; }, signal);
    try {
      const check = () => {
        if (compromised) throw compromised;
        signal?.throwIfAborted();
      };
      check();
      const current = await stat(path);
      if (!current.isFile()) throw new Error("Auth store is not a file");
      const { result, next } = await fn(await readFile(path, "utf8"));
      check();
      if (next !== undefined) {
        const temporary = join(dirname(path), ".auth-" + randomUUID() + ".tmp");
        const file = await open(temporary, "wx", 0o600);
        try {
          try {
            await file.writeFile(next, "utf8");
            await file.chmod(current.mode & 0o777);
          } finally {
            await file.close();
          }
          check();
          await rename(temporary, path);
        } catch (error) {
          await unlink(temporary).catch(() => {});
          throw error;
        }
      }
      return result;
    } finally {
      await release().catch(() => {});
    }
  }
}
