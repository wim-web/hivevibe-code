import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { ChangesScope, GitCommitEntry, GitFileChange, GitPatch, GitReviewFile } from "./contract";
import {
  CheckoutChanged, GitCommandError, GitRepository, automaticComparisonRef, decodeGitText, diffOptions, displayRef,
  isStaged, isUntracked, isUnstaged, patchLimit, type RepositoryIdentity,
} from "./repository";

interface Target {
  before: string;
  after?: string;
  baseRef?: string;
  baseTip?: string;
}
class ComparisonUnavailable extends GitCommandError {}

function comparisonRevision(review: Target): string {
  return createHash("sha256").update(JSON.stringify([review.before, review.after, review.baseRef, review.baseTip])).digest("hex");
}

function comparisonChanged() {
  return new CheckoutChanged("The comparison branch changed. Refresh the changes and try again.");
}

async function emptyTree(repo: GitRepository, cwd: string): Promise<string> {
  return repo.line(["hash-object", "-t", "tree", "/dev/null"], { cwd, readOnly: true });
}

async function target(repo: GitRepository, identity: RepositoryIdentity, scope: ChangesScope): Promise<Target> {
  const cwd = identity.root;
  const opts = { cwd, readOnly: true };
  if (scope.kind === "commit") {
    const after = await repo.commit(scope.commit, cwd);
    if (!after) throw new ComparisonUnavailable("The selected commit is unavailable locally.");
    const object = await repo.run(["cat-file", "commit", after], { ...opts, maxBytes: 4096 });
    const parent = /^parent ([a-f0-9]+)$/.exec(object.stdout.toString("utf8").split("\n")[1] ?? "")?.[1];
    if (parent && !await repo.commit(parent, cwd)) {
      throw new ComparisonUnavailable(`Commit ${after.slice(0, 7)}’s first parent is unavailable locally.`);
    }
    return { before: parent ?? await emptyTree(repo, cwd), after };
  }
  if (scope.kind === "changes") {
    const remotes = await repo.remoteNames(cwd);
    const refs = await repo.refs(cwd, identity.branch, remotes);
    const baseRef = scope.baseRef ?? await automaticComparisonRef(repo, identity, refs, remotes);
    if (baseRef && (scope.baseRef || identity.head)) {
      const baseTip = refs.some((ref) => ref.id === baseRef) ? await repo.commit(baseRef, cwd) : undefined;
      const display = displayRef(baseRef);
      if (!baseTip) throw new ComparisonUnavailable(`The comparison branch ${display} is unavailable locally.`);
      if (!identity.head) throw new ComparisonUnavailable(`No common commit with ${display}.`);
      const before = await repo.line(["merge-base", baseTip, identity.head], { ...opts, accepted: [0, 1] });
      if (!before) {
        const shallow = await repo.line(["rev-parse", "--is-shallow-repository"], opts);
        throw new ComparisonUnavailable(`No common commit with ${display}.` + (shallow === "true" ? " This checkout has shallow history." : ""));
      }
      return { before, baseRef, baseTip };
    }
  }
  return { before: identity.head ?? await emptyTree(repo, cwd) };
}

async function verifyTarget(repo: GitRepository, identity: RepositoryIdentity, review?: Target) {
  await repo.verify(identity.revision);
  if (review?.baseRef && await repo.commit(review.baseRef, identity.root) !== review.baseTip) throw comparisonChanged();
}

function pathsFor(file?: Pick<GitFileChange, "path" | "originalPath">): string[] {
  return file ? file.originalPath ? [file.originalPath, file.path] : [file.path] : [];
}

function diffCommand(review: Target, format: string[], paths: string[] = []) {
  return ["diff", ...diffOptions, ...format, review.before, ...(review.after ? [review.after] : []), "--", ...paths];
}

