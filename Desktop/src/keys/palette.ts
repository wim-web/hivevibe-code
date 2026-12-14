import type { MessageHit } from "../commands";
import { selected, type Project, type Snapshot } from "../domain";
import type { FileSearchEntry } from "../files/contract";
import { t } from "../i18n";
import { pageTitle } from "../settings/navigation";
import type { SettingsPage } from "../settings/contract";
import { projectTitle, sidebarProjects } from "../sidebar/model";
import { draftListing, sidebarRows, type Row } from "../threads";
import { threadJumps, type KeyCommand } from "./commands";
import type { KeybindingState } from "./contract";
import { buildKeybindingSearchRows } from "./rows";

export type PaletteMode = "default" | "projects" | "files" | "contents";

export type PaletteAction =
  | { kind: "newThread"; projectID: string | null }
  | { kind: "addProject" }
  | { kind: "home" }
  | { kind: "settings"; page?: SettingsPage; projectID?: string; keybinding?: KeyCommand; anchor?: string }
  | { kind: "project"; projectID: string }
  | { kind: "thread"; threadID: string }
  | { kind: "message"; threadID: string; messageID: string; query: string }
  | { kind: "findThread"; threadID: string }
  | { kind: "findBrowser" }
  | { kind: "file"; threadID: string; path: string; line?: number }
  | { kind: "pinProject"; projectID: string; pinned: boolean };

export interface PaletteSetting {
  page: SettingsPage;
  title: string;
  keywords?: string;
  anchor?: string;
  projectID?: string;
}

export interface PaletteContext {
  browserFind?: boolean;
  settings?: readonly PaletteSetting[];
}

type PaletteSelection = PaletteAction | { kind: "chooseProject" } | { kind: "search"; mode: "files" | "contents" };
export type PaletteIcon = "chat" | "message" | "folder" | "new" | "add" | "settings" | "home" | "find" | "file" | "fileFind";

export interface PaletteRow {
  id: string;
  action: PaletteSelection;
  icon: PaletteIcon;
  title: string;
  english?: string;
  detail?: string;
  keywords?: string;
  pinProject?: Project;
  shortcut?: KeyCommand;
  timestamp?: number;
  matchRanges?: FileSearchEntry["matchRanges"];
}

type Group = "actions" | "projects" | "threads" | "recentThreads" | "settings" | "messages" | "files" | "matches";
export interface PaletteGroup {
  kind: Group;
  title: string;
  rows: PaletteRow[];
}

export const paletteToggles = {
  "commandPalette.toggle": "default",
  "filePicker.toggle": "files",
  "projectSearch.toggle": "contents",
} as const satisfies Partial<Record<KeyCommand, PaletteMode>>;

const groupTitles = {
  actions: ["Actions", "アクション"], projects: ["Projects", "プロジェクト"],
  threads: ["Threads", "スレッド"], recentThreads: ["Recent Threads", "最近のスレッド"],
  settings: ["Settings", "設定"], messages: ["In messages", "メッセージ内"],
  files: ["Files", "ファイル"], matches: ["Matches", "一致"],
} as const satisfies Record<Group, readonly [string, string]>;

function group(kind: Group, rows: PaletteRow[], title = t(groupTitles[kind][0], groupTitles[kind][1])): PaletteGroup {
  return { kind, title, rows };
}

const fold = (value: string) => value.normalize("NFKD").replace(/\p{M}/gu, "").toLocaleLowerCase();

export function messageQuery(query: string): string {
  const trimmed = query.trim();
  return (trimmed.match(/^"([^"]+)"$/)?.[1] ?? trimmed).trim();
}

export function rankPaletteRows(query: string, rows: readonly PaletteRow[]): PaletteRow[] {
  const trimmed = query.trim();
  const quoted = trimmed.match(/^"([^"]+)"$/);
  const phrase = fold(messageQuery(query)).split(/\s+/).join(" ");
  if (!phrase) return [...rows];
  const words = quoted ? [phrase] : phrase.split(" ");
  return rows.flatMap(row => {
    const labels = [fold(row.title), fold(row.english ?? row.title)];
    const rank = labels.includes(phrase) ? 0 : labels.some(label => label.startsWith(phrase)) ? 1
      : labels.some(label => words.every(word => label.includes(word))) ? 2
      : words.every(word => fold([row.title, row.english, row.detail, row.keywords].filter(Boolean).join(" ")).includes(word)) ? 3 : null;
    return rank === null ? [] : [{ row, rank }];
  }).sort((a, b) => a.rank - b.rank).map(({ row }) => row);
}

function actionRow(
  id: string, english: string, japanese: string, icon: PaletteIcon,
  action: PaletteSelection, keywords?: string, shortcut?: KeyCommand,
): PaletteRow {
  return { id, title: t(english, japanese), english, icon, action, keywords, shortcut };
}

function preferredProject(snapshot: Snapshot, projects: readonly Project[]) {
  const { project } = selected(snapshot.workspace);
  return project ?? projects.find(item => item.id === snapshot.workspace.lastUsedProject) ?? projects[0];
}

