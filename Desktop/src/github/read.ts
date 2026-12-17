import { createHash } from "node:crypto";
import { z } from "zod";
import { GithubCLI, GithubCommandError } from "./cli";
import {
  githubFilter, githubNumber, githubReaction, githubRef, githubRepository, githubSha, parseGithubLocation,
  type GithubActivity, type GithubCheck, type GithubComment, type GithubCommentKind, type GithubCommit,
  type GithubDetail, type GithubFile, type GithubItemRef, type GithubListItem, type GithubOverview,
  type GithubMergeBlock, type GithubPermissions, type GithubReactionGroup, type GithubRequest, type GithubReviewThread, type GithubState,
} from "./contract";

export const changed = "The pull request changed on GitHub. Refresh and review the current revision.";
const invalid = "GitHub returned a response that does not match the requested item.";

export function remoteRepository(remote: string): string | undefined {
  const scp = /^git@github\.com:(.+)$/i.exec(remote);
  let path = scp?.[1];
  if (!path) {
    try {
      const url = new URL(remote);
      if (!["https:", "http:", "ssh:", "git:"].includes(url.protocol)) return;
      if (url.hostname !== "github.com" && !(url.protocol === "ssh:" && url.hostname === "ssh.github.com")) return;
      path = url.pathname;
    } catch { return; }
  }
  const slug = path.replace(/^\/|\/$/g, "").replace(/\.git$/i, "").toLowerCase();
  return githubRepository.safeParse(slug).success ? slug : undefined;
}

export async function checkoutRepository(cli: GithubCLI): Promise<{ repository: string; remote: string }> {
  const output = await cli.git("remote", "-v");
  const unique = new Map<string, string>();
  for (const line of output.split("\n")) {
    const match = /^([^\s]+)\s+(.+)\s+\(fetch\)$/.exec(line);
    if (!match?.[1] || !match[2]) continue;
    const repository = remoteRepository(match[2]);
    if (!repository) continue;
    if (match[1] === "origin") return { repository, remote: "origin" };
    unique.set(repository, unique.get(repository) ?? match[1]);
  }
  const first = unique.entries().next().value;
  if (!first) throw new Error("This checkout has no GitHub.com fetch remote.");
  if (unique.size > 1) throw new Error("This checkout has more than one GitHub.com repository. Set a GitHub origin.");
  return { repository: first[0], remote: first[1] };
}

export function checkedIdentity(value: string, ref: GithubItemRef): void {
  const parsed = parseGithubLocation(value);
  if (parsed?.ref.url !== ref.url) throw new Error(invalid);
}

const nullableString = z.string().nullish();
const nullableBoolean = z.boolean().nullish();
const githubActor = z.object({ login: z.string() }).nullish();
const labels = z.array(z.object({ name: z.string() }));
const users = z.array(z.object({ login: z.string() }));
const nodeId = z.string().min(1);
const state = z.enum(["OPEN", "CLOSED", "MERGED"]).transform((value) => value.toLowerCase() as GithubState);
const pageInfo = z.object({ hasNextPage: z.boolean(), endCursor: nullableString });
const previousPageInfo = z.object({ hasPreviousPage: z.boolean(), startCursor: nullableString });

const listItem = z.object({
  number: githubNumber, title: z.string(), state, isDraft: nullableBoolean, author: githubActor,
  assignees: z.object({ nodes: users }).nullish(),
  comments: z.object({ totalCount: z.number() }).nullish(),
  updatedAt: nullableString, reviewDecision: nullableString, stateReason: nullableString, headRefName: nullableString, baseRefName: nullableString,
  repository: z.object({ nameWithOwner: z.string() }),
  labels: z.object({ nodes: labels }).nullish(),
  commits: z.object({ nodes: z.array(z.object({ commit: z.object({ statusCheckRollup: z.object({ state: z.string() }).nullish() }) })) }).nullish(),
});
const listPage = z.object({ pageInfo, nodes: z.array(listItem.nullable()) });

export function searchTerms(text: string): string[] {
  const terms = [];
  let end = 0;
  for (const match of text.matchAll(/(?:^|\s)(-?label:)?(?:"([^"\\\r\n]+)"|([^\s"\\]+))(?=\s|$)/g)) {
    const [, qualifier, phrase, word] = match;
    const term = phrase ?? word;
    if (!term || text.slice(end, match.index).trim() || term.includes("\0") || /^-?label:$/.test(term)) {
      throw new Error("Enter plain search terms or quoted phrases.");
    }
    terms.push(`${qualifier ?? ""}"${term}"`);
    end = match.index + match[0].length;
  }
  if (text.slice(end).trim()) throw new Error("Enter plain search terms or quoted phrases.");
  return terms;
}

