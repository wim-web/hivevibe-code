import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { newID, now, workingDirectory, type Project, type Workspace } from "../domain";
import type { PendingCheckout } from "../git/contract";
import { GitRepository, type GitContext } from "../git/repository";
import { discardPendingCheckout, prepareWorktree } from "../git/worktree";
import { GithubCLI, runGithubCommand, type GithubRunner } from "../github/cli";
import { githubRef, type GithubDetail, type GithubLink } from "../github/contract";
import { readDetail, remoteRepository } from "../github/read";
import { t } from "../i18n";
import type { WorkspaceState } from "../main/state";
import { pullRequestSnapshot } from "../tracking/status";
import { linkID, type LinkProject, type PromptLink } from "./contract";

export type PullRequestLink = Extract<PromptLink, { kind: "pullRequest" }>;

export const projectChanged = () => new Error(t("The linked project changed. Find the registered project again.", "リンク先のプロジェクトが変更されました。登録済みプロジェクトを検索し直してください。"));
const checkoutChanged = () => new Error(t("The selected Git checkout changed. Refresh the link before checking out.", "選択したGitチェックアウトが変更されました。リンクを更新してからチェックアウトしてください。"));

export class LinkDirectory {
  private constructor(readonly path: string, private fd: number) {}

  static open(path: string): LinkDirectory {
    if (!isAbsolute(path) || path.includes("\0")) throw projectChanged();
    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    return new LinkDirectory(path, fd);
  }

  matches(): boolean {
    if (this.fd < 0) return false;
    try {
      const held = fstatSync(this.fd, { bigint: true });
      const current = lstatSync(this.path, { bigint: true });
      return current.isDirectory() && held.dev === current.dev && held.ino === current.ino;
    } catch { return false; }
  }

  close() {
    if (this.fd < 0) return;
    closeSync(this.fd);
    this.fd = -1;
  }
}

export type RegisteredProject = { display: LinkProject; folder: LinkDirectory };

type Checkout = {
  candidate: RegisteredProject;
  root: LinkDirectory;
  gitDirectory: LinkDirectory;
  detail: GithubDetail & { headSha: string; headBranch: string };
};
export type ReviewedCheckout = Checkout;

export function registeredProject(project: Project): RegisteredProject {
  return { display: { id: project.id, title: project.title, path: project.path, confirmationID: newID() }, folder: LinkDirectory.open(project.path) };
}

export function liveProject(workspace: Workspace, candidate: RegisteredProject): Project {
  const { id, path } = candidate.display;
  const project = workspace.projects.find(project => project.id === id && project.path === path && !project.kind && !project.detached);
  if (!project || !candidate.folder.matches()) throw projectChanged();
  return project;
}

export function projectGit(workspaceRoot: string, workspace: Workspace, project: Pick<Project, "id" | "path">, env?: NodeJS.ProcessEnv, cwd = project.path): GitContext {
  return { cwd, projectPath: project.path, projectID: project.id, worktreesRoot: workspace.worktreesDirectory || join(realpathSync(workspaceRoot), "worktrees"), env };
}

function promptRemote(remote: string): string | undefined {
  if (/[\p{Cc}]/u.test(remote)) return;
  return remoteRepository(remote.replace(/^((?:git@|(?:https?|ssh|git):\/\/(?:[^/@]*@)?))(?:staging\.)?git\.cafe(?=[:/])/i, "$1github.com"));
}

export async function assertRepository(repo: GitRepository, expected: string, signal?: AbortSignal) {
  const remotes = await repo.remoteNames();
  const repositories = new Set<string>();
  for (const name of remotes) {
    signal?.throwIfAborted();
    const fetch = await repo.line(["remote", "get-url", "--", name], { readOnly: true, signal });
    const configured = async () => (await repo.line(["config", "--null", "--get-all", "--", `remote.${name}.url`],
      { accepted: [0, 1], readOnly: true, signal })).split("\0", 1)[0] ?? "";
    const repository = promptRemote(fetch) ?? promptRemote(await configured());
    if (!repository) continue;
    if (name === "origin") {
      if (repository !== expected) throw projectChanged();
      return;
    }
    repositories.add(repository);
  }
  if (repositories.size !== 1 || !repositories.has(expected)) throw projectChanged();
}

