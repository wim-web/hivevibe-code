import { useCallback, type ComponentProps, type DragEvent, type RefObject } from "react";
import { useQuoteDrag } from "../chat/MessageQuote";
import { ThreadDetails } from "../details/ThreadDetails";
import { ThreadHeader, type ThreadHeaderProps } from "../details/ThreadHeader";
import { isCodexCloud, workingDirectory, type Conversation as Thread } from "../domain";
import { paneDragType } from "../panes";
import { TerminalDrawer } from "../terminal/TerminalDrawer";
import { canQuoteThread } from "../threads";
import { Conversation } from "./Conversation";

export function canUseTerminal(thread?: Thread) {
  return !!thread && !isCodexCloud(thread) && !thread.providerSubagent && !thread.importedPiSessionID &&
    !thread.worktreeLaunch && !(thread.location && "newWorktree" in thread.location);
}

interface Props {
  conversation: ComponentProps<typeof Conversation>;
  header: ThreadHeaderProps;
  container?: RefObject<HTMLElement | null>;
  subscribeTerminal: ComponentProps<typeof TerminalDrawer>["subscribe"];
  showTerminal(threadID: string, open: boolean): void;
  /** The height around the pane, which its terminal drawer cannot use. */
  outerHeight: number;
  /** Set while the window has several panes. */
  split?: { close(): void; onDrag(threadID?: string): void };
}

/** One thread with its header, conversation and terminal drawer. */
export function ThreadPane({ conversation, header, container, subscribeTerminal, showTerminal, outerHeight, split }: Props) {
  const { bridge, project, thread, device } = conversation;
  const onTerminal = useCallback((open: boolean) => showTerminal(thread.id, open), [showTerminal, thread.id]);
  const quoteDrag = useQuoteDrag();
  const quote = canQuoteThread(thread) ? quoteDrag : undefined;
  const pane = split && {
    close: split.close,
    dragStart(event: DragEvent) {
      event.dataTransfer.effectAllowed = "copyMove";
      event.dataTransfer.setData(paneDragType, thread.id);
      quote?.start(event, { threadID: thread.id });
      split.onDrag(thread.id);
    },
    dragEnd() {
      quote?.end();
      split.onDrag();
    },
  };
  return <section className="hvc-main" ref={container} aria-label={thread.title}>
    <ThreadHeader {...header} pane={pane} />
    <div className="hvc-conversation-lane">
      <Conversation {...conversation} />
      {header.inlineDetails && <aside className="hvc-inline-details"><ThreadDetails {...header} /></aside>}
    </div>
    {canUseTerminal(thread) && <TerminalDrawer threadID={thread.id} invoke={bridge.terminal} subscribe={subscribeTerminal}
      onOpenChange={onTerminal} checkoutKey={workingDirectory(project, thread)} reservedHeight={210 + outerHeight}
      confirmClose={device.confirmTerminalClose} />}
  </section>;
}
