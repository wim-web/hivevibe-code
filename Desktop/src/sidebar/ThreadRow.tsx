import { AlarmClock, Bot, Check, ChevronDown, CircleAlert, CircleCheck, CircleDashed, CircleDot,
  CircleDotDashed, CircleX, Clock, Cloud, CornerLeftUp, Ellipsis, GitFork, GitMerge, GitPullRequestArrow, GitPullRequestClosed,
  GitPullRequestDraft, GitBranch, Laptop, MessageCircleQuestion, Pin, PinOff, Quote, RotateCcw, ShieldQuestion, SquarePen,
  FolderOpen, Terminal, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState, type DragEvent, type DragEventHandler, type MouseEvent } from "react";
import { date, effectiveModel, isCodexCloud, now, type Snapshot } from "../domain";
import { t } from "../i18n";
import { ProviderMark } from "../providers/ProviderMark";
import { cloudLabel, providerName } from "../providers/model";
import type { GitInvoke } from "../git/contract";
import { useGitStatus } from "../git/rendererState";
import { RefreshIcon } from "../ui/refresh-icon";
import { Menu, MenuTrigger, MenuPopup, MenuItem, MenuItemDetail, MenuSeparator } from "../ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { Row } from "../threads";
import { IconButton, ProjectIcon, type PopupAnchor } from "./controls";
import { elapsedTime, issueBadge, projectTitle, pullRequestBadge, relativeTime, shouldRecedeSidebarThread,
  snoozeDeadline, threadRowState, type RowBadge, type RowOrigin } from "./model";

export type RowVariant = "card" | "folder" | "snoozed" | "settled";
export type RowOperation = "settle" | "unsettle" | "unpin" | "wake" | "dismissWoke" | "discard" | "clearDraft";

const badges = {
  preparing: [CircleDashed, "Setting up", "セットアップ中"], working: [CircleDashed, "Working", "作業中"],
  waiting: [CircleDotDashed, "Waiting", "待機中"], approval: [ShieldQuestion, "Approval", "承認待ち"],
  input: [MessageCircleQuestion, "Input", "入力待ち"], failed: [CircleAlert, "Failed", "失敗"],
  woke: [AlarmClock, "Woke", "再開"], done: [CircleCheck, "Done", "完了"],
} as const;

const prGlyphs = {
  open: [GitPullRequestArrow, "Open", "オープン"], draft: [GitPullRequestDraft, "Draft", "下書き"],
  merged: [GitMerge, "Merged", "マージ済み"], closed: [GitPullRequestClosed, "Closed", "クローズ済み"],
  unknown: [GitPullRequestArrow, "Unknown status", "状態不明"],
} as const;
const checkGlyphs = {
  running: [RunningCheck, "Checks running", "チェック実行中"],
  failed: [CircleX, "Checks failing", "チェック失敗"], pending: [Clock, "Checks pending", "チェック待ち"],
  passed: [CircleCheck, "Checks passing", "チェック成功"],
} as const;

const originGlyphs = {
  fork: [GitFork, "Forked", "フォーク"], task: [Bot, "Delegated to an agent", "エージェントに委任"],
  quote: [Quote, "Started from a quote", "引用から作成"],
} as const;

function originTitle({ title, state }: RowOrigin) {
  if (state === "settled") return t(`${title} (settled)`, `${title}（対応済み）`);
  return state === "archived" ? t(`${title} (archived)`, `${title}（アーカイブ済み）`) : title;
}

function RunningCheck() {
  return <RefreshIcon refreshing size="xs" data-check="running" />;
}

function WorkingDuration({ since }: { since: number }) {
  const [clock, setClock] = useState(now);
  useEffect(() => {
    const tick = setInterval(() => setClock(now()), 1_000);
    return () => clearInterval(tick);
  }, []);
  return <span className="tn-sidebar-working-duration">{elapsedTime(clock - since)}</span>;
}

function StatusBadge({ badge, since }: { badge: RowBadge; since?: number }) {
  const [Glyph, en, ja] = badges[badge];
  return <span className="tn-sidebar-status" data-status={badge} title={t(en, ja)} data-testid="thread-status">
    <Glyph aria-hidden="true" /><span>{t(en, ja)}</span>{since !== undefined && <WorkingDuration since={since} />}
  </span>;
}

