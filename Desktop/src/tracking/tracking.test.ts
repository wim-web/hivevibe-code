import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { applyChanges, changes } from "../changes";
import { date, newID, type ChatMessage, type Conversation, type ModelSettings, type Workspace } from "../domain";
import type { GithubCommand } from "../github/cli";
import { githubRef, type GithubDetail, type GithubFile, type GithubLinkSnapshot } from "../github/contract";
import { GithubService } from "../github/service";
import { WorkspaceState } from "../main/state";
import { WorkspaceStore } from "../workspace/store";
import { createTracking } from "./index";
import { createGuideStore, generateGuide, guideFromReply, guideInput } from "./guide";
import { shouldSettle } from "./status";
import { advanceWatch, makeWatchCursor } from "./watch";

const repository = "fixture/project";
const ref = githubRef("pullRequest", repository, 42);
const head = "e".repeat(40);
const base = "b".repeat(40);
const timestamp = 1_000_123;
const model: ModelSettings = { provider: "openai", model: "fixture", contextWindow: 8192, endpoint: "http://127.0.0.1:11434/v1" };
const detail: GithubDetail = {
  ref, state: "open", draft: false, title: "Route transport", body: "Fixture change", labels: [], reviewers: [], assignees: [],
  checksAvailable: true, checks: [], headSha: head, baseSha: base, changedFiles: 2,
  headRepository: repository, headBranch: "topic", baseBranch: "main",
};

function fixture(options: { location?: "project" | "worktree"; linked?: boolean; busy?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "hvc-tracking-"));
  const store = new WorkspaceStore(root);
  const id = newID();
  const projectId = newID();
  const thread: Conversation = { id, title: "Fixture", archived: false, lastActiveAt: timestamp - 100 };
  if (options.location) thread.location = options.location === "project" ? { project: {} } : { worktree: { path: root } };
  if (options.linked) thread.linkedPullRequests = [{ reference: ref.url, title: detail.title, source: "manual",
    linkedAt: timestamp - 20, registrationID: newID() }];
  const workspace: Workspace = {
    model, selectedProject: projectId,
    projects: [{ id: projectId, path: root, title: "Fixture", selectedConversation: id, conversations: [thread] }],
  };
  const state = new WorkspaceState(store, workspace);
  if (options.busy) state.update(id, { phase: "running", turnID: newID() });
  const turns = { history: vi.fn(async (): Promise<ChatMessage[]> => []), send: vi.fn(async () => "completed" as const), canNavigateLinks: () => true };
  const scope = { threadId: id };
  const data = {
    remote: false, merged: false, unavailable: false, viewerUnavailable: false,
    checks: [] as { name: string; status: string; conclusion?: string }[],
    remarks: [] as { id: number; login: string }[],
    beforeDetail: undefined as undefined | (() => Promise<void>),
  };
  const run = vi.fn(async ({ program, args, signal }: GithubCommand) => {
    signal?.throwIfAborted();
    const json = (value: unknown) => ({ stdout: JSON.stringify(value) });
    if (program === "git") {
      switch (args[0]) {
        case "symbolic-ref": return { stdout: data.remote ? "refs/heads/topic" : "" };
        case "rev-parse": return { stdout: root };
        case "for-each-ref": return { stdout: "refs/heads/topic\0\0\0" };
        case "remote": return { stdout: args[1] === "get-url" ? "git@github.com:fixture/project.git" : "origin" };
      }
    }
    if (program === "gh" && args[0] === "pr" && args[1] === "view") {
      await data.beforeDetail?.();
      signal?.throwIfAborted();
      if (data.unavailable) throw new Error("Synthetic command failure.");
      return json({
        number: ref.number, url: ref.url, title: detail.title, state: data.merged ? "MERGED" : "OPEN", body: detail.body,
        isDraft: false, headRefOid: head, baseRefOid: base, headRefName: "topic", baseRefName: "main", statusCheckRollup: data.checks,
        headRepository: { nameWithOwner: repository }, mergedAt: data.merged ? date(timestamp - 5).toISOString() : null,
      });
    }
    if (program === "gh" && args[0] === "api") {
      const path = args[1]!;
      if (path.startsWith("repos/" + repository + "/stacks?")) return json([]);
      if (path === "user") {
        if (data.viewerUnavailable) throw new Error("Synthetic feedback failure.");
        return { stdout: "fixture-viewer" };
      }
      if (path.endsWith("/comments?per_page=100") || path.endsWith("/reviews?per_page=100")) {
        return { stdout: path.includes("/issues/") ? data.remarks.map(remark => JSON.stringify(remark)).join("\n") : "" };
      }
      if (path.includes("/actions/runs?")) return json({ total_count: 0, workflow_runs: [] });
      if (path === "graphql") return json({ data: { repository: { pullRequest: { state: "OPEN", timelineItems: { nodes: [] } } } } });
      if (path === "repos/" + repository) return json({ full_name: repository, fork: false, default_branch: "main" });
      if (path.startsWith("repos/" + repository + "/pulls?")) {
        return json([{ number: ref.number, html_url: ref.url, state: data.merged ? "closed" : "open",
          updated_at: date(timestamp).toISOString(), head: { ref: "topic", repo: { full_name: repository } } }]);
      }
    }
    throw new Error("Unexpected fixture command " + program + " " + args.join(" "));
  });
  const tracking = createTracking(state, turns, { clock: () => timestamp, writeGuide: async () => ({ model, text: "" }) });
  const service = new GithubService({ ...tracking.options, resolve: () => ({ cwd: root, projectId, threadId: id }), run });
  tracking.start(service);
  return {
    root, state, store, turns, scope, data, run, tracking, service,
    current: () => state.workspace().projects[0]!.conversations[0]!,
    [Symbol.dispose]() { tracking.dispose(); store.close(); rmSync(root, { force: true, recursive: true }); },
  };
}