export function chooserRows(snapshot: Snapshot): PaletteRow[] {
  const projects = sidebarProjects(snapshot.workspace);
  const preferred = preferredProject(snapshot, projects);
  const { project: activeProject } = selected(snapshot.workspace);
  const folders = projects.filter(project => !project.kind);
  const ordered = preferred && !preferred.kind
    ? [preferred, ...folders.filter(project => project.id !== preferred.id)] : folders;
  const rows = ordered.map((project, index): PaletteRow => ({
    id: `new:${project.id}`, title: project.title, icon: "folder", pinProject: project,
    detail: [project.id === activeProject?.id ? t("Current", "現在") : undefined, t("Local", "ローカル"), project.path].filter(Boolean).join(" · "),
    action: { kind: "newThread", projectID: project.id }, shortcut: threadJumps[index],
  }));
  const scratch = projects.find(project => project.kind === "scratch" && project.pinned);
  const scratchIndex = scratch ? projects.indexOf(scratch) : -1;
  const beforeScratch = new Set(projects.slice(0, scratchIndex).map(project => project.id));
  const insertAt = preferred?.kind ? 0 : scratchIndex >= 0
    ? ordered.filter(project => project.id === preferred?.id || beforeScratch.has(project.id)).length
    : Math.min(ordered.length, ordered.filter(project => project.pinned).length + 1);
  rows.splice(insertAt, 0, actionRow(
    "scratch", "No project", "プロジェクトなし", "chat", { kind: "newThread", projectID: null },
    "without project none scratch", "chat.newWithoutProject",
  ));
  return rows;
}

function actionRows(snapshot: Snapshot, context: PaletteContext, filesAvailable: boolean): PaletteRow[] {
  const { project, thread } = selected(snapshot.workspace);
  const projects = sidebarProjects(snapshot.workspace);
  const preferred = preferredProject(snapshot, projects);
  const title = preferred ? projectTitle(preferred) : "";
  const rows: PaletteRow[] = [];
  if (preferred) rows.push(actionRow("new-current", `New thread in ${title}`, `${title} で新しいスレッド`, "new",
    { kind: "newThread", projectID: preferred.kind ? null : preferred.id }, "chat create draft", "chat.newLocal"));
  if (projects.length) rows.push(actionRow("choose-project", "New thread in…", "新しいスレッドの作成先...",
    "new", { kind: "chooseProject" }, "new thread project pick choose select"));
  rows.push(actionRow("new-scratch", "New thread without a project", "プロジェクトなしで新しいスレッド", "chat",
    { kind: "newThread", projectID: null }, "no project scratch chat", "chat.newWithoutProject"));
  if (thread) rows.push(actionRow("find-thread", "Find in current thread", "現在のスレッド内を検索", "find",
    { kind: "findThread", threadID: thread.id }, "search messages", "chat.find"));
  if (context.browserFind) rows.push(actionRow("find-browser", "Find on page in browser", "ブラウザーのページ内を検索", "find",
    { kind: "findBrowser" }, "find search browser preview page", "preview.find"));
  if (filesAvailable) {
    rows.push(actionRow("go-to-file", "Go to file", "ファイルに移動", "file",
      { kind: "search", mode: "files" }, "open file file picker find file quick open", "filePicker.toggle"));
    rows.push(actionRow("search-contents", "Search project contents", "プロジェクトの内容を検索", "fileFind",
      { kind: "search", mode: "contents" }, "find in files grep content search text search", "projectSearch.toggle"));
  }
  rows.push(actionRow("add-project", "Add project", "プロジェクトを追加", "add", { kind: "addProject" },
    "open local folder directory repository new project"));
  if (project) rows.push(actionRow("home", "Go to home", "ホームへ移動", "home", { kind: "home" }));
  rows.push(actionRow("settings", "Open settings", "設定を開く", "settings", { kind: "settings" },
    "settings preferences configuration"));
  if (project && !project.kind) rows.push({
    ...actionRow("project-settings", "Project settings", "プロジェクト設定", "folder",
      { kind: "settings", page: "project", projectID: project.id }, "overview name folder path checkout model pin"),
    detail: project.title,
  });
  return rows;
}

function paletteThreads(snapshot: Snapshot): Row[] {
  const { shelves } = sidebarRows({ ...snapshot, draftListing: undefined });
  return Object.values(shelves).flat().filter(({ thread }) => !thread.providerSubagent &&
    (!thread.isDraft || draftListing(thread)?.listed)).sort((a, b) => (b.thread.lastActiveAt ?? 0) - (a.thread.lastActiveAt ?? 0));
}

function threadRow({ project, thread, title }: Row): PaletteRow {
  return {
    id: `thread:${thread.id}`, title, detail: projectTitle(project),
    timestamp: thread.lastActiveAt, icon: "chat", action: { kind: "thread", threadID: thread.id },
  };
}

export function candidateMessageThreads(snapshot: Snapshot, query: string): string[] {
  const search = messageQuery(query);
  if (query.startsWith(">") || search.length < 2 || search.length > 500) return [];
  return paletteThreads(snapshot).filter(row => rankPaletteRows(query, [threadRow(row)]).length === 0).map(({ thread }) => thread.id);
}

