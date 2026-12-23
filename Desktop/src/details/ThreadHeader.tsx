import { Archive, ArchiveRestore, Bell, Check, ChevronDown, CircleX, Clock, Copy, Folder, GitBranch,
  GitFork, GitMerge, Globe, Hash, Link, ListTree, PanelBottom, PanelLeft, PanelRight, Pencil, Pin,
  PinOff, Search, Settings, Sparkles, SquareMenu, X } from "lucide-react";
import { useEffect, useRef, useState, type DragEvent, type MouseEvent, type ComponentProps } from "react";
import { Button } from "../ui/button";
import { ChatDialog } from "../chat/ChatDialog";
import type { WorkspaceRequest } from "../commands";
import { isCodexCloud, now } from "../domain";
import { useGitStatus } from "../git/rendererState";
import { t } from "../i18n";
import { canRegenerateTitle, isTitleMessage } from "../threads";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem, WorkspaceBreadcrumbSeparator, WorkspaceBreadcrumbText } from "../ui/WorkspaceBreadcrumb";
import { effectiveShortcutLabel } from "../keys/config";
import type { KeyCommand } from "../keys/contract";
import { useKeyRules, keyboardPlatform } from "../keys/useKeybindings";
import { canSnooze, threadSnoozePresets } from "../remote/threadRows";
import { ProjectIcon, SidebarMenu, restorePopupFocus, type MenuEntry, type MenuItem, type PopupAnchor } from "../sidebar/controls";
import { projectTitle } from "../sidebar/model";
import { SnoozeDialog } from "../sidebar/SnoozeDialog";
import { ThreadDetailsPopover } from "./ThreadDetails";
import { actionError } from "../ui/actionError";
import { canMergeBack, threadRelations, threadRunning } from "./model";
import type { ThreadDetailsProps, ThreadSurface } from "./types";
import "./details.css";

export interface ThreadHeaderProps extends ThreadDetailsProps {
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
  terminalOpen?: boolean;
  rightPanelOpen?: boolean;
  panelControlsMoved?: boolean;
  onToggleTerminal?: () => void;
  onToggleRightPanel?: () => void;
  onFind?: () => void;
  detailsOpen?: boolean;
  onDetailsOpenChange?: (open: boolean) => void;
  inlineDetails?: boolean;
  /** Set while the thread is one of several panes, which its header moves and closes. */
  pane?: { dragStart(event: DragEvent): void; dragEnd(): void; close(): void };
}

const menuEvent = "hvc:open-thread-header-menu";

export function openThreadHeaderMenu(threadID: string) {
  window.dispatchEvent(new CustomEvent(menuEvent, { detail: threadID }));
}

// Project breadcrumb, title menu, and inline rename adapted from T3 Code v0.1.16,
// apps/web/src/components/chat/ChatHeader.tsx (MIT).
export function ThreadHeader(props: ThreadHeaderProps) {
  return <Header key={props.thread.id} {...props} />;
}

