import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { GithubCLI, GithubCommandError, decodeJSON, safeTerminalText } from "./cli";
import {
  githubMergeMethod, githubNumber, githubRef, githubSha, parseGithubLocation,
  type GithubCommentBaseline, type GithubCommentReceipt, type GithubDetail, type GithubItemRef,
  type GithubOverview, type GithubRequest, type GithubResponse,
} from "./contract";
import { inlineCommentFits } from "./diff";
import { actionJob, changed, checkedIdentity, itemPath, rawReactions, reactionFields, readDetail, readFiles, readIssueStatuses, repoPath, repositoryVars } from "./read";

export const unavailable = "Your GitHub account or this item's current state does not allow that action.";
export const unconfirmed = "GitHub did not confirm the change. Refresh the item before trying again.";

type Operation<Op extends GithubRequest["op"]> = Extract<GithubRequest, { op: Op }>;
type Access = GithubOverview & { id: string; headRepositoryId?: string };
type BeforeWrite = () => Promise<void>;
type MergeMethod = z.infer<typeof githubMergeMethod>;
const require: (value: unknown) => asserts value = (value) => { if (!value) throw new Error(unavailable); };
const nonEmpty = z.string().min(1);
const rawIdentity = z.object({ number: githubNumber, html_url: z.string() });
const graphTarget = z.object({
  id: nonEmpty, url: z.string(), state: z.string(), isDraft: z.boolean().optional(),
  isInMergeQueue: z.boolean().optional(), maintainerCanModify: z.boolean().optional(),
  autoMergeRequest: z.object({ mergeMethod: z.string() }).nullish(),
});

export async function assertRevision(cli: GithubCLI, ref: GithubItemRef,
  expected: { expectedHeadSha: string; expectedBase?: string; expectedBaseSha?: string }): Promise<GithubDetail> {
  const detail = await readDetail(cli, ref);
  if (detail.headSha !== expected.expectedHeadSha.toLowerCase() ||
      (expected.expectedBase !== undefined && detail.baseBranch !== expected.expectedBase) ||
      (expected.expectedBaseSha !== undefined && detail.baseSha !== expected.expectedBaseSha.toLowerCase())) throw new Error(changed);
  return detail;
}

export async function updateItem(cli: GithubCLI, access: Access, request: Operation<"updatePullRequest" | "updateIssue">, before: BeforeWrite): Promise<void> {
  const { detail, permissions } = access;
  const { ref } = detail;
  const path = itemPath(ref);
  const patch: Record<string, string> = {};
  const customStatus = request.op === "updateIssue" && request.state
    ? access.issueStates?.find((status) => status.value === request.state && status.id)
    : undefined;
  const state = customStatus ? undefined : request.state;
  if (request.op === "updateIssue" && state && !["open", "closed", "completed", "not_planned", "duplicate"].includes(state)) {
    throw new Error("Choose an issue status available in this repository.");
  }
  if (request.title !== undefined || request.body !== undefined) {
    require(permissions.update);
    if (request.title !== undefined && request.title !== detail.title) patch.title = request.title;
    if (request.body !== undefined && request.body !== detail.body) patch.body = request.body;
  }
  if (state && state !== detail.state) {
    const open = state === "open";
    require(open ? permissions.reopen : permissions.close || (request.op === "updateIssue" && detail.state === "closed" && permissions.update));
    patch.state = open ? "open" : "closed";
    if (request.op === "updateIssue" && state !== "closed" && !open) patch.state_reason = state;
  }
  if (request.op === "updatePullRequest" && request.base !== undefined && request.base !== detail.baseBranch) {
    require(permissions.update);
    patch.base = request.base;
  }
  const steps: (() => Promise<unknown>)[] = [];
  if (Object.keys(patch).length) steps.push(async () => {
    const row = rawIdentity.parse(await cli.api<unknown>(path, "PATCH", patch));
    checkedIdentity(row.html_url, ref);
  });
  if (customStatus?.id && customStatus.id !== access.issueStatus?.id) steps.push(async () => {
    const data = await cli.graphql<{ setIssueStatus?: object }>(
      `mutation NativeSetIssueStatus($issue:ID!,$status:ID!) {
        setIssueStatus(input:{issueId:$issue,statusId:$status}) { clientMutationId }
      }`, { issue: access.id, status: customStatus.id },
    );
    const fresh = await readIssueStatuses(cli, detail, access.id);
    if (!data.setIssueStatus || fresh.issueStatus?.id !== customStatus.id) throw new Error(unconfirmed);
  });
  const issuePath = repoPath(ref) + "/issues/" + ref.number;
  if (request.addLabels?.length || request.removeLabels?.length) require(permissions.triage);
  const priorLabels = new Set(detail.labels.map((label) => label.toLowerCase()));
  const addLabels = uniqueNames(request.addLabels ?? []).filter((label) => !priorLabels.has(label.toLowerCase()));
  const removeLabels = uniqueNames(request.removeLabels ?? []).filter((label) => priorLabels.has(label.toLowerCase()));
  if (addLabels.length) steps.push(() => cli.api(issuePath + "/labels", "POST", { labels: addLabels }));
  for (const label of removeLabels) steps.push(() => cli.api(issuePath + "/labels/" + encodeURIComponent(label), "DELETE"));
  if (request.op === "updateIssue") {
    if (request.addAssignees?.length || request.removeAssignees?.length) require(permissions.triage);
    if (request.addAssignees?.length) steps.push(() => cli.api(issuePath + "/assignees", "POST", { assignees: uniqueNames(request.addAssignees!) }));
    if (request.removeAssignees?.length) steps.push(() => cli.api(issuePath + "/assignees", "DELETE", { assignees: uniqueNames(request.removeAssignees!) }));
  } else {
    if (request.requestReviewers?.length || request.removeReviewers?.length) require(permissions.update || permissions.triage);
    if (request.requestReviewers?.length) steps.push(() => cli.api(path + "/requested_reviewers", "POST", reviewers(request.requestReviewers!)));
    if (request.removeReviewers?.length) steps.push(() => cli.api(path + "/requested_reviewers", "DELETE", reviewers(request.removeReviewers!)));
    if (request.ready !== undefined && request.ready === detail.draft) {
      require(request.ready ? permissions.ready : permissions.draft);
      steps.push(async () => {
        const target = await prMutation(cli, access, request.ready ? "markPullRequestReadyForReview" : "convertPullRequestToDraft");
        if (target.state !== "OPEN" || target.isDraft !== !request.ready) throw new Error(unconfirmed);
      });
    }
  }
  let count = 0;
  for (const step of steps) {
    try {
      await before();
      await step();
      count++;
    } catch (error) {
      if (!count || cli.signal?.aborted) throw error;
      throw new Error(`${count} GitHub changes succeeded before an error. Refresh before retrying. ${message(error)}`);
    }
  }
}

