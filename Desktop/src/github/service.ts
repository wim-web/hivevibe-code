import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { GithubCLI, GithubCommandError, runGithubCommand, type GithubRunner } from "./cli";
import { pullRequestSnapshot } from "./checks";
import { loadGithubMedia, type GithubMediaFetch } from "./media";
import { previewStackRebase, rebaseStack, sameStackRebase } from "./stackRebase";
import {
  githubBody, githubKind, githubNumber, githubRef, githubRepository, githubRequest, githubSha, githubTitle, parseGithubLocation,
  type GithubActivity, type GithubCommentReceipt, type GithubCreation, type GithubDetail, type GithubFile, type GithubGuide, type GithubItemRef, type GithubLink,
  type GithubLinks, type GithubLinkSnapshot, type GithubRequest, type GithubResponse, type GithubScope, type GithubWatch,
} from "./contract";
import {
  changed, checkoutRepository, findBranchPullRequest, readActivity, readCommits, readDetail, readDiff, readFiles, readList,
  readOverview, remoteRepository, repositoryVars,
} from "./read";
import {
  assertRevision, checkComment, checkLog, commentBaseline, editComment, lifecycle, mergePullRequest, message, postComment,
  reactToItem, readStack, rerunChecks, resolveReviewThread, stackLayers, submitReview, unavailable, uniqueNames, updateItem, type GithubCommentReceipts,
} from "./write";

export type GithubContext = { cwd: string; projectId: string; threadId?: string };
export type GithubWritingContext = {
  branch: string; base: string; baseRef: string; commitSummary: string; diffSummary: string; diffPatch: string;
};
export type GithubPublishInput = { owner: string; name: string; remote: string; private: boolean; transport: "https" | "ssh" };
export type GithubServiceOptions = {
  resolve: (scope: GithubScope) => GithubContext;
  links: (threadId: string) => GithubLinks;
  readPullRequest?: (cli: GithubCLI, ref: GithubItemRef) => Promise<GithubDetail>;
  viewPullRequest?: (threadId: string, ref: GithubItemRef, visible: boolean) => void;
  readLinks?: (threadId: string) => GithubLinks;
  discoverPullRequest?: (threadId: string, signal?: AbortSignal) => Promise<GithubLink | undefined>;
  saveLinks: (threadId: string, update: (current: GithubLinks) => GithubLinks) => void | Promise<void>;
  env?: NodeJS.ProcessEnv;
  run?: GithubRunner;
  fetchMedia?: GithubMediaFetch;
  now?: () => number;
  shouldWatch?: (threadId: string) => boolean;
  canWatch?: (threadId: string) => boolean;
  watchCursor?: (cli: GithubCLI, detail: GithubDetail, baseline: GithubLinkSnapshot | undefined, timestamp: number) => Promise<GithubWatch["cursor"]>;
  generatePullRequestText?: (input: GithubWritingContext & { threadId: string }) => Promise<{ title: string; body: string }>;
  generateGuide?: (input: {
    scope: GithubScope; detail: GithubDetail; patch: string; files: GithubFile[]; limitedContext: boolean; signal?: AbortSignal;
  }) => Promise<string | Omit<GithubGuide, "reference" | "headSha" | "createdAt">>;
  guideEnabled?: (scope: GithubScope) => boolean;
  loadGuide?: (ref: GithubItemRef) => GithubGuide | undefined | Promise<GithubGuide | undefined>;
  saveGuide?: (guide: GithubGuide) => void | Promise<void>;
  onPullRequestStatus?: (threadId: string, link: GithubLink) => void | Promise<void>;
  commentReceipts?: GithubCommentReceipts;
  issueReceipts?: {
    load: (key: string) => GithubIssueCreationReceipt | undefined | Promise<GithubIssueCreationReceipt | undefined>;
    save: (key: string, receipt: GithubIssueCreationReceipt | undefined) => void | Promise<void>;
  };
};
export type GithubExecution = {
  checkoutOnly?: boolean;
  signal?: AbortSignal;
  beforeWrite?: (label: string) => Promise<void>;
  validateWrite?: () => void;
  agent?: boolean;
};

const refNumber = /^#?(\d+)$/;
const checkoutChanged = "The checkout or GitHub repository changed. Review the request and try again.";
export type GithubIssueCreationReceipt = { viewerId: string; previousNumber: number; input?: IssuePayload };
const issuePayloadSchema = z.object({ title: z.string(), body: z.string(), labels: z.array(z.string()), assignees: z.array(z.string()) });
type IssuePayload = z.infer<typeof issuePayloadSchema>;
const issueWindowRow = z.object({
  number: githubNumber, url: z.string(), title: z.string(), body: z.string(),
  author: z.object({ login: z.string() }).nullish(), labels: z.object({ nodes: z.array(z.object({ name: z.string() })) }),
  assignees: z.object({ nodes: z.array(z.object({ login: z.string() })) }),
});
const issueWindowSchema = z.object({
  viewer: z.object({ id: z.string().min(1), login: z.string().min(1) }),
  repository: z.object({ nameWithOwner: z.string(),
    issues: z.object({ pageInfo: z.object({ hasNextPage: z.boolean() }), nodes: z.array(issueWindowRow.nullable()) }) }),
});
const rawIssueCreated = z.object({ number: githubNumber, html_url: z.string(), title: z.string(), body: z.string().nullish(),
  labels: z.array(z.object({ name: z.string() })), assignees: z.array(z.object({ login: z.string() })) });
const issueUnconfirmed = "GitHub did not confirm issue creation. Check the repository before retrying.";
const rawCreated = z.object({ number: githubNumber, html_url: z.string() });
const repositoryName = /^[\w.-]+$/;
const currentTime = () => Date.now() / 1000 - 978_307_200;