test("uses a transient project branch and remembers a dismissed worktree branch", async () => {
  using project = fixture({ location: "project" });
  project.data.remote = true;
  await project.tracking.poll();
  expect(project.current().linkedPullRequests).toBeUndefined();
  await expect(project.service.handle({ op: "links", scope: project.scope })).resolves.toMatchObject({
    links: { pullRequests: [{ reference: ref.url, source: "branch", status: "current" }] },
  });
  await project.service.handle({ op: "unlink", scope: project.scope, kind: "pullRequest", target: ref.url });
  expect(project.current().dismissedPullRequests).toEqual([ref.url]);
  await expect(project.service.handle({ op: "discoverPullRequest", scope: project.scope })).resolves.toMatchObject({ type: "discovery", link: undefined });

  using worktree = fixture({ location: "worktree" });
  worktree.data.remote = true;
  await worktree.tracking.poll();
  expect(worktree.current().linkedPullRequests).toMatchObject([{ reference: ref.url, source: "branch" }]);
});

test("persists a project branch link on a thread's own turn, rather than when its history opens", async () => {
  using f = fixture({ location: "project" });
  f.data.remote = true;
  await f.tracking.poll();
  f.state.update(f.scope.threadId, { phase: "starting" });
  f.state.update(f.scope.threadId, { phase: "idle" });
  await f.tracking.poll();
  expect(f.current().linkedPullRequests).toBeUndefined();
  f.state.update(f.scope.threadId, { phase: "running", turnID: newID() });
  f.state.update(f.scope.threadId, { phase: "idle", turnID: undefined });
  await f.tracking.poll();
  expect(f.current().linkedPullRequests).toMatchObject([{ reference: ref.url, source: "branch" }]);
});

test("coalesces status polls, retains the last result on failure and settles only on a fresh merge", async () => {
  using f = fixture({ linked: true });
  const gate = Promise.withResolvers<void>();
  f.data.beforeDetail = () => gate.promise;
  const first = f.tracking.poll();
  expect(f.tracking.poll()).toBe(first);
  gate.resolve();
  await first;
  expect(f.current().linkedPullRequests?.[0]?.snapshot?.state).toBe("open");
  f.data.unavailable = true;
  await f.tracking.poll();
  expect(f.tracking.options.readLinks(f.scope.threadId).pullRequests[0]).toMatchObject({ status: "stale", snapshot: { state: "open" } });
  expect(f.current().shelf).toBeUndefined();
  f.data.unavailable = false;
  f.data.merged = true;
  await f.tracking.poll();
  expect(f.current().shelf).toBe("settled");
  expect(f.store.load().projects[0]?.conversations[0]?.shelf).toBe("settled");
});