export function uniqueNames(values: readonly string[]): string[] {
  const unique = new Map<string, string>();
  for (const name of values) {
    const value = name.trim();
    if (value && !unique.has(value.toLowerCase())) unique.set(value.toLowerCase(), value);
  }
  return [...unique.values()];
}
function reviewers(values: string[]): { reviewers: string[]; team_reviewers: string[] } {
  const names = uniqueNames(values);
  return { reviewers: names.filter((name) => !name.includes("/")), team_reviewers: names.flatMap((name) => {
    const match = /^[\w-]+\/([\w-]+)$/.exec(name);
    if (name.includes("/") && !match) throw new Error("Enter reviewer logins or organization/team names.");
    return match?.[1] ? [match[1]] : [];
  }) };
}

const rawRestComment = z.object({
  id: z.number().int().positive(), node_id: z.string().min(1).optional(), body: z.string(), user: z.object({ login: nonEmpty }),
  html_url: z.string(),
});
const rawViewer = z.object({ login: nonEmpty, node_id: nonEmpty.optional() });
async function readRestComments(cli: GithubCLI, ref: GithubItemRef): Promise<z.infer<typeof rawRestComment>[]> {
  const result = await cli.exec("gh", ["api", repoPath(ref) + "/issues/" + ref.number + "/comments?per_page=100",
    "--hostname", "github.com", "--method", "GET", "--paginate", "--slurp"]);
  return z.array(z.array(rawRestComment)).parse(decodeJSON(result.stdout)).flat();
}
export const commentUnconfirmed = "GitHub did not confirm the comment. Check its result before submitting again.";
export type GithubCommentReceipts = {
  load: (ref: GithubItemRef) => GithubCommentReceipt | undefined | Promise<GithubCommentReceipt | undefined>;
  save: (ref: GithubItemRef, receipt: GithubCommentReceipt | undefined) => void | Promise<void>;
};

export async function commentBaseline(cli: GithubCLI, ref: GithubItemRef, targetId?: string): Promise<GithubCommentBaseline> {
  const [viewer, comments] = await Promise.all([cli.api<unknown>("user").then((data) => rawViewer.parse(data)), readRestComments(cli, ref)]);
  const previousNodeIds = comments.flatMap((comment) => comment.node_id ? [comment.node_id] : []);
  return { viewer: viewer.login, viewerId: viewer.node_id, targetId,
    previousNodeIds: previousNodeIds.length && previousNodeIds.length <= 10_000 ? previousNodeIds : undefined,
    previousId: comments.reduce((highest, comment) => Math.max(highest, comment.id), 0) };
}

