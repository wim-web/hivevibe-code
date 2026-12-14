import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, test, vi } from "vitest";
import { newID, selected, type ChatMessage, type Conversation, type Project, type Workspace } from "../domain";
import type { GithubCommand } from "../github/cli";
import { WorkspaceState } from "../main/state";
import { WorkspaceStore } from "../workspace/store";
import { checkoutJournal } from "./checkout";
import type { LinkEvent, ReviewState } from "./contract";
import { workspaceLinkText } from "./parse";
import { createLinkService } from "./service";

const exec = promisify(execFile);
const pullRequest = "hvc://new/v1?pr=fixture/repo/17&prompt=Please+review";
const pullRequestURL = "https://github.com/fixture/repo/pull/17";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture(options: Partial<Parameters<typeof createLinkService>[0]> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "hvc-links-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const repository = join(root, "repo");
  const home = join(root, "home");
  const mirror = join(root, "mirror");
  const template = join(root, "template");
  await Promise.all([mkdir(repository), mkdir(home), mkdir(mirror), mkdir(template)]);
  const env: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin", HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0",
    GIT_TEMPLATE_DIR: template, GIT_ALLOW_PROTOCOL: "file", GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.test",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.test",
  };
  async function git(args: string[], cwd = repository) { return (await exec("/usr/bin/git", args, { cwd, env })).stdout.trimEnd(); }
  await git(["init", "-b", "main"], mirror);
  await writeFile(join(mirror, "tracked.txt"), "initial\n");
  await git(["add", "tracked.txt"], mirror);
  await git(["commit", "-m", "Initial"], mirror);
  const firstHead = await git(["rev-parse", "HEAD"], mirror);
  await git(["clone", "--quiet", "--", mirror, repository], root);
  await git(["remote", "set-url", "origin", "https://github.com/fixture/repo.git"]);
  await git(["config", `url.${mirror}.insteadOf`, "https://github.com/fixture/repo.git"]);
  await writeFile(join(mirror, "tracked.txt"), "new commit\n");
  await git(["commit", "-am", "New PR revision"], mirror);
  const secondHead = await git(["rev-parse", "HEAD"], mirror);
  const store = new WorkspaceStore(join(root, "workspace"));
  cleanups.push(() => store.close());
  const draft: Conversation = { id: newID(), title: "Original draft", archived: false, isDraft: true, composerText: "Preserve my text" };
  const project: Project = { id: newID(), title: "Repository", path: repository, conversations: [draft], selectedConversation: draft.id };
  const data: Workspace = { projects: [project], selectedProject: project.id, threadLinkID: newID(),
    model: { provider: "local", model: "fixture", endpoint: "http://localhost:1234/v1", contextWindow: 8192 } };
  store.save(data);
  const state = new WorkspaceState(store, data);
  let clipboard = "";
  let head = firstHead;
  let responseURL = pullRequestURL;
  let canNavigate = true;
  const history = vi.fn<(id: string) => Promise<ChatMessage[]>>(async () => [{ id: "existing", role: "user", text: "History" }]);
  const copy = vi.fn(async (text: string) => { clipboard = text; });
  const validatePrompt = vi.fn(async () => {});
  const emit = vi.fn<(event: LinkEvent) => void>();
  const runGithub = vi.fn(async (command: GithubCommand) => {
    expect(command.program).toBe("gh");
    expect(command.args.slice(0, 4)).toEqual(["pr", "view", "17", "--json"]);
    expect(command.args.slice(-2)).toEqual(["--repo", "github.com/fixture/repo"]);
    expect(command.cwd).toBe(repository);
    return { stdout: JSON.stringify({ number: 17, title: "Fix fixture", state: "OPEN", isDraft: false, url: responseURL,
      headRefName: "feature", headRefOid: head, baseRefName: "main", baseRefOid: firstHead }) };
  });
  function service(extra: Partial<Parameters<typeof createLinkService>[0]> = {}) {
    const result = createLinkService({
      state, turns: { history, validatePrompt }, env, copy, readClipboard: async () => clipboard, emit, canNavigate: () => canNavigate,
      runGithub, ...options, ...extra,
    });
    cleanups.push(() => result.dispose());
    return result;
  }
  return { root, repository, state, store, draft, project, history, runGithub, git, env, service, copy, emit, firstHead, secondHead,
    setHead: (value: string) => { head = value; }, setResponseURL: (value: string) => { responseURL = value; },
    setClipboard: (value: string) => { clipboard = value; }, setNavigation: (value: boolean) => { canNavigate = value; } };
}

