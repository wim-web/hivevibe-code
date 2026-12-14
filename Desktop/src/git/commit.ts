import { constants } from "node:fs";
import { access, copyFile, lstat, mkdir, mkdtemp, open, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { GitFileChange } from "./contract";
import { CheckoutChanged, GitCommandError, GitRepository, diffOptions, isStaged, isUntracked, localPrefix, type RepositoryIdentity } from "./repository";

export interface GitCommitContext {
  patch: string;
  relatedSubjects: string;
}

type SelectedCommit = { selected: GitFileChange[]; paths: string[]; excluded: GitFileChange[] };
type GeneratedCommit = { tree: string; context: GitCommitContext };
const staleSelection = () => new GitCommandError("The selected changes changed. Review the changes and try again.");
const sorted = (set: Iterable<string>) => [...new Set(set)].sort();

function commitPaths(file: GitFileChange): string[] {
  return file.originalPath && (file.indexStatus === "R" || file.worktreeStatus === "R")
    ? [file.path, file.originalPath] : [file.path];
}

async function selection(repo: GitRepository, cwd: string, fileIDs: readonly string[]): Promise<SelectedCommit> {
  const ids = new Set(fileIDs);
  if (ids.size === 0) throw new GitCommandError("Choose at least one file to commit.");
  const files = await repo.changes(cwd);
  const selected = files.filter((file) => ids.has(file.id));
  if (selected.length !== ids.size) throw staleSelection();
  const paths = sorted(selected.flatMap(commitPaths));
  const pathSet = new Set(paths);
  const directories = new Set<string>();
  for (const path of paths) {
    let parent = dirname(path);
    while (parent !== "." && !directories.has(parent)) {
      directories.add(parent);
      parent = dirname(parent);
    }
  }
  const excluded = files.filter((file) => !ids.has(file.id));
  for (const path of excluded.flatMap(commitPaths)) {
    if (directories.has(path)) throw staleSelection();
    let ancestor = path;
    while (ancestor !== ".") {
      if (pathSet.has(ancestor)) throw staleSelection();
      ancestor = dirname(ancestor);
    }
  }
  return { selected, paths, excluded };
}

function pathspec(file: string): string[] {
  return ["--pathspec-from-file=" + file, "--pathspec-file-nul"];
}

async function savePaths(file: string, paths: readonly string[]) {
  await writeFile(file, paths.join("\0") + "\0", { mode: 0o600 });
}

async function selectedTree(repo: GitRepository, identity: RepositoryIdentity, paths: string[], scratch: string) {
  const index = join(scratch, "selected-index");
  const pathFile = join(scratch, "selected-paths");
  const options = { cwd: identity.root, index, readOnly: true };
  const gitConfig = ["-c", "core.splitIndex=false"];
  await savePaths(pathFile, paths);
  await repo.run([...gitConfig, "read-tree", identity.head ?? "--empty"], options);
  await repo.run([...gitConfig, "add", "--all", ...pathspec(pathFile)], options);
  const changed = await repo.line(["diff", "--cached", "--no-relative", "--ignore-submodules=none", "--name-only", "--no-renames", "-z", ...(identity.head ? [identity.head] : []), "--"], options);
  const current = changed.split("\0").filter(Boolean);
  const allowed = new Set(paths);
  if (!current.length || current.some((path) => !allowed.has(path))) throw staleSelection();
  const tree = await repo.line([...gitConfig, "write-tree"], options);
  return { tree, index };
}

async function contextForGeneration(repo: GitRepository, identity: RepositoryIdentity, fileIDs: string[]): Promise<GeneratedCommit> {
  await repo.verify(identity.revision);
  const selected = await selection(repo, identity.root, fileIDs);
  const scratch = await mkdtemp(join(tmpdir(), "hvc-commit-"));
  try {
    const { tree, index } = await selectedTree(repo, identity, selected.paths, scratch);
    const options = { cwd: identity.root, index, readOnly: true };
    const patch = await repo.run(["diff", "--cached", "--patch", ...diffOptions, "--submodule=short", ...(identity.head ? [identity.head] : []), "--"], { ...options, maxBytes: 12_288 });
    const relatedPaths: string[] = [];
    let pathBytes = 0;
    for (const path of selected.paths) {
      pathBytes += Buffer.byteLength(path) + 1;
      if (pathBytes > 65_536) break;
      relatedPaths.push(path);
    }
    const history = identity.head && relatedPaths.length
      ? await repo.run(["log", "-n", "20", "--no-merges", "--no-show-signature", "--format=%s", identity.head, "--", ...relatedPaths], { ...options, maxBytes: 4096 })
        .catch(() => undefined)
      : undefined;
    await repo.verify(identity.revision);
    let relatedSubjects = history?.stdout.toString("utf8") ?? "";
    if (history?.truncated) relatedSubjects = relatedSubjects.slice(0, Math.max(0, relatedSubjects.lastIndexOf("\n")));
    return {
      tree,
      context: {
        patch: patch.stdout.toString("utf8") + (patch.truncated ? "\n[Diff truncated]" : ""),
        relatedSubjects: relatedSubjects.trim(),
      },
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export function normalizedCommitMessage(raw: string): string {
  const [subject = "", ...rest] = raw.replace(/\r\n/g, "\n").trim().split("\n");
  const body = rest.join("\n").trim();
  return subject.trim() + (body ? "\n\n" + body : "");
}

// Git's reference-transaction hook sees the final tree and parents under Git's ref lock.
const hookDispatcher = [
  "#!/bin/sh",
  "set -eu",
  'export GIT_CONFIG_PARAMETERS="$HVC_ORIGINAL_GIT_PARAMETERS"',
  'name=${0##*/}',
  'original="$HVC_COMMIT_HOOKS/$name"',
  'if test "$name" = post-commit; then export GIT_INDEX_FILE="$HVC_INSTALL_INDEX"; fi',
  'if test "$name" = reference-transaction && test "$1" = prepared; then',
  '    updates=$(mktemp "$0.XXXXXX")',
  '    cat > "$updates"',
  '    while read -r old new ref; do',
  '        case "$new" in *[!0]*) ;; *) continue ;; esac',
  '        actual=$(/usr/bin/git symbolic-ref --quiet HEAD) || actual=HEAD',
  '        headers=$(/usr/bin/git --no-replace-objects cat-file commit "$new" | sed -n \'/^$/q; /^tree /p; /^parent /p\')',
  '        if test "$actual" != "$HVC_COMMIT_REF" || { test "$ref" != "$actual" && test "$ref" != HEAD; } ||',
  '           test "$headers" != "$HVC_COMMIT_HEADERS"; then',
  "            echo 'The selected changes or checkout changed. Review the changes and try again.' >&2",
  "            exit 1",
  "        fi",
  '    done < "$updates"',
  '    if test -x "$original"; then exec "$original" "$@" < "$updates"; fi',
  'elif test -x "$original"; then',
  '    exec "$original" "$@"',
  "fi",
].join("\n") + "\n";

async function addCommitGuard(repo: GitRepository, identity: RepositoryIdentity, tree: string, installIndex: string, scratch: string) {
  const cwd = identity.root;
  const original = await repo.line(["rev-parse", "--path-format=absolute", "--git-path", "hooks"], { cwd, readOnly: true });
  const hooks = join(scratch, "hooks");
  await mkdir(hooks, { mode: 0o700 });
  await writeFile(join(hooks, "reference-transaction"), hookDispatcher, { mode: 0o700, flag: "wx" });
  const names = await readdir(original).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
    throw error;
  });
  for (const name of names) {
    if (name === "reference-transaction") continue;
    if (await access(join(original, name), constants.X_OK).then(() => true, () => false)) {
      await symlink("reference-transaction", join(hooks, name));
    }
  }
  return {
    hooks,
    env: {
      HVC_COMMIT_HOOKS: original,
      HVC_INSTALL_INDEX: installIndex,
      HVC_COMMIT_HEADERS: "tree " + tree + (identity.head ? "\nparent " + identity.head : ""),
      HVC_COMMIT_REF: identity.branch ? localPrefix + identity.branch : "HEAD",
      HVC_ORIGINAL_GIT_PARAMETERS: repo.context.env?.GIT_CONFIG_PARAMETERS ?? process.env.GIT_CONFIG_PARAMETERS ?? "",
    },
  };
}

interface CommitOptions {
  generate?: (context: GitCommitContext) => Promise<string>;
  beforeCommit?(message: string): Promise<RepositoryIdentity | void>;
  onCommit?(): void;
  onOutput?(text: string): void;
}

export async function commitSelected(
  repo: GitRepository, initial: RepositoryIdentity, fileIDs: string[], message: string, options: CommitOptions = {},
): Promise<string> {
  let result = normalizedCommitMessage(message);
  let generated: GeneratedCommit | undefined;
  if (!result) {
    if (!options.generate) throw new GitCommandError("Enter a commit message or configure a writer model.");
    generated = await contextForGeneration(repo, initial, fileIDs);
    result = normalizedCommitMessage(await options.generate(generated.context));
    if (!result) throw new GitCommandError("The writer returned an empty commit message.");
  }
  await repo.verify(initial.revision);
  const identity = (await options.beforeCommit?.(result)) ?? initial;
  options.onCommit?.();
  const cwd = identity.root;
  const index = await repo.line(["rev-parse", "--path-format=absolute", "--git-path", "index"], { cwd, readOnly: true });
  const lockPath = index + ".lock";
  const lock = await open(lockPath, "wx").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") throw new GitCommandError("Git is editing the index. Try again when it finishes.");
    throw error;
  });
  const lockStat = await lock.stat({ bigint: true });
  const stillOwnsLock = async () => {
    const current = await lstat(lockPath, { bigint: true }).catch(() => undefined);
    return current?.ino === lockStat.ino && current.dev === lockStat.dev;
  };
  let scratch: string | undefined;
  try {
    await repo.verify(identity.revision);
    const selected = await selection(repo, cwd, fileIDs);
    scratch = await mkdtemp(join(dirname(index), "hvc-commit-"));
    const temporaryIndex = join(scratch, "install-index");
    await copyFile(index, temporaryIndex).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    const paths = join(scratch, "paths");
    const opts = { cwd, index: temporaryIndex };
    const args = ["commit", "--only", "--message", result, ...pathspec(paths)];
    if (generated) {
      const reviewed = await selectedTree(repo, identity, selected.paths, scratch);
      if (reviewed.tree !== generated.tree) throw staleSelection();
      await savePaths(paths, selected.paths);
      await repo.run(["reset", "--quiet", reviewed.tree, ...pathspec(paths)], opts);
      const commitIndex = join(scratch, "commit-index");
      await copyFile(temporaryIndex, commitIndex);
      const { hooks, env } = await addCommitGuard(repo, identity, reviewed.tree, temporaryIndex, scratch);
      await repo.verify(identity.revision);
      await repo.run(["-c", "core.hooksPath=" + hooks, ...args], { cwd, index: commitIndex, env, onOutput: options.onOutput });
    } else {
      const excluded = sorted(selected.excluded.filter(isStaged).flatMap(commitPaths));
      if (excluded.length) {
        await savePaths(paths, excluded);
        await repo.run(["reset", "--quiet", ...pathspec(paths)], opts);
      }
      const untracked = selected.selected.filter(isUntracked).map((file) => file.path);
      if (untracked.length) {
        await savePaths(paths, untracked);
        await repo.run(["add", "--intent-to-add", ...pathspec(paths)], opts);
      }
      await savePaths(paths, selected.paths);
      await repo.verify(identity.revision);
      await repo.run(args, { ...opts, onOutput: options.onOutput });
    }
    if (!(await stillOwnsLock())) throw new CheckoutChanged();
    await rename(temporaryIndex, index);
  } finally {
    await lock.close();
    if (await stillOwnsLock()) await rm(lockPath, { force: true });
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
  const sha = await repo.commit("HEAD", cwd);
  if (!sha) throw new CheckoutChanged();
  return sha;
}
