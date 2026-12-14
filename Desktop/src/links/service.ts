import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { account, effectiveModel, locate, newID, now, selected, workingDirectory, type Conversation, type ModelSettings, type Project, type Workspace } from "../domain";
import { displayRef, GitRepository } from "../git/repository";
import type { GithubRunner } from "../github/cli";
import { t } from "../i18n";
import { newThread } from "../main/projects";
import { errorText, type WorkspaceState } from "../main/state";
import type { Turns } from "../main/turns";
import { createThread, openThread } from "../threads";
import { createGhq, ghqRepository, ghqUnavailable } from "../workspace/ghq";
import { folderID, projectFolder } from "../workspace/project-paths";
import { parseGhqRemote } from "../workspace/project-search";
import {
  assertRepository, checkoutJournal, closeCheckout, liveProject, preparePullRequestCheckout, projectChanged,
  projectGit, pullRequestMetadata, registeredProject, reviewCheckout, type PullRequestLink, type RegisteredProject, type ReviewedCheckout,
} from "./checkout";
import { linkRequest, type LinkEvent, type LinkResponse, type LinkScheme, type LinkState, type PromptLink, type ReviewState, type WorkspaceLink } from "./contract";
import { parseLink, parseWorkspaceLink, shareablePromptURL, workspaceLinkText } from "./parse";

export type ThreadReference = { link: Omit<Extract<WorkspaceLink, { kind: "thread" }>, "kind">; title: string };

interface LinkServiceOptions {
  state: WorkspaceState;
  turns: Pick<Turns, "history" | "validatePrompt">;
  env?: NodeJS.ProcessEnv;
  scheme?: LinkScheme;
  copy(text: string, reference?: ThreadReference): void | Promise<void>;
  readClipboard(): string | Promise<string>;
  emit(event: LinkEvent): void;
  canNavigate?(): boolean;
  resolveModel?(hint: { provider: string; model: string; account?: string }, current?: ModelSettings): Promise<ModelSettings>;
  validateDraft?(model: ModelSettings, text: string): Promise<void>;
  runGithub?: GithubRunner;
}

type LinkedThread = { projectID: string; threadID: string; title: string; directory: string; folderID: string; composerText?: string };
type ActiveReview = {
  view: ReviewState;
  projects: Map<string, RegisteredProject>;
  checkout?: ReviewedCheckout;
  thread?: LinkedThread;
  operation?: AbortController;
};

const missingReview = () => new Error(t("Finish the current operation and open the prompt link again.", "現在の操作を完了してから、プロンプトリンクを開き直してください。"));
const changedThread = () => new Error(t("The linked thread or its draft changed. Refresh the link before opening it.", "リンク先のスレッドまたは下書きが変更されました。リンクを更新してから開いてください。"));
const missingHistory = () => new Error(t("The linked thread’s history is missing.", "リンク先のスレッドの履歴がありません。"));

function selectionKey(workspace: Workspace) {
  const { project, thread } = selected(workspace);
  return [project?.id, thread?.id].join("/");
}

function noPendingCheckout(thread: Conversation) {
  return !thread.worktreeLaunch && !(thread.location && "newWorktree" in thread.location);
}

function hasDraftConflict(target: LinkedThread, prompt: string) {
  return Boolean(prompt && target.composerText?.trim() && target.composerText !== prompt);
}

function workspaceDestination(workspace: Workspace, link: WorkspaceLink, promotedProject?: string) {
  const project = workspace.projects.find(project => !project.detached && (link.kind === "thread" ? project.id === link.projectID
    : promotedProject ? project.id === promotedProject : project.conversations.some(thread => thread.id === link.threadID)));
  const thread = project?.conversations.find(thread => thread.id === link.threadID);
  const isDraftLink = link.kind === "draft" && !promotedProject;
  if (!project || !thread || isDraftLink !== (thread.isDraft === true) || (isDraftLink && thread.archived)) {
    throw new Error(isDraftLink ? t("The linked draft is unavailable.", "リンク先の下書きを利用できません。")
      : t("The linked thread is unavailable.", "リンク先のスレッドを利用できません。"));
  }
  if (thread.archived) throw new Error(t("The linked thread is archived. Restore it from the archive and try again.",
    "リンク先のスレッドはアーカイブされています。アーカイブから復元してやり直してください。"));
  return { project, thread };
}