type Service = ReturnType<typeof createLinkService>;
async function review(service: Service): Promise<ReviewState> {
  const response = await service.dispatch({ action: "state" });
  if (response.type !== "state" || !response.state.review) throw new Error("Expected a link review");
  return response.state.review;
}
async function openReview(service: Service, link = pullRequest) {
  await service.receive(link);
  return review(service);
}
async function resolveCheckout(service: Service, reviewID: string) {
  await service.dispatch({ action: "resolvePullRequest", reviewID });
  const { target } = await review(service);
  if (target?.kind !== "checkout") throw new Error("Expected to review a checkout");
  return target;
}

test("duplicate delivery leaves drafts alone until the current review is confirmed", async () => {
  const model = { provider: "local", model: "fixture-model", endpoint: "http://localhost:1234/v1", contextWindow: 8192 };
  const resolveModel = vi.fn(async () => model);
  const validateDraft = vi.fn(async () => {});
  const f = await fixture({ resolveModel, validateDraft });
  const service = f.service();
  const link = "hvc-preview://new/v1?prompt=Keep+these+%E2%80%8Einstructions&provider=local&model=fixture-model";
  const index = await readFile(join(f.store.root, "workspace.json"));
  const first = await openReview(service, link);
  expect(first.link).toMatchObject({ prompt: "Keep these instructions", removedHiddenCharacters: true });
  expect(await openReview(service, link)).toEqual(first);
  const other = await service.receive("hvc://new/v1?prompt=another");
  expect(other).toMatchObject({ type: "state", state: { error: expect.stringContaining("current prompt") } });
  expect(await readFile(join(f.store.root, "workspace.json"))).toEqual(index);
  expect(resolveModel).not.toHaveBeenCalled();
  await service.dispatch({ action: "dismiss", reviewID: first.id });
  await expect(service.dispatch({ action: "scratch", reviewID: first.id })).rejects.toThrow();
  const accepted = await openReview(service, link);
  const response = await service.dispatch({ action: "scratch", reviewID: accepted.id });
  const saved = f.store.load();
  expect(response).toEqual({ type: "opened", threadID: selected(saved).thread?.id });
  expect(selected(saved).project?.kind).toBe("scratch");
  expect(selected(saved).thread).toMatchObject({ composerText: "Keep these instructions", isDraft: true, modelSelection: model });
  expect(saved.projects[0]?.conversations).toEqual([f.draft]);
  expect(validateDraft).toHaveBeenCalledWith(model, "Keep these instructions");
  expect(f.history).not.toHaveBeenCalled();
  expect(await openReview(service, link)).toMatchObject({ alreadyOpened: true });
  expect(await openReview(f.service(), link)).toMatchObject({ alreadyOpened: false });
});

