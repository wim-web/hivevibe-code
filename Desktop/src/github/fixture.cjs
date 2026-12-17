const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
const { basename, join } = require("node:path");
const repo = "octo/widget";
const root = process.env.HVC_GITHUB_FIXTURE;
if (!root || process.cwd() !== root) throw new Error("The GitHub fixture requires its own checkout.");
const args = process.argv.slice(2);
const program = basename(process.argv[1]);
const file = join(root, "state.json");
const state = JSON.parse(readFileSync(file, "utf8"));
const prUrl = "https://github.com/" + repo + "/pull/42";
const issueUrl = "https://github.com/" + repo + "/issues/7";
const path = args[1]?.split("?")[0];
const flag = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
const method = flag("--method", "GET");
const input = args.includes("--input") ? JSON.parse(readFileSync(0, "utf8")) : undefined;
appendFileSync(join(root, "commands.jsonl"), JSON.stringify({ program, args, method, input }) + "\n");
const print = (value) => {
  if (typeof value === "string") process.stdout.write(value);
  else process.stdout.write(JSON.stringify(value));
};
const fail = (message) => { process.stderr.write(message); process.exitCode = 1; };
const save = () => writeFileSync(file, JSON.stringify(state));
const sha = state.head;
const checkUrl = prUrl.slice(0, prUrl.indexOf("/pull/")) + "/actions/runs/123/job/456";
const pr = {
  number: 42, title: "Improve the widget", body: "**Details**", state: state.prState ?? "OPEN", isDraft: false,
  changedFiles: 1, additions: 1, deletions: 1,
  url: prUrl, headRefOid: sha, baseRefOid: "b".repeat(40), headRefName: "feature", baseRefName: "main",
  author: { login: "octocat" }, labels: [{ name: "bug" }], extra: "ignored", reviewRequests: [{ login: "person" }],
  statusCheckRollup: [{ name: "Build", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: checkUrl, workflowName: "CI" }],
  headRepository: { nameWithOwner: repo }, mergeable: "MERGEABLE", mergeStateStatus: state.mergeState ?? "CLEAN",
  reviewDecision: state.reviewDecision ?? null,
};
const issue = {
  number: 7, title: "Broken widget", body: "Description", state: state.issueState ?? "OPEN", url: issueUrl,
  author: { login: "octocat" }, labels: { nodes: [{ name: "bug" }] }, assignees: { nodes: [{ login: "person" }] },
};
const prItem = {
  ...pr, labels: { nodes: pr.labels }, repository: { nameWithOwner: state.listRepository ?? repo },
  updatedAt: "2026-01-01T00:00:00Z", reviewDecision: "APPROVED", commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] },
};
const issueItem = { ...issue, repository: { nameWithOwner: repo }, comments: { totalCount: state.comments.length } };
const thread = {
  id: "R-thread", path: "widget.txt", line: 1, isResolved: state.resolved ?? false, isOutdated: false,
  viewerCanReply: true, viewerCanResolve: true, viewerCanUnresolve: true,
  comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id: "R-comment", body: "On this line.", url: prUrl + "#discussion_r50", author: { login: "reviewer" }, createdAt: "2026-01-01T00:00:00Z" }] },
};

