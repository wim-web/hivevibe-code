import { createHash } from "node:crypto";
import { z } from "zod";
import {
  githubBody, githubComment, githubCursor, githubFilter, githubId, githubInlineComment, githubMergeMethod, githubName,
  githubNumber, githubRef, githubRepository, githubReviewVerdict, githubSha, githubState, githubTitle, githubWatchWaiting, parseGithubLocation,
  type GithubDetail, type GithubIssueStatus, type GithubItemRef, type GithubLink, type GithubListItem, type GithubRequest,
  type GithubResponse, type GithubScope,
} from "./contract";
import { checkoutRepository, checkedIdentity, itemPath, readList, readDetail } from "./read";
import { GithubService, type GithubExecution } from "./service";
import { assertRevision, message } from "./write";

const limit = z.number().int().min(1).max(100);
const names = z.array(githubName).max(25);
const pullTarget = { url: z.string().max(4096).optional(), number: githubNumber.optional(),
  repository: githubRepository.optional(), host: z.literal("github.com").optional() };
const issueTarget = { url: z.string().max(4096).optional(), key: z.string().max(16).optional(), projectId: githubId.optional() };
const scope = { threadId: githubId.optional() };
const include = z.enum(["body", "checks", "comments", "reviews", "threads", "files", "commits", "diff"]);
type Section = z.infer<typeof include>;
const schemas = {
  pull_request_list: z.strictObject({
    state: githubFilter.optional(), involvement: z.enum(["all", "authored", "reviewing"]).optional(),
    query: z.string().max(200).optional(), cursor: githubCursor.optional(), page: githubNumber.optional(), limit: limit.optional(),
  }),
  pull_request_read: z.strictObject({ ...pullTarget, include: z.array(include).max(8).optional(), includeResolved: z.boolean().optional(), cursor: githubCursor.optional() }),
  pull_request_create: z.strictObject({ title: githubTitle, body: githubBody, base: githubName.optional(), draft: z.boolean().optional() }),
  pull_request_update: z.strictObject({ ...pullTarget, title: githubTitle.optional(), body: githubBody.optional(),
    ready: z.boolean().optional(), state: z.enum(["open", "closed"]).optional(), addLabels: names.optional(),
    removeLabels: names.optional(), requestReviewers: names.optional() }),
  pull_request_review: z.strictObject({ ...pullTarget, verdict: githubReviewVerdict, body: githubBody.optional(),
    expectedHeadSha: githubSha.optional(), comments: z.array(githubInlineComment).max(50).optional() }),
  pull_request_respond: z.strictObject({ ...pullTarget, reviewThreadId: githubId.optional(), body: githubComment.optional(), resolved: z.boolean().optional() }),
  pull_request_merge: z.strictObject({ ...pullTarget, expectedHeadSha: githubSha, method: githubMergeMethod.optional(),
    auto: z.boolean().optional(), stack: z.boolean().optional() }),
  link_pull_request: z.strictObject(pullTarget),
  link_pull_requests: z.strictObject({ urls: z.array(z.string().max(4096)).min(1).max(100) }),
  unlink_pull_request: z.strictObject(pullTarget),
  unlink_pull_requests: z.strictObject({ states: z.array(githubState).min(1).max(3) }),
  list_thread_pull_requests: z.strictObject({ states: z.array(githubState).max(3).optional(), cursor: githubCursor.optional() }),
  write_pull_request_guides: z.strictObject({ pullRequests: z.array(z.strictObject(pullTarget)).min(1).max(20) }),
  read_pull_request_guide: z.strictObject(pullTarget),
  watch_pull_request: z.strictObject({ ...pullTarget, until: z.enum(["checks", "merged"]).optional() }),
  unwatch_pull_request: z.strictObject(pullTarget),
  list_issues: z.strictObject({ projectId: githubId.optional(), state: z.enum(["open", "closed", "all"]).optional(),
    query: z.string().max(200).optional(), limit: limit.optional(), cursors: z.record(githubRepository, githubCursor).optional() }),
  read_issue: z.strictObject(issueTarget),
  create_issue: z.strictObject({ projectId: githubId.optional(), scope: githubRepository.optional(), title: githubTitle,
    body: githubBody.optional(), labels: z.array(githubName).max(50).optional(), assignees: names.optional() }),
  comment_on_issue: z.strictObject({ ...issueTarget, body: githubComment }),
  set_issue_state: z.strictObject({ ...issueTarget, state: githubName }),
  link_issue: z.strictObject({ ...issueTarget, ...scope }),
  unlink_issue: z.strictObject({ ...issueTarget, ...scope }),
  list_thread_issues: z.strictObject(scope),
  ci_logs: z.strictObject({ ...pullTarget, check: githubName.optional(), tailLines: z.number().int().min(1).max(2000).optional() }),
  ci_rerun: z.strictObject({ ...pullTarget, check: githubName.optional() }),
};
type Name = keyof typeof schemas;
type Arguments<N extends Name> = z.infer<(typeof schemas)[N]>;
type Reply = Record<string, unknown>;