function Header(props: ThreadHeaderProps) {
  const { snapshot, project, thread, bridge, sidebarCollapsed, onToggleSidebar, terminalOpen, rightPanelOpen,
    onToggleTerminal, onToggleRightPanel, onOpenSettings, onReportError, onSurface, inlineDetails, pane } = props;
  const [actions, setActions] = useState<{ anchor: PopupAnchor; draft: boolean }>();
  const [surfaces, setSurfaces] = useState<PopupAnchor>();
  const [renaming, setRenaming] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [error, setError] = useState<string>();
  const [archive, setArchive] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [customSnooze, setCustomSnooze] = useState(false);
  const [detailsTrigger, setDetailsTrigger] = useState<HTMLButtonElement | null>(null);
  const titleTrigger = useRef<HTMLButtonElement>(null);
  const projectTrigger = useRef<HTMLButtonElement>(null);
  const detailsVisible = props.detailsOpen ?? detailsOpen;
  const draft = Boolean(thread.isDraft && !thread.archived);
  const preparing = Boolean(thread.worktreeLaunch);
  const state = snapshot.threads[thread.id];
  const working = preparing || threadRunning(state);
  const generatingTitle = !!state?.titleGeneration;
  const regenerateLabel = t("Regenerate thread title", "スレッド名を再生成");
  const canArchive = !working && !thread.sideChats?.some(side => threadRunning(snapshot.threads[side.id]));
  const needsWorktree = Boolean(thread.location && "newWorktree" in thread.location);
  const title = !thread.title || (draft && thread.title === "New thread") ? t("New thread", "新しいスレッド") : thread.title;
  const projectName = projectTitle(project);

  function toggleDetails(open: boolean) {
    if (props.detailsOpen === undefined) setDetailsOpen(open);
    props.onDetailsOpenChange?.(open);
  }

  function report(reason: unknown) {
    const message = actionError(reason);
    if (onReportError && !archive) onReportError(message);
    else setError(message);
  }

  async function perform(run: () => Promise<unknown>) {
    setError(undefined);
    try { await run(); return true; }
    catch (reason) { report(reason); return false; }
  }

  const invoke = (request: WorkspaceRequest) => perform(() => bridge.workspace(request));
  const run = (request: WorkspaceRequest) => () => { void invoke(request); };

  function startRename() {
    setActions(undefined);
    setRenaming(true);
  }

  function finishRename(restoreFocus: boolean) {
    setRenaming(false);
    if (restoreFocus) requestAnimationFrame(() => titleTrigger.current?.focus());
  }

  function archiveThread() {
    if (!canArchive) return;
    if (!thread.archived && snapshot.workspace.confirmThreadArchive) setArchive(true);
    else void invoke({ action: "archive", threadID: thread.id, archived: !thread.archived });
  }

  async function confirmArchive() {
    if (archiving || !canArchive) return;
    setArchiving(true);
    if (await invoke({ action: "archive", threadID: thread.id, archived: true })) setArchive(false);
    setArchiving(false);
  }

  function closeMenu(keyboard = false) {
    if (keyboard) restorePopupFocus(actions?.anchor);
    setActions(undefined);
  }

  function titleMenu(event: MouseEvent<HTMLButtonElement>) {
    if (event.detail > 1) return;
    const { left, bottom } = event.currentTarget.getBoundingClientRect();
    setActions({ anchor: { x: left, y: bottom + 4, source: event.detail === 0 ? "keyboard" : "mouse", restoreFocus: event.currentTarget }, draft: false });
  }

  useEffect(() => {
    function onOpen(event: Event) {
      if ((event as CustomEvent<string>).detail !== thread.id || renaming) return;
      const trigger = draft ? projectTrigger.current : titleTrigger.current;
      if (!trigger || (draft && (project.kind || !onOpenSettings))) return;
      const { left, bottom } = trigger.getBoundingClientRect();
      setActions({ anchor: { x: left, y: bottom + 4, source: "keyboard", restoreFocus: trigger }, draft });
    }
    window.addEventListener(menuEvent, onOpen);
    return () => window.removeEventListener(menuEvent, onOpen);
  }, [thread.id, renaming, draft, project.kind, onOpenSettings]);

  const projectSettings: MenuItem = {
    label: t("Project settings", "プロジェクト設定"), icon: <Settings />, choose: () => onOpenSettings?.("project", project.id),
  };

  return <>
    <header className="hvc-thread-header" data-sidebar-collapsed={Boolean(sidebarCollapsed)} data-pane-grip={pane && ""}
      draggable={pane && !renaming ? true : undefined} onDragEnd={pane?.dragEnd}
      onDragStart={event => { if (event.target === event.currentTarget) pane?.dragStart(event); }}>
      {sidebarCollapsed && onToggleSidebar && <HeaderButton label={t("Show sidebar", "サイドバーを表示")}
        onClick={onToggleSidebar}><PanelLeft size={16} /></HeaderButton>}
      <WorkspaceBreadcrumb className="hvc-thread-breadcrumb flex-1 overflow-clip [overflow-clip-margin:2px]" ariaLabel={t("Thread breadcrumb", "スレッドのパンくずリスト")}
        onContextMenu={event => {
          if (renaming || (draft && (project.kind || !onOpenSettings))) return;
          event.preventDefault();
          setActions({ anchor: { x: event.clientX, y: event.clientY,
            restoreFocus: (draft ? projectTrigger.current : titleTrigger.current) ?? undefined }, draft });
        }}>
        <WorkspaceBreadcrumbItem className="shrink max-w-[48%]">
        <button type="button" ref={projectTrigger} className="hvc-thread-project" disabled={preparing}
          title={t(`New thread in ${projectName}`, `${projectName} で新しいスレッドを作成`)}
          aria-label={t(`New thread in ${projectName}`, `${projectName} で新しいスレッドを作成`)}
          onClick={run({ action: "new", projectID: project.id })}>
          <ProjectIcon project={project} size={14} /><WorkspaceBreadcrumbText className="py-0!">{projectName}</WorkspaceBreadcrumbText>
        </button>
        </WorkspaceBreadcrumbItem>
        <WorkspaceBreadcrumbSeparator/>
        <WorkspaceBreadcrumbItem current className="min-w-10 flex-1 @container/title">
        {renaming ? <TitleEditor title={title} onClose={finishRename} onCommit={next => invoke({ action: "rename", threadID: thread.id, title: next })} />
          : draft ? <h2 className="hvc-thread-title hvc-thread-ellipsis" title={title} dir="auto"><WorkspaceBreadcrumbText>{title}</WorkspaceBreadcrumbText></h2>
          : <button type="button" ref={titleTrigger} className="hvc-thread-title hvc-thread-title-trigger" title={title}
            aria-label={t(`Thread actions for ${title}`, `${title} のスレッド操作`)} aria-haspopup="menu" aria-expanded={Boolean(actions)}
            onClick={titleMenu} onDoubleClick={event => {
              if (!event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey &&
                  !(event.target instanceof Element && event.target.closest(".hvc-thread-title-chevron"))) startRename();
            }}>
            <WorkspaceBreadcrumbText dir="auto">{title}</WorkspaceBreadcrumbText><ChevronDown className="hvc-thread-title-chevron" size={14} />
          </button>}
        {!renaming && !project.detached && canRegenerateTitle(thread) &&
          <HeaderButton label={regenerateLabel} aria-busy={generatingTitle}
            hint={t("Generate a new thread title from the conversation", "会話の内容からスレッド名を付け直す")}
            disabled={generatingTitle || !state?.messages.some(message => isTitleMessage(thread, message))}
            onClick={run({ action: "regenerateTitle", threadID: thread.id })}>
            {generatingTitle ? <Spinner size="sm" /> : <Sparkles size={14} aria-hidden />}
            <span className="hidden @min-[18rem]/title:inline">
              {generatingTitle ? t("Regenerating…", "再生成中…") : regenerateLabel}
            </span>
            <span className="hidden @min-[10rem]/title:inline @min-[18rem]/title:hidden">
              {generatingTitle ? t("Generating…", "生成中…") : t("Regenerate", "再生成")}
            </span>
          </HeaderButton>}
        </WorkspaceBreadcrumbItem>
      </WorkspaceBreadcrumb>
      <div className="hvc-thread-header-tools">
        <HeaderButton ref={setDetailsTrigger} label={t("Toggle thread details panel", "スレッド詳細を開閉")}
          hint={t("Toggle thread details", "スレッドの詳細の切り替え")} command="threadPanel.toggle"
          pressed={detailsVisible} aria-expanded={detailsVisible} aria-haspopup={inlineDetails ? undefined : "dialog"}
          onClick={() => toggleDetails(!detailsVisible)}><SquareMenu size={16} /></HeaderButton>
        {!props.panelControlsMoved && onToggleTerminal && <HeaderButton label={t("Toggle terminal drawer", "ターミナルドロワーを開閉")} command="terminal.toggle"
          disabled={needsWorktree || isCodexCloud(thread)} pressed={Boolean(terminalOpen)} onClick={onToggleTerminal}><PanelBottom size={16} /></HeaderButton>}
        {!props.panelControlsMoved && onToggleRightPanel && <HeaderButton command="rightPanel.toggle"
          label={t("Toggle right panel", "右パネルを開閉")} pressed={Boolean(rightPanelOpen)} onClick={onToggleRightPanel}
          onKeyDown={onSurface ? event => {
            if (event.key !== "ArrowDown") return;
            event.preventDefault();
            event.stopPropagation();
            setSurfaces({ element: event.currentTarget });
          } : undefined}
          onContextMenu={onSurface ? event => {
            event.preventDefault();
            setSurfaces({ x: event.clientX, y: event.clientY, restoreFocus: event.currentTarget });
          } : undefined}><PanelRight size={16} /></HeaderButton>}
        {pane && <HeaderButton label={t("Close this split", "この分割を閉じる")} onClick={pane.close}><X size={16} /></HeaderButton>}
      </div>
    </header>
    {actions && (actions.draft ? <SidebarMenu label={t("Project settings", "プロジェクト設定")} items={[projectSettings]}
      anchor={actions.anchor} close={closeMenu} /> : <ThreadActionsMenu {...props} anchor={actions.anchor} title={title}
      projectSettings={projectSettings} close={closeMenu} startRename={startRename} archiveThread={archiveThread}
      snoozeCustom={() => setCustomSnooze(true)} canArchive={canArchive} working={working} report={report} />)}
    {surfaces && onSurface && <SidebarMenu label={t("Open a surface", "パネルを開く")} anchor={surfaces}
      close={keyboard => { if (keyboard) restorePopupFocus(surfaces); setSurfaces(undefined); }}
      items={surfaceMenu(onSurface, needsWorktree, isCodexCloud(thread), Boolean(thread.linkedIssues?.length || thread.linkedPullRequests?.length))} />}
    {detailsVisible && !inlineDetails && detailsTrigger && <ThreadDetailsPopover {...props} anchor={detailsTrigger}
      close={focus => { toggleDetails(false); if (focus) detailsTrigger.focus(); }} />}
    {archive && <ChatDialog title={t("Archive thread?", "スレッドをアーカイブしますか？")} onClose={() => { if (!archiving) setArchive(false); }}
      actions={<>
        <Button type="button" variant="outline" disabled={archiving} onClick={() => setArchive(false)}>{t("Cancel", "キャンセル")}</Button>
        <Button type="button" disabled={archiving || !canArchive}
          onClick={() => { void confirmArchive(); }}>{t("Archive thread", "スレッドをアーカイブ")}</Button>
      </>}>
      <p>{t(`Move “${title}” to Archived threads?`, `「${title}」をアーカイブ済みスレッドへ移動しますか？`)}</p>
      {error && <p className="hvc-thread-error" role="alert">{error}</p>}
    </ChatDialog>}
    {customSnooze && <SnoozeDialog onClose={() => setCustomSnooze(false)} onSubmit={until => bridge.workspace({ action: "snooze", threadID: thread.id, until })}
      editOptions={() => {
        setCustomSnooze(false);
        if (onOpenSettings) onOpenSettings("threads", undefined, "snooze-options");
        else void bridge.link({ action: "open", url: "hvc://settings/threads" }).catch(report);
      }} />}
    {error && !archive && <div className="hvc-thread-header-error" role="alert"><span>{error}</span>
      <HeaderButton label={t("Dismiss error", "エラーを閉じる")} onClick={() => setError(undefined)}><CircleX size={15} /></HeaderButton>
    </div>}
  </>;
}