export function closeCheckout(checkout?: ReviewedCheckout) {
  checkout?.root.close();
  checkout?.gitDirectory.close();
}

export async function reviewCheckout(state: WorkspaceState, candidate: RegisteredProject, link: PullRequestLink,
  env: NodeJS.ProcessEnv, signal: AbortSignal, runGithub: GithubRunner = runGithubCommand): Promise<ReviewedCheckout> {
  const project = liveProject(state.workspace(), candidate);
  const repo = new GitRepository(projectGit(state.store.root, state.workspace(), project, env));
  let root: LinkDirectory | undefined;
  let gitDirectory: LinkDirectory | undefined;
  try {
    await assertRepository(repo, link.repository, signal);
    const path = await repo.root();
    if (!path) throw checkoutChanged();
    root = LinkDirectory.open(path);
    gitDirectory = LinkDirectory.open(await repo.commonDirectory(path));
    const search = (env.PATH ?? "").split(":").filter(isAbsolute);
    const executablePath = [...search, "/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin", "/usr/bin", "/bin"].join(":");
    const cli = new GithubCLI(project.path, { ...env, PATH: executablePath }, runGithub, signal);
    const detail = await readDetail(cli, githubRef("pullRequest", link.repository, link.number));
    if (!detail.headSha || !/^[0-9a-f]{40}$/.test(detail.headSha) || !detail.headBranch || /[\p{Cc}]/u.test(detail.headBranch)) {
      throw new Error(t("GitHub didn’t provide a valid head for this checkout.", "GitHubからチェックアウトに有効なヘッドを取得できませんでした。"));
    }
    await assertRepository(repo, link.repository, signal);
    if (await repo.root() !== root.path || await repo.commonDirectory(root.path) !== gitDirectory.path || !root.matches() || !gitDirectory.matches()) throw checkoutChanged();
    liveProject(state.workspace(), candidate);
    signal.throwIfAborted();
    return { candidate, root, gitDirectory, detail: { ...detail, headSha: detail.headSha, headBranch: detail.headBranch } };
  } catch (error) {
    root?.close();
    gitDirectory?.close();
    throw error;
  }
}

const savedCheckouts = z.array(z.looseObject({
  reference: z.string(),
  checkout: z.looseObject({ path: z.string(), branch: z.string(), head: z.string().regex(/^[0-9a-f]{40}$/), owner: linkID, base: z.string().optional() }),
}));

export function checkoutJournal(project: Project) {
  return savedCheckouts.parse(project.pendingPullRequestCheckouts ?? []);
}

function pullRequestBranch(link: PullRequestLink, owner: string) {
  return `pi/pr-${link.number}-${owner.toLowerCase()}`;
}

function canonicalPath(path: string) {
  try { return realpathSync(path); }
  catch { return resolve(path); }
}

function checkoutInUse(workspace: Workspace, checkout: PendingCheckout) {
  const path = canonicalPath(checkout.path);
  return workspace.projects.some(project => canonicalPath(project.path) === path ||
    project.conversations.some(thread => thread.id === checkout.owner || canonicalPath(workingDirectory(project, thread)) === path ||
      [thread.worktreeLaunch?.targetPath, thread.worktreeLaunch?.checkout?.path].some(target => target && canonicalPath(target) === path)));
}

function requirePendingCheckout(workspace: Workspace, project: Project, checkout: PendingCheckout, link: PullRequestLink) {
  if (!isAbsolute(checkout.path) || checkout.path.includes("\0") || resolve(checkout.path) !== checkout.path ||
      basename(checkout.path) !== checkout.owner || basename(dirname(checkout.path)) !== project.id ||
      checkout.branch !== pullRequestBranch(link, checkout.owner) || (checkout.base !== undefined && checkout.base !== checkout.head)) {
    throw checkoutChanged();
  }
  if (checkoutInUse(workspace, checkout)) {
    throw new Error(t(`The earlier pull request checkout at ${checkout.path} belongs to another thread or project.`,
      `以前のプルリクエストのチェックアウト ${checkout.path} は、別のスレッドまたはプロジェクトで使用されています。`));
  }
}