function parseReviewFiles(output: string): GitReviewFile[] {
  const fields = output.split("\0");
  const files: GitReviewFile[] = [];
  for (let index = 0; index < fields.length - 1;) {
    const status = fields[index++]?.charAt(0) ?? "";
    const first = fields[index++];
    if (!status || !first) throw new GitCommandError("Invalid Git diff file listing.");
    if (/[RC]/.test(status)) {
      const path = fields[index++];
      if (!path) throw new GitCommandError("Invalid Git diff rename.");
      files.push({ id: path, path, originalPath: first, status });
    } else {
      files.push({ id: first, path: first, status });
    }
  }
  return files;
}

export function parseNumstat(output: string): Map<string, [number, number]> {
  const fields = output.split("\0");
  const counts = new Map<string, [number, number]>();
  for (let index = 0; index < fields.length - 1;) {
    const line = fields[index++];
    const columns = /^([^\t]+)\t([^\t]+)\t([\s\S]*)$/.exec(line ?? "");
    if (!columns) throw new GitCommandError("Invalid Git diff summary.");
    let path = columns[3];
    if (!path) {
      index += 1;
      path = fields[index++];
    }
    if (!path) throw new GitCommandError("Invalid Git diff summary path.");
    const [added, removed] = counts.get(path) ?? [0, 0];
    counts.set(path, [added + (Number(columns[1]) || 0), removed + (Number(columns[2]) || 0)]);
  }
  return counts;
}

async function collectFiles(repo: GitRepository, identity: RepositoryIdentity, review: Target): Promise<GitReviewFile[]> {
  const opts = { cwd: identity.root, readOnly: true };
  const summary = await repo.run(diffCommand(review, ["--name-status", "-z"]), opts);
  const files = parseReviewFiles(decodeGitText(summary.stdout));
  if (!review.after) {
    const { stdout } = await repo.run(["ls-files", "--others", "--exclude-standard", "-z"], opts);
    for (const path of decodeGitText(stdout).split("\0").filter(Boolean)) files.push({ id: path + "\0?", path, status: "?" });
  }
  return files;
}

const untrackedLimit = 64;
const untrackedDiff = ["diff", "--no-index", "--no-color", "--no-ext-diff", "--no-textconv"];

// Review totals include new files. Keep the index untouched and bound the work for generated trees.
async function untrackedLines(repo: GitRepository, cwd: string, files: GitReviewFile[]) {
  const candidates = files.filter(file => file.status === "?").slice(0, untrackedLimit);
  let remaining = 256 * 1024 * 1024;
  let total = 0;
  for (let start = 0; start < candidates.length; start += 4) {
    await Promise.all(candidates.slice(start, start + 4).map(async file => {
      const info = await lstat(join(cwd, file.path)).catch(() => undefined);
      if (!info || !(info.isFile() || info.isSymbolicLink()) || info.size > remaining) return;
      remaining -= info.size;
      const result = await repo.run([...untrackedDiff, "--numstat", "-z", "--", "/dev/null", "./" + file.path],
        { cwd, accepted: [0, 1], readOnly: true, maxBytes: 4096 }).catch(() => undefined);
      if (result) total += Number.parseInt(result.stdout.toString("utf8"), 10) || 0;
    }));
  }
  return total;
}

export async function readChanges(repo: GitRepository, identity: RepositoryIdentity, scope: ChangesScope, ignoreWhitespace = false) {
  const review = await target(repo, identity, scope);
  const opts = { cwd: identity.root, readOnly: true };
  const [allFiles, summary] = await Promise.all([
    collectFiles(repo, identity, review),
    repo.run(diffCommand(review, ["--numstat", "-z", ...(ignoreWhitespace ? ["--ignore-all-space"] : [])]), opts),
  ]);
  const counts = parseNumstat(decodeGitText(summary.stdout));
  const files = ignoreWhitespace ? allFiles.filter((file) => file.status === "?" || counts.has(file.path)) : allFiles;
  let insertions = await untrackedLines(repo, identity.root, files);
  let deletions = 0;
  for (const [added, removed] of counts.values()) {
    insertions += added;
    deletions += removed;
  }
  await verifyTarget(repo, identity, review);
  return { ...review, files, insertions, deletions, comparisonRevision: comparisonRevision(review) };
}

