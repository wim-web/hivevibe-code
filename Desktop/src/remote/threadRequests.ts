import { z } from "zod";
import { maxFilesPerMessage, threadIDPattern } from "../../../Remote/src/shared/protocol";
import { questionDecisionSchema } from "../chat/contract";
import { gitBranch, githubBody, githubCursor, githubKind, githubMergeMethod, githubNumber, githubRepository,
  githubReviewVerdict, githubSha, githubTitle, parseGithubLocation, type GithubResponse } from "../github/contract";

// Both the paired server and the app check these. The app resolves the turn or checkout from the thread.
const uuid = z.string().regex(threadIDPattern);
export const remoteQueue = z.strictObject({
  threadID: uuid, queuedID: uuid, action: z.enum(["send", "remove"]),
});
export type RemoteQueueAction = z.infer<typeof remoteQueue>;

export const remoteQuestion = z.strictObject({
  threadID: uuid, requestID: uuid, reply: questionDecisionSchema,
});
export type RemoteQuestionReply = z.infer<typeof remoteQuestion>;

export const remoteQuotes = z.array(z.strictObject({
  threadID: uuid,
  messageID: z.string().min(1).max(1024).refine(id => !id.includes("\0")).nullable(),
})).max(maxFilesPerMessage).optional();

export const remoteFork = z.strictObject({
  messageID: z.string().min(1).max(512).refine(id => !id.includes("\0")),
  title: z.string().trim().min(1).max(200).regex(/^[^\x00-\x1f\x7f]+$/),
  workspace: z.enum(["local", "worktree", "cow"]).optional(),
});

const groupID = uuid.toUpperCase();
const groupName = z.string().trim().min(1).max(512).regex(/^[^\x00-\x1f\x7f]+$/);
/** A change to how a folder lists its threads: its groups, and which threads sit under the one they were started from. */
export const remoteArrangement = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("createGroup"), threadID: uuid, name: groupName }),
  z.strictObject({ op: z.literal("moveToGroup"), threadID: uuid, groupID: groupID.nullable() }),
  z.strictObject({ op: z.literal("renameGroup"), groupID, name: groupName }),
  z.strictObject({ op: z.literal("ungroup"), groupID }),
  z.strictObject({ op: z.enum(["separate", "attach"]), threadID: uuid }),
]);
export type RemoteArrangement = z.infer<typeof remoteArrangement>;

const target = z.string().max(4096).refine(url => parseGithubLocation(url)?.ref.url === url);
const revision = { target, expectedHeadSha: githubSha, expectedBase: gitBranch, expectedBaseSha: githubSha };
export const remoteGithub = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("list"), kind: githubKind, cursor: githubCursor.optional() }),
  z.strictObject({ op: z.literal("overview"), kind: githubKind, target }),
  z.strictObject({ op: z.literal("files"), ...revision, page: githubNumber }),
  z.strictObject({ op: z.literal("review"), ...revision, verdict: githubReviewVerdict, body: githubBody }),
  // `admin` is GitHub's "Bypass rules and merge". The app checks again that GitHub allows the viewer to do so.
  z.strictObject({ op: z.literal("merge"), ...revision, method: githubMergeMethod, admin: z.literal(true).optional() }),
  z.strictObject({ op: z.literal("preparePullRequest") }),
  z.strictObject({ op: z.literal("createPullRequest"), title: githubTitle, body: githubBody, base: gitBranch,
    draft: z.boolean(), expectedHeadSha: githubSha, expectedRepository: githubRepository, expectedBranch: gitBranch }),
  z.strictObject({ op: z.literal("updateIssue"), target, title: githubTitle.optional(), body: githubBody.optional(),
    state: z.enum(["open", "closed"]).optional() }),
]);

export type RemoteGithub = z.infer<typeof remoteGithub>;
export type RemoteGithubResult = Extract<GithubResponse, { type: "list" | "overview" | "files" | "creation" | "updated" }>;