type Prepared = { cli: GithubCLI; context: GithubContext; before: (label: string) => Promise<void>; validate: () => void };
type Target = string | number;

export class GithubService {
  private readonly busy = new Set<string>();
  private readonly details = new Map<string, Promise<GithubDetail>>();
  private readonly guides = new Map<string, GithubGuide>();
  private readonly issueReceipts = new Map<string, GithubIssueCreationReceipt>();
  private readonly pendingComments = new Map<string, GithubCommentReceipt>();
  private readonly commentReceipts: GithubCommentReceipts = {
    load: async (ref) => this.pendingComments.get(ref.url) ?? await this.options.commentReceipts?.load(ref),
    save: async (ref, receipt) => {
      await this.options.commentReceipts?.save(ref, receipt);
      if (receipt) this.pendingComments.set(ref.url, receipt);
      else this.pendingComments.delete(ref.url);
    },
  };
  private readonly generating = new Map<string, Promise<GithubGuide>>();
  private readonly clock: () => number;

  constructor(private readonly options: GithubServiceOptions) {
    this.clock = options.now ?? currentTime;
  }

  context(scope: GithubScope, signal?: AbortSignal) {
    const context = this.options.resolve(scope);
    const env = this.options.env ?? process.env;
    const fallback = "/opt/homebrew/bin:/usr/local/bin:/opt/local/bin:/usr/bin:/bin";
    const cli = new GithubCLI(context.cwd, { ...env, PATH: env.PATH ? env.PATH + ":" + fallback : fallback }, this.options.run ?? runGithubCommand, signal);
    return { cli, context };
  }

  private prepare(scope: GithubScope, execution: GithubExecution): Prepared {
    const { cli, context } = this.context(scope, execution.signal);
    const validate = () => {
      execution.signal?.throwIfAborted();
      execution.validateWrite?.();
      const live = this.options.resolve(scope);
      if (live.cwd !== context.cwd || live.projectId !== context.projectId || live.threadId !== context.threadId) throw new Error(checkoutChanged);
    };
    return { cli, context, validate, before: async (label) => {
      validate();
      await execution.beforeWrite?.(label);
      validate();
    } };
  }

  async resolveTarget(cli: GithubCLI, kind: GithubItemRef["kind"], target: Target): Promise<GithubItemRef> {
    if (typeof target === "string") {
      const url = parseGithubLocation(target)?.ref;
      if (url?.kind === kind) return url;
      const matched = refNumber.exec(target.trim());
      if (!matched) throw new Error(`Enter a GitHub.com ${kind === "pullRequest" ? "pull request" : "issue"} URL or number.`);
      target = githubNumber.parse(Number(matched[1]));
    }
    const { repository } = await checkoutRepository(cli);
    return githubRef(kind, repository, target);
  }

  async currentPullRequest(scope: GithubScope, signal?: AbortSignal): Promise<GithubItemRef | undefined> {
    const { cli } = this.context(scope, signal);
    const repository = await checkoutRepository(cli);
    const branch = await this.currentBranch(cli).catch((error: unknown) => {
      signal?.throwIfAborted();
      if (error instanceof GithubCommandError) return undefined;
      throw error;
    });
    if (branch) {
      const upstream = await cli.git("for-each-ref", "--format=%(upstream:remotename)%00%(upstream:remoteref)", "refs/heads/" + branch);
      const [remote, ref] = upstream.split("\0");
      if (remote && ref?.startsWith("refs/heads/")) {
        const url = await cli.git("remote", "get-url", "--", remote);
        const source = remoteRepository(url);
        if (source) {
          const tracked = await findBranchPullRequest(cli, repository.repository, source, ref.slice("refs/heads/".length));
          if (tracked) return tracked;
        }
      }
      return findBranchPullRequest(cli, repository.repository, repository.repository, branch);
    }
  }

