import { folderProjects } from "../workspace/project-order";
import { AppRouteModal } from "../ui/AppRouteModal";
import { DialogClose } from "../ui/dialog";
import { Button } from "../ui/button";
import { SettingsSidebarNav } from "./SettingsSidebarNav";
import { Tooltip, TooltipTrigger, TooltipPopup } from "../ui/tooltip";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem, WorkspaceBreadcrumbSeparator } from "../ui/WorkspaceBreadcrumb";
import { ScrollArea } from "../ui/scroll-area";
import { SettingsScopeSentence } from "./SettingsScopeSentence";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { RotateCcw, X } from "lucide-react";
import type { WorkspaceInvoke } from "../commands";
import { newThreadsUseWorktree, type Snapshot } from "../domain";
import { t } from "../i18n";
import type { ProviderInvoke } from "../providers/contract";
import { About, type AppAbout } from "./About";
import { Appearance } from "./Appearance";
import { Choice, ConfirmBox, DraftField, Row, Section, Toggle } from "./components";
import { defaultDeviceSettings, type DeviceSettings, type SettingsInvoke, type SettingsPage, type SettingsRequest } from "./contract";
import { changedSettings } from "./defaults";
import { pageTitle, settingsPage, settingsSearchRows, type SettingsSearchRow } from "./navigation";
import { ArchiveSettings, ProjectSettings, type WorkspaceAction } from "./Projects";
import { SourceControlSettings, type SaveSettings } from "./WorkspaceSettings";
import { ThreadsSettings, ThreadTabs } from "./ThreadsSettings";
import "./settings.css";

export interface SettingsDialogProps {
  snapshot: Snapshot;
  device?: DeviceSettings;
  invoke: SettingsInvoke;
  workspace: WorkspaceInvoke;
  page: string;
  onPage: (page: SettingsPage, anchor?: string) => void;
  onClose: () => void;
  projectID?: string;
  onProject?: (projectID?: string) => void;
  providerID?: string;
  providerInvoke?: ProviderInvoke;
  anchor?: string;
  slots?: Partial<Record<SettingsPage, ReactNode>>;
  keybindingSearch?: readonly { command: string; title: string; keywords?: string }[];
  onWelcome?: () => void;
  about?: AppAbout;
  machineName?: string;
  worktreePath?: string;
  remoteEnabled?: boolean;
  stage?: "release" | "dev";
}

type DevicePatch = Extract<SettingsRequest, { action: "device" }>["patch"];
type WorkspacePatch = Extract<SettingsRequest, { action: "workspace" }>["patch"];

function General({ device, snapshot, setDevice, setWorkspace }: {
  device: DeviceSettings; snapshot: Snapshot; setDevice: (patch: DevicePatch) => Promise<boolean>;
  setWorkspace: (patch: WorkspacePatch) => Promise<boolean>;
}) {
  const confirmsArchive = snapshot.workspace.confirmThreadArchive ?? false;
  return <>
    <Section title={t("Confirmations", "確認")}>
      <Row title={t("Archive confirmation", "アーカイブ前の確認")} id="archive-confirmation"
        description={t("Ask before archiving a thread.", "スレッドをアーカイブする前に確認します。")}
        reset={confirmsArchive ? () => void setWorkspace({ confirmThreadArchive: false }) : undefined}>
        <Toggle label={t("Confirm thread archiving", "スレッドのアーカイブを確認する")} value={confirmsArchive}
          onChange={confirmThreadArchive => void setWorkspace({ confirmThreadArchive })}/>
      </Row>
      <Row title={t("Terminal close confirmation", "ターミナルを閉じるときの確認")} id="terminal-close-confirmation"
        description={t("Ask before closing terminals and stopping their running processes.", "ターミナルを閉じて実行中のプロセスを停止する前に確認します。")}
        reset={!device.confirmTerminalClose ? () => void setDevice({ confirmTerminalClose: true }) : undefined}>
        <Toggle label={t("Confirm terminal closing", "ターミナルを閉じる前に確認する")} value={device.confirmTerminalClose}
          onChange={confirmTerminalClose => void setDevice({ confirmTerminalClose })}/>
      </Row>
    </Section>
    <Section title={t("Display", "表示")}>
      <Row title={t("Language", "言語")} id="language"
        description={t("System default follows your OS language.", "システムの既定値は OS の言語に従います。")}
        reset={device.language !== "system" ? () => void setDevice({ language: "system" }) : undefined}>
        <Choice label={t("Language", "言語")} value={device.language}
          choices={[["system", t("System default", "システムのデフォルト")], ["en", "English"], ["ja", "日本語"]]}
          onChange={language => void setDevice({ language })}/>
      </Row>
    </Section>
  </>;
}

