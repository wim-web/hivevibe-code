import { AlarmClock, Archive, ArrowLeft, ArrowRight, ArrowUpDown, Camera, ChartNoAxesColumn, Check, ChevronDown, Copy,
  CornerLeftUp, Ellipsis, FolderPlus, Layers, ListFilter, PanelLeftClose, Pencil, Pin, PinOff, Plus, RotateCcw,
  Settings, SquarePen, Timer, Trash2, Ungroup, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent, type ReactNode } from "react";
import { appendAttachments, prepareAttachment } from "../chat/attachments";
import { useQuoteDrag, useQuoteDrop, useThreadQuote } from "../chat/MessageQuote";
import { maxAttachmentCount, type ChatRequest } from "../chat/contract";
import type { WorkspaceInvoke, WorkspaceRequest } from "../commands";
import { isCodexCloud, locate, now, selected, workingDirectory, type ComposerAttachment, type Project, type Snapshot } from "../domain";
import type { GitInvoke } from "../git/contract";
import { t } from "../i18n";
import { effectiveShortcutLabel } from "../keys/config";
import { isMacPlatform } from "../keys/matching";
import type { KeyCommand } from "../keys/contract";
import { useKeyRules } from "../keys/useKeybindings";
import { canSnoozeConversation, threadSnoozePresets } from "../remote/threadRows";
import type { SettingsInvoke, SettingsPage } from "../settings/contract";
import { paneDragType } from "../panes";
import { canQuoteThread, canReceiveQuote, type Row } from "../threads";
import { projectKey } from "../workspace/project-order";
import { openThreadGroups, threadGroups } from "../workspace/thread-tree";
import { IconButton, ProjectIcon, restorePopupFocus, SidebarMenu, type MenuEntry, type MenuItem, type PopupAnchor } from "./controls";
import { activeProjectGroup, folderDot, groupContains, nodeRows, projectTitle, readSidebarSettledExpanded, runningSubagents,
  saveSidebarSettledExpanded, sidebarLayout, startSidebarThread, threadRowState, visibleSidebarRows,
  type Folder, type Section, type ThreadNode, type ThreadSection } from "./model";
import { ProjectFilter } from "./ProjectFilter";
import { ProjectOrderEditor } from "./ProjectOrderEditor";
import { SnoozeDialog } from "./SnoozeDialog";
import { InlineRename, ThreadRow, type RowOperation, type RowVariant } from "./ThreadRow";
import { folderRowStyle } from "./FolderRow";
import { Button } from "../ui/button";
import { ChatDialog } from "../chat/ChatDialog";
import "./sidebar.css";

export { adjacentSidebarRow, projectTitle, readSidebarSettledExpanded, sidebarProjects, startSidebarThread, visibleSidebarRows } from "./model";

import brandIcon from "../../../Remote/public/icon-180.png";

export interface SidebarProps {
  appName: string;
  snapshot: Snapshot;
  invoke: WorkspaceInvoke;
  openSettings: (page?: SettingsPage, projectID?: string, anchor?: string) => void;
  addProject: () => void;
  openLinkedItems: (threadID: string) => void;
  commandPalette: (mode?: "newThread" | "scratch") => void;
  toggleSidebar: () => void;
  startCapture?: () => void;
  platform?: string;
  accountRings?: ReactNode;
  settingsInvoke?: SettingsInvoke;
  gitInvoke?: GitInvoke;
  chatInvoke?: (request: ChatRequest) => Promise<unknown>;
  openTerminal?: (threadID: string) => void;
  openPullRequest?: (threadID: string, url: string) => void;
  browserBack?: () => void;
  browserForward?: () => void;
  canGoBack?: boolean;
  canGoForward?: boolean;
  onProjectDrop?: (files: File[]) => void | Promise<unknown>;
  onThreadDrop?: (threadID: string, files: File[]) => void | Promise<unknown>;
  /** Reports the thread being dragged, which the window can open in a split, and then the end of the drag. */
  onThreadDrag?: (threadID?: string) => void;
  update?: ReactNode;
  hostLabel?: string;
  blocked?: boolean;
  toggleScheduledTasks: () => void;
  closeScheduledTasks?: () => void;
  stage?: { artwork?: string; label?: string };
}

type DragShelf = "active" | "pinned";
type Drop = { shelf: DragShelf; targetID?: string; first?: boolean };
type OpenMenu = { anchor: PopupAnchor; label: string; items: MenuEntry[] };
const dragType = "application/x-hvc-sidebar-thread";
const filesIn = (transfer: DataTransfer) => Array.from(transfer.types).includes("Files");
const directoriesIn = (transfer: DataTransfer) => {
  const items = Array.from(transfer.items);
  return items.length > 0 && items.every(item => item.kind === "file" && item.webkitGetAsEntry?.()?.isDirectory);
};
const lastProjectActivity = (project: Project) => project.conversations.reduce(
  (latest, conversation) => Math.max(latest, conversation.lastActiveAt ?? -Infinity), project.createdAt ?? -Infinity,
);