export async function checkComment(cli: GithubCLI, ref: GithubItemRef, body: string, baseline: GithubCommentBaseline): Promise<boolean> {
  const viewer = rawViewer.parse(await cli.api<unknown>("user"));
  if (baseline.viewerId ? viewer.node_id !== baseline.viewerId : viewer.login.toLowerCase() !== baseline.viewer.toLowerCase()) {
    throw new Error("This comment belongs to a different GitHub CLI account.");
  }
  const comments = await readRestComments(cli, ref);
  return comments.some((row) => row.id > baseline.previousId && row.user.login.toLowerCase() === viewer.login.toLowerCase() &&
    (!baseline.previousNodeIds?.length || row.node_id && !baseline.previousNodeIds.includes(row.node_id)) &&
    row.body === body && parseGithubLocation(row.html_url)?.ref.url === ref.url);
}

export async function postComment(cli: GithubCLI, access: Access, request: Operation<"comment">, before: BeforeWrite,
  receipts: GithubCommentReceipts): Promise<GithubResponse> {
  const { ref } = access.detail;
  require(access.permissions.comment);
  if (request.reviewThreadId) {
    if (request.after) throw new Error("A review reply cannot change the pull request state.");
    const subject = await readSubject(cli, access, request.reviewThreadId, "thread");
    require(subject.viewerCanReply);
    await before();
    const data = await cli.graphql<{ action?: { comment?: { id?: string; pullRequest?: { id?: string } } } }>(
      `mutation NativeReviewReply($id:ID!,$body:String!) {
        action:addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$id,body:$body}) { comment { id pullRequest { id } } }
      }`, { id: request.reviewThreadId, body: request.body },
    );
    if (!data.action?.comment?.id || data.action.comment.pullRequest?.id !== access.id) throw new Error(unconfirmed);
    return { type: "updated", ref };
  }
  if (request.after) require(request.after === "closed" ? access.permissions.close : access.permissions.reopen);
  const pending = await receipts.load(ref);
  if (pending) {
    if (pending.baseline.targetId && pending.baseline.targetId !== access.id) throw new Error("The item changed since the comment was submitted.");
    if (pending.body === request.body && await checkComment(cli, ref, request.body, pending.baseline)) {
      await receipts.save(ref, undefined);
      return { type: "updated", ref };
    }
    return { type: "commentPending", ref, ...pending, message: commentUnconfirmed };
  }
  const current = await commentBaseline(cli, ref, access.id);
  const baseline = request.baseline ?? current;
  if (baseline.targetId && baseline.targetId !== access.id ||
      (baseline.viewerId ? current.viewerId !== baseline.viewerId : current.viewer.toLowerCase() !== baseline.viewer.toLowerCase()) ||
      current.previousId < baseline.previousId) {
    return { type: "commentRejected", message: "The comment's GitHub account or target changed before it was sent." };
  }
  if (request.baseline && current.previousId > baseline.previousId && await checkComment(cli, ref, request.body, baseline)) {
    return { type: "updated", ref };
  }
  await before();
  const receipt = { body: request.body, baseline: { ...baseline, targetId: access.id, viewerId: current.viewerId } };
  await receipts.save(ref, receipt);
  try {
    await before();
  } catch (error) {
    await receipts.save(ref, undefined);
    throw error;
  }
  try {
    const row = rawRestComment.parse(await cli.api<unknown>(repoPath(ref) + "/issues/" + ref.number + "/comments", "POST", { body: request.body }));
    if (row.id <= baseline.previousId || row.user.login.toLowerCase() !== current.viewer.toLowerCase() || row.body !== request.body) {
      throw new Error(unconfirmed);
    }
    checkedIdentity(row.html_url, ref);
  } catch (error) {
    if (error instanceof GithubCommandError && [401, 403, 404, 410, 422].includes(error.status ?? 0)) {
      await receipts.save(ref, undefined);
      return { type: "commentRejected", message: error.message };
    }
    return { type: "commentPending", ref, ...receipt, message: commentUnconfirmed };
  }
  await receipts.save(ref, undefined);
  if (request.after) {
    try {
      await before();
      await updateItem(cli, access, ref.kind === "pullRequest"
        ? { op: "updatePullRequest", scope: request.scope, target: ref.url, state: request.after, expectedHeadSha: access.detail.headSha! }
        : { op: "updateIssue", scope: request.scope, target: ref.url, state: request.after }, before);
    } catch (error) {
      throw new Error("The comment was posted, but changing the item state failed. Retry the state change. " + message(error));
    }
  }
  return { type: "updated", ref };
}