  async handle(input: unknown, execution: GithubExecution = {}): Promise<GithubResponse> {
    const request = githubRequest.parse(input);
    const prepared = this.prepare(request.scope, execution);
    const { cli, context, validate, before } = prepared;
    switch (request.op) {
      case "links": return { type: "links", links: (this.options.readLinks ?? this.options.links)(this.thread(context)) };
      case "repository": return { type: "repository", repository: (await checkoutRepository(cli)).repository };
      case "list": {
        const { repository } = await checkoutRepository(cli);
        const filters = JSON.stringify([request.scope, repository, request.kind, request.state, request.query, request.author, request.labels, request.involvement, request.order]);
        const cursor = request.cursor ? decodeListCursor(request.cursor, filters) : undefined;
        const list = await readList(cli, repository, { ...request, cursor });
        await this.verifyCheckout(cli, repository);
        return { type: "list", repository, items: list.items,
          nextCursor: list.nextCursor ? Buffer.from(JSON.stringify({ filters, cursor: list.nextCursor })).toString("base64url") : undefined };
      }
      case "preparePullRequest": return { type: "creation", target: await this.prepareCreation(cli, request.base, true) };
      case "createPullRequest":
        return this.exclusive("create-pr:" + context.cwd, () => this.createFromCheckout(prepared, request));
      case "createIssue":
        return this.exclusive("create-issue:" + context.projectId, () => this.createIssue(prepared, request));
      case "discoverPullRequest": {
        const threadId = this.thread(context);
        if (this.options.discoverPullRequest) return { type: "discovery", link: await this.options.discoverPullRequest(threadId, execution.signal) };
        const ref = await this.currentPullRequest(request.scope, execution.signal);
        if (!ref) return { type: "discovery" };
        const detail = await readDetail(cli, ref);
        validate();
        const link = await this.trackPullRequest(threadId, detail, "branch", execution.signal);
        return { type: "discovery", link };
      }
    }

    const kind = "kind" in request ? githubKind.parse(request.kind) : request.op === "updateIssue" ? "issue" : "pullRequest";
    const ref = await this.resolveTarget(cli, kind, request.target);
    const pr = ref.kind === "pullRequest";
    const requireCheckout = execution.checkoutOnly || execution.agent && pr;
    if (requireCheckout) await this.verifyCheckout(cli, ref.repository);
    switch (request.op) {
      case "viewPullRequest":
        this.options.viewPullRequest?.(this.thread(context), ref, request.visible);
        return { type: "updated", ref };
      case "detail": return { type: "detail", detail: await this.readSharedDetail(cli, ref) };
      case "overview": {
        const detail = await this.readSharedDetail(cli, ref);
        const writable = pr || await this.matchesCheckout(cli, ref.repository);
        const [overview, stack] = await Promise.all([readOverview(cli, detail, writable), pr ? readStack(cli, ref) : undefined]);
        return { type: "overview", overview: { ...overview, stack: stack && stackLayers(stack, ref) } };
      }
      case "activity":
        return { type: "activity", activity: await readActivity(cli, ref, request.cursor) };
      case "media": {
        const detail = await this.readSharedDetail(cli, ref);
        const data = await loadGithubMedia(cli, this.options.fetchMedia ?? fetch, ref, request.url, request.mediaKind, detail.headRepository);
        return { type: "media", data };
      }
      case "commits": case "files": case "diff": {
        const detail = await assertRevision(cli, ref, request);
        let response: GithubResponse;
        if (request.op === "files") {
          if (request.commit) await this.assertCommit(cli, ref, request.commit);
          response = { type: "files", ...await readFiles(cli, ref, request.page ?? 1, request.commit) };
        } else if (request.op === "commits") {
          response = { type: "commits", ...await readCommits(cli, ref, request.page ?? 1) };
        } else {
          response = { type: "diff", patch: await readDiff(cli, ref) };
        }
        await assertRevision(cli, ref, { expectedHeadSha: detail.headSha!, expectedBase: detail.baseBranch, expectedBaseSha: detail.baseSha });
        return response;
      }
      case "previewStackRebase": {
        await assertRevision(cli, ref, request);
        return { type: "stackRebasePreview", preview: await previewStackRebase(cli, ref, request.expectedHeadSha) };
      }
      case "rebaseStack": {
        if (execution.agent) throw new Error("Start a stack rebase from the GitHub panel.");
        return this.exclusive(`stack-rebase:${ref.repository}:${request.expected.stackNumber}`, async () => {
          await assertRevision(cli, ref, request);
          const planned = await previewStackRebase(cli, ref, request.expectedHeadSha);
          if (!sameStackRebase(planned, request.expected)) throw new Error(changed);
          const label = [ref.url, planned.base.branch + " @ " + planned.base.head,
            ...planned.layers.map((layer) => `#${layer.number} ${layer.repository}:${layer.branch} @ ${layer.head}`)].join("\n");
          await before(label);
          await rebaseStack(cli, planned, async () => {
            await assertRevision(cli, ref, request);
            if (!sameStackRebase(planned, await previewStackRebase(cli, ref, request.expectedHeadSha))) throw new Error(changed);
            validate();
          }, validate);
          return { type: "updated", ref, detail: await readDetail(cli, ref).catch(() => undefined) };
        });
      }
      case "checkLog": return checkLog(cli, await assertRevision(cli, ref, request), request);
      case "prepareComment": {
        const detail = await readDetail(cli, ref);
        const access = await readOverview(cli, detail, pr || await this.matchesCheckout(cli, ref.repository));
        if (!access.permissions.comment) throw new Error(unavailable);
        return { type: "commentBaseline", baseline: await commentBaseline(cli, ref, access.id) };
      }
      case "pendingComment": {
        if (!pr && !await this.matchesCheckout(cli, ref.repository)) return { type: "commentReceipt" };
        return { type: "commentReceipt", pending: await this.commentReceipts.load(ref) };
      }
      case "checkComment":
        return this.exclusive(ref.url, async () => {
          const pending = await this.commentReceipts.load(ref);
          const matched = pending?.body === request.body;
          const found = await checkComment(cli, ref, request.body, matched ? pending.baseline : request.baseline);
          if (found && matched) await this.commentReceipts.save(ref, undefined);
          return { type: "commentCheck", found };
        });
      case "guide":
        return this.guide(request.scope, cli, ref, request.generate === true, before);
      case "guideProgress": {
        const saved = this.guides.get(ref.url) ?? await this.options.loadGuide?.(ref);
        if (!saved || saved.headSha !== request.expectedHeadSha || !saved.stops?.[request.position] ||
            request.seen.some((index) => !saved.stops?.[index])) throw new Error("The review guide changed. Open its current version.");
        validate();
        const guide = { ...saved, position: request.position, seen: [...new Set(request.seen)] };
        await this.options.saveGuide?.(guide);
        this.guides.set(ref.url, guide);
        return { type: "guide", guide, stale: false, enabled: true };
      }
      case "link": case "watch": case "unlink": case "unwatch": {
        const threadId = this.thread(context);
        return this.exclusive(`link:${threadId}:${ref.url}`, async () => {
          if (request.op === "unlink" || request.op === "unwatch") {
            await before(ref.url);
            if (requireCheckout) await this.verifyCheckout(cli, ref.repository);
            validate();
            const projected = this.options.readLinks?.(threadId).pullRequests.find((item) => item.reference === ref.url);
            await this.options.saveLinks(threadId, (current) => {
              const link = current.pullRequests.find((item) => item.reference === ref.url) ?? projected;
              const dismiss = request.op === "unlink" && link && (link.source === "branch" || link.source === "stack" || link.stackPosition);
              return {
                ...current,
                pullRequests: pr ? current.pullRequests.flatMap((item) => item.reference !== ref.url ? [item]
                  : request.op === "unlink" ? [] : [{ ...item, pendingAutomaticWatch: undefined }]) : current.pullRequests,
                issues: request.op === "unlink" && !pr ? current.issues.filter((item) => item.reference !== ref.url) : current.issues,
                watches: pr ? current.watches?.filter((watch) => watch.reference !== ref.url) : current.watches,
                wakes: pr ? current.wakes?.filter((wake) => wake.reference !== ref.url) : current.wakes,
                dismissed: dismiss ? [...new Set([...(current.dismissed ?? []), ref.url])] : current.dismissed,
              };
            });
            return { type: "updated", ref };
          }
          const detail = await readDetail(cli, ref);
          const alreadyLinked = (pr ? this.options.links(threadId).pullRequests : this.options.links(threadId).issues).some((entry) => entry.reference === ref.url);
          await before(ref.url);
          if (requireCheckout) await this.verifyCheckout(cli, ref.repository);
          const watch = request.op === "watch" ? { until: request.until, manual: !execution.agent } : undefined;
          validate();
          await this.saveLink(threadId, detail, execution.agent ? "agent" : "manual", watch, cli.signal, validate);
          return { type: "updated", ref, detail, alreadyLinked };
        });
      }
    }

    if (request.op === "merge" && request.admin && execution.agent) throw new Error("Bypass the merge rules from the GitHub panel.");
    return this.exclusive(ref.url, async () => {
      const initial = "expectedHeadSha" in request && request.expectedHeadSha
        ? await assertRevision(cli, ref, { expectedHeadSha: request.expectedHeadSha, expectedBase: "expectedBase" in request ? request.expectedBase : undefined,
          expectedBaseSha: "expectedBaseSha" in request ? request.expectedBaseSha : undefined })
        : await readDetail(cli, ref);
      const permissionBeforeWrite = () => this.verifyCheckoutForWrite(prepared, requireCheckout || !pr ? ref.repository : undefined);
      const plannedStack = request.op === "merge" && request.stack ? await readStack(cli, ref) : undefined;
      if (request.op === "merge" && request.expectedStack) {
        const layers = plannedStack && stackLayers(plannedStack, ref).layers;
        const selected = layers?.findIndex((item) => item.ref.number === ref.number) ?? -1;
        const open = layers?.slice(0, selected + 1).filter((item) => item.state !== "merged");
        const expected = open?.map((item) => ({ number: item.ref.number, head: item.headSha }));
        if (!expected || JSON.stringify(expected) !== JSON.stringify(request.expectedStack)) throw new Error(changed);
      }
      const mergeScope = plannedStack?.pull_requests.map((row) => `#${row.number} at ${row.head.sha ?? "unknown revision"}`).join("\n");
      await before([ref.url, initial.headSha, mergeScope].filter(Boolean).join("\n"));
      await permissionBeforeWrite();
      const detail = pr ? await assertRevision(cli, ref, { expectedHeadSha: initial.headSha!, expectedBase: initial.baseBranch, expectedBaseSha: initial.baseSha }) : await readDetail(cli, ref);
      if (detail.state !== initial.state || detail.draft !== initial.draft) throw new Error(changed);
      if (request.op === "rerunChecks") return rerunChecks(cli, detail, request, permissionBeforeWrite);
      const access = await readOverview(cli, detail, true);
      let resultRef = ref;
      switch (request.op) {
        case "updatePullRequest": case "updateIssue": await updateItem(cli, access, request, permissionBeforeWrite); break;
        case "comment": return postComment(cli, access, request, permissionBeforeWrite, this.commentReceipts);
        case "editComment": await editComment(cli, access, request, permissionBeforeWrite); break;
        case "react": await reactToItem(cli, access, request, permissionBeforeWrite); break;
        case "resolveReviewThread": await resolveReviewThread(cli, access, request, permissionBeforeWrite); break;
        case "review": await submitReview(cli, access, request, permissionBeforeWrite); break;
        case "merge": await mergePullRequest(cli, access, request, permissionBeforeWrite, plannedStack); break;
        case "lifecycle": resultRef = await lifecycle(cli, access, request, permissionBeforeWrite); break;
      }
      const resultDetail = await readDetail(cli, resultRef).catch(() => undefined);
      if (resultDetail && context.threadId) await this.refreshLinked(context.threadId, resultDetail);
      return { type: "updated", ref: resultRef, detail: resultDetail };
    });
  }