export type GithubToolEvent = { threadID: string; name: string; argumentsJSON: string };
export type GithubToolOptions = Pick<GithubExecution, "signal" | "beforeWrite" | "validateWrite">;

class ToolCall {
  readonly scope: GithubScope;
  readonly execution: GithubExecution;
  private approval?: Promise<void>;

  constructor(readonly service: GithubService, readonly event: GithubToolEvent, readonly options: GithubToolOptions) {
    this.scope = { threadId: event.threadID };
    this.execution = { ...options, agent: true, beforeWrite: (label) => this.authorize(label) };
  }

  read(request: GithubRequest): Promise<GithubResponse> { return this.service.handle(request, this.execution); }

  async authorize(label: string) {
    this.options.signal?.throwIfAborted();
    this.options.validateWrite?.();
    if (!this.options.beforeWrite) throw new Error("GitHub writes require turn authorization.");
    this.approval ??= this.options.beforeWrite(label);
    await this.approval;
    this.options.signal?.throwIfAborted();
    this.options.validateWrite?.();
  }

  get context() { return this.service.context(this.scope, this.options.signal); }
  async pr(input: z.infer<z.ZodObject<typeof pullTarget>>): Promise<GithubItemRef> {
    const { cli } = this.context;
    const { repository } = await checkoutRepository(cli);
    if (input.repository && input.repository.toLowerCase() !== repository) throw new Error("The PR is outside this checkout's GitHub repository.");
    if (input.url !== undefined || input.number !== undefined) {
      const ref = await this.service.resolveTarget(cli, "pullRequest", input.url ?? input.number!);
      if (ref.repository !== repository || input.number !== undefined && ref.number !== input.number) {
        throw new Error("The GitHub PR target does not match this checkout.");
      }
      return ref;
    }
    const found = await this.service.currentPullRequest(this.scope, this.options.signal);
    if (!found) throw new Error("No open pull request for this branch. Pass a pull request number or URL.");
    return found;
  }
  async issue(input: Arguments<"read_issue"> & { threadId?: string }): Promise<{ ref: GithubItemRef; scope: GithubScope; projectId: string }> {
    if ((input.url === undefined) === (input.key === undefined)) throw new Error("Pass one GitHub issue URL or key, such as #42.");
    const thread = input.threadId ? { threadId: input.threadId } : this.scope;
    const ownProject = this.service.context(thread, this.options.signal).context.projectId;
    const scope: GithubScope = input.projectId && ownProject !== input.projectId ? { projectId: input.projectId } : thread;
    const { cli, context } = this.service.context(scope, this.options.signal);
    return { ref: await this.service.resolveTarget(cli, "issue", input.url ?? input.key!), scope, projectId: context.projectId };
  }
}

export async function handlePullRequestTool(service: GithubService, event: GithubToolEvent, options: GithubToolOptions = {}): Promise<Reply> {
  options.signal?.throwIfAborted();
  if (!Object.hasOwn(schemas, event.name) || event.argumentsJSON.length > 2 * 1024 * 1024) throw new Error("Unknown or oversized GitHub tool request.");
  let input: unknown;
  try { input = JSON.parse(event.argumentsJSON); }
  catch { throw new Error("GitHub tool arguments must be a JSON object."); }
  const call = new ToolCall(service, event, options);
  const name = event.name as Name;
  const result = await handlers[name](call, input);
  options.signal?.throwIfAborted();
  if (Buffer.byteLength(JSON.stringify(result)) > 2 * 1024 * 1024) throw new Error("GitHub tool output exceeded its size limit. Request fewer sections.");
  return result;
}

function decode<N extends Name>(name: N, handler: (call: ToolCall, args: Arguments<N>) => Promise<Reply>) {
  return (call: ToolCall, raw: unknown) => handler(call, schemas[name].parse(raw) as Arguments<N>);
}

