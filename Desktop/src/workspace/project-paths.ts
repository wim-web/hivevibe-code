import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export function projectHome(env: NodeJS.ProcessEnv): string {
  return env.HOME && isAbsolute(env.HOME) ? env.HOME : homedir();
}

export function expandProjectPath(path: string, home: string): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return join(home, path.slice(2));
  return resolve(home, path);
}

export function projectFolder(path: string): { id: string; path: string } {
  if (isAbsolute(path) && !path.includes("\0")) {
    try {
      const canonical = realpathSync(path);
      const info = statSync(canonical, { bigint: true });
      if (info.isDirectory()) return { id: `${info.dev}:${info.ino}`, path: canonical };
    } catch {}
  }
  throw new Error("Choose an existing folder.");
}

export function folderID(path: string): string | undefined {
  try { return projectFolder(path).id; } catch { return undefined; }
}
