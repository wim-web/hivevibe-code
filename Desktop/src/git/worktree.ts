import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { GitBranchRef, GitCheckout, PendingCheckout, WorkspaceSelection } from "./contract";
import { GitCommandError, GitRepository, displayRef, isGitHubRemote, localPrefix, primaryRemote, remotePrefix, safeSwitch, type GitContext } from "./repository";
import { hasOtherFiles, removeStaging } from "./sharedFiles";

const lockPrefix = "hvc preparing ";
const ownerFile = "hvc-owner";

export interface WorktreePlan {
  threadID: string;
  owner: string;
  targetPath?: string;
  checkout?: PendingCheckout;
  legacy?: boolean;
}

interface WorktreePreparation {
  signal?: AbortSignal;
  onTarget?(target: string): void | Promise<void>;
  onPinned?(checkout: PendingCheckout): void | Promise<void>;
  /** The checkout is complete, but no other thread can use it yet. */
  onCreated?(repo: GitRepository, root: string, path: string): Promise<void>;
}

export function defaultWorktreeBranch(threadID: string): string {
  return "thread-" + threadID.slice(0, 8).toLowerCase();
}

// Adapted from T3 Code v0.1.12, apps/web/src/components/BranchToolbar.logic.ts.
export function defaultWorktreeBase(refs: readonly GitBranchRef[]): string | undefined {
  return (refs.find((ref) => ref.isDefault) ?? refs.find((ref) => ref.current))?.id;
}

export async function validateBranch(repo: GitRepository, name: string, cwd: string): Promise<void> {
  if (!name || name.startsWith("-") || name.includes("\0")) throw new GitCommandError("Enter a valid branch name.");
  const checked = await repo.line(["check-ref-format", "--branch", name], { cwd, accepted: [0, 128], readOnly: true });
  if (checked !== name) throw new GitCommandError("Enter a valid branch name.");
}

function pathComponent(id: string): string {
  if (!/^[a-z0-9_-]{1,256}$/i.test(id)) throw new GitCommandError("Invalid project or thread ID.");
  return /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id) ? id.toUpperCase() : id;
}

async function existingEntry(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function isCanonicalTarget(path: string): Promise<boolean> {
  if (!isAbsolute(path) || resolve(path) !== path || path === dirname(path)) return false;
  let ancestor = path;
  while (!(await existingEntry(ancestor))) ancestor = dirname(ancestor);
  return await realpath(ancestor) === ancestor;
}

async function worktreePath(context: GitContext, threadID: string): Promise<string> {
  const requested = /^~[\/\\]/.test(context.worktreesRoot)
    ? join(context.env?.HOME ?? process.env.HOME ?? "", context.worktreesRoot.slice(2))
    : context.worktreesRoot === "~" ? context.env?.HOME ?? process.env.HOME ?? "" : context.worktreesRoot;
  if (!isAbsolute(requested) || resolve(requested) === dirname(resolve(requested))) {
    throw new GitCommandError("Choose an absolute folder path below / in Settings → Worktrees.");
  }
  await mkdir(resolve(requested), { recursive: true, mode: 0o700 });
  const root = await realpath(resolve(requested));
  if (root === dirname(root)) throw new GitCommandError("Choose a worktree location below /.");
  const parent = join(root, pathComponent(context.projectID));
  const target = join(parent, pathComponent(threadID));
  if (!(await isCanonicalTarget(parent))) throw new GitCommandError("The project’s worktree folder must be inside the worktree location.");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  if (!(await isCanonicalTarget(parent))) throw new GitCommandError("The project’s worktree folder moved.");
  return target;
}

function remoteBranch(ref: string, remotes: readonly string[]): { remote: string; branch: string } | undefined {
  if (!ref.startsWith(remotePrefix)) return undefined;
  const name = displayRef(ref);
  const remote = [...remotes].sort((a, b) => b.length - a.length).find((item) => name.startsWith(item + "/"));
  return remote ? { remote, branch: name.slice(remote.length + 1) } : undefined;
}

async function fetchBase(repo: GitRepository, root: string, base: string, signal?: AbortSignal): Promise<string | undefined> {
  if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)) return undefined;
  const remotes = await repo.remoteNames(root);
  let source = remoteBranch(base, remotes);
  if (!source && !base.startsWith(remotePrefix)) {
    const ref = localPrefix + displayRef(base);
    const output = await repo.line(["for-each-ref", "--format=%(refname)%00%(upstream:remotename)%00%(upstream:remoteref)", ref], { cwd: root, readOnly: true });
    const row = output.split("\n").map((line) => line.split("\0")).find(([id]) => id === ref);
    const remote = row?.[1];
    const tracking = row?.[2];
    source = remote && remotes.includes(remote) && tracking?.startsWith(localPrefix)
      ? { remote, branch: displayRef(tracking) }
      : (!row && !base.startsWith(localPrefix) ? remoteBranch(remotePrefix + base, remotes) : undefined)
        ?? { remote: "origin", branch: displayRef(ref) };
  }
  if (!source || !remotes.includes(source.remote) || source.branch === "HEAD" || source.branch.startsWith("-")) return undefined;
  const ref = localPrefix + source.branch;
  if ((await repo.run(["check-ref-format", ref], { cwd: root, accepted: [0, 1], readOnly: true })).status !== 0) return undefined;
  const tracking = remotePrefix + source.remote + "/" + source.branch;
  const result = await repo.run(["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--", source.remote, `+${ref}:${tracking}`], {
    cwd: root, accepted: [0, 128], signal,
  });
  if (result.status === 0) return tracking;
  if (result.stderr.split("\n").includes("fatal: couldn't find remote ref " + ref)) return undefined;
  throw new GitCommandError(result.stderr || "Git fetch failed.");
}