const subjectFields = {
  "issue-comment": `... on IssueComment { viewerCanUpdate issue { id } pullRequest { id } ${reactionFields} }`,
  "review-comment": `... on PullRequestReviewComment { viewerCanUpdate pullRequest { id } ${reactionFields} }`,
  review: `... on PullRequestReview { viewerCanUpdate pullRequest { id } ${reactionFields} }`,
  thread: "... on PullRequestReviewThread { isResolved viewerCanReply viewerCanResolve viewerCanUnresolve pullRequest { id } }",
};
const subjectType = { "issue-comment": "IssueComment", "review-comment": "PullRequestReviewComment", review: "PullRequestReview", thread: "PullRequestReviewThread" };
type Subject = { __typename: string; id?: string; pullRequest?: { id: string }; issue?: { id: string };
  viewerCanUpdate?: boolean; viewerCanReply?: boolean; viewerCanResolve?: boolean; viewerCanUnresolve?: boolean; isResolved?: boolean;
  viewerCanReact?: boolean; reactionGroups?: unknown };

async function readSubject(cli: GithubCLI, access: Access, id: string, type: keyof typeof subjectFields): Promise<Subject> {
  const data = await cli.graphql<{ node?: Subject }>(`query NativeWriteSubject($id:ID!) {
    node(id:$id) { __typename id ${subjectFields[type]} }
  }`, { id });
  if (data.node?.id !== id || data.node.__typename !== subjectType[type] || (data.node.pullRequest ?? data.node.issue)?.id !== access.id) {
    throw new Error("This comment or review thread does not belong to the selected item.");
  }
  return data.node;
}

export async function editComment(cli: GithubCLI, access: Access, request: Operation<"editComment">, before: BeforeWrite): Promise<void> {
  const subject = await readSubject(cli, access, request.id, request.kindOfComment);
  require(subject.viewerCanUpdate && access.permissions.comment);
  const [operation, field, key] = {
    "issue-comment": ["updateIssueComment", "issueComment", "id"],
    "review-comment": ["updatePullRequestReviewComment", "pullRequestReviewComment", "pullRequestReviewCommentId"],
    review: ["updatePullRequestReview", "pullRequestReview", "pullRequestReviewId"],
  }[request.kindOfComment];
  await before();
  const data = await cli.graphql<{ action?: { result?: { id?: string; body?: string } } }>(
    `mutation NativeEditComment($id:ID!,$body:String!) {
      action:${operation}(input:{${key}:$id,body:$body}) { result:${field} { id body } }
    }`, { id: request.id, body: request.body },
  );
  if (data.action?.result?.id !== request.id || data.action.result.body !== request.body) throw new Error(unconfirmed);
}

export async function reactToItem(cli: GithubCLI, access: Access, request: Operation<"react">, before: BeforeWrite): Promise<void> {
  const subject = request.subject ? await readSubject(cli, access, request.subject.id, request.subject.kind) : undefined;
  require(subject ? subject.viewerCanReact && access.permissions.comment : access.canReact);
  const selected = subject
    ? rawReactions.parse(subject.reactionGroups)?.find((item) => item.content === request.reaction)?.viewerHasReacted ?? false
    : access.bodyReactions?.find((item) => item.reaction === request.reaction)?.selected ?? false;
  if (selected === request.selected) return;
  const id = subject?.id ?? access.id;
  const operation = request.selected ? "addReaction" : "removeReaction";
  await before();
  const result = await cli.graphql<{ action?: { subject?: { id?: string } } }>(
    `mutation NativeReaction($id:ID!,$content:ReactionContent!) {
      action:${operation}(input:{subjectId:$id,content:$content}) { subject { ... on Node { id } } }
    }`, { id, content: request.reaction },
  );
  if (result.action?.subject?.id !== id) throw new Error(unconfirmed);
}

export async function resolveReviewThread(cli: GithubCLI, access: Access, request: Operation<"resolveReviewThread">, before: BeforeWrite): Promise<void> {
  const subject = await readSubject(cli, access, request.id, "thread");
  if (subject.isResolved === request.resolved) return;
  require(request.resolved ? subject.viewerCanResolve : subject.viewerCanUnresolve);
  await before();
  const operation = request.resolved ? "resolveReviewThread" : "unresolveReviewThread";
  const data = await cli.graphql<{ action?: { thread?: { id?: string; isResolved?: boolean } } }>(
    `mutation NativeResolveThread($id:ID!) { action:${operation}(input:{threadId:$id}) { thread { id isResolved } } }`, { id: request.id },
  );
  if (data.action?.thread?.id !== request.id || data.action.thread.isResolved !== request.resolved) throw new Error(unconfirmed);
}

