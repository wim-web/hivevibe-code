import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle, ArrowRight, ArrowRightLeft, ArrowUpRight, Brain, Check, ChevronDown, ChevronRight, Circle, CircleStop, GitFork, History, Info,
  Link, LoaderCircle, MessageSquare, MessagesSquare, Minimize2, Pencil, Play, Redo2, Terminal, TriangleAlert, Workflow,
} from "lucide-react";
import { date, type ChatMessage, type Conversation, type ThreadState } from "../domain";
import { t } from "../i18n";
import { accountName, providerName } from "../providers/model";
import { ProviderMark } from "../providers/ProviderMark";
import type { LucideIcon } from "lucide-react";
import type { AttachmentPreviewItem } from "./AttachmentPreview";
import { SentFileCards, SentFileChip, SentImages } from "./SentAttachments";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { ChatProps } from "./Chat";
import { compactTokens, displayAssistant, sharedPromptURL } from "./logic";
import { CopyButton, MessageMarkdown, UserMessageText, Visualization, type MarkdownActions } from "./Markdown";
import { TimelineSystemDivider } from "./TimelineSystemDivider";
import { MessageList, virtualizeAfter, type TimelineScroll } from "./MessageList";

interface TimelineProps {
  scroll: TimelineScroll;
  chat: ChatProps;
  actions: MarkdownActions;
  query: string;
  activeMessage?: string;
  onAttachment: (item: AttachmentPreviewItem) => void;
  onFork: (id: string) => void;
  onRewind: (id: string, resend: boolean) => void;
  canRewind: boolean;
  hideComposer: boolean;
}

interface RowProps {
  message: ChatMessage;
  chat: Pick<ChatProps, "onLoadAttachment" | "onSaveAttachment" | "onLoadWidget" | "onOpenAutomation" | "onCopy" | "canFork">;
  actions: MarkdownActions;
  query: string;
  chosen: boolean;
  onAttachment: TimelineProps["onAttachment"];
  onFork?: TimelineProps["onFork"];
  onRewind?: TimelineProps["onRewind"];
  canRewind: boolean;
  isWorking: boolean;
  endsTurn: boolean;
}

function ContextHandoff({ handoff, chat }: {
  handoff: NonNullable<ChatMessage["handoffs"]>[number];
  chat: Pick<ChatProps, "workspace" | "providerEntries">;
}) {
  function endpoint(id: string, model?: string) {
    const entry = chat.providerEntries?.find(provider => provider.id === id);
    const name = accountName({ id, name: entry?.name ?? providerName(id), preferences: chat.workspace.providers?.[id] ?? {} });
    const label = model ? entry?.models.find(item => item.id === model)?.name || model : name;
    return { id, name, label };
  }
  const from = endpoint(handoff.fromProvider ?? handoff.provider, handoff.fromModel);
  const to = endpoint(handoff.provider, handoff.model);
  const showAccounts = from.id !== to.id && from.label === to.label;
  function modelLabel({ id, name, label }: typeof from) {
    const title = name === label ? label : `${name} · ${label}`;
    return <span className="inline-flex min-w-0 items-center gap-1.5 font-medium [&>svg]:shrink-0" title={title}>
      <ProviderMark provider={id} size={12} />
      <span className="truncate">{showAccounts ? title : label}</span>
    </span>;
  }
  return <TimelineSystemDivider icon={ArrowRightLeft} label={t("Context handoff", "コンテキストの引き継ぎ")}
    showDetailSeparator={false} detail={<>
      <span className="sr-only">{t(", ", "、")}</span>
      {modelLabel(from)}
      <ArrowRight className="mx-1.5 size-3 shrink-0" aria-hidden />
      <span className="sr-only"> → </span>
      {modelLabel(to)}
    </>} />;
}

