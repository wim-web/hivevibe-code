import type { Workspace } from "../domain";
import { t } from "../i18n";
import { defaultDeviceSettings, defaultSnoozeOptions, type DeviceSettings } from "./contract";

type Resettable<T> = { label: () => string; changed: (value: T) => boolean; reset: (value: T) => void };

const deviceField = <K extends keyof DeviceSettings>(key: K, label: () => string): Resettable<DeviceSettings> => ({
  label,
  changed: value => JSON.stringify(value[key]) !== JSON.stringify(defaultDeviceSettings[key]),
  reset: value => { value[key] = structuredClone(defaultDeviceSettings[key]); },
});

const font = (family: "sans" | "composer" | "code" | "terminal",
  size: "interfaceSize" | "promptSize" | "codeSize" | "terminalSize", label: () => string): Resettable<DeviceSettings> => ({
  label,
  changed: ({ typography }) => typography[family] !== "" || typography[size] !== defaultDeviceSettings.typography[size],
  reset: ({ typography }) => {
    typography[family] = "";
    typography[size] = defaultDeviceSettings.typography[size];
  },
});

const deviceDefaults: Resettable<DeviceSettings>[] = [
  deviceField("colorScheme", () => t("Color scheme", "配色モード")),
  deviceField("chatWidth", () => t("Chat width", "チャットの幅")),
  deviceField("sidebarDeviceIcon", () => t("Sidebar device icon", "サイドバーの端末アイコン")),
  deviceField("sidebarRowLayout", () => t("Sidebar thread layout", "サイドバーのスレッド表示")),
  { label: () => t("Theme", "テーマ"),
    changed: d => d.lightTheme !== "t3-code" || d.darkTheme !== "t3-code",
    reset: d => { d.lightTheme = d.darkTheme = "t3-code"; } },
  deviceField("environmentIdentification", () => t("Environment identification", "環境の識別")),
  font("sans", "interfaceSize", () => t("Interface font", "インターフェイスのフォント")),
  font("composer", "promptSize", () => t("Prompt font", "プロンプトのフォント")),
  font("code", "codeSize", () => t("Code font", "コードのフォント")),
  font("terminal", "terminalSize", () => t("Terminal font", "ターミナルのフォント")),
  deviceField("pullRequestLinksOpenInApp", () => t("Open pull request links in the app", "プルリクエストのリンクをアプリ内で開く")),
  deviceField("wordWrap", () => t("Word wrap", "折り返し")),
  deviceField("ignoreWhitespace", () => t("Hide whitespace changes", "空白の変更を隠す")),
  deviceField("sendShortcut", () => t("Send shortcut", "送信ショートカット")),
  deviceField("followUpBehavior", () => t("Follow-up behavior", "追加メッセージの動作")),
  deviceField("sideThreadOpenTarget", () => t("Open subagents and side chats in", "サブエージェントとサイドチャットを開く場所")),
  deviceField("confirmTerminalClose", () => t("Terminal close confirmation", "ターミナルを閉じるときの確認")),
  deviceField("browserSearch", () => t("Search engine", "検索エンジン")),
];

const indexField = (key: keyof Workspace, label: () => string, changed: (workspace: Workspace) => boolean): Resettable<Workspace> => ({
  label, changed, reset: workspace => { delete workspace[key]; },
});

type PullRequestPreferences = NonNullable<Workspace["threadPullRequestPreferences"]>;
const pullRequestField = (key: keyof PullRequestPreferences, label: () => string, changed: (preferences: PullRequestPreferences) => boolean): Resettable<Workspace> => ({
  label,
  changed: workspace => !!workspace.threadPullRequestPreferences && changed(workspace.threadPullRequestPreferences),
  reset: workspace => { delete workspace.threadPullRequestPreferences?.[key]; },
});

const workspaceDefaults: Resettable<Workspace>[] = [
  indexField("snoozeOptions", () => t("Snooze options", "スヌーズの選択肢"),
    w => w.snoozeOptions != null && JSON.stringify(w.snoozeOptions) !== JSON.stringify(defaultSnoozeOptions)),
  indexField("newThreadModelPriority", () => t("Start new threads with", "新規スレッドで使うモデル"), w => w.newThreadModelPriority != null),
  { label: () => t("New thread mode", "新規スレッドのモード"), changed: w => w.defaultThreadEnvMode != null,
    reset: w => { delete w.defaultThreadEnvMode; delete w.defaultThreadEnvCow; } },
  indexField("newWorktreesStartFromRemote", () => t("Start from remote", "リモートを起点にする"), w => w.newWorktreesStartFromRemote === false),
  indexField("addProjectBaseDirectory", () => t("Add project base directory", "プロジェクトを追加する基準フォルダ"), w => !!w.addProjectBaseDirectory),
  indexField("responseStreamingMode", () => t("Response streaming", "応答のストリーミング"), w => !!w.responseStreamingMode),
  indexField("threadTitles", () => t("Automatic thread titles", "スレッド名の自動生成"), w =>
    !!w.threadTitles && (w.threadTitles.enabled || w.threadTitles.interval !== 0 || !!w.threadTitles.model)),
  indexField("confirmThreadArchive", () => t("Archive confirmation", "アーカイブ前の確認"), w => w.confirmThreadArchive === true),
  pullRequestField("watchNewLinksEnabled", () => t("Automatically watch linked pull requests", "リンクしたプルリクエストを自動で監視する"), p => p.watchNewLinksEnabled === true),
  pullRequestField("watchReactions", () => t("Watched pull request changes", "監視中のプルリクエストの変更"), p => p.watchReactions != null),
  pullRequestField("proactivePanels", () => t("Proactive pull request panels", "プルリクエストパネルを自動で開く"), p => p.proactivePanels === true),
  pullRequestField("settleOnMerge", () => t("Auto-settle merged threads", "マージ済みのスレッドを自動で整理"), p => p.settleOnMerge === false),
  pullRequestField("inactivityDays", () => t("Auto-settle inactive threads", "非アクティブなスレッドを自動で整理"), p => p.inactivityDays != null),
  pullRequestField("keepPullRequests", () => t("Keep threads with a linked pull request", "プルリクエスト付きのスレッドを維持"), p => p.keepPullRequests === true),
  indexField("toolsWithoutApproval", () => t("Tool approvals", "ツールの承認"), w => !!w.toolsWithoutApproval?.length),
];

export function changedSettings(workspace: Workspace, device: DeviceSettings, remoteEnabled = false) {
  return [
    ...deviceDefaults.filter(row => row.changed(device)).map(row => row.label()),
    ...changedWorkspaceDefaults(workspace),
    ...(remoteEnabled ? [t("Remote access", "リモートアクセス")] : []),
  ];
}

export function changedWorkspaceDefaults(workspace: Workspace) {
  return workspaceDefaults.filter(row => row.changed(workspace)).map(row => row.label());
}

export function resetWorkspaceDefaults(workspace: Workspace) {
  for (const row of workspaceDefaults) if (row.changed(workspace)) row.reset(workspace);
}

export function restoredDeviceDefaults(device: DeviceSettings) {
  const copy = structuredClone(device);
  for (const row of deviceDefaults) if (row.changed(copy)) row.reset(copy);
  return copy;
}
