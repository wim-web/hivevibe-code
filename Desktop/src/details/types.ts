import type { DesktopCommands } from "../bridge";
import type { Conversation, Project, Snapshot } from "../domain";
import type { GithubLink } from "../github/contract";
import type { SettingsPage } from "../settings/contract";
import type { EditorChoice } from "./editors";

export type ThreadSurface = "files" | "changes" | "browser" | "linkedItems";

export interface ThreadDetailsProps {
  snapshot: Snapshot;
  project: Project;
  thread: Conversation;
  bridge: Pick<DesktopCommands, "workspace" | "git" | "browser" | "tasks" | "provider" | "settings" | "link">;
  machine?: string;
  editors?: readonly EditorChoice[];
  onSurface?: (surface: ThreadSurface) => void;
  onOpenSettings?: (page: SettingsPage, id?: string, anchor?: string) => void;
  onOpenLinkedItem?: (link: GithubLink) => void;
  onOpenFile?: (path: string) => void;
  onOpenSideChat?: (sideChatID: string) => void;
  onOpenChildThread?: (threadID: string, flipped: boolean) => void;
  onReportError?: (error: string) => void;
}
