import { z } from "zod";

const threadID = z.string().min(1).max(256);
const text = z.string().min(1).max(8192).refine((value) => !value.includes("\0"));
const fileID = z.string().min(1).max(8192);
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const oid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const operationID = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);

const changesScope = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("changes"), baseRef: text.optional() }),
  z.strictObject({ kind: z.literal("uncommitted") }),
  z.strictObject({ kind: z.literal("commit"), commit: oid }),
]);

const workspaceChoice = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("local") }),
  z.strictObject({ kind: z.literal("newWorktree"), branch: text.optional(), base: text.optional(), cow: z.boolean().optional() }),
  z.strictObject({ kind: z.literal("previousWorktree") }),
  z.strictObject({ kind: z.literal("existingWorktree"), path: text }),
]);

const commitInput = {
  fileIDs: z.array(fileID).min(1).max(50_000),
  message: z.string().max(65_536).refine((value) => !value.includes("\0")),
};

export const gitRequest = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("status"), threadID }),
  z.strictObject({ action: z.literal("progress"), threadID }),
  z.strictObject({ action: z.literal("branches"), threadID }),
  z.strictObject({ action: z.literal("changes"), threadID, revision, scope: changesScope, ignoreWhitespace: z.boolean().optional() }),
  z.strictObject({ action: z.literal("patch"), threadID, revision, scope: changesScope, comparisonRevision: revision.optional(),
    fileID: fileID.optional(), stage: z.enum(["all", "staged", "unstaged"]).optional(), ignoreWhitespace: z.boolean().optional() }),
  z.strictObject({ action: z.literal("history"), threadID, revision, baseRef: text.optional() }),
  z.strictObject({ action: z.literal("stage"), threadID, revision, fileID }),
  z.strictObject({ action: z.literal("unstage"), threadID, revision, fileID }),
  z.strictObject({ action: z.literal("commit"), threadID, revision, operationID: operationID.optional(), ...commitInput }),
  z.strictObject({ action: z.literal("cancelCommit"), threadID, operationID }),
  z.strictObject({ action: z.literal("switchBranch"), threadID, revision, ref: text }),
  z.strictObject({ action: z.literal("createBranch"), threadID, revision, name: text, base: text.optional() }),
  z.strictObject({ action: z.literal("setWorkspace"), threadID, choice: workspaceChoice }),
  z.strictObject({ action: z.literal("setStartFromRemote"), threadID, enabled: z.boolean() }),
  z.strictObject({ action: z.literal("init"), threadID }),
  z.strictObject({ action: z.literal("pull"), threadID, revision }),
  z.strictObject({ action: z.literal("run"), threadID, revision,
    operation: z.enum(["commit", "push", "commit_push", "create_pr", "commit_push_pr"]),
    operationID: operationID.optional(),
    commit: z.strictObject(commitInput).optional(),
    defaultBranch: z.enum(["continue", "feature"]).optional(),
  }),
  z.strictObject({ action: z.literal("publish"), threadID, revision,
    owner: z.string().regex(/^[\w-]{1,100}$/),
    name: z.string().regex(/^[\w.-]{1,100}$/),
    remote: text,
    private: z.boolean(),
    transport: z.enum(["ssh", "https"]),
  }),
]);

export type GitRequest = z.infer<typeof gitRequest>;
export type ChangesScope = z.infer<typeof changesScope>;
export type WorkspaceMode = "local" | "newWorktree" | "worktree";
export type GitStackedAction = Extract<GitRequest, { action: "run" }>["operation"];
export type GitPublishInput = Omit<Extract<GitRequest, { action: "publish" }>, "action" | "threadID" | "revision">;

export type WorkspaceSelection =
  | { location: { project: Record<string, never> }; startFromRemote?: undefined }
  | { location: { newWorktree: { branch: string; base: string; cow?: boolean } }; startFromRemote?: boolean }
  | { location: { worktree: { path: string; base?: string } }; startFromRemote?: undefined };

export interface PendingCheckout {
  path: string;
  branch: string;
  head: string;
  owner: string;
  base?: string;
  /** The ignored files of the project folder that a CoW worktree shares. */
  shared?: string[];
}

export interface GitFileChange {
  id: string;
  path: string;
  originalPath?: string;
  indexStatus: string;
  worktreeStatus: string;
  insertions?: number;
  deletions?: number;
}

export interface GitReviewFile {
  id: string;
  path: string;
  originalPath?: string;
  status: string;
}

export interface GitBranchRef {
  id: string;
  name: string;
  upstream?: string;
  isRemote: boolean;
  isDefault: boolean;
  current: boolean;
  worktreePath?: string;
}

export interface GitCheckout {
  path: string;
  branch?: string;
  head?: string;
  lockReason?: string;
  unavailable?: boolean;
}

export interface GitStatus {
  isRepo: boolean;
  revision: string;
  branch?: string;
  head?: string;
  directoryPrefix: string;
  files: GitFileChange[];
  refs: GitBranchRef[];
  remotes: string[];
  automaticRef?: string;
  isDefaultRef: boolean;
  hasUpstream: boolean;
  aheadCount: number;
  behindCount: number;
  aheadOfDefaultCount: number;
  insertions: number;
  deletions: number;
  canCreatePullRequest: boolean;
  canPublishRepository: boolean;
  canGenerateCommit: boolean;
}

export interface GitBranchChoices {
  isRepo: boolean;
  revision: string;
  workspaceMode: WorkspaceMode;
  canChangeWorkspace: boolean;
  checkoutUnavailable?: boolean;
  blockedReason?: string;
  current?: string;
  defaultBase?: string;
  selectedBase?: string;
  worktreeBranch?: string;
  cow?: boolean;
  startFromRemote: boolean;
  previousWorktree?: GitCheckout;
  refs: GitBranchRef[];
  worktrees: GitCheckout[];
}

export interface GitCommitEntry {
  id: string;
  subject: string;
}

export interface GitPatch {
  text: string;
  truncated: boolean;
}

export type GitProgressPhase = "starting" | "generating" | "branch" | "commit" | "push" | "pull" | "pr" | "publish" | "init";
export interface GitProgress {
  phase: GitProgressPhase;
  startedAt: number;
  output?: string;
  operationID?: string;
}

export type GitResponse =
  | { action: "status"; status: GitStatus }
  | { action: "progress"; progress?: GitProgress }
  | { action: "branches"; choices: GitBranchChoices }
  | { action: "changes"; files: GitReviewFile[]; comparisonRevision: string; baseRef?: string; baseTip?: string; before: string; after?: string; insertions: number; deletions: number }
  | { action: "patch"; patch: GitPatch }
  | { action: "history"; commits: GitCommitEntry[] }
  | { action: "stage" | "unstage" | "commit" | "cancelCommit" | "switchBranch" | "createBranch" | "setWorkspace" | "setStartFromRemote" | "init" }
  | { action: "pull"; pulled: boolean }
  | { action: "run"; committed?: string; pushed?: string; pullRequestURL?: string }
  | { action: "publish"; url: string; pushed: boolean };

export type GitInvoke = (request: GitRequest) => Promise<GitResponse>;
