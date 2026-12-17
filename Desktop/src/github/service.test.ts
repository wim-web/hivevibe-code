import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handlePullRequestTool } from "./agent";
import { githubRequest, parseGithubLocation, type GithubCommentReceipt, type GithubLinks } from "./contract";
import { GithubService, type GithubIssueCreationReceipt, type GithubServiceOptions } from "./service";
import { searchTerms } from "./read";
import { parsePatch, inlineCommentFits } from "./diff";

const sha = "a".repeat(40);
const scope = { threadId: "fixture-thread" };
const repo = "octo/widget";
const prUrl = "https://github.com/" + repo + "/pull/42";
const issueUrl = "https://github.com/" + repo + "/issues/7";
const revision = { expectedHeadSha: sha, expectedBase: "main" };
type Command = { program: string; args: string[]; method: string; input?: Record<string, unknown> };

let directory: string;
let links: GithubLinks;
let options: GithubServiceOptions;
let service: GithubService;
let state: Record<string, unknown>;
async function configure(update: Record<string, unknown>) {
  state = { ...JSON.parse(await readFile(join(directory, "state.json"), "utf8")), ...update };
  await writeFile(join(directory, "state.json"), JSON.stringify(state));
}
async function commands(): Promise<Command[]> {
  return (await readFile(join(directory, "commands.jsonl"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as Command);
}
async function writes() {
  return (await commands()).filter((row) => row.method !== "GET" || row.args[0] === "push" ||
    row.args.some((arg) => arg.startsWith("query=mutation")));
}
beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), "hvc-github-test-")));
  state = { head: sha, comments: [] };
  await writeFile(join(directory, "state.json"), JSON.stringify(state));
  const fixture = await readFile(new URL("./fixture.cjs", import.meta.url), "utf8");
  for (const executable of ["git", "gh"]) {
    const path = join(directory, executable);
    await writeFile(path, `#!${process.execPath}\n${fixture}`);
    await chmod(path, 0o700);
  }
  links = { pullRequests: [], issues: [] };
  options = {
    resolve: (value) => ({ cwd: directory, projectId: "fixture-project", threadId: "threadId" in value ? value.threadId : undefined }),
    links: () => links,
    saveLinks: (_id, update) => { links = update(links); },
    env: { PATH: directory, HVC_GITHUB_FIXTURE: directory, GH_CONFIG_DIR: directory },
  };
  service = new GithubService(options);
});
afterEach(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

function tool(name: string, args: object, options: Parameters<typeof handlePullRequestTool>[2] = {}) {
  return handlePullRequestTool(service, { threadID: scope.threadId, name, argumentsJSON: JSON.stringify(args) }, options);
}

describe("GitHub request contract", () => {
  it("accepts scoped operations and rejects extra fields, checkout paths, and unsafe components", () => {
    expect(githubRequest.safeParse({ op: "detail", scope, kind: "pullRequest", target: 42 }).success).toBe(true);
    expect(githubRequest.safeParse({ op: "detail", scope, kind: "pullRequest", target: 42, cwd: "/tmp" }).success).toBe(false);
    expect(githubRequest.safeParse({ op: "detail", scope: { ...scope, projectId: "project" }, kind: "pullRequest", target: 42 }).success).toBe(false);
    expect(parseGithubLocation("https://user@github.com/octo/widget/pull/42")).toBeUndefined();
    expect(parseGithubLocation("https://github.com:443/octo/widget/pull/42")).toBeUndefined();
    expect(parseGithubLocation("https://github.com/octo/../pull/42")).toBeUndefined();
    expect(parseGithubLocation(prUrl + "#discussion-diff-42R9")?.anchor).toBe("discussion_r42");
    expect(parseGithubLocation(prUrl + "/files#diff-" + "d".repeat(64) + "L7-L9")?.diff).toMatchObject({ start: 7, end: 9, side: "old" });
  });

  it("scopes search qualifiers and matches changed-line ranges", () => {
    expect(searchTerms('repo:elsewhere/project -label:"needs review"')).toEqual(['"repo:elsewhere/project"', '-label:"needs review"']);
    expect(() => searchTerms('"unterminated')).toThrow(/quoted phrases/);
    const patch = "@@ -3,2 +8,2 @@\n old\n-removed\n+added";
    expect(parsePatch(patch)[0]?.lines).toMatchObject([{ old: 3, new: 8 }, { old: 4 }, { new: 9 }]);
    expect(inlineCommentFits(patch, { path: "widget.txt", side: "old", line: 4, startLine: 3, body: "Correct" })).toBe(true);
    expect(inlineCommentFits(patch, { path: "widget.txt", side: "new", line: 4, body: "Wrong side" })).toBe(false);
  });
});

describe("GitHub subprocess service", () => {
  it("browses and paginates the checkout's GitHub origin through the CLI", async () => {
    const first = await service.handle({ op: "list", scope, kind: "pullRequest", query: "widget" });
    expect(first).toMatchObject({ type: "list", repository: repo, items: [{ ref: { url: prUrl }, title: "Improve the widget" }], nextCursor: expect.any(String) });
    if (first.type !== "list") throw new Error("Expected list.");
    await expect(service.handle({ op: "list", scope, kind: "pullRequest", query: "wrong", cursor: first.nextCursor })).rejects.toThrow(/list changed/);
    const next = await service.handle({ op: "list", scope, kind: "pullRequest", query: "widget", cursor: first.nextCursor });
    expect(next).toMatchObject({ type: "list", items: [{ ref: { number: 43 } }] });
    const command = (await commands()).find((row) => row.args.some((arg) => arg === `search=repo:${repo} is:pr is:open sort:created-desc "widget"`));
    expect(command?.args).toContain("--hostname");
    await configure({ listRepository: "elsewhere/project" });
    await expect(service.handle({ op: "list", scope, kind: "pullRequest" })).rejects.toThrow(/does not match/);
    expect(await writes()).toHaveLength(0);
  });

  it("reads PR metadata, issue statuses, changed files, and thread activity", async () => {
    await expect(service.handle({ op: "overview", scope, kind: "pullRequest", target: 42 })).resolves.toMatchObject({
      type: "overview", overview: { detail: { headSha: sha, reviewers: ["person"] }, permissions: { merge: true, mergeMethods: ["squash"] } },
    });
    await expect(service.handle({ op: "overview", scope, kind: "issue", target: issueUrl })).resolves.toMatchObject({
      type: "overview", overview: { detail: { assignees: ["person"], body: "Description" }, issueStatus: { name: "Open" },
        linkedPullRequests: [{ ref: { url: prUrl } }] },
    });
    await expect(service.handle({ op: "files", scope, target: prUrl, ...revision })).resolves.toMatchObject({
      type: "files", files: [{ path: "widget.txt", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-old\n+new" }],
    });
    await expect(service.handle({ op: "activity", scope, kind: "pullRequest", target: prUrl })).resolves.toMatchObject({
      type: "activity", activity: { threads: [{ id: "R-thread", comments: [{ id: "R-comment" }] }] },
    });
  });

  it("links by number, discovers the tracked branch, and unlinks its persisted watch", async () => {
    await configure({ existing: true });
    await expect(service.handle({ op: "discoverPullRequest", scope })).resolves.toMatchObject({ type: "discovery", link: { source: "branch", reference: prUrl } });
    await service.handle({ op: "watch", scope, target: "#42", until: "merged" });
    expect(links.pullRequests).toHaveLength(1);
    expect(links.pullRequests[0]?.snapshot?.stats).toEqual({ files: 1, additions: 1, deletions: 1, passing: 0, total: 1 });
    expect(links.watches).toMatchObject([{ reference: prUrl, cursor: { head: sha, checks: "failed" } }]);
    const watchId = links.watches?.[0]?.id;
    await tool("watch_pull_request", { number: 42 }, { beforeWrite: async () => {} });
    expect(links.watches).toMatchObject([{ id: watchId, reference: prUrl, until: "merged", manual: undefined }]);
    await service.handle({ op: "unlink", scope, kind: "pullRequest", target: prUrl });
    expect(links.pullRequests).toEqual([]);
    expect(links.watches).toEqual([]);
    expect(await writes()).toHaveLength(0);
  });

  it("checks a lost issue comment acknowledgement without posting a duplicate", async () => {
    await configure({ looseReceipt: true });
    const result = await service.handle({ op: "comment", scope, kind: "issue", target: issueUrl, body: "Reproduced on Friday" });
    expect(result.type).toBe("commentPending");
    if (result.type !== "commentPending") throw new Error("Expected pending comment.");
    const reconstructed = new GithubService(options);
    await expect(reconstructed.handle({ op: "checkComment", scope, kind: "issue", target: issueUrl, body: "Reproduced on Friday", baseline: result.baseline }))
      .resolves.toEqual({ type: "commentCheck", found: true });
    expect((await writes()).filter((command) => command.args[1]?.endsWith("/comments"))).toHaveLength(1);
  });

  it("recovers an agent's prior comment before sending another POST", async () => {
    await configure({ looseReceipt: true });
    let receipt: GithubCommentReceipt | undefined;
    const storage = {
      load: () => receipt,
      save: (_ref: unknown, next: GithubCommentReceipt | undefined) => { receipt = next; },
    };
    const request = { op: "comment", scope, kind: "issue", target: issueUrl, body: "Only once" };
    await expect(new GithubService({ ...options, commentReceipts: storage }).handle(request)).resolves.toMatchObject({
      type: "commentPending", body: request.body, baseline: { targetId: "I-node", viewerId: "U-reviewer" },
    });
    const next = new GithubService({ ...options, commentReceipts: storage });
    await expect(next.handle({ op: "pendingComment", scope, kind: "issue", target: issueUrl })).resolves.toMatchObject({
      type: "commentReceipt", pending: { body: request.body },
    });
    await expect(next.handle(request)).resolves.toMatchObject({ type: "updated" });
    expect(receipt).toBeUndefined();
    expect(await writes()).toHaveLength(1);
  });

  it("reconciles a pending issue creation after restart before it sends another POST", async () => {
    await configure({ hideCreated: true });
    const receipts = new Map<string, GithubIssueCreationReceipt>();
    const persistence = {
      load: (key: string) => receipts.get(key),
      save(key: string, value: GithubIssueCreationReceipt | undefined) { if (value) receipts.set(key, value); else receipts.delete(key); },
    };
    const request = { op: "createIssue", scope, title: "Recover once", body: "Preserve this request", labels: ["bug"], assignees: ["person"] };
    await expect(new GithubService({ ...options, issueReceipts: persistence }).handle(request)).rejects.toThrow(/did not confirm issue creation/);
    expect(receipts.size).toBe(1);
    await configure({ hideCreated: false });
    await expect(new GithubService({ ...options, issueReceipts: persistence }).handle(request)).resolves.toMatchObject({
      type: "updated", created: false, ref: { url: "https://github.com/octo/widget/issues/8" },
    });
    expect(receipts.size).toBe(0);
    expect(await writes()).toHaveLength(1);
  });

  it("rejects a guide if the revision changes during generation", async () => {
    const generating = new GithubService({ ...options, generateGuide: async ({ files }) => {
      expect(files).toMatchObject([{ path: "widget.txt" }]);
      await configure({ head: "c".repeat(40) });
      return "# Review guide";
    } });
    await expect(generating.handle({ op: "guide", scope, target: 42, generate: true })).rejects.toThrow(/changed on GitHub/);
    await expect(generating.handle({ op: "guide", scope, target: 42 })).resolves.toMatchObject({ type: "guide", stale: false, enabled: true });
  });

  it("checks the PR head and repository again after agent approval", async () => {
    let requested = "";
    await expect(tool("pull_request_merge", { number: 42, expectedHeadSha: sha, method: "squash" }, {
      beforeWrite: async (label) => { requested = label; await configure({ head: "c".repeat(40) }); },
    })).rejects.toThrow(/changed on GitHub/);
    expect(requested).toContain(prUrl);
    expect(requested).toContain(sha);
    expect(await writes()).toHaveLength(0);
  });

  it("pins an accepted merge to the displayed revision", async () => {
    await expect(service.handle({ op: "merge", scope, target: 42, ...revision, method: "squash" })).resolves.toMatchObject({
      type: "updated", detail: { state: "merged" },
    });
    expect(await writes()).toMatchObject([{ method: "PUT", input: { sha, merge_method: "squash" } }]);
  });

  it("explains a blocked merge and lets only an admin bypass it from the panel", async () => {
    await configure({ mergeState: "BLOCKED", reviewDecision: "REVIEW_REQUIRED", autoMergeAllowed: false });
    const overview = async () => {
      const result = await service.handle({ op: "overview", scope, kind: "pullRequest", target: 42 });
      if (result.type !== "overview") throw new Error("Expected overview.");
      return result.overview.permissions;
    };
    await expect(overview()).resolves.toMatchObject({ merge: false, autoMerge: false, adminMerge: false, mergeBlock: "review" });
    const bypass = { op: "merge", scope, target: 42, ...revision, method: "squash", admin: true } as const;
    await expect(service.handle(bypass)).rejects.toThrow(/does not allow/);

    await configure({ viewerPermission: "ADMIN", canMergeAsAdmin: true });
    await expect(overview()).resolves.toMatchObject({ merge: false, adminMerge: true, mergeBlock: "review" });
    await expect(service.handle({ ...bypass, admin: false })).rejects.toThrow(/does not allow/);
    await expect(service.handle(bypass, { agent: true })).rejects.toThrow(/GitHub panel/);
    await expect(tool("pull_request_merge", { number: 42, expectedHeadSha: sha, admin: true }, { beforeWrite: async () => {} })).rejects.toThrow(/admin/);
    expect(await writes()).toHaveLength(0);

    await expect(service.handle(bypass)).resolves.toMatchObject({ type: "updated", detail: { state: "merged" } });
    expect(await writes()).toMatchObject([{ method: "PUT", input: { sha, merge_method: "squash" } }]);
  });

  it("previews exact stack branches and blocks a stale lower layer before staging", async () => {
    const stack = { number: 9, base: "main", pull_requests: [
      { number: 41, title: "Earlier layer", state: "open", draft: false, head: { ref: "lower", sha: "c".repeat(40) } },
      { number: 42, title: "Widget", state: "open", draft: false, head: { ref: "feature", sha } },
    ] };
    await configure({ stack });
    const result = await service.handle({ op: "previewStackRebase", scope, target: prUrl, ...revision });
    expect(result).toMatchObject({ type: "stackRebasePreview", preview: {
      stackNumber: 9, base: { branch: "main", head: "b".repeat(40) }, layers: [{ branch: "lower" }, { branch: "feature" }],
    } });
    if (result.type !== "stackRebasePreview") throw new Error("Expected stack rebase preview.");
    stack.pull_requests[0]!.head.sha = "d".repeat(40);
    await configure({ stack });
    await expect(service.handle({ op: "rebaseStack", scope, target: prUrl, ...revision, expected: result.preview })).rejects.toThrow(/changed on GitHub/);
    expect((await commands()).some((row) => row.args[0] === "auth")).toBe(false);
    expect(await writes()).toHaveLength(0);
  });

  it("rejects review lines outside the displayed revision and review threads from another PR", async () => {
    await expect(service.handle({ op: "review", scope, target: 42, ...revision, verdict: "comment",
      comments: [{ path: "widget.txt", body: "Wrong line", line: 76 }] })).rejects.toThrow(/no longer matches/);
    await configure({ wrongParent: true });
    await expect(service.handle({ op: "resolveReviewThread", scope, target: 42, ...revision, id: "R-thread", resolved: true })).rejects.toThrow(/does not belong/);
    expect(await writes()).toHaveLength(0);
    await service.handle({ op: "review", scope, target: 42, ...revision, verdict: "comment", comments: [{ path: "widget.txt", body: "New value", line: 1 }] });
    expect(await writes()).toMatchObject([{ input: { commit_id: sha, event: "COMMENT", comments: [{ path: "widget.txt", line: 1, side: "RIGHT", body: "New value" }] } }]);
  });

  it("toggles a reaction on the selected PR and rejects comments belonging to another pull request", async () => {
    const request = { op: "react", scope, target: prUrl, kind: "pullRequest", reaction: "THUMBS_UP", selected: true, expectedHeadSha: sha };
    await expect(service.handle(request)).resolves.toMatchObject({ type: "updated" });
    await expect(service.handle(request)).resolves.toMatchObject({ type: "updated" });
    expect(await writes()).toHaveLength(1);
    await configure({ wrongParent: true });
    await expect(service.handle({ ...request, subject: { id: "C1", kind: "issue-comment" } })).rejects.toThrow(/does not belong/);
    await expect(service.handle({ ...request, selected: false })).resolves.toMatchObject({ type: "updated" });
    expect(await writes()).toHaveLength(2);
  });

  it("bounds a failed job log and rejects a job from a different head", async () => {
    const result = await service.handle({ op: "checkLog", scope, target: 42, ...revision, name: "Build" });
    expect(result).toMatchObject({ type: "log", truncated: true });
    if (result.type !== "log") throw new Error("Expected job log.");
    expect(result.text.split("\n")).toHaveLength(200);
    expect(result.text).toMatch(/^line 51\n/);
    expect(result.text).not.toContain("\x1b");
    await configure({ wrongJob: true });
    await expect(service.handle({ op: "checkLog", scope, target: 42, ...revision, name: "Build" })).rejects.toThrow(/changed on GitHub/);
    await expect(service.handle({ op: "rerunChecks", scope, target: 42, ...revision, name: "Build" })).resolves.toMatchObject({
      type: "rerun", checks: [{ name: "Build", rerun: false }],
    });
    expect(await writes()).toHaveLength(0);
  });

  it("validates the remote, pushes one commit, and reuses an existing PR", async () => {
    await configure({ pushUrl: "ssh://git@not-github.example/octo/widget.git" });
    const request = { op: "createPullRequest", scope, title: "Widget", body: "Fix it", base: "main", expectedHeadSha: sha };
    await expect(service.handle(request)).rejects.toThrow(/push remote/);
    expect(await writes()).toHaveLength(0);
    await configure({ pushUrl: "git@github.com:octo/widget.git" });
    await expect(service.handle({ ...request, expectedBranch: "other" })).rejects.toThrow(/checkout/);
    await expect(service.handle({ ...request, expectedRepository: "other/repo" })).rejects.toThrow(/checkout/);
    expect(await writes()).toHaveLength(0);
    await expect(service.handle(request)).resolves.toMatchObject({ type: "updated", created: true, ref: { url: prUrl } });
    await expect(service.handle(request)).resolves.toMatchObject({ type: "updated", created: false, ref: { url: prUrl } });
    const operations = await writes();
    expect(operations).toHaveLength(2);
    expect(operations[0]?.args).toContain(sha + ":refs/heads/feature");
    expect(operations[1]?.input).toEqual({ title: "Widget", body: "Fix it", base: "main", head: "feature", draft: false });
    expect(links.pullRequests).toMatchObject([{ reference: prUrl, source: "created" }]);
  });

  it("restricts phone reads and writes to the thread's checkout", async () => {
    const target = "https://github.com/other/repo/pull/42";
    await expect(service.handle({ op: "overview", kind: "pullRequest", scope, target }, { checkoutOnly: true })).rejects.toThrow(/checkout/);
    await expect(service.handle({ op: "merge", scope, target, ...revision }, { checkoutOnly: true })).rejects.toThrow(/checkout/);
    await expect(service.handle({ op: "updateIssue", scope, target: target.replace("pull", "issues"), state: "closed" },
      { checkoutOnly: true })).rejects.toThrow(/checkout/);
    expect(await writes()).toHaveLength(0);
  });

  it("cancels a pending authorization before sending the request", async () => {
    const controller = new AbortController();
    await expect(tool("pull_request_merge", { number: 42, expectedHeadSha: sha }, {
      signal: controller.signal, beforeWrite: async () => { controller.abort(); },
    })).rejects.toMatchObject({ name: "AbortError" });
    await expect(tool("pull_request_merge", { number: 42, expectedHeadSha: sha })).rejects.toThrow(/authorization/);
    expect(await writes()).toHaveLength(0);
  });

  it("checks Server link, read, list, and revision-bound continuation semantics", async () => {
    await expect(tool("pull_request_read", { number: 42, include: ["files", "threads"] })).resolves.toMatchObject({
      number: 42, headSha: sha, files: [{ filename: "widget.txt" }], threads: [{ id: "R-thread" }], unresolvedThreads: 1,
    });
    const page = await tool("pull_request_list", { state: "open", limit: 1 });
    expect(page.pullRequests).toMatchObject([{ number: 42, draft: false }]);
    await expect(tool("pull_request_list", { state: "closed", cursor: page.nextCursor })).rejects.toThrow(/filters changed/);
    await expect(tool("pull_request_list", { state: "open", cursor: page.nextCursor })).resolves.toMatchObject({ pullRequests: [{ number: 43 }] });
    await expect(tool("link_pull_requests", { urls: [prUrl, "https://github.com/other/project/pull/8"] }, { beforeWrite: async () => {} }))
      .resolves.toMatchObject({ linkedCount: 1, invalidUrls: ["https://github.com/other/project/pull/8"] });
    await expect(tool("list_thread_pull_requests", {})).resolves.toMatchObject({ pullRequests: [{ number: 42, watching: false }] });
    await expect(tool("read_issue", { key: "#7" })).resolves.toMatchObject({ title: "Broken widget", key: "7", writable: true });
  });
});
