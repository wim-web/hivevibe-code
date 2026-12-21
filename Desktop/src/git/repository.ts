import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import type { GitBranchRef, GitCheckout, GitFileChange, WorkspaceMode } from "./contract";

export interface GitContext {
  cwd: string;
  projectPath: string;
  projectID: string;
  worktreesRoot: string;
  env?: NodeJS.ProcessEnv;
  workspaceMode?: WorkspaceMode;
  worktreeBranch?: string;
  /** Whether the new worktree shares the project folder's ignored files. */
  cow?: boolean;
  baseRef?: string;
  startFromRemote?: boolean;
  defaultStartFromRemote?: boolean;
  previousWorktree?: string;
  canChangeWorkspace?: boolean;
  canGenerateCommit?: boolean;
  blockedReason?: string;
  protectedCheckouts?: readonly string[];
}

export const safeSwitch = ["switch", "--no-guess", "--no-overwrite-ignore", "--no-recurse-submodules"];
export const localPrefix = "refs/heads/";
export const remotePrefix = "refs/remotes/";
export const diffOptions = ["--no-color", "--no-ext-diff", "--no-textconv", "--no-relative", "--find-renames", "--ignore-submodules=none"];
export const patchLimit = 256 * 1024;

export interface GitCapture {
  stdout: Buffer;
  stderr: string;
  status: number;
  truncated: boolean;
}

interface GitOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  index?: string;
  accepted?: readonly number[];
  maxBytes?: number;
  signal?: AbortSignal;
  readOnly?: boolean;
  onOutput?: (text: string) => void;
}

export class GitCommandError extends Error {}
export class CheckoutChanged extends Error {
  constructor(message = "The checkout changed. Refresh the changes and try again.") {
    super(message);
  }
}

const locationKeys = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_PREFIX", "GIT_INDEX_FILE", "GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS"];

export function redactGitOutput(value: string): string {
  return value.replace(/((?:https?|ssh):\/\/)[^\/\s]+@/gi, "$1").trim();
}

export class GitRepository {
  constructor(readonly context: GitContext) {}