function Divider({ children, kind = "compaction" }: {
  children: React.ReactNode; kind?: "compaction" | "handoff" | "lineage";
}) {
  const Icon = kind === "compaction" ? Minimize2 : kind === "handoff" ? Workflow : GitFork;
  return <div className="tn-chat-divider"><span><Icon size={13} />{children}</span></div>;
}

// T3 Code v0.1.16 MessagesTimeline.TurnFoldTimelineRow, for the progress
// update saved in a hvc transcript. It has no per-message wall clock.
function ProgressDisclosure({text, actions, query}: {text: string; actions: MarkdownActions; query: string}) {
  const [expanded, setExpanded] = useState(Boolean(query));
  return <div className="tn-chat-progress">
    <div className="group/timeline-row border-b border-border/60 pb-2 pe-0.5 pt-1">
      <div className="relative flex items-center gap-1">
        <button type="button" data-slot="progress-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
          className="flex cursor-pointer select-none items-center gap-1 rounded-md px-1 text-sm leading-relaxed text-muted-foreground tabular-nums transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70">
          <span>{t("Progress updates", "進捗")}</span>
          {expanded ? <ChevronDown className="size-3.5"/> : <ChevronRight className="size-3.5"/>}
        </button>
      </div>
    </div>
    {expanded && <div className="px-1 pt-2"><MessageMarkdown text={text} actions={actions} query={query}/></div>}
  </div>;
}