function Chat({ device, set }: { device: DeviceSettings; set: (patch: DevicePatch) => Promise<boolean> }) {
  const shortcut = device.sendShortcut;
  const alternate = shortcut === "enter" ? "⌘ + Enter" : shortcut === "mod-enter" ? "⌘ + Shift + Enter"
    : t("⌘ + Enter for one line or ⌘ + Shift + Enter for multiple lines", "1行では ⌘ + Enter、複数行では ⌘ + Shift + Enter");
  const side = device.sideThreadOpenTarget;
  return <>
    <Section title={t("Composer", "入力欄")}>
      <Row title={t("Send shortcut", "送信ショートカット")} id="send-shortcut"
        description={t("Choose when Enter sends a prompt or inserts a new line.", "Enter で送信するか改行するかを選びます。")}
        reset={shortcut !== "enter" ? () => void set({ sendShortcut: "enter" }) : undefined}>
        <Choice label={t("Send shortcut", "送信ショートカット")} value={shortcut}
          choices={[["enter", "Enter"], ["mod-enter-multiline", t("⌘ + Enter for multiline prompts", "複数行のプロンプトでは ⌘ + Enter")],
            ["mod-enter", t("⌘ + Enter always", "常に ⌘ + Enter")]]}
          onChange={sendShortcut => void set({ sendShortcut })}/>
      </Row>
    </Section>
    <Section title={t("Follow-ups", "追加メッセージ")}>
      <Row title={t("Follow-up behavior", "フォローアップの動作")} id="follow-up-behavior"
        description={t(`Queue follow-ups or steer the current run. Press ${alternate} to use the other behavior for one message.`,
          `実行中のエージェントへの追加メッセージをキューに入れるか、現在の実行に反映するかを選びます。${alternate} で1回だけ動作を切り替えられます。`)}
        reset={device.followUpBehavior !== "steer" ? () => void set({ followUpBehavior: "steer" }) : undefined}>
        <Choice label={t("Follow-up behavior", "フォローアップの動作")} value={device.followUpBehavior}
          choices={[["queue", t("Queue", "キュー")], ["steer", t("Steer", "軌道修正")]]}
          onChange={followUpBehavior => void set({ followUpBehavior })}/>
      </Row>
    </Section>
    <Section title={t("Subagents and side chats", "サブエージェントとサイドチャット")}>
      <Row title={t("Open subagents and side chats in", "サブエージェントとサイドチャットを開く場所")} id="side-thread-open-target"
        description={t("⌘-click or middle-click to open in the other location.", "⌘クリックまたは中クリックで、もう一方の場所に開きます。")}
        reset={side !== "panel" ? () => void set({ sideThreadOpenTarget: "panel" }) : undefined}>
        <Choice label={t("Open subagents and side chats in", "サブエージェントとサイドチャットを開く場所")} value={side}
          choices={[["panel", t("Side panel", "サイドパネル")], ["main", t("Main view", "メインビュー")]]}
          onChange={sideThreadOpenTarget => void set({ sideThreadOpenTarget })}/>
      </Row>
    </Section>
  </>;
}

function Diffs({ device, set }: { device: DeviceSettings; set: (patch: DevicePatch) => Promise<boolean> }) {
  return <>
    <Section title={t("Diffs", "差分")}>
      <Row id="hide-whitespace-changes" title={t("Hide whitespace changes", "空白の変更を非表示")}
        description={t("Ignore whitespace-only changes by default in the diff panel.", "差分パネルで空白のみの変更をデフォルトで無視するかどうかを設定します。")}
        reset={!device.ignoreWhitespace ? () => void set({ ignoreWhitespace: true }) : undefined}>
        <Toggle label={t("Hide whitespace changes by default", "デフォルトで空白の変更を非表示")} value={device.ignoreWhitespace}
          onChange={ignoreWhitespace => void set({ ignoreWhitespace })}/>
      </Row>
    </Section>
    <Section title={t("Pull requests", "プルリクエスト")}>
      <Row title={t("Open pull request links in the app", "プルリクエストのリンクをアプリ内で開く")} id="pull-request-links-open-in-app"
        description={t("Open GitHub pull requests in the thread panel. Command-click opens them externally.",
          "GitHub のプルリクエストをスレッドパネルで開きます。⌘クリックで外部ブラウザに開きます。")}
        reset={!device.pullRequestLinksOpenInApp ? () => void set({ pullRequestLinksOpenInApp: true }) : undefined}>
        <Toggle label={t("Open pull request links in the app", "プルリクエストのリンクをアプリ内で開く")}
          value={device.pullRequestLinksOpenInApp} onChange={pullRequestLinksOpenInApp => void set({ pullRequestLinksOpenInApp })}/>
      </Row>
    </Section>
  </>;
}