const handlers: Record<Name, (call: ToolCall, input: unknown) => Promise<Reply>> = {
  pull_request_list: decode("pull_request_list", listPulls),
  pull_request_read: decode("pull_request_read", readPull),
  pull_request_create: decode("pull_request_create", async (call, args) => {
    const result = await call.read({ op: "createPullRequest", scope: call.scope, ...args });
    if (result.type !== "updated") throw new Error("The pull request could not be created.");
    return { ...identity(result.ref), ...(result.detail && representation(result.detail)), created: result.created === true };
  }),
  pull_request_update: decode("pull_request_update", async (call, { url, number, repository, host, ...args }) => {
    const { ref, detail } = await toolPull(call, { url, number, repository, host });
    const result = await call.read({ op: "updatePullRequest", scope: call.scope, target: ref.url, ...revision(detail), ...args });
    return updateReply(result, detail);
  }),
  pull_request_review: decode("pull_request_review", async (call, { url, number, repository, host, ...args }) => {
    const { ref, detail } = await toolPull(call, { url, number, repository, host });
    if (args.verdict === "approve" && !args.expectedHeadSha) throw new Error("Approval requires the headSha from pull_request_read.");
    await call.read({ op: "review", scope: call.scope, target: ref.url, ...revision(detail), verdict: args.verdict,
      body: args.body, comments: args.comments, expectedHeadSha: args.expectedHeadSha ?? detail.headSha! });
    return { ...representation(detail), submitted: true };
  }),
  pull_request_respond: decode("pull_request_respond", async (call, { url, number, repository, host, body, reviewThreadId, resolved }) => {
    if (!body && resolved === undefined || resolved !== undefined && !reviewThreadId) throw new Error("Provide a reply or a review thread ID and its resolution.");
    const { ref, detail } = await toolPull(call, { url, number, repository, host });
    if (body) {
      const result = await call.read({ op: "comment", scope: call.scope, kind: "pullRequest", target: ref.url, body,
        reviewThreadId, expectedHeadSha: detail.headSha });
      if (result.type === "commentRejected") throw new Error(result.message);
      if (result.type === "commentPending") throw new Error("GitHub did not confirm the comment. Read the current timeline and check before retrying.");
    }
    if (reviewThreadId && resolved !== undefined) {
      try {
        await call.read({ op: "resolveReviewThread", scope: call.scope, target: ref.url, ...revision(detail), id: reviewThreadId, resolved });
      } catch (error) {
        if (!body || call.options.signal?.aborted) throw error;
        throw new Error("The reply was posted, but changing the review thread failed. Retry without body. " + message(error));
      }
    }
    return { ...identity(ref), replied: body !== undefined, resolved: resolved ?? null };
  }),
  pull_request_merge: decode("pull_request_merge", async (call, { url, number, repository, host, ...args }) => {
    const ref = await call.pr({ url, number, repository, host });
    const result = await call.read({ op: "merge", scope: call.scope, target: ref.url, ...args });
    return result.type === "updated"
      ? { ...identity(ref), ...(result.detail && representation(result.detail)), merged: result.detail?.state === "merged", auto: args.auto === true }
      : identity(ref);
  }),
  link_pull_request: decode("link_pull_request", async (call, args) => {
    const ref = await call.pr(args);
    const result = await call.read({ op: "link", kind: "pullRequest", scope: call.scope, target: ref.url });
    return result.type === "updated" ? { ...identity(ref), ...(result.detail && representation(result.detail)), alreadyLinked: result.alreadyLinked } : identity(ref);
  }),
  link_pull_requests: decode("link_pull_requests", async (call, args) => {
    const { repository } = await checkoutRepository(call.context.cli);
    const refs = new Map<string, GithubItemRef>();
    const invalidUrls: string[] = [];
    for (const url of args.urls) {
      const ref = parseGithubLocation(url)?.ref;
      if (ref?.kind === "pullRequest" && ref.repository === repository) refs.set(ref.url, ref);
      else invalidUrls.push(url);
    }
    if (refs.size) await call.authorize([...refs.keys()].join("\n"));
    const linked: number[] = [];
    const alreadyLinked: number[] = [];
    const failed: Reply[] = [];
    for (const ref of refs.values()) {
      await call.options.signal?.throwIfAborted();
      try {
        const result = await call.read({ op: "link", kind: "pullRequest", scope: call.scope, target: ref.url });
        if (result.type === "updated") (result.alreadyLinked ? alreadyLinked : linked).push(ref.number);
      } catch (error) { if (call.options.signal?.aborted) throw error; failed.push({ ...identity(ref), detail: message(error) }); }
    }
    const group = (numbers: number[]) => numbers.length ? [{ host: "github.com", repository, numbers }] : [];
    return { linked: group(linked), alreadyLinked: group(alreadyLinked), linkedCount: linked.length + alreadyLinked.length, invalidUrls, failed };
  }),
  unlink_pull_request: decode("unlink_pull_request", async (call, args) => {
    const ref = await call.pr(args);
    await call.read({ op: "unlink", kind: "pullRequest", scope: call.scope, target: ref.url });
    return { url: ref.url, watching: false };
  }),
  unlink_pull_requests: decode("unlink_pull_requests", async (call, args) => {
    const { repository } = await checkoutRepository(call.context.cli);
    const result = await call.read({ op: "links", scope: call.scope });
    if (result.type !== "links") throw new Error("Linked pull requests are unavailable.");
    const matches = result.links.pullRequests.flatMap((link) => {
      const ref = parseGithubLocation(link.reference)?.ref;
      const state = linkState(link);
      return ref?.repository === repository && state && args.states.includes(state) ? [ref] : [];
    });
    if (matches.length) await call.authorize(matches.map((item) => item.url).join("\n"));
    for (const ref of matches) await call.read({ op: "unlink", kind: "pullRequest", scope: call.scope, target: ref.url });
    return { unlinked: matches.length ? [{ host: "github.com", repository, numbers: matches.map((ref) => ref.number) }] : [],
      unlinkedCount: matches.length, states: args.states };
  }),
  list_thread_pull_requests: decode("list_thread_pull_requests", listLinks),
  write_pull_request_guides: decode("write_pull_request_guides", async (call, args) => {
    const refs = await Promise.all(args.pullRequests.map((target) => call.pr(target)));
    await call.authorize(refs.map((ref) => ref.url).join("\n"));
    const guides: Reply[] = [];
    for (const ref of refs) {
      try {
        const result = await call.read({ op: "guide", scope: call.scope, target: ref.url, generate: true });
        guides.push({ ...identity(ref), state: result.type === "guide" && result.guide ? "complete" : "unavailable" });
      } catch (error) { if (call.options.signal?.aborted) throw error; guides.push({ ...identity(ref), state: "failed", error: message(error) }); }
    }
    return { pullRequests: guides };
  }),
  read_pull_request_guide: decode("read_pull_request_guide", async (call, args) => {
    const ref = await call.pr(args);
    const result = await call.read({ op: "guide", scope: call.scope, target: ref.url });
    return { ...identity(ref), ...(result.type === "guide" && {
      enabled: result.enabled, guide: result.guide ?? null, stale: result.stale, state: result.guide ? "complete" : "idle",
    }) };
  }),
  watch_pull_request: decode("watch_pull_request", async (call, args) => {
    const ref = await call.pr(args);
    const result = await call.read({ op: "watch", scope: call.scope, target: ref.url, until: args.until });
    const links = await call.read({ op: "links", scope: call.scope });
    const watch = links.type === "links" ? links.links.watches?.find((item) => item.reference === ref.url) : undefined;
    return { ...identity(ref), ...(result.type === "updated" && result.detail && representation(result.detail)), watching: Boolean(watch),
      waiting: Boolean(watch && githubWatchWaiting(watch)) };
  }),
  unwatch_pull_request: decode("unwatch_pull_request", async (call, args) => {
    const ref = await call.pr(args);
    await call.read({ op: "unwatch", scope: call.scope, target: ref.url });
    return { url: ref.url, watching: false };
  }),
  list_issues: decode("list_issues", async (call, args) => {
    const scope: GithubScope = args.projectId ? { projectId: args.projectId } : call.scope;
    const { cli, context } = call.service.context(scope, call.options.signal);
    const { repository } = await checkoutRepository(cli);
    if (Object.keys(args.cursors ?? {}).some((key) => key !== repository)) throw new Error("The issue cursor does not belong to this checkout.");
    const result = await call.read({ op: "list", kind: "issue", scope, state: args.state, query: args.query, limit: args.limit, cursor: args.cursors?.[repository], order: "updated" });
    if (result.type !== "list" || result.repository !== repository) throw new Error("The issue checkout changed.");
    return { issues: result.items.map((item) => issueRow(item, context.projectId)), nextCursors: result.nextCursor ? { [repository]: result.nextCursor } : {}, errors: [] };
  }),
  read_issue: decode("read_issue", async (call, args) => {
    const { ref, scope, projectId } = await call.issue(args);
    const result = await call.read({ op: "overview", scope, kind: "issue", target: ref.url });
    if (result.type !== "overview") throw new Error("The issue is unavailable.");
    const { detail, permissions, issueStatus, issueStates, linkedPullRequests } = result.overview;
    const timeline = await call.read({ op: "activity", scope, kind: "issue", target: ref.url });
    const activity = timeline.type === "activity" ? timeline.activity : undefined;
    return { ...issueRow(detail, projectId), body: detail.body, createdAt: detail.createdAt, closedAt: detail.closedAt,
      state: issueStatus ? issueStatusValue(issueStatus) : issueRow(detail, projectId).state,
      states: issueStates?.map(issueStatusValue) ?? [], writable: permissions.comment,
      capabilities: { create: permissions.comment, edit: permissions.update, comment: permissions.comment,
        labels: permissions.triage, assignees: permissions.triage, linkedPullRequests: true },
      comments: activity?.comments.map((row) => ({ ...row, body: row.body.slice(0, 8192) })) ?? [],
      commentsTruncated: Boolean(activity?.nextCursor), linkedPullRequests: linkedPullRequests.map((pr) => ({ url: pr.ref.url, title: pr.title, state: pr.state, closesIssue: true })),
    };
  }),
  create_issue: decode("create_issue", async (call, { scope: requested, projectId, ...args }) => {
    const scope: GithubScope = projectId ? { projectId } : call.scope;
    const context = call.service.context(scope, call.options.signal);
    const { repository } = await checkoutRepository(context.cli);
    if (requested && requested.toLowerCase() !== repository) throw new Error("Use the selected checkout's GitHub repository as the issue scope.");
    const result = await call.read({ op: "createIssue", scope, expectedRepository: repository, ...args });
    if (result.type !== "updated" || result.ref.repository !== repository) throw new Error("GitHub did not confirm issue creation.");
    return issueIdentity(result.ref, context.context.projectId);
  }),
  comment_on_issue: decode("comment_on_issue", async (call, { body, ...args }) => {
    const { ref, scope, projectId } = await call.issue(args);
    const result = await call.read({ op: "comment", scope, kind: "issue", target: ref.url, body });
    if (result.type === "commentRejected") throw new Error(result.message);
    return { ...issueIdentity(ref, projectId), ...(result.type === "commentPending"
      ? { posted: null, status: "unconfirmed", detail: "Check the issue's comments before retrying." } : { posted: true }) };
  }),
  set_issue_state: decode("set_issue_state", async (call, { state, ...args }) => {
    const { ref, scope, projectId } = await call.issue(args);
    const summary = await call.read({ op: "overview", scope, kind: "issue", target: ref.url });
    const selected = summary.type === "overview" ? summary.overview.issueStates?.find((item) => item.name === state || item.value === state) : undefined;
    if (!selected) throw new Error("Choose an issue state returned by read_issue.");
    await call.read({ op: "updateIssue", scope, target: ref.url, state: selected.value });
    return { ...issueIdentity(ref, projectId), state: issueStatusValue(selected) };
  }),
  link_issue: decode("link_issue", (call, args) => issueLink(call, args, true)),
  unlink_issue: decode("unlink_issue", (call, args) => issueLink(call, args, false)),
  list_thread_issues: decode("list_thread_issues", async (call, args) => {
    const scope: GithubScope = args.threadId ? { threadId: args.threadId } : call.scope;
    const { projectId } = call.service.context(scope, call.options.signal).context;
    const result = await call.read({ op: "links", scope });
    return { issues: result.type === "links" ? result.links.issues.flatMap((link) => {
      const ref = parseGithubLocation(link.reference)?.ref;
      return ref?.kind === "issue" ? [{ ...issueIdentity(ref, projectId), source: link.source ?? "manual", title: link.title }] : [];
    }) : [] };
  }),
  ci_logs: decode("ci_logs", async (call, { check, tailLines, ...target }) => {
    const { ref, detail } = await toolPull(call, target);
    const checks = detail.checks.filter((item) => check ? item.name === check : item.phase === "failed" || item.phase === "actionRequired");
    const rows: Reply[] = [];
    for (const item of checks) {
      try {
        const result = await call.read({ op: "checkLog", scope: call.scope, target: ref.url, ...revision(detail), name: item.name, checkUrl: item.url, tailLines });
        if (result.type === "log") rows.push({ name: item.name, url: item.url ?? null, log: result.text, truncated: result.truncated, detail: null });
      } catch (error) {
        if (call.options.signal?.aborted) throw error;
        rows.push({ name: item.name, url: item.url ?? null, log: null, truncated: false, detail: message(error) });
      }
    }
    return { ...identity(ref), checks: rows };
  }),
  ci_rerun: decode("ci_rerun", async (call, { check, ...target }) => {
    const { ref, detail } = await toolPull(call, target);
    const result = await call.read({ op: "rerunChecks", scope: call.scope, target: ref.url, ...revision(detail), name: check });
    return { ...identity(ref), checks: result.type === "rerun" ? result.checks : [] };
  }),
};

