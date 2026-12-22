import {
  Archive, BarChart3, CalendarClock, Bot, FolderTree, GitBranch, Globe, Info, Keyboard, PanelsTopLeft, MessageSquareText,
  MessagesSquare, Palette, FileDiff, Smartphone, Settings2,
} from "lucide-react";
import { t } from "../i18n";
import type { SettingsPage } from "./contract";

const pages = {
  general: ["General", "一般", Settings2],
  appearance: ["Appearance", "外観", Palette],
  chat: ["Chat", "チャット", MessageSquareText],
  diffs: ["Diffs & pull requests", "差分とプルリクエスト", FileDiff],
  keybindings: ["Keybindings", "キーボードショートカット", Keyboard, "キーバインド"],
  model: ["Providers", "プロバイダー", Bot, "model settings"],
  threads: ["Threads", "スレッド", MessagesSquare],
  "scheduled-tasks": ["Scheduled tasks", "スケジュールタスク", CalendarClock, "automation スケジュール済みタスク"],
  browser: ["Browser", "ブラウザー", Globe],
  "remote-access": ["Remote access", "リモートアクセス", Smartphone],
  project: ["Projects", "プロジェクト", PanelsTopLeft, "project overview"],
  "source-control": ["Source control & issues", "ソース管理と Issue", GitBranch, "git イシュー"],
  worktrees: ["Worktrees", "ワークツリー", FolderTree],
  about: ["About", "このアプリについて", Info],
  archived: ["Archive", "アーカイブ", Archive, "archived threads"],
  usage: ["Usage", "利用状況", BarChart3],
} as const;
export const groupPages = [
  [null, ["general", "appearance", "chat", "diffs", "keybindings"]],
  [["Agents", "エージェント"], ["model", "threads", "browser", "remote-access", "scheduled-tasks"]],
  [["Code", "コード"], ["project", "source-control", "worktrees"]],
  [["Other", "その他"], ["about", "archived"]],
] as const;

export function settingsPage(page: string): SettingsPage {
  if (Object.hasOwn(pages, page)) return page as SettingsPage;
  switch (page) {
    case "providers": return "model";
    case "remote": return "remote-access";
    case "automation":
    case "tasks": return "scheduled-tasks";
    case "archive": return "archived";
    case "projects": return "project";
    default: return "general";
  }
}

export function pageTitle(page: SettingsPage) {
  const [en, ja] = pages[page];
  return t(en, ja);
}
export const pageIcon = (page: SettingsPage) => pages[page][2];

