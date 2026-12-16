import type { ChatMessage, Conversation } from "../domain";
import type { t } from "../i18n";

export interface WorktreeProgress {
  stage: NonNullable<Conversation["worktreeLaunch"]>["stage"];
  branch?: string;
  failure?: string;
  message?: { text: string; attachments?: string[] };
}

/** Only the submitted message belongs in the timeline, even while the draft is kept for recovery. */
export function worktreeProgress(thread: Conversation, messages: ChatMessage[]): WorktreeProgress | undefined {
  const launch = thread.worktreeLaunch;
  if (!launch) return;
  const { location } = thread;
  const branch = launch.checkout?.branch ?? (location && "newWorktree" in location ? location.newWorktree.branch : undefined);
  const recorded = messages.some(message => message.role === "user" &&
    (launch.id && message.submissionID ? message.submissionID === launch.id : message.text === launch.prompt));
  return {
    stage: launch.stage, branch, failure: launch.failure,
    message: recorded ? undefined : { text: launch.prompt, attachments: thread.composerAttachments?.map(file => file.name) },
  };
}

export function worktreeLabel({ stage, failure }: Pick<WorktreeProgress, "stage" | "failure">, translate: typeof t) {
  switch (stage) {
    case "createCheckout": return failure
      ? translate("Could not create the worktree", "ワークツリーを作成できませんでした")
      : translate("Creating worktree…", "ワークツリーを作成中…");
    case "openThread": return failure
      ? translate("Could not open the thread", "スレッドを開けませんでした")
      : translate("Opening thread…", "スレッドを開いています…");
    case "sendPrompt": return failure
      ? translate("Could not send the first message", "最初のメッセージを送信できませんでした")
      : translate("Sending first message…", "最初のメッセージを送信中…");
  }
}