if (program === "git") {
  switch (args[0]) {
    case "remote":
      if (args[1] === "-v") print(state.remotes ?? "upstream\tgit@github.com:elsewhere/project.git (fetch)\norigin\tgit@github.com:Octo/Widget.git (fetch)\n");
      else if (args[1] === "get-url") print(state.pushUrl ?? "git@github.com:octo/widget.git\n");
      else fail("Unexpected git remote operation.");
      break;
    case "symbolic-ref": print("feature\n"); break;
    case "check-ref-format": break;
    case "rev-parse": print(sha + "\n"); break;
    case "config": fail(""); break;
    case "log": print("aaaaaaaa Fix widget\n"); break;
    case "push": break;
    case "for-each-ref": print("origin\0refs/heads/feature\n"); break;
    case "ls-remote": print(sha + "\trefs/heads/feature\n"); break;
    default: fail("Unexpected Git command " + args[0]);
  }
} else if (args[0] === "pr" && args[1] === "view") {
  print(pr);
} else if (args[0] === "pr" && args[1] === "diff") {
  print("diff --git a/widget.txt b/widget.txt\n@@ -1 +1 @@\n-old\n+new\n");
} else if (args[0] === "api" && path === "graphql") {
  const query = args.find((arg) => arg.startsWith("query=")) ?? "";
  const isIssue = query.includes("item: issue") || query.includes("issue(number:");
  const data = (data) => print({ data });
  if (query.includes("NativeItemAccess")) {
    data({ viewer: { login: "reviewer" }, repository: {
      nameWithOwner: repo, viewerPermission: state.viewerPermission ?? "WRITE", squashMergeAllowed: true, autoMergeAllowed: state.autoMergeAllowed ?? true,
      item: {
        id: isIssue ? "I-node" : "P-node", url: isIssue ? issueUrl : prUrl,
        author: { login: "octocat" }, viewerCanUpdate: true, viewerCanClose: true, viewerCanReopen: true, viewerCanReact: true,
        reactionGroups: state.reacted ? [{ content: "THUMBS_UP", viewerHasReacted: true, reactors: { totalCount: 1 } }] : [],
        viewerCanUpdateBranch: true, viewerCanMergeAsAdmin: state.canMergeAsAdmin ?? false, headRefOid: sha, baseRefName: "main",
        closedByPullRequestsReferences: { nodes: [{ url: prUrl, title: pr.title, state: pr.state }] },
      },
    } });
  } else if (query.includes("NativeReviewThreads")) {
    data({ repository: { pullRequest: { id: "P-node", headRefOid: sha, url: prUrl, reviewThreads: {
      pageInfo: { hasNextPage: false, endCursor: null }, nodes: [thread],
    } } } });
  } else if (query.includes("NativeItemTimeline")) {
    data({ viewer: { login: "reviewer" }, repository: { nameWithOwner: repo, item: {
      url: isIssue ? issueUrl : prUrl,
      timelineItems: { pageInfo: { hasPreviousPage: false, startCursor: null },
        nodes: state.comments.filter((comment) => (isIssue ? issueUrl : prUrl) === comment.html_url.split("#")[0]).map((comment) => ({
          __typename: "IssueComment", id: "C" + comment.id, body: comment.body, url: comment.html_url, author: comment.user, createdAt: "2026-01-01T00:00:00Z",
        })) },
      reviewThreads: isIssue ? undefined : { nodes: [thread] },
    } } });
  } else if (query.includes("NativeStackBranchAccess")) {
    const layers = Object.fromEntries(state.stack.pull_requests.map((layer) => ["layer" + layer.number, {
      number: layer.number, state: "OPEN", headRefOid: layer.head.sha, headRefName: layer.head.ref,
      maintainerCanModify: false, headRepository: { nameWithOwner: repo, viewerPermission: state.limitedStack ? "READ" : "WRITE" },
    }]));
    data({ repository: { nameWithOwner: repo, viewerPermission: "WRITE", base: { target: { oid: "b".repeat(40) } }, ...layers } });
  } else if (query.includes("NativeIssueCreationWindow")) {
    const row = state.newIssue && !state.hideCreated ? state.newIssue : null;
    data({ viewer: { id: "U-reviewer", login: "reviewer" }, repository: {
      nameWithOwner: repo, issues: { pageInfo: { hasNextPage: false }, nodes: row ? [{
        ...row, url: row.html_url, author: { login: "reviewer" },
        labels: { nodes: row.labels }, assignees: { nodes: row.assignees },
      }] : [] },
    } });
  } else if (query.includes("NativeIssueDetail")) {
    data({ repository: { issue } });
  } else if (query.includes("NativeIssueStatuses")) {
    print({ errors: [{ message: "Cannot query field \"planningStatuses\"." }] });
  } else if (query.includes("NativeWriteSubject")) {
    const id = args.find((arg) => arg.startsWith("id="))?.slice(3);
    const kind = query.includes("... on IssueComment") ? "IssueComment" : "PullRequestReviewThread";
    data({ node: { ...thread, id, __typename: kind, viewerCanReact: true,
      pullRequest: { id: state.wrongParent ? "different" : "P-node" } } });
  } else if (query.includes("NativeReaction")) {
    const id = args.find((arg) => arg.startsWith("id="))?.slice(3);
    state.reacted = query.includes("action:addReaction");
    save();
    data({ action: { subject: { id } } });
  } else if (query.includes("NativeResolveThread")) {
    state.resolved = !query.includes("action:unresolveReviewThread");
    save();
    data({ action: { thread: { id: thread.id, isResolved: state.resolved } } });
  } else if (query.includes("items:")) {
    const cursor = args.find((arg) => arg.startsWith("after="));
    const issueList = query.includes("... on Issue");
    const item = issueList ? issueItem : cursor ? { ...prItem, number: 43, title: "Second pull request" } : prItem;
    const connection = { nodes: [item], pageInfo: { hasNextPage: !cursor && !issueList, endCursor: "cursor-two" } };
    data(query.includes("items: search") ? { items: connection } : { repository: { items: connection } });
  } else {
    fail("Unexpected GitHub fixture query.");
  }
} else if (args[0] === "api") {
  switch (path) {
    case "user": print({ login: "reviewer", node_id: "U-reviewer" }); break;
    case "repos/octo/widget": print({ default_branch: "main" }); break;
    case "repos/octo/widget/stacks":
      if (state.stack) print([state.stack]); else fail("gh: Not Found (HTTP 404)");
      break;
    case "repos/octo/widget/stacks/9": print(state.stack); break;
    case "repos/octo/widget/pulls":
      if (method === "POST") { state.existing = true; save(); print({ number: 42, html_url: prUrl }); }
      else if (state.existing) print([{ number: 42, html_url: prUrl, head: { ref: "feature", repo: { full_name: repo } },
        base: { ref: "main", repo: { full_name: repo } }, title: pr.title, draft: false, state: "open" }]);
      else print([]);
      break;
    case "repos/octo/widget/pulls/42/files":
      print([{ filename: "widget.txt", status: "modified", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-old\n+new" }]);
      break;
    case "repos/octo/widget/pulls/42/commits":
      print([{ sha, author: { login: "octocat" }, commit: { message: "Improve the widget\n\ndetails" } }]);
      break;
    case "repos/octo/widget/pulls/42/merge":
      state.prState = "MERGED"; save(); print({ merged: true }); break;
    case "repos/octo/widget/pulls/42/reviews":
      if (method === "POST") print({ id: 52, html_url: prUrl + "#pullrequestreview-52", commit_id: sha,
        state: input.event === "APPROVE" ? "APPROVED" : input.event === "REQUEST_CHANGES" ? "CHANGES_REQUESTED" : "COMMENTED" });
      else print([]);
      break;
    case "repos/octo/widget/issues": {
      if (method !== "POST") { fail("Expected POST."); break; }
      const row = { ...input, number: 8, html_url: "https://github.com/" + repo + "/issues/8",
        labels: input.labels.map((name) => ({ name })), assignees: input.assignees.map((login) => ({ login })) };
      state.newIssue = row;
      save();
      if (state.hideCreated) print("incomplete acknowledgement");
      else print(row);
      break;
    }
    case "repos/octo/widget/issues/7":
      if (method === "PATCH" && input.state) {
        state.issueState = input.state === "closed" ? "CLOSED" : "OPEN";
        save();
      }
      print({ number: 7, html_url: issueUrl });
      break;
    case "repos/octo/widget/issues/7/comments":
    case "repos/octo/widget/issues/42/comments": {
      const target = path.includes("/7/") ? issueUrl : prUrl;
      if (method === "POST") {
        const id = state.comments.length + 1;
        const item = { id, node_id: "C-" + id, body: input.body, user: { login: "reviewer" }, html_url: target + "#issuecomment-" + id };
        state.comments.push(item);
        save();
        if (state.looseReceipt) print("bad acknowledgement");
        else print(item);
      } else print([state.comments.filter((row) => row.html_url.startsWith(target + "#"))]);
      break;
    }
    case "repos/octo/widget/actions/jobs/456":
      print({ id: 456, run_id: 123, head_sha: state.wrongJob ? "f".repeat(40) : sha, html_url: checkUrl, status: "completed" });
      break;
    case "repos/octo/widget/actions/jobs/456/logs":
      print("\x1b[35m" + Array.from({ length: 250 }, (_, index) => "line " + (index + 1)).join("\n") + "\x1b[0m\n");
      break;
    case "repos/octo/widget/actions/jobs/456/rerun":
    case "repos/octo/widget/actions/runs/123/rerun-failed-jobs": break;
    default: fail("Unexpected GitHub fixture API path " + path);
  }
} else {
  fail("Unexpected GitHub fixture command.");
}