type List = Extract<GithubRequest, { op: "list" }>;
export async function readList(cli: GithubCLI, repository: string, request: List) {
  const pr = request.kind === "pullRequest";
  const filter = githubFilter.parse(request.state ?? "open");
  const stateValues = filter === "all" ? pr ? ["open", "closed", "merged"] : ["open", "closed"] : [filter];
  if (!pr && (stateValues.includes("merged") || request.involvement && request.involvement !== "all" || request.author || request.labels?.length)) {
    throw new Error("This filter applies to pull requests.");
  }
  const vars = repositoryVars(repository);
  const order = request.order === "updated" ? "UPDATED_AT" : "CREATED_AT";
  const terms = searchTerms(request.query ?? "");
  const quote = (value: string) => JSON.stringify(value);
  let viewer: string | undefined;
  if (request.involvement === "authored" || request.involvement === "reviewing" || request.author?.trim() === "@me") {
    viewer = z.object({ login: z.string().min(1) }).parse(await cli.api<unknown>("user")).login;
  }
  if (request.author) terms.push(`author:${quote(request.author.trim() === "@me" ? viewer! : request.author.trim())}`);
  if (request.labels) terms.push(...request.labels.map((label) => `label:${quote(label.trim())}`));
  if (viewer && request.involvement === "authored") terms.push(`author:${quote(viewer)}`);
  if (viewer && request.involvement === "reviewing") terms.push(`review-requested:${quote(viewer)}`);
  const limit = request.limit ?? 50;
  const fields = `pageInfo { hasNextPage endCursor }
    nodes { ... on ${pr ? "PullRequest" : "Issue"} {
      number title state author { login } updatedAt
      repository { nameWithOwner } labels(first:10) { nodes { name } }
      ${pr ? "isDraft headRefName baseRefName reviewDecision commits(last:1) { nodes { commit { statusCheckRollup { state } } } }"
        : "stateReason comments { totalCount } assignees(first:20) { nodes { login } }"}
    } }`;
  let raw: unknown;
  if (terms.length) {
    const search = [`repo:${repository}`, pr ? "is:pr" : "is:issue",
      filter === "all" ? "" : pr && filter === "closed" ? "is:closed is:unmerged" : `is:${filter}`,
      `sort:${request.order === "updated" ? "updated" : "created"}-desc`, ...terms].filter(Boolean).join(" ");
    const result = await cli.graphql<{ items: unknown }>(
      `query($search: String!, $after: String) { items: search(query:$search,type:ISSUE,first:${limit},after:$after) { ${fields} } }`,
      { search, after: request.cursor },
    );
    raw = result.items;
  } else {
    const states = filter === "all" ? "" : `states:[${filter.toUpperCase()}],`;
    const result = await cli.graphql<{ repository?: { items: unknown } }>(
      `query($owner: String!, $name: String!, $after: String) {
        repository(owner:$owner,name:$name) {
          items: ${pr ? "pullRequests" : "issues"}(first:${limit},after:$after,${states}orderBy:{field:${order},direction:DESC}) { ${fields} }
        }
      }`, { ...vars, after: request.cursor },
    );
    raw = result.repository?.items;
  }
  const page = listPage.parse(raw);
  const seen = new Set<number>();
  const items: GithubListItem[] = [];
  for (const row of page.nodes) {
    if (!row) continue;
    if (seen.has(row.number) || !stateValues.includes(row.state) || row.repository.nameWithOwner.toLowerCase() !== repository ||
        pr !== (typeof row.isDraft === "boolean")) throw new Error(invalid);
    seen.add(row.number);
    items.push({
      ref: githubRef(request.kind, repository, row.number), title: row.title, state: row.state, draft: row.isDraft === true,
      author: row.author?.login, labels: row.labels?.nodes.map((label) => label.name) ?? [], assignees: row.assignees?.nodes.map((user) => user.login) ?? [],
      commentCount: row.comments?.totalCount, headBranch: row.headRefName ?? undefined, baseBranch: row.baseRefName ?? undefined, updatedAt: row.updatedAt ?? undefined, reviewDecision: row.reviewDecision ?? undefined,
      checkState: row.commits?.nodes[0]?.commit.statusCheckRollup?.state, stateReason: row.stateReason?.toLowerCase(),
    });
  }
  const cursor = page.pageInfo.endCursor;
  if (page.pageInfo.hasNextPage && (!cursor || cursor === request.cursor || cursor.includes("\0") || cursor.length > 4096)) throw new Error(invalid);
  return { items, nextCursor: page.pageInfo.hasNextPage ? cursor! : undefined };
}