const TimelineRow = memo(function TimelineRow({
  message, actions, chat, query, chosen, onAttachment, onFork, onRewind, canRewind, isWorking, endsTurn,
}: RowProps) {
  const { onLoadAttachment, onSaveAttachment, onLoadWidget, onOpenAutomation, onCopy } = chat;
  const user = message.role === "user";
  const promptURL = user ? sharedPromptURL(message.text) : undefined;
  const currentCompaction = !!message.idleCompaction
    || user && /^\/compact(?:\s|$)/.test(message.text.trim()) && !!message.compactions?.length;
  const attachments = useMemo(() => (message.attachments ?? []).map((attachment) => ({
    attachment,
    preview: {
      name: attachment.name,
      source: attachment.hasText ? { messageID: message.id, attachmentID: attachment.id } : undefined,
      load: onLoadAttachment && (attachment.hasImage || attachment.hasText)
        ? () => onLoadAttachment(message.id, attachment.id) : undefined,
      save: onSaveAttachment ? () => onSaveAttachment(message.id, attachment.id) : undefined,
    },
  })), [message.id, message.attachments, onLoadAttachment, onSaveAttachment]);
  const images = attachments.filter(item => item.attachment.hasImage);
  const files = attachments.filter(item => !item.attachment.hasImage);
  return <article className={`tn-chat-message ${user ? "is-user" : "is-assistant"} ${endsTurn ? "ends-turn" : ""} ${chosen ? "is-found" : ""}`}
    data-message-id={message.id} aria-label={user ? t("You", "あなた") : t("Assistant", "アシスタント")}>
    {currentCompaction ? null : message.widget
      ? <Visualization title={message.widget.title} reference={message.widget.id} load={onLoadWidget} />
      : user ? <>
          {message.steered && <Tooltip>
            <TooltipTrigger render={<div data-user-message-intent="steer" className="me-1 mb-1 flex items-center justify-end gap-1 text-xs leading-none text-muted-foreground" />}>
              <Redo2 aria-hidden="true" className="size-3" />{t("Steer", "軌道修正")}
            </TooltipTrigger>
            <TooltipPopup>{t("Steered the active turn", "実行中のターンを軌道修正しました")}</TooltipPopup>
          </Tooltip>}
          {images.length > 0 && <SentImages files={images} open={onAttachment} withText={!!message.text || files.length > 0} />}
          {files.length > 0 && <SentFileCards files={files} open={onAttachment} withText={!!message.text} />}
          {message.text && <div className="tn-chat-user-bubble" data-joined={!!attachments.length || message.steered || undefined}>
            <UserBubble text={message.text} actions={actions} query={query}
              prefix={files.map(file => <span key={file.attachment.id}><SentFileChip file={file} open={onAttachment} />{" "}</span>)} />
          </div>}
        </> : message.isProgress
        ? <ProgressDisclosure key={query ? "search" : "normal"} text={message.text} actions={actions} query={query}/>
        : <MessageMarkdown text={message.text} actions={actions} query={query} />}
    {message.compactions?.map((entry, index) => <Divider key={index}>
      {entry.beforeTokens !== undefined && entry.afterTokens !== undefined
        ? t(`Context compacted · ${compactTokens(entry.beforeTokens)} → ${compactTokens(entry.afterTokens)} tokens`,
          `コンテキストを圧縮 · ${compactTokens(entry.beforeTokens)} → ${compactTokens(entry.afterTokens)} トークン`)
        : t("Context compacted", "コンテキストを圧縮しました")}
    </Divider>)}
    {currentCompaction && !message.compactions?.length && <Divider>{isWorking
      ? t("Compacting context…", "コンテキストを圧縮中…") : t("Context compaction", "コンテキストの圧縮")}</Divider>}
    {!currentCompaction && !message.widget && !message.isProgress && (user || endsTurn || message.canFork) &&
      <div className="tn-chat-message-actions">
        {message.incompleteReply && <small>{message.incompleteReply === "interrupted" ? t("Interrupted", "中断") : t("Truncated", "途中で終了")}</small>}
        {message.automationTaskID && onOpenAutomation && <button type="button" className="tn-chat-open-automation"
          onClick={() => onOpenAutomation(message.automationTaskID!)}><History size={13} />{t("Open automation", "自動化を開く")}</button>}
        {user && onRewind && !message.steered && <>
          <button className="icon" type="button" disabled={!canRewind} title={canRewind ? t("Edit from here", "ここから編集")
            : t("Wait for the turn to finish and clear the current draft.", "実行が終了してから現在の下書きを空にしてください。")}
            aria-label={t("Edit from here", "ここから編集")} onClick={() => onRewind(message.id, false)}><Pencil size={14} /></button>
          <button className="icon" type="button" disabled={!canRewind} title={canRewind ? t("Run again", "再実行")
            : t("Wait for the turn to finish and clear the current draft.", "実行が終了してから現在の下書きを空にしてください。")}
            aria-label={t("Run again", "再実行")} onClick={() => onRewind(message.id, true)}><Play size={13} /></button>
        </>}
        {message.text && <CopyButton text={user ? message.text : displayAssistant(message.text, false)} label={t("Copy message", "メッセージをコピー")} write={onCopy} />}
        {promptURL && <CopyButton text={promptURL} label={t("Copy prompt link", "プロンプトリンクをコピー")} write={onCopy} icon={Link} />}
        {!user && onFork && message.canFork === true && <button className="icon" type="button"
          title={t("Fork from this response", "この回答から分岐")} aria-label={t("Fork from this response", "この回答から分岐")}
          onClick={() => onFork(message.id)}><GitFork size={14} /></button>}
      </div>}
  </article>;
});

