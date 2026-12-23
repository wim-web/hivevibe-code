import { Cloud, ChevronDown, CircleDot, CircleDotDashed, FileDiff, Folder, FolderGit2, GitMerge, GitPullRequest,
  GitPullRequestClosed, GitPullRequestDraft, Laptop, Monitor, SlidersHorizontal, Unplug } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import type { WorkspaceRequest } from "../commands";
import { effectiveModel, isCodexCloud, workingDirectory, type ThreadState } from "../domain";
import { parseGithubLocation, type GithubLink } from "../github/contract";
import type { GitResponse } from "../git/contract";
import { GitActionsControl, resolveQuickAction } from "../git/GitActionsControl";
import { GitWorkspacePicker } from "../git/GitWorkspacePicker";
import { displayRef, useGitStatus, type GitControlProps } from "../git/rendererState";
import { ThreadServers } from "../browser/ThreadServers";
import { t } from "../i18n";
import { Menu, MenuItem, MenuTrigger, MenuPopup } from "../ui/menu";
import { Checkbox } from "../ui/checkbox";
import { Button } from "../ui/button";
import type { ProviderInvoke, ProviderLimit } from "../providers/contract";
import { ProviderMark } from "../providers/ProviderMark";
import { cloudLabel } from "../providers/model";
import { detailItems, showsThreadDetail, type DetailItem } from "../settings/Appearance";
import { boundThread } from "../tasks/contract";
import { ThreadTasks } from "../tasks/Tasks";
import { EditorIcon } from "./EditorIcon";
import { fileManagerID } from "./editors";
import { BackgroundWork, DetailRow, SideChatRows, ThreadLineage } from "./Lineage";
import { actionError } from "../ui/actionError";
import { threadRunning } from "./model";
import type { ThreadDetailsProps } from "./types";
import "./details.css";

export type { ThreadDetailsProps, ThreadSurface } from "./types";

// The 280px card, split rows, and grouped content follow T3 Code v0.1.16,
// apps/web/src/components/chat/ThreadDetails{Card,Panel,Control,Section}.tsx (MIT).
export function ThreadDetails(props: ThreadDetailsProps) {
  return <Details key={props.thread.id} {...props} />;
}

