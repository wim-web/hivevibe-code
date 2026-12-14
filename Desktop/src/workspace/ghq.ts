import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import type { GhqCatalog, GhqRepository } from "./project-contract";
import type { GhqRemote } from "./project-search";
import { projectHome } from "./project-paths";

const maximumOutput = 8 * 1024 * 1024;
const gitLocationKeys = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_PREFIX", "GIT_INDEX_FILE"];
export const ghqUnavailable = "ghq was not found. Install ghq, or choose a folder with Browse.";

function executable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function ghqExecutable(env: NodeJS.ProcessEnv): string | undefined {
  if (env.HVC_TEST_GHQ && isAbsolute(env.HVC_TEST_GHQ)) return env.HVC_TEST_GHQ;
  return (env.PATH ?? "").split(":").filter(isAbsolute).map((folder) => join(folder, "ghq")).find(executable);
}

function lines(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function errorOutput(bytes: Buffer): string {
  return lines(bytes.toString("utf8")).slice(-4).join("\n")
    .replace(/((?:https?|ssh|git):\/\/)[^/\s]*@/gi, "$1")
    .replace(/((?:https?|ssh|git):\/\/[^?\s]+)\?[^\s'"]+/gi, "$1");
}

function runGhq(
  binary: string, args: string[], inherited: NodeJS.ProcessEnv, signal?: AbortSignal, timeout?: number,
): Promise<string> {
  signal?.throwIfAborted();
  const env: NodeJS.ProcessEnv = {
    ...inherited, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", SSH_ASKPASS_REQUIRE: "never",
  };
  for (const key of gitLocationKeys) delete env[key];
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { env, cwd: projectHome(env), detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const output: Buffer[] = [];
    let outputSize = 0;
    let errors: Buffer = Buffer.alloc(0);
    let failure: unknown;
    let terminate: NodeJS.Timeout | undefined;
    const kill = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      try { process.kill(-child.pid, signal); } catch {}
    };
    const stop = (error: unknown) => {
      if (failure !== undefined) return;
      failure = error;
      kill("SIGTERM");
      terminate = setTimeout(() => kill("SIGKILL"), 5000);
      terminate.unref();
    };
    const abort = () => stop(signal?.reason ?? new Error("Clone cancelled."));
    const timer = timeout === undefined ? undefined
      : setTimeout(() => stop(new Error(`ghq ${args[0]} timed out.`)), timeout);
    timer?.unref();
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    child.stdout.on("data", (chunk: Buffer) => {
      outputSize += chunk.length;
      if (outputSize <= maximumOutput) output.push(chunk);
      else stop(new Error("ghq output exceeded its size limit."));
    });
    child.stderr.on("data", (chunk: Buffer) => {
      errors = Buffer.concat([errors, chunk]).subarray(-16_384);
    });
    child.once("error", (error) => { failure ??= error; });
    child.once("close", (status) => {
      if (timer) clearTimeout(timer);
      if (terminate) clearTimeout(terminate);
      signal?.removeEventListener("abort", abort);
      if (failure !== undefined) reject(failure);
      else if (status !== 0) reject(new Error(errorOutput(errors) || `ghq ${args[0]} failed with status ${status}.`));
      else resolve(Buffer.concat(output).toString("utf8"));
    });
  });
}

function pathIsAbsolute(path: string): boolean {
  return isAbsolute(path) && !path.includes("\0");
}

function catalogFromPaths(root: string, all: string[], paths: string[]): GhqCatalog {
  const roots = [root, ...all].filter(pathIsAbsolute).map((path) => path.replace(/\/+$/, ""))
    .sort((a, b) => b.length - a.length);
  const repositories: GhqRepository[] = [...new Set(paths)].filter(pathIsAbsolute).map((path) => {
    const owner = roots.find((root) => path.startsWith(root + "/"));
    const relativePath = owner === undefined ? path : path.slice(owner.length + 1);
    const slash = relativePath.lastIndexOf("/");
    return {
      id: createHash("sha256").update(path).digest("hex"), path, relativePath,
      name: basename(relativePath), location: slash < 0 ? "" : relativePath.slice(0, slash), registered: false,
    };
  });
  repositories.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase())
    || a.relativePath.localeCompare(b.relativePath));
  return { root, repositories };
}

export function ghqRepository(catalog: GhqCatalog | undefined, remote: GhqRemote): GhqRepository | undefined {
  return catalog?.repositories.find(({ relativePath }) => relativePath.toLowerCase() === remote.relativePath.toLowerCase());
}

export function createGhq(env: NodeJS.ProcessEnv) {
  async function catalog(binary: string, signal?: AbortSignal): Promise<GhqCatalog> {
    const group = new AbortController();
    const working = signal ? AbortSignal.any([signal, group.signal]) : group.signal;
    try {
      const [primary, roots, paths] = await Promise.all([
        runGhq(binary, ["root"], env, working, 20_000),
        runGhq(binary, ["root", "--all"], env, working, 20_000),
        runGhq(binary, ["list", "--full-path"], env, working, 60_000),
      ]);
      const root = lines(primary)[0];
      if (!root || !pathIsAbsolute(root)) throw new Error("ghq root printed no folder.");
      return catalogFromPaths(root, lines(roots), lines(paths));
    } finally {
      group.abort();
    }
  }

  return {
    async list(): Promise<GhqCatalog | undefined> {
      const binary = ghqExecutable(env);
      return binary ? catalog(binary) : undefined;
    },
    async get(remote: GhqRemote, signal: AbortSignal): Promise<GhqRepository> {
      const binary = ghqExecutable(env);
      if (!binary) throw new Error(ghqUnavailable);
      const before = await catalog(binary, signal);
      const existing = ghqRepository(before, remote);
      if (existing) return existing;
      await runGhq(binary, ["get", remote.argument], env, signal);
      const after = await catalog(binary, signal);
      const paths = new Set(before.repositories.map(({ path }) => path));
      const added = after.repositories.filter((repository) => !paths.has(repository.path));
      const cloned = ghqRepository(after, remote) ?? (added.length === 1 ? added[0] : undefined);
      if (!cloned) throw new Error(`ghq get finished, but ghq list does not show ${remote.relativePath}.`);
      return cloned;
    },
  };
}
