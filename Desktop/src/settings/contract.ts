import { z } from "zod";
import { browserSearchSettings } from "../browser/contract";
import { defaultBrowserSearch } from "../browser/address";
import { modelSchema, permissionSchema, uuid } from "../domain";
import { snoozeOptionSchema } from "../remote/snoozeOption";
import { defaultSidebarRow, sidebarRowSchema } from "./sidebarLayout";

export const settingsPages = [
  "general", "appearance", "chat", "diffs", "keybindings", "model", "threads", "scheduled-tasks",
  "browser", "remote-access", "project", "source-control", "worktrees", "about", "archived", "usage",
] as const;
export type SettingsPage = typeof settingsPages[number];
export const themeIDs = ["t3-code", "t3-chat", "grove", "ocean", "ember", "iris"] as const;
export type ThemeID = typeof themeIDs[number];

const preferenceText = z.string().max(8192).refine(s => !s.includes("\0"));
const family = z.string().trim().max(150).refine(s => !/[\x00-\x1f\x7f]/.test(s));
const size = (min: number, max: number) => z.number().int().min(min).max(max);
const typography = z.strictObject({
  sans: family, composer: family, code: family, terminal: family,
  interfaceSize: size(12, 20), promptSize: size(12, 20), codeSize: size(10, 18), terminalSize: size(8, 20),
  separate: z.boolean(),
});
export type TypographySettings = z.infer<typeof typography>;

export const sidebarDeviceIcons = ["laptop", "monitor", "house", "server", "star", "none"] as const;

export const deviceSettingsSchema = z.strictObject({
  colorScheme: z.enum(["system", "light", "dark"]),
  chatWidth: z.enum(["comfortable", "wide", "full"]),
  lightTheme: z.enum(themeIDs),
  darkTheme: z.enum(themeIDs),
  fontSmoothing: z.boolean(),
  typography,
  environmentIdentification: z.enum(["artwork", "nightly-artwork", "dev-artwork", "pill", "none"]),
  language: z.enum(["system", "en", "ja"]),
  sendShortcut: z.enum(["enter", "mod-enter-multiline", "mod-enter"]),
  followUpBehavior: z.enum(["queue", "steer"]),
  sideThreadOpenTarget: z.enum(["panel", "main"]),
  confirmTerminalClose: z.boolean(),
  pullRequestLinksOpenInApp: z.boolean(),
  wordWrap: z.boolean(),
  ignoreWhitespace: z.boolean(),
  groupThreadsByProject: z.boolean(),
  sidebarFolderRowsMultiline: z.boolean(),
  sidebarDeviceIcon: z.enum(sidebarDeviceIcons),
  sidebarRowLayout: sidebarRowSchema,
  sidebarLimits: preferenceText,
  threadDetailsHiddenItems: preferenceText,
  preferredEditor: preferenceText,
  browserSearch: browserSearchSettings,
});
export type DeviceSettings = z.infer<typeof deviceSettingsSchema>;

export const defaultDeviceSettings: DeviceSettings = {
  colorScheme: "system", chatWidth: "comfortable", lightTheme: "t3-code", darkTheme: "t3-code",
  fontSmoothing: true, environmentIdentification: "artwork", language: "system",
  typography: {
    sans: "", composer: "", code: "", terminal: "",
    interfaceSize: 16, promptSize: 14, codeSize: 13, terminalSize: 12, separate: false,
  },
  sendShortcut: "enter", followUpBehavior: "steer", sideThreadOpenTarget: "panel", confirmTerminalClose: true,
  pullRequestLinksOpenInApp: true, wordWrap: true, ignoreWhitespace: true,
  groupThreadsByProject: false, sidebarFolderRowsMultiline: false, sidebarDeviceIcon: "laptop",
  sidebarRowLayout: defaultSidebarRow,
  sidebarLimits: "", threadDetailsHiddenItems: "", preferredEditor: "", browserSearch: defaultBrowserSearch,
};

const devicePatch = deviceSettingsSchema.extend({ typography: typography.partial() }).partial();
const model = z.strictObject(modelSchema.shape).refine(row => row.model.trim().length > 0 && row.model.length <= 300,
  "Enter a model ID.");