const reviewResponse = z.object({ id: z.number().int().positive(), html_url: z.string(), commit_id: githubSha, state: z.string() });
export async function submitReview(cli: GithubCLI, access: Access, request: Operation<"review">, before: BeforeWrite): Promise<void> {
  const allowed = request.verdict === "comment" ? access.permissions.review : access.permissions.approve;
  require(allowed);
  const body = request.body ?? "";
  const comments = request.comments ?? [];
  if (request.verdict !== "approve" && !body.trim() && !(request.verdict === "comment" && comments.length)) {
    throw new Error("Add a review message or inline comment.");
  }
  const detail = access.detail;
  if (comments.length) {
    const paths = new Set(comments.map((comment) => comment.path));
    const patches = new Map<string, string>();
    let page: number | undefined = 1;
    while (page && page <= 100 && paths.size) {
      const work = await readFiles(cli, detail.ref, page);
      for (const file of work.files) {
        if (!paths.delete(file.path)) continue;
        patches.set(file.path, file.patch ?? "");
      }
      page = work.nextPage;
    }
    for (const comment of comments) {
      if (!inlineCommentFits(patches.get(comment.path) ?? "", comment)) throw new Error("A review comment no longer matches a line in this revision.");
    }
    await assertRevision(cli, detail.ref, { expectedHeadSha: detail.headSha!, expectedBase: detail.baseBranch });
  }
  const verdicts = { approve: ["APPROVE", "APPROVED"], "request-changes": ["REQUEST_CHANGES", "CHANGES_REQUESTED"], comment: ["COMMENT", "COMMENTED"] };
  const [event, expectedState] = verdicts[request.verdict];
  await before();
  try {
    const response = reviewResponse.parse(await cli.api<unknown>(itemPath(detail.ref) + "/reviews", "POST", {
    commit_id: detail.headSha, event, body, comments: comments.map((comment) => {
      const side = comment.side === "old" ? "LEFT" : "RIGHT";
      return { path: comment.path, line: comment.line, side, body: comment.body,
        ...(comment.startLine !== undefined ? { start_line: comment.startLine, start_side: side } : {}) };
    }),
  }));
    checkedIdentity(response.html_url, detail.ref);
    if (response.commit_id.toLowerCase() !== detail.headSha || response.state !== expectedState ||
      new URL(response.html_url).hash !== "#pullrequestreview-" + response.id) throw new Error(unconfirmed);
  } catch (error) {
    if (error instanceof GithubCommandError && [401, 403, 404, 410, 422].includes(error.status ?? 0)) throw error;
    throw new Error(unconfirmed, { cause: error });
  }
}

async function prMutation(cli: GithubCLI, access: Access, operation: string,
  options: { entries?: string; vars?: string; values?: Record<string, string | number | boolean>; revert?: boolean } = {}) {
  const response = await cli.graphql<{ action?: { target?: unknown } }>(
    `mutation NativePullRequestAction($id:ID!${options.vars ?? ""}) {
      action:${operation}(input:{pullRequestId:$id${options.entries ?? ""}}) {
        target:${options.revert ? "revertPullRequest" : "pullRequest"} { id url state isDraft isInMergeQueue maintainerCanModify autoMergeRequest { mergeMethod } }
      }
    }`, { id: access.id, ...options.values },
  );
  const target = graphTarget.parse(response.action?.target);
  if (!options.revert) {
    checkedIdentity(target.url, access.detail.ref);
    if (target.id !== access.id) throw new Error(unconfirmed);
  }
  return target;
}

const stackLayer = z.object({
  number: githubNumber, title: z.string().nullish(), state: z.string().nullish(), draft: z.boolean().nullish(),
  head: z.object({ ref: z.string(), sha: githubSha.nullish() }), merged_at: z.string().nullish(),
});
const stackResponse = z.object({
  number: githubNumber,
  base: z.union([z.string(), z.object({ ref: z.string() })]),
  pull_requests: z.array(stackLayer),
});
export type GithubStack = z.infer<typeof stackResponse>;

