import { z } from "zod";
import type { SettingsPage } from "../settings/contract";

export const threadReferenceFormat = "dev.hivevibe.code.thread-reference.v2";
export const previewScheme = "hvc-preview";
export const linkSchemes = ["hvc", previewScheme] as const;
export type LinkScheme = typeof linkSchemes[number];
export const maxPromptLength = 8_000;
export const maxLinkLength = 128 * 1024;
export const linkID = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i).toUpperCase();
const url = z.string().max(maxLinkLength).refine(value => !value.includes("\0"));
const review = { reviewID: linkID };
const confirmation = { ...review, confirmationID: linkID };

export const linkRequest = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("state") }),
  z.strictObject({ action: z.literal("open"), url }),
  z.strictObject({ action: z.literal("openClipboard") }),
  z.strictObject({ action: z.literal("copyThread"), threadID: linkID }),
  z.strictObject({ action: z.literal("copyThreadField"), threadID: linkID, field: z.enum(["path", "branch", "id"]) }),
  z.strictObject({ action: z.literal("copyPrompt"), prompt: z.string().max(maxPromptLength) }),
  z.strictObject({ action: z.literal("dismissError") }),
  z.strictObject({ action: z.literal("dismiss"), ...review }),
  z.strictObject({ action: z.literal("reopen"), ...review }),
  z.strictObject({ action: z.literal("findProjects"), ...review }),
  z.strictObject({ action: z.literal("resolvePullRequest"), ...review }),
  z.strictObject({ action: z.literal("scratch"), ...review }),
  z.strictObject({ action: z.literal("project"), ...confirmation, projectID: linkID }),
  z.strictObject({ action: z.literal("cloneInfo"), ...review }),
  z.strictObject({ action: z.literal("closeClone"), ...review }),
  z.strictObject({ action: z.literal("clone"), ...confirmation }),
  z.strictObject({ action: z.literal("checkout"), ...confirmation }),
  z.strictObject({ action: z.literal("openPullRequestThread"), ...confirmation, replaceDraft: z.boolean() }),
]);

export type LinkRequest = z.infer<typeof linkRequest>;
export type WorkspaceLink =
  | { kind: "thread"; workspace: string; projectID: string; threadID: string }
  | { kind: "draft"; workspace: string; threadID: string };

export type ModelHint = { provider: string; model?: string };
export type PromptLink = { prompt: string; removedHiddenCharacters: boolean } & (
  | { kind: "new"; repository?: string; modelHint?: ModelHint }
  | { kind: "pullRequest"; repository: string; number: number; url: string }
);

export type SettingsLink = {
  type: "settings";
  page: SettingsPage;
  anchor?: string;
  projectID?: string;
};

export type LinkProject = { id: string; title: string; path: string; confirmationID: string };
export type PullRequestLinkTarget =
  | { kind: "thread"; confirmationID: string; threadID: string; title: string; directory: string; needsReplacement: boolean }
  | { kind: "checkout"; confirmationID: string; project: LinkProject; root: string; title: string; head: string; branch: string }
  | { kind: "missingProject" };

export type ReviewState = {
  id: string;
  link: PromptLink;
  alreadyOpened: boolean;
  activity?: "projects" | "pullRequest" | "cloneInfo" | "clone" | "open" | "checkout";
  projects?: LinkProject[];
  target?: PullRequestLinkTarget;
  clone?: { confirmationID: string; remote: string; destination: string };
  error?: string;
};

export type LinkState = { review?: ReviewState; error?: string };
export type LinkEvent = { type: "state"; state: LinkState } | SettingsLink;
export type LinkResponse = LinkEvent
  | { type: "opened"; threadID: string }
  | { type: "copied"; text: string }
  | { type: "ignored" };
export type LinkInvoke = (request: LinkRequest) => Promise<LinkResponse>;