const streaming = z.enum(["turn", "paragraph"]);
const environment = z.enum(["local", "worktree", "cow"]);
const commitStyle = z.enum(["repo_conventions", "conventional_commits", "custom"]);
const instructions = z.string().max(120_000);
const ordinaryReaction = z.enum(["ignore", "report", "act"]);
const terminalReaction = z.enum(["ignore", "report"]);
export const watchReactionPatch = z.strictObject({
  conflicts: ordinaryReaction, failedChecks: ordinaryReaction, feedback: ordinaryReaction,
  passedChecks: terminalReaction, closed: terminalReaction,
}).partial();
export type WatchReactions = z.infer<typeof watchReactionPatch>;

const workspacePatch = z.strictObject({
  model, newThreadModelPriority: z.enum(["lastPicked", "project"]).nullable(),
  defaultThreadEnvMode: environment.nullable(), responseStreamingMode: streaming.nullable(),
  addProjectBaseDirectory: preferenceText, worktreesDirectory: preferenceText,
  newWorktreesStartFromRemote: z.boolean(), confirmThreadArchive: z.boolean(),
  snoozeOptions: z.array(snoozeOptionSchema).max(8).nullable(),
  threadTitles: z.strictObject({ enabled: z.boolean(), interval: z.number().int().nonnegative(), model: model.nullable() }).partial(),
  commitWriting: z.strictObject({ style: commitStyle, customInstructions: instructions, writerModel: model.nullable() }).partial(),
  pullRequestGuide: z.strictObject({ isEnabled: z.boolean(), instructions, model: model.nullable() }).partial(),
  threadPullRequestPreferences: z.strictObject({
    proactivePanels: z.boolean(), settleOnMerge: z.boolean(), inactivityDays: size(1, 90).nullable(),
    keepPullRequests: z.boolean(), watchNewLinksEnabled: z.boolean(), watchReactions: watchReactionPatch.nullable(),
  }).partial(),
}).partial();

