import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gitRequest, type GitStatus, type PendingCheckout, type WorkspaceSelection } from "./contract";
import { createGitService, type GitContext, type GitServiceDependencies } from "./service";
import { discardPendingCheckout, prepareWorktree } from "./worktree";

const exec = promisify(execFile);
const threadID = "12345678-4444-4444-4444-444444444444";
let fixture: string;
let root: string;
let env: NodeJS.ProcessEnv;
let context: GitContext;
let invoke: ReturnType<typeof createGitService>;

async function git(args: string[], cwd = root): Promise<string> {
  return (await exec("/usr/bin/git", args, { cwd, env, maxBuffer: 2 * 1024 * 1024 })).stdout;
}

function service(options: Partial<GitServiceDependencies> = {}) {
  return createGitService({ resolve: () => context, ...options });
}

async function status(): Promise<GitStatus> {
  const response = await invoke({ action: "status", threadID });
  if (response.action !== "status") throw new Error("Expected status response");
  return response.status;
}

async function change(path: string, body: string, stage = false) {
  await writeFile(join(root, path), body);
  if (stage) await git(["--literal-pathspecs", "add", "--", path]);
}

beforeEach(async () => {
  fixture = await realpath(await mkdtemp(join(tmpdir(), "hvc-git-test-")));
  root = join(fixture, "repo");
  const home = join(fixture, "home");
  const template = join(fixture, "template");
  await Promise.all([mkdir(root), mkdir(home), mkdir(template)]);
  env = {
    PATH: "/usr/bin:/bin",
    HOME: home,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "0",
    GIT_TEMPLATE_DIR: template,
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.test",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.test",
    GIT_ALLOW_PROTOCOL: "file",
  };
  await git(["init", "-b", "main"]);
  await change("tracked.txt", "original\n", true);
  await change("excluded.txt", "base\n", true);
  await git(["commit", "-m", "Initial checkout"]);
  context = { cwd: root, projectPath: root, projectID: "project", worktreesRoot: join(fixture, "trees"), env, canChangeWorkspace: true };
  invoke = service();
});

afterEach(async () => { await rm(fixture, { recursive: true, force: true }); });

