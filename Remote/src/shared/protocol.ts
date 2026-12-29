// Shared wire format for the desktop host, the server and the mobile page.
import type { ComposerTrigger } from "../../../Desktop/src/chat/logic";
import type { Suggestion } from "../../../Desktop/src/chat/suggestionItems";
import type { WorktreeProgress } from "../../../Desktop/src/chat/worktreeLaunch";
import type { AgentQuestion } from "../../../Desktop/src/domain";
import type { GithubItemRef, GithubLinkSnapshot } from "../../../Desktop/src/github/contract";
import type { BrowserSubscription } from "../../../Desktop/src/remote/pushSubscription";
import type { RemoteArrangement, RemoteGithub, RemoteGithubResult, RemoteQuestionReply, RemoteQueueAction } from "../../../Desktop/src/remote/threadRequests";
import type { UpdateRequest } from "../../../Desktop/src/remote/updateRequest";

export type { BrowserSubscription, RemoteArrangement, RemoteGithub, RemoteGithubResult, RemoteQuestionReply, RemoteQueueAction, UpdateRequest };

export const notificationKinds = ["done", "failed", "approval", "question"] as const;
export type NotificationKind = typeof notificationKinds[number];
export interface PushUpdate {
  /** Omit to keep the subscription, pass null to turn notifications off. */
  subscription?: BrowserSubscription | null;
  kinds?: NotificationKind[];
  thisDeviceOnly?: boolean;
}
export interface PushSettings {
  publicKey: string;
  perMac?: boolean;
  enabled: boolean;
  kinds: NotificationKind[];
  thisDeviceOnly: boolean;
}

export interface AppUpdate {
  current: string;
  status: "idle" | "checking" | "current" | "available" | "downloading" | "ready" | "error" | "restarting";
  version?: string;
  changes?: string[];
  omitted?: number;
  percent?: number;
  busy?: "agent" | "terminal";
  cancelled?: boolean;
}
export interface LinkedItem {
  ref: GithubItemRef;
  title: string;
  state?: PullRequestBadge["state"];
  checks?: PullRequestBadge["checks"];
  stats?: GithubLinkSnapshot["stats"];
}

/** The sidebar's status word for a thread (`SidebarRowState.Badge`). */
export type ThreadStatus = "preparing" | "working" | "waiting" | "approval" | "input" | "failed" | "woke" | "done";

export interface ThreadRow {
  readOnly?: boolean;
  id: string;
  title: string;
  status?: ThreadStatus;
  /** Milliseconds since 1970. */
  updatedAt?: number;
  /** A quiet row: regular weight and dimmer text, as the Mac sidebar draws it. */
  receded?: boolean;
  /** When the running turn began, for the time beside Working. */
  workingSince?: number;
  /** The project's name, for a thread listed outside its folder: on a shelf, or as a card. */
  project?: string;
  /** The folder such a thread belongs to, for the device's project filter. */
  projectID?: string;
  /** The letters of the project's icon, on a card. */
  monogram?: string;
  /** When a snoozed thread wakes. */
  wakesAt?: number;
  /** Pinned above the folders. */
  pinned?: boolean;
  /** A message typed on the Mac and left unsent. */
  unsent?: boolean;
  /** How many of the thread's terminals and of its agent's own subagents run something now. */
  terminals?: number;
  subagents?: number;
  pullRequest?: PullRequestBadge;
  issues?: { text: string; label: string };
  /** The mark of the thread's provider. */
  provider?: ProviderLogoName;
  /** Whether the Mac would offer Snooze for it now. */
  canSnooze?: boolean;
  /** The group it is in, inside its project's folder. */
  groupID?: string;
  /** The row of its folder it is listed under: the first of the threads it goes back to. */
  under?: string;
  /** The thread it was started from. */
  origin?: ThreadOrigin;
}

/** How a thread was started from another one: by a fork, by an agent's delegation, or by quoting it. */
export interface ThreadOrigin {
  kind: "fork" | "task" | "quote";
  title: string;
  /** Why the folder does not list that thread. */
  state?: "settled" | "archived";
  /** The user took the thread out from under it. */
  separated?: boolean;
}

/** A named set of a project's threads, which its folder lists under a heading. */
export interface ThreadGroup {
  id: string;
  name: string;
}

