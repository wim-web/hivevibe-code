import { t } from "../i18n";
import { linkID, maxLinkLength, maxPromptLength, previewScheme, type LinkScheme, type PromptLink, type SettingsLink, type WorkspaceLink } from "./contract";

// Sanitization and repository syntax from packages/shared/src/promptLinks.ts, T3 Code v0.1.12 (MIT).
const hiddenCharacters = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B\u200C\u200E\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0D\uFEFF\uFFA0\uFFF0-\uFFFB\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{E0000}-\u{E0FFF}]/gu;

function isEmojiPart(character?: string) {
  const point = character?.codePointAt(0);
  return point !== undefined && ((point >= 0x1f000 && point <= 0x1faff) || (point >= 0x2190 && point <= 0x2bff) || point === 0xfe0f);
}

export function sanitizePrompt(raw: string) {
  const lines = raw.replace(/\r\n?|[\u2028\u2029]/g, "\n");
  const visible = lines.replace(hiddenCharacters, "");
  const scalars = Array.from(visible);
  const text = scalars.filter((character, index) => character !== "\u200D" ||
    (isEmojiPart(scalars[index - 1]) && isEmojiPart(scalars[index + 1]))).join("");
  return { prompt: text.trim(), removedHiddenCharacters: text.length !== lines.length };
}

function repositoryOf(owner: string, name: string) {
  const repo = name.replace(/\.git$/i, "");
  if (/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(owner) && /^[A-Za-z0-9._-]{1,100}$/.test(repo) && !/^\.+$/.test(repo)
      && !/[\s\p{Cc}]/u.test(owner + repo)) return (owner + "/" + repo).toLowerCase();
}