const checkRun = z.object({
  name: nullableString, workflowName: nullableString, status: nullableString, conclusion: nullableString,
  detailsUrl: nullableString, context: nullableString, state: nullableString, targetUrl: nullableString,
});
const itemDetail = z.object({
  number: githubNumber, title: z.string(), state, author: githubActor, url: z.string(),
  body: nullableString, labels: labels.nullish(), createdAt: nullableString, updatedAt: nullableString, closedAt: nullableString,
});
const prDetail = itemDetail.extend({
  isDraft: z.boolean(), headRefOid: githubSha, baseRefOid: githubSha.nullish(), headRefName: z.string(), baseRefName: z.string(),
  headRepository: z.object({ nameWithOwner: nullableString }).nullish(), mergeable: nullableString, mergeStateStatus: nullableString,
  statusCheckRollup: z.array(checkRun).nullish(), mergedAt: nullableString, changedFiles: z.number().nullish(),
  additions: z.number().nullish(), deletions: z.number().nullish(),
  reviewDecision: nullableString, autoMergeRequest: z.object({}).nullish(), maintainerCanModify: nullableBoolean,
  reviewRequests: z.array(z.object({ login: nullableString, name: nullableString, slug: nullableString })).nullish(),
});
const issueDetail = itemDetail.extend({
  assignees: z.object({ nodes: users }).nullish(), stateReason: nullableString,
});
const detailFields = "number,title,state,author,url,body,labels,createdAt,updatedAt,closedAt";
const prFields = detailFields + ",isDraft,headRefOid,baseRefOid,headRefName,baseRefName,headRepository,mergeable,mergeStateStatus,statusCheckRollup,mergedAt,changedFiles,additions,deletions,reviewDecision,autoMergeRequest,maintainerCanModify,reviewRequests";

export async function readDetail(cli: GithubCLI, ref: GithubItemRef): Promise<GithubDetail> {
  const pr = ref.kind === "pullRequest";
  const parsed = pr
    ? await cli.gh<unknown>(["pr", "view", String(ref.number), "--json", prFields, "--repo", "github.com/" + ref.repository])
    : (await cli.graphql<{ repository?: { issue?: unknown } }>(
      `query NativeIssueDetail($owner:String!,$name:String!,$number:Int!) {
        repository(owner:$owner,name:$name) { issue(number:$number) {
          number title state stateReason author { login } url body createdAt updatedAt closedAt
          labels(first:100) { nodes { name } } assignees(first:100) { nodes { login } }
        } }
      }`, { ...repositoryVars(ref.repository), number: ref.number },
    )).repository?.issue;
  const issue = pr ? undefined : issueDetail.omit({ labels: true }).extend({ labels: z.object({ nodes: labels }).nullish() }).parse(parsed);
  const data = issue ?? prDetail.parse(parsed);
  checkedIdentity(data.url, ref);
  if (data.number !== ref.number || (!pr && data.state === "merged")) throw new Error(invalid);
  const common = {
    ref, title: data.title, state: data.state, body: data.body ?? "", author: data.author?.login, labels: (Array.isArray(data.labels) ? data.labels : data.labels?.nodes)?.map((item) => item.name) ?? [],
    createdAt: data.createdAt ?? undefined, updatedAt: data.updatedAt ?? undefined, closedAt: data.closedAt ?? undefined,
  };
  if ("isDraft" in data) {
    return {
      ...common, draft: data.isDraft, headSha: data.headRefOid.toLowerCase(), baseSha: data.baseRefOid?.toLowerCase(),
      headBranch: data.headRefName, baseBranch: data.baseRefName, headRepository: data.headRepository?.nameWithOwner?.toLowerCase(),
      mergeability: data.mergeable ?? undefined, mergeState: data.mergeStateStatus ?? undefined, changedFiles: data.changedFiles ?? undefined,
      additions: data.additions ?? undefined, deletions: data.deletions ?? undefined,
      checks: data.statusCheckRollup?.map(toCheck) ?? [], checksAvailable: data.statusCheckRollup != null,
      reviewDecision: data.reviewDecision ?? undefined, autoMerge: Boolean(data.autoMergeRequest),
      maintainerCanModify: data.maintainerCanModify ?? undefined, mergedAt: data.mergedAt ?? undefined,
      reviewers: data.reviewRequests?.flatMap((user) => user.login ? [user.login] : user.slug ? [user.slug] : user.name ? [user.name] : []) ?? [], assignees: [],
    };
  }
  return { ...common, draft: false, assignees: data.assignees?.nodes.map((user) => user.login) ?? [],
    stateReason: data.stateReason?.toLowerCase(), checks: [], checksAvailable: false, reviewers: [] };
}

