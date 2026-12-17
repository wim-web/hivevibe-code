import { z } from "zod";

export const noNul = z.string().refine((value) => !value.includes("\0"));
const text = (max: number) => z.string().max(max).and(noNul);
export const githubBody = text(65_536);
export const githubTitle = text(1024).refine((value) => value.trim().length > 0);
export const githubComment = githubBody.refine((value) => value.trim().length > 0);
export const githubNumber = z.number().int().min(1).max(2_147_483_647);
export const githubSha = z.string().regex(/^[a-f0-9]{40}$/i);
export const githubRepository = z.string().max(200).regex(/^[\w.-]+\/[\w.-]+$/).refine(
  (value) => value.split("/").every((part) => part !== "." && part !== ".."),
);
export const githubName = text(256).refine((value) => value.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(value));
export const githubId = text(128).refine((value) => value.length > 0);
export const githubCursor = text(4096).refine((value) => value.length > 0);
export const githubScope = z.union([
  z.strictObject({ threadId: githubId }),
  z.strictObject({ projectId: githubId }),
]);
export type GithubScope = z.infer<typeof githubScope>;
export const githubKind = z.enum(["pullRequest", "issue"]);
export const githubState = z.enum(["open", "closed", "merged"]);
export const githubFilter = z.enum(["open", "closed", "merged", "all"]);
export const githubTarget = z.union([
  githubNumber,
  text(4096).refine((value) => value.trim().length > 0),
]);
export const githubReviewVerdict = z.enum(["comment", "approve", "request-changes"]);
export const githubMergeMethod = z.enum(["merge", "squash", "rebase"]);
export const githubCommentKind = z.enum(["issue-comment", "review-comment", "review"]);
export const githubReaction = z.enum(["THUMBS_UP", "THUMBS_DOWN", "LAUGH", "HOORAY", "CONFUSED", "HEART", "ROCKET", "EYES"]);
export const githubInlineComment = z.strictObject({
  path: text(4096).refine((value) => value.length > 0),
  line: githubNumber,
  startLine: githubNumber.optional(),
  side: z.enum(["new", "old"]).optional(),
  body: githubComment,
}).refine((value) => value.startLine === undefined || value.startLine < value.line);
export const githubIssueState = githubName;
export const gitBranch = githubName.refine((value) => !value.startsWith("-"));
const revision = { expectedHeadSha: githubSha, expectedBase: gitBranch.optional(), expectedBaseSha: githubSha.optional() } as const;
const commentBaseline = z.strictObject({
  viewer: text(128), previousId: z.number().int().nonnegative(), viewerId: githubId.optional(), targetId: githubId.optional(),
  previousNodeIds: z.array(githubId).max(10_000).optional(),
});
const stackBranch = z.strictObject({ repository: githubRepository, branch: gitBranch });
const stackRebasePreview = z.strictObject({
  stackNumber: githubNumber,
  base: stackBranch.extend({ head: githubSha }),
  layers: z.array(stackBranch.extend({ number: githubNumber, head: githubSha })).min(1).max(100),
  mergedHead: githubSha.optional(),
});
const nameSet = (limit: number) => z.array(githubName).max(limit);
const fields = {
  title: githubTitle.optional(),
  body: githubBody.optional(),
  addLabels: nameSet(50).optional(),
  removeLabels: nameSet(50).optional(),
};
const scope = { scope: githubScope };
const target = { ...scope, kind: githubKind, target: githubTarget };
const pull = { ...scope, target: githubTarget };
const issue = { ...pull };
export const githubRequest = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("repository"), ...scope }),
  z.strictObject({ op: z.literal("list"), ...scope, kind: githubKind, state: githubFilter.optional(),
    query: text(200).optional(), cursor: githubCursor.optional(), limit: z.number().int().min(1).max(100).optional(),
    author: githubName.optional(), labels: nameSet(10).optional(),
    involvement: z.enum(["all", "authored", "reviewing"]).optional(), order: z.enum(["created", "updated"]).optional() }),
  z.strictObject({ op: z.literal("detail"), ...target }),
  z.strictObject({ op: z.literal("viewPullRequest"), ...pull, visible: z.boolean() }),
  z.strictObject({ op: z.literal("overview"), ...target }),
  z.strictObject({ op: z.literal("activity"), ...target, cursor: githubCursor.optional() }),
  z.strictObject({ op: z.literal("media"), ...target, url: text(8192), mediaKind: z.enum(["image", "video", "attachment"]) }),
  z.strictObject({ op: z.literal("files"), ...pull, ...revision, page: githubNumber.optional(), commit: githubSha.optional() }),
  z.strictObject({ op: z.literal("commits"), ...pull, ...revision, page: githubNumber.optional() }),
  z.strictObject({ op: z.literal("diff"), ...pull, ...revision }),
  z.strictObject({ op: z.literal("links"), ...scope }),
  z.strictObject({ op: z.literal("link"), ...target }),
  z.strictObject({ op: z.literal("unlink"), ...target }),
  z.strictObject({ op: z.literal("discoverPullRequest"), ...scope }),
  z.strictObject({ op: z.literal("watch"), ...pull, until: z.enum(["checks", "merged"]).optional() }),
  z.strictObject({ op: z.literal("unwatch"), ...pull }),
  z.strictObject({ op: z.literal("updatePullRequest"), ...pull, ...revision, ...fields,
    state: z.enum(["open", "closed"]).optional(), ready: z.boolean().optional(),
    requestReviewers: nameSet(25).optional(), removeReviewers: nameSet(25).optional(),
    base: gitBranch.optional() }),
  z.strictObject({ op: z.literal("updateIssue"), ...issue, ...fields, state: githubIssueState.optional(),
    addAssignees: nameSet(25).optional(), removeAssignees: nameSet(25).optional() }),
  z.strictObject({ op: z.literal("prepareComment"), ...target }),
  z.strictObject({ op: z.literal("pendingComment"), ...target }),
  z.strictObject({ op: z.literal("comment"), ...target, body: githubComment, baseline: commentBaseline.optional(),
    reviewThreadId: githubId.optional(), expectedHeadSha: githubSha.optional(),
    after: z.enum(["open", "closed"]).optional() }),
  z.strictObject({ op: z.literal("checkComment"), ...target, body: githubComment,
    baseline: commentBaseline }),
  z.strictObject({ op: z.literal("editComment"), ...target, id: githubId, kindOfComment: githubCommentKind, body: githubComment }),
  z.strictObject({ op: z.literal("react"), ...target,
    subject: z.strictObject({ id: githubId, kind: githubCommentKind }).optional(),
    reaction: githubReaction, selected: z.boolean(), expectedHeadSha: githubSha.optional() }),
  z.strictObject({ op: z.literal("resolveReviewThread"), ...pull, ...revision, id: githubId, resolved: z.boolean() }),
  z.strictObject({ op: z.literal("review"), ...pull, ...revision, verdict: githubReviewVerdict,
    body: githubBody.optional(), comments: z.array(githubInlineComment).max(50).optional() }),
  z.strictObject({ op: z.literal("merge"), ...pull, ...revision,
    method: githubMergeMethod.optional(), auto: z.boolean().optional(), stack: z.boolean().optional(), admin: z.boolean().optional(),
    expectedStack: z.array(z.strictObject({ number: githubNumber, head: githubSha })).min(1).max(100).optional() }),
  z.strictObject({ op: z.literal("previewStackRebase"), ...pull, ...revision }),
  z.strictObject({ op: z.literal("rebaseStack"), ...pull, ...revision, expected: stackRebasePreview }),
  z.strictObject({ op: z.literal("lifecycle"), ...pull, ...revision,
    action: z.enum(["enqueue", "dequeue", "disableAutoMerge", "updateBranch", "rebaseBranch", "deleteBranch", "revert",
      "allowMaintainerEdits", "disallowMaintainerEdits", "approveWorkflows"]) }),
  z.strictObject({ op: z.literal("createPullRequest"), ...scope, title: githubTitle, body: githubBody,
    base: gitBranch.optional(), draft: z.boolean().optional(), expectedHeadSha: githubSha.optional(),
    expectedRepository: githubRepository.optional(), expectedBranch: gitBranch.optional() }),
  z.strictObject({ op: z.literal("preparePullRequest"), ...scope, base: gitBranch.optional() }),
  z.strictObject({ op: z.literal("createIssue"), ...scope, title: githubTitle, body: githubBody.optional(), expectedRepository: githubRepository.optional(),
    labels: nameSet(50).optional(), assignees: nameSet(25).optional() }),
  z.strictObject({ op: z.literal("checkLog"), ...pull, ...revision,
    name: githubName, checkUrl: text(4096).optional(), tailLines: z.number().int().min(1).max(2000).optional() }),
  z.strictObject({ op: z.literal("rerunChecks"), ...pull, ...revision, name: githubName.optional(), checkUrl: text(4096).optional() }),
  z.strictObject({ op: z.literal("guide"), ...pull, generate: z.boolean().optional() }),
  z.strictObject({ op: z.literal("guideProgress"), ...pull, expectedHeadSha: githubSha,
    position: z.number().int().min(0).max(7), seen: z.array(z.number().int().min(0).max(7)).max(8) }),
]);
export type GithubRequest = z.infer<typeof githubRequest>;
export type GithubKind = z.infer<typeof githubKind>;
export type GithubState = z.infer<typeof githubState>;
export type GithubFilter = z.infer<typeof githubFilter>;
export type GithubInlineComment = z.infer<typeof githubInlineComment>;
export type GithubStackRebasePreview = z.infer<typeof stackRebasePreview>;
export type GithubCommentKind = z.infer<typeof githubCommentKind>;
export type GithubReaction = z.infer<typeof githubReaction>;
export type GithubReactionGroup = { reaction: GithubReaction; count: number; selected: boolean };