  async run(args: readonly string[], options: GitOptions = {}): Promise<GitCapture> {
    const cwd = options.cwd ?? this.context.cwd;
    const network = args[0] === "fetch" || args[0] === "push" || args[0] === "pull";
    const env: NodeJS.ProcessEnv = { ...process.env, ...this.context.env };
    for (const key of locationKeys) delete env[key];
    Object.assign(env, {
      LC_ALL: "C",
      GIT_TERMINAL_PROMPT: "0",
      GIT_NO_LAZY_FETCH: "1",
      GIT_OPTIONAL_LOCKS: "0",
    });
    if (options.readOnly) env.GIT_ALLOW_PROTOCOL = "";
    if (network) {
      env.GIT_ASKPASS = "";
      env.SSH_ASKPASS_REQUIRE = "never";
      env.GCM_INTERACTIVE = "never";
    }
    if (options.index) env.GIT_INDEX_FILE = options.index;
    Object.assign(env, options.env);
    options.signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const child = spawn("/usr/bin/git", ["--no-pager", "--literal-pathspecs", ...args], {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: network,
      });
      const chunks: Buffer[] = [];
      const errors: Buffer[] = [];
      const limit = options.maxBytes ?? 32 * 1024 * 1024;
      let size = 0;
      let errorSize = 0;
      let truncated = false;
      let timedOut = false;
      const stop = () => {
        if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
        try {
          process.kill(network ? -child.pid : child.pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL");
        }
      };
      const timer = setTimeout(() => { timedOut = true; stop(); }, network ? 300_000 : 120_000);
      timer.unref();
      options.signal?.addEventListener("abort", stop, { once: true });
      if (options.signal?.aborted) stop();
      const cleanup = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", stop);
      };
      child.stdout.on("data", (chunk: Buffer) => {
        options.onOutput?.(chunk.toString("utf8"));
        const remaining = limit - size;
        if (remaining < chunk.length) truncated = true;
        if (remaining > 0) {
          const retained = chunk.subarray(0, remaining);
          chunks.push(retained);
          size += retained.length;
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        options.onOutput?.(chunk.toString("utf8"));
        if (errorSize < 65_536) {
          const retained = chunk.subarray(0, 65_536 - errorSize);
          errors.push(retained);
          errorSize += retained.length;
        }
      });
      child.once("error", (error) => { cleanup(); reject(error); });
      child.once("close", (status) => {
        cleanup();
        const stderr = redactGitOutput(Buffer.concat(errors).toString("utf8"));
        if (options.signal?.aborted) reject(options.signal.reason);
        else if (timedOut) reject(new GitCommandError("Git operation timed out."));
        else if (status === null || !(options.accepted ?? [0]).includes(status)) {
          reject(new GitCommandError(stderr || `Git operation failed (${status ?? "interrupted"}).`));
        } else if (truncated && options.maxBytes === undefined) {
          reject(new GitCommandError("Git returned more data than can be displayed."));
        } else resolve({ stdout: Buffer.concat(chunks), stderr, status, truncated });
      });
    });
  }

  async line(args: readonly string[], options?: GitOptions): Promise<string> {
    const capture = await this.run(args, options);
    return decodeGitText(capture.stdout).replace(/\n$/, "");
  }

  async root(): Promise<string | undefined> {
    const result = await this.run(["rev-parse", "--show-toplevel"], { accepted: [0, 128] });
    if (result.status === 0) return realpath(decodeGitText(result.stdout).replace(/\n$/, ""));
    if (result.stderr.includes("not a git repository") || result.stderr.includes("must be run in a work tree")) return undefined;
    throw new GitCommandError(result.stderr);
  }

  async commit(ref: string, cwd = this.context.cwd): Promise<string | undefined> {
    const result = await this.line(["rev-parse", "--verify", "--quiet", "--end-of-options", ref + "^{commit}"], { cwd, accepted: [0, 1], readOnly: true });
    return result || undefined;
  }

  async branch(cwd = this.context.cwd): Promise<string | undefined> {
    const ref = await this.line(["symbolic-ref", "--quiet", "HEAD"], { cwd, accepted: [0, 1], readOnly: true });
    return ref.startsWith(localPrefix) ? ref.slice(localPrefix.length) : undefined;
  }

  async config(key: string, cwd = this.context.cwd): Promise<string | undefined> {
    const value = await this.line(["config", "--get", "--", key], { cwd, accepted: [0, 1], readOnly: true });
    return value.trim() || undefined;
  }

  async remoteNames(cwd = this.context.cwd): Promise<string[]> {
    return (await this.line(["remote"], { cwd, readOnly: true })).split("\n").filter(Boolean);
  }

  async checkouts(cwd = this.context.cwd): Promise<GitCheckout[]> {
    const { stdout } = await this.run(["worktree", "list", "--porcelain", "-z"], { cwd, readOnly: true });
    return Promise.all(decodeGitText(stdout).split("\0\0").filter(Boolean).map(async (record) => {
      const fields = record.split("\0");
      const path = fields[0]?.slice("worktree ".length);
      if (!fields[0]?.startsWith("worktree ") || !path) throw new GitCommandError("Invalid Git worktree listing.");
      const lock = fields.find((field) => field === "locked" || field.startsWith("locked "));
      return {
        path: await realpath(path).catch(() => path),
        branch: fields.find((field) => field.startsWith("branch " + localPrefix))?.slice(7 + localPrefix.length),
        head: fields.find((field) => field.startsWith("HEAD "))?.slice(5),
        lockReason: lock?.slice(7),
        unavailable: fields.some((field) => field === "bare" || field.startsWith("prunable")),
      };
    }));
  }

  async refs(cwd: string, branch?: string, remotes?: string[], checkouts?: GitCheckout[]): Promise<GitBranchRef[]> {
    const output = await this.line(["for-each-ref", "--format=%(refname)%00%(symref)%00%(upstream)", localPrefix, remotePrefix], { cwd, readOnly: true });
    const rows = output.split("\n").filter(Boolean).map((row) => row.split("\0"));
    const primary = primaryRemote(remotes ?? await this.remoteNames(cwd));
    const remoteHead = rows.find(([id]) => id === remotePrefix + primary + "/HEAD")?.[1];
    const defaultRef = rows.find(([id, target]) => id === remoteHead && !target)?.[0];
    const defaultName = defaultRef?.slice(remotePrefix.length + (primary?.length ?? 0) + 1);
    return rows.flatMap(([id, target, upstream]) => {
      if (!id || (target && id.startsWith(remotePrefix))) return [];
      const isRemote = id.startsWith(remotePrefix);
      const name = displayRef(id);
      return [{
        id, name, upstream: upstream || undefined, isRemote,
        isDefault: id === defaultRef || (!isRemote && name === defaultName),
        current: !isRemote && name === branch,
        worktreePath: isRemote ? undefined : checkouts?.find((checkout) => checkout.branch === name && !checkout.unavailable)?.path,
      }];
    });
  }

  async changes(cwd: string): Promise<GitFileChange[]> {
    const { stdout } = await this.run(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--renames", "--ignore-submodules=none"], { cwd, readOnly: true });
    return parseStatus(decodeGitText(stdout));
  }

  async identity(): Promise<CheckoutIdentity> {
    const root = await this.root();
    const cwd = await realpath(this.context.cwd);
    const [directory, branch, head, admin] = await Promise.all([
      stat(root ?? cwd, { bigint: true }),
      root && this.branch(root),
      root && this.commit("HEAD", root),
      root && this.line(["rev-parse", "--absolute-git-dir"], { cwd: root, readOnly: true }),
    ]);
    const gitDir = admin ? await stat(admin, { bigint: true }) : undefined;
    const revision = createHash("sha256").update(JSON.stringify([
      root ?? cwd, String(directory.dev), String(directory.ino),
      gitDir && String(gitDir.dev), gitDir && String(gitDir.ino), branch, head,
    ])).digest("hex");
    return { root, branch, head, revision };
  }

  async verify(revision: string): Promise<RepositoryIdentity> {
    const identity = await this.identity();
    if (!identity.root || identity.revision !== revision) throw new CheckoutChanged();
    return { ...identity, root: identity.root };
  }

  async commonDirectory(cwd = this.context.cwd): Promise<string> {
    return realpath(await this.line(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, readOnly: true }));
  }
}