/** A row's pull request badge: the number (or `+count`), the state its glyph and color follow, and CI. */
export interface PullRequestBadge {
  text: string;
  /** Left out until the pull request has been read. */
  state?: "open" | "draft" | "merged" | "closed";
  checks?: "passed" | "pending" | "failed";
  label: string;
}

/** The machine the threads run on, which a row's second line names. */
export interface Machine {
  kind: "laptop" | "desktop" | "macMini" | "macStudio" | "server";
  label: string;
}

/** The providers whose mark the Mac draws; the page draws the same ones. */
export type ProviderLogoName = "openai" | "claude" | "anthropic" | "github" | "opencode";

/**
 * A model as the composer's model button names it: its short name and the level it runs at, then a lightning bolt
 * for a faster speed, Ultracode's mark while it is on, and the context window.
 */
export interface ModelName {
  provider: string;
  name: string;
  effort?: string;
  logo?: ProviderLogoName;
  speed?: "fast" | "ultrafast";
  ultracode?: boolean;
  context?: string;
}

/** A switch's state, or the choice a select runs at. */
export type OptionValue = boolean | string;

/**
 * The model a device names: an account's model, with the level and the options chosen for it. The Mac looks each
 * part up among what it offers.
 */
export interface ModelChoice {
  account: string;
  model: string;
  /** Left out, the model runs at its default level. */
  level?: string;
  options?: Record<string, OptionValue>;
}

/** One thing done in the model picker. */
export type ModelChange =
  | { kind: "model"; account: string; model: string }
  | { kind: "level"; level: string }
  | { kind: "option"; id: string; value: OptionValue }
  /** Stars the model, or takes its star away. */
  | { kind: "favorite"; account: string; model: string };

export interface PickerModel {
  id: string;
  name: string;
  /** Why it cannot be chosen. */
  unavailable?: string;
  favorite?: boolean;
}

/** One account in the picker's rail. */
export interface PickerProvider {
  /** The account, which a choice names beside the model. */
  id: string;
  title: string;
  logo?: ProviderLogoName;
  /** The letter on the tile of a provider without a logo. */
  initial?: string;
  /** The agent the account belongs to: an agent's accounts share one button in the rail. */
  family?: string;
  familyTitle?: string;
  /** Agents come before the other accounts in the rail. */
  agent?: boolean;
  /** Why the account cannot run yet. Only the model in use is listed for it then. */
  setup?: string;
  models: PickerModel[];
}

/** A switch, or a select with its choices. */
export interface PickerOption {
  id: string;
  label: string;
  detail?: string;
  value?: OptionValue;
  /** The value as a row shows it. */
  valueLabel: string;
  choices?: { id: string; label: string; detail?: string; isDefault?: boolean }[];
}

export interface PickerSpeed {
  /** The option a tier sets. */
  option: string;
  tiers: { id: string; label: string; detail?: string; mark?: "fast" | "ultrafast"; value: OptionValue }[];
  selected: string;
}

/** The Mac's model picker: the accounts with their models, and what the model chosen now offers. */
export interface ModelPicker {
  providers: PickerProvider[];
  /** The model chosen now. A new thread's is handed back to the Mac when the thread starts. */
  choice: ModelChoice;
  /** The model's full name, beside the effort heading. */
  name: string;
  chip: ModelName;
  /** The effort levels, for a model with more than one. */
  effort?: { levels: { id: string; label: string }[]; selected: string; defaultLevel: string };
  /** Thinking on or off, for a model without effort levels. */
  thinking?: PickerOption;
  /** The options listed under the effort. */
  options?: PickerOption[];
  speed?: PickerSpeed;
  ultracode?: PickerOption;
  /** Why nothing can be chosen now. */
  disabled?: string;
}

/**
 * Where a thread about to start runs: the project's checkout, a new worktree, one that shares the project's ignored files
 * (copy-on-write), or the worktree its latest thread in one runs in.
 */
export type WorkspaceChoice = "local" | "worktree" | "cow" | "previous";

/** The Mac draft's Workspace menu for a project, or its fork button's for a thread. Without a Git repository there is one choice alone. */
export interface WorkspacePicker {
  choices: { id: WorkspaceChoice; label: string; detail?: string }[];
  /** Where New thread, and a fork by default, starts there. */
  selected: WorkspaceChoice;
}

/** The modes a thread's tools run in, from the most to the least supervised. */
export type PermissionMode = "supervised" | "autoAcceptEdits" | "auto" | "fullAccess";