function toCheck(data: z.infer<typeof checkRun>): GithubCheck {
  const status = (data.context ? data.state : data.status === "COMPLETED" ? data.conclusion || data.status : data.status) || "UNKNOWN";
  const phase = ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "STARTUP_FAILURE", "STALE"].includes(status) ? "failed"
    : status === "ACTION_REQUIRED" ? "actionRequired"
      : ["PENDING", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED", "EXPECTED"].includes(status) ? "pending"
        : ["SUCCESS", "NEUTRAL", "SKIPPED", "COMPLETED"].includes(status) ? "passed" : "unknown";
  return { name: data.context || data.name || "Check", workflow: data.workflowName ?? undefined,
    status, phase, url: safeWebUrl(data.context ? data.targetUrl : data.detailsUrl) };
}
export function safeWebUrl(raw: string | null | undefined): string | undefined {
  if (!raw) return;
  try {
    const url = new URL(raw);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch { return; }
}
export function actionJob(raw: string | undefined, repository: string): { jobId: number; runId: number } | undefined {
  const match = raw && /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/actions\/runs\/(\d+)\/job\/(\d+)\/?(?:\?[^#]*)?(?:#.*)?$/i.exec(raw);
  if (!match || match[1]?.toLowerCase() !== repository) return;
  const runId = Number(match[2]);
  const jobId = Number(match[3]);
  if (Number.isSafeInteger(runId) && Number.isSafeInteger(jobId) && runId > 0 && jobId > 0) return { jobId, runId };
}

export function repositoryVars(repository: string): { owner: string; name: string } {
  const [owner, name] = repository.split("/");
  if (!owner || !name) throw new Error(invalid);
  return { owner, name };
}

const reactionGroup = z.object({
  content: githubReaction, viewerHasReacted: z.boolean(), reactors: z.object({ totalCount: z.number().int().nonnegative() }),
});
export const reactionFields = "viewerCanReact reactionGroups { content viewerHasReacted reactors { totalCount } }";
export const rawReactions = z.array(reactionGroup).nullish();
function reactions(raw: z.infer<typeof rawReactions>): GithubReactionGroup[] {
  return raw?.map(({ content, viewerHasReacted, reactors }) => ({ reaction: content, selected: viewerHasReacted, count: reactors.totalCount })) ?? [];
}

const overviewRepository = z.object({
  nameWithOwner: z.string(), viewerPermission: nullableString,
  autoMergeAllowed: nullableBoolean, mergeCommitAllowed: nullableBoolean, squashMergeAllowed: nullableBoolean, rebaseMergeAllowed: nullableBoolean,
  item: z.object({
    id: nodeId, url: z.string(), author: githubActor, viewerCanUpdate: nullableBoolean, viewerCanClose: nullableBoolean,
    viewerCanReopen: nullableBoolean, viewerCanReact: nullableBoolean, reactionGroups: rawReactions, viewerCanUpdateBranch: nullableBoolean,
    viewerDidAuthor: nullableBoolean, isCrossRepository: nullableBoolean, isMergeQueueEnabled: nullableBoolean, isInMergeQueue: nullableBoolean,
    viewerCanMergeAsAdmin: nullableBoolean, headRefOid: nullableString, baseRefName: nullableString,
    headRef: z.object({ target: z.object({ oid: nullableString }).nullish() }).nullish(),
    headRepositoryOwner: z.object({ __typename: z.string() }).nullish(),
    headRepository: z.object({ id: nodeId, nameWithOwner: z.string(), viewerPermission: nullableString, defaultBranchRef: z.object({ name: z.string() }).nullish() }).nullish(),
    closedByPullRequestsReferences: z.object({ nodes: z.array(z.object({ url: z.string(), title: z.string(), state }).nullable()) }).nullish(),
  }),
});
const accessFields = "nameWithOwner viewerPermission autoMergeAllowed mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed";
const itemAccessFields = "id url author { login } viewerCanUpdate viewerCanClose viewerCanReopen " + reactionFields;

export async function readOverview(cli: GithubCLI, detail: GithubDetail, issueWritable: boolean): Promise<GithubOverview & { id: string; headRepositoryId?: string }> {
  const { ref } = detail;
  const pr = ref.kind === "pullRequest";
  const info = await cli.graphql<{ repository: unknown; viewer?: { login?: string } }>(
    `query NativeItemAccess($owner:String!,$name:String!,$number:Int!) {
      viewer { login }
      repository(owner:$owner,name:$name) {
        ${accessFields}
        item: ${pr ? "pullRequest" : "issue"}(number:$number) {
          ${itemAccessFields}
          ${pr ? `headRefOid baseRefName viewerCanUpdateBranch viewerDidAuthor isCrossRepository isMergeQueueEnabled isInMergeQueue viewerCanMergeAsAdmin
            headRef { target { oid } } headRepository { id nameWithOwner viewerPermission defaultBranchRef { name } } headRepositoryOwner { __typename }`
            : "closedByPullRequestsReferences(first:20) { nodes { url title state } }"}
        }
      }
    }`, { ...repositoryVars(ref.repository), number: ref.number },
  );
  const repository = overviewRepository.parse(info.repository);
  const item = repository.item;
  checkedIdentity(item.url, ref);
  if (repository.nameWithOwner.toLowerCase() !== ref.repository) throw new Error(invalid);
  if (pr && (item.headRefOid?.toLowerCase() !== detail.headSha || item.baseRefName !== detail.baseBranch)) throw new Error(changed);
  const open = detail.state === "open";
  const triage = ["ADMIN", "MAINTAIN", "WRITE", "TRIAGE"].includes(repository.viewerPermission ?? "");
  const write = ["ADMIN", "MAINTAIN", "WRITE"].includes(repository.viewerPermission ?? "");
  const author = item.viewerDidAuthor ?? Boolean(info.viewer?.login && item.author?.login.toLowerCase() === info.viewer.login.toLowerCase());
  const writable = pr || issueWritable;
  const comment = writable && Boolean(info.viewer?.login);
  const mergeMethods: GithubPermissions["mergeMethods"] = [];
  if (repository.squashMergeAllowed) mergeMethods.push("squash");
  if (repository.mergeCommitAllowed) mergeMethods.push("merge");
  if (repository.rebaseMergeAllowed) mergeMethods.push("rebase");
  const queue = item.isMergeQueueEnabled === true;
  const conflict = detail.mergeability === "CONFLICTING" || detail.mergeState === "DIRTY";
  const mergeNow = detail.mergeability === "MERGEABLE" && ["CLEAN", "HAS_HOOKS", "UNSTABLE"].includes(detail.mergeState ?? "");
  const mergeBase = pr && open && write && !detail.draft && !conflict && mergeMethods.length > 0;
  const merge = mergeBase && mergeNow && !queue;
  const permissions: GithubPermissions = {
    update: writable && item.viewerCanUpdate === true, comment, triage: writable && triage,
    close: open && writable && item.viewerCanClose === true,
    reopen: detail.state === "closed" && writable && item.viewerCanReopen === true,
    review: pr && open && comment, approve: pr && open && comment && !author,
    merge,
    // GitHub's "Bypass rules and merge". The REST merge call bypasses the rules for a viewer GitHub lets do so.
    adminMerge: mergeBase && !mergeNow && !queue && detail.mergeability === "MERGEABLE" && item.viewerCanMergeAsAdmin === true,
    mergeBlock: pr && open && !detail.draft && !merge ? mergeBlock(detail, write, item.isInMergeQueue === true) : undefined,
    autoMerge: mergeBase && !mergeNow && !queue && !detail.autoMerge && detail.mergeability !== "UNKNOWN" && repository.autoMergeAllowed === true,
    disableAutoMerge: pr && open && write && !item.isInMergeQueue && detail.autoMerge === true,
    stackMerge: mergeBase && !detail.autoMerge,
    stackAutoMerge: mergeBase && !detail.autoMerge && repository.autoMergeAllowed === true,
    stackRebase: pr && open && write,
    workflowApproval: pr && open && write && item.isCrossRepository === true,
    ready: pr && open && detail.draft && item.viewerCanUpdate === true,
    draft: pr && open && !detail.draft && item.viewerCanUpdate === true,
    queue: pr && open && write && (item.isInMergeQueue === true || queue && !detail.draft && !conflict && !detail.autoMerge), inQueue: item.isInMergeQueue === true,
    updateBranch: pr && open && !conflict && item.viewerCanUpdateBranch === true,
    canRebaseBranch: pr && open && !conflict && item.viewerCanUpdateBranch === true,
    maintainerEdits: pr && open && author && item.isCrossRepository === true && item.headRepositoryOwner?.__typename === "User" && Boolean(item.headRef),
    deleteBranch: pr && !open && item.headRepository?.nameWithOwner.toLowerCase() === ref.repository &&
      ["ADMIN", "MAINTAIN", "WRITE"].includes(item.headRepository?.viewerPermission ?? "") &&
      Boolean(item.headRepository?.defaultBranchRef?.name) &&
      item.headRef?.target?.oid?.toLowerCase() === detail.headSha && detail.headBranch !== item.headRepository.defaultBranchRef?.name &&
      detail.headBranch !== detail.baseBranch,
    revert: pr && detail.state === "merged" && write, mergeMethods, defaultMergeMethod: mergeMethods[0],
  };
  const linkedPullRequests = item.closedByPullRequestsReferences?.nodes.flatMap((row) => {
    if (!row) return [];
    const linked = parseGithubLocation(row.url)?.ref;
    return linked?.kind === "pullRequest" ? [{ ref: linked, title: row.title, state: row.state }] : [];
  }) ?? [];
  return { id: item.id, headRepositoryId: item.headRepository?.id, detail, permissions, linkedPullRequests,
    bodyReactions: reactions(item.reactionGroups), canReact: writable && item.viewerCanReact === true,
    ...(pr ? {} : await readIssueStatuses(cli, detail, item.id)) };
}

function mergeBlock(detail: GithubDetail, write: boolean, queued: boolean): GithubMergeBlock {
  if (!write) return "permission";
  if (queued) return "queued";
  if (detail.autoMerge) return "autoMerge";
  if (detail.mergeability === "CONFLICTING" || detail.mergeState === "DIRTY") return "conflict";
  if (detail.mergeability !== "MERGEABLE" || !detail.mergeState || detail.mergeState === "UNKNOWN") return "checking";
  if (detail.mergeState === "BEHIND") return "behind";
  if (detail.reviewDecision === "CHANGES_REQUESTED") return "changesRequested";
  if (detail.reviewDecision === "REVIEW_REQUIRED") return "review";
  if (detail.checks.some((check) => ["failed", "pending", "actionRequired"].includes(check.phase))) return "checks";
  return "rules";
}

const rawComment = z.object({
  id: nodeId, body: z.string(), author: githubActor, createdAt: z.string(), url: nullableString,
  viewerCanUpdate: nullableBoolean, state: nullableString, isMinimized: nullableBoolean, viewerCanReact: nullableBoolean, reactionGroups: rawReactions,
});
const rawThread = z.object({
  id: nodeId, path: z.string(), line: z.number().nullish(), startLine: z.number().nullish(),
  isResolved: z.boolean(), isOutdated: z.boolean(), viewerCanReply: nullableBoolean, viewerCanResolve: nullableBoolean,
  viewerCanUnresolve: nullableBoolean, comments: z.object({ pageInfo, nodes: z.array(rawComment.nullable()) }),
});
const rawTimeline = z.object({
  __typename: z.string(), id: nullableString, actor: githubActor, createdAt: nullableString,
  commit: z.object({ oid: githubSha, messageHeadline: z.string(), committedDate: z.string(),
    author: z.object({ name: nullableString, user: githubActor }).nullish(),
  }).nullish(),
}).loose();
const activityRepository = z.object({
  nameWithOwner: z.string(),
  item: z.object({ url: z.string(), timelineItems: z.object({ pageInfo: previousPageInfo, nodes: z.array(rawTimeline.nullable()) }) }),
});
const threadConnection = z.object({
  pageInfo, nodes: z.array(rawThread.nullable()),
});
const commentFields = "id body author { login } createdAt url viewerCanUpdate isMinimized " + reactionFields;

function commentRow(comment: z.infer<typeof rawComment>, kind: GithubCommentKind): GithubComment {
  return { id: comment.id, kind, body: comment.body, author: comment.author?.login, createdAt: comment.createdAt,
    url: safeWebUrl(comment.url), canEdit: comment.viewerCanUpdate === true, reviewState: comment.state ?? undefined,
    minimized: comment.isMinimized === true, canReact: comment.viewerCanReact === true, reactions: reactions(comment.reactionGroups) };
}
function nextCursor(
  more: boolean, value: string | null | undefined, prior: string | undefined,
): string | undefined {
  if (!more) return;
  if (!value || value === prior || value.includes("\0") || value.length > 4096) throw new Error(invalid);
  return value;
}

export async function readActivity(cli: GithubCLI, ref: GithubItemRef, cursor?: string, includeThreads = true): Promise<GithubActivity> {
  const pr = ref.kind === "pullRequest";
  const timelineTypes = [
    "ClosedEvent", "ReopenedEvent", "LabeledEvent", "UnlabeledEvent", "AssignedEvent", "UnassignedEvent",
    "RenamedTitleEvent", ...(pr ? ["MergedEvent", "ReadyForReviewEvent", "ConvertToDraftEvent", "ReviewRequestedEvent",
      "ReviewRequestRemovedEvent", "HeadRefForcePushedEvent", "BaseRefChangedEvent"] : []),
  ];
  const fragments = timelineTypes.map((type) => `... on ${type} { id actor { login } createdAt }`).join("\n");
  const [info, threads] = await Promise.all([
    cli.graphql<{ repository: unknown; viewer?: { login?: string } }>(
      `query NativeItemTimeline($owner:String!,$name:String!,$number:Int!,$before:String) {
        viewer { login }
        repository(owner:$owner,name:$name) {
          nameWithOwner item: ${pr ? "pullRequest" : "issue"}(number:$number) {
            url timelineItems(last:35,before:$before,itemTypes:[ISSUE_COMMENT,${pr ? "PULL_REQUEST_REVIEW," : ""}${timelineTypes.map(
              (type) => type.replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase(),
            ).join(",")}${pr ? ",PULL_REQUEST_COMMIT" : ""}]) {
              pageInfo { hasPreviousPage startCursor }
              nodes { __typename ... on IssueComment { ${commentFields} }
                ${pr ? `... on PullRequestReview { ${commentFields} state }
                  ... on PullRequestCommit { id commit { oid messageHeadline committedDate author { name user { login } } } }` : ""} ${fragments} }
            }
          }
        }
      }`, { ...repositoryVars(ref.repository), number: ref.number, before: cursor },
    ),
    pr && !cursor && includeThreads ? readThreads(cli, ref) : Promise.resolve([]),
  ]);
  const result = activityRepository.parse(info.repository);
  checkedIdentity(result.item.url, ref);
  if (result.nameWithOwner.toLowerCase() !== ref.repository) throw new Error(invalid);
  const { timelineItems } = result.item;
  const comments: GithubComment[] = [];
  const events: GithubActivity["events"] = [];
  for (const node of timelineItems.nodes) {
    if (node?.__typename === "IssueComment") comments.push(commentRow(rawComment.parse(node), "issue-comment"));
    else if (node?.__typename === "PullRequestReview" && node.state !== "PENDING") comments.push(commentRow(rawComment.parse(node), "review"));
    else if (node?.id && node.commit && node.__typename === "PullRequestCommit") {
      events.push({ id: node.id, type: node.__typename, author: node.commit.author?.user?.login ?? node.commit.author?.name ?? undefined,
        createdAt: node.commit.committedDate, commit: { sha: node.commit.oid, title: node.commit.messageHeadline } });
    } else if (node?.id && node.createdAt && node.__typename !== "PullRequestReview") {
      events.push({ id: node.id, type: node.__typename, author: node.actor?.login, createdAt: node.createdAt });
    }
  }
  return { comments, threads, events, viewer: info.viewer?.login,
    nextCursor: nextCursor(timelineItems.pageInfo.hasPreviousPage, timelineItems.pageInfo.startCursor, cursor) };
}

async function readThreads(cli: GithubCLI, ref: GithubItemRef): Promise<GithubReviewThread[]> {
  const threads = new Map<string, GithubReviewThread>();
  let after: string | undefined;
  let originalHead: string | undefined;
  let pages = 0;
  do {
    const result = await cli.graphql<{ repository?: { pullRequest?: unknown } }>(
      `query NativeReviewThreads($owner:String!,$name:String!,$number:Int!,$after:String) {
        repository(owner:$owner,name:$name) { pullRequest(number:$number) {
          id url headRefOid reviewThreads(first:25,after:$after) {
            pageInfo { hasNextPage endCursor }
            nodes { id path line startLine isResolved isOutdated viewerCanReply viewerCanResolve viewerCanUnresolve
              comments(first:8) { pageInfo { hasNextPage endCursor } nodes { ${commentFields} state } }
            }
          }
        } }
      }`, { ...repositoryVars(ref.repository), number: ref.number, after },
    );
    const pr = z.object({ id: nodeId, url: z.string(), headRefOid: githubSha, reviewThreads: threadConnection }).parse(result.repository?.pullRequest);
    checkedIdentity(pr.url, ref);
    if (originalHead && pr.headRefOid !== originalHead) throw new Error(changed);
    originalHead = pr.headRefOid;
    for (const thread of pr.reviewThreads.nodes) {
      if (!thread || threads.has(thread.id)) continue;
      const comments = new Map<string, GithubComment>();
      let rows = thread.comments;
      let cursor: string | undefined;
      let commentPages = 0;
      do {
        for (const comment of rows.nodes) {
          if (comment && comment.state !== "PENDING") comments.set(comment.id, commentRow(comment, "review-comment"));
        }
        cursor = nextCursor(rows.pageInfo.hasNextPage, rows.pageInfo.endCursor, cursor);
        if (!cursor) break;
        const page = await cli.graphql<{ node?: unknown }>(
          `query NativeReviewReplies($id:ID!,$after:String!) {
            node(id:$id) { ... on PullRequestReviewThread { id pullRequest { id headRefOid }
              comments(first:25,after:$after) { pageInfo { hasNextPage endCursor } nodes { ${commentFields} state } }
            } }
          }`, { id: thread.id, after: cursor },
        );
        const subject = z.object({ id: nodeId, pullRequest: z.object({ id: nodeId, headRefOid: githubSha }), comments: rawThread.shape.comments }).parse(page.node);
        if (subject.id !== thread.id || subject.pullRequest.id !== pr.id || subject.pullRequest.headRefOid !== originalHead) throw new Error(changed);
        rows = subject.comments;
      } while (++commentPages < 12);
      threads.set(thread.id, { id: thread.id, path: thread.path, line: thread.line ?? undefined, startLine: thread.startLine ?? undefined,
        isResolved: thread.isResolved, isOutdated: thread.isOutdated, canReply: thread.viewerCanReply === true,
        canResolve: thread.viewerCanResolve === true, canUnresolve: thread.viewerCanUnresolve === true, comments: [...comments.values()] });
    }
    after = nextCursor(pr.reviewThreads.pageInfo.hasNextPage, pr.reviewThreads.pageInfo.endCursor, after);
  } while (after && ++pages < 40);
  return [...threads.values()];
}

const apiFile = z.object({
  filename: z.string(), previous_filename: nullableString, status: z.string(), additions: z.number(), deletions: z.number(), patch: nullableString,
});
const filePage = z.array(apiFile);
const apiCommit = z.object({
  sha: githubSha, author: githubActor,
  commit: z.object({ message: z.string(), author: z.object({ name: nullableString, date: nullableString }).nullish() }),
});

export function repoPath(ref: GithubItemRef): string { return "repos/" + ref.repository; }
export function itemPath(ref: GithubItemRef): string { return repoPath(ref) + (ref.kind === "pullRequest" ? "/pulls/" : "/issues/") + ref.number; }

export async function readFiles(cli: GithubCLI, ref: GithubItemRef, page: number, commit?: string): Promise<{ files: GithubFile[]; nextPage?: number }> {
  const base = `?${new URLSearchParams({ page: String(page), per_page: "30" })}`;
  let rows;
  if (commit) {
    const raw = await cli.api<unknown>(repoPath(ref) + "/commits/" + commit + base);
    const data = z.object({ sha: githubSha, files: filePage }).parse(raw);
    if (data.sha.toLowerCase() !== commit.toLowerCase()) throw new Error(invalid);
    rows = data.files;
  } else rows = filePage.parse(await cli.api<unknown>(itemPath(ref) + "/files" + base));
  const files = rows.map((row) => ({
    path: row.filename, previousPath: row.previous_filename ?? undefined, status: row.status, additions: row.additions, deletions: row.deletions,
    patch: row.patch ?? undefined, digest: createHash("sha256").update(row.filename).digest("hex"),
    legacyDigest: createHash("md5").update(row.filename).digest("hex"),
  }));
  return { files, nextPage: rows.length === 30 ? page + 1 : undefined };
}

export async function readCommits(cli: GithubCLI, ref: GithubItemRef, page: number): Promise<{ commits: GithubCommit[]; nextPage?: number }> {
  const raw = await cli.api<unknown>(itemPath(ref) + `/commits?page=${page}&per_page=30`);
  const rows = z.array(apiCommit).parse(raw);
  return {
    commits: rows.map((row) => ({ sha: row.sha, title: row.commit.message.split("\n")[0] ?? "", author: row.author?.login ?? row.commit.author?.name ?? undefined,
      date: row.commit.author?.date ?? undefined })),
    nextPage: rows.length === 30 ? page + 1 : undefined,
  };
}

export async function readDiff(cli: GithubCLI, ref: GithubItemRef): Promise<string> {
  return (await cli.exec("gh", ["pr", "diff", String(ref.number), "--repo", "github.com/" + ref.repository])).stdout;
}

const branchPull = z.object({ number: githubNumber, html_url: z.string(), head: z.object({
  ref: z.string(), repo: z.object({ full_name: z.string() }).nullish(),
}), base: z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }) }) });

