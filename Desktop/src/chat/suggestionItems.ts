// What the composer's menu lists for `@`, `#`, `/` and `$`. The window builds these for its own composer, and the
// main process for a paired device's.
import type { Conversation, ThreadState, Workspace } from "../domain";
import { serializeFileMention } from "../files/links";
import { githubRef, type GithubKind, type GithubLink } from "../github/contract";
import { t } from "../i18n";
import type { LinkScheme } from "../links/contract";
import { markdownLink, matchScore, threadURL, type ComposerTrigger } from "./logic";
import { scoreProviderSkill } from "./providerSkillSearch";

export interface MentionFile {
  path: string;
  name: string;
  kind: "file" | "directory";
}

export interface MentionGithubItem {
  kind: GithubKind;
  number: number;
  title: string;
  url: string;
  state?: string;
  isDraft?: boolean;
}

export interface Suggestion {
  id: string;
  label: string;
  detail?: string;
  badge?: string;
  skill?: { name: string; displayName: string; description?: string; scope?: string; path?: string };
  kind: "file" | "directory" | "thread" | "pull-request" | "issue" | "command" | "skill" | "clear";
  replacement: string;
  operation?: "model" | "clear";
}

function skillName(command: NonNullable<ThreadState["commands"]>[number]) {
  return command.source === "skill" ? command.name.replace(/^skill:/, "") : undefined;
}

export function slashItems(
  trigger: Pick<ComposerTrigger, "kind" | "query">, commands: ThreadState["commands"], atStart: boolean,
  canModel: boolean, canSide: boolean, canClear: boolean,
): Suggestion[] {
  const slash = trigger.kind === "slash-command";
  const items: Suggestion[] = [];
  if (slash) {
    if (canModel) items.push({
      id: "model", kind: "command", label: "/model", detail: t("Switch the model that responds in this thread", "このスレッドの応答モデルを切り替え"),
      replacement: "", operation: "model",
    });
    if (atStart && canSide) items.push(...["side", "btw"].map((name): Suggestion => ({
      id: "slash:" + name, kind: "command", label: "/" + name, replacement: "/" + name,
      detail: name === "side" ? t("Ask another question in a new side chat", "新しいサイドチャットで別の質問をする") : t("Alias for /side", "/side と同じ"),
    })));
    if (atStart && canClear) items.push({
      id: "clear", kind: "clear", label: "/clear", detail: t("Start a fresh session. Previous messages stay visible", "新しいセッションを開始します。以前のメッセージは表示されたままです"),
      replacement: "", operation: "clear",
    });
  }
  for (const command of commands ?? []) {
    const skill = skillName(command);
    const name = command.name.replace(/^\//, "");
    if (!skill && (!slash || !atStart || ["model", "side", "btw", "clear"].includes(name))) continue;
    const displayName = command.displayName?.trim() || skill || name;
    const label = skill ? (slash ? "/skill:" : "") + displayName : "/" + name;
    items.push({
      id: "remote:" + command.source + ":" + name, kind: skill ? "skill" : "command",
      label, detail: command.description, replacement: skill ? "$" + skill : label,
      skill: skill ? { ...command, name: skill, displayName } : undefined,
    });
  }
  const restricted = slash && /^skill:/i.test(trigger.query);
  const query = restricted ? trigger.query.slice(6) : trigger.query;
  return items.map(item => ({
    item, score: item.skill ? (query ? scoreProviderSkill(item.skill, query) ?? Infinity : 0)
      : restricted ? Infinity : Math.min(matchScore(item.label.slice(1), query), matchScore(item.detail ?? "", query) + 20),
  })).filter(({ score }) => Number.isFinite(score)).sort((left, right) => left.score - right.score)
    .slice(0, 300).map(({ item }) => item);
}

/** Other threads once two characters are typed: the five whose titles match best, the latest first among equals. */
export function threadItems(workspace: Workspace, activeID: string | undefined, query: string, scope?: string, scheme?: LinkScheme): Suggestion[] {
  if (query.trim().length < 2) return [];
  return workspace.projects.flatMap((project) => project.detached ? [] : project.conversations
    .filter((thread) => thread.id !== activeID && !thread.isDraft && !thread.archived)
    .map((thread) => ({ project, thread, score: matchScore(thread.title, query) })))
    .filter(({ score }) => Number.isFinite(score))
    .sort((left, right) => left.score - right.score || (right.thread.lastActiveAt ?? 0) - (left.thread.lastActiveAt ?? 0))
    .slice(0, 5).map(({ thread, project }) => ({
      id: "thread:" + thread.id, kind: "thread", label: thread.title, detail: project.title,
      replacement: markdownLink(thread.title, threadURL(scope ?? workspace.threadLinkID ?? "local", project.id, thread.id, scheme)),
    }));
}

function linkedItems(kind: GithubKind, links: readonly GithubLink[] | undefined, query: string) {
  return (links ?? []).flatMap(({ title, reference }): MentionGithubItem[] => {
    const match = /^(?:https:\/\/github\.com\/)?([^/]+\/[^/]+)\/(?:(?:pull|issues)\/)?([1-9]\d*)$/i.exec(reference);
    if (!match?.[1] || !Number.isFinite(matchScore(`${match[2]} ${title}`, query))) return [];
    const { number, url } = githubRef(kind, match[1], Number(match[2]));
    return [{ kind, title, number, url }];
  });
}

function githubItem(item: MentionGithubItem): Suggestion {
  const label = `#${item.number} ${item.title}`;
  const issue = item.kind === "issue";
  return {
    id: (issue ? "issue:" : "pr:") + item.url, kind: issue ? "issue" : "pull-request", label,
    badge: item.isDraft ? t("Draft", "下書き") : item.state,
    replacement: markdownLink(label, item.url),
  };
}

/** The first fourteen of what a search of the checkout or of GitHub found. */
export function foundItems(entries: readonly (MentionFile | MentionGithubItem)[]): Suggestion[] {
  return entries.slice(0, 14).map((entry): Suggestion => "path" in entry
    ? { id: "file:" + entry.path, kind: entry.kind, label: entry.name, detail: entry.path, replacement: serializeFileMention(entry.path) }
    : githubItem(entry));
}

/** The pull requests and issues linked to the thread that match, then those GitHub found, each once. */
export function githubItems(thread: Conversation | undefined, query: string, found: readonly Suggestion[]): Suggestion[] {
  const linked = [...linkedItems("pullRequest", thread?.linkedPullRequests, query), ...linkedItems("issue", thread?.linkedIssues, query)].map(githubItem);
  return [...new Map([...linked, ...found].map((item) => [item.id, item])).values()];
}