function Worktrees({ snapshot, set, placeholder }: {
  snapshot: Snapshot; set: (patch: WorkspacePatch) => Promise<boolean>; placeholder?: string;
}) {
  const path = snapshot.workspace.worktreesDirectory ?? "";
  const remote = snapshot.workspace.newWorktreesStartFromRemote ?? true;
  return <Section title={t("Creation", "作成")}>
    <Row title={t("Worktree location", "ワークツリーの場所")} id="storage-worktrees-location"
      description={t("Choose where new worktrees are created. Leave empty to use the HiveVibe Code home folder.",
        "新しいワークツリーを作成する場所を設定します。空欄にすると HiveVibe Code のホームフォルダを使います。")}
      reset={path ? () => void set({ worktreesDirectory: "" }) : undefined}>
      <DraftField label={t("Worktree location", "ワークツリーの場所")} value={path} path
        placeholder={placeholder ?? "~/.hvc/worktrees"} onSave={worktreesDirectory => set({ worktreesDirectory })}/>
    </Row>
    <Row title={t("Start from remote", "リモートを起点にする")} id="start-from-origin"
      description={t("Use the tracked remote branch when available, otherwise use the local branch.", "追跡先のリモートブランチがあれば使い、見つからなければローカルブランチを使います。")}
      reset={!remote ? () => void set({ newWorktreesStartFromRemote: true }) : undefined}>
      <Toggle label={t("Start from remote", "リモートを起点にする")} value={remote}
        onChange={newWorktreesStartFromRemote => void set({ newWorktreesStartFromRemote })}/>
    </Row>
  </Section>;
}