export function HeaderButton({ label, hint, command, children, pressed, ...props }: ComponentProps<"button"> & {
  label: string; hint?: string; command?: KeyCommand; pressed?: boolean;
}) {
  const rules = useKeyRules();
  const shortcut = command && effectiveShortcutLabel(command, { platform: keyboardPlatform }, rules);
  return <Tooltip disabled={props.disabled}>
    <TooltipTrigger render={<button type="button" className="hvc-thread-header-button"
      aria-label={label} aria-pressed={pressed} {...props} />}>
      {children}
    </TooltipTrigger>
    <TooltipPopup side="bottom">{hint ?? label}{shortcut && " (" + shortcut + ")"}</TooltipPopup>
  </Tooltip>;
}

function TitleEditor({ title, onCommit, onClose }: { title: string; onCommit: (title: string) => Promise<boolean>; onClose: (restoreFocus: boolean) => void }) {
  const [value, setValue] = useState(title);
  const [pending, setPending] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const submitted = useRef(false);
  useEffect(() => { field.current?.focus(); field.current?.select(); }, []);
  async function commit(restoreFocus: boolean) {
    if (submitted.current) return;
    submitted.current = true;
    const next = value.trim();
    if (next && next !== title) {
      setPending(true);
      if (!await onCommit(next)) {
        setPending(false);
        submitted.current = false;
        if (restoreFocus) field.current?.focus();
        return;
      }
    }
    if (field.current) onClose(restoreFocus && field.current === document.activeElement);
  }
  return <input type="text" className="hvc-thread-title-field" ref={field} value={value} dir="auto"
    aria-label={t("Rename thread", "スレッド名を変更")} aria-busy={pending} readOnly={pending} spellCheck={false} maxLength={512}
    onChange={event => setValue(event.target.value)} onBlur={() => { void commit(false); }} onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key !== "Enter" && event.key !== "Escape") return;
      event.stopPropagation();
      event.preventDefault();
      if (event.key === "Enter") void commit(true);
      else if (!submitted.current) { submitted.current = true; onClose(true); }
    }} />;
}