  async createPullRequest(threadId: string, input: GithubWritingContext): Promise<string> {
    const scope: GithubScope = { threadId };
    const prepared = this.prepare(scope, {});
    const { cli, validate } = prepared;
    return this.exclusive("create-pr:" + prepared.context.cwd, async () => {
      const target = await this.prepareCreation(cli, input.base);
      if (target.branch !== input.branch || target.base !== input.base) throw new Error(checkoutChanged);
      if (target.existing) {
        const detail = await readDetail(cli, target.existing);
        validate();
        await this.saveLink(threadId, detail, "created");
        return detail.ref.url;
      }
      const fallback = input.commitSummary.split("\n")[0]?.replace(/^(?:[\da-f]{7,40}\s+|[-*]\s+)/i, "").trim() || input.branch.replaceAll(/[-_/]/g, " ");
      const text = await this.options.generatePullRequestText?.({ threadId, ...input }) ?? {
        title: fallback.slice(0, 1024),
        body: input.commitSummary.trim().slice(0, 65_536),
      };
      const result = await this.createPrepared(prepared, target, githubTitle.parse(text.title), githubBody.parse(text.body), false, true);
      return result.ref.url;
    });
  }

  async publishRepository(threadId: string, input: GithubPublishInput): Promise<{ url: string; cloneURL: string; sshURL: string }> {
    const { cli, validate, context } = this.prepare({ threadId }, {});
    if (!repositoryName.test(input.owner) || !repositoryName.test(input.name) || !githubRepository.safeParse(`${input.owner}/${input.name}`).success) {
      throw new Error("Enter a valid GitHub owner and repository name.");
    }
    return this.exclusive("publish-repo:" + context.cwd, async () => {
      const viewer = z.object({ login: z.string() }).parse(await cli.api<unknown>("user"));
      const mine = viewer.login.toLowerCase() === input.owner.toLowerCase();
      validate();
      const result = z.object({ full_name: z.string(), html_url: z.string(), clone_url: z.string(), ssh_url: z.string(), private: z.boolean() })
        .parse(await cli.api<unknown>(mine ? "user/repos" : "orgs/" + input.owner + "/repos", "POST", { name: input.name, private: input.private }));
      const slug = `${input.owner}/${input.name}`.toLowerCase();
      if (result.full_name.toLowerCase() !== slug || remoteRepository(result.html_url) !== slug ||
          remoteRepository(result.clone_url) !== slug || remoteRepository(result.ssh_url) !== slug || result.private !== input.private) {
        throw new Error("GitHub returned an unexpected repository. Check the repository before pushing.");
      }
      return { url: result.html_url, cloneURL: result.clone_url, sshURL: result.ssh_url };
    });
  }