async function toolPull(call: ToolCall, args: Arguments<"pull_request_read">) {
  const ref = await call.pr(args);
  const detail = await readDetail(call.context.cli, ref);
  return { ref, detail };
}
function revision(detail: GithubDetail) {
  return { expectedHeadSha: detail.headSha!, expectedBase: detail.baseBranch, expectedBaseSha: detail.baseSha };
}
function identity(ref: GithubItemRef) { return { host: "github.com", repository: ref.repository, number: ref.number, url: ref.url }; }
function representation(detail: GithubDetail) {
  return {
    ...identity(detail.ref), title: detail.title, body: detail.body, state: detail.state, draft: detail.draft, isDraft: detail.draft,
    author: detail.author ?? null, headSha: detail.headSha, head: detail.headBranch, headBranch: detail.headBranch, base: detail.baseBranch,
    baseBranch: detail.baseBranch, mergeability: detail.mergeability ?? "UNKNOWN",
    checksSummary: { passed: detail.checks.filter((item) => item.phase === "passed").length,
      pending: detail.checks.filter((item) => ["pending", "unknown", "actionRequired"].includes(item.phase)).length,
      failed: detail.checks.filter((item) => ["failed", "actionRequired"].includes(item.phase)).map((item) => item.name) },
    checks: detail.checks.map((item) => ({ name: item.name, status: item.status, workflow: item.workflow ?? null, url: item.url ?? null })),
  };
}
function updateReply(result: GithubResponse, fallback: GithubDetail) {
  return result.type === "updated" ? { ...representation(result.detail ?? fallback), updated: true } : representation(fallback);
}
function issueIdentity(ref: GithubItemRef, projectId: string) {
  return { projectId, tracker: "github", host: "github.com", scope: ref.repository, key: String(ref.number), displayKey: "#" + ref.number, url: ref.url };
}
function issueStatusValue(status: GithubIssueStatus) {
  return { name: status.name, category: status.closed ? "closed" : "open",
    ...(status.reason && { closeReason: status.reason.replaceAll("_", "-") }) };
}
function issueRow(item: GithubListItem, projectId: string) {
  const names: Record<string, string> = { completed: "Completed", not_planned: "Not planned", duplicate: "Duplicate" };
  const name = item.state === "open" ? "Open" : names[item.stateReason ?? ""] ?? "Closed";
  return { ...issueIdentity(item.ref, projectId), title: item.title, author: item.author ?? null, labels: item.labels,
    assignees: item.assignees, updatedAt: item.updatedAt ?? null, commentCount: item.commentCount ?? 0,
    state: issueStatusValue({ name, value: item.stateReason ?? item.state, closed: item.state !== "open", reason: item.stateReason }) };
}
async function issueLink(call: ToolCall, args: Arguments<"link_issue">, linked: boolean) {
  const { ref, projectId } = await call.issue(args);
  const scope: GithubScope = { threadId: args.threadId ?? call.event.threadID };
  const links = await call.read({ op: "links", scope });
  const existing = links.type === "links" && links.links.issues.some((link) => link.reference === ref.url);
  await call.authorize(ref.url + "\nThread " + scope.threadId);
  await call.read({ op: linked ? "link" : "unlink", scope, kind: "issue", target: ref.url });
  return { ...issueIdentity(ref, projectId), ...(linked ? { alreadyLinked: existing } : { wasLinked: existing }) };
}

