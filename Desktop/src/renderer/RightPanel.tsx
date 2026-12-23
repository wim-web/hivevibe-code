import { ArrowUpRight, CircleDot, Files, FileDiff, GitPullRequestArrow, Earth, Link2, MessageSquare, MessagesSquare, PanelBottom, PanelRight, Maximize2, Minimize2, Plus, SquareTerminal, Trash2, X } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type KeyboardEvent, type RefObject } from "react";
import { AttachmentPreview } from "../chat/AttachmentPreview";
import { HeaderButton } from "../details/ThreadHeader";
import { Menu, MenuItem, MenuPopup, MenuShortcut, MenuSub, MenuSubPopup, MenuSubTrigger, MenuTrigger } from "../ui/menu";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { Kbd } from "../ui/kbd";
import { PierreEntryIcon } from "../ui/PierreEntryIcon";
import { useStableCallback } from "../ui/useStableCallback";
import { BrowserPanel } from "../browser/BrowserPanel";
import { findOpen, isCodexCloud, workingDirectory, type Conversation as Thread } from "../domain";
import { t } from "../i18n";
import { appendFileMention } from "../files/links";
import { openGitBranchPicker } from "../git/GitWorkspacePicker";
import { TerminalDrawer } from "../terminal/TerminalDrawer";
import { Conversation } from "./Conversation";
import { panelTitle, type Panel, type Panels } from "./panels";

const FilesPanel = lazy(() => import("../files/FilesPanel").then(({ FilesPanel }) => ({ default: FilesPanel })));
const SourceControl = lazy(() => import("../git/SourceControl").then(({ SourceControl }) => ({ default: SourceControl })));
const GithubPanel = lazy(() => import("../github/GithubPanel").then(({ GithubPanel }) => ({ default: GithubPanel })));

type Props = ComponentProps<typeof Conversation> & {
  panels: Panels;
  closeTab(panel: Panel): void;
  newPanel(panel: Panel): void;
  openMenu: boolean;
  setOpenMenu(open: boolean): void;
  suspended: boolean;
  canMaximize?: boolean;
  terminalOpen?: boolean;
  toggleTerminal?(): void;
  miniContainer: RefObject<HTMLElement | null>;
  /** The user just went to this thread's pane, so the panel that opens with it leaves the focus there. */
  quiet?: boolean;
};

const icons = {
  files: Files, attachment: Files, changes: FileDiff, github: GitPullRequestArrow, terminal: SquareTerminal,
  browser: Earth, side: MessagesSquare, thread: MessageSquare,
};

function panelIcon(panel: Panel) {
  if (panel.kind !== "github") return icons[panel.kind];
  if (!panel.location) return Link2;
  return panel.location.ref.kind === "issue" ? CircleDot : GitPullRequestArrow;
}

const linkedItems = { kind: "github" } as const;
const panelShortcut = { attachment: "", browser: "B", terminal: "T", files: "F", changes: "D", github: "L", side: "S", thread: "" };

function SentFilePanel({ panel, bridge, close }: {
  panel: Extract<Panel, { kind: "attachment" }>; bridge: Props["bridge"]; close: () => void;
}) {
  const { threadID, sideChatID, messageID, attachmentID, name } = panel;
  const item = useMemo(() => {
    const request = { action: "attachment" as const, threadID, sideChatID, messageID, attachmentID };
    return {
      name,
      load: async () => {
        const result = await bridge.workspace(request);
        if (result.type === "attachment") return result.payload;
      },
      save: async () => { await bridge.workspace({ ...request, save: true }); },
    };
  }, [bridge, threadID, sideChatID, messageID, attachmentID, name]);
  return <AttachmentPreview embedded item={item} close={close}
    copy={async text => { await bridge.workspace({ action: "copy", text }); }} />;
}