export async function preparePullRequestCheckout(options: {
  state: WorkspaceState; link: PullRequestLink; reviewed: ReviewedCheckout; env: NodeJS.ProcessEnv;
  signal: AbortSignal; validate: () => void;
}): Promise<{ checkout: PendingCheckout; path: string }> {
  const { state, link, reviewed, env, signal, validate } = options;
  const { candidate, root, gitDirectory, detail } = reviewed;
  const project = liveProject(state.workspace(), candidate);
  const context = projectGit(state.store.root, state.workspace(), project, env);
  const repo = new GitRepository(context);
  const head = detail.headSha;
  if (!state.workspace().worktreesDirectory && canonicalPath(context.worktreesRoot) !== context.worktreesRoot) throw checkoutChanged();
  const verify = async () => {
    await assertRepository(repo, link.repository, signal);
    if (await repo.root() !== root.path || await repo.commonDirectory(root.path) !== gitDirectory.path || !root.matches() || !gitDirectory.matches()) throw checkoutChanged();
    liveProject(state.workspace(), candidate);
    validate();
  };
  await verify();
  const existingCommit = await repo.line(["cat-file", "-t", head], { cwd: root.path, accepted: [0, 128], readOnly: true, signal });
  if (existingCommit !== "commit") {
    await verify();
    await repo.run(["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--refmap=", "--",
      `https://github.com/${link.repository}.git`, head], { cwd: root.path, signal });
  }
  await verify();
  if (await repo.commit(head, root.path) !== head) throw new Error(t("The local commit differs from the reviewed pull request head.", "ローカルのコミットが確認済みのプルリクエストのヘッドと一致しません。"));
  const pending = checkoutJournal(liveProject(state.workspace(), candidate));
  const old = pending.find(item => item.reference === link.url)?.checkout;
  if (old) {
    requirePendingCheckout(state.workspace(), project, old, link);
    if (old.head !== head) {
      await verify();
      requirePendingCheckout(state.workspace(), project, old, link);
      await discardPendingCheckout(context, old);
      if ((await repo.checkouts(root.path)).some(item => item.path === old.path)) {
        throw new Error(t(`The earlier worktree at ${old.path} could not be safely removed. Review it before retrying.`,
          `以前のworktree ${old.path} を安全に削除できませんでした。確認してからやり直してください。`));
      }
    }
  }
  let checkout: PendingCheckout | undefined = old?.head === head ? old : undefined;
  const owner = checkout?.owner ?? newID();
  await verify();
  const selection = await prepareWorktree({ ...context, baseRef: head, worktreeBranch: pullRequestBranch(link, owner), startFromRemote: false },
    { threadID: owner, owner, checkout }, {
      signal,
      async onPinned(pinned) {
        if (pinned.head !== head) throw checkoutChanged();
        await verify();
        state.edit(workspace => {
          const live = liveProject(workspace, candidate);
          requirePendingCheckout(workspace, live, pinned, link);
          live.pendingPullRequestCheckouts = [...checkoutJournal(live).filter(item => item.reference !== link.url), { reference: link.url, checkout: pinned }];
        });
        checkout = pinned;
      },
    });
  await verify();
  if (!checkout || !("worktree" in selection.location) || selection.location.worktree.path !== checkout.path) throw checkoutChanged();
  requirePendingCheckout(state.workspace(), project, checkout, link);
  return { checkout, path: selection.location.worktree.path };
}

export function pullRequestMetadata(detail: GithubDetail, watch: boolean): GithubLink {
  const time = now();
  const snapshot = pullRequestSnapshot(detail, time);
  return {
    reference: detail.ref.url, title: detail.title, source: "manual", linkedAt: time, registrationID: newID(), snapshot,
    pendingAutomaticWatch: watch && detail.state === "open" ? { baseline: snapshot } : undefined,
  };
}
