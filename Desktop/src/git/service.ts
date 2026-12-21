import { realpath } from "node:fs/promises";
import { readGitStatus, pullFastForward, pullRequestBase, pullRequestContext, pushBranch, type GitPullRequestInput } from "./actions";
import { deriveLocalBranchNameFromRemoteRef, resolveAutoFeatureBranchName } from "./branchNames";
import { commitSelected, type GitCommitContext } from "./commit";
import { gitRequest, type GitBranchChoices, type GitCheckout, type GitProgress, type GitProgressPhase, type GitPublishInput, type GitRequest, type GitResponse, type WorkspaceSelection } from "./contract";
import { CheckoutChanged, GitCommandError, GitRepository, isStaged, isUnstaged, localPrefix, redactGitOutput, remotePrefix, safeSwitch, type GitContext, type RepositoryIdentity } from "./repository";
import { readChanges, readHistory, readPatch } from "./review";
import { defaultWorktreeBase, defaultWorktreeBranch, recordBranchBase, validateBranch } from "./worktree";

export type { GitContext, GitCommitContext, GitPullRequestInput };

export interface GitServiceDependencies {
  resolve(threadID: string): GitContext | Promise<GitContext>;
  setWorkspace?(threadID: string, selection: WorkspaceSelection, reason: "draftWorkspace" | "branchCheckout"): void | Promise<void>;
  setStartFromRemote?(threadID: string, enabled: boolean): void | Promise<void>;
  beforeSwitch?(threadID: string, root: string): void | Promise<void>;
  generateCommit?(threadID: string, input: GitCommitContext, signal?: AbortSignal): Promise<string>;
  createPullRequest?(threadID: string, input: GitPullRequestInput): Promise<string>;
  publishRepository?(threadID: string, input: GitPublishInput): Promise<{ url: string; cloneURL: string; sshURL: string }>;
}

async function canonical(path: string): Promise<string> {
  return realpath(path).catch(() => path);
}

async function ensureUnprotected(repo: GitRepository, path: string): Promise<void> {
  const protectedPaths = await Promise.all((repo.context.protectedCheckouts ?? []).map(canonical));
  if (protectedPaths.includes(path)) throw new GitCommandError("Finish worktree setup before changing this checkout.");
}

async function verifyCheckout(repo: GitRepository, root: string, checkout: GitCheckout): Promise<void> {
  const target = new GitRepository({ ...repo.context, cwd: checkout.path });
  if (checkout.unavailable || checkout.lockReason?.startsWith("hvc preparing ")) {
    throw new GitCommandError("This worktree is unavailable while it is being prepared.");
  }
  await ensureUnprotected(repo, checkout.path);
  if (await target.root() !== checkout.path || await repo.commonDirectory(root) !== await target.commonDirectory()
      || await target.branch() !== checkout.branch) {
    throw new CheckoutChanged();
  }
}

async function branchChoices(repo: GitRepository, configurable: boolean): Promise<GitBranchChoices> {
  const context = repo.context;
  const workspaceMode = context.workspaceMode ?? "local";
  const projectRepo = new GitRepository({ ...context, cwd: context.projectPath });
  let source = repo;
  let identity = await repo.identity().catch((error: NodeJS.ErrnoException) => {
    if (!context.canChangeWorkspace || workspaceMode !== "worktree" || !["ENOENT", "ENOTDIR"].includes(error.code ?? "")) throw error;
    source = projectRepo;
    return source.identity();
  });
  if (source === repo && workspaceMode === "worktree" && context.canChangeWorkspace
      && (!identity.root || await repo.commonDirectory() !== await projectRepo.commonDirectory())) {
    source = projectRepo;
    identity = await source.identity();
  }
  let refs: GitBranchChoices["refs"] = [];
  let worktrees: GitCheckout[] = [];
  if (identity.root) {
    worktrees = await source.checkouts(identity.root);
    const linked = worktrees.filter((checkout) => !checkout.lockReason?.startsWith("hvc preparing "));
    refs = await source.refs(identity.root, source === repo ? identity.branch : undefined, undefined, linked);
    await source.verify(identity.revision);
  }
  const projectRoot = identity.root && (workspaceMode === "worktree" && source === repo ? await projectRepo.root() : identity.root);
  const selectable = worktrees.filter((checkout) => !checkout.unavailable && checkout.path !== projectRoot
    && !checkout.lockReason?.startsWith("hvc preparing "));
  const previous = context.previousWorktree ? await canonical(context.previousWorktree) : undefined;
  const currentPath = source === repo && identity.root;
  return {
    isRepo: Boolean(identity.root),
    revision: identity.revision,
    workspaceMode,
    canChangeWorkspace: configurable && context.canChangeWorkspace === true && !context.blockedReason,
    checkoutUnavailable: source === projectRepo,
    blockedReason: context.blockedReason,
    current: source === repo ? identity.branch : undefined,
    defaultBase: defaultWorktreeBase(refs),
    selectedBase: context.baseRef,
    worktreeBranch: context.worktreeBranch,
    cow: context.cow,
    startFromRemote: context.startFromRemote ?? context.defaultStartFromRemote ?? true,
    previousWorktree: previous !== currentPath ? selectable.find((checkout) => checkout.path === previous) : undefined,
    refs,
    worktrees: selectable,
  };
}