function UserBubble({ text, actions, query, prefix }: { text: string; actions: MarkdownActions; query: string; prefix: React.ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  const long = text.length > 2_600 || text.split("\n", 25).length >= 25;
  return <>
    <div className={long && !expanded && !query ? "tn-chat-user-overflow" : undefined}>
      <UserMessageText text={text} actions={actions} query={query} prefix={prefix} />
    </div>
    {long && !query && <button className="tn-chat-show-message" onClick={() => setExpanded(!expanded)} type="button" aria-expanded={expanded}>
      {expanded ? t("Show less", "折りたたむ") : t("Show more", "もっと見る")}
    </button>}
  </>;
}

function childLabel(thread: Conversation) {
  const status = thread.providerSubagent?.status;
  switch (status) {
    case "pending": return t("Pending", "待機中");
    case "running": return t("Working", "作業中");
    case "waiting": return t("Waiting", "応答待ち");
    case "completed": return t("Completed", "完了");
    case "failed": return t("Failed", "失敗");
    case "cancelled": case "interrupted": return t("Stopped", "停止");
    default: return t("Subagent", "サブエージェント");
  }
}

function Notice({ entry }: { entry: NonNullable<ThreadState["notices"]>[number] }) {
  const text = entry.code === "compacted" ? t("Context compacted", "コンテキストを圧縮しました")
    : entry.code === "secretSaved" ? `${entry.text ?? ""} · ${t("Saved securely and kept private", "非公開で保存しました")}`
    : entry.code === "secretDeclined" ? `${entry.text ?? ""} · ${t("Declined", "拒否しました")}`
    : entry.code === "secretEnded" ? `${entry.text ?? ""} · ${t("Request ended", "リクエストが終了しました")}`
    : entry.code === "projectUntrusted" ? t(`Pi did not load project resources for ${entry.text ?? ""}.`,
      `Pi は ${entry.text ?? ""} のプロジェクトリソースを読み込みませんでした。`)
    : entry.code === "skillUnreadable" ? t(`Could not load the skill at ${entry.text ?? ""}.`,
      `スキルを読み込めませんでした。 ${entry.text ?? ""}`) : entry.text;
  if (!text) return null;
  const Icon = entry.code === "secretSaved" ? Check : entry.level === "warning" ? TriangleAlert : entry.level === "error" ? AlertCircle : Info;
  return <div className={`tn-chat-notice is-${entry.level}`}><Icon size={14} /><span>{text}</span></div>;
}

// T3 Code v0.1.16 WorkLogLine and V2LifecycleRow. Stopping before the first
// token still has a visual result, without adding a message to agent history.
function WorkLogRow({ icon: Icon, label, reason, loading }: {
  icon: LucideIcon; label: React.ReactNode; reason?: string; loading?: boolean;
}) {
  return <div className="group/timeline-row relative w-full min-w-0 rounded-md px-0.5 py-0.5 text-left">
    <div className="flex min-h-6 min-w-0 items-start gap-1.5 text-sm leading-relaxed select-none">
      <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
        <span className="relative w-6 shrink-0 leading-0">
          <span className="inline-block size-6 overflow-hidden align-[calc(0.5cap_-_0.75rem)]">
            <span className="flex size-full items-center justify-center text-icon-muted">
              <Icon aria-hidden className={"block size-4 shrink-0 stroke-2" + (loading ? " tn-chat-spin" : "")} />
            </span>
          </span>
        </span>
        <span className="min-w-0 flex-1 wrap-anywhere text-secondary-label">{label}
          {reason && <span className="whitespace-pre-wrap opacity-70"> {reason}</span>}
        </span>
      </div>
    </div>
  </div>;
}

function WorkStatus({ state, stopBackground }: { state: ThreadState; stopBackground?: ChatProps["onStopBackgroundWork"] }) {
  const running = ["starting", "running", "stopping"].includes(state.phase);
  const [seconds, setSeconds] = useState(0);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!running || state.workingSince === undefined) return;
    const start = date(state.workingSince).getTime();
    const tick = () => setSeconds(Math.max(0, Math.floor((Date.now() - start) / 1000)));
    tick();
    const timer = setInterval(tick, 1_000);
    return () => clearInterval(timer);
  }, [running, state.workingSince]);
  const elapsed = seconds < 60 ? t(`${seconds}s`, `${seconds}秒`)
    : seconds < 3_600
      ? t(`${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`,
        `${Math.floor(seconds / 60)}分 ${String(seconds % 60).padStart(2, "0")}秒`)
      : t(`${Math.floor(seconds / 3_600)}h ${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}m`,
        `${Math.floor(seconds / 3_600)}時間 ${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}分`);
  const waiting = !!state.agentQuestions?.length;
  const command = state.toolApprovals?.[0]?.tool === "bash" && state.activity
    ? state.activity.replace(/^(?:\/[^\s/]+)+\//, "") : undefined;
  const status = state.phase === "starting" ? t("Connecting…", "接続中…")
    : state.phase === "stopping" ? t("Stopping…", "停止中…")
    : state.inputMode === "compacting" ? t("Compacting context…", "コンテキストを圧縮中…")
    : waiting ? t("Waiting for you", "応答待ち")
    : t("Working", "作業中");
  const workLabel = state.phase === "running" && state.inputMode !== "compacting" && !waiting
    ? t(`Working for ${elapsed}`, `作業中 ${elapsed}`) : status;
  const activity = state.activity || (waiting ? status
    : state.phase === "running" && state.inputMode !== "compacting" ? t("Thinking", "思考中") : "");
  const ActivityIcon = command ? Terminal : state.activity ? LoaderCircle : waiting ? MessageSquare : Brain;
  const activeTasks = state.backgroundTasks ?? [];
  const interrupted = state.interruptedAfter && state.messages.at(-1)?.id === state.interruptedAfter;
  return <>
    {running && <div className={state.toolApprovals?.length ? undefined : "pb-3"}>
      <div className="border-b border-border/60 pt-1 pb-2" role="status" aria-live="polite">
        <div className="flex h-6 min-w-0 items-baseline gap-2 px-1 text-sm leading-relaxed text-muted-foreground tabular-nums">
          <span className="truncate">{workLabel}</span>
        </div>
      </div>
      {activity && <div className="pt-1.5"><WorkLogRow icon={ActivityIcon} loading={!command && !!state.activity}
        label={command ? <>{t("Running ", "")}<span className="text-foreground">{command}</span>{t("", " を実行中")}</> : activity} /></div>}
    </div>}
    {interrupted && !running && <div className="pb-2" role="status">
      <WorkLogRow icon={CircleStop} label={t("Run interrupted", "実行が中断されました")} reason={t("Stopped by user", "ユーザーが停止しました")} />
    </div>}
    {activeTasks.length > 0 && <details className="tn-chat-background">
      <summary><Terminal size={14} />{t("Background work", "バックグラウンド作業")} <small>{activeTasks.length}</small></summary>
      <ul>{activeTasks.map((task) => <li key={task.id}><Circle size={7} />
        <span>{task.label || task.command || t("Command", "コマンド")}</span></li>)}</ul>
      {stopBackground && <button onClick={async () => {
        setError("");
        try { await stopBackground(); }
        catch (failure) { setError(failure instanceof Error ? failure.message : t("Could not stop background work.", "バックグラウンド作業を停止できませんでした。")); }
      }}>{t("Stop background work", "バックグラウンド作業を停止")}</button>}
      {error && <p role="alert">{error}</p>}
    </details>}
  </>;
}