export async function readHistory(repo: GitRepository, identity: RepositoryIdentity, baseRef?: string): Promise<GitCommitEntry[]> {
  const head = identity.head;
  if (!head) return [];
  let review: Target | undefined;
  try {
    review = await target(repo, identity, { kind: "changes", baseRef });
  } catch (error) {
    if (!(error instanceof ComparisonUnavailable)) throw error;
  }
  const range = review && review.before !== head ? review.before + ".." + head : head;
  const { stdout } = await repo.run(["log", "-z", "--format=%H%x00%s", "--no-notes", "--no-show-signature", "--max-count=100", range, "--"], { cwd: identity.root, readOnly: true });
  const fields = stdout.toString("utf8").split("\0");
  const commits: GitCommitEntry[] = [];
  for (let index = 0; index < fields.length - 1; index += 2) {
    const id = fields[index];
    const subject = fields[index + 1];
    if (!id || subject === undefined) throw new GitCommandError("Invalid Git history.");
    commits.push({ id, subject: subject.slice(0, 300) });
  }
  await verifyTarget(repo, identity, review);
  return commits;
}

interface PatchRequest {
  scope: ChangesScope;
  comparisonRevision?: string;
  fileID?: string;
  stage?: "all" | "staged" | "unstaged";
  ignoreWhitespace?: boolean;
}

export async function readPatch(repo: GitRepository, identity: RepositoryIdentity, request: PatchRequest): Promise<GitPatch> {
  const review = await target(repo, identity, request.scope);
  if (request.comparisonRevision && request.comparisonRevision !== comparisonRevision(review)) throw comparisonChanged();
  const files = request.scope.kind === "uncommitted"
    ? (await repo.changes(identity.root)).filter((file) => request.stage === "staged" ? isStaged(file) : request.stage === "unstaged" ? isUnstaged(file) : true)
      .map((file) => ({ ...file, status: isUntracked(file) ? "?" : request.stage === "staged" ? file.indexStatus : file.worktreeStatus }))
    : await collectFiles(repo, identity, review);
  const selected = request.fileID === undefined ? undefined : files.find((file) => file.id === request.fileID);
  const opts = { cwd: identity.root, readOnly: true };
  if (request.fileID !== undefined && !selected) {
    await verifyTarget(repo, identity, review);
    return { text: "", truncated: false };
  }
  const format = ["--patch", ...(request.ignoreWhitespace ? ["--ignore-all-space"] : [])];
  const paths = pathsFor(selected);
  const tracked = selected?.status === "?" ? undefined : await repo.run(
    request.scope.kind === "uncommitted" && request.stage && request.stage !== "all"
      ? ["diff", ...diffOptions, ...format, ...(request.stage === "staged" ? ["--cached"] : []), "--", ...paths]
      : diffCommand(review, format, paths),
    { ...opts, maxBytes: patchLimit },
  );
  const chunks = tracked ? [tracked.stdout] : [];
  let size = tracked?.stdout.length ?? 0;
  let truncated = tracked?.truncated ?? false;
  const untracked = (selected ? [selected] : files).filter((file) => file.status === "?");
  for (const [index, file] of untracked.entries()) {
    if (index >= untrackedLimit || truncated || size >= patchLimit) {
      truncated = true;
      break;
    }
    const result = await repo.run([...untrackedDiff,
      ...format, "--", "/dev/null", "./" + file.path], { ...opts, accepted: [0, 1], maxBytes: patchLimit - size });
    if (result.status === 1 && !result.stdout.length) throw new GitCommandError(result.stderr || "The untracked file changed.");
    size += result.stdout.length;
    chunks.push(result.stdout);
    truncated ||= result.truncated;
  }
  await verifyTarget(repo, identity, review);
  return { text: Buffer.concat(chunks).toString("utf8"), truncated };
}