test("copies scoped draft and thread links, opens promotions, and rejects wrong scopes and unavailable history", async () => {
  const f = await fixture();
  const service = f.service();
  const draftLink = await service.dispatch({ action: "copyThread", threadID: f.draft.id });
  expect(draftLink).toMatchObject({ type: "copied", text: expect.stringMatching(/^hvc-preview:\/\/draft\/v1\//) });
  expect(await service.dispatch({ action: "openClipboard" })).toEqual({ type: "opened", threadID: f.draft.id });
  const link = workspaceLinkText({ kind: "thread", workspace: f.state.snapshot().threadLinkScope!, projectID: f.project.id, threadID: f.draft.id }, "hvc");
  expect(await service.receive(link)).toMatchObject({ type: "state", state: { error: expect.stringContaining("unavailable") } });
  const wrong = link.replace(f.state.snapshot().threadLinkScope!, "a".repeat(64));
  expect(await service.receive(wrong)).toMatchObject({ type: "state", state: { error: expect.stringContaining("different") } });
  const other: Conversation = { id: newID(), title: "Another thread", archived: false, isDraft: true };
  f.state.edit(workspace => {
    workspace.projects[0]!.conversations[0]!.isDraft = false;
    workspace.projects[0]!.conversations.push(other);
    workspace.projects[0]!.selectedConversation = other.id;
  });
  f.history.mockResolvedValueOnce([]);
  expect(await service.dispatch({ action: "openClipboard" })).toMatchObject({ type: "state", state: { error: expect.stringContaining("history is missing") } });
  expect(selected(f.state.workspace()).thread?.id).toBe(other.id);
  expect(await service.dispatch({ action: "openClipboard" })).toEqual({ type: "opened", threadID: f.draft.id });
  const copied = await service.dispatch({ action: "copyThread", threadID: f.draft.id });
  expect(copied).toMatchObject({ type: "copied", text: expect.stringMatching(/^hvc-preview:\/\/thread\/v1\//) });
  expect(f.copy.mock.lastCall).toEqual([copied.type === "copied" && copied.text, { link: {
    workspace: f.state.snapshot().threadLinkScope, projectID: f.project.id, threadID: f.draft.id,
  }, title: f.draft.title }]);
  expect(await service.receive(`hvc://projects/${f.project.id}`)).toEqual({ type: "settings", page: "project", projectID: f.project.id });
  expect(f.emit).toHaveBeenLastCalledWith({ type: "settings", page: "project", projectID: f.project.id });
  f.state.edit(workspace => { workspace.projects[0]!.conversations[0]!.archived = true; });
  expect(await service.receive(link)).toMatchObject({ type: "state", state: { error: expect.stringContaining("archived") } });
  f.setClipboard("hvc://new/v1?prompt=do+not+open+from+this+menu");
  expect(await service.dispatch({ action: "openClipboard" })).toMatchObject({ type: "state", state: { review: undefined } });
});

test("a late thread lookup keeps the user’s new selection", async () => {
  const f = await fixture();
  const service = f.service();
  const threads = [newID(), newID()];
  f.state.edit(workspace => {
    for (const id of threads) workspace.projects[0]!.conversations.push({ id, title: "Submitted", isDraft: false, archived: false });
  });
  const wait = Promise.withResolvers<ChatMessage[]>();
  f.history.mockReturnValueOnce(wait.promise);
  const response = service.receive(workspaceLinkText({ kind: "thread", workspace: f.state.snapshot().threadLinkScope!, projectID: f.project.id, threadID: threads[0]! }));
  f.state.edit(workspace => { workspace.projects[0]!.selectedConversation = threads[1]; });
  wait.resolve([{ id: "existing", role: "user", text: "Late history" }]);
  expect(await response).toMatchObject({ type: "state", state: { error: expect.stringContaining("changed") } });
  expect(selected(f.state.workspace()).thread?.id).toBe(threads[1]);
});

test("registered destination confirmation rejects changed remote and replacement folder", async () => {
  const f = await fixture();
  const service = f.service();
  const { id: reviewID } = await openReview(service, "hvc://new/v1?prompt=Linked&repo=fixture/repo");
  await service.dispatch({ action: "findProjects", reviewID });
  const [project] = (await review(service)).projects!;
  expect(project?.path).toBe(f.repository);
  const input = { action: "project", reviewID, projectID: f.project.id, confirmationID: project!.confirmationID };
  await f.git(["remote", "set-url", "origin", "https://github.com/other/repo"]);
  expect(await service.dispatch(input)).toMatchObject({ type: "state", state: { review: { error: expect.stringContaining("changed") } } });
  await f.git(["remote", "set-url", "origin", "https://github.com/fixture/repo.git"]);
  const displaced = join(f.root, "displaced");
  await rename(f.repository, displaced);
  await f.git(["clone", "--quiet", "--", displaced, f.repository], f.root);
  await f.git(["remote", "set-url", "origin", "https://github.com/fixture/repo.git"]);
  expect(await service.dispatch(input)).toMatchObject({ type: "state", state: { review: { error: expect.stringContaining("changed") } } });
  expect(selected(f.state.workspace()).thread).toEqual(f.draft);
  await service.dispatch({ action: "findProjects", reviewID });
  const [next] = (await review(service)).projects!;
  expect(next?.confirmationID).not.toBe(project?.confirmationID);
  expect(await service.dispatch(input)).toMatchObject({ type: "state", state: { review: { error: expect.stringContaining("changed") } } });
  expect(await service.dispatch({ ...input, confirmationID: next!.confirmationID })).toMatchObject({ type: "opened" });
  expect(selected(f.store.load()).thread).toMatchObject({ isDraft: true, composerText: "Linked" });
  expect(f.state.workspace().projects[0]?.conversations).toContainEqual(f.draft);
});

test("PR review uses existing thread and only replaces the conflict on the explicit action", async () => {
  const f = await fixture();
  const service = f.service();
  f.state.editThread(f.draft.id, thread => { thread.linkedPullRequests = [{ reference: pullRequestURL, title: "Existing PR" }]; });
  const first = await openReview(service);
  await service.dispatch({ action: "resolvePullRequest", reviewID: first.id });
  const target = (await review(service)).target;
  if (target?.kind !== "thread") throw new Error("Expected existing PR thread");
  expect(target.needsReplacement).toBe(true);
  const action = { action: "openPullRequestThread", reviewID: first.id, confirmationID: target.confirmationID };
  f.state.editThread(f.draft.id, thread => { thread.composerText = "Newer text"; });
  expect(await service.dispatch({ ...action, replaceDraft: true })).toMatchObject({ type: "state", state: { review: { error: expect.stringContaining("changed") } } });
  await service.dispatch({ action: "resolvePullRequest", reviewID: first.id });
  const refreshed = (await review(service)).target;
  if (refreshed?.kind !== "thread") throw new Error("Expected refreshed PR thread");
  expect(await service.dispatch({ ...action, confirmationID: refreshed.confirmationID, replaceDraft: false })).toEqual({ type: "opened", threadID: f.draft.id });
  expect(selected(f.state.workspace()).thread?.composerText).toBe("Newer text");
  const repeated = await openReview(service);
  expect(repeated.alreadyOpened).toBe(true);
  await service.dispatch({ action: "reopen", reviewID: repeated.id });
  await service.dispatch({ action: "resolvePullRequest", reviewID: repeated.id });
  const targetAgain = (await review(service)).target;
  if (targetAgain?.kind !== "thread") throw new Error("Expected reopened PR thread");
  await service.dispatch({ ...action, reviewID: repeated.id, confirmationID: targetAgain.confirmationID, replaceDraft: true });
  expect(selected(f.store.load()).thread?.composerText).toBe("Please review");
  expect(f.history).not.toHaveBeenCalled();
  expect(f.runGithub).not.toHaveBeenCalled();
});

test("PR checkout reconfirms a moved head and resumes only a clean owned worktree", async () => {
  const f = await fixture();
  const service = f.service();
  const { id: reviewID } = await openReview(service);
  const original = await f.git(["worktree", "list", "--porcelain"]);
  const first = await resolveCheckout(service, reviewID);
  expect(first.head).toBe(f.firstHead);
  expect(await f.git(["worktree", "list", "--porcelain"])).toBe(original);
  f.setHead(f.secondHead);
  const originalAction = { action: "checkout", reviewID, confirmationID: first.confirmationID };
  expect(await service.dispatch(originalAction)).toMatchObject({ type: "state", state: { review: { error: expect.stringContaining("head changed") } } });
  await expect(f.git(["cat-file", "-t", f.secondHead])).rejects.toThrow();
  expect(await f.git(["worktree", "list", "--porcelain"])).toBe(original);
  const replacement = (await review(service)).target;
  if (replacement?.kind !== "checkout") throw new Error("Expected new checkout preview");
  expect(replacement.head).toBe(f.secondHead);
  expect(await service.dispatch(originalAction)).toMatchObject({ type: "state", state: { review: { error: expect.stringContaining("current operation") } } });
  const hook = join(f.repository, ".git", "hooks", "reference-transaction");
  await mkdir(dirname(hook), { recursive: true });
  await writeFile(hook, '#!/bin/sh\nif [ "$1" = prepared ]; then\n  while read -r old new ref; do\n    case "$ref" in refs/heads/pi/pr-*) echo "fixture rejects PR branch" >&2; exit 1;; esac\n  done\nfi\n', { mode: 0o700 });
  const newAction = { ...originalAction, confirmationID: replacement.confirmationID };
  expect(await service.dispatch(newAction)).toMatchObject({ type: "state", state: { review: { error: expect.stringContaining("fixture rejects PR branch") } } });
  const [pending] = checkoutJournal(f.store.load().projects[0]!);
  expect(pending?.checkout.head).toBe(f.secondHead);
  expect(selected(f.store.load()).thread).toEqual(f.draft);
  expect(await f.git(["rev-parse", "HEAD"], pending!.checkout.path)).toBe(f.secondHead);
  await rm(hook);
  const edit = join(pending!.checkout.path, "keep-this-edit");
  await writeFile(edit, "preserve\n");
  expect(await service.dispatch(newAction)).toMatchObject({ type: "state", state: { review: { error: expect.stringContaining("contains changes") } } });
  expect(await readFile(edit, "utf8")).toBe("preserve\n");
  expect(checkoutJournal(f.store.load().projects[0]!)).toEqual([pending]);
  await rm(edit);
  service.dispose();
  const fresh = f.service();
  const next = await openReview(fresh);
  const checkout = await resolveCheckout(fresh, next.id);
  expect(await fresh.dispatch({ action: "checkout", reviewID: next.id, confirmationID: checkout.confirmationID })).toEqual({
    type: "opened", threadID: pending!.checkout.owner,
  });
  const saved = f.store.load();
  expect(saved.projects[0]?.conversations).toContainEqual(f.draft);
  expect(checkoutJournal(saved.projects[0]!)).toEqual([]);
  expect(selected(saved).thread).toMatchObject({ isDraft: true, composerText: "Please review", location: { worktree: { path: pending!.checkout.path, base: f.secondHead } },
    linkedPullRequests: [{ reference: pullRequestURL, snapshot: { head: f.secondHead } }] });
  expect(await f.git(["rev-parse", "HEAD"])).toBe(f.firstHead);
  expect(await readFile(join(f.repository, "tracked.txt"), "utf8")).toBe("initial\n");
  expect((await f.git(["worktree", "list", "--porcelain"])).split("worktree ").length).toBe(3);
}, 20_000);

test("a wrong GitHub response, a changed fetch remote, and blocked navigation cannot mutate a checkout", async () => {
  const f = await fixture();
  const service = f.service();
  const first = await openReview(service);
  f.setResponseURL("https://github.com/other/repo/pull/17");
  expect(await service.dispatch({ action: "resolvePullRequest", reviewID: first.id })).toMatchObject({ type: "state", state: { review: { error: expect.stringContaining("does not match") } } });
  f.setResponseURL(pullRequestURL);
  const target = await resolveCheckout(service, first.id);
  const worktrees = await f.git(["worktree", "list", "--porcelain"]);
  const checkout = { action: "checkout", reviewID: first.id, confirmationID: target.confirmationID };
  f.setNavigation(false);
  expect(await service.dispatch(checkout)).toMatchObject({ type: "state", state: { review: { error: expect.stringContaining("current operation") } } });
  f.setNavigation(true);
  await f.git(["remote", "set-url", "origin", "https://github.com/other/repo"]);
  expect(await service.dispatch(checkout)).toMatchObject({ type: "state", state: { review: { error: expect.stringContaining("changed") } } });
  expect(await f.git(["worktree", "list", "--porcelain"])).toBe(worktrees);
  expect(checkoutJournal(f.state.workspace().projects[0]!)).toEqual([]);
  expect(selected(f.state.workspace()).thread).toEqual(f.draft);
});

test("a PR with no matching project can open as an unsent scratch draft", async () => {
  const f = await fixture();
  const service = f.service();
  await f.git(["remote", "remove", "origin"]);
  const { id: reviewID } = await openReview(service, "hvc://new/v1?pr=fixture/repo/17");
  expect(await service.dispatch({ action: "resolvePullRequest", reviewID })).toMatchObject({ type: "state", state: { review: { target: { kind: "missingProject" } } } });
  expect(await service.dispatch({ action: "scratch", reviewID })).toMatchObject({ type: "opened" });
  expect(selected(f.store.load()).project?.kind).toBe("scratch");
  expect(selected(f.store.load()).thread?.composerText).toBe(pullRequestURL);
  expect(f.runGithub).not.toHaveBeenCalled();
});

test("dismissing a pending PR lookup cannot update a later prompt review", async () => {
  const f = await fixture();
  const began = Promise.withResolvers<AbortSignal | undefined>();
  const done = Promise.withResolvers<{ stdout: string }>();
  const service = f.service({ runGithub(command) { began.resolve(command.signal); return done.promise; } });
  const { id: reviewID } = await openReview(service);
  const lookup = service.dispatch({ action: "resolvePullRequest", reviewID });
  const signal = await began.promise;
  await service.dispatch({ action: "dismiss", reviewID });
  expect(signal?.aborted).toBe(true);
  const next = await openReview(service, "hvc://new/v1?prompt=Other+prompt");
  done.resolve({ stdout: "{}" });
  await lookup;
  expect(await review(service)).toEqual(next);
  expect(selected(f.store.load()).thread).toEqual(f.draft);
});

test("ghq cloning requires explicit confirmation and stores the new prompt without replacing a draft", async () => {
  const f = await fixture();
  const ghqRoot = join(f.root, "ghq");
  const destination = join(ghqRoot, "github.com", "fixture", "repo");
  const ghq = join(f.root, "ghq-fixture");
  const cloned = join(f.root, "ghq-log");
  await mkdir(ghqRoot);
  await writeFile(ghq, `#!/bin/sh
case "$1" in
  root) printf '%s\n' "$HVC_FIXTURE_GHQ_ROOT" ;;
  list) if [ -d "$HVC_FIXTURE_GHQ_DESTINATION" ]; then printf '%s\n' "$HVC_FIXTURE_GHQ_DESTINATION"; fi ;;
  get)
    test "$2" = https://github.com/fixture/repo.git || exit 1
    mkdir -p "$(dirname "$HVC_FIXTURE_GHQ_DESTINATION")" || exit 2
    cp -R "$HVC_FIXTURE_GHQ_SOURCE" "$HVC_FIXTURE_GHQ_DESTINATION" || exit 3
    printf '%s\n' "$2" > "$HVC_FIXTURE_GHQ_LOG" ;;
  *) exit 5 ;;
esac
`, { mode: 0o700 });
  const service = f.service({ env: { ...f.env, HVC_TEST_GHQ: ghq, HVC_FIXTURE_GHQ_ROOT: ghqRoot,
    HVC_FIXTURE_GHQ_DESTINATION: destination, HVC_FIXTURE_GHQ_LOG: cloned, HVC_FIXTURE_GHQ_SOURCE: f.repository } });
  f.state.edit(workspace => { workspace.projects[0]!.detached = true; });
  const { id: reviewID } = await openReview(service, "hvc://new/v1?prompt=Linked&repo=fixture/repo");
  await service.dispatch({ action: "findProjects", reviewID });
  expect((await review(service)).projects).toEqual([]);
  await service.dispatch({ action: "cloneInfo", reviewID });
  const preview = (await review(service)).clone;
  expect(preview).toMatchObject({ remote: "https://github.com/fixture/repo.git", destination });
  await expect(readFile(cloned)).rejects.toMatchObject({ code: "ENOENT" });
  const response = await service.dispatch({ action: "clone", reviewID, confirmationID: preview?.confirmationID });
  expect(response).toMatchObject({ type: "opened" });
  expect(await readFile(cloned, "utf8")).toBe("https://github.com/fixture/repo.git\n");
  const saved = f.store.load();
  expect(selected(saved).project?.path).toBe(destination);
  expect(selected(saved).thread).toMatchObject({ isDraft: true, composerText: "Linked" });
  expect(saved.projects[0]?.conversations).toEqual([f.draft]);
});
