import type { BrowserInvoke, BrowserEvent } from "./browser/contract";
import type { ChatRequest, ChatResult } from "./chat/contract";
import type { WorkspaceInvoke } from "./commands";
import type { Snapshot, ThreadState } from "./domain";
import type { FileInvoker } from "./files/contract";
import type { GitInvoke } from "./git/contract";
import type { GithubInvoke } from "./github/contract";
import type { KeyEvent, KeyInvoke } from "./keys/contract";
import type { LinkEvent, LinkInvoke } from "./links/contract";
import type { ProviderInvoke } from "./providers/contract";
import type { RemoteRequest, RemoteResponse } from "./remote/contract";
import type { SettingsInvoke } from "./settings/contract";
import type { TaskRequest, TaskResponse } from "./tasks/contract";
import type { TerminalRequest, TerminalResponse, TerminalEvent } from "./terminal/contract";
import type { ProjectInvoke } from "./workspace/project-contract";
import type { UpdateAction, UpdateState } from "./update/updater";

export type Startup =
  | { status: "ready"; update?: UpdateState; snapshot: Snapshot; name: string; version: string; machine: string; editors: import("./details/editors").EditorChoice[] }
  | { status: "failed"; message: string; path: string; canRestore: boolean };

export interface DesktopCommands {
  load: (action?: "retry" | "restore") => Promise<Startup>;
  workspace: WorkspaceInvoke;
  project: ProjectInvoke;
  chat: (request: ChatRequest) => Promise<ChatResult>;
  terminal: (request: TerminalRequest) => Promise<TerminalResponse>;
  git: GitInvoke;
  github: GithubInvoke;
  files: FileInvoker;
  provider: ProviderInvoke;
  settings: SettingsInvoke;
  browser: BrowserInvoke;
  remote: (request: RemoteRequest) => Promise<RemoteResponse>;
  tasks: (request: TaskRequest) => Promise<TaskResponse>;
  keys: KeyInvoke;
  link: LinkInvoke;
}

export type Changes = Omit<Partial<Snapshot>, "threads" | "revision"> & {
  from: number;
  revision: number;
  threads?: Record<string, Partial<ThreadState>>;
};
export type MenuCommand = "settings" | "about" | "appearance" | "welcome" | "openClipboard" | "close" | "shutdown" | "addProject" | "reload";
export interface Notifications {
  image: import("./capture/model").IncomingImage;
  update: UpdateState;
  changes: Changes;
  terminal: TerminalEvent;
  browser: BrowserEvent;
  keys: KeyEvent;
  link: LinkEvent;
  menu: MenuCommand;
}

export type Desktop = DesktopCommands & {
  linkScheme?: import("./links/contract").LinkScheme;
  showContextMenu?: import("./contextMenu").ShowContextMenu;
  on: <K extends keyof Notifications>(channel: K, callback: (event: Notifications[K]) => void) => () => void;
  storeAttachment?: (file: File) => Promise<import("../../Server/attachment-reference").StoredFile>;
  droppedPaths: (files: File[]) => string[];
  startCapture: () => Promise<void>;
  ready: () => void;
  preview: (html: string) => Promise<string>;
  releasePreview: (url: string) => void;
  update?: (action: UpdateAction) => Promise<void>;
  finishClose: (success: boolean) => void;
};

declare global {
  interface Window {
    hvc: Desktop;
  }
}