export function ThreadDetailsPopover({ anchor, close, ...props }: ThreadDetailsProps & {
  anchor: HTMLElement; close: (restoreFocus: boolean) => void;
}) {
  const popup = useRef<HTMLDivElement>(null);
  const dismiss = useRef(close);
  dismiss.current = close;
  const [style, setStyle] = useState<CSSProperties>({ visibility: "hidden" });
  useLayoutEffect(() => {
    function place() {
      const rect = anchor.getBoundingClientRect();
      const margin = 8;
      const top = rect.bottom + 4;
      const width = Math.max(0, Math.min(280, window.innerWidth - 2 * margin));
      setStyle({ width, top, left: Math.max(margin, Math.min(window.innerWidth - margin - width, rect.right - width)),
        maxHeight: Math.max(0, window.innerHeight - top - margin) });
    }
    place();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(place);
    if (anchor.parentElement?.parentElement) observer?.observe(anchor.parentElement.parentElement);
    window.addEventListener("resize", place);
    return () => { observer?.disconnect(); window.removeEventListener("resize", place); };
  }, [anchor]);
  useEffect(() => {
    popup.current?.focus({ preventScroll: true });
    function outside(event: PointerEvent) {
      const target = event.target;
      if (!(target instanceof Element) || anchor.contains(target) || popup.current?.contains(target) ||
          target.closest("[data-slot=dialog-viewport], [data-slot=dialog-backdrop], .hvc-chat-dialog-backdrop, [data-sidebar-popup], [data-slot$=positioner]")) return;
      dismiss.current(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (event.target instanceof Element && event.target.closest("[data-slot=dialog-viewport], [data-slot=dialog-backdrop], .hvc-chat-dialog-backdrop, [data-sidebar-popup], [data-slot$=positioner]")) return;
      event.preventDefault();
      event.stopPropagation();
      dismiss.current(true);
    }
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("keydown", escape);
    return () => { window.removeEventListener("pointerdown", outside, true); window.removeEventListener("keydown", escape); };
  }, [anchor]);
  function follow<Args extends unknown[]>(destination: ((...args: Args) => void) | undefined) {
    if (!destination) return undefined;
    return (...args: Args) => { close(false); destination(...args); };
  }
  return createPortal(<div className="hvc-thread-details-popover" role="dialog" aria-label={t("Thread details", "スレッド詳細")}
    ref={popup} style={style} tabIndex={-1} onKeyDown={event => {
      if (event.key !== "Escape" || event.defaultPrevented || !(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      close(true);
    }}><ThreadDetails {...props} onSurface={follow(props.onSurface)} onOpenSettings={follow(props.onOpenSettings)}
      onOpenLinkedItem={follow(props.onOpenLinkedItem)} onOpenFile={follow(props.onOpenFile)} onOpenSideChat={follow(props.onOpenSideChat)}
      onOpenChildThread={follow(props.onOpenChildThread)} /></div>, document.body);
}

function Details(props: ThreadDetailsProps) {
  const { snapshot, thread, project, bridge, onOpenSettings, onReportError } = props;
  const [error, setError] = useState<string>();
  const [options, setOptions] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<{ base: string; value: string }>();
  const stored = snapshot.deviceSettings?.threadDetailsHiddenItems ?? "";
  const prefs = saved?.base === stored ? saved.value : stored;
  const show = (key: DetailItem) => showsThreadDetail(key, prefs);
  const threadID = thread.id;
  const workspace = bridge.workspace;
  const readOutput = useCallback((taskID: string) => workspace({ action: "backgroundOutput", threadID, taskID }), [workspace, threadID]);
  const state = snapshot.threads[threadID];
  const draft = Boolean(thread.isDraft && !thread.archived);
  const working = threadRunning(state) || Boolean(thread.worktreeLaunch);
  const path = workingDirectory(project, thread);
  const model = effectiveModel(snapshot.workspace, project, thread);
  const mode = thread.location && "newWorktree" in thread.location ? "newWorktree"
    : thread.location && "worktree" in thread.location ? "worktree" : "local";
  const cow = thread.location && "newWorktree" in thread.location && thread.location.newWorktree.cow;
  const cloud = isCodexCloud(thread);
  const branch = !cloud && !project.kind && show("branch");
  const environment = show("environment");
  const git: GitControlProps = { threadID, invoke: bridge.git,
    revision: `${path}:${mode}:${cow ?? ""}:${state?.lastFinishedTurnID ?? ""}` };
  const boundTasks = snapshot.workspace.automationTasks?.some(task => boundThread(task) === threadID);
  const hasGit = !cloud && !project.kind && mode !== "newWorktree" && (show("gitActions") || show("changes"));
  const hasControl = environment || (!cloud && show("openIn")) || branch || hasGit;
  const MachineIcon = /book|laptop|notebook/i.test(props.machine ?? "") ? Laptop : Monitor;
  const openSettings = (id: string) => onOpenSettings?.("scheduled-tasks", undefined, id);

  async function perform(action: () => Promise<unknown>) {
    setError(undefined);
    try { await action(); return true; }
    catch (failure) {
      const message = actionError(failure);
      if (onReportError) onReportError(message);
      else setError(message);
      return false;
    }
  }

  const invoke = (request: WorkspaceRequest) => perform(() => bridge.workspace(request));

  async function updateItems(value: string) {
    if (saving) return;
    setSaving(true);
    await perform(async () => {
      const response = await bridge.settings({ action: "device", patch: { threadDetailsHiddenItems: value } });
      setSaved({ base: stored, value: response.device.threadDetailsHiddenItems });
    });
    setSaving(false);
  }

  function toggleItem(key: DetailItem) {
    const entry = key === "usage" || key === "context" ? `+${key}` : key;
    const entries = new Set(prefs.split(",").filter(Boolean));
    if (entries.has(entry)) entries.delete(entry);
    else entries.add(entry);
    void updateItems([...entries].join(","));
  }

  function openLinked(link: GithubLink, external = false) {
    const target = parseGithubLocation(link.reference);
    const externalPreference = snapshot.deviceSettings?.pullRequestLinksOpenInApp === false;
    if (!external && !externalPreference && props.onOpenLinkedItem) props.onOpenLinkedItem(link);
    else if (target) void invoke({ action: "external", url: link.reference });
    else if (props.onSurface) props.onSurface("linkedItems");
  }

  const disconnect = state?.sessionReady && !working && !state.toolApprovals?.length && !state.agentQuestions?.length ?
    <DisconnectButton disconnect={() => invoke({ action: "disconnect", threadID })} /> : undefined;

  return <div className="hvc-thread-details dropdown-glass" aria-label={t("Thread details", "スレッド詳細")} data-workspace-area="thread-details" data-workspace-order="3"
    onKeyDown={event => {
      if (event.defaultPrevented) return;
      const openOptions = event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey);
      if (!openOptions && !(options && event.key === "Escape")) return;
      event.preventDefault();
      event.stopPropagation();
      setOptions(previous => openOptions && !previous);
    }}
    onContextMenu={event => {
      if (event.defaultPrevented || (event.target instanceof Element && event.target.closest("input, select"))) return;
      event.preventDefault();
      setOptions(previous => !previous);
    }}>
    {options && <section className="hvc-thread-detail-section hvc-thread-detail-options" aria-label={t("Show in thread details", "スレッド詳細に表示")}>
      <div className="hvc-thread-section-heading"><h3>{t("Show in thread details", "スレッド詳細に表示")}</h3></div>
      {detailItems.map(([key, english, japanese]) => <label key={key}>
        <Checkbox checked={show(key)} disabled={saving} onCheckedChange={() => toggleItem(key)} />{t(english, japanese)}
      </label>)}
      <Button type="button" size="sm" variant="ghost-muted" className="hvc-thread-detail-options-reset" disabled={saving || !prefs} onClick={() => { void updateItems(""); }}>
        {t("Reset to default", "既定値に戻す")}
      </Button>
    </section>}
    {hasControl && <section className="hvc-thread-detail-section">
      {environment && cloud && <DetailRow icon={<Cloud size={18} />} label={t("Run context: Codex Cloud", "実行環境")}
        title={cloudLabel(thread)}>{cloudLabel(thread)}</DetailRow>}
      {environment && !cloud && <DetailRow icon={<MachineIcon size={18} />} label={t(`Run context: ${props.machine ?? t("This device", "このデバイス")}`, "実行環境")}
        title={mode === "newWorktree" ? cow ? t("New worktree (CoW)", "新しいワークツリー（CoW）") : t("New worktree", "新しいワークツリー") : path}
        detail={mode === "local" ? <Folder size={16} /> : <FolderGit2 size={16} />}>
        {props.machine ?? t("This device", "このデバイス")}
      </DetailRow>}
      {!cloud && show("openIn") && mode !== "newWorktree" && <EditorRow {...props} invoke={invoke} perform={perform} />}
      {!cloud && !project.kind && (branch || environment) && <div className="hvc-thread-workspace-pickers" data-workspace={environment} data-branch={branch}>
        <GitWorkspacePicker panel {...git} workspaceMode={mode} cow={cow} startFromRemote={thread.worktreeStartsFromRemote}
          busy={working} shortcuts={false} receiveCommands={false} />
      </div>}
      {hasGit && <GitDetails {...props} git={git}
      showActions={show("gitActions")} showChanges={show("changes")} working={working} quiet={draft || !state?.messages.length}
      openExternal={url => { void invoke({ action: "external", url }); }} />}
    </section>}
    {show("branch") && Boolean(thread.linkedPullRequests?.length || thread.linkedIssues?.length) && <section className="hvc-thread-detail-section">
      <LinkedRows links={thread.linkedPullRequests} kind="pullRequest" open={openLinked} />
      <LinkedRows links={thread.linkedIssues} kind="issue" open={openLinked} />
    </section>}
    {environment && <section className="hvc-thread-detail-section">
      <DetailRow icon={<ProviderMark provider={model.provider} size={14} />} label={t(`Model: ${model.model}`, `モデル：${model.model}`)}
        title={[model.provider, model.model, !cloud && model.thinkingLevel].filter(Boolean).join(" · ")}>{model.model}</DetailRow>
    </section>}
    {!cloud && !draft && show("servers") && <div className="hvc-thread-detail-section hvc-thread-servers">
      <ThreadServers key={threadID} threadID={threadID} invoke={bridge.browser} onOpen={() => props.onSurface?.("browser")} />
    </div>}
    {!draft && show("automations") && (boundTasks || thread.automationRun) && <div className="hvc-thread-detail-section">
      <ThreadTasks snapshot={snapshot} threadID={threadID} invoke={bridge.tasks} showChildren={false}
        openThread={id => { void invoke({ action: "select", threadID: id }); }}
        openScheduledTask={onOpenSettings ? openSettings : undefined} openExternal={url => { void invoke({ action: "external", url }); }} />
    </div>}
    {!draft && show("lineage") && <ThreadLineage {...props} invoke={invoke} disconnect={disconnect} />}
    {!draft && show("sideChats") && <SideChatRows {...props} invoke={invoke} />}
    <BackgroundWork snapshot={snapshot} thread={thread} onOpenChildThread={props.onOpenChildThread} invoke={invoke} readOutput={readOutput} />
    {show("usage") && <UsageRows provider={model.provider} invoke={bridge.provider} onOpen={onOpenSettings ? () => onOpenSettings("usage") : undefined} />}
    {show("context") && state?.contextUsage && <ContextRow usage={state.contextUsage} />}
    {error && <p role="alert" className="hvc-thread-error">{error}</p>}
    <button type="button" className="hvc-thread-detail-row hvc-thread-details-choose" aria-expanded={options} onClick={() => setOptions(!options)}>
      <SlidersHorizontal size={14} />{t("Choose what to show", "表示する項目を選択")}
    </button>
  </div>;
}

function EditorRow({ thread, snapshot, editors, bridge, invoke, perform }: Pick<ThreadDetailsProps, "thread" | "snapshot" | "editors" | "bridge"> & {
  invoke: (request: WorkspaceRequest) => Promise<boolean>;
  perform: (action: () => Promise<unknown>) => Promise<boolean>;
}) {
  const choices = editors?.length ? editors : [{ id: fileManagerID, label: t("File manager", "ファイルマネージャー") }];
  const choice = choices.find(item => item.id === snapshot.deviceSettings?.preferredEditor) ?? choices[0]!;
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [selected, setSelected] = useState<string>();
  const anchor = useRef<HTMLDivElement>(null);
  const editor = choices.find(item => item.id === selected) ?? choice;
  return <>
    <div className="hvc-thread-detail-split hvc-thread-editor-split" ref={anchor}>
      <DetailRow icon={<EditorIcon id={editor.id} />} open={async () => {
        if (pending) return;
        setPending(true);
        if (await invoke({ action: "openFolder", threadID: thread.id, editor: editor.id }) &&
            !selected && editor.id !== snapshot.deviceSettings?.preferredEditor) {
          if (await perform(() => bridge.settings({ action: "device", patch: { preferredEditor: editor.id } }))) setSelected(editor.id);
        }
        setPending(false);
      }} disabled={pending}>{t(`Open in ${editor.label}`, `${editor.label} で開く`)}</DetailRow>
      {choices.length > 1 && <Menu open={open} onOpenChange={setOpen}>
        <MenuTrigger className="hvc-thread-detail-split-action" aria-label={t("Choose editor", "エディターを選択")}
          title={t("Choose editor", "エディターを選択")} disabled={pending}><ChevronDown size={16} /></MenuTrigger>
        <MenuPopup align="end" anchor={anchor} className="w-(--anchor-width)" aria-label={t("Choose editor", "エディターを選択")}>
          {choices.map(choice => <MenuItem key={choice.id} disabled={pending}
            nativeButton render={<button type="button" aria-pressed={choice.id === editor.id}/>}
            onClick={async () => {
              setPending(true);
              if (await perform(() => bridge.settings({ action: "device", patch: { preferredEditor: choice.id } }))) {
                setSelected(choice.id);
              }
              setPending(false);
            }}>
            <EditorIcon id={choice.id} />
            {choice.label}
          </MenuItem>)}
        </MenuPopup>
      </Menu>}
    </div>
  </>;
}

function GitDetails({ git, thread, project, onOpenFile, openExternal, onSurface, showActions, showChanges, working, quiet }: ThreadDetailsProps & {
  git: GitControlProps; showActions: boolean; showChanges: boolean; working: boolean; quiet: boolean; openExternal: (url: string) => void;
}) {
  const { invoke, threadID } = git;
  const { value: status, error, readyKey } = useGitStatus(git);
  const [changes, setChanges] = useState<Extract<GitResponse, { action: "changes" }> & { revision: string }>();
  const revision = status?.isRepo && showChanges ? status.revision : undefined;
  useEffect(() => {
    if (!revision || !readyKey) return;
    let active = true;
    void invoke({ action: "changes", threadID, revision, scope: { kind: "changes" } }).then(result => {
      if (active && result.action === "changes") setChanges({ ...result, revision });
    }).catch(() => { if (active) setChanges(undefined); });
    return () => { active = false; };
  }, [invoke, threadID, revision, readyKey]);
  const hasOpenPullRequest = thread.linkedPullRequests?.some(link => (link.snapshot?.state === "open" || link.snapshot?.state === "draft") &&
    (!link.snapshot.headBranch || link.snapshot.headBranch === status?.branch)) ?? false;
  const showGit = showActions && (status?.isRepo === false || error || !quiet || resolveQuickAction(status, working, hasOpenPullRequest).action !== "hint");
  const summary = revision && changes?.revision === revision && (!quiet || changes.insertions > 0 || changes.deletions > 0) ? changes : undefined;
  if (!showGit && !summary) return null;
  return <section className="hvc-thread-source-control" aria-label={t("Source control", "ソース管理")}>
    {showGit && <GitActionsControl {...git} busy={working} hasOpenPullRequest={hasOpenPullRequest} repositoryName={project.title}
      onOpenFile={onOpenFile} onOpenURL={openExternal} />}
    {summary && <DetailRow icon={<FileDiff size={16} />} open={onSurface ? () => onSurface("changes") : undefined}
      >
      <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
        <span className="shrink-0">{t("Changes", "変更")}</span>
        <span className="min-w-0 truncate font-normal text-muted-foreground">
          {summary.baseRef ? t("vs " + displayRef(summary.baseRef), displayRef(summary.baseRef) + " と比較") : t("Uncommitted", "未コミット")}
        </span>
        <span role="group" className="ml-auto flex shrink-0 items-baseline gap-2 ps-2 font-mono tabular-nums">
        <span className={summary.insertions ? "text-diff-addition-foreground" : "text-muted-foreground"}>+{summary.insertions}</span>
        <span className={summary.deletions ? "text-diff-deletion-foreground" : "text-muted-foreground"}>-{summary.deletions}</span>
        </span>
      </span>
    </DetailRow>}
  </section>;
}

function LinkedRows({ links, kind, open }: {
  links: GithubLink[] | undefined; kind: "pullRequest" | "issue"; open: (link: GithubLink, external?: boolean) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  if (!links?.length) return null;
  return <>
    {(expanded ? links : links.slice(0, 1)).map(link => {
      const location = parseGithubLocation(link.reference);
      const state = link.snapshot?.state;
      const Icon = kind === "pullRequest" ? state === "merged" ? GitMerge : state === "closed" ? GitPullRequestClosed
        : state === "draft" ? GitPullRequestDraft : GitPullRequest : state === "closed" ? CircleDotDashed : CircleDot;
      const title = link.snapshot?.title || link.title || link.reference;
      const text = location ? `#${location.ref.number} · ${title}` : title;
      return <DetailRow key={link.reference} icon={<Icon size={14} className="hvc-thread-linked-icon" data-state={state} />}
        title={text} label={text} open={event => open(link, event.metaKey || event.ctrlKey)} alternate={() => open(link, true)}>{text}</DetailRow>;
    })}
    {links.length > 1 && <button type="button" className="hvc-thread-detail-row hvc-thread-detail-more" aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}><ChevronDown size={14} />{expanded ? t("Show less", "表示を減らす")
        : t(`Show ${links.length - 1} more`, `さらに ${links.length - 1} 件を表示`)}</button>}
  </>;
}

function DisconnectButton({ disconnect }: { disconnect: () => Promise<boolean> }) {
  const [pending, setPending] = useState(false);
  return <button type="button" className="icon hvc-thread-detail-split-action" disabled={pending} aria-label={t("Disconnect agent session", "エージェントセッションを切断")}
    title={t("Disconnect agent session", "エージェントセッションを切断")} onClick={async () => {
      setPending(true);
      await disconnect();
      setPending(false);
    }}><Unplug size={14} /></button>;
}

function UsageRows({ provider, invoke, onOpen }: { provider: string; invoke: ProviderInvoke; onOpen?: () => void }) {
  const [data, setData] = useState<ProviderLimit>();
  useEffect(() => {
    let active = true;
    const read = () => { void invoke({ type: "providerLimits" }).then(response => {
      if (active && response.type === "providerLimits") setData(response.limits.find(limit => limit.provider === provider));
    }).catch(() => {}); };
    read();
    const interval = window.setInterval(read, 30_000);
    return () => { active = false; window.clearInterval(interval); };
  }, [provider, invoke]);
  if (!data || data.provider !== provider || (!data.error && !data.windows.length)) return null;
  return <section className="hvc-thread-detail-section" aria-label={t("Usage limits", "利用上限")}>
    {data.error ? <Meter label={t("Limits", "利用上限")} value={t("Unavailable", "取得できません")} onOpen={onOpen} />
      : data.windows.map(window => {
        const left = Math.round(100 - window.usedPercent);
        const label = window.model ?? (window.kind === "session" ? t("Session", "セッション") : window.kind === "weekly" ? t("Weekly", "週ごと")
          : window.kind === "monthly" ? t("Monthly", "月ごと") : t("Limit", "上限"));
        return <Meter key={window.id} label={label} percent={left} value={`${left}%`} tone={left <= 10 ? "danger" : left <= 20 ? "warning" : undefined}
          onOpen={onOpen} tooltip={window.resetsAt} />;
      })}
  </section>;
}

function ContextRow({ usage }: { usage: NonNullable<ThreadState["contextUsage"]> }) {
  const count = new Intl.NumberFormat(t("en-US", "ja-JP"));
  const { usedTokens, maxTokens, autoCompactThreshold } = usage;
  const percent = maxTokens ? Math.min(100, Math.round(100 * usedTokens / maxTokens)) : undefined;
  const tick = maxTokens && autoCompactThreshold ? Math.min(100, 100 * autoCompactThreshold / maxTokens) : undefined;
  const tokens = maxTokens ? `${count.format(usedTokens)} / ${count.format(maxTokens)}` : count.format(usedTokens);
  const tooltip = t(`${tokens} tokens`, `${tokens} トークン`);
  return <section className="hvc-thread-detail-section" aria-label={t("Context window", "コンテキストウィンドウ")}>
    <Meter label={t("Context", "コンテキスト")} percent={percent} marker={tick} value={percent === undefined ? tokens : `${percent}%`}
      tooltip={tooltip} tone={percent !== undefined && percent >= 90 ? "danger" : percent !== undefined && percent >= 80 ? "warning" : undefined} />
  </section>;
}

// Usage and context meter layout adapted from T3 Code v0.1.12,
// apps/web/src/components/chat/ThreadDetailsUsage.tsx (MIT).
function Meter({ label, value, percent, marker, tone, tooltip, onOpen }: {
  label: string; value: string; percent?: number; marker?: number; tone?: "warning" | "danger"; tooltip?: string; onOpen?: () => void;
}) {
  const body = <><span className="hvc-thread-ellipsis">{label}</span><span className="hvc-thread-meter-track" aria-hidden="true" data-hidden={percent === undefined}>
    {percent !== undefined && <span className="hvc-thread-meter-fill" style={{ width: `${percent}%` }} />}
    {marker !== undefined && <span className="hvc-thread-meter-tick" style={{ left: `${marker}%` }} />}
  </span><small>{value}</small></>;
  return onOpen ? <button className="hvc-thread-detail-meter" type="button" title={tooltip} data-tone={tone} onClick={onOpen}>{body}</button>
    : <div className="hvc-thread-detail-meter" title={tooltip} data-tone={tone}>{body}</div>;
}