function linkedPullRequestThread(workspace: Workspace, link: PullRequestLink): LinkedThread | undefined {
  const matches = workspace.projects.filter(project => !project.detached).flatMap(project => project.conversations.flatMap(thread =>
    !thread.archived && thread.linkedPullRequests?.some(item => item.reference === link.url) ? [{ project, thread }] : []));
  const found = matches.sort((a, b) => (b.thread.lastActiveAt ?? -Infinity) - (a.thread.lastActiveAt ?? -Infinity))[0];
  if (!found) return;
  const { project, thread } = found;
  try {
    if (!noPendingCheckout(thread) || thread.composerSubmission) throw changedThread();
    const directory = projectFolder(workingDirectory(project, thread));
    return { projectID: project.id, threadID: thread.id, title: thread.title, directory: directory.path, folderID: directory.id, composerText: thread.composerText };
  } catch {
    throw new Error(t("The linked thread’s checkout or composer is unavailable.", "リンク先のスレッドのチェックアウトまたは入力欄を利用できません。"));
  }
}

export function createLinkService(options: LinkServiceOptions) {
  const { state, turns, emit, copy, readClipboard, scheme } = options;
  const env = options.env ?? process.env;
  const ghq = createGhq(env);
  let active: ActiveReview | undefined;
  let lastOpened: PromptLink | undefined;
  let linkError: string | undefined;
  let opening: AbortController | undefined;
  let disposed = false;
  let previous = state.workspace();
  const promotedDrafts = new Map<string, string>();
  const unsubscribe = state.subscribe(({ workspace }) => {
    if (previous === workspace) return;
    const drafts = new Set(previous.projects.flatMap(project => project.conversations.filter(thread => thread.isDraft).map(thread => thread.id)));
    for (const project of workspace.projects) {
      for (const thread of project.conversations) {
        if (!thread.isDraft && drafts.has(thread.id)) promotedDrafts.set(thread.id, project.id);
      }
    }
    previous = workspace;
  });

  function current(): Extract<LinkEvent, { type: "state" }> {
    const view: LinkState = { review: active?.view, error: linkError };
    return { type: "state", state: view };
  }

  function publish() {
    const value = current();
    if (!disposed) emit(value);
    return value;
  }

  const setView = (review: ActiveReview, patch: Partial<ReviewState>) => {
    review.view = { ...review.view, ...patch };
    return publish();
  };

  function requireReview(id?: string) {
    if (disposed || !active || active.view.id !== id) throw missingReview();
    return active;
  }

  function releaseTargets(review: ActiveReview) {
    closeCheckout(review.checkout);
    review.checkout = undefined;
    review.thread = undefined;
    for (const candidate of review.projects.values()) candidate.folder.close();
    review.projects.clear();
  }

  function clearReview(review: ActiveReview) {
    review.operation?.abort();
    releaseTargets(review);
    if (active === review) active = undefined;
  }

  function requireNavigation() {
    const { thread } = selected(state.workspace());
    if (options.canNavigate?.() === false || (thread && (state.busy(thread.id) || thread.worktreeLaunch))) {
      throw new Error(t("Finish the current operation or queued message edit and try the link again.",
        "現在の操作またはキュー内のメッセージの編集を完了してから、リンクを開き直してください。"));
    }
  }

  function requireLinkNavigation() {
    if (active?.view.activity === "checkout" || active?.view.activity === "open") throw missingReview();
    requireNavigation();
  }

  function finish(review: ActiveReview, threadID?: string): LinkResponse {
    if (threadID) lastOpened = review.view.link;
    clearReview(review);
    linkError = undefined;
    const response = publish();
    return threadID ? { type: "opened", threadID } : response;
  }

  function validateReview(review: ActiveReview, signal: AbortSignal) {
    signal.throwIfAborted();
    if (active !== review || disposed || opening || review.view.alreadyOpened) throw missingReview();
  }

  async function runReview(id: string, activity: NonNullable<ReviewState["activity"]>,
    run: (review: ActiveReview, signal: AbortSignal) => Promise<LinkResponse | void>): Promise<LinkResponse> {
    const review = requireReview(id);
    if (review.operation || review.view.alreadyOpened) throw missingReview();
    const operation = new AbortController();
    review.operation = operation;
    setView(review, { activity, error: undefined });
    let result: LinkResponse | void = undefined;
    try {
      validateReview(review, operation.signal);
      result = await run(review, operation.signal);
    } catch (error) {
      if (!operation.signal.aborted && active === review) setView(review, { error: errorText(error) });
    } finally {
      review.operation = undefined;
      if (!disposed && active === review) setView(review, { activity: undefined });
    }
    return result ?? current();
  }

  function scopeError(link: WorkspaceLink) {
    return new Error(link.kind === "draft" ? t("This draft link belongs to a different HiveVibe Code workspace.", "この下書きリンクは別の HiveVibe Code ワークスペースに属しています。")
      : t("This thread link belongs to a different HiveVibe Code workspace.", "このスレッドリンクは別の HiveVibe Code ワークスペースに属しています。"));
  }

  async function openWorkspaceLink(link: WorkspaceLink): Promise<LinkResponse> {
    opening?.abort();
    const navigation = new AbortController();
    opening = navigation;
    try {
      const { threadLinkScope } = state.snapshot();
      if (!threadLinkScope || threadLinkScope !== link.workspace) throw scopeError(link);
      const before = state.workspace();
      const selection = selectionKey(before);
      const promoted = link.kind === "draft" ? promotedDrafts.get(link.threadID) : undefined;
      const { project, thread } = workspaceDestination(before, link, promoted);
      const directory = workingDirectory(project, thread);
      const id = folderID(directory);
      const current = selected(before).thread?.id === thread.id;
      if ((!noPendingCheckout(thread) && !thread.isDraft) || (!id && !thread.importedPiSessionID)) {
        throw new Error(t("The linked checkout is unavailable.", "リンク先のチェックアウトを利用できません。"));
      }
      if (!current) {
        requireLinkNavigation();
        if (!thread.isDraft && !(await turns.history(thread.id)).length) throw missingHistory();
        navigation.signal.throwIfAborted();
        requireLinkNavigation();
        state.edit(workspace => {
          const live = workspaceDestination(workspace, link, promoted);
          if (selectionKey(workspace) !== selection || !isDeepStrictEqual(live.thread, thread) ||
              live.project.id !== project.id || workingDirectory(live.project, live.thread) !== directory || folderID(directory) !== id) throw changedThread();
          openThread(workspace, live.project, live.thread);
          workspace.welcomeCompleted = true;
        });
      }
      linkError = undefined;
      publish();
      return { type: "opened", threadID: thread.id };
    } catch (error) {
      if (navigation.signal.aborted || disposed) return { type: "ignored" };
      throw error;
    } finally {
      if (opening === navigation) opening = undefined;
    }
  }

  async function receive(raw: string): Promise<LinkResponse> {
    if (disposed) return { type: "ignored" };
    try {
      const link = parseLink(raw);
      if (!link) return { type: "ignored" };
      if ("type" in link) {
        if (link.projectID && !state.workspace().projects.some(project => project.id === link.projectID && !project.detached)) {
          throw new Error(t("The linked project is unavailable in this workspace.", "このワークスペースでは、リンク先のプロジェクトを利用できません。"));
        }
        linkError = undefined;
        publish();
        emit(link);
        return link;
      }
      if (link.kind === "thread" || link.kind === "draft") return await openWorkspaceLink(link);
      if (active && !isDeepStrictEqual(active.view.link, link)) {
        throw new Error(t("Finish reviewing the current prompt and open the other link again.",
          "現在のプロンプトの確認が終わってから、別のリンクを開き直してください。"));
      }
      active ??= { view: { id: newID(), link, alreadyOpened: isDeepStrictEqual(link, lastOpened) }, projects: new Map() };
      linkError = undefined;
      return publish();
    } catch (error) {
      if (!disposed) linkError = errorText(error);
      return publish();
    }
  }

  async function findProjects(review: ActiveReview, signal: AbortSignal) {
    const repository = review.view.link.repository;
    releaseTargets(review);
    if (!repository) return [];
    const lastActivity = (project: Project) => project.conversations.reduce((time, thread) => Math.max(time, thread.lastActiveAt ?? -Infinity), project.createdAt ?? -Infinity);
    const projects = state.workspace().projects.filter(project => !project.kind && !project.detached)
      .sort((a, b) => lastActivity(b) - lastActivity(a));
    for (const project of projects) {
      validateReview(review, signal);
      let candidate: RegisteredProject | undefined;
      try {
        candidate = registeredProject(project);
        const repo = new GitRepository(projectGit(state.store.root, state.workspace(), project, env));
        await assertRepository(repo, repository, signal);
        validateReview(review, signal);
        liveProject(state.workspace(), candidate);
        review.projects.set(project.id, candidate);
        candidate = undefined;
      } catch { validateReview(review, signal); }
      finally { candidate?.folder.close(); }
    }
    return [...review.projects.values()].map(candidate => candidate.display);
  }

  async function modelFor(link: PromptLink, project?: Project) {
    const data = state.workspace();
    const inherited = effectiveModel(data, project);
    const hint = link.kind === "new" ? link.modelHint : undefined;
    const profile = [inherited, data.model].find(model => model.provider === hint?.provider);
    if (!hint || !profile || data.providers?.[profile.provider]?.enabled === false) return inherited;
    const requested = hint.model ?? profile.model;
    if (!options.resolveModel) return requested === profile.model ? profile : inherited;
    try {
      const model = await options.resolveModel({ provider: hint.provider, model: requested, account: account(profile) }, profile);
      return model.provider === hint.provider && model.model === requested ? model : inherited;
    } catch { return inherited; }
  }

  function validateDraft(model: ModelSettings, prompt: string, project?: Project) {
    return options.validateDraft ? options.validateDraft(model, prompt) : turns.validatePrompt(project, prompt);
  }

  async function draftModel(link: PromptLink, prompt: string, project?: Project) {
    const model = await modelFor(link, project);
    await validateDraft(model, prompt, project);
    return model;
  }

  function setDraft(workspace: Workspace, project: Project | undefined, thread: Conversation, model: ModelSettings, prompt: string) {
    thread.composerText = prompt || undefined;
    if (!isDeepStrictEqual(model, effectiveModel(workspace, project))) thread.modelSelection = model;
    workspace.welcomeCompleted = true;
  }

  async function openScratch(review: ActiveReview, signal: AbortSignal) {
    requireNavigation();
    const link = review.view.link;
    if (link.kind === "pullRequest" && review.view.target?.kind !== "missingProject") throw missingReview();
    const prompt = link.kind === "pullRequest" ? [link.prompt, link.url].filter(Boolean).join("\n\n") : link.prompt;
    const model = await draftModel(link, prompt);
    validateReview(review, signal);
    requireNavigation();
    const id = newThread(state, null, { reuse: false, configure: (workspace, thread) => setDraft(workspace, undefined, thread, model, prompt) });
    return finish(review, id);
  }

  async function openProject(review: ActiveReview, projectID: string, confirmationID: string, signal: AbortSignal) {
    requireNavigation();
    const link = review.view.link;
    const candidate = review.projects.get(projectID);
    if (link.kind !== "new" || candidate?.display.confirmationID !== confirmationID || !link.repository) throw projectChanged();
    const project = liveProject(state.workspace(), candidate);
    const model = await draftModel(link, link.prompt, project);
    const repo = new GitRepository(projectGit(state.store.root, state.workspace(), project, env));
    await assertRepository(repo, link.repository, signal);
    validateReview(review, signal);
    requireNavigation();
    const id = newThread(state, projectID, { reuse: false, configure: (workspace, thread) => {
      const live = liveProject(workspace, candidate);
      setDraft(workspace, live, thread, model, link.prompt);
    } });
    return finish(review, id);
  }

  async function resolvePullRequest(review: ActiveReview, signal: AbortSignal) {
    const link = review.view.link;
    if (link.kind !== "pullRequest") throw missingReview();
    releaseTargets(review);
    setView(review, { target: undefined });
    const thread = linkedPullRequestThread(state.workspace(), link);
    if (thread) {
      review.thread = thread;
      setView(review, { target: { kind: "thread", confirmationID: newID(), threadID: thread.threadID, title: thread.title, directory: thread.directory,
        needsReplacement: hasDraftConflict(thread, link.prompt) } });
      return;
    }
    const [first] = await findProjects(review, signal);
    validateReview(review, signal);
    if (!first) { setView(review, { target: { kind: "missingProject" } }); return; }
    const candidate = review.projects.get(first.id)!;
    const checkout = await reviewCheckout(state, candidate, link, env, signal, options.runGithub);
    try {
      validateReview(review, signal);
      presentCheckout(review, checkout);
    } catch (error) {
      closeCheckout(checkout);
      throw error;
    }
  }

  function presentCheckout(review: ActiveReview, checkout: ReviewedCheckout) {
    closeCheckout(review.checkout);
    review.checkout = checkout;
    setView(review, { target: { kind: "checkout", confirmationID: newID(), project: checkout.candidate.display, root: checkout.root.path, title: checkout.detail.title,
      head: checkout.detail.headSha, branch: checkout.detail.headBranch } });
  }

  async function openPullRequestThread(review: ActiveReview, confirmationID: string, replaceDraft: boolean, signal: AbortSignal) {
    requireNavigation();
    const link = review.view.link;
    const target = review.thread;
    if (link.kind !== "pullRequest" || !target || review.view.target?.kind !== "thread" || review.view.target.confirmationID !== confirmationID) throw missingReview();
    const before = state.workspace();
    const selection = selectionKey(before);
    if (!isDeepStrictEqual(linkedPullRequestThread(before, link), target)) throw changedThread();
    const { project, thread } = locate(before, target.threadID);
    const replace = !!link.prompt && (replaceDraft || !hasDraftConflict(target, link.prompt));
    if (replace && (thread.importedPiSessionID || thread.providerSubagent)) throw changedThread();
    if (replace) await validateDraft(effectiveModel(before, project, thread), link.prompt, project);
    if (!thread.isDraft && !(await turns.history(thread.id)).length) throw missingHistory();
    validateReview(review, signal);
    requireNavigation();
    state.edit(workspace => {
      if (selectionKey(workspace) !== selection || !isDeepStrictEqual(linkedPullRequestThread(workspace, link), target)) throw changedThread();
      const current = locate(workspace, target.threadID);
      if (!isDeepStrictEqual(current.thread, thread) || state.busy(thread.id)) throw changedThread();
      if (replace) current.thread.composerText = link.prompt;
      openThread(workspace, current.project, current.thread);
      workspace.welcomeCompleted = true;
    });
    return finish(review, thread.id);
  }

  async function checkoutPullRequest(review: ActiveReview, confirmationID: string, signal: AbortSignal) {
    requireNavigation();
    const link = review.view.link;
    const reviewed = review.checkout;
    if (link.kind !== "pullRequest" || !reviewed || review.view.target?.kind !== "checkout" || review.view.target.confirmationID !== confirmationID) throw missingReview();
    const selection = selectionKey(state.workspace());
    const validate = () => {
      validateReview(review, signal);
      requireNavigation();
      if (selectionKey(state.workspace()) !== selection) throw changedThread();
      if (linkedPullRequestThread(state.workspace(), link)) {
        throw new Error(t("A thread is already linked to this pull request. Refresh the link to open it.",
          "このプルリクエストには既にスレッドがリンクされています。リンクを更新して開いてください。"));
      }
    };
    const project = liveProject(state.workspace(), reviewed.candidate);
    await validateDraft(effectiveModel(state.workspace(), project), link.prompt, project);
    validate();
    const fresh = await reviewCheckout(state, reviewed.candidate, link, env, signal, options.runGithub);
    try {
      validate();
      if (fresh.root.path !== reviewed.root.path || fresh.gitDirectory.path !== reviewed.gitDirectory.path ||
          !reviewed.root.matches() || !reviewed.gitDirectory.matches()) throw projectChanged();
      if (fresh.detail.headSha !== reviewed.detail.headSha || fresh.detail.headBranch !== reviewed.detail.headBranch) {
        presentCheckout(review, fresh);
        setView(review, { error: t("The pull request head changed. Review the new commit and confirm again.",
          "プルリクエストのヘッドが変更されました。新しいコミットを確認してから、再度確定してください。") });
        return;
      }
      const result = await preparePullRequestCheckout({ state, link, reviewed: fresh, env, signal, validate });
      validate();
      const owner = result.checkout.owner;
      state.edit(workspace => {
        const live = liveProject(workspace, fresh.candidate);
        const model = effectiveModel(workspace, live);
        const watch = workspace.threadPullRequestPreferences?.watchNewLinksEnabled === true
          && Boolean(model.model.trim()) && (model.provider !== "local" || model.localTools === true);
        const thread: Conversation = { id: owner, title: "New thread", archived: false, isDraft: true,
          location: { worktree: { path: result.path, base: result.checkout.head } }, composerText: link.prompt || undefined,
          linkedPullRequests: [pullRequestMetadata(fresh.detail, watch)] };
        const pending = checkoutJournal(live).filter(item => item.checkout.owner !== owner);
        live.pendingPullRequestCheckouts = pending.length ? pending : undefined;
        live.conversations.unshift(thread);
        openThread(workspace, live, thread);
        workspace.welcomeCompleted = true;
      });
      return finish(review, owner);
    } finally {
      if (review.checkout !== fresh) closeCheckout(fresh);
    }
  }

  function cloneRemote(review: ActiveReview) {
    const link = review.view.link;
    const remote = link.repository && parseGhqRemote(`https://github.com/${link.repository}.git`);
    if (!remote) throw missingReview();
    return remote;
  }

  async function clonePreview(review: ActiveReview, signal: AbortSignal) {
    if (review.view.link.kind === "pullRequest" ? review.view.target?.kind !== "missingProject" : review.view.projects?.length !== 0) throw missingReview();
    const remote = cloneRemote(review);
    const catalog = await ghq.list();
    validateReview(review, signal);
    const destination = ghqRepository(catalog, remote)?.path ?? (catalog ? join(catalog.root, remote.relativePath) : remote.relativePath);
    setView(review, { clone: { confirmationID: newID(), remote: remote.argument, destination }, error: catalog ? undefined : ghqUnavailable });
  }

  async function cloneProject(review: ActiveReview, confirmationID: string, signal: AbortSignal) {
    requireNavigation();
    if (review.view.clone?.confirmationID !== confirmationID) throw missingReview();
    const remote = cloneRemote(review);
    const link = review.view.link;
    const repository = link.repository;
    if (!repository) throw missingReview();
    const catalog = await ghq.list();
    validateReview(review, signal);
    if (!catalog) throw new Error(ghqUnavailable);
    const destination = ghqRepository(catalog, remote)?.path ?? join(catalog.root, remote.relativePath);
    if (destination !== review.view.clone.destination) {
      setView(review, { clone: { confirmationID: newID(), remote: remote.argument, destination } });
      throw new Error(t("The clone destination changed. Review it and confirm again.", "クローン先が変更されました。確認してから、再度確定してください。"));
    }
    const cloned = await ghq.get(remote, signal);
    validateReview(review, signal);
    const folder = projectFolder(cloned.path);
    if (folder.path !== projectFolder(destination).path) {
      throw new Error(t("The clone destination changed. Find the repository again.", "クローン先が変更されました。リポジトリを検索し直してください。"));
    }
    const existing = state.workspace().projects.find(project => folderID(project.path) === folder.id);
    if (existing?.kind || (existing && link.kind === "pullRequest")) {
      throw new Error(t("That folder already belongs to a project.", "そのフォルダは既にプロジェクトに登録されています。"));
    }
    const project: Project = existing ?? { id: newID(), title: basename(folder.path), path: folder.path, createdAt: now(), conversations: [] };
    const candidate = registeredProject(project);
    try {
      const repo = new GitRepository(projectGit(state.store.root, state.workspace(), project, env));
      const model = link.kind === "new" ? await draftModel(link, link.prompt, project) : undefined;
      await assertRepository(repo, repository, signal);
      validateReview(review, signal);
      requireNavigation();
      let id: string | undefined;
      state.edit(workspace => {
        const live = workspace.projects.find(item => folderID(item.path) === folder.id);
        if (!candidate.folder.matches() || folderID(folder.path) !== folder.id || live?.id !== existing?.id) throw projectChanged();
        const registered = live ?? project;
        if (!live) workspace.projects.push(registered);
        delete registered.detached;
        if (link.kind === "new" && model) {
          const thread = createThread(workspace, registered);
          setDraft(workspace, registered, thread, model, link.prompt);
          id = thread.id;
        }
      });
      return finish(review, id);
    } finally { candidate.folder.close(); }
  }

  async function dispatch(raw: unknown): Promise<LinkResponse> {
    const request = linkRequest.parse(raw);
    if (disposed) return { type: "ignored" };
    switch (request.action) {
      case "state": return current();
      case "open": return receive(request.url);
      case "openClipboard":
        try { return await openWorkspaceLink(parseWorkspaceLink(await readClipboard())); }
        catch (error) { linkError = errorText(error); return publish(); }
      case "dismissError": linkError = undefined; return publish();
      case "copyThread": {
        const { project, thread } = locate(state.workspace(), request.threadID);
        if (project.detached || (thread.isDraft && thread.archived)) throw changedThread();
        if (!state.workspace().threadLinkID) state.edit(workspace => { workspace.threadLinkID = newID(); });
        const workspace = state.snapshot().threadLinkScope!;
        const link = { workspace, projectID: project.id, threadID: thread.id };
        const text = workspaceLinkText(thread.isDraft ? { kind: "draft", workspace, threadID: thread.id } : { kind: "thread", ...link }, scheme);
        await copy(text, thread.isDraft ? undefined : { link, title: thread.title });
        return { type: "copied", text };
      }
      case "copyThreadField": {
        const { project, thread } = locate(state.workspace(), request.threadID);
        const isDraft = thread.isDraft && !thread.archived;
        const directory = workingDirectory(project, thread);
        let text: string | undefined;
        if (request.field === "id") text = thread.id;
        if (request.field === "path") text = directory;
        if (request.field === "branch" && !project.kind) {
          const location = thread.location;
          if (location && "newWorktree" in location) text = isDraft ? displayRef(location.newWorktree.base) : undefined;
          else if (!isDraft || (location && "worktree" in location)) {
            const repo = new GitRepository(projectGit(state.store.root, state.workspace(), project, env, directory));
            text = await repo.branch();
          }
        }
        if (!text) throw new Error(request.field === "branch"
          ? t("This thread’s checkout has no current branch.", "このスレッドのチェックアウトには現在のブランチがありません。")
          : t("This thread has no workspace path to copy.", "このスレッドにはコピーできるワークスペースのパスがありません。"));
        await copy(text);
        return { type: "copied", text };
      }
      case "copyPrompt": {
        const text = shareablePromptURL(request.prompt, scheme);
        if (!text) throw new Error(t("This prompt can’t be shared as a link.", "このプロンプトをリンクとして共有できません。"));
        await copy(text);
        return { type: "copied", text };
      }
      case "dismiss": {
        const review = requireReview(request.reviewID);
        if (review.view.activity === "checkout" || review.view.activity === "open") throw missingReview();
        clearReview(review);
        linkError = undefined;
        return publish();
      }
      case "reopen": {
        const review = requireReview(request.reviewID);
        return setView(review, { alreadyOpened: false, error: undefined });
      }
      case "findProjects": return runReview(request.reviewID, "projects", async (review, signal) => {
        if (review.view.link.kind !== "new" || !review.view.link.repository) throw missingReview();
        setView(review, { projects: undefined });
        setView(review, { projects: await findProjects(review, signal) });
      });
      case "resolvePullRequest": return runReview(request.reviewID, "pullRequest", resolvePullRequest);
      case "scratch": return runReview(request.reviewID, "open", openScratch);
      case "project": return runReview(request.reviewID, "open", (review, signal) => openProject(review, request.projectID, request.confirmationID, signal));
      case "cloneInfo": return runReview(request.reviewID, "cloneInfo", clonePreview);
      case "closeClone": {
        const review = requireReview(request.reviewID);
        if (review.view.activity === "clone") { clearReview(review); return publish(); }
        if (review.operation) throw missingReview();
        return setView(review, { clone: undefined, error: undefined });
      }
      case "clone": return runReview(request.reviewID, "clone", (review, signal) => cloneProject(review, request.confirmationID, signal));
      case "checkout": return runReview(request.reviewID, "checkout", (review, signal) => checkoutPullRequest(review, request.confirmationID, signal));
      case "openPullRequestThread": return runReview(request.reviewID, "open",
        (review, signal) => openPullRequestThread(review, request.confirmationID, request.replaceDraft, signal));
    }
  }

  function dispose() {
    disposed = true;
    unsubscribe();
    opening?.abort();
    if (active) clearReview(active);
  }
  return { dispatch, receive, dispose };
}