test("shares the open panel read with polling, including job changes with the same badge", async () => {
  using f = fixture({ linked: true });
  const view = { op: "viewPullRequest", target: ref.url, scope: f.scope };
  const read = { op: "detail", kind: "pullRequest", target: ref.url, scope: f.scope };
  await f.service.handle({ ...view, visible: true });
  const before = f.state.snapshot();
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  f.data.beforeDetail = () => { started.resolve(); return gate.promise; };
  f.data.checks = [{ name: "Build", status: "IN_PROGRESS" }, { name: "Test", status: "QUEUED" }];
  const poll = f.tracking.poll();
  await started.promise;
  const manual = f.service.handle(read);
  await Promise.resolve();
  gate.resolve();
  await Promise.all([poll, manual]);
  const reads = () => f.run.mock.calls.filter(([cmd]) => cmd.args[0] === "pr" && cmd.args[1] === "view");
  expect(reads()).toHaveLength(1);
  const running = f.state.snapshot();
  const panel = applyChanges(before, changes(before, running))?.githubPullRequest;
  expect(panel?.snapshot).toMatchObject({ checks: "pending", running: true });
  expect(f.current().linkedPullRequests?.[0]?.snapshot).toEqual(panel?.snapshot);
  expect(panel?.detail.checks[0]?.status).toBe("IN_PROGRESS");

  f.data.checks = [{ name: "Build", status: "COMPLETED", conclusion: "SUCCESS" }, { name: "Test", status: "IN_PROGRESS" }];
  await f.tracking.poll();
  const next = f.state.snapshot();
  expect(reads()).toHaveLength(2);
  expect(next.workspace).toBe(running.workspace);
  expect(applyChanges(running, changes(running, next))?.githubPullRequest?.detail.checks[1]?.status).toBe("IN_PROGRESS");

  f.data.unavailable = true;
  await f.tracking.poll();
  expect(f.state.snapshot().githubPullRequest).toBe(next.githubPullRequest);
  f.data.unavailable = false;
  f.data.checks = [{ name: "Test", status: "COMPLETED", conclusion: "SUCCESS" }];
  await f.service.handle(read);
  expect(f.state.snapshot().githubPullRequest?.snapshot.checks).toBe("passed");
  expect(f.current().linkedPullRequests?.[0]?.snapshot).toEqual(f.state.snapshot().githubPullRequest?.snapshot);
  await f.service.handle({ ...view, visible: false });
  expect(f.state.snapshot().githubPullRequest).toBeUndefined();
  expect(f.store.load().projects[0]?.conversations[0]?.linkedPullRequests?.[0]?.snapshot?.checks).toBe("passed");
});

test("reuses the branch lookup and keeps polling after the sidebar goes from queued to running", async () => {
  using f = fixture({ linked: true, location: "worktree" });
  f.data.remote = true;
  f.data.checks = [{ name: "Build", status: "QUEUED" }];
  const view = { op: "viewPullRequest", target: ref.url, scope: f.scope };
  await f.service.handle({ ...view, visible: true });
  await f.tracking.poll();
  expect(f.run.mock.calls.filter(([cmd]) => cmd.args[0] === "pr" && cmd.args[1] === "view")).toHaveLength(1);
  expect(f.current().linkedPullRequests?.[0]?.snapshot?.running).toBeUndefined();
  f.data.checks[0]!.status = "IN_PROGRESS";
  await f.tracking.poll();
  expect(f.current().linkedPullRequests?.[0]?.snapshot?.running).toBe(true);
  await f.service.handle({ ...view, visible: false });
  f.data.checks.push({ name: "Tests", status: "COMPLETED", conclusion: "FAILURE" });
  await f.tracking.poll();
  expect(f.current().linkedPullRequests?.[0]?.snapshot?.checks).toBe("failed");
  expect(f.current().linkedPullRequests?.[0]?.snapshot?.running).toBeUndefined();
  expect(f.state.snapshot().githubPullRequest).toBeUndefined();
});

