import type { GitStatus } from "./contract";
import {
  CheckoutChanged, GitCommandError, GitRepository, automaticComparisonRef, decodeGitText, diffOptions, displayRef, isGitHubRemote, isUntracked,
  localPrefix, primaryRemote, remotePrefix, type CheckoutIdentity, type RepositoryIdentity,
} from "./repository";
import { parseNumstat } from "./review";
import { recordBranchBase } from "./worktree";

interface Capabilities {
  canCreatePullRequest: boolean;
  canPublishRepository: boolean;
  canGenerateCommit: boolean;
}

export interface GitPullRequestInput {
  branch: string;
  base: string;
  baseRef: string;
  commitSummary: string;
  diffSummary: string;
  diffPatch: string;
}

export async function readGitStatus(
  repo: GitRepository, identity: CheckoutIdentity, capabilities: Capabilities,
): Promise<GitStatus> {
  if (!identity.root) return {
    isRepo: false, revision: identity.revision, directoryPrefix: "", files: [], refs: [], remotes: [],
    isDefaultRef: false, hasUpstream: false, aheadCount: 0, behindCount: 0, aheadOfDefaultCount: 0,
    insertions: 0, deletions: 0, ...capabilities, canCreatePullRequest: false, canPublishRepository: false,
  };
  const { root, branch, head } = identity;
  const checkout = { ...identity, root };
  const opts = { cwd: root, readOnly: true };
  const [files, remotes, porcelain, directoryPrefix, base] = await Promise.all([
    repo.changes(root),
    repo.remoteNames(root),
    repo.line(["status", "--porcelain=2", "--branch", "-z", "--untracked-files=no"], opts),
    repo.line(["rev-parse", "--show-prefix"], { readOnly: true }),
    head ?? repo.line(["hash-object", "-t", "tree", "/dev/null"], opts),
  ]);
  const refs = await repo.refs(root, branch, remotes);
  const primary = primaryRemote(remotes);
  const [automaticRef, stat, primaryURL] = await Promise.all([
    automaticComparisonRef(repo, checkout, refs, remotes),
    repo.run(["-c", "diff.relative=false", "diff-index", "-M", "--numstat", "-z", base, "--"], opts),
    capabilities.canCreatePullRequest && primary ? repo.line(["remote", "get-url", "--", primary], opts) : undefined,
  ]);
  const tracking = /(?:^|\0)# branch\.ab \+(\d+) -(\d+)(?=\0|$)/.exec(porcelain);
  const upstream = /(?:^|\0)# branch\.upstream [^\0]+/.test(porcelain);
  const hasUpstream = upstream && (Boolean(tracking) || !head);
  let aheadCount = hasUpstream ? Number(tracking?.[1] ?? 0) : 0;
  const behindCount = hasUpstream ? Number(tracking?.[2] ?? 0) : 0;
  const isDefaultRef = Boolean(branch && (
    refs.some((ref) => ref.current && ref.isDefault)
    || (!refs.some((ref) => ref.isDefault) && (branch === "main" || branch === "master"))
  ));
  const aheadOfBase = automaticRef && head
    ? Number(await repo.line(["rev-list", "--count", "--end-of-options", automaticRef + ".." + head], opts))
    : 0;
  if (!hasUpstream) aheadCount = aheadOfBase;
  let insertions = 0;
  let deletions = 0;
  const counts = parseNumstat(decodeGitText(stat.stdout));
  for (const [added, removed] of counts.values()) {
    insertions += added;
    deletions += removed;
  }
  await repo.verify(identity.revision);
  return {
    isRepo: true, revision: identity.revision, branch, head, directoryPrefix, refs, remotes, automaticRef,
    files: files.map((file) => {
      const [insertions = 0, deletions = 0] = !isUntracked(file) && counts.get(file.path) || [];
      return { ...file, insertions, deletions };
    }),
    isDefaultRef, hasUpstream, aheadCount, behindCount, aheadOfDefaultCount: isDefaultRef ? 0 : aheadOfBase,
    insertions, deletions, canGenerateCommit: capabilities.canGenerateCommit && repo.context.canGenerateCommit !== false,
    canCreatePullRequest: Boolean(primaryURL && isGitHubRemote(primaryURL)),
    canPublishRepository: capabilities.canPublishRepository && !remotes.length && (!head || Boolean(branch)),
  };
}

export async function pullFastForward(repo: GitRepository, identity: RepositoryIdentity): Promise<boolean> {
  if (!identity.branch) throw new GitCommandError("Cannot pull from detached HEAD.");
  const cwd = identity.root;
  const upstream = await repo.line(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], { cwd, accepted: [0, 128], readOnly: true });
  if (!upstream) throw new GitCommandError("Current branch has no upstream configured. Push with upstream first.");
  await repo.verify(identity.revision);
  await repo.run(["pull", "--ff-only", "--no-recurse-submodules"], { cwd });
  return await repo.commit("HEAD", cwd) !== identity.head;
}

function trackedBranchAlias(upstream: string, branch: string, remote: string): boolean {
  return branch === upstream || (branch.endsWith("/" + upstream) && `${remote}/${upstream}`.endsWith("/" + branch));
}