export async function readStack(cli: GithubCLI, ref: GithubItemRef): Promise<GithubStack | undefined> {
  const path = repoPath(ref) + "/stacks";
  try {
    const matches = z.array(stackResponse).parse(await cli.api<unknown>(path + "?pull_request=" + ref.number));
    if (!matches.length) return;
    if (matches.length !== 1) throw new Error("GitHub returned conflicting pull request stacks.");
    const listed = matches[0]!;
    const stack = stackResponse.parse(await cli.api<unknown>(path + "/" + listed.number));
    if (stack.number !== listed.number || !stack.pull_requests.some((row) => row.number === ref.number) ||
      new Set(stack.pull_requests.map((row) => row.number)).size !== stack.pull_requests.length) throw new Error(changed);
    return stack;
  } catch (error) {
    if (error instanceof GithubCommandError && error.status === 404) return undefined;
    throw error;
  }
}
export function stackLayers(stack: GithubStack, ref: GithubItemRef): NonNullable<GithubOverview["stack"]> {
  return { number: stack.number, layers: stack.pull_requests.map((layer) => {
    const state = layer.merged_at ? "merged" : layer.state?.toLowerCase();
    return { ref: githubRef("pullRequest", ref.repository, layer.number), title: layer.title ?? "#" + layer.number,
      headSha: layer.head.sha?.toLowerCase(), state: state === "merged" || state === "open" ? state : "closed" };
  }) };
}
const stackTicket = z.object({ status: z.string(), details: z.object({ uuid: z.uuid().nullish() }).nullish() });
export async function mergePullRequest(cli: GithubCLI, access: Access, request: Operation<"merge">,
  before: BeforeWrite, plannedStack?: GithubStack): Promise<void> {
  const { permissions, detail } = access;
  require(request.admin ? permissions.adminMerge && !request.auto && !request.stack
    : request.stack ? request.auto ? permissions.stackAutoMerge : permissions.stackMerge : request.auto ? permissions.autoMerge : permissions.merge);
  const method: MergeMethod | undefined = request.method ?? permissions.defaultMergeMethod;
  require(method && permissions.mergeMethods.includes(method));
  const stack = await readStack(cli, detail.ref);
  if (Boolean(stack) !== Boolean(request.stack)) throw new Error(stack ? "Choose the stack layer and review its merge scope first." : changed);
  if (stack) {
    if (JSON.stringify(stack) !== JSON.stringify(plannedStack)) throw new Error(changed);
    const index = stack.pull_requests.findIndex((row) => row.number === detail.ref.number);
    const layers = stack.pull_requests.slice(0, index + 1).filter((row) => !row.merged_at && row.state?.toUpperCase() !== "MERGED");
    if (stack.pull_requests[index]?.head.sha?.toLowerCase() !== detail.headSha ||
      !layers.length || !layers.every((layer) => layer.state?.toLowerCase() === "open" && layer.draft === false && layer.head.sha)) throw new Error(changed);
  }
  await before();
  if (request.auto) {
    const target = await prMutation(cli, access, "enablePullRequestAutoMerge", {
      vars: ",$head:GitObjectID!,$method:PullRequestMergeMethod!",
      entries: ",expectedHeadOid:$head,mergeMethod:$method" + (stack ? ",includeStack:true" : ""),
      values: { head: detail.headSha!, method: method!.toUpperCase() },
    });
    if (target.state !== "MERGED" && target.autoMergeRequest?.mergeMethod !== method!.toUpperCase()) throw new Error(unconfirmed);
  } else if (stack) {
    const endpoint = itemPath(detail.ref) + "/merge-async";
    let result = stackTicket.parse(await cli.api<unknown>(endpoint, "PUT", { sha: detail.headSha, merge_method: method, merge_action: "default" }));
    const until = Date.now() + 300_000;
    for (let wait = 1000; result.status.toLowerCase() === "pending" && result.details?.uuid && Date.now() < until; wait = Math.min(10_000, wait * 2)) {
      await delay(wait, undefined, { signal: cli.signal });
      result = stackTicket.parse(await cli.api<unknown>(endpoint + "/" + result.details.uuid));
    }
    if (!["merged", "enqueued"].includes(result.status.toLowerCase())) throw new Error("GitHub did not confirm the stack merge. Check the stack status before retrying.");
  } else {
    const result = z.object({ merged: z.boolean() }).parse(await cli.api<unknown>(itemPath(detail.ref) + "/merge", "PUT", { sha: detail.headSha, merge_method: method }));
    if (!result.merged) throw new Error(unconfirmed);
  }
}