export const projectIconSymbols = [
  "folder", "chevron.left.forwardslash.chevron.right", "terminal", "globe", "server.rack", "cylinder", "sparkles",
  "iphone", "desktopcomputer", "cloud", "shippingbox", "book", "flask", "checkmark.shield", "gamecontroller",
  "music.note", "photo", "bag", "point.topleft.down.to.point.bottomright.curvepath", "wrench", "square.3.layers.3d",
] as const;
export const projectIconTints = ["gray", "red", "orange", "yellow", "green", "teal", "cyan", "blue", "indigo", "purple", "pink"] as const;
const iconTint = z.enum(projectIconTints);
const graphemes = new Intl.Segmenter();
export function monogramText(input: string) {
  const text = input.normalize("NFKC").trim().toUpperCase();
  const length = [...graphemes.segment(text)].length;
  return length > 0 && length <= 2 && /^[\p{L}\p{N}][\p{L}\p{N}\p{M}]*$/u.test(text) ? text : undefined;
}
export function firstEmoji(input: string) {
  const emoji = graphemes.segment(input.trim())[Symbol.iterator]().next().value?.segment;
  return emoji && emoji.length <= 64 &&
    /\p{Extended_Pictographic}|^\p{Regional_Indicator}{2}$|^[#*0-9]\uFE0F?\u20E3$/u.test(emoji) ? emoji : undefined;
}
const projectIcon = z.union([
  z.strictObject({ symbol: z.strictObject({ _0: z.enum(projectIconSymbols), _1: iconTint }) }),
  z.strictObject({ monogram: z.strictObject({ _0: z.string().refine(value => monogramText(value) === value), _1: iconTint }) }),
  z.strictObject({ emoji: z.strictObject({ _0: z.string().refine(value => firstEmoji(value) === value) }) }),
  z.strictObject({ image: z.strictObject({ png: z.base64().max(174_764).startsWith("iVBORw0KGgo") }) }),
]);

const projectPatch = z.strictObject({
  title: z.string().trim().min(1).max(512).refine(s => !s.includes("\0")),
  icon: projectIcon.nullable(), modelOverride: model.nullable(),
  threadEnvMode: environment.nullable(), newWorktreesStartFromRemote: z.boolean().nullable(), responseStreamingMode: streaming.nullable(),
}).partial();

export const appToolNames = [
  "pull_request_create", "pull_request_update", "pull_request_review", "pull_request_respond", "pull_request_merge",
  "ci_rerun", "link_pull_request", "link_pull_requests", "unlink_pull_request", "unlink_pull_requests",
  "write_pull_request_guides", "watch_pull_request", "unwatch_pull_request", "create_issue", "comment_on_issue",
  "set_issue_state", "link_issue", "unlink_issue", "schedule_task", "delete_scheduled_task",
] as const;
const toolProvider = z.string().regex(/^(?:(?:codex|claude)(?::[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})?|copilot|opencode|local|openai|anthropic|pi(?:-key)?:[a-z0-9][a-z0-9-]{0,63})$/i);

const providerSetting = z.strictObject({ provider: toolProvider, basePermission: permissionSchema });
const projectSetting = z.union([
  z.enum(["modelOverride", "threadEnvMode", "newWorktreesStartFromRemote", "responseStreamingMode"]),
  providerSetting,
]);
export type ProjectSetting = z.infer<typeof projectSetting>;
const projectOverride = z.union([
  z.strictObject({ setting: z.literal("threadEnvMode"), value: environment }),
  z.strictObject({ setting: z.literal("newWorktreesStartFromRemote"), value: z.boolean() }),
  z.strictObject({ setting: z.literal("responseStreamingMode"), value: streaming }),
  z.strictObject({ setting: z.literal("modelOverride"), value: model }),
  z.strictObject({ setting: providerSetting, value: permissionSchema }),
]);
export type ProjectOverride = z.infer<typeof projectOverride>;

export const macIconExtension = z.enum(["icns", "heic", "heif", "tif", "tiff"]);
export const settingsRequest = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("device"), patch: devicePatch }),
  z.strictObject({ action: z.literal("workspace"), patch: workspacePatch }),
  z.strictObject({ action: z.literal("projectIcon"), projectID: uuid, extension: macIconExtension,
    bytes: z.instanceof(Uint8Array).refine(bytes => bytes.byteLength > 0 && bytes.byteLength <= 8 * 1024 * 1024) }),
  z.strictObject({ action: z.literal("project"), projectID: uuid, patch: projectPatch }),
  z.strictObject({ action: z.literal("projectPermission"), projectID: uuid, provider: toolProvider, permission: permissionSchema.nullable() }),
  z.strictObject({ action: z.literal("clearProjectOverrides"), setting: projectSetting, projectIDs: z.array(uuid).min(1) }),
  z.strictObject({ action: z.literal("setProjectOverrides"), override: projectOverride, projectIDs: z.array(uuid).min(1) }),
  z.strictObject({ action: z.literal("undoProjectOverrides"), undoID: uuid }),
  z.strictObject({ action: z.literal("toolApproval"), name: z.enum(appToolNames), asks: z.boolean() }),
  z.strictObject({ action: z.literal("resetDefaults") }),
]);
export type SettingsRequest = z.infer<typeof settingsRequest>;
export type SettingsProjectIcon = z.infer<typeof projectIcon>;
export type SettingsResponse = { type: "saved"; device: DeviceSettings; undoID?: string };
export type SettingsInvoke = (request: SettingsRequest) => Promise<SettingsResponse>;

export { defaultSnoozeOptions } from "../remote/snoozeOption";

export const defaultWatchReactions = {
  conflicts: "act", failedChecks: "act", feedback: "ignore", passedChecks: "ignore", closed: "ignore",
} as const satisfies Required<WatchReactions>;

export const defaultThreadTitles = { enabled: false, interval: 0 };
export const defaultCommitWriting = { style: "repo_conventions", customInstructions: "" } as const;
export const defaultPullRequestGuide = { isEnabled: false, instructions: "" };