function validateCheckout(checkout: PendingCheckout): void {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(checkout.head) || !/^[a-z0-9_-]{1,256}$/i.test(checkout.owner)) {
    throw new GitCommandError("Invalid saved worktree.");
  }
}

const lockReason = (checkout: PendingCheckout) => lockPrefix + checkout.owner;
const ownerReceipt = (checkout: PendingCheckout) => checkout.owner + "\n" + checkout.head + "\n";

async function ownsBranch(repo: GitRepository, root: string, checkout: PendingCheckout): Promise<boolean> {
  const ref = localPrefix + checkout.branch;
  if (await repo.commit(ref, root) !== checkout.head) return false;
  const entry = await repo.line(["reflog", "show", "-1", "--format=%H%x00%gs", ref, "--"], { cwd: root, readOnly: true });
  return entry === checkout.head + "\0" + lockReason(checkout);
}

async function checkoutAdmin(repo: GitRepository, root: string, target: string): Promise<string> {
  if (await repo.commonDirectory(root) !== await repo.commonDirectory(target)) {
    throw new GitCommandError("The worktree directory changed.");
  }
  return await repo.line(["rev-parse", "--absolute-git-dir"], { cwd: target, readOnly: true });
}

async function ownsCheckout(repo: GitRepository, root: string, current: GitCheckout, checkout: PendingCheckout): Promise<boolean> {
  if (current.head !== checkout.head || (current.branch !== undefined && current.branch !== checkout.branch)
      || (current.lockReason !== undefined && current.lockReason !== lockReason(checkout))) return false;
  const admin = await checkoutAdmin(repo, root, checkout.path);
  if (current.lockReason === lockReason(checkout)) return true;
  let file;
  try {
    file = await open(join(admin, ownerFile), constants.O_RDONLY | constants.O_NOFOLLOW);
    const bytes = Buffer.alloc(512);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    return bytes.subarray(0, bytesRead).toString("utf8") === ownerReceipt(checkout);
  } catch (error) {
    if (["ENOENT", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  } finally {
    await file?.close();
  }
}

async function saveReceipt(repo: GitRepository, root: string, checkout: PendingCheckout): Promise<void> {
  const admin = await checkoutAdmin(repo, root, checkout.path);
  const temporaryReceipt = join(admin, ownerFile + "-" + randomUUID());
  try {
    await writeFile(temporaryReceipt, ownerReceipt(checkout), { flag: "wx", mode: 0o600 });
    await rename(temporaryReceipt, join(admin, ownerFile));
  } finally {
    await rm(temporaryReceipt, { force: true });
  }
}

async function hasPendingFiles(repo: GitRepository, { path: target, shared }: PendingCheckout): Promise<boolean> {
  if (shared) return hasOtherFiles(repo, target, shared);
  const result = await repo.run(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored", "--ignore-submodules=none"],
    { cwd: target, maxBytes: 1, readOnly: true });
  return result.stdout.length > 0 || result.truncated;
}

export async function recordBranchBase(repo: GitRepository, root: string, branch: string, base: string): Promise<void> {
  const ref = await repo.line(["rev-parse", "--symbolic-full-name", "--verify", "--end-of-options", base], { cwd: root, accepted: [0, 128], readOnly: true });
  const remotes = await repo.remoteNames(root);
  const remote = remoteBranch(ref, remotes);
  const name = remote?.branch ?? (ref.startsWith(localPrefix) ? displayRef(ref) : undefined);
  if (!name) return;
  await repo.run(["config", "--", `branch.${branch}.t3-merge-base`, name], { cwd: root });
  if (remote) await repo.run(["config", "--", `branch.${branch}.t3-merge-base-ref`, ref], { cwd: root });
  const primary = primaryRemote(remotes);
  if (primary) {
    const url = await repo.line(["remote", "get-url", "--", primary], { cwd: root, readOnly: true });
    if (isGitHubRemote(url)) {
      await repo.run(["config", "--", `branch.${branch}.gh-merge-base`, name], { cwd: root });
    }
  }
}

export async function prepareWorktree(context: GitContext, plan: WorktreePlan, options: WorktreePreparation = {}): Promise<WorkspaceSelection> {
  const repo = new GitRepository({ ...context, cwd: context.projectPath });
  const { signal } = options;
  signal?.throwIfAborted();
  const root = await repo.root();
  if (!root) return { location: { project: {} } };

  let checkout = plan.checkout;
  const selectedBase = context.baseRef || checkout?.base;
  if (!checkout) {
    const branch = context.worktreeBranch || defaultWorktreeBranch(plan.threadID);
    await validateBranch(repo, branch, root);
    if (await repo.commit(localPrefix + branch, root)) throw new GitCommandError(`Branch ${branch} already exists.`);
    const current = await repo.branch(root);
    const refs = await repo.refs(root, current);
    const base = selectedBase ?? defaultWorktreeBase(refs);
    if (!base) {
      if (!await repo.commit("HEAD", root)) throw new GitCommandError("This repository has no commits yet. Make the first commit and retry, or work locally.");
      throw new GitCommandError("Choose a base branch in Thread workspace.");
    }
    const path = plan.targetPath ?? await worktreePath(context, plan.threadID);
    if (!(await isCanonicalTarget(path))) throw new GitCommandError("The worktree directory changed.");
    signal?.throwIfAborted();
    await options.onTarget?.(path);
    const fromRemote = context.startFromRemote ?? context.defaultStartFromRemote ?? true;
    const startRef = (fromRemote ? await fetchBase(repo, root, base, signal) : undefined) ?? base;
    const head = await repo.commit(startRef, root);
    if (!head) throw new GitCommandError(`The base branch ${displayRef(base)} is unavailable.`);
    checkout = { path, branch, head, owner: plan.owner, base: startRef };
    validateCheckout(checkout);
    signal?.throwIfAborted();
    await options.onPinned?.(checkout);
  }

  validateCheckout(checkout);
  if (checkout.owner !== plan.owner || !(await isCanonicalTarget(checkout.path))) {
    throw new GitCommandError("The worktree directory changed.");
  }
  const { path, branch, head } = checkout;
  await validateBranch(repo, branch, root);
  const current = (await repo.checkouts(root)).find((item) => item.path === path);
  const hasBranch = await repo.commit(localPrefix + branch, root);
  const legacyMatch = plan.legacy && current?.branch === branch && current.head === head;
  if (hasBranch && !legacyMatch && !(await ownsBranch(repo, root, checkout))) {
    throw new GitCommandError(`Branch ${branch} already exists.`);
  }
  signal?.throwIfAborted();
  if (current) {
    if (!(await ownsCheckout(repo, root, current, checkout))) throw new GitCommandError("The worktree directory changed.");
    if (await hasPendingFiles(repo, checkout)) throw new GitCommandError("The pending worktree contains changes.");
  } else {
    if (await existingEntry(path)) throw new GitCommandError("The worktree location already exists.");
    await repo.run(["worktree", "add", "--detach", "--lock", "--reason", lockReason(checkout), "--", path, head], { cwd: root });
  }
  signal?.throwIfAborted();
  const hasLock = !current || current.lockReason === lockReason(checkout);
  if (hasLock) await saveReceipt(repo, root, checkout);
  signal?.throwIfAborted();
  if (!hasBranch) {
    await repo.run(["update-ref", "--create-reflog", "-m", lockReason(checkout), localPrefix + branch, head, "0".repeat(head.length)], { cwd: root });
  }
  signal?.throwIfAborted();
  if (current?.branch !== branch) await repo.run([...safeSwitch, "--", branch], { cwd: path });
  const resolved = (await repo.checkouts(root)).find((item) => item.path === path);
  if (!resolved || resolved.branch !== branch || resolved.head !== head || !(await ownsCheckout(repo, root, resolved, checkout))) {
    throw new GitCommandError("The worktree directory changed.");
  }
  await options.onCreated?.(repo, root, path);
  if (hasLock) await repo.run(["worktree", "unlock", "--", path], { cwd: root });
  if (checkout.base) await recordBranchBase(repo, root, branch, checkout.base).catch(() => {});
  signal?.throwIfAborted();
  return { location: { worktree: { path, base: selectedBase ?? checkout.base } } };
}

export async function discardPendingCheckout(context: GitContext, checkout: PendingCheckout, attached = false): Promise<void> {
  validateCheckout(checkout);
  const repo = new GitRepository({ ...context, cwd: context.projectPath });
  const root = await repo.root();
  if (!root || !(await isCanonicalTarget(checkout.path))) return;
  await validateBranch(repo, checkout.branch, root);
  const { path, branch, head } = checkout;
  if (checkout.shared) await removeStaging(path);
  const current = (await repo.checkouts(root)).find((item) => item.path === path);
  if (current) {
    if ((attached && current.branch !== branch) || !(await ownsCheckout(repo, root, current, checkout))) return;
    if ((current.branch && !(await ownsBranch(repo, root, checkout))) || await hasPendingFiles(repo, checkout)) return;
    const locked = current.lockReason === lockReason(checkout);
    if (locked) await repo.run(["worktree", "unlock", "--", path], { cwd: root });
    await repo.run(["worktree", "remove", "--", path], { cwd: root });
  }
  if (await ownsBranch(repo, root, checkout) && !(await repo.checkouts(root)).some((item) => item.branch === branch)) {
    await repo.run(["update-ref", "-d", localPrefix + branch, head], { cwd: root });
    await repo.run(["config", "--remove-section", "--", "branch." + branch], { cwd: root, accepted: [0, 128] });
  }
}