export function InlineRename({ original, label, testID, onCommit, onCancel }: {
  original: string; label: string; testID: string; onCommit: (title: string) => void; onCancel: () => void;
}) {
  const [value, setValue] = useState(original);
  const input = useRef<HTMLInputElement>(null);
  const finished = useRef(false);
  useEffect(() => { input.current?.focus({ preventScroll: true }); input.current?.select(); }, []);
  function commit() {
    if (finished.current) return;
    finished.current = true;
    onCommit(value.trim());
  }
  return <input ref={input} dir="auto" aria-label={label} data-slot="thread-title-input"
    className="min-w-0 flex-1 rounded-sm bg-card px-1 text-sm font-medium text-card-foreground outline-none ring-1 ring-inset ring-input focus:ring-foreground"
    data-keybinding-modal data-testid={testID} maxLength={512} value={value} onChange={event => setValue(event.target.value)}
    onClick={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()}
    onPointerDown={event => event.stopPropagation()} onBlur={commit} onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key !== "Enter" && event.key !== "Escape") return;
      event.preventDefault(); event.stopPropagation();
      if (event.key === "Enter") commit();
      else { finished.current = true; onCancel(); }
    }} />;
}

// Adapted from T3 Code v0.1.16 apps/web/src/components/sidebar/SidebarThreadRow.tsx and
// apps/web/src/components/ThreadHoverCard.tsx (MIT).
function HoverBranch({ threadID, invoke }: { threadID: string; invoke: GitInvoke }) {
  const branch = useGitStatus({ threadID, invoke }).value?.branch;
  return branch ? <div className="tn-sidebar-hover-card-row"><GitBranch aria-hidden="true" />
    <span className="tn-sidebar-ellipsis">{branch}</span></div> : null;
}

function SidebarThreadHoverCard({ row, snapshot, hostLabel, gitInvoke, origin }: {
  row: Row; snapshot: Snapshot; hostLabel?: string; gitInvoke?: GitInvoke; origin?: RowOrigin;
}) {
  const { project, thread, title } = row;
  const MachineIcon = isCodexCloud(thread) ? Cloud : Laptop;
  const machine = isCodexCloud(thread) ? cloudLabel(thread) : hostLabel ?? t("This Mac", "このMac");
  const model = effectiveModel(snapshot.workspace, project, thread);
  const branch = thread.location && "newWorktree" in thread.location
    ? thread.location.newWorktree.branch : thread.worktreeLaunch?.checkout?.branch;
  const worktree = thread.location && "worktree" in thread.location ? thread.location.worktree.path : undefined;
  const terminals = snapshot.terminalJobs?.[thread.id] ?? 0;
  return <div className="tn-sidebar-hover-card-content">
    <div className="tn-sidebar-hover-card-title tn-sidebar-ellipsis" title={title}>{title}</div>
    <div className="tn-sidebar-hover-card-rows">
      <div className="tn-sidebar-hover-card-row"><ProjectIcon project={project} size={12} />
        <span className="tn-sidebar-ellipsis">{projectTitle(project)}</span></div>
      {origin && <div className="tn-sidebar-hover-card-row"><CornerLeftUp aria-hidden="true" />
        <span className="tn-sidebar-ellipsis">{originTitle(origin)} · {t(originGlyphs[origin.kind][1], originGlyphs[origin.kind][2])}</span></div>}
      <div className="tn-sidebar-hover-card-row"><MachineIcon aria-hidden="true" />
        <span className="tn-sidebar-ellipsis">{machine}</span></div>
      {branch && <div className="tn-sidebar-hover-card-row"><GitBranch aria-hidden="true" />
        <span className="tn-sidebar-ellipsis">{branch}</span></div>}
      {!isCodexCloud(thread) && !branch && !project.kind && gitInvoke && <HoverBranch threadID={thread.id} invoke={gitInvoke} />}
      {worktree && <div className="tn-sidebar-hover-card-row"><FolderOpen aria-hidden="true" />
        <span className="tn-sidebar-ellipsis">{worktree}</span></div>}
      {terminals > 0 && <div className="tn-sidebar-hover-card-row"><Terminal aria-hidden="true" />
        <span>{t(`${terminals} running ${terminals === 1 ? "terminal" : "terminals"}`, `実行中のターミナル ${terminals}件`)}</span></div>}
      <div className="tn-sidebar-hover-card-row"><ProviderMark provider={model.provider} size={12} />
        <span className="tn-sidebar-ellipsis">{model.model?.replace(/^gpt-/i, "").replace(/-/g, " ").replace(/\b[a-z]/g, c => c.toUpperCase()) || providerName(model.provider)}</span></div>
    </div>
  </div>;
}