export function paletteGroups(input: {
  snapshot: Snapshot;
  mode: "default" | "projects";
  query: string;
  context?: PaletteContext;
  bindings?: KeybindingState;
  hits?: readonly MessageHit[];
  chooserOrder?: readonly string[];
  filesAvailable?: boolean;
}): PaletteGroup[] {
  const { snapshot, mode, query, context = {}, bindings, hits, chooserOrder, filesAvailable = true } = input;
  const { project, thread } = selected(snapshot.workspace);
  if (mode === "projects") {
    let choices = chooserRows(snapshot);
    if (chooserOrder) {
      const ranks = new Map(chooserOrder.map((id, index) => [id, index]));
      choices = choices.sort((a, b) => (ranks.get(a.id) ?? ranks.size) - (ranks.get(b.id) ?? ranks.size));
      let folderIndex = 0;
      choices = choices.map(row => row.pinProject ? { ...row, shortcut: threadJumps[folderIndex++] } : row);
    }
    return [group("projects", rankPaletteRows(query, choices))].filter(entry => entry.rows.length);
  }
  const actions = actionRows(snapshot, context, filesAvailable);
  if (query.startsWith(">")) return [group("actions", rankPaletteRows(query.slice(1), actions))].filter(entry => entry.rows.length);
  const rows = paletteThreads(snapshot);
  const threadRows = rows.map(threadRow);
  if (!query.trim()) return [
    group("actions", actions), group("recentThreads", threadRows.filter(row => row.id !== `thread:${thread?.id}`).slice(0, 12)),
  ].filter(entry => entry.rows.length);

  const projects = sidebarProjects(snapshot.workspace);
  const hasScope = projects.some(row => row.inSidebarScope);
  const projectRows = projects.filter(row => !row.kind && (!hasScope || row.inSidebarScope)).map((row): PaletteRow => ({
    id: `project:${row.id}`, title: row.title, detail: row.path, icon: "folder",
    action: { kind: "project", projectID: row.id },
  }));
  const settings = (context.settings ?? []).filter(row => row.page !== "project" || project && !project.kind)
    .map((row): PaletteRow => ({
      id: `setting:${row.page}:${row.anchor ?? ""}`, title: row.title, keywords: row.keywords,
      icon: "settings", detail: row.anchor ? pageTitle(row.page) : t("Settings", "設定"),
      action: {
        kind: "settings", page: row.page, anchor: row.anchor,
        projectID: row.projectID ?? (row.page === "project" ? project?.id : undefined),
      },
    }));
  settings.push(...buildKeybindingSearchRows(bindings).map(({ command, title, keywords }): PaletteRow => ({
    id: `keybinding:${command}`, title, keywords, icon: "settings",
    detail: t("Settings · Keybindings", "設定 · キーバインド"),
    action: { kind: "settings", page: "keybindings", keybinding: command },
  })));

  const ranked = rankPaletteRows(query, [...actions, ...threadRows, ...projectRows, ...settings]);
  const grouped = new Map<Group, PaletteGroup>();
  for (const row of ranked) {
    const kind = row.id.startsWith("thread:") ? "threads" : row.id.startsWith("project:") ? "projects"
      : row.id.startsWith("setting:") || row.id.startsWith("keybinding:") ? "settings" : "actions";
    if (!grouped.has(kind)) grouped.set(kind, group(kind, []));
    grouped.get(kind)!.rows.push(row);
  }
  if (hits?.length) {
    const alreadyShown = new Set(grouped.get("threads")?.rows.map(row => row.id));
    const byThread = new Map(rows.map(row => [row.thread.id, row]));
    const messages = new Map<string, PaletteRow>();
    for (const hit of hits) {
      const row = byThread.get(hit.threadID);
      if (!row || messages.has(hit.threadID) || alreadyShown.has(`thread:${hit.threadID}`)) continue;
      messages.set(hit.threadID, {
        id: `message:${hit.threadID}:${hit.messageID}`, title: row.title, detail: hit.excerpt,
        icon: "message",
        action: { kind: "message", threadID: hit.threadID, messageID: hit.messageID, query: messageQuery(query) },
      });
      if (messages.size >= 10) break;
    }
    if (messages.size) grouped.set("messages", group("messages", [...messages.values()]));
  }
  return [...grouped.values()];
}

export function filePaletteGroup(mode: "files" | "contents", threadID: string, entries: readonly FileSearchEntry[], projectName?: string) {
  return group(mode === "files" ? "files" : "matches", entries.map((entry): PaletteRow => ({
    id: `file:${entry.path}:${entry.line ?? ""}`,
    title: entry.line == null ? entry.name : `${entry.path}:${entry.line}`,
    detail: entry.snippet ?? entry.path, matchRanges: entry.matchRanges,
    icon: entry.kind === "directory" ? "folder" : "file",
    action: { kind: "file", threadID, path: entry.path, line: entry.line },
  })), mode === "files" ? projectName : undefined);
}