/** The composer's permissions button: the mode, and its name with where it is set ("Automatic review · Project settings"). */
export interface PermissionName {
  mode: PermissionMode;
  label: string;
}

/** A pick in the permissions sheet: a mode, or none to follow the provider's base setting again. */
export interface PermissionChange {
  mode: PermissionMode | null;
}

/**
 * The permissions a device can pick for a thread. A pick sets what `scope` names: the project's setting for the
 * provider, the provider's base setting (for a thread without a project), or the mode of a delegated thread alone.
 */
export interface PermissionPicker {
  chip: PermissionName;
  scope: "project" | "provider" | "thread";
  provider: string;
  project?: string;
  modes: { id: PermissionMode; title: string; summary: string }[];
  /** The mode picked for the scope. None while a project follows the base setting. */
  selected?: PermissionMode;
  /** The base setting's mode, which a project follows until it picks one. */
  base?: string;
  /** Why nothing can be picked. */
  disabled?: string;
}

export interface ProjectFolder {
  id: string;
  title: string;
  /** The two letters of the project's icon. */
  monogram: string;
  /** Group by group, those in none last, each thread right before the ones listed under it. */
  threads: ThreadRow[];
  /** The groups a thread here can be added to, in the folder's order. Left out by a Mac that lists no folders. */
  threadGroups?: ThreadGroup[];
  /** The folder of the threads without a project. A new one of those names no project. */
  scratch?: boolean;
  /** The model a new thread here starts on. */
  model?: ModelName;
}

/** A thread listed outside its folder, with its project's name: a card, or a row on the snoozed or settled shelf. */
export interface ShelfRow extends ThreadRow {
  project: string;
}

/** A named set of projects (Settings' project groups), which the filter shows in one tap. */
export interface ProjectGroup {
  id: string;
  name: string;
  projects: string[];
}

/**
 * The sidebar, laid out as the Mac's Settings → Appearance lays it out: the pinned threads as cards, then each
 * project's folder, or, ungrouped, every thread as a card in the sidebar's own order, then the two shelves.
 */
export interface ThreadList {
  /** Threads are grouped in project folders. Left out by a Mac that says nothing of its layout: folders, then. */
  grouped?: boolean;
  /** A folder's threads take two lines: the title, then the machine, pull requests, issues and provider. */
  multiline?: boolean;
  machine?: Machine;
  pinned?: ShelfRow[];
  /** Every other listed thread, when they are not grouped. The folders then hold none. */
  active?: ShelfRow[];
  projects: ProjectFolder[];
  snoozed: ShelfRow[];
  settled: ShelfRow[];
  groups?: ProjectGroup[];
  /** The model a new thread without a project starts on. */
  scratchModel?: ModelName;
}

/** What a device does to a thread's row, as the Mac sidebar's row controls and menu do. */
export type RowAction = "settle" | "unsettle" | "pin" | "unpin" | "wake" | "dismissWoke";

/** A choice in the Snooze menu: one of the Mac's presets, with the time the thread would wake. */
export interface SnoozeOption {
  id: string;
  label: string;
  detail: string;
}

/** One window of an account's subscription limits. */
export interface LimitWindow {
  id: string;
  /** "5h", "Week", "Week · Opus". */
  label: string;
  /** The share left, 0 to 100. */
  remaining: number;
  resetsAt?: number;
}

/** An account's limits as the Mac sidebar's rings show them. */
export interface AccountLimits {
  id: string;
  /** "Claude · Max". */
  title: string;
  /** The mark in the middle of the account's rings. */
  logo?: ProviderLogoName;
  /** The provider's own color for its rings, where it has one. */
  color?: string;
  /** Why the limits could not be read. */
  failure?: string;
  windows: LimitWindow[];
  /** The windows of the double ring: 5 hours outside, the week (or month) inside. */
  outer?: string;
  inner?: string;
}

/** A row of the composer's menu, as the Mac's own composer builds it. */
export type { Suggestion };

/**
 * What the composer is completing: `@query` a file, folder or thread, `#query` a pull request, `/query` a command
 * and `$query` a skill. Some commands are only offered where the message starts.
 */
export interface SuggestionTrigger {
  kind: ComposerTrigger["kind"];
  query: string;
  atStart: boolean;
}

/** The longest query the Mac completes. */
export const maxSuggestionQuery = 256;