function surfaceMenu(open: (surface: ThreadSurface) => void, needsWorktree: boolean, cloud: boolean, hasLinks: boolean): MenuItem[] {
  return [
    { label: t("Browser", "ブラウザー"), icon: <Globe />, choose: () => open("browser") },
    { label: t("Files", "ファイル"), icon: <Folder />, disabled: cloud, choose: () => open("files") },
    { label: t("Changes", "変更"), icon: <GitBranch />, disabled: cloud || needsWorktree, choose: () => open("changes") },
    { label: t("Linked items", "リンクされた項目"), icon: <ListTree />, disabled: !hasLinks, choose: () => open("linkedItems") },
  ];
}

function ThreadActionsMenu({ snapshot, project, thread, bridge, onFind, onOpenSettings, anchor, title,
  projectSettings, close, startRename, archiveThread, snoozeCustom, canArchive, working, report }: ThreadHeaderProps & {
    anchor: PopupAnchor; title: string; projectSettings: MenuItem; close: (keyboard?: boolean) => void;
    startRename: () => void; archiveThread: () => void; snoozeCustom: () => void; canArchive: boolean; working: boolean;
    report: (reason: unknown) => void;
  }) {
  const threadID = thread.id;
  const { value: git } = useGitStatus({ threadID, invoke: bridge.git });
  const branch = !isCodexCloud(thread) && !project.kind && (thread.location && "newWorktree" in thread.location
    ? Boolean(thread.location.newWorktree.base) : !git || Boolean(git.branch));
  const send = (request: WorkspaceRequest) => { void bridge.workspace(request).catch(report); };
  const invoke = (request: WorkspaceRequest) => () => send(request);
  const row = (operation: "pin" | "unpin" | "settle" | "unsettle" | "wake") => invoke({ action: "row", threadID, operation });
  const copy = (field: "path" | "branch" | "id") => () => {
    void bridge.link({ action: "copyThreadField", threadID, field }).catch(report);
  };
  const { parent, forks } = threadRelations(snapshot, thread);
  const clock = now();
  const items: MenuEntry[] = [];
  if (onFind) items.push({ label: t("Find in thread", "スレッド内を検索"), icon: <Search />, choose: onFind });
  if (parent || forks.length) items.push({ label: t("Lineage", "派生元"), icon: <GitFork />, items: [
    ...(parent ? [
      { label: t(`Open parent: ${parent.title}`, `親スレッドを開く：${parent.title}`), disabled: parent.archived,
        icon: <GitFork />, choose: invoke({ action: "select", threadID: parent.id }) },
      { label: t(`Merge back to ${parent.title}`, `${parent.title} にマージバック`), disabled: !canMergeBack(snapshot, thread, parent),
        icon: <GitMerge />, choose: invoke({ action: "mergeBack", threadID }) },
    ] : []),
    ...forks.map(fork => ({ label: fork.title, icon: <GitFork />, disabled: fork.archived, choose: invoke({ action: "select", threadID: fork.id }) })),
  ] });
  if (!thread.archived) {
    const pinned = thread.shelf === "pinned";
    const settled = thread.shelf === "settled";
    items.push(
      { label: pinned ? t("Unpin thread", "ピン留めを解除") : t("Pin thread", "スレッドをピン留め"),
        icon: pinned ? <PinOff /> : <Pin />, disabled: working, choose: row(pinned ? "unpin" : "pin") },
      { label: settled ? t("Un-settle thread", "スレッドの対応済みを解除") : t("Settle thread", "スレッドを対応済みにする"),
        icon: <Check />, disabled: working, choose: row(settled ? "unsettle" : "settle") },
    );
    if ((thread.snoozedUntil ?? 0) > clock) items.push({ label: t("Wake thread", "スヌーズを解除"), icon: <Bell />, choose: row("wake") });
    else items.push({ label: t("Snooze", "スヌーズ"), icon: <Clock />, disabled: !canSnooze(snapshot, threadID, clock), items: [
      ...threadSnoozePresets(snapshot.workspace, clock).map(preset => ({ label: preset.label, detail: preset.detail,
        choose: () => {
          const current = threadSnoozePresets(snapshot.workspace, now()).find(item => item.id === preset.id);
          if (current) send({ action: "snooze", threadID, until: current.deadline });
          else report(t("That snooze time has passed. Choose another time.", "スヌーズする時刻が過ぎました。別の時刻を選んでください。"));
        } })),
      { label: t("Custom…", "カスタム…"), icon: <Clock />, choose: snoozeCustom },
    ] });
  }
  if (items.length) items.push("separator");
  items.push({ label: t("Rename thread", "スレッド名を変更"), icon: <Pencil />, choose: startRename });
  if (project.kind) items.push({ label: t("Turn into project", "プロジェクトに変換"), icon: <Folder />,
    disabled: working, choose: invoke({ action: "convert", threadID }) });
  items.push("separator", { label: t("Copy", "コピー"), icon: <Copy />, items: [
    { label: t("Path", "パス"), icon: <Folder />, disabled: isCodexCloud(thread), choose: copy("path") },
    ...(branch ? [{ label: t("Branch", "ブランチ"), icon: <GitBranch />, choose: copy("branch") }] : []),
    { label: t("Thread", "スレッド"), icon: <Link />, choose: () => { void bridge.link({ action: "copyThread", threadID }).catch(report); } },
    { label: t("Thread ID", "スレッド ID"), icon: <Hash />, choose: copy("id") },
  ] });
  if (!project.kind && onOpenSettings) items.push(projectSettings);
  items.push("separator", {
    label: thread.archived ? t("Restore Thread", "スレッドを復元") : t("Archive thread", "スレッドをアーカイブ"),
    icon: thread.archived ? <ArchiveRestore /> : <Archive />, disabled: !canArchive, choose: archiveThread,
  });
  return <SidebarMenu label={t(`Thread actions for ${title}`, `${title} のスレッド操作`)} items={items} anchor={anchor} close={close} />;
}