export async function lifecycle(cli: GithubCLI, access: Access, request: Operation<"lifecycle">, before: BeforeWrite): Promise<GithubItemRef> {
  const { permissions, detail } = access;
  const { ref } = detail;
  const head = detail.headSha!;
  switch (request.action) {
    case "enqueue": {
      require(permissions.queue && !permissions.inQueue && !detail.autoMerge);
      await before();
      const target = await prMutation(cli, access, "enablePullRequestAutoMerge", { vars: ",$head:GitObjectID!", entries: ",expectedHeadOid:$head", values: { head } });
      if (target.state !== "MERGED" && !target.isInMergeQueue && !target.autoMergeRequest) throw new Error(unconfirmed);
      break;
    }
    case "dequeue": {
      require(permissions.queue && permissions.inQueue);
      const nonce = randomUUID();
      await before();
      const data = await cli.graphql<{ action?: { clientMutationId?: string } }>(
        "mutation NativeDequeue($id:ID!,$nonce:String!) { action:dequeuePullRequest(input:{id:$id,clientMutationId:$nonce}) { clientMutationId } }",
        { id: access.id, nonce },
      );
      if (data.action?.clientMutationId !== nonce) throw new Error(unconfirmed);
      break;
    }
    case "disableAutoMerge": {
      require(permissions.disableAutoMerge && detail.autoMerge);
      const stack = await readStack(cli, ref);
      await before();
      if ((await prMutation(cli, access, "disablePullRequestAutoMerge", { entries: stack ? ",includeStack:true" : "" })).autoMergeRequest) throw new Error(unconfirmed);
      break;
    }
    case "updateBranch":
    case "rebaseBranch": {
      require(request.action === "rebaseBranch" ? permissions.canRebaseBranch : permissions.updateBranch);
      await before();
      await prMutation(cli, access, "updatePullRequestBranch", {
        vars: ",$head:GitObjectID!,$method:PullRequestBranchUpdateMethod!", entries: ",expectedHeadOid:$head,updateMethod:$method",
        values: { head, method: request.action === "rebaseBranch" ? "REBASE" : "MERGE" },
      });
      break;
    }
    case "deleteBranch": {
      require(permissions.deleteBranch && access.headRepositoryId && detail.headBranch);
      const nonce = randomUUID();
      await before();
      const data = await cli.graphql<{ action?: { clientMutationId?: string } }>(
        `mutation NativeDeleteBranch($repo:ID!,$ref:GitRefname!,$head:GitObjectID!,$nonce:String!) {
          action:updateRefs(input:{repositoryId:$repo,clientMutationId:$nonce,
            refUpdates:[{name:$ref,beforeOid:$head,afterOid:"0000000000000000000000000000000000000000"}]}) { clientMutationId }
        }`, { repo: access.headRepositoryId, ref: "refs/heads/" + detail.headBranch, head, nonce },
      );
      if (data.action?.clientMutationId !== nonce) throw new Error(unconfirmed);
      break;
    }
    case "revert": {
      require(permissions.revert);
      await before();
      const target = await prMutation(cli, access, "revertPullRequest", { revert: true });
      const created = parseGithubLocation(target.url)?.ref;
      if (created?.kind !== "pullRequest" || created.repository !== ref.repository || created.number === ref.number) throw new Error(unconfirmed);
      return created;
    }
    case "allowMaintainerEdits":
    case "disallowMaintainerEdits": {
      require(permissions.maintainerEdits);
      const allow = request.action === "allowMaintainerEdits";
      await before();
      const target = await prMutation(cli, access, "updatePullRequest", {
        vars: ",$allow:Boolean!", entries: ",maintainerCanModify:$allow", values: { allow },
      });
      if (target.maintainerCanModify !== allow) throw new Error(unconfirmed);
      break;
    }
    case "approveWorkflows":
      await approveWorkflows(cli, access, before);
      break;
  }
  return ref;
}

const workflowRuns = z.object({
  total_count: z.number().int().nonnegative(), workflow_runs: z.array(z.object({
    id: z.number().int().positive(), status: z.string(), conclusion: z.string().nullish(), head_sha: githubSha, head_branch: z.string().nullish(),
    head_repository: z.object({ full_name: z.string() }).nullish(), pull_requests: z.array(z.object({ number: githubNumber })).nullish(),
  })),
});
async function approveWorkflows(cli: GithubCLI, access: Access, before: BeforeWrite): Promise<void> {
  const { detail, permissions } = access;
  const { ref } = detail;
  require(detail.state === "open" && permissions.workflowApproval && detail.headSha && detail.headBranch && detail.headRepository);
  const path = repoPath(ref) + "/actions/runs";
  const query = new URLSearchParams({ event: "pull_request", status: "action_required",
    head_sha: detail.headSha!, branch: detail.headBranch!, per_page: "100" });
  const data = workflowRuns.parse(await cli.api<unknown>(path + "?" + query));
  if (data.total_count !== data.workflow_runs.length) throw new Error(changed);
  const runs = data.workflow_runs.filter((run) => (run.status === "action_required" || run.conclusion === "action_required") &&
    run.head_sha.toLowerCase() === detail.headSha && run.head_branch === detail.headBranch &&
    run.head_repository?.full_name.toLowerCase() === detail.headRepository &&
    (run.pull_requests ?? []).every((item) => item.number === ref.number));
  const uniqueness = await cli.graphql<{ repository?: { pullRequests?: unknown } }>(
    `query NativeWorkflowHead($owner:String!,$name:String!,$branch:String!) {
      repository(owner:$owner,name:$name) { pullRequests(first:100,states:[OPEN],headRefName:$branch) {
        pageInfo { hasNextPage } nodes { number headRefOid headRepository { nameWithOwner } }
      } }
    }`, { ...repositoryVars(ref.repository), branch: detail.headBranch },
  );
  const heads = z.object({ pageInfo: z.object({ hasNextPage: z.boolean() }), nodes: z.array(z.object({
    number: githubNumber, headRefOid: githubSha, headRepository: z.object({ nameWithOwner: z.string() }).nullish(),
  }).nullable()) }).parse(uniqueness.repository?.pullRequests);
  const matches = heads.nodes.filter((item) => item && item.headRefOid.toLowerCase() === detail.headSha &&
    item.headRepository?.nameWithOwner.toLowerCase() === detail.headRepository);
  if (heads.pageInfo.hasNextPage || matches.length !== 1 || matches[0]?.number !== ref.number) throw new Error(changed);
  require(runs.length && runs.length === data.workflow_runs.length && new Set(runs.map((run) => run.id)).size === runs.length);
  for (const run of runs) {
    await assertRevision(cli, ref, { expectedHeadSha: detail.headSha!, expectedBase: detail.baseBranch });
    await before();
    await cli.api(path + "/" + run.id + "/approve", "POST");
  }
}