const listCursor = z.strictObject({
  repository: githubRepository, state: githubFilter, involvement: z.enum(["all", "authored", "reviewing"]), query: z.string().max(200), after: githubCursor,
});
const readCursor = z.strictObject({
  ref: z.string(), head: githubSha, base: z.string().optional(), includeResolved: z.boolean(),
  positions: z.partialRecord(include, z.number().int().nonnegative().max(2_147_483_647)),
  diffDigest: z.string().optional(),
});
const linkCursor = z.strictObject({ threadId: githubId, states: z.array(githubState).optional(), after: z.string() });
function encodeCursor(value: unknown) { return Buffer.from(JSON.stringify(value)).toString("base64url"); }
function decodeCursor<T>(schema: z.ZodType<T>, cursor: string): T {
  try { return schema.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))); }
  catch { throw new Error("This GitHub continuation is invalid or expired. Read the first page again."); }
}

async function listPulls(call: ToolCall, args: Arguments<"pull_request_list">): Promise<Reply> {
  const { cli } = call.context;
  const { repository } = await checkoutRepository(cli);
  const state = args.state ?? "open";
  const limit = args.limit ?? 30;
  if (args.page) {
    if (args.query !== undefined || args.cursor !== undefined || args.involvement !== undefined) {
      throw new Error("Use cursor pagination for a filtered pull request list.");
    }
    const query = new URLSearchParams({ state: state === "merged" ? "closed" : state, sort: "updated", direction: "desc",
      page: String(args.page), per_page: String(limit) });
    const raw = await cli.api<unknown>(`repos/${repository}/pulls?${query}`);
    const items = z.array(z.object({ number: githubNumber, html_url: z.string(), title: z.string(), state: githubState,
      draft: z.boolean().optional(), merged_at: z.string().nullish(), updated_at: z.string().nullish() })).parse(raw);
    const rows = items.flatMap((item) => {
      const ref = githubRef("pullRequest", repository, item.number);
      checkedIdentity(item.html_url, ref);
      const reported = item.merged_at ? "merged" : item.state;
      return state === "all" || reported === state ? [{ ...identity(ref), title: item.title, state: reported,
        draft: item.draft === true, updatedAt: item.updated_at ?? null }] : [];
    });
    return { repository, items: rows, pullRequests: rows, nextPage: items.length === limit ? args.page + 1 : null };
  }
  const filters = { repository, state, involvement: args.involvement ?? "all", query: args.query ?? "" } as const;
  const cursor = args.cursor ? decodeCursor(listCursor, args.cursor) : undefined;
  if (cursor && Object.entries(filters).some(([key, value]) => cursor[key as keyof typeof filters] !== value)) throw new Error("The pull request list filters changed.");
  const page = await readList(cli, repository, {
    op: "list", scope: call.scope, kind: "pullRequest", limit, order: "updated", ...filters, cursor: cursor?.after,
  });
  const rows = page.items.map((item) => ({
    ...identity(item.ref), title: item.title, state: item.state, author: item.author ?? null, draft: item.draft, isDraft: item.draft,
    headBranch: item.headBranch ?? null, baseBranch: item.baseBranch ?? null,
    updatedAt: item.updatedAt ?? null, reviewDecision: item.reviewDecision?.toLowerCase().replaceAll("_", "-") ?? null,
    checksState: item.checkState === "SUCCESS" ? "passing" : ["FAILURE", "ERROR"].includes(item.checkState ?? "") ? "failing" : item.checkState ? "pending" : null,
    labels: item.labels,
  }));
  if ((await checkoutRepository(cli)).repository !== repository) throw new Error("The checkout repository changed.");
  const next = page.nextCursor ? encodeCursor({ ...filters, after: page.nextCursor }) : null;
  return { repository, items: rows, pullRequests: rows, nextCursor: next, truncated: Boolean(next) };
}