async function createBranch(
  repo: GitRepository, identity: RepositoryIdentity, name: string, base: string, beforeSwitch: () => Promise<void>,
): Promise<void> {
  const cwd = identity.root;
  await ensureUnprotected(repo, cwd);
  await validateBranch(repo, name, cwd);
  if (base !== "HEAD" && !(await repo.refs(cwd)).some((ref) => ref.id === base)) {
    throw new GitCommandError("The selected base branch is no longer available.");
  }
  const head = await repo.commit(base, cwd);
  if (!head) throw new GitCommandError("Make the first commit before creating a new branch.");
  await beforeSwitch();
  await repo.verify(identity.revision);
  await repo.run([...safeSwitch, "--no-track", "-c", name, "--", head], { cwd });
}

async function switchBranch(
  repo: GitRepository, identity: RepositoryIdentity, id: string, beforeSwitch: () => Promise<void>,
): Promise<GitCheckout | undefined> {
  const cwd = identity.root;
  const remotes = await repo.remoteNames(cwd);
  const refs = await repo.refs(cwd, identity.branch, remotes);
  const ref = refs.find((candidate) => candidate.id === id);
  if (!ref) throw new GitCommandError("The selected branch is no longer available.");
  await ensureUnprotected(repo, cwd);
  const trackers = ref.isRemote ? refs.filter((candidate) => !candidate.isRemote && candidate.upstream === ref.id) : [];
  const remote = [...remotes].sort((a, b) => b.length - a.length).find((candidate) => ref.name.startsWith(candidate + "/"));
  const conventional = deriveLocalBranchNameFromRemoteRef(ref.name, remote);
  const local = ref.isRemote ? trackers.find((candidate) => candidate.name === conventional) ?? (trackers.length === 1 ? trackers[0] : undefined) : ref;
  if (!local && trackers.length) throw new GitCommandError("Several local branches track this remote branch. Select a local branch.");
  if (local && local.name === identity.branch) return undefined;
  const linked = local
    ? (await repo.checkouts(cwd)).filter((checkout) => checkout.path !== cwd && checkout.branch === local.name)
    : [];
  if (linked.length > 1) throw new CheckoutChanged();
  if (linked[0]) {
    await verifyCheckout(repo, cwd, linked[0]);
    await repo.verify(identity.revision);
    return linked[0];
  }
  await beforeSwitch();
  await repo.verify(identity.revision);
  await repo.run([...safeSwitch, ...(local ? ["--", local.name] : ["--track", "--", ref.id])], { cwd });
  return undefined;
}

async function locationForCheckout(repo: GitRepository, root: string, checkout: GitCheckout): Promise<WorkspaceSelection> {
  const projectRepo = new GitRepository({ ...repo.context, cwd: repo.context.projectPath });
  await verifyCheckout(repo, root, checkout);
  if (checkout.path === await projectRepo.root()) return { location: { project: {} } };
  return { location: { worktree: { path: checkout.path } } };
}

function requireUnblocked(context: GitContext) {
  if (context.blockedReason) throw new GitCommandError(context.blockedReason);
}

function requireDraft(context: GitContext) {
  requireUnblocked(context);
  if (!context.canChangeWorkspace) throw new GitCommandError("Choose the workspace before the first message.");
}

function abortError(): Error {
  return new GitCommandError("Commit message generation cancelled.");
}