export interface ThreadRowProps {
  row: Row; snapshot: Snapshot; selected: boolean; variant: RowVariant; clock: number; childrenRunning: number;
  hostLabel?: string; renaming: boolean; disabled?: boolean; disableTooltip?: boolean; canSnooze: boolean; canClearDraft: boolean;
  onSelect: () => void; onRename: () => void; onCancelRename: () => void; onCommitRename: (title: string) => void;
  onContextMenu: (anchor: PopupAnchor) => void; snoozeItems: () => { label: string; detail?: string; choose(): void }[];
  gitInvoke?: GitInvoke;
  onOperation: (operation: RowOperation) => void;
  quoteTarget?: { title: string; add: () => void };
  /** The thread this one was started from. A nested row sits right under it and need not name it. */
  origin?: RowOrigin; nested?: boolean;
  family?: { count: number; collapsed: boolean; dot?: string; toggle: () => void };
  onPullRequest: (url: string, external: boolean) => void; onLinked: () => void; onTerminal?: () => void;
  drag?: { target?: boolean; source?: boolean; quote?: boolean; start?: DragEventHandler; end?: DragEventHandler;
    over?: DragEventHandler; leave?: DragEventHandler; drop?: DragEventHandler };
}

export function ThreadRow({ row, snapshot, selected, variant, clock, childrenRunning, hostLabel, renaming,
  disabled, disableTooltip, canSnooze, canClearDraft, onSelect, onRename, onCancelRename, onCommitRename, onContextMenu,
  snoozeItems, gitInvoke, onOperation, quoteTarget, origin, nested, family, onPullRequest, onLinked, onTerminal, drag }: ThreadRowProps) {
  const { project, thread, title } = row;
  const MachineIcon = isCodexCloud(thread) ? Cloud : Laptop;
  const machine = isCodexCloud(thread) ? cloudLabel(thread) : hostLabel ?? t("This Mac", "このMac");
  const trigger = useRef<HTMLButtonElement>(null);
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const draft = thread.isDraft;
  const unsent = !selected && !draft && !thread.composerSubmission && (thread.composerText?.trim() || thread.composerAttachments?.length);
  const state = threadRowState(snapshot, thread, clock, childrenRunning);
  const recedes = shouldRecedeSidebarThread({ ...state, selected });
  const multiline = variant === "card" && !draft || variant === "folder" && snapshot.deviceSettings?.sidebarFolderRowsMultiline;
  const pr = !draft && pullRequestBadge(thread.linkedPullRequests ?? [], snapshot.githubPullRequest);
  const issue = !draft && issueBadge(thread.linkedIssues ?? []);
  const working = state.status === "preparing" || state.status === "working";
  const terminals = snapshot.terminalJobs?.[thread.id] ?? 0;
  const canDiscard = draft && !thread.composerSubmission && !thread.worktreeLaunch && !thread.historyModel;
  const provider = multiline ? effectiveModel(snapshot.workspace, project, thread).provider : undefined;
  const pinLabel = t("Unpin thread", "スレッドのピン留めを解除");
  const canRename = !draft && !thread.archived;
  const titleElement = renaming ? <InlineRename original={thread.title} label={t("Thread title", "スレッドのタイトル")}
    testID="sidebar-inline-rename" onCommit={onCommitRename} onCancel={onCancelRename} />
    : <span className="tn-sidebar-thread-title tn-sidebar-ellipsis" title={title}>{title}</span>;
  const quotes = thread.composerAttachments?.filter(item => item.messageQuote).length;
  const pen = (draft || unsent) && <span className="tn-sidebar-unsent" title={unsent ? t("Unsent draft", "未送信の下書き") : undefined}>
    {quotes ? <><Quote size={12} aria-hidden="true" /><span className="text-xs">{quotes}</span></> : <SquarePen size={12} aria-hidden="true" />}
  </span>;
  const pin = !draft && thread.shelf === "pinned" && <IconButton label={pinLabel} disabled={disabled}
    className="tn-sidebar-pin" onClick={() => onOperation("unpin")}><Pin className="tn-sidebar-pin-mark" /><PinOff className="tn-sidebar-unpin-mark" /></IconButton>;
  const terminalLabel = t(`${terminals} running ${terminals === 1 ? "terminal" : "terminals"}`, `実行中のターミナル ${terminals}件`);
  const terminal = terminals > 0 && (onTerminal ? <IconButton label={terminalLabel} onClick={onTerminal} className="tn-sidebar-terminal">
    <Terminal size={14} /></IconButton> : <span title={terminalLabel} className="tn-sidebar-terminal"><Terminal size={14} /></span>);
  const subagentLabel = t(`${childrenRunning} running ${childrenRunning === 1 ? "subagent" : "subagents"}`, `実行中のサブエージェント ${childrenRunning}件`);
  const subagents = childrenRunning > 0 && <span title={subagentLabel} className="tn-sidebar-subagents" aria-label={subagentLabel}>
    <Bot aria-hidden="true" size={14} />{childrenRunning}</span>;
  const issues = issue && <button type="button" className="tn-sidebar-link-badge" onClick={onLinked}
    title={t(`${issue.count} linked ${issue.count === 1 ? "issue" : "issues"}`, `リンク済みの Issue ${issue.count}件`)}
    aria-label={t("Open linked issues", "リンク済みの Issue を開く")} data-testid={`thread-row-issues-${thread.id}`}>
    <CircleDot aria-hidden="true" size={14} />{issue.count > 1 ? `+${issue.count}` : issue.number ?? ""}
  </button>;

  const glyph = variant === "folder" && origin ? originGlyphs[origin.kind] : undefined;
  const OriginGlyph = glyph?.[0];
  const originLabel = origin && !nested ? t(`Started from ${originTitle(origin)}`, `親スレッド：${originTitle(origin)}`) : undefined;
  const originMark = OriginGlyph && <span className="tn-sidebar-origin-mark" role="img" aria-label={t(glyph[1], glyph[2])}>
    <OriginGlyph aria-hidden="true" size={12} />{originLabel && !multiline && <CornerLeftUp aria-hidden="true" size={12} />}</span>;

  function prElement() {
    if (!pr) return null;
    const [Glyph, en, ja] = prGlyphs[pr.state];
    const check = pr.check && checkGlyphs[pr.check];
    const CheckGlyph = check?.[0];
    const label = pr.count === 1 ? `${t("PR", "PR")} #${pr.number ?? ""} · ${t(en, ja)} · ${pr.current.snapshot?.title ?? pr.current.title}`
      : t(`${pr.count} linked pull requests`, `リンク済みのプルリクエスト ${pr.count}件`);
    return <button type="button" className="tn-sidebar-link-badge" data-pr-state={pr.state}
      aria-label={label} title={check ? `${label} · ${t(check[1], check[2])}` : label}
      data-testid={`thread-row-pull-request-${thread.id}`} onClick={event => {
        if (pr.count === 1) onPullRequest(pr.current.reference, event.metaKey || event.ctrlKey);
        else onLinked();
      }}>
      <Glyph size={14} aria-hidden="true" />{pr.count > 1 ? `+${pr.count}` : pr.number ?? ""}
      {CheckGlyph && <CheckGlyph size={13} data-check={pr.check} aria-hidden="true" />}
    </button>;
  }

  function actions() {
    if (thread.archived || renaming) return null;
    if (draft) return canDiscard && <IconButton label={t("Discard draft", "下書きを破棄")} className="tn-sidebar-hover-button"
      disabled={disabled} onClick={() => onOperation("discard")} data-testid={`discard-draft-${thread.id}`}><Trash2 /></IconButton>;
    return <>
      {quoteTarget && <IconButton label={t(`Quote this thread in ${quoteTarget.title}`, `「${quoteTarget.title}」にこのスレッドを引用`)}
        className="tn-sidebar-hover-button tn-sidebar-quote" onClick={quoteTarget.add}><Quote /></IconButton>}
      {shelfActions()}
      {variant === "folder" && <IconButton label={t("Thread menu", "スレッドのメニュー")} className="tn-sidebar-hover-button" aria-haspopup="menu"
        data-testid={`thread-menu-${thread.id}`} onClick={event => {
          event.stopPropagation();
          const { left, bottom } = event.currentTarget.getBoundingClientRect();
          onContextMenu({ x: left, y: bottom, restoreFocus: event.currentTarget });
        }}><Ellipsis /></IconButton>}
    </>;
  }

  function shelfActions() {
    if (variant === "snoozed") return <IconButton label={t("Wake thread now", "今すぐスレッドを起こす")}
      className="tn-sidebar-hover-button" onClick={() => onOperation("wake")} data-testid={`wake-snoozed-thread-${thread.id}`}><AlarmClock /></IconButton>;
    if (variant === "settled") return <IconButton label={t("Un-settle thread", "スレッドの対応済みを解除")}
      className="tn-sidebar-hover-button" onClick={() => onOperation("unsettle")} data-testid={`unsettle-thread-${thread.id}`}><RotateCcw /></IconButton>;
    return <>
      {state.woke && <button type="button" className="tn-sidebar-woke" title={t("Dismiss Woke mark", "再開の通知を閉じる")}
        aria-label={t("Dismiss Woke mark", "再開の通知を閉じる")} onClick={() => onOperation("dismissWoke")}>
        <StatusBadge badge="woke" />
      </button>}
      {variant === "card" && canClearDraft && unsent && <IconButton label={t("Discard unsent draft", "未送信の下書きを破棄")}
        className="tn-sidebar-hover-button tn-sidebar-clear-draft" onClick={() => onOperation("clearDraft")}><X /></IconButton>}
      {variant === "card" && canSnooze && <Menu open={snoozeOpen} onOpenChange={setSnoozeOpen}>
        <Tooltip disabled={snoozeOpen}>
          <TooltipTrigger render={<MenuTrigger render={<button type="button" className="tn-sidebar-icon tn-sidebar-hover-button"
            data-testid={"snooze-thread-" + thread.id} aria-label={t("Snooze thread", "スレッドをスヌーズ")}
            onClick={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()} />} />}>
            <Clock className="size-3" />
          </TooltipTrigger>
          <TooltipPopup>{t("Snooze thread", "スレッドをスヌーズ")}</TooltipPopup>
        </Tooltip>
        <MenuPopup side="bottom" align="end" aria-label={t("Snooze thread", "スレッドをスヌーズ")}>
          {snoozeOpen && snoozeItems().map((item, index, items) => [
            index > 0 && index === items.length - 1 && <MenuSeparator key="divider" />,
            <MenuItem key={index} onClick={event => { event.stopPropagation(); item.choose(); }}>
              {item.label}{item.detail && <MenuItemDetail>{item.detail}</MenuItemDetail>}
            </MenuItem>,
          ])}
        </MenuPopup>
      </Menu>}
      <IconButton side="right" label={t("Settle thread", "スレッドを対応済みにする")} className="tn-sidebar-hover-button tn-sidebar-settle" disabled={disabled}
        data-testid={`settle-thread-${thread.id}`} onClick={() => onOperation("settle")}><Check />
        {variant === "card" && <span>{t("Settle", "対応済みにする")}</span>}</IconButton>
    </>;
  }

  const status = variant === "snoozed" && thread.snoozedUntil !== undefined
    ? <span className="tn-sidebar-status tn-sidebar-snooze-time"><AlarmClock aria-hidden="true" />
      <time dateTime={date(thread.snoozedUntil).toISOString()} data-testid={`snooze-deadline-${thread.id}`}>
        {snoozeDeadline(thread.snoozedUntil, clock)}</time></span>
    : variant !== "settled" && state.badge && !state.woke
      ? <StatusBadge badge={state.badge} since={variant === "card" && working ? state.workingSince : undefined} />
      : !state.woke && <span className="tn-sidebar-relative">{relativeTime(thread.lastActiveAt, clock)}</span>;

  function context(event: MouseEvent) {
    if (renaming || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    onContextMenu({ x: event.clientX, y: event.clientY, restoreFocus: trigger.current ?? undefined });
  }
  function startDrag(event: DragEvent) {
    if (renaming) { event.preventDefault(); return; }
    drag?.start?.(event);
  }
  return <Tooltip disabled={renaming || snoozeOpen || disableTooltip || Boolean(drag?.source)}>
    <TooltipTrigger delay={600} closeDelay={100} render={<div className={`tn-sidebar-thread tn-sidebar-thread-${variant}${draft ? " is-draft" : ""}${selected ? " is-selected" : ""}${recedes ? " is-receded" : ""}${multiline ? " is-multiline" : ""}${drag?.target ? " is-drop-target" : ""}${drag?.source ? " is-dragged" : ""}${nested ? " is-nested" : ""}`}
    data-thread-row={thread.id} data-quote-target={drag?.quote ? "" : undefined} onContextMenu={context} data-actions-visible={snoozeOpen || undefined}
    draggable={!!drag?.start && !renaming}
    onDragStart={startDrag} onDragEnd={drag?.end} onDragOver={drag?.over} onDragLeave={drag?.leave} onDrop={drag?.drop}>
    {!renaming && <button ref={trigger} type="button" className="tn-sidebar-thread-trigger" aria-label={title} aria-current={selected || undefined}
      data-testid={`thread-${thread.id}`} disabled={disabled && !selected} onClick={onSelect}
      onDoubleClick={canRename ? onRename : undefined} onKeyDown={event => {
        if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
          event.preventDefault(); event.stopPropagation(); onContextMenu({ element: event.currentTarget });
        }
      }} />}
    {family && <button type="button" className="tn-sidebar-family-toggle" aria-expanded={!family.collapsed} onClick={family.toggle}
      data-testid={`thread-family-${thread.id}`} aria-label={family.collapsed
        ? t(`Show ${family.count} threads started from ${title}`, `「${title}」の子スレッド${family.count}件を表示`)
        : t(`Hide threads started from ${title}`, `「${title}」の子スレッドを閉じる`)}>
      <ChevronDown className="tn-sidebar-chevron" aria-hidden="true" /></button>}
    <div className="tn-sidebar-thread-content">
      {variant === "card" ? <>
        <div className="tn-sidebar-card-top">{pen}<ProjectIcon project={project} size={16} />{pin}
          <span className="tn-sidebar-project-title tn-sidebar-ellipsis">{projectTitle(project)}</span>
          {!draft && <span className="tn-sidebar-row-status">{status}</span>}
        </div>
        <div className="tn-sidebar-card-title">{titleElement}</div>
      </> : <div className="tn-sidebar-thread-line">
        {variant !== "folder" && <ProjectIcon project={project} size={14} />}{pen}{originMark}{titleElement}{pin}
        {family?.collapsed && <span className="tn-sidebar-family-count">
          {family.dot && <span className="tn-sidebar-dot" data-status={family.dot} aria-hidden="true" />}{family.count}</span>}
        {!multiline && <>{terminal}{issues}</>}
        <div className="tn-sidebar-row-end">
          <span className="tn-sidebar-row-status">{status}</span>
          <div className="tn-sidebar-row-actions">{actions()}</div>
        </div>
      </div>}
      {multiline && <div className="tn-sidebar-thread-details">
        {originLabel ? <span className="tn-sidebar-host tn-sidebar-parent tn-sidebar-ellipsis" title={originLabel} aria-label={originLabel}>
          <CornerLeftUp aria-hidden="true" size={12} /><span className="tn-sidebar-ellipsis">{originTitle(origin!)}</span>
        </span> : <span className="tn-sidebar-host tn-sidebar-ellipsis" title={machine}>
          <MachineIcon aria-hidden="true" size={14} /><span className="tn-sidebar-ellipsis">{machine}</span>
        </span>}{terminal}{subagents}{prElement()}{issues}
        {provider && <span className="tn-sidebar-provider" title={providerName(provider)}><ProviderMark provider={provider} size={13} /></span>}
      </div>}
    </div>
    {variant === "card" && <div className="tn-sidebar-row-actions">{actions()}</div>}
  </div>} />
    <TooltipPopup variant="glass" side="right" align="start" sideOffset={4} className="tn-sidebar-hover-card">
      <SidebarThreadHoverCard row={row} snapshot={snapshot} hostLabel={hostLabel} gitInvoke={gitInvoke} origin={origin} />
    </TooltipPopup>
  </Tooltip>;
}