describe("Git status and selected commits", { timeout: 20_000 }, () => {
  it("counts new text files in the review without staging anything or counting binary data", async () => {
    await change("notes [1].md", "title\n\nbody");
    await change("thumbnail", "\0image\n");
    const initial = await status();
    const result = await invoke({ action: "changes", threadID, revision: initial.revision, scope: { kind: "changes" } });
    expect(result).toMatchObject({ action: "changes", insertions: 3, deletions: 0 });
    expect(initial.insertions).toBe(0);
    expect(await git(["diff", "--cached", "--name-only"])).toBe("");
  });

  it("uses literal paths and separates staged, unstaged, and untracked patches", async () => {
    await change("tracked.txt", "staged\n", true);
    await change("tracked.txt", "working\n");
    const path = "-new [notes]\t日本語.txt";
    await change(path, "untracked\n");
    const initial = await status();
    expect(initial.branch).toBe("main");
    expect(initial.files.map((file) => [file.path, file.indexStatus, file.worktreeStatus])).toEqual([
      ["tracked.txt", "M", "M"], [path, "?", "?"],
    ]);
    const readPatch = (fileID: string, stage: "staged" | "unstaged" | "all") => invoke({
      action: "patch", threadID, revision: initial.revision, fileID, stage, scope: { kind: "uncommitted" },
    });
    const staged = await readPatch("tracked.txt", "staged");
    const working = await readPatch("tracked.txt", "unstaged");
    const untracked = await readPatch(path + "\0?", "all");
    expect(staged.action === "patch" && staged.patch.text).toContain("+staged");
    expect(working.action === "patch" && working.patch.text).toContain("+working");
    expect(untracked.action === "patch" && untracked.patch.text).toContain("+untracked");
    await invoke({ action: "stage", threadID, revision: initial.revision, fileID: path + "\0?" });
    expect(await git(["diff", "--cached", "--name-only", "-z"])).toBe(path + "\0tracked.txt\0");
    await invoke({ action: "unstage", threadID, revision: initial.revision, fileID: path });
    expect(await git(["diff", "--cached", "--name-only", "-z"])).toBe("tracked.txt\0");
  });

  it("keeps excluded worktree files and unstages them after a typed commit", async () => {
    await change("tracked.txt", "new content\n");
    await change("excluded.txt", "excluded staged\n", true);
    await change("excluded.txt", "excluded working\n");
    await change("notes[1].txt", "untracked contents\n");
    const initial = await status();
    await invoke({
      action: "commit", threadID, revision: initial.revision, message: "Selected changes",
      fileIDs: ["tracked.txt", "notes[1].txt\0?"],
    });
    expect(await git(["show", "HEAD:tracked.txt"])).toBe("new content\n");
    expect(await git(["show", "HEAD:notes[1].txt"])).toBe("untracked contents\n");
    expect(await git(["show", "HEAD:excluded.txt"])).toBe("base\n");
    expect(await readFile(join(root, "excluded.txt"), "utf8")).toBe("excluded working\n");
    expect(await git(["diff", "--cached", "--name-only"])).toBe("");
  });

  it("keeps excluded staging after a generated commit", async () => {
    await change("tracked.txt", "new content\n");
    await change("excluded.txt", "excluded staged\n", true);
    await change("excluded.txt", "excluded working\n");
    invoke = service({
      generateCommit: async (_threadID, input) => {
        expect(input.patch).toContain("+new content");
        expect(input.patch).not.toContain("excluded");
        expect(input.relatedSubjects).toContain("Initial checkout");
        return "Generated subject\r\n\r\nBody on the next line";
      },
    });
    await invoke({ action: "commit", threadID, revision: (await status()).revision, fileIDs: ["tracked.txt"], message: "" });
    expect(await git(["log", "-1", "--format=%B"])).toBe("Generated subject\n\nBody on the next line\n\n");
    expect(await git(["show", ":excluded.txt"])).toBe("excluded staged\n");
    expect(await readFile(join(root, "excluded.txt"), "utf8")).toBe("excluded working\n");
  });

  it("keeps the original index when a reviewed file changes or a hook rejects a commit", async () => {
    await change("tracked.txt", "candidate\n");
    await change("excluded.txt", "existing staging\n", true);
    const initial = await status();
    invoke = service({ generateCommit: async () => { await change("tracked.txt", "changed after review\n"); return "Generated"; } });
    await expect(invoke({ action: "commit", threadID, revision: initial.revision, fileIDs: ["tracked.txt"], message: "" })).rejects.toThrow("selected changes changed");
    const hooks = join(root, ".git", "hooks");
    await mkdir(hooks);
    await writeFile(join(hooks, "commit-msg"), "#!/bin/sh\necho 'fixture hook rejected the commit' >&2\nexit 1\n", { mode: 0o700 });
    invoke = service({ generateCommit: async () => "Generated" });
    await expect(invoke({ action: "commit", threadID, revision: initial.revision, fileIDs: ["tracked.txt"], message: "" })).rejects.toThrow("fixture hook rejected");
    expect((await status()).head).toBe(initial.head);
    expect(await git(["show", ":excluded.txt"])).toBe("existing staging\n");
    expect(await git(["show", ":tracked.txt"])).toBe("original\n");
  });

  it("rejects a hook-written working tree change through the final reference guard", async () => {
    await change("tracked.txt", "candidate\n");
    const hooks = join(root, ".git", "hooks");
    await mkdir(hooks);
    await writeFile(join(hooks, "pre-commit"), "#!/bin/sh\nprintf 'hook content\\n' > tracked.txt\ngit add tracked.txt\n", { mode: 0o700 });
    invoke = service({ generateCommit: async () => "Generated" });
    const initial = await status();
    await expect(invoke({ action: "commit", threadID, revision: initial.revision, fileIDs: ["tracked.txt"], message: "" })).rejects.toThrow("selected changes or checkout changed");
    expect((await status()).head).toBe(initial.head);
    expect(await git(["show", ":tracked.txt"])).toBe("original\n");
  });

  it("cancels generation before modifying the index or the branch", async () => {
    await change("tracked.txt", "candidate\n");
    let writing!: () => void;
    const started = new Promise<void>((resolve) => { writing = resolve; });
    invoke = service({
      generateCommit: async (_thread, _input, signal) => {
        writing();
        return new Promise<string>((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
      },
    });
    const initial = await status();
    const commit = invoke({ action: "commit", threadID, revision: initial.revision, fileIDs: ["tracked.txt"], message: "", operationID: "writing" });
    const rejected = expect(commit).rejects.toThrow("generation cancelled");
    await started;
    await expect(invoke({ action: "progress", threadID })).resolves.toMatchObject({
      action: "progress", progress: { phase: "generating", operationID: "writing" },
    });
    await invoke({ action: "cancelCommit", threadID, operationID: "writing" });
    await rejected;
    await expect(invoke({ action: "progress", threadID })).resolves.toEqual({ action: "progress", progress: undefined });
    expect((await status()).head).toBe(initial.head);
    expect(await git(["diff", "--cached", "--name-only"])).toBe("");
  });

  it("rejects stale checkout revisions and extra IPC fields", async () => {
    const previous = await status();
    await git(["switch", "-c", "external"]);
    await expect(invoke({ action: "pull", threadID, revision: previous.revision })).rejects.toThrow("checkout changed");
    expect(gitRequest.safeParse({ action: "status", threadID, cwd: "/tmp/wrong" }).success).toBe(false);
    expect(gitRequest.safeParse({ action: "setWorkspace", threadID, choice: { kind: "local", path: "/tmp/wrong" } }).success).toBe(false);
  });

  it("shows commits and a base comparison while filtering whitespace-only edits", async () => {
    await git(["switch", "-c", "topic"]);
    await change("tracked.txt", "original\nnew line\n", true);
    await git(["commit", "-m", "Topic change"]);
    await change("excluded.txt", "base   \n");
    const current = await status();
    const review = await invoke({
      action: "changes", threadID, revision: current.revision, scope: { kind: "changes" }, ignoreWhitespace: true,
    });
    expect(review.action === "changes" && review.files.map((file) => file.path)).toEqual(["tracked.txt"]);
    expect(review.action === "changes" && review.baseRef).toBe("refs/heads/main");
    const history = await invoke({ action: "history", threadID, revision: current.revision });
    expect(history.action === "history" && history.commits.map((commit) => commit.subject)).toEqual(["Topic change"]);
    const patch = await invoke({
      action: "patch", threadID, revision: current.revision, scope: { kind: "commit", commit: current.head }, fileID: "tracked.txt",
    });
    expect(patch.action === "patch" && patch.patch.text).toContain("+new line");
    expect(review.action).toBe("changes");
    await git(["update-ref", "refs/heads/main", current.head!]);
    await expect(invoke({
      action: "patch", threadID, revision: current.revision, scope: { kind: "changes" },
      comparisonRevision: review.action === "changes" ? review.comparisonRevision : undefined,
    })).rejects.toThrow("comparison branch changed");
  });

  it("commits a selected rename without staging any other file", async () => {
    await git(["mv", "tracked.txt", "moved[1].txt"]);
    await change("excluded.txt", "excluded\n");
    const initial = await status();
    expect(initial.files.find((file) => file.path === "moved[1].txt")).toMatchObject({ originalPath: "tracked.txt", indexStatus: "R" });
    await invoke({ action: "commit", threadID, revision: initial.revision, fileIDs: ["moved[1].txt"], message: "Rename notes" });
    expect(await git(["show", "--format=", "--name-status", "--find-renames", "HEAD"])).toBe("R100\ttracked.txt\tmoved[1].txt\n");
    expect(await git(["show", "HEAD:excluded.txt"])).toBe("base\n");
  });

  it("creates an initial commit without mutating excluded additions", async () => {
    await git(["switch", "--orphan", "empty"]);
    await change("selected", "first contents\n");
    await change("excluded", "stage then unstage\n", true);
    const initial = await status();
    expect(initial.head).toBeUndefined();
    await invoke({ action: "commit", threadID, revision: initial.revision, fileIDs: ["selected\0?"], message: "First commit" });
    expect(await git(["ls-tree", "--name-only", "HEAD"])).toBe("selected\n");
    expect(await git(["diff", "--cached", "--name-only"])).toBe("");
    expect(await readFile(join(root, "excluded"), "utf8")).toBe("stage then unstage\n");
  });
});

describe("worktree preparation and branch switching", { timeout: 20_000 }, () => {
  it("pins before changing Git, retries, and removes only its clean worktree", async () => {
    let pinned!: PendingCheckout;
    let path!: string;
    const stop = new AbortController();
    const plan = { threadID, owner: "launch-owner" };
    await expect(prepareWorktree(context, plan, {
      signal: stop.signal,
      onTarget: (target) => { path = target; },
      onPinned: (checkout) => { pinned = checkout; stop.abort(new Error("cancelled after saving pin")); },
    })).rejects.toThrow("cancelled after saving pin");
    expect(await git(["worktree", "list"])).not.toContain(path);
    const prepared = await prepareWorktree(context, { ...plan, checkout: pinned });
    expect(prepared).toEqual({ location: { worktree: { path, base: "refs/heads/main" } } });
    expect((await git(["symbolic-ref", "--short", "HEAD"], path)).trim()).toBe("thread-12345678");
    expect((await git(["config", "--get", "branch.thread-12345678.t3-merge-base"], path)).trim()).toBe("main");
    const again = await prepareWorktree(context, { ...plan, checkout: pinned });
    expect(again).toEqual(prepared);
    await writeFile(join(path, "keep.txt"), "keep pending edits");
    await discardPendingCheckout(context, pinned, true);
    expect(await readFile(join(path, "keep.txt"), "utf8")).toBe("keep pending edits");
    await rm(join(path, "keep.txt"));
    await discardPendingCheckout(context, pinned, true);
    expect(await git(["worktree", "list"])).not.toContain(path);
    expect(await git(["branch", "--list", pinned.branch])).toBe("");
  });

  it("rejects a branch collision and a symlinked worktree parent without changing either", async () => {
    const plan = { threadID, owner: "other-owner" };
    await git(["branch", "thread-12345678"]);
    await expect(prepareWorktree(context, plan)).rejects.toThrow("already exists");
    await git(["branch", "-D", "thread-12345678"]);
    const external = join(fixture, "external");
    await mkdir(external);
    await mkdir(context.worktreesRoot);
    await symlink(external, join(context.worktreesRoot, context.projectID));
    await expect(prepareWorktree(context, plan)).rejects.toThrow("inside the worktree location");
  });

  it("moves only the thread when a branch already has a linked checkout", async () => {
    const path = join(fixture, "linked");
    await git(["worktree", "add", "-b", "linked", path, "HEAD"]);
    let saved: WorkspaceSelection | undefined;
    invoke = service({ setWorkspace: (_id, selection) => { saved = selection; } });
    const current = await status();
    await invoke({ action: "switchBranch", threadID, revision: current.revision, ref: "refs/heads/linked" });
    expect(saved).toEqual({ location: { worktree: { path } } });
    expect((await git(["branch", "--show-current"])).trim()).toBe("main");
    context = { ...context, protectedCheckouts: [path] };
    await expect(invoke({ action: "switchBranch", threadID, revision: current.revision, ref: "refs/heads/linked" })).rejects.toThrow("Finish worktree setup");
  });

  it("saves a draft workspace choice only for a branch or a verified listed worktree", async () => {
    let saved: WorkspaceSelection | undefined;
    invoke = service({ setWorkspace: (_id, selection) => { saved = selection; } });
    await expect(invoke({ action: "setWorkspace", threadID, choice: { kind: "existingWorktree", path: fixture } })).rejects.toThrow("no longer registered");
    expect(saved).toBeUndefined();
    await invoke({ action: "setWorkspace", threadID, choice: { kind: "newWorktree", branch: "feature/draft" } });
    expect(saved).toEqual({
      location: { newWorktree: { branch: "feature/draft", base: "refs/heads/main" } },
      startFromRemote: true,
    });
    await invoke({ action: "setWorkspace", threadID, choice: { kind: "newWorktree", cow: true } });
    expect(saved?.location).toEqual({ newWorktree: { branch: "thread-12345678", base: "refs/heads/main", cow: true } });
    await git(["branch", "release"]);
    context = { ...context, workspaceMode: "newWorktree", cow: true };
    await invoke({ action: "switchBranch", threadID, revision: (await status()).revision, ref: "refs/heads/release" });
    expect(saved?.location).toEqual({ newWorktree: { branch: "thread-12345678", base: "refs/heads/release", cow: true } });
    context = { ...context, canChangeWorkspace: false };
    await expect(invoke({ action: "setWorkspace", threadID, choice: { kind: "local" } })).rejects.toThrow("before the first message");
  });

  it("finds a draft’s moved worktree from the project checkout", async () => {
    const before = join(fixture, "old-location");
    const after = join(fixture, "new-location");
    await git(["worktree", "add", "-b", "moving", before, "HEAD"]);
    context = { ...context, cwd: before, workspaceMode: "worktree" };
    await git(["worktree", "move", before, after]);
    let chosen: WorkspaceSelection | undefined;
    invoke = service({ setWorkspace: (_id, selection) => { chosen = selection; } });
    const response = await invoke({ action: "branches", threadID });
    expect(response).toMatchObject({
      action: "branches", choices: { checkoutUnavailable: true, canChangeWorkspace: true, worktrees: [{ path: after, branch: "moving" }] },
    });
    await invoke({ action: "setWorkspace", threadID, choice: { kind: "existingWorktree", path: after } });
    expect(chosen).toEqual({ location: { worktree: { path: after } } });
  });

  it("fetches the pinned base, falls back to a missing remote branch, confirms default pushes, and pulls by fast-forward", async () => {
    const remote = join(fixture, "remote.git");
    await mkdir(remote);
    await git(["init", "--bare", "-b", "main"], remote);
    await git(["remote", "add", "origin", remote]);
    await git(["push", "-u", "origin", "main"]);
    await git(["remote", "set-head", "origin", "main"]);
    const peer = join(fixture, "peer");
    await git(["clone", remote, peer]);
    await writeFile(join(peer, "tracked.txt"), "remote tip\n");
    await git(["commit", "-am", "Remote tip"], peer);
    await git(["push"], peer);
    const peerHead = (await git(["rev-parse", "HEAD"], peer)).trim();
    let pinned!: PendingCheckout;
    const prepared = await prepareWorktree(context, { threadID, owner: "remote-owner" }, {
      onPinned: (checkout) => { pinned = checkout; },
    });
    expect(pinned.head).toBe(peerHead);
    expect(pinned.base).toBe("refs/remotes/origin/main");
    expect(prepared.location).toHaveProperty("worktree");
    const behind = await status();
    expect(behind.behindCount).toBe(1);
    const pulled = await invoke({ action: "pull", threadID, revision: behind.revision });
    expect(pulled).toEqual({ action: "pull", pulled: true });
    expect((await status()).head).toBe(peerHead);
    await change("tracked.txt", "pushing\n");
    const working = await status();
    const request = { action: "run", operation: "commit_push", threadID, revision: working.revision, commit: { fileIDs: ["tracked.txt"], message: "Choose push" } };
    await expect(invoke(request)).rejects.toThrow("Confirm before pushing");
    expect((await status()).head).toBe(peerHead);
    const pushed = await invoke({ ...request, defaultBranch: "continue" });
    expect(pushed.action === "run" && pushed.pushed).toBe("origin/main");
    expect((await git(["show", "main:tracked.txt"], remote)).trim()).toBe("pushing");
    await git(["switch", "-c", "local-only"]);
    let fallback!: PendingCheckout;
    await prepareWorktree({ ...context, baseRef: "refs/heads/local-only" }, { threadID: "another", owner: "fallback-owner" }, {
      onPinned: (checkout) => { fallback = checkout; },
    });
    expect(fallback.base).toBe("refs/heads/local-only");
  });
});

describe("stacked Git actions", { timeout: 20_000 }, () => {
  it("checks out a feature branch, commits only the selected file, and pushes before opening a PR", async () => {
    const remote = join(fixture, "remote.git");
    await mkdir(remote);
    await git(["init", "--bare", "-b", "main"], remote);
    await git(["remote", "add", "origin", "https://github.com/example/fixture.git"]);
    await git(["remote", "set-url", "--push", "origin", remote]);
    await git(["push", "-u", "origin", "main"]);
    await git(["remote", "set-head", "origin", "main"]);
    await change("tracked.txt", "stacked change\n");
    await change("excluded.txt", "not committed or pushed\n");
    let requested = false;
    invoke = service({
      createPullRequest: async (id, input) => {
        requested = true;
        expect(id).toBe(threadID);
        expect(input).toMatchObject({ branch: "feature/stacked-change", base: "main", baseRef: "refs/remotes/origin/main" });
        expect(input.commitSummary).toContain("Stacked change");
        expect(input.diffPatch).toContain("+stacked change");
        expect(input.diffPatch).not.toContain("not committed");
        expect(await git(["show", "feature/stacked-change:tracked.txt"], remote)).toBe("stacked change\n");
        return "https://github.com/example/fixture/pull/7";
      },
    });
    const before = await status();
    const result = await invoke({
      action: "run", operation: "commit_push_pr", defaultBranch: "feature", threadID, revision: before.revision,
      commit: { fileIDs: ["tracked.txt"], message: "Stacked change" },
    });
    expect(result).toMatchObject({ pushed: "origin/feature/stacked-change", pullRequestURL: "https://github.com/example/fixture/pull/7" });
    expect(requested).toBe(true);
    expect(await git(["show", "main:tracked.txt"], remote)).toBe("original\n");
    expect((await status()).files.map((file) => file.path)).toEqual(["excluded.txt"]);
  });

  it("initializes Git and attaches a published remote to an unborn repository without a push", async () => {
    const empty = join(fixture, "uninitialized");
    await mkdir(empty);
    context = { ...context, cwd: empty, projectPath: empty };
    invoke = service({
      publishRepository: async (_id, input) => {
        expect(input).toMatchObject({ owner: "account", name: "empty", remote: "origin", private: true, transport: "https" });
        return { url: "https://github.com/account/empty", cloneURL: "https://github.com/account/empty.git", sshURL: "git@github.com:account/empty.git" };
      },
    });
    expect((await status()).isRepo).toBe(false);
    await invoke({ action: "init", threadID });
    const repo = await status();
    expect(repo.canPublishRepository).toBe(true);
    const published = await invoke({
      action: "publish", threadID, revision: repo.revision, owner: "account", name: "empty", remote: "origin", private: true, transport: "https",
    });
    expect(published).toEqual({ action: "publish", url: "https://github.com/account/empty", pushed: false });
    expect((await git(["remote", "get-url", "origin"], empty)).trim()).toBe("https://github.com/account/empty.git");
  });
});