test("polls an unlinked panel only while visible and discards its late response", async () => {
  using f = fixture();
  const view = { op: "viewPullRequest", target: ref.url, scope: f.scope };
  await f.service.handle({ ...view, visible: true });
  await f.tracking.poll();
  expect(f.state.snapshot().githubPullRequest?.detail.ref).toEqual(ref);
  expect(f.current().linkedPullRequests).toBeUndefined();
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  f.data.beforeDetail = vi.fn(() => { started.resolve(); return gate.promise; });
  f.data.checks = [{ name: "Build", status: "IN_PROGRESS" }];
  const poll = f.tracking.poll();
  await started.promise;
  await f.service.handle({ ...view, visible: false });
  gate.resolve();
  await poll;
  await f.tracking.poll();
  expect(f.data.beforeDetail).toHaveBeenCalledTimes(1);
  expect(f.state.snapshot().githubPullRequest).toBeUndefined();
});

test("persists watch baselines and new feedback together, then unwatch clears a queued notification", async () => {
  using f = fixture({ busy: true });
  f.state.edit(workspace => { workspace.threadPullRequestPreferences = { watchNewLinksEnabled: true, watchReactions: { feedback: "report" } }; });
  f.data.viewerUnavailable = true;
  await f.service.handle({ op: "link", scope: f.scope, kind: "pullRequest", target: ref.url });
  await f.tracking.poll();
  expect(f.current().linkedPullRequests?.[0]?.pendingAutomaticWatch).toBeDefined();
  expect(f.current().pullRequestWatches).toBeUndefined();
  f.data.viewerUnavailable = false;
  f.data.remarks = [{ id: 1, login: "reviewer" }];
  await f.tracking.poll();
  expect(f.current().linkedPullRequests?.[0]?.pendingAutomaticWatch).toBeUndefined();
  expect(f.current().pullRequestWatches).toMatchObject([{ until: "checks", automatic: true, cursor: { feedbackIDs: ["comment:1"] } }]);
  f.data.remarks.push({ id: 2, login: "fixture-viewer" }, { id: 3, login: "another-reviewer" });
  await f.tracking.poll();
  await f.tracking.poll();
  expect(f.store.load().projects[0]?.conversations[0]?.pullRequestWakes).toMatchObject([
    { reference: ref.url, changes: ["New pull request comments or reviews: 1."] },
  ]);
  expect(f.turns.send).not.toHaveBeenCalled();
  await f.service.handle({ op: "unwatch", scope: f.scope, target: ref.url });
  expect(f.current().pullRequestWatches).toBeUndefined();
  expect(f.current().pullRequestWakes).toBeUndefined();
});

test("cancels an in-flight refresh on disposal without persisting its remote result", async () => {
  using f = fixture({ linked: true });
  const gate = Promise.withResolvers<void>();
  const entering = Promise.withResolvers<void>();
  f.data.beforeDetail = () => { entering.resolve(); return gate.promise; };
  const pending = f.tracking.poll();
  await entering.promise;
  f.tracking.dispose();
  gate.resolve();
  await pending;
  expect(f.current().linkedPullRequests?.[0]?.snapshot).toBeUndefined();
});

test("an in-flight status read cannot restore a link removed during that read", async () => {
  using f = fixture({ linked: true });
  const gate = Promise.withResolvers<void>();
  const entering = Promise.withResolvers<void>();
  f.data.beforeDetail = () => { entering.resolve(); return gate.promise; };
  f.data.merged = true;
  const pending = f.tracking.poll();
  await entering.promise;
  await f.service.handle({ op: "unlink", scope: f.scope, kind: "pullRequest", target: ref.url });
  gate.resolve();
  await pending;
  expect(f.current().linkedPullRequests).toBeUndefined();
  expect(f.current().shelf).toBeUndefined();
});