const actionsJob = z.object({
  id: z.number().int().positive(), run_id: z.number().int().positive(), head_sha: githubSha, html_url: z.string(), status: z.string(),
});

async function verifyJob(cli: GithubCLI, detail: GithubDetail, url: string) {
  const job = actionJob(url, detail.ref.repository);
  if (!job) throw new Error("This check does not link to a GitHub Actions job in the repository.");
  const path = repoPath(detail.ref) + "/actions/jobs/" + job.jobId;
  const data = actionsJob.parse(await cli.api<unknown>(path));
  const link = actionJob(data.html_url, detail.ref.repository);
  if (data.id !== job.jobId || data.run_id !== job.runId || data.head_sha.toLowerCase() !== detail.headSha ||
    link?.jobId !== job.jobId || link.runId !== job.runId || data.status !== "completed") throw new Error(changed);
  return { ...job, path };
}

export async function checkLog(cli: GithubCLI, detail: GithubDetail, request: Operation<"checkLog">): Promise<GithubResponse> {
  const { name, checkUrl, tailLines = 200 } = request;
  const matches = detail.checks.filter((check) => check.name === name &&
    (checkUrl === undefined || checkUrl === check.url) && check.url && check.phase !== "pending");
  const check = matches.length === 1 ? matches[0] : undefined;
  if (!check?.url) throw new Error("The selected GitHub Actions check is unavailable or ambiguous.");
  const job = await verifyJob(cli, detail, check.url);
  const log = await cli.exec("gh", ["api", job.path + "/logs", "--hostname", "github.com", "--method", "GET", "--allow-escape-sequences"], { tailLimit: 96 * 1024 });
  const current = await assertRevision(cli, detail.ref, { expectedHeadSha: detail.headSha!, expectedBase: detail.baseBranch });
  if (!current.checks.some((row) => row.name === check.name && row.url === check.url && row.phase !== "pending")) throw new Error(changed);
  const lines = safeTerminalText(log.stdout).trimEnd().split("\n");
  const text = lines.slice(-tailLines).join("\n");
  if (!text.trim()) throw new Error("The selected GitHub Actions job has no available log.");
  return { type: "log", text, truncated: Boolean(log.truncated || lines.length > tailLines) };
}

export async function rerunChecks(cli: GithubCLI, detail: GithubDetail, request: Operation<"rerunChecks">, before: BeforeWrite): Promise<GithubResponse> {
  const checks = detail.checks.filter((check) => (request.name ? check.name === request.name : check.phase === "failed") &&
    (request.checkUrl === undefined || request.checkUrl === check.url));
  if (!checks.length || request.name && checks.length !== 1) throw new Error("The selected GitHub Actions check is unavailable or ambiguous.");
  const visited = new Set<number>();
  const result: Extract<GithubResponse, { type: "rerun" }>["checks"] = [];
  for (const check of checks) {
    try {
      if (!check.url) throw new Error("This check has no GitHub Actions job.");
      const job = await verifyJob(cli, detail, check.url);
      const current = await assertRevision(cli, detail.ref, { expectedHeadSha: detail.headSha!, expectedBase: detail.baseBranch });
      if (!current.checks.some((row) => row.name === check.name && row.url === check.url)) throw new Error(changed);
      if (!visited.has(job.runId)) {
        await before();
        await cli.api(request.name ? job.path + "/rerun" : repoPath(detail.ref) + "/actions/runs/" + job.runId + "/rerun-failed-jobs", "POST");
        visited.add(job.runId);
      }
      result.push({ name: check.name, rerun: true });
    } catch (error) {
      if (cli.signal?.aborted) throw error;
      result.push({ name: check.name, rerun: false, detail: message(error) });
    }
  }
  return { type: "rerun", checks: result };
}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