export function SettingsDialog(props: SettingsDialogProps) {
  const { snapshot, invoke, onPage, onClose, onProject, providerInvoke, anchor, slots } = props;
  const page = settingsPage(props.page);
  const [localProjectID, setLocalProject] = useState(props.projectID);
  const projectID = onProject ? props.projectID : localProjectID;
  const workspace = snapshot.workspace;
  const projects = folderProjects(workspace);
  const project = projects.find(p => p.id === projectID);
  const [deviceFallback, setDeviceFallback] = useState(defaultDeviceSettings);
  const device = props.device ?? snapshot.deviceSettings ?? deviceFallback;
  const [error, setError] = useState("");
  const [resetting, setResetting] = useState(false);
  const detail = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLSpanElement>(null);
  const available = (p: SettingsPage) => slots?.[p] != null || !["model", "remote-access", "scheduled-tasks", "browser", "keybindings", "usage"].includes(p);
  const searchRows = [
    ...settingsSearchRows(),
    ...((props.keybindingSearch ?? []).map(({ command, title, keywords }) =>
      ({ page: "keybindings" as const, title, keywords, anchor: command }))),
  ].filter(row => available(row.page)).filter(row => !row.anchor || !(row.anchor === "boring-sidebar-multiline" && !device.groupThreadsByProject)
    && !(["sidebar-device-icon", "sidebar-row-layout"].includes(row.anchor) && !(device.groupThreadsByProject && device.sidebarFolderRowsMultiline))
    && !(["prompt-font", "terminal-font"].includes(row.anchor) && !device.typography.separate)
    && !(row.anchor === "worktree-base" && !newThreadsUseWorktree(workspace, project))
    && !(row.anchor === "project-permissions" && !providerInvoke));
  const changed = changedSettings(workspace, device, props.remoteEnabled);
  const chooseProject = (id?: string) => onProject ? onProject(id) : setLocalProject(id);
  const navigate = (row: SettingsSearchRow) => {
    setError("");
    onPage(row.page, row.anchor);
  };

  useEffect(() => setLocalProject(props.projectID), [props.projectID]);
  useEffect(() => {
    setError("");
    const frame = requestAnimationFrame(() => {
      const target = anchor && document.getElementById(anchor === "browser-custom-search-url" ? "browser-custom-url" : anchor);
      if (target && detail.current?.contains(target)) {
        target.scrollIntoView?.({ block: "center" });
        if (target.matches("input, textarea")) target.focus();
        else target.querySelector<HTMLElement>("input:not([type=hidden]),select,textarea,button")?.focus();
        if (!target.contains(document.activeElement)) target.focus();
      } else {
        detail.current?.scrollTo?.(0, 0);
        if (page === "usage" || !document.activeElement?.closest(".settings-nav-row, .thread-settings-tabs")) heading.current?.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [page, anchor]);

  const save: SaveSettings = async request => {
    setError("");
    try {
      const result = await invoke(request);
      setDeviceFallback(result.device);
      return true;
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : String(problem));
      return false;
    }
  };
  const run: WorkspaceAction = async request => {
    setError("");
    try { await props.workspace(request); return true; }
    catch (problem) {
      setError(problem instanceof Error ? problem.message : String(problem));
      return false;
    }
  };
  const setDevice = (patch: DevicePatch) => save({ action: "device", patch });
  const setWorkspace = (patch: WorkspacePatch) => save({ action: "workspace", patch });
  const reset = () => {
    setResetting(false);
    heading.current?.focus();
    void save({ action: "resetDefaults" });
  };
  const renderPage = () => {
    if (slots?.[page] != null) return slots[page];
    switch (page) {
      case "general": return <General device={device} snapshot={snapshot} setDevice={setDevice} setWorkspace={setWorkspace}/>;
      case "appearance": return <Appearance anchor={anchor} device={device} save={setDevice} providerInvoke={providerInvoke}
        machineName={props.machineName} stage={props.stage}/>;
      case "chat": return <Chat device={device} set={setDevice}/>;
      case "diffs": return <Diffs device={device} set={setDevice}/>;
      case "threads": return projectID && !project ? <p>{t("This project is no longer available.", "このプロジェクトは利用できなくなりました。")}</p>
        : <ThreadsSettings workspace={workspace} projects={projects} project={project} save={save} invoke={invoke}
            anchor={anchor} choose={chooseProject} go={id => onPage("threads", id)}
            providerInvoke={providerInvoke} providerID={props.providerID}/>;
      case "project": return <ProjectSettings key={projectID} snapshot={snapshot} project={project} projectID={projectID}
        choose={chooseProject} save={save} run={run} providerInvoke={providerInvoke} machineName={props.machineName}/>;
      case "source-control": return <SourceControlSettings workspace={workspace} save={save} providerInvoke={providerInvoke}/>;
      case "worktrees": return <Worktrees snapshot={snapshot} set={setWorkspace} placeholder={props.worktreePath}/>;
      case "archived": return <ArchiveSettings key={projectID} snapshot={snapshot} projectID={projectID} run={run}/>;
      case "about": return <About about={props.about} run={run} onWelcome={props.onWelcome} />;
    }
  };
  const showScope = page === "threads" || page === "project" || page === "archived";
  return <AppRouteModal className={page === "usage" ? "settings-dialog settings-usage-dialog" : "settings-dialog"}
    label={page === "usage" ? t("Usage", "使用量") : t("Settings", "設定")} onClose={onClose}>
      {page !== "usage" && <SettingsSidebarNav page={page}
        available={available} searchRows={searchRows} navigate={navigate} />}
      {page === "usage" ? renderPage() : <div className="settings-main">
        <header className="settings-header flex h-12 shrink-0 items-center gap-3 border-b ps-5 pe-2">
          <WorkspaceBreadcrumb ariaLabel={t("Settings breadcrumb", "設定の階層")}>
            <WorkspaceBreadcrumbItem>{t("Settings", "設定")}</WorkspaceBreadcrumbItem>
            <WorkspaceBreadcrumbSeparator/>
            <WorkspaceBreadcrumbItem current className="truncate">
              <span ref={heading} tabIndex={-1} className="settings-heading truncate outline-none">{pageTitle(page)}</span>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
          <div className="ms-auto flex shrink-0 items-center gap-1">
            {page === "general" && <Button variant="ghost-muted" size="xs" disabled={!changed.length}
              onClick={() => setResetting(true)}><RotateCcw/>{t("Restore device defaults", "デバイスのデフォルトに戻す")}</Button>}
            <Tooltip>
              <TooltipTrigger render={<DialogClose aria-label={t("Close settings", "設定を閉じる")}
                render={<Button size="icon-sm" variant="ghost" className="settings-close" />} />}>
                <X/>
              </TooltipTrigger>
              <TooltipPopup side="bottom">{t("Close (Esc)", "閉じる (Esc)")}</TooltipPopup>
            </Tooltip>
          </div>
        </header>
        <ScrollArea className="settings-scroll" viewportRef={detail} focusRing={false} observeContent>
          <div className="settings-detail" data-page={page}>
            {error && <p className="settings-error" role="alert">{error}</p>}
            {page === "threads" && <ThreadTabs anchor={anchor} go={id => onPage("threads", id)}/>}
            {showScope && <SettingsScopeSentence projects={projects} projectID={projectID} machine={props.machineName} threads={page === "threads"}
              choose={id => { setError(""); chooseProject(id); }} />}
            {renderPage()}
          </div>
        </ScrollArea>
      </div>}
      {resetting && <ConfirmBox title={t("Restore default settings?", "設定を既定値に戻しますか？")}
        description={t(`These settings will be reset. ${changed.join(", ")}.`, `次の設定をリセットします。${changed.join("、")}。`)}
        cancel={() => { setResetting(false); heading.current?.focus(); }} confirm={reset}/>}
  </AppRouteModal>;
}