export async function findBranchPullRequest(cli: GithubCLI, repository: string, source: string, branch: string, base?: string): Promise<GithubItemRef | undefined> {
  const { owner } = repositoryVars(source);
  const query = new URLSearchParams({ head: `${owner}:${branch}`, state: "open", per_page: "30", ...(base ? { base } : {}) });
  const data = z.array(branchPull).parse(await cli.api<unknown>(`repos/${repository}/pulls?${query}`));
  const matches = data.filter((row) => row.head.repo?.full_name.toLowerCase() === source && row.head.ref === branch &&
    row.base.repo.full_name.toLowerCase() === repository && (base === undefined || row.base.ref === base));
  if (matches.length > 1) throw new Error("Several open pull requests use this branch. Select a pull request by number.");
  const match = matches[0];
  if (!match) return;
  const ref = githubRef("pullRequest", repository, match.number);
  checkedIdentity(match.html_url, ref);
  return ref;
}

export async function classifyCheckoutError<T>(operation: () => Promise<T>, fallback: T): Promise<T> {
  try { return await operation(); }
  catch (error) {
    if (error instanceof GithubCommandError && (error.status === 404 || error.status === 410)) return fallback;
    throw error;
  }
}

const standardIssueStates = [
  { name: "Open", value: "open", closed: false },
  { name: "Completed", value: "completed", closed: true, reason: "completed" },
  { name: "Not planned", value: "not_planned", closed: true, reason: "not_planned" },
  { name: "Duplicate", value: "duplicate", closed: true, reason: "duplicate" },
];
const rawIssueStatus = z.object({
  id: nodeId, name: z.string(), category: z.object({ state: z.string(), stateReason: nullableString }),
});
const issueStatusResult = z.object({
  issue: z.object({ id: nodeId, viewerCanSetStatus: nullableBoolean, status: rawIssueStatus.nullish() }),
  planningStatuses: z.object({ nodes: z.array(rawIssueStatus.nullable()).nullish() }).nullish(),
});
export async function readIssueStatuses(cli: GithubCLI, detail: GithubDetail, id: string):
  Promise<Pick<GithubOverview, "issueStates" | "issueStatus">> {
  const fallback = { issueStates: standardIssueStates,
    issueStatus: standardIssueStates.find((status) => status.value === (detail.state === "open" ? "open" : detail.stateReason ?? detail.state)) ??
      { name: "Closed", value: "closed", closed: true } };
  try {
    const ref = detail.ref;
    const data = await cli.graphql<{ repository: unknown }>(
      `query NativeIssueStatuses($owner:String!,$name:String!,$number:Int!) {
        repository(owner:$owner,name:$name) {
          planningStatuses(first:50) { nodes { id name category { state stateReason } } }
          issue(number:$number) { id viewerCanSetStatus status { id name category { state stateReason } } }
        }
      }`, { ...repositoryVars(ref.repository), number: ref.number },
    );
    const repository = issueStatusResult.parse(data.repository);
    if (repository.issue.id !== id) throw new Error(invalid);
    const toStatus = (raw: z.infer<typeof rawIssueStatus>) => ({
      name: raw.name, value: raw.name, closed: raw.category.state === "CLOSED", reason: raw.category.stateReason?.toLowerCase(), id: raw.id,
    });
    const options = repository.planningStatuses?.nodes?.flatMap((status) => status ? [toStatus(status)] : []) ?? [];
    return {
      issueStates: repository.issue.viewerCanSetStatus && options.length ? options : fallback.issueStates,
      issueStatus: repository.issue.status ? toStatus(repository.issue.status) : fallback.issueStatus,
    };
  } catch (error) {
    if (error instanceof Error && /planningStatus|viewerCanSetStatus|Cannot query field ["']status["']/i.test(error.message)) return fallback;
    throw error;
  }
}