/** The most files a message from a device carries. The Mac composer takes more, but a phone's picker does not need them. */
export const maxFilesPerMessage = 10;
/** The largest file a device can upload to the Mac. */
export const maxUploadBytes = 50 * 1024 * 1024;

/** A file a device sent ahead of the message it goes with. */
export interface Upload {
  /** The name the server keeps the file under. */
  id: string;
  /** The file's own name. */
  name: string;
}

export interface QuoteRef {
  threadID: string;
  /** Explicitly null for the whole conversation. */
  messageID: string | null;
}

export interface Message {
  id: string;
  role: "user" | "assistant";
  text: string;
  /** An update the agent wrote on the way to its answer. */
  progress?: boolean;
  canFork?: boolean;
  incomplete?: "interrupted" | "truncated";
  attachments?: string[];
  imageAttachments?: { index: number; id: string }[];
  widget?: boolean;
  visualizations?: VisualizationReference[];
}

export interface VisualizationReference {
  line: number;
  title: string;
}

export type Phase = "closed" | "connecting" | "ready" | "running" | "stopping" | "stopTimedOut";

export interface RemoteQuestion {
  requestID: string;
  questions: AgentQuestion["questions"];
}

/** Everything about a thread but its messages and the reply being written. */
export interface ThreadState {
  projectID?: string | null;
  forkOrigin?: string;
  /** Present for threads that can open the GitHub sheet, including those with no linked items. */
  github?: LinkedItem[];
  title?: string;
  project?: string;
  monogram?: string;
  phase: Phase;
  /** The first message while the Mac prepares its checkout, until it appears in history. */
  worktree?: WorktreeProgress;
  /** What the agent is doing now: a tool's name or a command. */
  activity?: string;
  workingSince?: number;
  /** Only this running turn can take an interruption from the page. */
  interruptTurnID?: string;
  approval?: { id: string; title: string; directory?: string; details: string };
  /** Pages left open across a Mac update still read the plain questions. Secrets never have a form. */
  question?: { questions: string[]; form?: RemoteQuestion };
  error?: string;
  /** The thread was deleted or archived while a device showed it. */
  missing?: boolean;
  /** Messages still waiting for the agent, including pending steers. */
  queued?: { id: string; text: string; attachments?: string[]; canInterrupt?: boolean; delivery?: "sending" | "accepted" | "skipping" }[];
  queuePaused?: boolean;
  model?: ModelName;
  /** The composer's permissions button, where the Mac shows one. */
  permission?: PermissionName;
  /** Why the thread takes no messages, when it does not. */
  readOnly?: string;
}

/** A thread's news: the messages from `from` on and the reply's text from `partialFrom` on (UTF-16 units). */
export interface ThreadUpdate extends ThreadState {
  from: number;
  messages: Message[];
  partialFrom: number;
  partial: string;
}

export interface Device {
  id: string;
  /** SHA-256 of the token in the device's cookie. */
  tokenHash: string;
  /** The Tailscale identity or a label for a WebRTC pairing. */
  webrtc?: true;
  login: string;
  name: string;
}

export type ImageRequest = {
  type: "image";
  threadID: string;
  messageID: string;
  size: "thumb" | "full";
} & ({ path: string; attachmentID?: never } | { attachmentID: string; path?: never });

export type PreviewSource = { kind: "widget"; line?: never } | { kind: "visualization"; line: number };

export type PreviewRequest = { type: "preview"; threadID: string; messageID: string } & PreviewSource;

/**
 * What the page asks the app to do: in a thread, or to start one (`projectID` null for one without a project).
 * `model` asks for a thread's model picker, after `change` if there is one; `draftModel` for the picker of a thread
 * about to start, for the `choice` made so far. `permission` and `draftPermission` ask the same of a thread's
 * permissions, `draftWorkspace` where a thread about to start in a project can run, and `forkWorkspace` where a fork
 * of a thread can, whose `fork` starts where the project's new threads do if it names no `workspace`. `row` settles, pins or wakes
 * a thread from the list, and `arrange` changes its folder's groups or takes it out from under the thread it was
 * started from; `snoozeOptions` asks for its Snooze menu and `snooze` picks a preset in it. `suggestions`
 * asks what the composer's menu lists in a thread, and `draftSuggestions` in a thread about to start in `workspace`
 * with the `model` chosen for it.
 */