export function Timeline({ chat, actions, scroll, query, activeMessage, onAttachment, onFork, onRewind, canRewind, hideComposer }: TimelineProps) {
  const { state, thread, project, workspace, sideChatID, onThreadLink, onWorktreeAction } = chat;
  const running = state.phase === "running" || state.phase === "stopping";
  const messages = state.messages;
  const known = new Set(messages.map(({ id }) => id));
  const activeUserIndex = running ? messages.findLastIndex(({ role }) => role === "user") : -1;
  const children = sideChatID ? [] : workspace.projects.flatMap((project) => project.conversations.filter((other) =>
    other.providerSubagent?.parentThreadID === thread.id));
  const forkChildren = sideChatID ? [] : project.conversations.filter((other) => other.forkOrigin?.threadID === thread.id);
  const tasks = sideChatID || chat.delegatedChildren ? [] : (workspace.delegatedTasks ?? []).filter(({ parentThreadID }) => parentThreadID === thread.id);
  const currentChat = useRef(chat);
  currentChat.current = chat;
  const loadAttachment = !!chat.onLoadAttachment;
  const saveAttachment = !!chat.onSaveAttachment;
  const widget = !!chat.onLoadWidget;
  const automation = !!chat.onOpenAutomation;
  const copy = !!chat.onCopy;
  const attachmentActions = useMemo<RowProps["chat"]>(() => ({
    onLoadAttachment: loadAttachment ? async (messageID, attachmentID) =>
      currentChat.current.onLoadAttachment?.(messageID, attachmentID) : undefined,
    onSaveAttachment: saveAttachment ? async (messageID, attachmentID) =>
      currentChat.current.onSaveAttachment?.(messageID, attachmentID) : undefined,
    onLoadWidget: widget ? async (id) => currentChat.current.onLoadWidget?.(id) : undefined,
    onOpenAutomation: automation ? (id) => currentChat.current.onOpenAutomation?.(id) : undefined,
    onCopy: copy ? async (text) => currentChat.current.onCopy?.(text) : undefined,
  }), [loadAttachment, saveAttachment, widget, automation, copy]);
  const launch = !sideChatID && thread.worktreeLaunch;
  const [launchError, setLaunchError] = useState("");
  const launchRecorded = launch && messages.some(({ role, text, submissionID }) =>
    role === "user" && (text === launch.prompt || launch.id && launch.id === submissionID));
  const showForkFrom = !sideChatID && thread.forkOrigin;
  function threadRow(other: Conversation) {
    return <div className="tn-chat-thread-item" key={other.id}>
      <Workflow size={14} />
      {onThreadLink ? <button onClick={() => onThreadLink(other.id)}>{other.title}<ArrowUpRight size={12} /></button>
        : <span>{other.title}</span>}
      <small>{childLabel(other)}</small>
    </div>;
  }
  function taskRows(after?: string) {
    const matches = (messageID?: string) => after ? messageID === after
      : !messageID || !thread.lastRewindID && !known.has(messageID);
    return <>
      {!sideChatID && chat.delegatedChildren?.(after)}
      {children.filter((child) => matches(child.providerSubagent?.parentMessageID)).map(threadRow)}
      {tasks.filter((task) => matches(task.parentMessageID)).map((task) => <div className="tn-chat-thread-item" key={task.id}>
        <Workflow size={14} />
        {task.childThreadID && onThreadLink ? <button onClick={() => onThreadLink(task.childThreadID!)}>
          {task.title}<ArrowUpRight size={12} />
        </button> : <span>{task.title}</span>}
        <small>{delegationStatus(task.status)}</small>
      </div>)}
    </>;
  }
  const forkSource = () => showForkFrom && <Divider kind="lineage">
    {onThreadLink ? <button onClick={() => onThreadLink(showForkFrom.threadID)}>
      {t("Open source conversation", "分岐元の会話を開く")}<ArrowUpRight size={13} />
    </button> : t("Forked from conversation", "会話から分岐")}
  </Divider>;
  const runLaunch = (action: "retry" | "cancel" | "workLocally") => {
    setLaunchError("");
    if (onWorktreeAction) void Promise.resolve(onWorktreeAction(action)).catch((failure) =>
      setLaunchError(failure instanceof Error ? failure.message : t("Worktree setup failed.", "ワークツリーの準備に失敗しました。")));
  };

  if (!sideChatID && !messages.length && !state.partial && !launch && !showForkFrom && !running && !hideComposer
    && !state.notices?.length && !state.backgroundTasks?.length && state.phase !== "starting") {
    return <div className="tn-chat-empty">{t("Send a message to start the conversation.", "メッセージを送信して会話を始めましょう。")}</div>;
  }
  const renderRow = (message: ChatMessage, index: number) => <div className="tn-chat-timeline-entry" key={message.id}>
    {message.handoffs?.map((handoff, index) => <ContextHandoff key={index} handoff={handoff} chat={chat} />)}
    <TimelineRow message={message} actions={actions} chat={attachmentActions} query={query}
      chosen={message.id === activeMessage} onAttachment={onAttachment}
      onFork={hideComposer || sideChatID || chat.canFork === false ? undefined : onFork}
      onRewind={hideComposer || sideChatID || chat.canRewind === false ? undefined : onRewind}
      canRewind={canRewind} isWorking={index === activeUserIndex}
      endsTurn={message.role === "assistant" && (messages[index + 1]?.role !== "assistant" || message.canFork === true)} />
    {showForkFrom && message.id === showForkFrom.messageID && forkSource()}
    {forkChildren.filter((other) => other.forkOrigin?.messageID === message.id).map((other) =>
      <Divider key={other.id} kind="lineage">{onThreadLink
        ? <button onClick={() => onThreadLink(other.id)} title={other.title}>{t("Open fork", "分岐を開く")}<ArrowUpRight size={13} /></button>
        : t("Conversation fork", "会話の分岐")}</Divider>)}
    {taskRows(message.id)}
  </div>;
  const noticeRows = state.notices ?? [];
  return <>
    {sideChatID && <TimelineSystemDivider label={t("Context from", "コンテキストの引用元")} detail={thread.title} icon={MessagesSquare} />}
    {hideComposer && thread.providerSubagent && <Divider kind="handoff">
      {onThreadLink ? <button onClick={() => onThreadLink(thread.providerSubagent!.parentThreadID)}>
        {t("Open parent thread", "親スレッドを開く")}<ArrowUpRight size={13} />
      </button> : t("Provider subagent", "プロバイダーのサブエージェント")}
    </Divider>}
    {showForkFrom && !known.has(showForkFrom.messageID) && forkSource()}
    {messages.length > virtualizeAfter
      ? <MessageList {...scroll} messages={messages} target={activeMessage ?? chat.findMessageID} render={renderRow}/>
      : messages.map(renderRow)}
    {taskRows()}
    {launch && !launchRecorded && <article className="tn-chat-message is-user"><div className="tn-chat-user-bubble">
      <UserMessageText text={launch.prompt} actions={actions} query={query} />
    </div></article>}
    {launch && <section className="tn-chat-worktree">
      {launch.failure ? <AlertCircle size={16} /> : <LoaderCircle size={16} className="tn-chat-spin" />}
      <div><strong>{launch.failure ? t("Could not prepare the worktree", "ワークツリーを準備できませんでした")
        : t("Preparing worktree…", "ワークツリーを準備中…")}</strong>
        {launch.failure && <p role="alert">{launch.failure}</p>}
        {launchError && <p role="alert">{launchError}</p>}
        {onWorktreeAction && <div>
          {launch.failure && <button onClick={() => runLaunch("retry")}>{t("Retry", "再試行")}</button>}
          {launch.failure && <button onClick={() => runLaunch("workLocally")}>{t("Work locally", "ローカルで作業")}</button>}
          <button onClick={() => runLaunch("cancel")}>{t("Return to draft", "下書きに戻る")}</button>
        </div>}
      </div>
    </section>}
    {state.partial && <article className="tn-chat-message is-assistant is-streaming" aria-label={t("Assistant response in progress", "アシスタントの回答を生成中")}>
      <MessageMarkdown text={state.partial} actions={actions} query={query} />
    </article>}
    {noticeRows.map((notice, index) => <Notice key={index} entry={notice} />)}
    <WorkStatus state={state} stopBackground={chat.onStopBackgroundWork} />
  </>;
}

function delegationStatus(status: string) {
  switch (status) {
    case "completed": case "succeeded": return t("Completed", "完了");
    case "failed": return t("Failed", "失敗");
    case "cancelled": return t("Stopped", "停止");
    case "queued": case "pending": return t("Pending", "待機中");
    default: return t("Working", "作業中");
  }
}
