import { memo, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertCircle, ArrowRight, ArrowRightLeft, ArrowUpRight, Brain, Check, ChevronDown, ChevronRight, CircleStop, GitBranch, GitFork, History, Info,
  Link, LoaderCircle, MessageSquare, MessagesSquare, Minimize2, Pencil, Play, Redo2, RefreshCw, Terminal, TriangleAlert, Workflow, X,
} from "lucide-react";
import { date, type ChatMessage, type Conversation, type ThreadEnvironment, type ThreadState } from "../domain";
import { t } from "../i18n";
import { accountName, providerName } from "../providers/model";
import { ProviderMark } from "../providers/ProviderMark";
import type { LucideIcon } from "lucide-react";
import type { AttachmentPreviewItem } from "./AttachmentPreview";
import { SentFileCards, SentFileChip, SentImages, type SentFile } from "./SentAttachments";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useElapsed } from "./useElapsed";
import { threadRunning } from "../details/model";
import type { ChatProps } from "./Chat";
import { ForkButton } from "./ForkButton";
import { compactTokens, displayAssistant, sharedPromptURL } from "./logic";
import { CopyButton, MessageMarkdown, UserMessageText, Visualization, type MarkdownActions } from "./Markdown";
import { TimelineSystemDivider } from "./TimelineSystemDivider";
import { MessageList, virtualizeAfter, type TimelineScroll } from "./MessageList";
import { QuoteButton, useQuoteSelection } from "./MessageQuote";
import { worktreeLabel, worktreeProgress, type WorktreeProgress } from "./worktreeLaunch";

interface TimelineProps {
  scroll: TimelineScroll;
  chat: ChatProps;
  background?: ReactNode;
  actions: MarkdownActions;
  query: string;
  activeMessage?: string;
  onAttachment: (item: AttachmentPreviewItem) => void;
  onDismissNotice: (id: string) => void;
  onFork: (id: string, place?: ThreadEnvironment) => Promise<void>;
  onRewind: (id: string, resend: boolean) => void;
  canRewind: boolean;
  hideComposer: boolean;
}

interface RowProps {
  message: ChatMessage;
  threadID: string;
  sideChatID?: string;
  chat: Pick<ChatProps, "onLoadAttachment" | "onSaveAttachment" | "onLoadWidget" | "onOpenAutomation" | "onCopy" | "canFork">;
  actions: MarkdownActions;
  query: string;
  chosen: boolean;
  onAttachment: TimelineProps["onAttachment"];
  onFork?: TimelineProps["onFork"];
  forkPlace?: ThreadEnvironment;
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
  return <div className="hvc-chat-divider"><span><Icon size={13} />{children}</span></div>;
}