export function createGitService(dependencies: GitServiceDependencies): (value: unknown) => Promise<GitResponse> {
  const queued = new Map<string, Promise<void>>();
  const generations = new Map<string, AbortController>();
  const progress = new Map<string, GitProgress>();
  const caps = {
    canCreatePullRequest: Boolean(dependencies.createPullRequest),
    canPublishRepository: Boolean(dependencies.publishRepository),
    canGenerateCommit: Boolean(dependencies.generateCommit),
  };
  const save = async (id: string, selection: WorkspaceSelection, reason: "draftWorkspace" | "branchCheckout" = "draftWorkspace") => {
    if (!dependencies.setWorkspace) throw new GitCommandError("Workspace changes are unavailable.");
    await dependencies.setWorkspace(id, selection, reason);
  };
  async function currentRepo(threadID: string) {
    return new GitRepository(await dependencies.resolve(threadID));
  }
  async function run(request: GitRequest, repo: GitRepository, signal?: AbortSignal): Promise<GitResponse> {
    const { action, threadID } = request;
    const context = repo.context;
    const phase = (current: GitProgressPhase) => progress.set(threadID, {
      phase: current, startedAt: Date.now(), operationID: "operationID" in request ? request.operationID : undefined,
    });
    const onOutput = (output: string) => {
      const current = progress.get(threadID);
      const line = output.split(/[\r\n]/).map(redactGitOutput).filter(Boolean).at(-1);
      if (current && line) current.output = line.slice(0, 500);
    };
    if (action === "status") return { action, status: await readGitStatus(repo, await repo.identity(), caps) };
    if (action === "progress") return { action, progress: progress.get(threadID) };
    if (action === "branches") return { action, choices: await branchChoices(repo, Boolean(dependencies.setWorkspace)) };
    if (action === "cancelCommit") return { action };
    const beforeSwitch = async (root: string) => { await dependencies.beforeSwitch?.(threadID, root); };
    if (action === "init") {
      requireUnblocked(context);
      if (context.workspaceMode === "worktree") throw new CheckoutChanged();
      phase("init");
      if (!await repo.root()) await repo.run(["init"]);
      return { action };
    }
    if (action === "setStartFromRemote") {
      requireUnblocked(context);
      if (context.workspaceMode !== "newWorktree" || !dependencies.setStartFromRemote) {
        throw new GitCommandError("Choose New worktree before changing its source.");
      }
      await dependencies.setStartFromRemote(threadID, request.enabled);
      return { action };
    }
    if (action === "setWorkspace") {
      requireDraft(context);
      if (request.choice.kind === "local") {
        await save(threadID, { location: { project: {} } });
        return { action };
      }
      const source = new GitRepository({ ...context, cwd: context.projectPath });
      const root = await source.root();
      if (!root) throw new GitCommandError("No Git repository in this workspace.");
      if (request.choice.kind === "newWorktree") {
        const name = request.choice.branch?.trim() || defaultWorktreeBranch(threadID);
        await validateBranch(source, name, root);
        const refs = await source.refs(root, await source.branch(root));
        const base = request.choice.base ?? defaultWorktreeBase(refs) ?? "";
        if (base && !refs.some((ref) => ref.id === base)) throw new GitCommandError("The selected base branch is no longer available.");
        if (refs.some((ref) => ref.id === localPrefix + name)) throw new GitCommandError(`Branch ${name} already exists.`);
        await save(threadID, {
          location: { newWorktree: { branch: name, base, cow: request.choice.cow } },
          startFromRemote: context.startFromRemote ?? context.defaultStartFromRemote ?? true,
        });
      } else {
        const path = request.choice.kind === "previousWorktree" ? context.previousWorktree : request.choice.path;
        const checkout = (await source.checkouts(root)).find((candidate) => candidate.path === path);
        if (!checkout) throw new GitCommandError("This worktree is no longer registered with the repository.");
        await save(threadID, await locationForCheckout(source, root, checkout));
      }
      return { action };
    }
    const identity = await repo.verify(request.revision);
    if (action === "changes") return { action, ...await readChanges(repo, identity, request.scope, request.ignoreWhitespace) };
    if (action === "patch") return { action, patch: await readPatch(repo, identity, request) };
    if (action === "history") return { action, commits: await readHistory(repo, identity, request.baseRef) };
    requireUnblocked(context);
    if (context.workspaceMode === "worktree") {
      const projectRepo = new GitRepository({ ...context, cwd: context.projectPath });
      if (await repo.commonDirectory(identity.root) !== await projectRepo.commonDirectory()) throw new CheckoutChanged();
    }
    await ensureUnprotected(repo, identity.root);
    signal?.throwIfAborted();
    if (action === "stage" || action === "unstage") {
      const file = (await repo.changes(identity.root)).find((candidate) => candidate.id === request.fileID);
      if (!file || (action === "stage" ? !isUnstaged(file) : !isStaged(file))) throw new CheckoutChanged();
      const rename = (action === "stage" ? file.worktreeStatus : file.indexStatus) === "R";
      const paths = rename && file.originalPath ? [file.path, file.originalPath] : [file.path];
      await repo.verify(identity.revision);
      await repo.run(action === "stage"
        ? ["add", file.worktreeStatus === "D" ? "--update" : "--all", "--", ...paths]
        : ["reset", "--quiet", "--", ...paths], { cwd: identity.root });
      return { action };
    }
    if (action === "switchBranch") {
      if (context.workspaceMode === "newWorktree") {
        requireDraft(context);
        if (!(await repo.refs(identity.root)).some((ref) => ref.id === request.ref)) {
          throw new GitCommandError("The selected base branch is no longer available.");
        }
        await save(threadID, {
          location: { newWorktree: { branch: context.worktreeBranch || defaultWorktreeBranch(threadID), base: request.ref, cow: context.cow } },
          startFromRemote: context.startFromRemote ?? context.defaultStartFromRemote ?? true,
        });
      } else {
        const checkout = await switchBranch(repo, identity, request.ref, () => beforeSwitch(identity.root));
        if (checkout) await save(threadID, await locationForCheckout(repo, identity.root, checkout), "branchCheckout");
      }
      return { action };
    }
    if (action === "createBranch") {
      if (context.workspaceMode === "newWorktree") throw new GitCommandError("Use Thread workspace to name the new worktree branch.");
      await createBranch(repo, identity, request.name.trim(), request.base ?? "HEAD", () => beforeSwitch(identity.root));
      return { action };
    }
    if (action === "pull") {
      phase("pull");
      return { action, pulled: await pullFastForward(repo, identity) };
    }
    if (action === "publish") {
      if (!dependencies.publishRepository || (await repo.remoteNames(identity.root)).length) {
        throw new GitCommandError("Publish is available for a repository without remotes.");
      }
      if (identity.head && !identity.branch) throw new GitCommandError("Check out a branch before publishing this repository.");
      const { owner, name, remote, transport, private: isPrivate } = request;
      if (remote.startsWith("-") || (await repo.run(["check-ref-format", remotePrefix + remote + "/branch"], { accepted: [0, 1], readOnly: true })).status) {
        throw new GitCommandError("Enter a valid remote name.");
      }
      phase("publish");
      const published = await dependencies.publishRepository(threadID, { owner, name, remote, private: isPrivate, transport });
      await repo.verify(identity.revision);
      const url = transport === "ssh" ? published.sshURL : published.cloneURL;
      if (!/^(?:https:\/\/github\.com\/|git@github\.com:)[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(url)) {
        throw new GitCommandError("GitHub returned an invalid repository URL.");
      }
      await repo.run(["remote", "add", "--", remote, url], { cwd: identity.root });
      if (identity.head) await pushBranch(repo, identity, remote, onOutput);
      return { action, url: published.url, pushed: Boolean(identity.head) };
    }
    const ensureCurrentScope = async () => {
      signal?.throwIfAborted();
      const current = await currentRepo(threadID);
      requireUnblocked(current.context);
      await current.verify(identity.revision);
    };
    const generate = dependencies.generateCommit && context.canGenerateCommit !== false
      ? (input: GitCommitContext) => {
        signal?.throwIfAborted();
        phase("generating");
        return dependencies.generateCommit!(threadID, input, signal);
      }
      : undefined;
    const execution = { generate, onCommit: () => phase("commit"), onOutput };
    if (action === "commit") {
      phase(request.message.trim() ? "starting" : "generating");
      await commitSelected(repo, identity, request.fileIDs, request.message, { ...execution, beforeCommit: ensureCurrentScope });
      return { action };
    }

    phase("starting");
    const status = await readGitStatus(repo, identity, caps);
    const opensPR = request.operation === "create_pr" || request.operation === "commit_push_pr";
    const commits = request.operation === "commit" || request.operation === "commit_push" || request.operation === "commit_push_pr";
    const pushes = request.operation === "push" || request.operation === "commit_push" || request.operation === "commit_push_pr"
      || (request.operation === "create_pr" && (!status.hasUpstream || status.aheadCount > 0));
    const feature = request.defaultBranch === "feature";
    if (feature && !commits) throw new GitCommandError("Choose a commit action to create a feature branch.");
    if (status.isDefaultRef && (pushes || opensPR) && !request.defaultBranch) {
      throw new GitCommandError("Confirm before pushing to the default branch.");
    }
    if ((pushes || opensPR) && (!identity.branch || status.behindCount > 0 && !feature)) {
      throw new GitCommandError(!identity.branch ? "Cannot push from detached HEAD." : "Pull or rebase the branch before pushing.");
    }
    if (pushes && !status.remotes.length) throw new GitCommandError("Configure a Git remote before pushing.");
    if (opensPR && !status.canCreatePullRequest) throw new GitCommandError("This checkout does not have a GitHub remote.");
    let base = opensPR && !feature ? await pullRequestBase(repo, identity) : undefined;
    let committed: string | undefined;
    if (commits) {
      const ids = request.commit?.fileIDs ?? status.files.map((file) => file.id);
      if (!request.commit?.message.trim()) phase("generating");
      committed = await commitSelected(repo, identity, ids, request.commit?.message ?? "", {
        ...execution,
        beforeCommit: async (message) => {
          await ensureCurrentScope();
          if (!feature) return;
          phase("branch");
          const names = status.refs.filter((ref) => !ref.isRemote).map((ref) => ref.name);
          const name = resolveAutoFeatureBranchName(names, message.split("\n")[0]);
          await createBranch(repo, identity, name, "HEAD", () => beforeSwitch(identity.root));
          if (identity.branch) await recordBranchBase(repo, identity.root, name, localPrefix + identity.branch);
          const checked = await repo.identity();
          if (checked.root !== identity.root || checked.head !== identity.head || checked.branch !== name) throw new CheckoutChanged();
          return { ...checked, root: identity.root };
        },
      });
    }
    const refreshed = await repo.identity();
    if (refreshed.root !== identity.root || (committed && refreshed.head !== committed)
      || (!feature && refreshed.branch !== identity.branch)) throw new CheckoutChanged();
    const next = { ...refreshed, root: identity.root };
    if (opensPR) base ??= await pullRequestBase(repo, next);
    if (pushes) phase("push");
    const pushed = pushes ? await pushBranch(repo, next, undefined, onOutput) : undefined;
    if (base) phase("pr");
    const pullRequestURL = base
      ? await dependencies.createPullRequest?.(threadID, await pullRequestContext(repo, next, base))
      : undefined;
    return { action, committed, pushed, pullRequestURL };
  }

  return async (value) => {
    const request = gitRequest.parse(value);
    const operationKey = "operationID" in request && request.operationID ? request.threadID + "\0" + request.operationID : undefined;
    if (request.action === "cancelCommit") {
      if (operationKey) generations.get(operationKey)?.abort(abortError());
      return { action: request.action };
    }
    const repo = await currentRepo(request.threadID);
    if (["status", "progress", "branches", "changes", "patch", "history"].includes(request.action)) return run(request, repo);
    let controller: AbortController | undefined;
    if (operationKey) {
      if (generations.has(operationKey)) throw new GitCommandError("This commit is already running.");
      controller = new AbortController();
      generations.set(operationKey, controller);
    }
    try {
      const scope = request.action === "setWorkspace"
        ? new GitRepository({ ...repo.context, cwd: repo.context.projectPath })
        : repo;
      const directory = await scope.root() ? await scope.commonDirectory() : await canonical(scope.context.projectPath);
      const keys = ["repo:" + directory, "thread:" + request.threadID];
      const previous = Promise.all(keys.map((key) => queued.get(key)));
      const next = previous.then(async () => {
        try {
          return await run(request, await currentRepo(request.threadID), controller?.signal);
        } finally {
          progress.delete(request.threadID);
        }
      });
      const settled = next.then(() => undefined, () => undefined);
      for (const key of keys) queued.set(key, settled);
      try {
        return await next;
      } finally {
        for (const key of keys) if (queued.get(key) === settled) queued.delete(key);
      }
    } finally {
      if (operationKey) generations.delete(operationKey);
    }
  };
}