export function RightPanel(props: Props) {
  const { snapshot, project, thread, panels, bridge, device, report, show, closeTab, newPanel, openMenu, setOpenMenu } = props;
  const threadID = thread.id;
  const active = panels.visible;
  const source = active && "sourceThreadID" in active && active.sourceThreadID
    ? findOpen(snapshot.workspace, active.sourceThreadID) : { project, thread };
  const child = active?.kind === "thread" ? findOpen(snapshot.workspace, active.id) : undefined;
  const side = active?.kind === "side" ? thread.sideChats?.find(s => s.id === active.id) : undefined;
  const chatAvailable = !!(child || side);
  const cloud = isCodexCloud(thread);
  const needsWorktree = !!thread.location && "newWorktree" in thread.location;
  const canUseTerminal = !cloud && !needsWorktree && !thread.providerSubagent && !thread.importedPiSessionID;
  const [waiting, setWaiting] = useState(false);
  const [deletingSide, setDeletingSide] = useState<string>();
  const launcher = useRef<HTMLElement>(null);
  const [inert, setInert] = useState(!!props.quiet);
  useEffect(() => {
    // Its views take the focus as they load. Hold them off until they have.
    const timer = setTimeout(() => setInert(false), 300);
    return () => clearTimeout(timer);
  }, []);
  const [openFiles, setOpenFiles] = useState<Record<string, string | undefined>>({});
  const activeFileTab = active?.kind === "files" ? panels.key(active) : undefined;
  const fileSelected = useCallback((file?: string) => {
    if (activeFileTab) setOpenFiles(previous => previous[activeFileTab] === file
      ? previous : { ...previous, [activeFileTab]: file });
  }, [activeFileTab]);
  const [browserTabs, setBrowserTabs] = useState<HTMLDivElement | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const subscribe = useCallback((listener: Parameters<ComponentProps<typeof TerminalDrawer>["subscribe"]>[0]) =>
    bridge.on("terminal", listener), [bridge]);
  const browserSubscribe = useCallback((listener: Parameters<ComponentProps<typeof BrowserPanel>["subscribe"]>[0]) =>
    bridge.on("browser", listener), [bridge]);
  const openFile = useStableCallback((path: string) => show({ kind: "files", location: { path } }));
  const openBranch = useCallback(() => openGitBranchPicker(threadID), [threadID]);
  const openExternal = (url: string) => { void bridge.workspace({ action: "external", url }).catch(report); };
  const openBrowser = useCallback(() => show({ kind: "browser" }), [threadID]);
  const options: { panel: Panel; disabled?: boolean; label?: string }[] = [
    { panel: { kind: "browser" } }, { panel: { kind: "terminal", surface: "" }, disabled: !canUseTerminal },
    { panel: { kind: "files" }, disabled: cloud }, { panel: { kind: "changes" }, disabled: cloud || needsWorktree },
    { panel: linkedItems },
    ...(!cloud && !thread.isDraft && !thread.providerSubagent && !thread.importedPiSessionID
      ? [{ panel: { kind: "side", id: "" } as Panel }] : []),
    ...(thread.sideChats ?? []).map(sideChat => ({
      panel: { kind: "side", id: sideChat.id } as Panel,
      label: sideChat.title,
    })),
  ];
  const choices = options.map(option => ({
    ...option, label: option.label ?? panelTitle(option.panel),
    key: option.label ? "" : panelShortcut[option.panel.kind],
  }));

  useLayoutEffect(() => {
    if (!active && panels.open && !openMenu) launcher.current?.focus({ preventScroll: true });
  }, [active, panels.open, openMenu]);

  useEffect(() => {
    if (active?.kind !== "thread" && active?.kind !== "side") return;
    if (!chatAvailable) return;
    const request = active.kind === "side"
      ? bridge.workspace({ action: "openSide", threadID, sideChatID: active.id })
      : bridge.workspace({ action: "openPanel", threadID: active.id });
    void request.catch(report);
  }, [active, bridge, chatAvailable, threadID]);

  function updateDraft(target: Thread, update: (text: string) => string) {
    void bridge.chat({
      action: "draft", threadID: target.id,
      text: update(target.composerText ?? ""),
      attachments: target.composerAttachments ?? [],
    }).catch(report);
  }
  function addBrowser(profile: "standard" | "alternate") {
    setOpenMenu(false);
    void bridge.browser({ type: "newTab", threadID, profile }).then(openBrowser).catch(report);
  }
  function select(panel: Panel) {
    setOpenMenu(false);
    addButton.current?.focus();
    if (panel.kind === "browser" && panels.items.some(item => item.kind === "browser")) addBrowser("standard");
    else newPanel(panel);
  }
  function selectTab(panel: Panel) {
    show(panel);
    if (panel === active && panel.kind === "terminal" && canUseTerminal) {
      void bridge.terminal({ kind: "open", threadID, surface: panel.surface }).catch(report);
    }
  }
  function surfaceKeys(event: KeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing || event.metaKey || event.altKey || event.ctrlKey || event.defaultPrevented) return;
    const choice = choices.find(item => !item.disabled && item.key && item.key === event.key.toUpperCase());
    if (choice) {
      event.preventDefault();
      event.stopPropagation();
      select(choice.panel);
    } else if (event.currentTarget === launcher.current && ["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"));
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === "Home" ? 0 : event.key === "End" || index < 0 && event.key === "ArrowUp"
        ? buttons.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
      event.preventDefault();
      buttons[next]?.focus();
    }
  }
  function chatPanel(panel: Extract<Panel, { kind: "thread" | "side" }>) {
    const aside = panel.kind === "side";
    const target = aside ? { project, thread } : child;
    const sideState = aside ? snapshot.threads[panel.id] : undefined;
    const sideBusy = !!sideState && ["starting", "running", "stopping"].includes(sideState.phase);
    const canAttach = !waiting && !sideBusy && sideState?.messages.some(message => message.role === "user");
    if (!target || (aside && !side)) return unavailable();
    const showFromChat = (next: Panel) => {
      if (!aside && (next.kind === "files" || next.kind === "github")) show({ ...next, sourceThreadID: panel.id });
      else show(next);
    };
    return <>
      {/* T3 Code v0.1.16, apps/web/src/components/chat/SideThreadPane.tsx (MIT). */}
      <div className="hvc-side-actions flex h-9 shrink-0 items-center gap-1 border-b border-border pr-1 pl-3">
        <h2 className="min-w-0 flex-1 truncate text-xs font-medium" dir="auto">{side?.title ?? target.thread.title}</h2>
        {aside ? <>
          <Tooltip>
            <TooltipTrigger render={<Button variant="ghost" size="xs" aria-disabled={!canAttach || undefined}
              onClick={() => {
                if (!canAttach) return;
                setWaiting(true);
                void bridge.workspace({ action: "attachSide", threadID, sideChatID: panel.id })
                  .catch(report).finally(() => setWaiting(false));
              }} />}>
              {t("Add to chat", "チャットに追加")}
            </TooltipTrigger>
            <TooltipPopup side="bottom">{canAttach
              ? t("Adds this side chat to the main thread's next message.", "メインスレッドの次のメッセージにこのサイドチャットを追加します。")
              : t("Available after the first message.", "最初のメッセージの後に利用できます。")}</TooltipPopup>
          </Tooltip>
          <Button size="icon-xs" variant="ghost" disabled={sideBusy || waiting} aria-label={t("Delete side chat", "サイドチャットを削除")}
            onClick={() => setDeletingSide(panel.id)}><Trash2 /></Button>
          {deletingSide === panel.id && <ConfirmDialog
            title={t("Delete this side chat and its messages?", "このサイドチャットとメッセージを削除しますか？")}
            cancel={() => setDeletingSide(undefined)}
            confirm={() => {
              setDeletingSide(undefined);
              void bridge.workspace({ action: "deleteSide", threadID, sideChatID: panel.id }).then(() => panels.close(panel)).catch(report);
            }} />}
          <Button size="icon-xs" variant="ghost" aria-label={t("Close side chat", "サイドチャットを閉じる")}
            onClick={() => closeTab(panel)}><X /></Button>
        </> : <Button size="icon-xs" variant="ghost-muted" aria-label={t("Open in main chat", "メインで開く")}
          onClick={() => props.openThread(target.thread.id)}><ArrowUpRight /></Button>}
      </div>
      <Conversation {...props} {...target} show={showFromChat} compact sideChatID={aside ? panel.id : undefined} findMessageID={undefined} />
    </>;
  }

  function unavailable() {
    if (cloud && (active?.kind === "files" || active?.kind === "terminal" || active?.kind === "changes")) {
      return <div className="hvc-panel-empty" role="status">{t("Local tools are unavailable in a Codex Cloud thread.", "Codex Cloud のスレッドではこの Mac のツールは使えません。")}</div>;
    }
    return <div className="hvc-panel-empty" role="status">{t("This thread is no longer available.", "このスレッドは利用できません。")}</div>;
  }

  const browserVisible = active?.kind === "browser";
  const canEditSource = source && !source.thread.providerSubagent && !source.thread.importedPiSessionID;
  // The tab strip and empty surface launcher follow T3 Code v0.1.16,
  // apps/web/src/components/RightPanelTabs.tsx (MIT), adapted to HiveVibe Code's surfaces.
  return <aside className="hvc-right" inert={inert} hidden={!active && !openMenu && !panels.open} aria-label={t("Right panel", "右パネル")}>
    <header className="hvc-tabstrip">
      <div className="hvc-tabs" role="tablist">
        {panels.items.map(panel => {
          if (panel.kind === "browser") return <div key="browser" className="contents" ref={setBrowserTabs} />;
          const Icon = panelIcon(panel);
          const tabSource = "sourceThreadID" in panel && panel.sourceThreadID
            ? findOpen(snapshot.workspace, panel.sourceThreadID)?.thread.title : undefined;
          const file = panel.kind === "files" ? openFiles[panels.key(panel)] : panel.kind === "attachment" ? panel.name : undefined;
          const sideTitle = panel.kind === "side" ? thread.sideChats?.find(entry => entry.id === panel.id)?.title : undefined;
          const title = [sideTitle || file?.split("/").at(-1) || panelTitle(panel), tabSource].filter(Boolean).join(" · ");
          return <div key={panels.key(panel)} className="hvc-tab" data-active={panel === active}>
            <button role="tab" aria-selected={panel === active} onClick={() => selectTab(panel)} title={title}>
              {file ? <PierreEntryIcon kind="file" pathValue={file} className="size-3"/> : <Icon size={12} />}
              <span className={file && panel !== active ? "italic" : undefined}>{title}</span>
            </button>
            <button className="icon" title={t("Close tab", "タブを閉じる")} aria-label={t("Close " + title, title + " を閉じる")}
              onClick={() => closeTab(panel)}><X size={12}/></button>
          </div>;
        })}
      </div>
      <Menu open={openMenu} onOpenChange={setOpenMenu}>
        <MenuTrigger ref={addButton} className="hvc-panel-add" aria-label={t("Add panel surface", "パネルにサーフェスを追加")}>
          <Plus size={14}/>
        </MenuTrigger>
        <MenuPopup className="hvc-panel-menu" align="start" sideOffset={6} data-keybinding-modal=""
          onKeyDownCapture={surfaceKeys}>
          {choices.map(({ panel, disabled, label, key }) => {
            const Icon = panelIcon(panel);
            if (panel.kind === "browser") return <MenuSub key="browser">
              <MenuSubTrigger className="[&>svg:last-child]:ms-0" aria-keyshortcuts={key}
                onClick={event => {
                  if ("pointerType" in event.nativeEvent && event.nativeEvent.pointerType === "touch") return;
                  select(panel);
                }}>
                <Icon/>{label}<MenuShortcut>{key}</MenuShortcut>
              </MenuSubTrigger>
              <MenuSubPopup className="max-w-56">
                <MenuItem onClick={() => addBrowser("standard")}>{t("Default", "デフォルト")}</MenuItem>
                <MenuItem onClick={() => addBrowser("alternate")}>{t("Alternate", "別プロファイル")}</MenuItem>
              </MenuSubPopup>
            </MenuSub>;
            return <MenuItem key={panels.key(panel)} disabled={disabled} aria-label={label}
              aria-keyshortcuts={key || undefined} onClick={() => select(panel)}>
              <Icon/><span className="min-w-0 flex-1 truncate">{label}</span>
              {key && <MenuShortcut aria-hidden>{key}</MenuShortcut>}
            </MenuItem>;
          })}
        </MenuPopup>
      </Menu>
      <div className="hvc-thread-header-tools">
        {props.canMaximize && <HeaderButton
          label={panels.maximized ? t("Restore panel size", "パネルのサイズを元に戻す") : t("Maximize panel", "パネルを最大化")}
          pressed={!!panels.maximized} onClick={panels.toggleMaximized}>
          {panels.maximized ? <Minimize2 size={16}/> : <Maximize2 size={16}/>}
        </HeaderButton>}
        <HeaderButton label={t("Toggle terminal drawer", "ターミナルドロワーを開閉")} command="terminal.toggle"
          pressed={!!props.terminalOpen} disabled={!props.toggleTerminal} onClick={props.toggleTerminal}><PanelBottom size={16}/></HeaderButton>
        <HeaderButton label={t("Hide panel", "右パネルを開閉")} command="rightPanel.toggle" pressed
          onClick={() => { setOpenMenu(false); panels.hide(); }}><PanelRight size={16}/></HeaderButton>
      </div>
    </header>
    <Suspense fallback={null}>
      {cloud && (active?.kind === "changes" || active?.kind === "terminal") && unavailable()}
      {active?.kind === "attachment" && <SentFilePanel key={panels.key(active)} panel={active} bridge={bridge}
        close={() => closeTab(active)} />}
      {active?.kind === "files" && (source && !isCodexCloud(source.thread) ? <FilesPanel threadID={source.thread.id} invoke={bridge.files} requestedPath={active.location} onLocationChange={fileSelected}
        workingDirectoryKey={workingDirectory(source.project, source.thread)} projectName={source.project.title} onOpenExternalLink={openExternal}
        onMention={canEditSource ? path => updateDraft(source.thread, draft => appendFileMention(draft, path)) : undefined} /> : unavailable())}
      {active?.kind === "changes" && !cloud && <SourceControl key={workingDirectory(project, thread)} threadID={threadID} invoke={bridge.git}
        revision={snapshot.threads[threadID]?.lastFinishedTurnID} onOpenFile={openFile} onOpenBranch={openBranch}
        ignoreWhitespaceDefault={device.ignoreWhitespace} wordWrapDefault={device.wordWrap} />}
      {active?.kind === "github" && panels.items.map(panel => {
        if (panel.kind !== "github" || (!panel.location && panel !== active)) return null;
        const owner = panel.sourceThreadID ? findOpen(snapshot.workspace, panel.sourceThreadID) : { project, thread };
        if (!owner) return panel === active ? unavailable() : null;
        const canAsk = !owner.thread.providerSubagent && !owner.thread.importedPiSessionID;
        return <GithubPanel key={panels.key(panel)} scope={{threadId: owner.thread.id}} invoke={bridge.github}
          location={panel.location} visible={panel === active} openExternal={openExternal}
          copyLink={text => { void bridge.workspace({action: "copy", text}).catch(report); }}
          openLocation={location => show({kind: "github", sourceThreadID: panel.sourceThreadID, location})}
          onAsk={canAsk ? text => updateDraft(owner.thread, draft => [draft.trimEnd(), text].filter(Boolean).join("\n\n")) : undefined}
          observation={snapshot.githubPullRequest} trackingRevision={snapshot.githubLinkRevision} showGuide={snapshot.workspace.pullRequestGuide?.isEnabled} />;
      })}
    </Suspense>
    {active?.kind === "terminal" && !cloud && <TerminalDrawer threadID={threadID} surface={active.surface}
      checkoutKey={workingDirectory(project, thread)} invoke={bridge.terminal}
      subscribe={subscribe} confirmClose={device.confirmTerminalClose} reservedHeight={0}
      terminalSurfaces={panels.items.flatMap(panel => panel.kind === "terminal" ? [panel.surface] : [])}
      onSelectSurface={surface => show({ kind: "terminal", surface })}
      onNewSurface={() => newPanel({ kind: "terminal", surface: "" })}
      onHideSurface={panels.hide} onEmptySurface={() => panels.close(active)} />}
    {active && (active.kind === "thread" || active.kind === "side") && chatPanel(active)}
    <BrowserPanel threadID={threadID} invoke={bridge.browser} subscribe={browserSubscribe} onOpen={openBrowser}
      tabContainer={browserTabs} onEmpty={() => closeTab({ kind: "browser" })}
      visible={browserVisible} suspended={props.suspended} menuOpen={openMenu} miniContainer={props.miniContainer} onClose={panels.hide} />
    {!active && (panels.open || openMenu) && <section className="hvc-panel-empty" role="region" ref={launcher} tabIndex={0}
      onKeyDown={surfaceKeys} aria-label={t("Open a surface", "サーフェスを開く")}>
      <div className="hvc-panel-launcher">
        <h2>{t("Open a surface", "サーフェスを開く")}</h2>
        <div className="hvc-panel-launcher-options">
          {choices.map(({ panel, disabled, label, key }) => {
            const Icon = panelIcon(panel);
            return <button type="button" key={panels.key(panel)} disabled={disabled}
              aria-label={label} aria-keyshortcuts={key || undefined} onClick={() => select(panel)}>
              <Icon size={16}/><span>{label}</span>{key && <Kbd aria-hidden>{key}</Kbd>}
            </button>;
          })}
        </div>
      </div>
    </section>}
  </aside>;
}