// T3 Code v0.1.16 MessagesTimeline.TurnFoldTimelineRow, for the progress
// update saved in a hvc transcript. It has no per-message wall clock.
function ProgressDisclosure({text, actions, query}: {text: string; actions: MarkdownActions; query: string}) {
  const [expanded, setExpanded] = useState(Boolean(query));
  return <div className="hvc-chat-progress">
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
  message, threadID, sideChatID, actions, chat, query, chosen, onAttachment, onFork, forkPlace, onRewind, canRewind, isWorking, endsTurn,
}: RowProps) {
  const { onLoadAttachment, onSaveAttachment, onLoadWidget, onOpenAutomation, onCopy } = chat;
  const user = message.role === "user";
  const selection = useQuoteSelection();
  const promptURL = user ? sharedPromptURL(message.text) : undefined;
  const currentCompaction = !!message.idleCompaction
    || user && /^\/compact(?:\s|$)/.test(message.text.trim()) && !!message.compactions?.length;
  const actionable = !currentCompaction && !message.widget && !message.isProgress && (user || endsTurn || message.canFork);
  const picking = selection && actionable && !!message.text.trim();
  const attachments = useMemo(() => (message.attachments ?? []).map((attachment) => ({
    attachment,
    preview: {
      name: attachment.name, storedFile: attachment.storedFile,
      source: attachment.hasText ? { messageID: message.id, attachmentID: attachment.id } : undefined,
      load: onLoadAttachment && (attachment.hasImage || attachment.hasText)
        ? () => onLoadAttachment(message.id, attachment.id) : undefined,
      save: onSaveAttachment ? () => onSaveAttachment(message.id, attachment.id) : undefined,
    },
  })), [message.id, message.attachments, onLoadAttachment, onSaveAttachment]);
  return <article className={`hvc-chat-message ${user ? "is-user" : "is-assistant"} ${endsTurn ? "ends-turn" : ""} ${chosen ? "is-found" : ""}`}
    data-quoting={picking || undefined} onClick={picking ? event => {
      if (!(event.target as Element).closest("button, input, a, [role=button]") && !window.getSelection()?.toString()) selection.toggle(message.id);
    } : undefined}
    data-message-id={message.id} aria-label={user ? t("You", "あなた") : t("Assistant", "アシスタント")}>
    {picking && <input type="checkbox" className="hvc-quote-check" checked={selection.ids?.has(message.id)}
      aria-label={t("Quote: ", "引用する ")+message.text.slice(0, 80)} onChange={() => selection.toggle(message.id)} />}
    {currentCompaction ? null : message.widget
      ? <Visualization title={message.widget.title} reference={message.widget.id} load={onLoadWidget} />
      : user ? <>
          {message.steered && <Tooltip>
            <TooltipTrigger render={<div data-user-message-intent="steer" className="me-1 mb-1 flex items-center justify-end gap-1 text-xs leading-none text-muted-foreground" />}>
              <Redo2 aria-hidden="true" className="size-3" />{t("Steer", "軌道修正")}
            </TooltipTrigger>
            <TooltipPopup>{t("Steered the active turn", "実行中のターンを軌道修正しました")}</TooltipPopup>
          </Tooltip>}
          <UserMessage text={message.text} steered={message.steered} attachments={attachments} actions={actions} query={query} open={onAttachment} />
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
    {actionable &&
      <div className="hvc-chat-message-actions">
        {message.incompleteReply && <small>{message.incompleteReply === "interrupted" ? t("Interrupted", "中断") : t("Truncated", "途中で終了")}</small>}
        {message.automationTaskID && onOpenAutomation && <button type="button" className="hvc-chat-open-automation"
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
        {!user && onFork && message.canFork === true && <ForkButton place={forkPlace} onFork={place => onFork(message.id, place)} />}
        {!!message.text.trim() && <QuoteButton source={{ threadID, sideChatID, messageID: message.id }} />}
      </div>}
  </article>;
});

function UserMessage({ text, steered, attachments, actions, query, open }: {
  text: string; steered?: boolean; attachments: SentFile[]; actions: MarkdownActions; query: string; open: TimelineProps["onAttachment"];
}) {
  const [expanded, setExpanded] = useState(false);
  const long = text.length > 2_600 || text.split("\n", 25).length >= 25;
  const images = attachments.filter(item => item.attachment.hasImage);
  const files = attachments.filter(item => !item.attachment.hasImage);
  return <>
    {images.length > 0 && <SentImages files={images} open={open} withText={!!text || files.length > 0} />}
    {files.length > 0 && <SentFileCards files={files} open={open} withText={!!text} />}
    {text && <div className="hvc-chat-user-bubble" data-joined={!!attachments.length || steered || undefined}>
      <div className={long && !expanded && !query ? "hvc-chat-user-overflow" : undefined}>
        <UserMessageText text={text} actions={actions} query={query}
          prefix={files.map(file => <span key={file.attachment.id}><SentFileChip file={file} open={open} />{" "}</span>)} />
      </div>
      {long && !query && <button className="hvc-chat-show-message" onClick={() => setExpanded(!expanded)} type="button" aria-expanded={expanded}>
        {expanded ? t("Show less", "折りたたむ") : t("Show more", "もっと見る")}
      </button>}
    </div>}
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

function Notice({ entry, onDismiss }: {
  entry: NonNullable<ThreadState["notices"]>[number];
  onDismiss: TimelineProps["onDismissNotice"];
}) {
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
  return <div className={`hvc-chat-notice is-${entry.level}`}>
    <Icon size={14} /><span className="min-w-0 wrap-anywhere">{text}</span>
    <Button size="icon-micro" variant="ghost-muted" aria-label={t("Dismiss notice", "通知を閉じる")}
      onClick={() => onDismiss(entry.id)}><X /></Button>
  </div>;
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
              <Icon aria-hidden className={"block size-4 shrink-0 stroke-2" + (loading ? " hvc-chat-spin" : "")} />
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

function WorktreeStatus({ progress, onAction, background }: {
  progress: WorktreeProgress; onAction: ChatProps["onWorktreeAction"]; background?: ReactNode;
}) {
  const { branch, failure } = progress;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run(action: "retry" | "cancel" | "workLocally") {
    setBusy(true);
    setError("");
    try { await onAction?.(action); }
    catch (err) { setError(err instanceof Error ? err.message : t("Worktree setup failed.", "ワークツリーの準備に失敗しました。")); }
    finally { setBusy(false); }
  }
  return <div className="hvc-chat-worktree pb-3">
    <div className="flex min-w-0 items-center gap-2 border-b border-border/60 px-1 pt-1 pb-2 text-sm text-muted-foreground">
      <span role="status" className="flex min-h-6 items-center gap-2">
        {failure ? <AlertCircle size={14} className="shrink-0 text-destructive" aria-hidden />
          : <LoaderCircle size={14} className="hvc-chat-spin shrink-0" aria-hidden />}
        {worktreeLabel(progress, t)}
      </span>
      {branch && <span className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden text-xs text-secondary-label" title={branch}>
        <GitBranch size={12} className="shrink-0" aria-hidden /><span className="truncate font-mono">{branch}</span>
      </span>}
      {background}
    </div>
    {failure && <div className="space-y-2 pt-2">
      <p role="alert" className="px-1 text-sm whitespace-pre-wrap wrap-anywhere text-secondary-label">{failure}</p>
      {onAction && <div className="flex flex-wrap items-center gap-1">
        <Button size="xs" variant="outline" disabled={busy} onClick={() => run("retry")}><RefreshCw />{t("Retry", "再試行")}</Button>
        <Button size="xs" variant="ghost" disabled={busy} onClick={() => run("workLocally")}>{t("Work locally", "ローカルで作業")}</Button>
        <Button size="xs" variant="ghost-muted" disabled={busy} onClick={() => run("cancel")}>{t("Return to draft", "下書きに戻る")}</Button>
      </div>}
    </div>}
    {error && <p role="alert" className="hvc-chat-action-error">{error}</p>}
  </div>;
}

function WorkStatus({ state, background }: { state: ThreadState; background?: ReactNode }) {
  const running = threadRunning(state);
  const backgroundOnly = state.phase === "running" && state.inputMode === "background";
  const elapsed = useElapsed(running && !backgroundOnly && state.workingSince !== undefined ? date(state.workingSince).getTime() : undefined);
  const waiting = !!state.agentQuestions?.length;
  const command = state.toolApprovals?.[0]?.tool === "bash" && state.activity
    ? state.activity.replace(/^(?:\/[^\s/]+)+\//, "") : undefined;
  const status = state.phase === "starting" ? t("Connecting…", "接続中…")
    : state.phase === "stopping" ? t("Stopping…", "停止中…")
    : state.inputMode === "compacting" ? t("Compacting context…", "コンテキストを圧縮中…")
    : waiting ? t("Waiting for you", "応答待ち")
    : backgroundOnly ? t("Running in the background", "バックグラウンドで実行中")
    : t("Working", "作業中");
  const working = state.phase === "running" && !backgroundOnly && state.inputMode !== "compacting";
  const workLabel = working && !waiting
    ? t(`Working for ${elapsed}`, `作業中 ${elapsed}`) : status;
  const activity = state.activity || (waiting ? status : working ? t("Thinking", "思考中") : "");
  const ActivityIcon = command ? Terminal : state.activity ? LoaderCircle : waiting ? MessageSquare : Brain;
  const interrupted = state.interruptedAfter && state.messages.at(-1)?.id === state.interruptedAfter;
  return <>
    {running && <div className={state.toolApprovals?.length ? undefined : "pb-3"}>
      <div className="border-b border-border/60 pt-1 pb-2">
        <div className="flex min-h-6 min-w-0 flex-wrap items-center gap-x-2 px-1 text-sm leading-relaxed text-muted-foreground tabular-nums">
          <span className="truncate" role="status" aria-live="polite">{workLabel}</span>
          {background}
        </div>
      </div>
      {activity && <div className="pt-1.5"><WorkLogRow icon={ActivityIcon} loading={!command && !!state.activity}
        label={command ? <>{t("Running ", "")}<span className="text-foreground">{command}</span>{t("", " を実行中")}</> : activity} /></div>}
    </div>}
    {interrupted && !running && <div className="pb-2" role="status">
      <WorkLogRow icon={CircleStop} label={t("Run interrupted", "実行が中断されました")} reason={t("Stopped by user", "ユーザーが停止しました")} />
    </div>}
  </>;
}

export function Timeline({ chat, background, actions, scroll, query, activeMessage, onAttachment, onDismissNotice,
  onFork, onRewind, canRewind, hideComposer }: TimelineProps) {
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
  const launch = !sideChatID && worktreeProgress(thread, messages);
  const launchAttachments = launch && launch.message ? thread.composerAttachments : undefined;
  const launchFiles = useMemo(() => (launchAttachments ?? []).map(({ id, name, payload, messageQuote, storedFile }) => ({
    attachment: { id, name, storedFile, sizeBytes: storedFile?.sizeBytes, mimeType: payload?.mimeType ?? "", hasImage: payload?.mimeType.startsWith("image/"), messageQuote },
    preview: { name, payload, storedFile, load: async () => payload },
  })), [launchAttachments]);
  const showForkFrom = !sideChatID && thread.forkOrigin;
  function threadRow(other: Conversation) {
    return <div className="hvc-chat-thread-item" key={other.id}>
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
      {tasks.filter((task) => matches(task.parentMessageID)).map((task) => <div className="hvc-chat-thread-item" key={task.id}>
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

  if (!sideChatID && !messages.length && !state.partial && !launch && !showForkFrom && !running && !hideComposer
    && !state.notices?.length && !state.backgroundTasks?.length && state.phase !== "starting") {
    return <div className="hvc-chat-empty">{t("Send a message to start the conversation.", "メッセージを送信して会話を始めましょう。")}</div>;
  }
  const renderRow = (message: ChatMessage, index: number) => <div className="hvc-chat-timeline-entry" key={message.id}>
    {message.handoffs?.map((handoff, index) => <ContextHandoff key={index} handoff={handoff} chat={chat} />)}
    <TimelineRow message={message} threadID={thread.id} sideChatID={sideChatID} actions={actions} chat={attachmentActions} query={query}
      chosen={message.id === activeMessage} onAttachment={onAttachment}
      onFork={hideComposer || sideChatID || chat.canFork === false ? undefined : onFork} forkPlace={chat.forkPlace}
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
    {launch && launch.message && <article className="hvc-chat-message is-user pb-7" aria-label={t("You", "あなた")}>
      <UserMessage text={launch.message.text} attachments={launchFiles} actions={actions} query={query} open={onAttachment} />
    </article>}
    {state.partial && <article className="hvc-chat-message is-assistant is-streaming" aria-label={t("Assistant response in progress", "アシスタントの回答を生成中")}>
      <MessageMarkdown text={state.partial} actions={actions} query={query} />
    </article>}
    {noticeRows.map(notice => <Notice key={notice.id} entry={notice} onDismiss={onDismissNotice} />)}
    {launch ? <WorktreeStatus progress={launch} onAction={onWorktreeAction} background={background} />
      : <WorkStatus state={state} background={background} />}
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
