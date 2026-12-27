import type { ReactNode } from "react";
import type { ComposerAttachment, Conversation, Project, ThreadEnvironment, ThreadState, Workspace } from "../domain";
import type { ProviderEntry } from "../providers/contract";
import type { ChatAction, ChatRequest, ChatResult } from "./contract";
import type { ReadBackgroundOutput } from "./BackgroundWork";
import { QuoteSelection } from "./MessageQuote";
import { ChatPane } from "./ChatPane";
import type { FollowUp, SendShortcut } from "./logic";
import type { MarkdownActions } from "./Markdown";
import type { SuggestionSources } from "./Suggestions";
import "./chat.css";
import "./composer.css";

export type { ChatRequest } from "./contract";
export { chatRequest } from "./contract";
export { dispatchChatShortcut, type ChatShortcut } from "./shortcuts";

export interface ChatProps extends MarkdownActions, SuggestionSources {
  workspace: Workspace;
  revision?: number;
  project: Project;
  thread: Conversation;
  state: ThreadState;
  invoke: (request: ChatRequest) => Promise<ChatResult>;
  sideChatID?: string;
  compact?: boolean;
  readOnly?: boolean;
  readOnlyFooter?: ReactNode;
  draftHeading?: ReactNode;
  modelPicker?: ReactNode;
  providerEntries?: Pick<ProviderEntry, "id" | "name" | "models">[];
  permissionPicker?: ReactNode;
  workspacePicker?: ReactNode;
  limits?: ReactNode;
  /** Set while the thread is settled. Makes it active again without sending a message. */
  onUnsettle?: () => Promise<void>;
  managedShortcuts?: boolean;
  sendShortcut?: SendShortcut | "modEnter";
  followUp?: FollowUp;
  canSideChat?: boolean;
  canFork?: boolean;
  /** Where a fork starts by default. Left out where a fork has no choice of place. */
  forkPlace?: ThreadEnvironment;
  canRewind?: boolean;
  focusComposer?: boolean;
  /** Another conversation in the window is the active one, so shortcuts go there. */
  background?: boolean;
  findMessageID?: string;
  onModelPicker?: () => void;
  onThreadLink?: (threadID: string) => void;
  onSideChat?: (question: string, attachments: ComposerAttachment[]) => Promise<void> | void;
  onPreviewFile?: (messageID: string, attachmentID: string, name: string) => void;
  onLoadAttachment?: (messageID: string, attachmentID: string) => Promise<ComposerAttachment["payload"]>;
  storeAttachment?: import("../bridge").Desktop["storeAttachment"];
  onSaveDraftFile?: (attachmentID: string) => Promise<void>;
  onSaveAttachment?: (messageID: string, attachmentID: string) => Promise<void>;
  onLoadWidget?: (id: string) => Promise<string | undefined>;
  onOpenAutomation?: (id: string) => void;
  delegatedChildren?: (parentMessageID?: string) => ReactNode;
  onWorktreeAction?: (action: "retry" | "cancel" | "workLocally") => Promise<void> | void;
  onReadBackgroundOutput?: ReadBackgroundOutput;
  onStopBackgroundWork?: () => Promise<void> | void;
  onCopy?: (text: string) => Promise<void>;
}

export type ChatInvoke = (action: ChatAction) => Promise<ChatResult>;

export function Chat(props: ChatProps) {
  return <QuoteSelection key={props.sideChatID ? `${props.thread.id}/${props.sideChatID}` : props.thread.id}>
    <ChatPane {...props} />
  </QuoteSelection>;
}