  private async prepareCreation(cli: GithubCLI, requestedBase?: string, includeContext?: boolean): Promise<GithubCreation> {
    const [repo, branch, head] = await Promise.all([
      checkoutRepository(cli), this.currentBranch(cli), cli.git("rev-parse", "--verify", "HEAD^{commit}"),
    ]);
    const headSha = githubSha.parse(head);
    let base = requestedBase;
    if (!base) {
      const config = await cli.git("config", "--get", "branch." + branch + ".hvc-base").catch(() => "");
      if (config) base = config.replace(/^refs\/heads\//, "").replace(RegExp("^" + escapeRegex(repo.remote) + "/"), "");
    }
    if (!base) {
      const data = z.object({ default_branch: z.string().min(1) }).parse(await cli.api<unknown>("repos/" + repo.repository));
      base = data.default_branch;
    }
    await cli.git("check-ref-format", "refs/heads/" + base);
    if (base === branch) throw new Error("Choose a base branch different from the current branch.");
    const existing = await findBranchPullRequest(cli, repo.repository, repo.repository, branch);
    let context: string | undefined;
    if (includeContext) {
      const remoteBase = `refs/remotes/${repo.remote}/${base}`;
      const compare = await cli.git("log", "-20", "--format=%h %s", remoteBase + ".." + headSha, "--").catch(() => "");
      context = compare || undefined;
    }
    return { ...repo, branch, base, headSha, existing, context };
  }

  private async currentBranch(cli: GithubCLI): Promise<string> {
    const branch = await cli.git("symbolic-ref", "--quiet", "--short", "HEAD");
    if (!branch || branch.startsWith("-")) throw new Error("Check out a branch to work with its pull request.");
    await cli.git("check-ref-format", "refs/heads/" + branch);
    return branch;
  }

  private async createFromCheckout(prepared: Prepared, request: Extract<GithubRequest, { op: "createPullRequest" }>): Promise<GithubResponse> {
    const target = await this.prepareCreation(prepared.cli, request.base);
    if ((request.expectedHeadSha && request.expectedHeadSha.toLowerCase() !== target.headSha.toLowerCase()) ||
        (request.expectedRepository && request.expectedRepository !== target.repository) ||
        (request.expectedBranch && request.expectedBranch !== target.branch)) throw new Error(checkoutChanged);
    await prepared.before(`https://github.com/${target.repository}\n${target.branch} → ${target.base}\n${target.headSha}`);
    const result = await this.createPrepared(prepared, target, request.title, request.body, request.draft ?? false);
    return { type: "updated", ...result };
  }

  private async createPrepared(prepared: Prepared, target: GithubCreation, title: string, body: string, draft: boolean, alreadyPushed = false) {
    const { cli, validate, context } = prepared;
    await this.verifyCheckout(cli, target.repository);
    const [branch, head] = await Promise.all([this.currentBranch(cli), cli.git("rev-parse", "--verify", "HEAD^{commit}")]);
    if (branch !== target.branch || head !== target.headSha) throw new Error(checkoutChanged);
    let ref = await findBranchPullRequest(cli, target.repository, target.repository, branch);
    let created = false;
    if (!ref) {
      const remote = target.remote;
      if (!alreadyPushed) {
        const urls = (await cli.git("remote", "get-url", "--push", "--all", "--", remote)).split("\n");
        if (urls.length !== 1 || remoteRepository(urls[0]!) !== target.repository) {
          throw new Error("The push remote does not point to the selected GitHub repository.");
        }
        validate();
        await cli.git("push", "--no-follow-tags", "--recurse-submodules=no", "--", remote, `${target.headSha}:refs/heads/${branch}`);
      } else {
        const remoteHead = await cli.git("ls-remote", "--heads", "--", remote, "refs/heads/" + branch);
        if (remoteHead.split("\t")[0] !== target.headSha) throw new Error(checkoutChanged);
      }
      await this.verifyCheckout(cli, target.repository);
      validate();
      try {
        const data = rawCreated.parse(await cli.api<unknown>(`repos/${target.repository}/pulls`, "POST", {
          title: title.trim(), body, base: target.base, head: branch, draft,
        }));
        const result = githubRef("pullRequest", target.repository, data.number);
        if (parseGithubLocation(data.html_url)?.ref.url !== result.url) throw new Error("GitHub returned an unexpected pull request URL.");
        ref = result;
        created = true;
      } catch (error) {
        cli.signal?.throwIfAborted();
        ref = await findBranchPullRequest(cli, target.repository, target.repository, branch).catch(() => undefined);
        if (!ref) throw error;
      }
    }
    const detail = await readDetail(cli, ref);
    if (context.threadId) {
      validate();
      await this.saveLink(context.threadId, detail, "created");
    }
    return { ref, detail, created };
  }

  private async createIssue(prepared: Prepared, request: Extract<GithubRequest, { op: "createIssue" }>): Promise<GithubResponse> {
    const { cli, before, validate } = prepared;
    const { repository } = await checkoutRepository(cli);
    if (request.expectedRepository && request.expectedRepository.toLowerCase() !== repository) throw new Error(checkoutChanged);
    const input: IssuePayload = {
      title: request.title.trim(), body: request.body ?? "", labels: uniqueNames(request.labels ?? []).sort(),
      assignees: uniqueNames(request.assignees ?? []).sort(),
    };
    const encoded = JSON.stringify({ assignees: input.assignees, body: input.body, labels: input.labels, title: input.title }).replaceAll("/", "\\/");
    const key = repository + "/" + createHash("sha256").update(encoded).digest("hex");
    const issueLink = (number: number, url: string) => {
      const ref = githubRef("issue", repository, number);
      if (parseGithubLocation(url)?.ref.url !== ref.url) throw new Error(issueUnconfirmed);
      return ref;
    };
    const saveReceipt = async (receipt: GithubIssueCreationReceipt | undefined) => {
      await this.options.issueReceipts?.save(key, receipt);
      if (receipt) this.issueReceipts.set(key, receipt);
      else this.issueReceipts.delete(key);
    };
    const reconcile = async (receipt: GithubIssueCreationReceipt) => {
      const window = await readIssueCreationWindow(cli, repository, 25);
      const rows = window.repository.issues.nodes.filter((row) => row !== null);
      if (window.viewer.id !== receipt.viewerId ||
          window.repository.issues.pageInfo.hasNextPage && !rows.some((row) => row.number <= receipt.previousNumber)) return;
      const matches = rows.filter((row) => row.number > receipt.previousNumber &&
        row.author?.login.toLowerCase() === window.viewer.login.toLowerCase() && sameIssue(input, {
          title: row.title, body: row.body, labels: row.labels.nodes.map((label) => label.name),
          assignees: row.assignees.nodes.map((assignee) => assignee.login),
        }));
      if (matches.length !== 1) return;
      const row = matches[0]!;
      const ref = issueLink(row.number, row.url);
      await saveReceipt(undefined);
      return ref;
    };

    const pending = this.issueReceipts.get(key) ?? await this.options.issueReceipts?.load(key);
    if (pending) {
      const ref = await reconcile(pending);
      if (!ref) throw new Error(issueUnconfirmed);
      return { type: "updated", ref, created: false };
    }
    await before(`https://github.com/${repository}/issues/new\n${input.title}`);
    const window = await readIssueCreationWindow(cli, repository, 1);
    const baseline = { viewerId: window.viewer.id,
      previousNumber: window.repository.issues.nodes.reduce((highest, item) => Math.max(highest, item?.number ?? 0), 0), input };
    await this.verifyCheckout(cli, repository);
    validate();
    await saveReceipt(baseline);
    try {
      validate();
    } catch (error) {
      await saveReceipt(undefined);
      throw error;
    }
    let result: z.infer<typeof rawIssueCreated>;
    try {
      result = rawIssueCreated.parse(await cli.api<unknown>(`repos/${repository}/issues`, "POST", input));
    } catch (error) {
      if (error instanceof GithubCommandError && [401, 403, 404, 410, 422].includes(error.status ?? 0)) {
        await saveReceipt(undefined);
        throw error;
      }
      cli.signal?.throwIfAborted();
      const ref = await reconcile(baseline).catch(() => undefined);
      if (ref) return { type: "updated", ref, created: true };
      throw new Error(issueUnconfirmed, { cause: error });
    }
    const ref = issueLink(result.number, result.html_url);
    await saveReceipt(undefined);
    if (!sameIssue(input, { ...result, body: result.body ?? "", labels: result.labels.map((label) => label.name), assignees: result.assignees.map((assignee) => assignee.login) })) {
      throw new Error(`GitHub created ${ref.url}, but it did not apply all requested fields.`);
    }
    return { type: "updated", ref, created: true };
  }

  private async guide(scope: GithubScope, cli: GithubCLI, ref: GithubItemRef, generate: boolean,
    before: (label: string) => Promise<void>): Promise<GithubResponse> {
    const detail = generate ? await readDetail(cli, ref) : await this.readSharedDetail(cli, ref);
    const enabled = Boolean(this.options.generateGuide && (this.options.guideEnabled?.(scope) ?? true));
    let saved = this.guides.get(ref.url);
    if (!saved) {
      try { saved = await this.options.loadGuide?.(ref); }
      catch (error) { if (!generate) return { type: "guide", enabled, stale: false, error: message(error) }; }
    }
    if (!generate) return { type: "guide", guide: saved, stale: Boolean(saved && saved.headSha !== detail.headSha), enabled };
    if (!enabled || !this.options.generateGuide) throw new Error("Review guides are disabled.");
    const key = ref.url + "@" + detail.headSha;
    let pending = this.generating.get(key);
    if (!pending) {
      const generateGuide = this.options.generateGuide;
      pending = (async () => {
        await before(ref.url + "\n" + detail.headSha);
        const files: GithubFile[] = [];
        let next: number | undefined = 1;
        let remaining = 64 * 1024;
        let limitedContext = false;
        for (let index = 0; next && index < 3; index++) {
          const page = await readFiles(cli, ref, next);
          for (const file of page.files) {
            let patch = file.patch;
            if (patch && Buffer.byteLength(patch) > remaining) {
              patch = undefined;
              limitedContext = true;
            }
            if (patch) remaining -= Buffer.byteLength(patch);
            files.push({ ...file, patch });
          }
          next = page.nextPage;
        }
        limitedContext ||= Boolean(next);
        if (!files.length) throw new Error("There are no changed files available for a review guide.");
        const patch = files.filter((file) => file.patch).map((file) => `diff --git a/${file.previousPath ?? file.path} b/${file.path}
${file.patch}`).join("\n");
        await assertRevision(cli, ref, { expectedHeadSha: detail.headSha!, expectedBase: detail.baseBranch, expectedBaseSha: detail.baseSha });
        const output = await generateGuide({ scope, detail, patch, files, limitedContext, signal: cli.signal });
        cli.signal?.throwIfAborted();
        await assertRevision(cli, ref, { expectedHeadSha: detail.headSha!, expectedBase: detail.baseBranch, expectedBaseSha: detail.baseSha });
        const generated = typeof output === "string" ? { markdown: output } : output;
        if (!generated.markdown?.trim() && !generated.stops?.length) throw new Error("The review guide writer returned an empty guide.");
        const guide: GithubGuide = { reference: ref.url, headSha: detail.headSha!, ...generated, createdAt: this.clock(),
          limitedContext: limitedContext || (typeof output !== "string" && output.limitedContext === true) };
        await this.options.saveGuide?.(guide);
        this.guides.set(ref.url, guide);
        return guide;
      })().finally(() => this.generating.delete(key));
      this.generating.set(key, pending);
    }
    return { type: "guide", guide: await pending, stale: false, enabled };
  }

  private async assertCommit(cli: GithubCLI, ref: GithubItemRef, commit: string) {
    for (let page: number | undefined = 1; page && page <= 34;) {
      const current = await readCommits(cli, ref, page);
      if (current.commits.some((item) => item.sha.toLowerCase() === commit.toLowerCase())) return;
      page = current.nextPage;
    }
    throw new Error("The commit does not belong to this pull request.");
  }

  private readSharedDetail(cli: GithubCLI, ref: GithubItemRef): Promise<GithubDetail> {
    if (cli.signal) return readDetail(cli, ref);
    const key = cli.cwd + "\0" + ref.url;
    let pending = this.details.get(key);
    if (!pending) {
      const load = ref.kind === "pullRequest" ? this.options.readPullRequest ?? readDetail : readDetail;
      pending = load(cli, ref).finally(() => this.details.delete(key));
      this.details.set(key, pending);
    }
    return pending;
  }

  private thread(context: GithubContext): string {
    if (!context.threadId) throw new Error("Select a thread first.");
    return context.threadId;
  }

  private async verifyCheckout(cli: GithubCLI, expected: string): Promise<void> {
    if ((await checkoutRepository(cli)).repository !== expected) throw new Error(checkoutChanged);
  }

  private async verifyCheckoutForWrite(prepared: Prepared, expected?: string): Promise<void> {
    if (expected) await this.verifyCheckout(prepared.cli, expected);
    prepared.validate();
  }

  private async matchesCheckout(cli: GithubCLI, expected: string): Promise<boolean> {
    try { return (await checkoutRepository(cli)).repository === expected; }
    catch {
      cli.signal?.throwIfAborted();
      return false;
    }
  }

  private async exclusive<T>(key: string, action: () => Promise<T>): Promise<T> {
    if (this.busy.has(key)) throw new Error("A GitHub action is already in progress.");
    this.busy.add(key);
    try { return await action(); }
    finally { this.busy.delete(key); }
  }

  async trackPullRequest(threadId: string, detail: GithubDetail, source: GithubLink["source"],
    signal?: AbortSignal, stackPosition?: GithubLink["stackPosition"]): Promise<GithubLink | undefined> {
    if (detail.ref.kind !== "pullRequest" || parseGithubLocation(detail.ref.url)?.ref.url !== detail.ref.url) {
      throw new Error("Select a GitHub pull request to track.");
    }
    if ((source === "branch" || source === "stack") && this.options.links(threadId).dismissed?.includes(detail.ref.url)) return;
    return this.saveLink(threadId, detail, source, undefined, signal, undefined, stackPosition);
  }

  private async saveLink(threadId: string, detail: GithubDetail, source: GithubLink["source"],
    watch?: { until?: GithubWatch["until"]; manual: boolean }, signal?: AbortSignal,
    validate?: () => void, stackPosition?: GithubLink["stackPosition"]): Promise<GithubLink> {
    const pr = detail.ref.kind === "pullRequest";
    const time = this.clock();
    const key = pr ? "pullRequests" : "issues";
    const initial = this.options.links(threadId);
    const autoWatch = pr && !initial.pullRequests.some((link) => link.reference === detail.ref.url) && this.options.shouldWatch?.(threadId) === true;
    let cursor: GithubWatch["cursor"] | undefined;
    const baseline = pullRequestSnapshot(detail, time);
    if (watch && this.options.canWatch?.(threadId) === false) throw new Error("This thread cannot watch pull requests.");
    if (watch && detail.state !== "open") throw new Error("The pull request is no longer open.");
    const existingWatch = initial.watches?.find((item) => item.reference === detail.ref.url);
    if (watch && !existingWatch) {
      const { cli } = this.context({ threadId }, signal);
      cursor = this.options.watchCursor ? await this.options.watchCursor(cli, detail, baseline, time)
        : watchCursor(detail, await readActivity(cli, detail.ref), time);
    }
    signal?.throwIfAborted();
    validate?.();
    if (watch && this.options.canWatch?.(threadId) === false) throw new Error("This thread cannot watch pull requests.");
    const incoming: GithubLink = { reference: detail.ref.url, title: detail.title, source, stackPosition, ...(pr && {
      linkedAt: time, registrationID: randomUUID(), snapshot: baseline,
      pendingAutomaticWatch: autoWatch && detail.state === "open" && !cursor ? { baseline } : undefined,
    }) };
    let link: GithubLink = incoming;
    await this.options.saveLinks(threadId, (current) => {
      const previous = current[key].find((item) => item.reference === incoming.reference);
      if (previous) link = { ...previous, title: incoming.title, ...(incoming.snapshot && { snapshot: incoming.snapshot }),
        ...(stackPosition && { stackPosition }), ...(watch && { pendingAutomaticWatch: undefined }),
        ...((previous.source === "branch" || previous.source === "stack") && source !== "branch" && source !== "stack" && { source }) };
      if ((source === "branch" || source === "stack") && current.dismissed?.includes(incoming.reference)) return current;
      const links = previous ? current[key].map((item) => item === previous ? link : item) : [...current[key], link];
      let watches = current.watches;
      if (watch) {
        const existing = watches?.find((item) => item.reference === incoming.reference);
        const prior = existing ?? existingWatch;
        const baseline = cursor ?? prior?.cursor;
        if (baseline) {
          const next = { ...prior, id: prior?.id ?? randomUUID(), reference: incoming.reference,
            until: watch.until ?? prior?.until ?? "checks", cursor: baseline, manual: watch.manual || undefined, automatic: undefined };
          watches = existing ? watches?.map((item) => item.id === existing.id ? next : item) : [...(watches ?? []), next];
        }
      }
      const dismissed = (source === "branch" || source === "stack") ? current.dismissed
        : current.dismissed?.filter((url) => url !== incoming.reference);
      return { ...current, [key]: links, watches, dismissed };
    });
    if (pr) await this.options.onPullRequestStatus?.(threadId, link);
    return link;
  }

  private async refreshLinked(threadId: string, detail: GithubDetail) {
    const key = detail.ref.kind === "pullRequest" ? "pullRequests" : "issues";
    const previous = this.options.links(threadId)[key].find((item) => item.reference === detail.ref.url);
    if (!previous) return;
    const updated = { ...previous, title: detail.title, ...(key === "pullRequests" && { snapshot: pullRequestSnapshot(detail, this.clock()) }) };
    await this.options.saveLinks(threadId, (current) => ({ ...current, [key]: current[key].map((item) =>
      item.registrationID === previous.registrationID && item.reference === previous.reference ? updated : item) }));
    if (key === "pullRequests") await this.options.onPullRequestStatus?.(threadId, updated);
  }


}

function checkState(detail: GithubDetail): GithubWatch["cursor"]["checks"] {
  if (detail.checks.some((check) => check.phase === "failed")) return "failed";
  if (!detail.checksAvailable || detail.checks.some((check) => check.phase !== "passed")) return "pending";
  return detail.checks.length ? "passed" : "none";
}
function watchCursor(detail: GithubDetail, activity: GithubActivity, time: number, previous?: GithubWatch["cursor"]): GithubWatch["cursor"] {
  return {
    ...previous, head: detail.headSha ?? "", checks: checkState(detail), conflicting: detail.mergeability === "CONFLICTING",
    pendingJobs: detail.checks.some((check) => check.phase === "pending"),
    checksAwaitedSince: detail.checks.length === 0 ? time : undefined,
    failureIDs: detail.checks.filter((check) => check.phase === "failed").map((check) => check.url || check.name),
    feedbackIDs: [...new Set([...(previous?.feedbackIDs ?? []), ...activity.comments.map((comment) => comment.id),
      ...activity.threads.flatMap((thread) => thread.comments.map((comment) => comment.id))])].slice(-1000),
    startedAt: previous?.startedAt ?? time,
  };
}
function escapeRegex(raw: string) { return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

function decodeListCursor(value: string, filters: string): string {
  try {
    const cursor = z.strictObject({ filters: z.string(), cursor: z.string().min(1).max(4096) })
      .parse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
    if (cursor.filters === filters && !cursor.cursor.includes("\0")) return cursor.cursor;
  } catch {}
  throw new Error("The GitHub list changed. Read its first page again.");
}

async function readIssueCreationWindow(cli: GithubCLI, repository: string, limit: 1 | 25) {
  const window = issueWindowSchema.parse(await cli.graphql(
    `query NativeIssueCreationWindow($owner:String!,$name:String!) {
      viewer { id login }
      repository(owner:$owner,name:$name) {
        nameWithOwner issues(first:${limit},orderBy:{field:CREATED_AT,direction:DESC}) {
          pageInfo { hasNextPage }
          nodes { number url title body author { login } labels(first:50) { nodes { name } } assignees(first:25) { nodes { login } } }
        }
      }
    }`, repositoryVars(repository),
  ));
  if (window.repository.nameWithOwner.toLowerCase() !== repository) throw new Error(checkoutChanged);
  return window;
}
function lowerSorted(values: string[]) { return values.map((value) => value.toLowerCase()).sort(); }
function sameIssue(left: IssuePayload, right: IssuePayload) {
  return left.title === right.title && left.body === right.body &&
    JSON.stringify(lowerSorted(left.labels)) === JSON.stringify(lowerSorted(right.labels)) &&
    JSON.stringify(lowerSorted(left.assignees)) === JSON.stringify(lowerSorted(right.assignees));
}