test("reconciles a wake receipt loaded after a restart without resending or clearing a newer draft", async () => {
  using f = fixture({ linked: true });
  const queuedID = newID();
  const draft = "Keep this draft while handling automated work.";
  f.state.editThread(f.scope.threadId, thread => {
    thread.composerText = draft;
    thread.pullRequestWakes = [{ id: queuedID, reference: ref.url, changes: ["The pull request has merge conflicts."] }];
  });
  f.turns.history.mockResolvedValue([{ id: newID(), role: "user", text: "Previously sent wake", queuedID }]);
  await f.tracking.poll();
  await vi.waitFor(() => expect(f.current().pullRequestWakes).toBeUndefined());
  expect(f.turns.send).not.toHaveBeenCalled();
  expect(f.current().composerText).toBe(draft);
});

test("requires every link to be known before settlement and checks when the latest link was registered", () => {
  const a = { reference: ref.url, title: "One", linkedAt: timestamp - 10, source: "manual" as const };
  const b = { reference: ref.url + "1", title: "Two", linkedAt: timestamp - 10 };
  const thread: Conversation = { id: newID(), archived: false, title: "Fixture", lastActiveAt: timestamp - 50, linkedPullRequests: [a, b] };
  const merged: GithubLinkSnapshot = { title: "One", state: "merged", checks: "passed", readAt: timestamp, terminalAt: timestamp - 5 };
  const snapshots = new Map([[a.reference, merged]]);
  expect(shouldSettle(thread, {}, snapshots, timestamp)).toBe(false);
  snapshots.set(b.reference, { ...merged, state: "open" });
  expect(shouldSettle(thread, {}, snapshots, timestamp)).toBe(false);
  snapshots.set(b.reference, { ...merged, terminalAt: timestamp - 15 });
  expect(shouldSettle(thread, {}, snapshots, timestamp)).toBe(true);
  expect(shouldSettle(thread, { settleOnMerge: false }, snapshots, timestamp)).toBe(false);
  a.linkedAt = timestamp - 3;
  expect(shouldSettle(thread, {}, snapshots, timestamp)).toBe(false);
});

test("reports approval and queue changes once, and caps automatic repairs across heads", () => {
  const snapshot = { detail, workflowApprovals: [], feedback: [], mergeQueue: {} };
  const initial = makeWatchCursor(snapshot, { time: timestamp });
  let watch = { id: newID(), reference: ref.url, until: "checks" as const, cursor: initial };
  const waiting = { ...snapshot, workflowApprovals: [23], mergeQueue: { removal: { id: "removed", date: timestamp + 5 } } };
  const changed = advanceWatch(watch, waiting, timestamp + 10, {});
  expect(changed.wake?.changes).toEqual([
    "Checks are waiting for approval or action from a maintainer.",
    "The pull request was removed from the merge queue without merging.",
  ]);
  watch.cursor = changed.cursor;
  expect(advanceWatch(watch, waiting, timestamp + 20, {}).wake).toBeUndefined();
  for (let index = 1; index < 5; index++) {
    const failure = { ...detail, headSha: String(index).repeat(40), checks: [{ name: "CI", status: "FAILURE", phase: "failed" as const }] };
    const next = advanceWatch(watch, { detail: failure, workflowApprovals: [] }, timestamp + 20 + index, {});
    expect(next.wake?.fixes).toEqual(index < 4 ? ["failedChecks"] : undefined);
    if (index === 4) expect(next.wake?.changes).toContain("Automatic fixes stopped: the checks still fail after 3 fixes.");
    watch = { ...watch, cursor: next.cursor };
  }
});