export async function pushBranch(
  repo: GitRepository, identity: RepositoryIdentity, requested?: string, onOutput?: (text: string) => void,
): Promise<string> {
  const { root: cwd, branch, head } = identity;
  if (!branch) throw new GitCommandError("Cannot push from detached HEAD.");
  if (!head) throw new GitCommandError("Make the first commit before pushing.");
  const remotes = await repo.remoteNames(cwd);
  const opts = { cwd, readOnly: true };
  const [baseRemote, baseRef] = (await repo.line(["for-each-ref", "--format=%(upstream:remotename)%00%(upstream:remoteref)", "--", localPrefix + branch], opts)).split("\0");
  const base = baseRef?.startsWith(localPrefix) ? displayRef(baseRef) : undefined;
  const existing = !requested && baseRemote && baseRemote !== "." && base && trackedBranchAlias(base, branch, baseRemote);
  const tracked = !requested && baseRemote && base && !existing;
  const preferred = tracked
    ? await repo.config(`branch.${branch}.pushRemote`, cwd) ?? await repo.config("remote.pushDefault", cwd)
    : undefined;
  const remote = requested || (existing ? baseRemote : preferred ?? primaryRemote(remotes))
    || (baseRemote !== "." ? baseRemote : undefined);
  if (!remote || !remotes.includes(remote)) throw new GitCommandError("Cannot push because no git remote is configured for this repository.");
  const published = existing && base
    ? base
    : tracked && baseRemote !== "." && branch.startsWith(remote + "/") ? branch.slice(remote.length + 1) : branch;
  const dest = localPrefix + published;

  await repo.verify(identity.revision);
  await repo.run(["push", "--no-follow-tags", "--no-recurse-submodules", "--", remote, head + ":" + dest], { cwd, onOutput });
  if (!existing && await repo.commit(localPrefix + branch, cwd) === head) {
    if (tracked && base && baseRemote && !await repo.config(`branch.${branch}.t3-merge-base`, cwd)
      && !await repo.config(`branch.${branch}.gh-merge-base`, cwd)) {
      const source = baseRemote === "." ? localPrefix + base : remotePrefix + baseRemote + "/" + base;
      await recordBranchBase(repo, cwd, branch, source);
    }
    await repo.run(["config", "--", `branch.${branch}.merge`, dest], { cwd });
    await repo.run(["config", "--", `branch.${branch}.remote`, remote], { cwd });
    const autoRebase = await repo.config("branch.autoSetupRebase", cwd);
    if (autoRebase === "always" || autoRebase === "remote") await repo.run(["config", "--", `branch.${branch}.rebase`, "true"], { cwd });
  }
  return remote + "/" + published;
}

export async function pullRequestBase(repo: GitRepository, identity: RepositoryIdentity): Promise<{ base: string; baseRef: string }> {
  const { root: cwd, branch } = identity;
  if (!branch) throw new GitCommandError("Cannot create a pull request from detached HEAD.");
  const remotes = await repo.remoteNames(cwd);
  const primary = primaryRemote(remotes);
  const refs = await repo.refs(cwd, branch, remotes);
  const [pinned, saved, legacy] = await Promise.all(
    ["t3-merge-base-ref", "t3-merge-base", "gh-merge-base"].map((key) => repo.config("branch." + branch + "." + key, cwd)),
  );
  const byID = new Map(refs.map((ref) => [ref.id, ref]));
  function findRef(base: string | undefined) {
    if (!base) return undefined;
    return byID.get(base) ?? byID.get(localPrefix + base) ?? byID.get(remotePrefix + base)
      ?? (primary ? byID.get(remotePrefix + primary + "/" + base) : undefined);
  }
  const upstream = byID.get(byID.get(localPrefix + branch)?.upstream ?? "");
  const defaultRef = refs.find((ref) => ref.isDefault && ref.isRemote) ?? findRef("main") ?? findRef("master");
  const branchName = (ref: NonNullable<typeof defaultRef>) => {
    if (!ref.isRemote) return ref.name;
    const remote = [...remotes].sort((a, b) => b.length - a.length).find((name) => ref.name.startsWith(name + "/"));
    return remote ? ref.name.slice(remote.length + 1) : ref.name;
  };
  const baseRef = findRef(pinned) ?? findRef(saved ?? legacy) ?? (upstream && branchName(upstream) !== branch ? upstream : undefined) ?? defaultRef;
  if (!baseRef) throw new GitCommandError("There is no comparison branch for this pull request.");
  const base = branchName(baseRef);
  if (base === branch) throw new GitCommandError("Choose a feature branch before creating a pull request into the default branch.");
  const tracking = primary ? byID.get(remotePrefix + primary + "/" + base) : undefined;
  return { base, baseRef: pinned === baseRef.id ? baseRef.id : tracking?.id ?? baseRef.id };
}

export async function pullRequestContext(
  repo: GitRepository, identity: RepositoryIdentity, branchBase: { base: string; baseRef: string },
): Promise<GitPullRequestInput> {
  const head = identity.head;
  const branch = identity.branch;
  if (!head || !branch) throw new CheckoutChanged();
  const tip = await repo.commit(branchBase.baseRef, identity.root);
  if (!tip) throw new GitCommandError("The pull request base is unavailable.");
  async function read(args: string[], maxBytes: number) {
    const result = await repo.run(args, { cwd: identity.root, maxBytes, readOnly: true });
    return result.stdout.toString("utf8") + (result.truncated ? "\n\n[truncated]" : "");
  }
  const [commitSummary, diffSummary, diffPatch] = await Promise.all([
    read(["log", "--oneline", "--no-color", "--no-decorate", "--no-show-signature", "--end-of-options", tip + ".." + head, "--"], 20_000),
    read(["diff", ...diffOptions, "--stat", tip + "..." + head, "--"], 20_000),
    read(["diff", ...diffOptions, "--patch", "--minimal", tip + "..." + head, "--"], 60_000),
  ]);
  await repo.verify(identity.revision);
  if (await repo.commit(branchBase.baseRef, identity.root) !== tip) throw new CheckoutChanged();
  return { branch, ...branchBase, commitSummary, diffSummary, diffPatch };
}