const rows: readonly (readonly [SettingsPage, string, string, string, string?])[] = [
  ["general", "archive-confirmation", "Archive confirmation", "アーカイブ前の確認"],
  ["general", "terminal-close-confirmation", "Terminal close confirmation", "ターミナルを閉じるときの確認"],
  ["general", "language", "Language", "言語", "Locale Japanese English 日本語"],
  ["appearance", "appearance-color-scheme", "Color scheme", "配色モード", "system light dark"],
  ["appearance", "theme", "Themes", "テーマ", "T3 Code Grove Ember Iris Ocean"],
  ["appearance", "appearance-chat-width", "Chat width", "チャットの幅"],
  ["appearance", "thread-details-items", "Thread details", "スレッドの詳細"],
  ["appearance", "sidebar-limits", "Usage limits in sidebar", "サイドバーの利用上限"],
  ["appearance", "boring-sidebar", "Group sidebar by project", "サイドバーをプロジェクトごとにまとめる", "folders"],
  ["appearance", "boring-sidebar-multiline", "Separate icon and title rows", "アイコン行とタイトル行に分ける", "Two-line folder rows フォルダの行を2行にする sidebar hover サイドバー ホバー"],
  ["appearance", "sidebar-device-icon", "Sidebar device icon", "サイドバーの端末アイコン", "MacBook laptop computer マシン"],
  ["appearance", "sidebar-row-layout", "Sidebar thread layout", "サイドバーのスレッド表示", "icons hover quote settle title spacing ホバー アイコン 引用 対応済み タイトル 余白"],
  ["appearance", "environment-identification", "Environment identification", "環境の識別", "artwork Dev Nightly"],
  ["appearance", "separate-fonts", "Separate fonts", "フォントを個別に設定"],
  ["appearance", "interface-font", "Interface font", "インターフェイスのフォント", "typography size"],
  ["appearance", "prompt-font", "Prompt font", "プロンプトのフォント", "typography size composer"],
  ["appearance", "code-font", "Code font", "コードのフォント", "typography size monospace"],
  ["appearance", "terminal-font", "Terminal font", "ターミナルのフォント", "typography size"],
  ["appearance", "font-smoothing", "Font smoothing", "フォントのスムージング"],
  ["chat", "send-shortcut", "Send shortcut", "送信ショートカット", "Enter Return"],
  ["chat", "follow-up-behavior", "Follow-up behavior", "フォローアップの動作", "queue steer"],
  ["chat", "side-thread-open-target", "Open subagents and side chats in", "サブエージェントとサイドチャットを開く場所"],
  ["diffs", "pull-request-links-open-in-app", "Open pull request links in the app", "プルリクエストのリンクをアプリ内で開く"],
  ["diffs", "hide-whitespace-changes", "Hide whitespace changes", "空白の変更を隠す"],
  ["appearance", "word-wrap", "Word wrap", "折り返し"],
  ["threads", "add-project-starts-in", "Add project starts in", "プロジェクト追加の開始フォルダ"],
  ["threads", "default-model", "Model", "モデル", "default provider new threads"],
  ["threads", "new-thread-model", "Start new threads with", "新規スレッドで使うモデル", "last picked model default project"],
  ["threads", "new-threads", "New thread mode", "新規スレッドのモード", "local worktree"],
  ["threads", "worktree-base", "New worktree base", "新規ワークツリーの起点", "remote local リモート ローカル"],
  ["threads", "project-permissions", "Project permissions", "プロジェクトの権限"],
  ["threads", "response-streaming", "Response streaming", "応答のストリーミング"],
  ["threads", "automatic-thread-titles", "Automatic thread titles", "スレッド名の自動生成"],
  ["threads", "thread-title-interval", "Thread title update interval", "スレッド名の更新間隔"],
  ["threads", "thread-title-model", "Thread title model", "スレッド名を生成するモデル"],
  ["threads", "snooze-options", "Snooze options", "スヌーズの選択肢"],
  ["threads", "tool-approvals", "Tool approvals", "ツールの承認"],
  ["threads", "watch-new-pull-request-links", "Automatically watch linked pull requests", "リンクしたプルリクエストを自動で監視する"],
  ["threads", "pull-request-watch-reactions", "Watched pull request changes", "監視中のプルリクエストの変更"],
  ["threads", "proactive-pull-request-panels", "Proactive pull request panels", "プルリクエストパネルを自動で開く"],
  ["threads", "auto-settle-merged-threads", "Auto-settle merged threads", "マージ済みのスレッドを自動で整理"],
  ["threads", "auto-settle-inactive-threads", "Auto-settle inactive threads", "非アクティブなスレッドを自動で整理"],
  ["threads", "auto-settle-keep-pull-requests", "Keep threads with a linked pull request", "プルリクエスト付きのスレッドを維持"],
  ["model", "provider-permissions", "Base permissions", "プロバイダーの権限"],
  ["model", "provider-account-sign-in", "Provider account sign-in", "プロバイダーのアカウントにログイン"],
  ["model", "key-input", "API key", "API キー"],
  ["model", "endpoint", "Local endpoint", "ローカルのエンドポイント"],
  ["model", "context-window", "Context window", "コンテキストウィンドウ"],
  ["model", "compact-idle-threads", "Compact idle threads", "アイドル中のスレッドを圧縮"],
  ["source-control", "commit-writing-style", "Commit and pull request writing", "コミットとプルリクエストの文章"],
  ["source-control", "source-control-writer-model", "Source control writer model", "ソース管理の文章を生成するモデル"],
  ["source-control", "review-guides", "Review guides", "レビューガイド"],
  ["worktrees", "storage-worktrees-location", "Worktree location", "ワークツリーの場所", "folder path directory"],
  ["worktrees", "start-from-origin", "Start from remote", "リモートを起点にする"],
  ["browser", "browser-search-engine", "Search engine", "検索エンジン"],
  ["browser", "browser-custom-search-url", "Custom search URL", "カスタム検索URL"],
  ["archived", "archive", "Archived threads", "アーカイブ済みのスレッド", "restore unarchive"],
  ["about", "app-version", "Version", "バージョン"],
  ["about", "welcome-page", "Welcome page", "ようこそページ"],
];

export interface SettingsSearchRow {
  page: SettingsPage;
  title: string;
  keywords?: string;
  anchor?: string;
}
export function settingsSearchRows(): SettingsSearchRow[] {
  return [
    ...Object.entries(pages).map(([page, [en, ja, , aliases]]) => ({
      page: page as SettingsPage, title: t(en, ja), keywords: [en, ja, aliases].filter(Boolean).join(" "),
    })),
    ...rows.map(([page, anchor, en, ja, keywords]) => ({
      page, anchor, title: t(en, ja), keywords: [en, ja, keywords].filter(Boolean).join(" "),
    })),
  ];
}

export function searchSettings(query: string, rows: SettingsSearchRow[]) {
  const tokens = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return [];
  return rows.flatMap(row => {
    const title = row.title.toLocaleLowerCase();
    const corpus = [title, row.keywords, pageTitle(row.page)].join(" ").toLocaleLowerCase();
    if (!tokens.every(word => corpus.includes(word))) return [];
    const score = tokens.reduce((total, word) => total + (title.startsWith(word) ? 4 : title.includes(word) ? 2 : 0), 0);
    return [{ row, score }];
  }).sort((a, b) => b.score - a.score).map(({ row }) => row);
}