const file = (path: string, patch?: string): GithubFile => ({
  path, status: "modified", additions: 1, deletions: 1, patch, digest: "", legacyDigest: "",
});
const patch = "@@ -10,2 +10,2 @@\n context\n-old route\n+new route\n@@ -20 +12 @@\n-after\n+later";
const modelReply = JSON.stringify({ stops: [{
  title: "Route", summary: "Look at the route.", attention: { kind: "contract", note: "Check the old callers." },
  excerpts: [
    { path: "route", side: "new", start: 10, end: 11, caption: "New route" },
    { path: "route", side: "old", start: 11, end: 11, caption: "Old route" },
    { path: "route", side: "new", start: 11, end: 12, caption: "Crosses hunks" },
    { path: "../outside", side: "new", start: 10, end: 11, caption: "Outside" },
  ],
  notes: [{ path: "route", line: 11, title: "Compatibility", body: "Old callers stay compatible." },
    { path: "route", line: 12, title: "No anchor", body: "" }],
  files: [{ path: "asset", note: "Binary fixture." }], questions: ["Why this route?"],
}] });

test("validates guide anchors and round trips the review guide file including reviewer progress", async () => {
  using f = fixture();
  const files = [file("route", patch), file("asset"), file("../outside", patch)];
  const write = vi.fn(async () => ({ text: modelReply, model }));
  const guide = await generateGuide(write, f.scope, detail, files, false, "Focus on compatibility.", () => timestamp);
  expect(guide.stops[0]?.excerpts.map(excerpt => excerpt.lines)).toEqual([["context", "new route"], ["old route"]]);
  expect(guide.stops[0]?.notes).toHaveLength(1);
  expect(guide.limitedContext).toBe(true);
  const store = createGuideStore(f.root);
  const progressed = { ...guide, seen: [0] };
  store.saveGuide(progressed);
  expect(createGuideStore(f.root).loadGuide(ref)).toEqual(progressed);
  const key = createHash("sha256").update(ref.url).digest("hex");
  const native = JSON.parse(readFileSync(join(f.root, "review-guide-" + key + ".json"), "utf8"));
  expect(native).toMatchObject({
    reference: ref.url, headOID: head, model, generatedAt: timestamp, position: 0, seen: [0],
    stops: [{ excerpts: [
      { anchor: { path: "route", side: "new", start: 10 }, lines: ["context", "new route"] },
      { anchor: { path: "route", side: "old", start: 11 }, lines: ["old route"] },
    ] }],
  });
  expect(() => guideFromReply(guideInput(detail, [file("bad", "@@ -1 +1 @@\n-old")], false), modelReply, model, timestamp)).toThrow(/valid guide/);
  expect(store.loadGuide(ref)).toEqual(progressed);
});

test("rejects a guide when its writer completes after cancellation", async () => {
  const controller = new AbortController();
  const write = async () => { controller.abort(); return { text: modelReply, model }; };
  await expect(generateGuide(write, { projectId: newID() }, detail, [file("route", patch)], true, "", () => timestamp, controller.signal))
    .rejects.toThrow(/aborted/);
});

test("keeps the branch pull request and the open panel of each window", async () => {
  using f = fixture({ location: "project" });
  f.data.remote = true;
  const other = newID();
  f.state.edit(workspace => {
    workspace.projects[0]!.conversations.push({ id: other, title: "Other", archived: false, location: { project: {} } });
  });
  const first = f.state.view();
  const second = f.state.openView();
  f.state.in(second, () => f.state.edit(workspace => { workspace.projects[0]!.selectedConversation = other; }));
  await f.tracking.poll();
  const inferred = async (id: string) => {
    const response = await f.service.handle({ op: "links", scope: { threadId: id } });
    return "links" in response && response.links.pullRequests.map(link => link.reference);
  };
  expect(await inferred(f.scope.threadId)).toEqual([ref.url]);
  f.state.focusView(second);
  await f.tracking.poll();
  expect(await inferred(f.scope.threadId)).toEqual([ref.url]);
  f.state.focusView(first);

  const observed = (view = f.state.view()) => f.state.in(view, () => f.state.snapshot().githubPullRequest?.detail.ref.url);
  await f.state.in(second, () => f.service.handle({ op: "viewPullRequest", scope: f.scope, target: ref.url, visible: true }));
  await f.tracking.poll();
  expect(observed(second)).toBe(ref.url);
  expect(observed()).toBeUndefined();
  f.state.closeView(second);
  await f.tracking.poll();
  expect(observed()).toBeUndefined();
});