export function Sidebar(props: SidebarProps) {
  const { appName, snapshot, invoke, openSettings, addProject, openLinkedItems, commandPalette,
    toggleSidebar, platform = "darwin", accountRings, settingsInvoke, gitInvoke, chatInvoke, openTerminal,
    openPullRequest, browserBack, browserForward, canGoBack, canGoForward, onProjectDrop, onThreadDrop, onThreadDrag, update,
    hostLabel, blocked, toggleScheduledTasks, closeScheduledTasks, stage } = props;
  const { workspace, deviceSettings } = snapshot;
  const keyRules = useKeyRules();
  const mac = platform === "darwin" || isMacPlatform(platform);
  const shortcutPlatform = mac ? "Mac" : platform;
  const { project: selectedProject, thread: selectedThread } = selected(workspace);
  const [clock, setClock] = useState(now);
  const [settledExpanded, setSettledExpanded] = useState(readSidebarSettledExpanded);
  const [filterAnchor, setFilterAnchor] = useState<PopupAnchor>();
  const [orderButton, setOrderButton] = useState<HTMLButtonElement>();
  const closeFilter = useRef<() => void>(undefined);
  const [menu, setMenu] = useState<OpenMenu>();
  const [renaming, setRenaming] = useState<string>();
  const [customSnooze, setCustomSnooze] = useState<Row>();
  const [archiveConfirm, setArchiveConfirm] = useState<Row>();
  const [error, setError] = useState<string>();
  const [dragged, setDragged] = useState<string>();
  const [reordering, setReordering] = useState(false);
  const dragOrigin = useRef<string>(undefined);
  const [drop, setDrop] = useState<Drop>();
  // In project folders a dragged thread changes groups. It stays in its folder, named by its project key.
  const [moving, setMoving] = useState<{ threadID: string; folder: string }>();
  const movingOrigin = useRef<typeof moving>(undefined);
  const [groupDrop, setGroupDrop] = useState<string>();
  const [renamingGroup, setRenamingGroup] = useState<string>();
  const [attachmentTarget, setAttachmentTarget] = useState<string>();
  const [folderDrop, setFolderDrop] = useState(false);
  const quoteDrop = useQuoteDrop(blocked);
  const quoteThread = useThreadQuote();
  const quoteDrag = useQuoteDrag();
  const newQuote = quoteDrop(null);
  const quoting = !!newQuote;
  const list = useRef<HTMLDivElement>(null);
  const previousSelected = useRef<string>(undefined);
  const latest = useRef(snapshot);
  latest.current = snapshot;
  const rows = useMemo(() => sidebarLayout(snapshot, { clock, settledExpanded }), [snapshot, clock, settledExpanded]);
  const children = useMemo(() => runningSubagents(snapshot), [workspace, snapshot.threads]);
  const scopeKey = rows.scoped.map(p => p.id).join("/");
  const grouped = deviceSettings?.groupThreadsByProject;
  const activeGroup = activeProjectGroup(workspace, rows.projects);
  const snoozedExpanded = workspace.snoozedShelfExpanded === true;
  const undoCount = snapshot.snoozeUndoCount ?? 0;

  useEffect(() => {
    const interval = setInterval(() => setClock(now()), 15_000);
    return () => clearInterval(interval);
  }, []);
  useEffect(() => {
    const deadline = rows.snoozed[0]?.thread.snoozedUntil;
    if (deadline === undefined) return;
    const delay = (deadline - now()) * 1000;
    const timer = setTimeout(() => setClock(now()), Math.max(0, Math.min(2_147_483_647, delay + 15)));
    return () => clearTimeout(timer);
  }, [rows.snoozed[0]?.thread.snoozedUntil]);
  useEffect(() => {
    if (!error) return;
    const timer = setTimeout(() => setError(undefined), 7_000);
    return () => clearTimeout(timer);
  }, [error]);
  useEffect(() => {
    clearDrag();
  }, [grouped, scopeKey, quoting]);
  useEffect(() => {
    if (orderButton) { previousSelected.current = undefined; return; }
    if (selectedThread?.id === previousSelected.current) return;
    previousSelected.current = selectedThread?.id;
    const row = list.current?.querySelector(`[data-thread-row="${selectedThread?.id ?? ""}"]`);
    const project = selectedProject && list.current?.querySelector(`[data-project-row="${selectedProject.id}"]`);
    (row ?? project)?.scrollIntoView?.({ block: "nearest" });
  }, [selectedProject, selectedThread?.id, orderButton]);

  function report(cause: unknown) { setError(cause instanceof Error ? cause.message : String(cause)); }
  function perform(request: WorkspaceRequest) { void invoke(request).catch(report); }
  function run(action: () => unknown | Promise<unknown>) { void Promise.resolve().then(action).catch(report); }
  function selectThread(id: string) { perform({ action: "select", threadID: id }); }
  function shortcutHint(label: string, command: KeyCommand) {
    const shortcut = effectiveShortcutLabel(command, { platform: shortcutPlatform }, keyRules);
    return shortcut ? `${label} (${shortcut})` : label;
  }
  function openHome() {
    const recent = rows.projects.filter(project => !project.kind).reduce<Project | undefined>((found, project) =>
      !found || lastProjectActivity(project) > lastProjectActivity(found) ? project : found, undefined);
    if (recent) startIn(recent);
    else perform({ action: "home" });
  }
  function startIn(project: Project) { perform({ action: "new", projectID: project.kind ? null : project.id }); }
  function closeMenu(keyboard?: boolean) {
    setMenu(undefined);
    if (keyboard) restorePopupFocus(menu?.anchor);
  }
  function selectAndOpen(id: string, action: () => void) {
    if (blocked && selectedThread?.id !== id) return;
    run(async () => {
      await invoke({ action: "select", threadID: id });
      action();
    });
  }
  function popupAt(event: MouseEvent<HTMLElement>): PopupAnchor {
    event.preventDefault();
    event.stopPropagation();
    const trigger = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget
      : event.currentTarget.querySelector<HTMLButtonElement>("button");
    return { x: event.clientX, y: event.clientY, restoreFocus: trigger ?? undefined };
  }
  function rowOperation(threadID: string, operation: RowOperation) {
    if (operation === "clearDraft") {
      if (chatInvoke) run(() => chatInvoke({ action: "draft", threadID, text: "", attachments: [] }));
    } else if (operation === "discard") perform({ action: "discard", threadID });
    else perform({ action: "row", threadID, operation });
  }
  function rowBusy({ thread }: Row) {
    const running = (id: string) => ["running", "starting", "stopping"].includes(snapshot.threads[id]?.phase ?? "idle");
    return Boolean(thread.worktreeLaunch || running(thread.id) || thread.sideChats?.some(side => running(side.id)));
  }

  async function snooze(row: Row, until: number) {
    const before = latest.current;
    await invoke({ action: "snooze", threadID: row.thread.id, until });
    setClock(now());
    if (selected(before.workspace).thread?.id !== row.thread.id || rowBusy(row)) return;
    const selection = selected(latest.current.workspace).thread?.id;
    if (selection !== row.thread.id) return;
    const active = visibleSidebarRows(before, { settledExpanded: false }).filter(item =>
      !item.thread.isDraft && item.thread.shelf !== "settled" && (item.thread.snoozedUntil ?? -Infinity) <= now());
    const index = active.findIndex(item => item.thread.id === row.thread.id);
    const next = active[index + 1] ?? active.find(item => item.thread.id !== row.thread.id);
    if (next) perform({ action: "select", threadID: next.thread.id });
    else perform({ action: "new", projectID: row.project.kind ? null : row.project.id });
  }
  function snoozeItems(row: Row) {
    const shown = threadSnoozePresets(workspace, now());
    return [...shown.map(preset => ({ label: preset.label, detail: preset.detail, choose: () => run(async () => {
      const current = threadSnoozePresets(latest.current.workspace, now()).find(item => item.id === preset.id);
      if (!current) throw new Error(t("That snooze time has passed. Choose another time.", "スヌーズする時刻が過ぎました。別の時刻を選んでください。"));
      await snooze(row, current.deadline);
    }) })), { label: t("Custom…", "カスタム…"), icon: <AlarmClock />, choose: () => setCustomSnooze(row) }];
  }
  function copyMenu({ project, thread }: Row): MenuItem {
    const path = isCodexCloud(thread) ? undefined : workingDirectory(project, thread);
    const base = thread.location && "newWorktree" in thread.location ? thread.location.newWorktree.base : undefined;
    const items: MenuItem[] = [];
    if (path) items.push({ label: t("Path", "パス"), choose: () => perform({ action: "copy", text: path }) });
    if (base || (path && gitInvoke && !project.kind && (!thread.isDraft || thread.location && "worktree" in thread.location))) {
      items.push({ label: t("Branch", "ブランチ"), choose: () => run(async () => {
        const status = !base ? await gitInvoke?.({ action: "status", threadID: thread.id }) : undefined;
        const branch = base?.replace(/^(?:refs\/(?:heads|remotes)\/)/, "") || (status?.action === "status" ? status.status.branch : undefined);
        if (!branch) throw new Error(t("This thread’s checkout has no current branch.", "このスレッドのチェックアウトに現在のブランチがありません。"));
        await invoke({ action: "copy", text: branch });
      }) });
    }
    if (!thread.isDraft) items.push(
      { label: t("Thread", "スレッド"), choose: () => perform({ action: "link", threadID: thread.id }) },
      { label: t("Thread ID", "スレッド ID"), choose: () => perform({ action: "copy", text: thread.id }) },
    );
    return { label: t("Copy", "コピー"), icon: <Copy />, disabled: !items.length, items };
  }
  function treeItems({ thread, project }: Row): MenuEntry[] {
    const items: MenuEntry[] = [];
    const current = threadGroups(workspace, project).find(group => group.id === thread.threadGroupID);
    if (grouped) {
      items.push({ label: t("Add to group", "グループに追加"), icon: <Layers />, items: [
        ...openThreadGroups(workspace, project).filter(group => group !== current).map(group => ({ label: group.name, icon: <Layers />,
          choose: () => perform({ action: "moveToThreadGroup", threadID: thread.id, groupID: group.id }) })),
        { label: t("New group…", "新しいグループ…"), icon: <Plus />, choose: () => run(async () => {
          const result = await invoke({ action: "createThreadGroup", threadID: thread.id, name: t("New group", "新しいグループ") });
          if (result.type === "done") setRenamingGroup(result.groupID);
        }) },
      ] });
      if (current) items.push({ label: t("Remove from group", "グループから外す"), icon: <X />,
        choose: () => perform({ action: "moveToThreadGroup", threadID: thread.id, groupID: null }) });
    }
    if (rows.startedFrom(thread)) items.push({ icon: <CornerLeftUp />,
      label: thread.separateFromParent ? t("Put back under parent thread", "親スレッドの下に戻す") : t("Separate from parent thread", "親スレッドから切り離す"),
      choose: () => perform({ action: "threadTree", threadID: thread.id, operation: thread.separateFromParent ? "attach" : "detach" }) });
    return items.length ? [...items, "separator"] : items;
  }
  function threadItems(row: Row): MenuEntry[] {
    const { thread, project } = row;
    const op = (operation: RowOperation) => () => rowOperation(thread.id, operation);
    const settings: MenuEntry[] = project.kind ? [] : [{ label: t("Project settings", "プロジェクト設定"), icon: <Settings />,
      choose: () => openSettings("project", project.id) }];
    if (thread.isDraft && !thread.archived) return [copyMenu(row), ...settings, "separator", {
      label: t("Discard draft", "下書きを破棄"), icon: <Trash2 />, danger: true, choose: op("discard"),
      disabled: blocked || Boolean(thread.worktreeLaunch || thread.composerSubmission || thread.historyModel),
    }];
    const pinned = thread.shelf === "pinned";
    const settled = thread.shelf === "settled";
    const snoozed = (thread.snoozedUntil ?? -Infinity) > clock;
    const items: MenuEntry[] = [];
    if (!thread.archived) items.push(
      { label: pinned ? t("Unpin thread", "スレッドのピン留めを解除") : t("Pin thread", "スレッドをピン留め"),
        icon: pinned ? <PinOff /> : <Pin />, choose: () => perform({ action: "row", threadID: thread.id, operation: pinned ? "unpin" : "pin" }) },
      { label: settled ? t("Un-settle thread", "スレッドの対応済みを解除") : t("Settle thread", "スレッドを対応済みにする"),
        icon: settled ? <RotateCcw /> : <Check />, choose: op(settled ? "unsettle" : "settle") },
      snoozed ? { label: t("Wake thread", "スレッドを起こす"), icon: <AlarmClock />, choose: op("wake") }
        : { label: t("Snooze", "スヌーズ"), icon: <AlarmClock />, items: snoozeItems(row),
          disabled: !canSnoozeConversation(thread, snapshot.threads[thread.id], selectedThread?.id === thread.id, clock) },
      "separator", ...treeItems(row),
    );
    items.push({ label: t("Rename thread", "スレッド名を変更"), icon: <Pencil />, choose: () => setRenaming(thread.id) });
    if (project.kind) items.push({ label: t("Turn into project", "プロジェクトに変換"), icon: <FolderPlus />,
      choose: () => perform({ action: "convert", threadID: thread.id }), disabled: Boolean(blocked) });
    else items.push({ label: project.inSidebarScope ? t("Show all projects", "すべてのプロジェクトを表示")
      : t(`Filter by ${project.title}`, `${project.title}で絞り込む`), icon: <ListFilter />,
      choose: () => perform({ action: "scope", projectIDs: project.inSidebarScope ? [] : [project.id] }) });
    items.push("separator", copyMenu(row), ...settings, "separator", {
      label: thread.archived ? t("Restore thread", "スレッドを復元") : t("Archive thread", "スレッドをアーカイブ"),
      icon: thread.archived ? <RotateCcw /> : <Archive />, disabled: blocked || rowBusy(row), choose: () => {
        if (!thread.archived && workspace.confirmThreadArchive) setArchiveConfirm(row);
        else perform({ action: "archive", threadID: thread.id, archived: !thread.archived });
      },
    });
    return items;
  }
  function projectMenu(project: Project, anchor: PopupAnchor) {
    const items: MenuEntry[] = [{ label: t("New thread", "新しいスレッド"), icon: <SquarePen />, disabled: blocked, choose: () => startIn(project) }];
    if (!project.kind) items.push({ label: t("Copy path", "パスをコピー"), icon: <Copy />,
      choose: () => perform({ action: "copy", text: project.path }) });
    items.push({ label: project.pinned ? t("Unpin project", "プロジェクトのピン留めを解除") : t("Pin project", "プロジェクトをピン留め"),
      icon: project.pinned ? <PinOff /> : <Pin />, choose: () => perform({ action: "project", projectID: project.id, operation: project.pinned ? "unpin" : "pin" }) });
    if (!project.kind) items.push({ label: t("Project settings", "プロジェクト設定"), icon: <Settings />, choose: () => openSettings("project", project.id) });
    setMenu({ label: projectTitle(project), anchor, items });
  }

  function clearDrag() {
    dragOrigin.current = undefined;
    movingOrigin.current = undefined;
    setDragged(undefined); setReordering(false); setDrop(undefined); setAttachmentTarget(undefined); setFolderDrop(false);
    setMoving(undefined); setGroupDrop(undefined);
  }
  function finishDrop(target: Drop) {
    const id = dragOrigin.current;
    clearDrag();
    if (!id || id === target.targetID) return;
    const order = target.shelf === "pinned" ? rows.pinned : rows.active;
    if (target.first && order[0]?.thread.id === id) return;
    perform({ action: "move", threadID: id, shelf: target.shelf,
      ...(target.first ? { position: "first" } : target.targetID ? { targetID: target.targetID } : {}),
    });
  }
  function boundary(shelf: DragShelf, first: boolean, label?: string) {
    if (!reordering) return null;
    const target = { shelf, first };
    const current = drop?.shelf === shelf && drop?.first === first;
    return <div className={`hvc-sidebar-drop-boundary${label ? " has-label" : ""}${current ? " is-target" : ""}`}
      data-testid={`sidebar-${shelf}-${first ? "first" : "last"}-drop`} onDragOver={event => {
        event.preventDefault(); event.stopPropagation(); setDrop(target); event.dataTransfer.dropEffect = "move";
      }} onDrop={event => { event.preventDefault(); event.stopPropagation(); finishDrop(target); }}>
      {label && <><span>{label}</span><span className="hvc-sidebar-boundary-line" /></>}
    </div>;
  }
  async function attachFiles(threadID: string, files: File[]) {
    if (onThreadDrop) { await onThreadDrop(threadID, files); return; }
    if (!chatInvoke) return;
    const accepted: ComposerAttachment[] = [];
    let failure: unknown;
    for (const file of files.slice(0, maxAttachmentCount)) {
      try { accepted.push(await prepareAttachment(file, latest.current.threads[threadID]?.supportsImages !== false)); }
      catch (error) { failure = error; }
    }
    if (failure) report(failure);
    if (!accepted.length) return;
    const { project, thread } = locate(latest.current.workspace, threadID);
    if (project.detached || thread.archived || thread.importedPiSessionID || thread.worktreeLaunch || thread.composerSubmission) {
      throw new Error(t("This thread can no longer accept attachments.", "このスレッドには添付できなくなりました。"));
    }
    const attachments = appendAttachments(thread.composerAttachments ?? [], accepted);
    await chatInvoke({ action: "draft", threadID, text: thread.composerText ?? "", attachments });
    if (selected(latest.current.workspace).thread?.id !== threadID) await invoke({ action: "select", threadID });
  }
  function dropOnRail(event: DragEvent) {
    if (!filesIn(event.dataTransfer) || !directoriesIn(event.dataTransfer)) return;
    event.preventDefault();
    if (!onProjectDrop || blocked) return;
    const files = Array.from(event.dataTransfer.files);
    clearDrag();
    if (files.length) run(() => onProjectDrop(files));
  }

  function threadRow(row: Row, variant: RowVariant, place: { nested?: boolean; node?: ThreadNode } = {}) {
    const id = row.thread.id;
    const current = selectedThread?.id === id;
    const movable = (!grouped || variant === "folder") && !blocked && !row.thread.isDraft && !row.thread.archived && !row.thread.worktreeLaunch;
    const shelf = movable && variant === "card" ? row.thread.shelf === "pinned" ? "pinned" : "active" : undefined;
    const canDropFile = !row.thread.archived && !row.thread.importedPiSessionID && !row.thread.worktreeLaunch
      && !row.thread.composerSubmission && (!blocked || current) && Boolean(onThreadDrop || chatInvoke);
    const dragTarget = drop?.targetID === id || attachmentTarget === id;
    const quote = quoteDrop(row.thread);
    const quoteTarget = quoteThread && !blocked && !closeScheduledTasks && selectedThread && canQuoteThread(row.thread)
      && canReceiveQuote(selectedThread, id)
      ? { title: selectedThread.title, add: () => quoteThread(id, selectedThread.id) } : undefined;
    const opens = !!onThreadDrag && !blocked;
    const quotable = !!quoteTarget || opens && canQuoteThread(row.thread);
    return <ThreadRow key={id} row={row} snapshot={snapshot} selected={current} variant={variant} clock={clock}
      quoteTarget={quoteTarget} origin={rows.rowOrigin(row.thread)} nested={place.nested}
      family={place.node?.children.length ? { count: place.node.children.length, collapsed: place.node.collapsed,
        dot: statusOf(place.node.children),
        toggle: () => perform({ action: "threadTree", threadID: id, operation: place.node!.collapsed ? "expand" : "collapse" }) } : undefined}
      childrenRunning={children.get(id) ?? 0} hostLabel={hostLabel} renaming={renaming === id}
      disabled={blocked} disableTooltip={Boolean(quote || menu || filterAnchor || customSnooze || archiveConfirm)} canClearDraft={Boolean(chatInvoke)}
      canSnooze={canSnoozeConversation(row.thread, snapshot.threads[id], current, clock)} onSelect={() => selectThread(id)}
      onRename={() => setRenaming(id)} onCancelRename={() => setRenaming(undefined)} onCommitRename={title => {
        setRenaming(undefined);
        if (!title) report(new Error(t("Thread title cannot be empty", "スレッドのタイトルは空にできません")));
        else if (title !== row.thread.title) perform({ action: "rename", threadID: id, title });
      }} onOperation={operation => rowOperation(id, operation)}
      onContextMenu={anchor => setMenu({ anchor, label: row.title, items: threadItems(row) })}
      snoozeItems={() => snoozeItems(row)} gitInvoke={gitInvoke}
      onTerminal={openTerminal ? () => selectAndOpen(id, () => openTerminal(id)) : undefined}
      onPullRequest={(url, external) => {
        if (external || deviceSettings?.pullRequestLinksOpenInApp === false) perform({ action: "external", url });
        else selectAndOpen(id, () => openPullRequest ? openPullRequest(id, url) : openLinkedItems(id));
      }} onLinked={() => selectAndOpen(id, () => openLinkedItems(id))}
      drag={{ target: dragTarget, source: dragged === id, quote: !!quote,
        start: movable || quotable || opens ? event => {
          event.dataTransfer.effectAllowed = !quotable ? "move" : movable || opens ? "copyMove" : "copy";
          if (movable) {
            event.dataTransfer.setData(dragType, id);
            if (variant === "folder") setMoving(movingOrigin.current = { threadID: id, folder: projectKey(row.project) });
            else {
              dragOrigin.current = id;
              setReordering(true);
            }
          }
          if (quotable) quoteDrag?.start(event, { threadID: id });
          if (opens) {
            event.dataTransfer.setData(paneDragType, id);
            onThreadDrag?.(id);
          }
          setDragged(id);
        } : undefined,
        end: () => {
          clearDrag();
          quoteDrag?.end();
          onThreadDrag?.();
        },
        over: event => {
          if (quote) {
            quote.onDragOver(event);
            setAttachmentTarget(id);
          } else if (dragOrigin.current && shelf) {
            event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = "move";
            setDrop({ shelf, targetID: id });
          } else if (canDropFile && filesIn(event.dataTransfer) && !directoriesIn(event.dataTransfer)) {
            event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = "copy";
            setAttachmentTarget(id); setFolderDrop(false);
          }
        },
        leave: event => {
          if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
          if (drop?.targetID === id) setDrop(undefined);
          if (attachmentTarget === id) setAttachmentTarget(undefined);
        },
        drop: event => {
          if (quote) {
            clearDrag();
            quote.onDrop(event);
          } else if (dragOrigin.current && shelf) {
            event.preventDefault(); event.stopPropagation(); finishDrop({ shelf, targetID: id });
          } else if (canDropFile && filesIn(event.dataTransfer) && !directoriesIn(event.dataTransfer)) {
            event.preventDefault(); event.stopPropagation();
            const files = Array.from(event.dataTransfer.files);
            clearDrag();
            if (files.length) run(() => attachFiles(id, files));
          }
        },
      }} />;
  }
  function statusOf(hidden: Row[]) {
    return folderDot(hidden.map(({ thread }) => threadRowState(snapshot, thread, clock, children.get(thread.id))));
  }
  function dot(hidden: Row[]) {
    const status = statusOf(hidden);
    return status && <span className="hvc-sidebar-dot" data-status={status} aria-hidden="true" />;
  }
  function projectSettingsButton(project: Project) {
    if (project.kind) return null;
    const title = projectTitle(project);
    return <IconButton className="hvc-sidebar-folder-settings" label={t(`Project settings for ${title}`, `${title} のプロジェクト設定`)}
      onClick={() => openSettings("project", project.id)}><Settings /></IconButton>;
  }
  function groupMenu(group: NonNullable<ThreadSection["group"]>, anchor: PopupAnchor) {
    setMenu({ label: group.name, anchor, items: [
      { label: t("Rename group", "グループ名を変更"), icon: <Pencil />, choose: () => setRenamingGroup(group.id) },
      { label: t("Ungroup (keeps threads)", "グループを解除（スレッドは残る）"), icon: <Ungroup />,
        choose: () => perform({ action: "threadGroup", id: group.id, operation: "delete" }) },
    ] });
  }
  function groupHeading(group: ThreadSection["group"], section: ThreadSection) {
    if (!group) return <div className="hvc-sidebar-thread-group-heading"><span>{t("No group", "グループなし")}</span>
      <span className="hvc-sidebar-boundary-line" /></div>;
    if (renamingGroup === group.id) return <div className="hvc-sidebar-thread-group-heading"><Layers aria-hidden="true" />
      <InlineRename original={group.name} label={t("Group name", "グループ名")} testID="sidebar-thread-group-rename"
        onCancel={() => setRenamingGroup(undefined)} onCommit={name => {
          setRenamingGroup(undefined);
          if (name && name !== group.name) perform({ action: "renameThreadGroup", id: group.id, name });
        }} /></div>;
    const threads = section.nodes.flatMap(nodeRows);
    return <div className="hvc-sidebar-thread-group-heading" onContextMenu={event => groupMenu(group, popupAt(event))}>
      <button type="button" className="hvc-sidebar-thread-group-toggle" aria-expanded={!section.collapsed} data-testid={`thread-group-${group.id}`}
        onClick={() => perform({ action: "threadGroup", id: group.id, operation: section.collapsed ? "expand" : "collapse" })}>
        <ChevronDown className="hvc-sidebar-chevron" aria-hidden="true" /><Layers aria-hidden="true" />
        <span className="hvc-sidebar-ellipsis">{group.name}</span>{section.collapsed && dot(threads)}
        <span className="hvc-sidebar-boundary-line" /><span className="hvc-sidebar-folder-count">{threads.length}</span>
      </button>
      <IconButton label={t(`Menu for group ${group.name}`, `グループ「${group.name}」のメニュー`)} aria-haspopup="menu"
        data-testid={`thread-group-menu-${group.id}`} onClick={event => {
          const { left, bottom } = event.currentTarget.getBoundingClientRect();
          groupMenu(group, { x: left, y: bottom, restoreFocus: event.currentTarget });
        }}><Ellipsis /></IconButton>
    </div>;
  }
  function renderThreadGroup(folder: string, section: ThreadSection, headed: boolean) {
    const { group, nodes, collapsed } = section;
    const key = `${folder}/${group?.id ?? ""}`;
    const accepts = () => movingOrigin.current?.folder === folder;
    return <div className={`hvc-sidebar-thread-group${group ? " is-named" : ""}${groupDrop === key ? " is-drop-target" : ""}`} key={key}
      data-thread-group={group?.id ?? "none"} onDragOver={event => {
        if (!headed || !accepts()) return;
        event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = "move";
        setGroupDrop(key);
      }} onDragLeave={event => {
        if (groupDrop === key && !(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setGroupDrop(undefined);
      }} onDrop={event => {
        const threadID = movingOrigin.current?.threadID;
        if (!headed || !accepts() || !threadID) return;
        event.preventDefault(); event.stopPropagation();
        clearDrag();
        if (nodes.some(node => nodeRows(node).some(({ thread }) => thread.id === threadID))) return;
        perform({ action: "moveToThreadGroup", threadID, groupID: group?.id ?? null });
      }}>
      {headed && groupHeading(group, section)}
      {!collapsed && nodes.flatMap(node => [threadRow(node.row, "folder", { node }),
        ...node.collapsed ? [] : node.children.map(row => threadRow(row, "folder", { nested: true }))])}
    </div>;
  }
  function renderFolder({ project, hidden, sections }: Folder) {
    const expanded = !project.sidebarFolderCollapsed;
    const folder = projectKey(project);
    const named = sections.some(section => section.group);
    // While a thread is dragged there is always a way out of its group.
    const shown = named && moving?.folder === folder && sections.every(section => section.group)
      ? [...sections, { nodes: [], collapsed: false }] : sections;
    return <div className="hvc-sidebar-folder" key={project.id} data-project-row={project.id}>
      <div className="hvc-sidebar-folder-heading" onContextMenu={event => projectMenu(project, popupAt(event))}>
        <button type="button" className="hvc-sidebar-folder-toggle" aria-expanded={expanded} data-testid={`project-group-${project.id}`}
          onClick={() => perform({ action: "project", projectID: project.id, operation: expanded ? "collapse" : "expand" })}>
          <ProjectIcon project={project} size={17} /><span className="hvc-sidebar-ellipsis">{projectTitle(project)}</span>{dot(hidden)}
          <span className="hvc-sidebar-space" />{!!hidden.length && <span className="hvc-sidebar-folder-count">{hidden.length}</span>}
          <ChevronDown className="hvc-sidebar-chevron" aria-hidden="true" />
        </button>
        {projectSettingsButton(project)}
        <IconButton className="hvc-sidebar-folder-add" label={t(`New thread in ${projectTitle(project)}`, `${projectTitle(project)}で新しいスレッド`)}
          disabled={blocked} onClick={() => startIn(project)} data-testid={`project-new-thread-${project.id}`}><SquarePen /></IconButton>
      </div>
      {shown.map(section => renderThreadGroup(folder, section, named))}
    </div>;
  }
  function renderSection(section: Section) {
    const { group, collapsed, folders } = section;
    const label = group?.name ?? t("No group", "グループなし");
    return <div className="hvc-sidebar-project-section" key={group?.id ?? "ungrouped"}>
      <button type="button" className="hvc-sidebar-section-heading" aria-expanded={!collapsed}
        data-testid={`project-group-section-${group?.id ?? "ungrouped"}`} onClick={() => perform({ action: "toggleGroup", id: group?.id })}
        onContextMenu={group ? event => setMenu({ anchor: popupAt(event), label, items: [{ label: t("Show only this group", "このグループのみ表示"),
          icon: <Layers />, choose: () => perform({ action: "scope", projectIDs: rows.projects.filter(p => groupContains(group, p)).map(p => p.id) }) }] }) : undefined}>
        <ChevronDown className="hvc-sidebar-chevron" aria-hidden="true" /><span className="hvc-sidebar-ellipsis">{label}</span>
        {collapsed && dot(folders.flatMap(folder => [...folder.sections.flatMap(section => section.nodes.flatMap(nodeRows)), ...folder.hidden]))}
        <span className="hvc-sidebar-boundary-line" /><span className="hvc-sidebar-folder-count">{folders.length}</span>
      </button>
      {!collapsed && folders.map(renderFolder)}
    </div>;
  }
  function shelf(label: string, key: "snoozed" | "settled", count: number, visible: Row[], expanded: boolean) {
    if (!count) return null;
    return <div className="hvc-sidebar-shelf" aria-label={label}>
      <button type="button" className="hvc-sidebar-shelf-toggle" aria-expanded={expanded} data-testid={`${key}-shelf`} onClick={() => {
        if (key === "snoozed") perform({ action: "snoozedShelf", expanded: !expanded });
        else { saveSidebarSettledExpanded(!expanded); setSettledExpanded(!expanded); }
      }}><span>{label}</span><span className="hvc-sidebar-space" /><span>{count}</span><ChevronDown className="hvc-sidebar-chevron" aria-hidden="true" /></button>
      {visible.map(row => threadRow(row, key))}
    </div>;
  }

  const filterLabel = activeGroup ? t(`Group: ${activeGroup.name}`, `グループ：${activeGroup.name}`) : rows.scoped.length
    ? t(`Projects: ${rows.scoped.map(projectTitle).join(", ")}`, `プロジェクト：${rows.scoped.map(projectTitle).join("、")}`)
    : t("Projects", "プロジェクト");
  const hasTop = Boolean(rows.pinned.length || rows.folders.length || rows.active.length || rows.emptyProject);
  const noThreads = !hasTop && !rows.drafts.length && !rows.snoozed.length && (!rows.settled.length || rows.scoped.length > 0);
  const empty = !rows.projects.length && noThreads;
  const emptyLabel = rows.scoped.length === 1 ? rows.settled.length
    ? t(`No active threads in ${projectTitle(rows.scoped[0]!)}`, `${projectTitle(rows.scoped[0]!)}に進行中のスレッドはありません`)
    : t(`No threads in ${projectTitle(rows.scoped[0]!)} yet`, `${projectTitle(rows.scoped[0]!)}にスレッドはまだありません`)
    : rows.scoped.length ? rows.settled.length ? t("No active threads in these projects", "選択したプロジェクトに進行中のスレッドはありません")
      : t("No threads in these projects yet", "選択したプロジェクトにスレッドはまだありません")
      : empty ? t("No projects yet", "プロジェクトはまだありません") : t("No threads yet", "スレッドはまだありません");

  return <nav className="hvc-sidebar" style={deviceSettings?.sidebarFolderRowsMultiline ? folderRowStyle(deviceSettings.sidebarRowLayout) : undefined}
    data-platform={mac ? "darwin" : platform} aria-label={t("Threads", "スレッド")} onDragOver={event => {
    if (!onProjectDrop || blocked || !filesIn(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setFolderDrop(directoriesIn(event.dataTransfer));
  }} onDragLeave={event => {
    if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setFolderDrop(false);
  }} onDrop={dropOnRail}>
    <div className={`hvc-sidebar-chrome${stage?.artwork ? " on-artwork" : ""}`}
      style={stage?.artwork ? { backgroundImage: `linear-gradient(rgb(0 0 0 / 32%), rgb(0 0 0 / 44%)), url(${JSON.stringify(stage.artwork)})` } : undefined}>
      <IconButton label={t("Toggle main sidebar", "メインサイドバーを切り替え")} title={shortcutHint(t("Toggle main sidebar", "メインサイドバーを切り替え"), "sidebar.toggle")}
        className="hvc-sidebar-toggle" onClick={toggleSidebar} data-testid="toggle-sidebar"><PanelLeftClose /></IconButton>
      <button type="button" className="hvc-sidebar-brand" title={appName} aria-label={t(`${appName} home`, `${appName} ホーム`)} data-testid="sidebar-home"
        disabled={blocked} onClick={openHome}><img src={brandIcon} width={22} height={22} alt="" /><strong className="hvc-sidebar-ellipsis">{appName}</strong></button>
      {browserBack && <IconButton label={t("Go back", "戻る")} title={shortcutHint(t("Go back", "戻る"), "navigation.back")} onClick={browserBack} disabled={canGoBack !== true}><ArrowLeft /></IconButton>}
      {browserForward && <IconButton label={t("Go forward", "進む")} title={shortcutHint(t("Go forward", "進む"), "navigation.forward")} onClick={browserForward} disabled={canGoForward !== true}><ArrowRight /></IconButton>}
      {stage?.label && <span className="hvc-sidebar-stage-label">{stage.label}</span>}
    </div>
    <div className="hvc-sidebar-controls">
      {(!!rows.projects.length || orderButton) && <>
        <IconButton label={t("Scheduled tasks", "スケジュール済みタスク")} aria-pressed={!!closeScheduledTasks}
          disabled={blocked} data-testid="sidebar-scheduled-tasks" onClick={toggleScheduledTasks}><Timer /></IconButton>
        <IconButton label={t("Reorder projects", "プロジェクトの並べ替え")} aria-pressed={!!orderButton}
          disabled={blocked} data-testid="sidebar-reorder-projects" onClick={event => setOrderButton(event.currentTarget)}><ArrowUpDown /></IconButton>
        <IconButton label={filterLabel} aria-expanded={Boolean(filterAnchor)} aria-haspopup="listbox" data-testid="thread-filters"
          className={activeGroup ? "hvc-sidebar-named-filter" : undefined}
          onClick={event => {
            if (filterAnchor) closeFilter.current?.();
            else setFilterAnchor({ element: event.currentTarget });
          }}
          onContextMenu={settingsInvoke ? event => {
            const toggle = !grouped;
            setMenu({ label: t("Sidebar layout", "サイドバーのレイアウト"), anchor: popupAt(event), items: [{
              label: t("Group by Project", "プロジェクトでグループ化"), icon: grouped ? <Check /> : <Layers />,
              choose: () => run(() => settingsInvoke({ action: "device", patch: { groupThreadsByProject: toggle } })),
            }] });
          } : undefined}>{activeGroup ? <><span className="hvc-sidebar-ellipsis">{activeGroup.name}</span><ChevronDown size={12} /></>
            : rows.scoped.length ? <span className="hvc-sidebar-filter-stack">{rows.scoped.slice(0, 2).map(project =>
              <ProjectIcon key={project.id} project={project} size={rows.scoped.length === 1 ? 16 : 14} />)}</span> : <ListFilter />}</IconButton>
      </>}
      <IconButton label={t("New thread", "新しいスレッド")} data-testid="new-conversation" disabled={blocked || !rows.projects.length}
        {...newQuote} data-quote-target={newQuote ? "" : undefined}
        title={rows.projects.length > 1
          ? [shortcutHint(t("New thread", "新しいスレッド"), "chat.new"),
            shortcutHint(t("Shift-click to use current project", "Shiftクリックで現在のプロジェクトを使用"), "chat.newLocal")].join(" · ")
          : shortcutHint(t("New thread", "新しいスレッド"), "chat.new")}
        onClick={event => run(() => startSidebarThread(snapshot, invoke, commandPalette, { inCurrentProject: event.detail !== 0 && event.shiftKey, source: "mouse" }))}><SquarePen /></IconButton>
    </div>
    {orderButton ? <ProjectOrderEditor projects={rows.projects} invoke={invoke}
      close={() => { setOrderButton(undefined); orderButton.focus({ preventScroll: true }); }}
      visible={new Set([
        ...rows.folders.map(folder => projectKey(folder.project)),
        ...rows.active.map(row => projectKey(row.project)),
        ...rows.emptyProject ? [projectKey(rows.emptyProject)] : [],
      ])} /> :
    <div className="hvc-sidebar-scroll" ref={list}>
      <div className="hvc-sidebar-scroll-content">
        <div className="hvc-sidebar-top-shelves">
          {rows.drafts.map(row => threadRow(row, "card"))}
          {!!rows.drafts.length && hasTop && <div className="hvc-sidebar-draft-divider" />}
          {boundary("pinned", true, t("Pinned", "ピン留め"))}
          {rows.pinned.map(row => threadRow(row, "card"))}
          {!grouped && !!rows.pinned.length && boundary("pinned", false)}
          {boundary("active", true, t("Active", "進行中"))}
          {rows.active.map(row => threadRow(row, "card"))}
          {!!rows.active.length && boundary("active", false)}
          {rows.sections.length ? rows.sections.map(renderSection) : rows.folders.map(renderFolder)}
          {rows.emptyProject && !grouped && <div className="hvc-sidebar-folder-heading hvc-sidebar-empty-project" data-project-row={rows.emptyProject.id}
            onContextMenu={event => projectMenu(rows.emptyProject!, popupAt(event))}>
            <button type="button" className="hvc-sidebar-folder-toggle"
              aria-label={t(`New thread in ${projectTitle(rows.emptyProject)}`, `${projectTitle(rows.emptyProject)}で新しいスレッド`)}
              disabled={blocked} onClick={() => startIn(rows.emptyProject!)}>
              <ProjectIcon project={rows.emptyProject} /><span className="hvc-sidebar-ellipsis">{projectTitle(rows.emptyProject)}</span><span className="hvc-sidebar-space" /><SquarePen size={14} />
            </button>
            {projectSettingsButton(rows.emptyProject)}
          </div>}
          {noThreads && <div className="hvc-sidebar-empty" data-testid="sidebar-no-threads">{emptyLabel}
            {empty && <button type="button" className="hvc-sidebar-outline" onClick={addProject} disabled={blocked}><Plus size={12} />{t("Add project", "プロジェクトを追加")}</button>}
            {!!rows.scoped.length && <button type="button" className="hvc-sidebar-outline" data-testid="sidebar-clear-project-scope"
              onClick={() => perform({ action: "scope", projectIDs: [] })}>{t("Show all projects", "すべてのプロジェクトを表示")}</button>}
          </div>}
        </div>
        <div className="hvc-sidebar-bottom-shelves">
          {shelf(t("Snoozed", "スヌーズ中"), "snoozed", rows.snoozed.length, rows.visibleSnoozed, snoozedExpanded)}
          {shelf(t("Settled", "対応済み"), "settled", rows.settled.length, rows.visibleSettled, settledExpanded)}
        </div>
      </div>
    </div>}
    {error && <div className="hvc-sidebar-error" role="alert"><span>{error}</span>
      <IconButton label={t("Dismiss", "閉じる")} onClick={() => setError(undefined)}><X /></IconButton></div>}
    {!closeScheduledTasks && accountRings && <div className="hvc-sidebar-accounts">{accountRings}</div>}
    <footer className="hvc-sidebar-footer">
      {closeScheduledTasks ?
        <Button type="button" variant="ghost-muted" size="sm" data-testid="sidebar-back" onClick={closeScheduledTasks}
          className="h-8 min-w-0 flex-1 justify-start gap-2 px-2.5 text-sm hover:bg-sidebar-row-hover">
          <ArrowLeft className="size-4" />{t("Back", "戻る")}
        </Button> : <>
          <IconButton side="top" label={t("Settings", "設定")} data-testid="model-settings" onClick={() => openSettings()}><Settings /></IconButton>
          <IconButton side="top" label={t("Usage", "使用状況")} data-testid="sidebar-usage" onClick={() => openSettings("usage")}><ChartNoAxesColumn /></IconButton>
          {props.startCapture && <IconButton side="top" label={t("Capture region", "範囲を撮影")} data-testid="sidebar-capture"
            disabled={blocked} onClick={props.startCapture}><Camera /></IconButton>}
          <span className="hvc-sidebar-space" />
        </>}
      {undoCount > 0 && <span className="hvc-sidebar-undo" aria-live="polite" data-testid="snooze-undo-notice">
        {undoCount === 1 ? t("Snoozed,", "スヌーズしました。") : t(`Snoozed ${undoCount},`, `${undoCount}件をスヌーズしました。`)}
        <button type="button" onClick={() => perform({ action: "undoSnooze" })}>{t("Undo", "元に戻す")}</button>
      </span>}
      {update}
    </footer>
    {folderDrop && <div className="hvc-sidebar-folder-drop" aria-hidden="true"><FolderPlus size={20} />
      {t("Drop folders to add projects", "フォルダをドロップしてプロジェクトを追加")}</div>}
    {filterAnchor && <ProjectFilter anchor={filterAnchor} workspace={workspace} projects={rows.projects} invoke={invoke}
      close={() => setFilterAnchor(undefined)} addProject={addProject} openSettings={id => openSettings("project", id)} report={report}
      platform={shortcutPlatform} onRequestClose={closeFilter} />}
    {menu && <SidebarMenu key={menu.label} {...menu} close={closeMenu} />}
    {customSnooze && <SnoozeDialog onClose={() => setCustomSnooze(undefined)} onSubmit={until => snooze(customSnooze, until)}
      editOptions={() => { setCustomSnooze(undefined); openSettings("threads", undefined, "snooze-options"); }} />}
    {archiveConfirm && <ChatDialog title={t("Archive thread?", "スレッドをアーカイブしますか？")} onClose={() => setArchiveConfirm(undefined)}
      actions={<><Button type="button" variant="outline" onClick={() => setArchiveConfirm(undefined)}>{t("Cancel", "キャンセル")}</Button>
        <Button type="button" onClick={() => {
          perform({ action: "archive", threadID: archiveConfirm.thread.id, archived: true }); setArchiveConfirm(undefined);
        }}>{t("Archive thread", "スレッドをアーカイブ")}</Button></>}><p>{archiveConfirm.title}</p></ChatDialog>}
  </nav>;
}