export interface CheckoutIdentity {
  root?: string;
  branch?: string;
  head?: string;
  revision: string;
}
export type RepositoryIdentity = CheckoutIdentity & { root: string };

export function decodeGitText(bytes: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new GitCommandError("Git returned a path or ref that is not valid UTF-8.");
  }
}

export function displayRef(id: string): string {
  return id.replace(/^refs\/(?:heads|remotes)\//, "");
}

export function primaryRemote(remotes: readonly string[]): string | undefined {
  return remotes.includes("origin") ? "origin" : remotes[0];
}

export function isGitHubRemote(value: string): boolean {
  return /^(?:(?:ssh|git|https?):\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/|(?:[^@/:]+@)?github\.com:)[^/]+\/[^/]+\/?$/i.test(value);
}

export function isUntracked(file: GitFileChange): boolean {
  return file.indexStatus === "?" && file.worktreeStatus === "?";
}

export function isStaged(file: GitFileChange): boolean {
  return ![" ", "?", "!"].includes(file.indexStatus);
}

export function isUnstaged(file: GitFileChange): boolean {
  return ![" ", "!"].includes(file.worktreeStatus);
}

export function parseStatus(output: string): GitFileChange[] {
  const fields = output.split("\0");
  const files: GitFileChange[] = [];
  for (let index = 0; index < fields.length - 1; index += 1) {
    const record = fields[index];
    if (!record || record.length < 4 || record[2] !== " ") throw new GitCommandError("Invalid Git status.");
    const indexStatus = record.charAt(0);
    const worktreeStatus = record.charAt(1);
    const path = record.slice(3);
    const copied = /[RC]/.test(indexStatus + worktreeStatus);
    const originalPath = copied ? fields[++index] : undefined;
    if (copied && !originalPath) throw new GitCommandError("Invalid Git rename.");
    files.push({
      id: indexStatus === "?" && worktreeStatus === "?" ? path + "\0?" : path,
      path, originalPath, indexStatus, worktreeStatus,
    });
  }
  return files;
}

export async function automaticComparisonRef(
  repo: GitRepository, identity: RepositoryIdentity, refs: GitBranchRef[], remotes: string[],
): Promise<string | undefined> {
  if (!identity.branch) return undefined;
  const branch = identity.branch;
  const [savedRef, savedName, legacyName] = await Promise.all(
    ["t3-merge-base-ref", "t3-merge-base", "gh-merge-base"].map((key) => repo.config("branch." + branch + "." + key, identity.root)),
  );
  const byID = new Map(refs.map((ref) => [ref.id, ref]));
  const configured = savedName ?? legacyName;
  if (savedRef && byID.has(savedRef)) return savedRef;
  const remote = primaryRemote(remotes);
  const trackedRemote = (name: string) => {
    const upstream = byID.get(localPrefix + name)?.upstream;
    return upstream && byID.get(upstream)?.isRemote ? upstream : undefined;
  };
  if (configured) {
    if (byID.has(configured)) return configured;
    if (configured.includes("/") && byID.has(localPrefix + configured)) return localPrefix + configured;
    if (byID.has(remotePrefix + configured)) return remotePrefix + configured;
    if (configured !== branch && trackedRemote(configured)) return trackedRemote(configured);
  }
  const defaultRef = refs.find((ref) => ref.isRemote && ref.isDefault);
  const defaultName = defaultRef && remote ? defaultRef.name.slice(remote.length + 1) : undefined;
  for (const name of [configured, defaultName, "main", "master"]) {
    if (!name) continue;
    const tracked = name === branch ? trackedRemote(branch) : undefined;
    if (tracked) return tracked;
    if (remote && byID.has(remotePrefix + remote + "/" + name)) return remotePrefix + remote + "/" + name;
    if (name !== branch && byID.has(localPrefix + name)) return localPrefix + name;
  }
  return undefined;
}