async function readPull(call: ToolCall, args: Arguments<"pull_request_read">): Promise<Reply> {
  const { ref, detail } = await toolPull(call, args);
  const { cli } = call.context;
  const cursor = args.cursor ? decodeCursor(readCursor, args.cursor) : undefined;
  const positions = cursor?.positions ?? {};
  if (cursor && (cursor.ref !== ref.url || cursor.head !== detail.headSha || cursor.base !== detail.baseBranch || !Object.keys(positions).length)) {
    throw new Error("The previous read belongs to another pull request revision. Read it again.");
  }
  const selected = new Set<Section>(cursor ? Object.keys(positions) as Section[] : args.include ?? []);
  const includeResolved = cursor?.includeResolved ?? args.includeResolved ?? false;
  const next = (position: Partial<Record<Section, number>>, diffDigest?: string) =>
    encodeCursor({ ref: ref.url, head: detail.headSha, base: detail.baseBranch, includeResolved, positions: position, diffDigest });
  const result: Reply = representation(detail);
  if (selected.has("checks")) result.checkRuns = result.checks;
  if (selected.has("threads") || selected.has("comments")) {
    const first = await call.read({ scope: call.scope, op: "activity", kind: "pullRequest", target: ref.url });
    if (first.type !== "activity") throw new Error("The pull request activity is unavailable.");
    let activity = first.activity;
    const comments = [...activity.comments];
    for (let page = 1; activity.nextCursor && selected.has("comments") && page < 12; page++) {
      const more = await call.read({ scope: call.scope, op: "activity", kind: "pullRequest", target: ref.url, cursor: activity.nextCursor });
      if (more.type !== "activity") break;
      activity = more.activity;
      comments.push(...activity.comments);
    }
    const threads = first.activity.threads;
    const pages: Partial<Record<Section, number>> = {};
    const conversation: Reply = {};
    result.unresolvedThreads = threads.filter((thread) => !thread.isResolved).length;
    if (selected.has("threads")) {
      const offset = positions.threads ?? 0;
      const visible = threads.filter((thread) => includeResolved || !thread.isResolved);
      const rows = visible.slice(offset, offset + 10).map((thread) => ({
        id: thread.id, path: thread.path, line: thread.line ?? null, isResolved: thread.isResolved, isOutdated: thread.isOutdated,
        comments: thread.comments.slice(0, 6).map((comment) => clippedComment(comment, 2048)), moreComments: thread.comments.length > 6,
      }));
      conversation.reviewThreads = result.threads = rows;
      if (visible.length > offset + rows.length) pages.threads = offset + rows.length;
    }
    if (selected.has("comments")) {
      const offset = positions.comments ?? 0;
      const all = [...comments.map((comment) => clippedComment(comment, 8192)), ...threads.flatMap((thread) =>
        thread.comments.map((comment) => ({ ...clippedComment(comment, 8192), path: thread.path })))].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      const rows = all.slice(offset, offset + 20);
      conversation.comments = result.comments = rows;
      if (all.length > offset + rows.length) pages.comments = offset + rows.length;
    }
    conversation.truncated = Object.keys(pages).length > 0 || Boolean(activity.nextCursor);
    conversation.nextCursor = Object.keys(pages).length ? next(pages) : null;
    result.conversation = conversation;
  }
  for (const section of ["reviews", "files", "commits"] as const) {
    if (!selected.has(section)) continue;
    const page = positions[section] ?? 1;
    if (!page) throw new Error("Invalid pull request page.");
    const raw = z.array(z.record(z.string(), z.unknown())).parse(await cli.api<unknown>(itemPath(ref) + `/${section}?page=${page}&per_page=10`));
    result[section] = raw.map((row) => ({ ...row, ...(typeof row.patch === "string" && row.patch.length > 16_384 && {
      patch: row.patch.slice(0, 16_384), patchTruncated: true,
    }) }));
    result[section + "NextCursor"] = raw.length === 10 ? next({ [section]: page + 1 }) : null;
  }
  if (selected.has("diff")) {
    const data = await call.read({ op: "diff", scope: call.scope, target: ref.url, ...revision(detail) });
    if (data.type !== "diff") throw new Error("The pull request diff is unavailable.");
    const bytes = Buffer.from(data.patch);
    const digest = createHash("sha256").update(bytes).digest("hex");
    const offset = positions.diff ?? 0;
    if (cursor && cursor.diffDigest !== digest || offset > bytes.length || (bytes[offset]! & 0xc0) === 0x80) throw new Error("The pull request diff changed.");
    let end = Math.min(offset + 96 * 1024, bytes.length);
    while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end++;
    const more = end < bytes.length;
    result.diff = { patch: bytes.subarray(offset, end).toString("utf8"), truncated: more, nextCursor: more ? next({ diff: end }, digest) : null };
  }
  if (selected.size) await assertRevision(cli, ref, revision(detail));
  return result;
}