export type AppRequest =
  | ImageRequest
  | PreviewRequest
  | ({ type: "push" } & PushUpdate)
  | { type: "fork"; threadID: string; messageID: string; title: string; workspace?: Exclude<WorkspaceChoice, "previous"> }
  | { type: "forkWorkspace"; threadID: string }
  | { type: "github"; threadID: string; request: RemoteGithub }
  | { type: "send"; threadID: string; text: string; attachments?: Upload[]; quotes?: QuoteRef[]; interruptTurnID?: string }
  | { type: "interruptQueued"; threadID: string; queuedID: string; interruptTurnID: string }
  | { type: "stop"; threadID: string }
  | ({ type: "queue" } & RemoteQueueAction)
  | { type: "approval"; threadID: string; approvalID: string; approve: boolean }
  | ({ type: "question" } & RemoteQuestionReply)
  | { type: "create"; projectID: string | null; text: string; attachments?: Upload[]; quotes?: QuoteRef[]; model?: ModelChoice; workspace?: WorkspaceChoice }
  | { type: "model"; threadID: string; change?: ModelChange }
  | { type: "draftModel"; projectID: string | null; choice?: ModelChoice; change?: ModelChange }
  | { type: "draftWorkspace"; projectID: string }
  | { type: "permission"; threadID: string; change?: PermissionChange }
  | { type: "draftPermission"; projectID: string | null; choice?: ModelChoice; change?: PermissionChange }
  | { type: "refreshLimits" }
  | { type: "appUpdate"; request: UpdateRequest }
  | { type: "row"; threadID: string; action: RowAction }
  | { type: "arrange"; request: RemoteArrangement }
  | { type: "snoozeOptions"; threadID: string }
  | { type: "snooze"; threadID: string; preset: string }
  | { type: "suggestions"; threadID: string; trigger: SuggestionTrigger }
  | { type: "draftSuggestions"; projectID: string | null; workspace?: WorkspaceChoice; model?: ModelChoice; trigger: SuggestionTrigger };

/** What this server tells the app, a JSON line each. */
export type AppEvent =
  | { type: "rtcPeer"; id: string; packet: import("./rtc").ToPeer }
  | { type: "rtcState"; state: "ready" | "turnFailed" | "revoked" }
  | { type: "rtcState"; state: "offline"; httpStatus?: number }
  | { type: "listening"; port: number }
  | { type: "failed"; code: "portInUse" | "error"; message: string }
  | { type: "paired"; device: Device }
  | { type: "pairingEnded"; reason: "used" | "attempts" }
  | { type: "unpaired"; id: string }
  | { type: "seen"; id: string }
  | { type: "clients"; count: number }
  | { type: "watch"; threadID: string }
  | { type: "unwatch"; threadID: string }
  | (AppRequest & { id: string; device: string });

/** What the app tells this server. */
export type AppCommand =
  | { type: "rtcPeer"; id: string; packet: import("./rtc").FromPeer }
  | { type: "configure"; port: number; rtc?: import("./rtc").RtcConfig; origins?: string[]; hosts?: string[]; devices?: Device[]; appName?: string; dev?: boolean;
      /** The folder files from devices are kept in until their message is sent. */
      uploads?: string }
  | { type: "pairing"; invitation?: string; code?: string | null; expiresAt?: number | null }
  | { type: "revoke"; id: string }
  | ({ type: "threads" } & ThreadList)
  | ({ type: "thread"; threadID: string } & Partial<ThreadUpdate>)
  | { type: "limits"; accounts: AccountLimits[] }
  | { type: "appUpdate"; update: AppUpdate }
  | { type: "result"; id: string; error?: string | null; threadID?: string | null; picker?: ModelPicker | null;
      workspace?: WorkspacePicker | null; permission?: PermissionPicker | null; snoozes?: SnoozeOption[] | null;
      suggestions?: Suggestion[] | null; github?: RemoteGithubResult; push?: PushSettings };

/**
 * How a request to the app ended; `threadID` names the thread a `create` started, `picker`, `workspace`,
 * `permission`, `snoozes` and `suggestions` are what was asked for.
 */
export type Outcome =
  | { ok: true; threadID?: string; picker?: ModelPicker; workspace?: WorkspacePicker; permission?: PermissionPicker; snoozes?: SnoozeOption[];
      suggestions?: Suggestion[]; github?: RemoteGithubResult; push?: PushSettings }
  | { ok: false; error: string };

export const threadIDPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