function parseRepository(raw: string) {
  const value = raw.trim();
  const match = /^https?:\/\/(?:www\.)?github\.com\/([^/?#]+)\/([^/?#]+)\/?$/i.exec(value) ?? /^([^/\s]+)\/([^/\s]+)$/.exec(value);
  if (match?.[1] && match[2]) return repositoryOf(match[1], match[2]);
}

export function parsePullRequest(raw: string): { repository: string; number: number; url: string } | undefined {
  const value = raw.trim();
  const match = /^https?:\/\/(?:www\.)?github\.com\/([^/?#]+)\/([^/?#]+)\/pull\/(\d+)(?:[/?#].*)?$/i.exec(value)
    ?? /^([^/\s#]+)\/([^/\s#]+)[/#](\d+)$/.exec(value);
  if (!match?.[1] || !match[2] || !match[3]) return;
  const repository = repositoryOf(match[1], match[2]);
  const number = Number(match[3]);
  if (repository && Number.isSafeInteger(number) && number > 0) {
    return { repository, number, url: `https://github.com/${repository}/pull/${number}` };
  }
}

function invalidPrompt() {
  return new Error(t("This prompt link is invalid.", "このプロンプトリンクは無効です。"));
}

function decodeField(value: string) {
  try { return decodeURIComponent(value.replaceAll("+", " ")); }
  catch { throw invalidPrompt(); }
}

function parsePromptRoute(route: string): PromptLink {
  if (!route.startsWith("/v1?") || route.includes("#")) throw invalidPrompt();
  const fields = new Map<string, string>();
  for (const part of route.slice(4).split("&")) {
    if (!part) continue;
    const equals = part.indexOf("=");
    if (equals === -1) throw invalidPrompt();
    const key = decodeField(part.slice(0, equals));
    if (fields.has(key)) throw invalidPrompt();
    fields.set(key, decodeField(part.slice(equals + 1)));
  }
  const raw = fields.get("prompt") ?? "";
  if (raw.length > maxPromptLength) throw new Error(t("This prompt exceeds the 8,000 character limit.", "プロンプトが8,000文字の上限を超えています。"));
  const prompt = sanitizePrompt(raw);
  if (!prompt.prompt && prompt.removedHiddenCharacters) {
    throw new Error(t("This prompt contains only hidden characters.", "プロンプトには不可視文字しか含まれていません。"));
  }
  const pr = fields.get("pr");
  if (pr !== undefined) {
    const reference = parsePullRequest(pr);
    if (!reference) throw new Error(t("This link names a pull request HiveVibe Code couldn’t read.", "リンク先のプルリクエストを読み込めませんでした。"));
    return { kind: "pullRequest", ...reference, ...prompt };
  }
  if (!prompt.prompt) throw new Error(t("This link has no prompt.", "リンクにプロンプトがありません。"));
  const repo = fields.get("repo");
  const repository = repo === undefined ? undefined : parseRepository(repo);
  if (repo !== undefined && !repository) throw new Error(t("This link names a repository HiveVibe Code couldn’t read.", "リンク先のリポジトリを読み込めませんでした。"));
  const provider = fields.get("provider")?.trim().toLowerCase();
  const modelHint = provider ? { provider, model: fields.get("model")?.trim() || undefined } : undefined;
  return { kind: "new", ...prompt, repository, modelHint };
}

const pages: Record<string, SettingsLink["page"]> = {
  "": "general", "/": "general", "/general": "general", "/threads": "threads", "/appearance": "appearance",
  "/chat": "chat", "/model": "model", "/source-control": "source-control", "/diffs": "diffs",
  "/keybindings": "keybindings", "/worktrees": "worktrees", "/usage": "usage", "/browser": "browser",
  "/archived": "archived", "/about": "about", "/remote-access": "remote-access",
};
const anchors: Record<string, Pick<SettingsLink, "page" | "anchor">> = {
  "/open-source-licenses": { page: "about", anchor: "licenses-search" },
  "/about#app-version": { page: "about", anchor: "app-version" },
  "/general#archive-confirmation": { page: "general", anchor: "archive-confirmation" },
  "/general#terminal-close-confirmation": { page: "general", anchor: "terminal-close-confirmation" },
  "/appearance#word-wrap": { page: "appearance", anchor: "word-wrap" },
  "/diffs#hide-whitespace-changes": { page: "diffs", anchor: "hide-whitespace-changes" },
  "/archived#archive": { page: "archived", anchor: "archive" },
  "/model#provider-permissions": { page: "model", anchor: "provider-permissions" },
};

function parseSettingsRoute(host: string, route: string): SettingsLink {
  if (host === "usage" && (route === "" || route === "/")) return { type: "settings", page: "usage" };
  if (host === "settings") {
    if (Object.hasOwn(pages, route)) return { type: "settings", page: pages[route]! };
    if (Object.hasOwn(anchors, route)) return { type: "settings", ...anchors[route]! };
  }
  const projectRoute = host === "projects" ? /^\/([^/]+)$/.exec(route)
    : host === "settings" ? /^\/projects\?project=([^/#]+)$/.exec(route) : undefined;
  const permissionRoute = host === "settings" && /^\/threads\?project=([^/#]+)#project-permissions$/.exec(route);
  const id = linkID.safeParse(projectRoute?.[1] ?? (permissionRoute ? permissionRoute[1] : undefined));
  if (id.success) return { type: "settings", projectID: id.data,
    ...(permissionRoute ? { page: "threads", anchor: "project-permissions" } : { page: "project" }) };
  throw new Error(t("This settings link is invalid.", "この設定リンクは無効です。"));
}

const workspaceLinkError = () => new Error(t("Enter a HiveVibe Code thread link or draft link.", "HiveVibe Code のスレッドリンクまたは下書きリンクを入力してください。"));

function linkParts(raw: string) {
  if (raw.length > maxLinkLength || raw.includes("\0")) throw workspaceLinkError();
  const scheme = /^(hvc(?:-preview)?):\/\//i.exec(raw.trim());
  if (!scheme) return;
  const rest = raw.trim().slice(scheme[0].length);
  const delimiter = rest.search(/[/?#]/);
  return { host: (delimiter === -1 ? rest : rest.slice(0, delimiter)).toLowerCase(), route: delimiter === -1 ? "" : rest.slice(delimiter) };
}

function parseWorkspaceRoute(host: string, route: string): WorkspaceLink {
  const [empty, version, workspace, first, second, ...extra] = route.split("/");
  const id = linkID.safeParse(first);
  if (empty === "" && version === "v1" && workspace && /^[0-9a-f]{64}$/.test(workspace) && id.success && extra.length === 0) {
    if (host === "draft" && second === undefined) return { kind: "draft", workspace, threadID: id.data };
    const thread = linkID.safeParse(second);
    if (host === "thread" && thread.success) return { kind: "thread", workspace, projectID: id.data, threadID: thread.data };
  }
  throw workspaceLinkError();
}

export function parseWorkspaceLink(raw: string): WorkspaceLink {
  const parts = linkParts(raw);
  if (!parts) throw workspaceLinkError();
  return parseWorkspaceRoute(parts.host, parts.route);
}

export function parseLink(raw: string): WorkspaceLink | PromptLink | SettingsLink | undefined {
  const parts = linkParts(raw);
  if (!parts) return;
  const { host, route } = parts;
  if (host === "new") return parsePromptRoute(route);
  if (host === "settings" || host === "projects" || host === "usage") return parseSettingsRoute(host, route);
  return parseWorkspaceRoute(host, route);
}

export function workspaceLinkText(link: WorkspaceLink, scheme: LinkScheme = previewScheme): string {
  return link.kind === "draft" ? `${scheme}://draft/v1/${link.workspace}/${link.threadID}`
    : `${scheme}://thread/v1/${link.workspace}/${link.projectID}/${link.threadID}`;
}

export function shareablePromptURL(prompt: string, scheme: LinkScheme = previewScheme): string | undefined {
  if (prompt.length > maxPromptLength || !sanitizePrompt(prompt).prompt) return;
  try {
    const encoded = encodeURIComponent(prompt).replace(/[!'()*]/g, character => "%" + character.charCodeAt(0).toString(16).toUpperCase());
    return `${scheme}://new/v1?prompt=${encoded}`;
  } catch { return; }
}