function clippedComment(comment: { id: string; kind: string; author?: string; body: string; createdAt: string; reviewState?: string }, limit: number) {
  return {
    id: comment.id, kind: comment.kind, author: comment.author ?? null, createdAt: comment.createdAt,
    reviewState: comment.reviewState ?? null, body: comment.body.slice(0, limit), bodyTruncated: comment.body.length > limit,
    path: null as string | null,
  };
}
function linkState(link: GithubLink) {
  const state = link.snapshot?.state;
  return state === "draft" ? "open" : state === "unknown" ? undefined : state;
}
async function listLinks(call: ToolCall, args: Arguments<"list_thread_pull_requests">): Promise<Reply> {
  const result = await call.read({ op: "links", scope: call.scope });
  if (result.type !== "links") throw new Error("Linked pull requests are unavailable.");
  const states = args.states ? [...new Set(args.states)].sort() : undefined;
  const rows = result.links.pullRequests.filter((link) => !states || states.includes(linkState(link) ?? "open"));
  let start = 0;
  if (args.cursor) {
    const raw = decodeCursor(linkCursor, args.cursor);
    const index = rows.findIndex((link) => link.reference === raw.after);
    if (raw.threadId !== call.event.threadID || JSON.stringify(states) !== JSON.stringify(raw.states) || index === -1) {
      throw new Error("The linked pull request list changed. Read the first page again.");
    }
    start = index + 1;
  }
  const page = rows.slice(start, start + 100);
  return { pullRequests: page.flatMap((link) => {
    const ref = parseGithubLocation(link.reference)?.ref;
    if (!ref || ref.kind !== "pullRequest") return [];
    const watch = result.links.watches?.find((entry) => entry.reference === link.reference);
    return [{ ...identity(ref), title: link.title, state: linkState(link) ?? null,
      headBranch: link.snapshot?.headBranch ?? null, baseBranch: link.snapshot?.baseBranch ?? null,
      isDraft: link.snapshot?.state === "draft", watching: Boolean(watch || link.pendingAutomaticWatch), waiting: Boolean(link.pendingAutomaticWatch || watch && githubWatchWaiting(watch)) }];
  }), nextCursor: start + page.length < rows.length && page.length
    ? encodeCursor({ threadId: call.event.threadID, states, after: page.at(-1)!.reference }) : null };
}
