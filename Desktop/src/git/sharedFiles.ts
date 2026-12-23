import { spawn } from "node:child_process";
import { mkdir, readFile, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { decodeGitText, GitCommandError, type GitRepository } from "./repository";

/** What a new worktree got from the project folder. Paths are relative to it. */
export interface SharedFiles {
  failed: { path: string; errno: number }[];
  /** Lockfiles that differ between the two, so the dependencies next to them may not match the branch. */
  outdated: string[];
}

const lockfiles: Record<string, readonly string[]> = {
  node_modules: ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb"],
  vendor: ["composer.lock", "Gemfile.lock"],
  Pods: ["Podfile.lock"],
};

/** The checkout's changes and its ignored files, each named by the topmost folder that is one as a whole. */
async function readFiles(repo: GitRepository, cwd: string) {
  const { stdout } = await repo.run(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=normal", "--ignored=matching",
    "--ignore-submodules=none"], { cwd, readOnly: true });
  const files = { changed: [] as string[], untracked: [] as string[], ignored: [] as string[] };
  for (const record of decodeGitText(stdout).split("\0").filter(Boolean)) {
    const kind = record.startsWith("!! ") ? "ignored" : record.startsWith("?? ") ? "untracked" : "changed";
    files[kind].push(record.slice(3).replace(/\/$/, ""));
  }
  return files;
}

const covers = (paths: readonly string[], file: string) => paths.some(path => file === path || file.startsWith(path + "/"));

export async function ignoredPaths(repo: GitRepository, cwd: string): Promise<string[]> {
  return (await readFiles(repo, cwd)).ignored;
}

/** Whether the checkout has work that a worktree made from its commit goes without. */
export async function hasUncommittedFiles(repo: GitRepository, cwd: string): Promise<boolean> {
  const { changed, untracked } = await readFiles(repo, cwd);
  return changed.length > 0 || untracked.length > 0;
}

/** Whether a pending worktree has anything besides its commit and the files shared with it. */
export async function hasOtherFiles(repo: GitRepository, worktree: string, shared: readonly string[]): Promise<boolean> {
  const { changed, untracked, ignored } = await readFiles(repo, worktree);
  return changed.length > 0 || untracked.length > 0 || ignored.some(file => !covers(shared, file));
}

const stagingFolder = (worktree: string) => worktree + ".hvc-clone";
export const removeStaging = (worktree: string) => rm(stagingFolder(worktree), { recursive: true, force: true });

async function clone(program: string, folders: string[], paths: readonly string[], signal?: AbortSignal): Promise<SharedFiles["failed"]> {
  const child = spawn(program, folders, { stdio: ["pipe", "pipe", "pipe"], signal, killSignal: "SIGKILL" });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  // The exit status says why the program stopped reading.
  child.stdin.on("error", () => {});
  child.stdin.end(paths.map(path => path + "\0").join(""));
  const [status, output, error] = await Promise.all([closed, text(child.stdout), text(child.stderr)]);
  if (status !== 0) throw new GitCommandError(error.trim() || "Could not clone the project's files.");
  const fields = output.split("\0");
  return Array.from({ length: Math.floor(fields.length / 2) }, (_, index) =>
    ({ path: fields[index * 2]!, errno: Number(fields[index * 2 + 1]) }));
}

/**
 * Shares the project folder's ignored files with a new worktree, so its dependencies, settings and build output are there
 * from the start. They take no extra space until one side changes them, and a change never reaches the other.
 */
export async function shareIgnoredFiles(repo: GitRepository, program: string, project: string, worktree: string, paths: readonly string[],
  signal?: AbortSignal): Promise<SharedFiles> {
  if (!paths.length) return { failed: [], outdated: [] };
  await removeStaging(worktree);
  await mkdir(stagingFolder(worktree), { mode: 0o700 });
  let failed: SharedFiles["failed"];
  try {
    failed = await clone(program, [project, worktree, stagingFolder(worktree)], paths, signal);
  } finally {
    await removeStaging(worktree);
  }
  signal?.throwIfAborted();

  // The branch may not ignore all that the project folder does. There, a shared file would look like a change to commit.
  const { untracked, ignored } = await readFiles(repo, worktree);
  await Promise.all(paths.filter(path => untracked.some(file => covers([path], file)))
    .map(path => rm(join(worktree, path), { recursive: true, force: true })));

  const outdated: string[] = [];
  for (const path of paths.filter(path => ignored.includes(path))) {
    for (const name of lockfiles[basename(path)] ?? []) {
      const file = join(dirname(path), name);
      const [before, after] = await Promise.all([project, worktree].map(root => readFile(join(root, file)).catch(() => undefined)));
      if (before && after ? !before.equals(after) : before !== after) outdated.push(file);
    }
  }
  return { failed, outdated };
}