export type GithubItemRef = { kind: GithubKind; repository: string; number: number; url: string };
export type GithubLocation = {
  ref: GithubItemRef;
  tab: "summary" | "timeline" | "code" | "checks";
  anchor?: string;
  commit?: string;
  diff?: { digest: string; start?: number; end?: number; side?: "old" | "new"; endSide?: "old" | "new" };
};

export function githubRef(kind: GithubKind, repository: string, number: number): GithubItemRef {
  return { kind, repository, number, url: `https://github.com/${repository}/${kind === "pullRequest" ? "pull" : "issues"}/${number}` };
}

// Adapted from packages/shared/src/pullRequestAnchor.ts in T3 Code v0.1.12 (MIT).
export function parseGithubLocation(raw: string): GithubLocation | undefined {
  const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(pull|issues)\/(\d+)(\/[^?#]*)?(?:\?[^#]*)?(?:#(.*))?$/i.exec(raw.trim());
  if (!match) return;
  const [, repository, kind, digits, path = "", hash = ""] = match;
  const number = Number(digits);
  if (!repository || !githubRepository.safeParse(repository).success || !githubNumber.safeParse(number).success) return;
  const ref = githubRef(kind?.toLowerCase() === "pull" ? "pullRequest" : "issue", repository.toLowerCase(), number);
  const commit = /^\/commits\/([a-f0-9]{40})\/?$/i.exec(path)?.[1];
  if (ref.kind === "issue" ? !/^\/?$/.test(path) : !commit && !/^(?:\/(?:files|commits|checks))?\/?$/.test(path)) return;
  let anchor: string;
  try { anchor = decodeURIComponent(hash).toLowerCase(); }
  catch { return; }
  const diff = /^diff-([a-f0-9]{32}|[a-f0-9]{64})(?:([lr])(\d+)(?:-([lr])(\d+))?)?$/.exec(anchor);
  if (ref.kind === "pullRequest" && diff?.[1]) {
    const start = Number(diff[3]);
    const end = Number(diff[5] ?? diff[3]);
    if (!diff[2] || (githubNumber.safeParse(start).success && githubNumber.safeParse(end).success)) {
      return { ref, tab: "code", commit, diff: { digest: diff[1], ...(diff[2] && {
        start, end, side: diff[2] === "l" ? "old" : "new", endSide: (diff[4] ?? diff[2]) === "l" ? "old" : "new",
      }) } };
    }
  }
  if (/^(?:(?:issuecomment-|pullrequestreview-|discussion_r|r|commitcomment-|event-)\d+|discussion-diff-\d+(?:[lr]\d+(?:-[lr]\d+)?)?)$/.test(anchor)) {
    return { ref, tab: "timeline", anchor: anchor.replace(/^(?:r|discussion-diff-)(\d+)(?:[lr]\d+(?:-[lr]\d+)?)?$/, "discussion_r$1") };
  }
  const tab = /^\/checks\/?$/.test(path) ? "checks" : /^\/(?:files|commits)(?:\/|$)/.test(path) ? "code" : "summary";
  return { ref, tab, commit, anchor: anchor || undefined };
}

export type GithubListItem = {
  ref: GithubItemRef; title: string; state: GithubState; draft: boolean; author?: string;
  labels: string[]; assignees: string[]; commentCount?: number; updatedAt?: string;
  reviewDecision?: string; checkState?: string; stateReason?: string; headBranch?: string; baseBranch?: string;
};
export type GithubCheck = {
  name: string; status: string; workflow?: string; url?: string;
  phase: "passed" | "pending" | "failed" | "actionRequired" | "unknown";
};
export type GithubDetail = GithubListItem & {
  body: string; createdAt?: string; closedAt?: string; mergedAt?: string;
  headSha?: string; headBranch?: string; baseSha?: string; baseBranch?: string;
  headRepository?: string; mergeability?: string; mergeState?: string; checks: GithubCheck[];
  checksAvailable: boolean; reviewers: string[]; changedFiles?: number; additions?: number; deletions?: number;
  autoMerge?: boolean; maintainerCanModify?: boolean; viewerCanUpdate?: boolean;
};
// Why GitHub will not merge an open pull request right now. Only the panel shows it.
export type GithubMergeBlock = "permission" | "queued" | "autoMerge" | "conflict" | "checking" | "behind"
  | "changesRequested" | "review" | "checks" | "rules";
export type GithubPermissions = {
  update: boolean; comment: boolean; triage: boolean; close: boolean; reopen: boolean;
  review: boolean; approve: boolean; merge: boolean; autoMerge: boolean; disableAutoMerge?: boolean; adminMerge?: boolean;
  mergeBlock?: GithubMergeBlock; ready: boolean;
  draft: boolean; queue: boolean; inQueue: boolean; updateBranch: boolean; canRebaseBranch: boolean;
  maintainerEdits: boolean; deleteBranch: boolean; revert: boolean; stackMerge?: boolean; stackAutoMerge?: boolean; stackRebase?: boolean; workflowApproval?: boolean;
  mergeMethods: z.infer<typeof githubMergeMethod>[]; defaultMergeMethod?: z.infer<typeof githubMergeMethod>;
};
export type GithubIssueStatus = { name: string; value: string; closed: boolean; reason?: string; id?: string };
export type GithubOverview = {
  detail: GithubDetail; permissions: GithubPermissions; issueStates?: GithubIssueStatus[]; issueStatus?: GithubIssueStatus;
  bodyReactions?: GithubReactionGroup[]; canReact?: boolean;
  linkedPullRequests: { ref: GithubItemRef; title: string; state: GithubState }[];
  stack?: { number: number; layers: { ref: GithubItemRef; title: string; headSha?: string; state: GithubState }[] };
};
export type GithubComment = {
  id: string; kind: GithubCommentKind; body: string; author?: string; createdAt: string;
  url?: string; canEdit: boolean; reviewState?: string; minimized?: boolean; canReact?: boolean; reactions?: GithubReactionGroup[];
};
export type GithubReviewThread = {
  id: string; path: string; line?: number; startLine?: number; side?: "old" | "new";
  isResolved: boolean; isOutdated: boolean; canReply: boolean; canResolve: boolean; canUnresolve: boolean;
  comments: GithubComment[];
};
export type GithubActivity = {
  comments: GithubComment[]; threads: GithubReviewThread[];
  events: { id: string; type: string; author?: string; createdAt: string; commit?: { sha: string; title: string } }[];
  nextCursor?: string; viewer?: string;
};
const checkState = z.enum(["none", "pending", "failed", "passed"]);
export const githubLinkSnapshotSchema = z.looseObject({
  title: z.string(),
  stats: z.object({
    files: z.number().optional(), additions: z.number().optional(), deletions: z.number().optional(),
    passing: z.number(), total: z.number(),
  }).optional(),
  state: z.enum(["open", "draft", "closed", "merged", "unknown"]),
  head: z.string().optional(),
  checks: z.enum(["none", "pending", "failed", "passed", "unknown"]),
  running: z.boolean().optional(),
  headBranch: z.string().optional(),
  baseBranch: z.string().optional(),
  terminalAt: z.number().optional(),
  readAt: z.number(),
});
export const githubLinkSchema = z.looseObject({
  reference: z.string(),
  title: z.string(),
  source: z.enum(["manual", "agent", "created", "branch", "stack"]).optional(),
  linkedAt: z.number().optional(),
  registrationID: z.string().optional(),
  snapshot: githubLinkSnapshotSchema.optional(),
  pendingAutomaticWatch: z.looseObject({ baseline: githubLinkSnapshotSchema.optional() }).optional(),
  stackPosition: z.looseObject({ number: githubNumber, layer: githubNumber, count: githubNumber }).optional(),
});
export const githubWatchSchema = z.looseObject({
  id: z.string(),
  reference: z.string(),
  until: z.enum(["checks", "merged"]),
  automatic: z.boolean().optional(),
  manual: z.boolean().optional(),
  cursor: z.looseObject({
    head: z.string(),
    checks: checkState,
    failureIDs: z.array(z.string()),
    conflicting: z.boolean(),
    pendingJobs: z.boolean().optional(),
    workflowApprovalHead: z.string().optional(),
    feedbackIDs: z.array(z.string()),
    checksAwaitedSince: z.number().optional(),
    startedAt: z.number().optional(),
    repairs: z.looseObject({ head: z.string(), count: z.number() }).optional(),
  }),
});
export type GithubLinkSnapshot = z.infer<typeof githubLinkSnapshotSchema>;
export type GithubObservation = { detail: GithubDetail; snapshot: GithubLinkSnapshot };
export type GithubLink = z.infer<typeof githubLinkSchema>;
export type GithubWatch = z.infer<typeof githubWatchSchema>;
export function githubWatchWaiting(watch: GithubWatch, now = Date.now() / 1000 - 978_307_200) {
  if (watch.until === "merged") return true;
  if (watch.cursor.checksAwaitedSince !== undefined && now - watch.cursor.checksAwaitedSince < 900) return true;
  return watch.cursor.pendingJobs ?? watch.cursor.checks === "pending";
}
export const githubWatchWakeSchema = z.looseObject({
  id: z.string(), reference: z.string(), changes: z.array(z.string()),
  fixes: z.array(z.enum(["conflicts", "failedChecks", "feedback", "passedChecks", "closed"])).optional(),
});
export type GithubWatchWake = z.infer<typeof githubWatchWakeSchema>;
export type GithubLinks = {
  pullRequests: GithubLink[]; issues: GithubLink[]; watches?: GithubWatch[]; dismissed?: string[]; wakes?: GithubWatchWake[];
};
export type GithubFile = {
  path: string; previousPath?: string; status: string; additions: number; deletions: number; patch?: string;
  digest: string; legacyDigest: string;
};
export type GithubCommit = { sha: string; title: string; author?: string; date?: string };
export type GithubCreation = { repository: string; remote: string; branch: string; base: string; headSha: string; existing?: GithubItemRef; context?: string };
export type GithubGuideStop = {
  title: string; summary: string; attention?: { kind: string; note: string };
  excerpts: { path: string; side: "old" | "new"; start: number; end: number; caption: string; digest: string; lines: string[] }[];
  files: { path: string; note: string }[];
  notes: { path: string; line: number; title: string; body: string }[];
  questions: string[];
};
export type GithubGuide = {
  reference: string; headSha: string; markdown: string; createdAt: number; stops?: GithubGuideStop[]; limitedContext?: boolean;
  model?: Record<string, unknown>; position?: number; seen?: number[];
};
export type GithubCommentBaseline = z.infer<typeof commentBaseline>;
export type GithubCommentReceipt = { body: string; baseline: GithubCommentBaseline };
export type GithubResponse =
  | { type: "repository"; repository: string }
  | { type: "list"; repository: string; items: GithubListItem[]; nextCursor?: string }
  | { type: "detail"; detail: GithubDetail }
  | { type: "overview"; overview: GithubOverview }
  | { type: "activity"; activity: GithubActivity }
  | { type: "media"; data?: { mimeType: string; bytes: Uint8Array } }
  | { type: "files"; files: GithubFile[]; nextPage?: number }
  | { type: "commits"; commits: GithubCommit[]; nextPage?: number }
  | { type: "diff"; patch: string }
  | { type: "links"; links: GithubLinks }
  | { type: "discovery"; link?: GithubLink }
  | { type: "updated"; ref: GithubItemRef; detail?: GithubDetail; alreadyLinked?: boolean; created?: boolean }
  | { type: "commentBaseline"; baseline: GithubCommentBaseline }
  | { type: "commentReceipt"; pending?: GithubCommentReceipt }
  | { type: "commentRejected"; message: string }
  | ({ type: "commentPending"; ref: GithubItemRef; message: string } & GithubCommentReceipt)
  | { type: "commentCheck"; found: boolean }
  | { type: "log"; text: string; truncated: boolean }
  | { type: "rerun"; checks: { name: string; rerun: boolean; detail?: string }[] }
  | { type: "creation"; target: GithubCreation }
  | { type: "stackRebasePreview"; preview: GithubStackRebasePreview }
  | { type: "guide"; guide?: GithubGuide; stale: boolean; enabled: boolean; error?: string };

export type GithubInvoke = (request: GithubRequest) => Promise<GithubResponse>;
