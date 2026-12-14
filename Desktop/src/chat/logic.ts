import { fromMarkdown } from "mdast-util-from-markdown";
import type { ChatMessage } from "../domain";
import { githubNumber, githubRepository } from "../github/contract";
import { shareablePromptURL, workspaceLinkText } from "../links/parse";

// Adapted from T3 Code v0.1.12 packages/shared/src/composerTrigger.ts.
export interface ComposerTrigger {
  kind: "path" | "pull-request" | "slash-command" | "skill";
  query: string;
  rangeStart: number;
  rangeEnd: number;
}

const wordBoundary = /[\s\uFFFC]/u;

export function detectTrigger(text: string, cursor: number): ComposerTrigger | undefined {
  const rangeEnd = Math.max(0, Math.min(text.length, cursor));
  let rangeStart = rangeEnd;
  while (rangeStart > 0 && !wordBoundary.test(text.charAt(rangeStart - 1))) rangeStart--;
  const token = text.slice(rangeStart, rangeEnd);
  if (token.startsWith("/")) {
    let wordEnd = rangeEnd;
    while (wordEnd < text.length && !wordBoundary.test(text.charAt(wordEnd))) wordEnd++;
    if (/[/\\]/.test(text.slice(rangeStart + 1, wordEnd))) return;
    return { kind: "slash-command", query: token.slice(1), rangeStart, rangeEnd };
  }
  if (token.startsWith("@")) return { kind: "path", query: token.slice(1), rangeStart, rangeEnd };
  const currency = /^\p{Sc}/u.exec(token)?.[0];
  if (currency) {
    const query = token.slice(currency.length);
    if (/^\.?[0-9][0-9,._]*(?:[kKmMbBtT]|[eE][0-9]+)?[.,;:!?)]*$/.test(query)) return;
    return { kind: "skill", query, rangeStart, rangeEnd };
  }
  const match = /(?:^|\p{Ps})#([\p{L}\p{N}][\p{L}\p{N}_-]*)?$/u.exec(token);
  if (match) {
    const query = match[1] ?? "";
    return { kind: "pull-request", query, rangeStart: rangeEnd - query.length - 1, rangeEnd };
  }
}

export function sameTrigger(left: ComposerTrigger | undefined, right: ComposerTrigger | undefined) {
  return left?.kind === right?.kind && left?.rangeStart === right?.rangeStart;
}

export function continuingMention(text: string, cursor: number, previous: ComposerTrigger | undefined) {
  if (previous?.kind !== "path" || previous.rangeStart >= cursor || text[previous.rangeStart] !== "@") return;
  if (previous.rangeStart > 0 && !wordBoundary.test(text.charAt(previous.rangeStart - 1))) return;
  const query = text.slice(previous.rangeStart + 1, cursor);
  if (/[\r\n\u2028\u2029\uFFFC]/u.test(query)) return;
  return { ...previous, query, rangeEnd: cursor };
}

export function replaceRange(text: string, start: number, end: number, replacement: string) {
  return { text: text.slice(0, start) + replacement + text.slice(end), cursor: start + replacement.length };
}

export function replaceTrigger(text: string, trigger: ComposerTrigger, replacement: string) {
  let end = trigger.rangeEnd;
  while (end < text.length && !wordBoundary.test(text.charAt(end))) end++;
  return replaceRange(text, trigger.rangeStart, end, replacement + (/^\s/.test(text.slice(end)) ? "" : " "));
}

export function markdownLink(label: string, destination: string) {
  return `[${label.replace(/[\\[\]*_&]/g, "\\$&")}](${destination.replace(/[() \t\r\n]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).padStart(2, "0")}`)})`;
}

export function threadURL(workspace: string, projectID: string, threadID: string, scheme = globalThis.window?.hvc?.linkScheme) {
  return workspaceLinkText({ kind: "thread", workspace, projectID, threadID }, scheme);
}

export function sharedPromptURL(prompt: string) {
  return shareablePromptURL(prompt, globalThis.window?.hvc?.linkScheme);
}

export function githubPullRequestURL(raw: string) {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.port || url.username || url.password ||
      !["github.com", "www.github.com"].includes(url.hostname)) return;
    const parts = /^\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:\/|$)/.exec(url.pathname);
    if (!parts || !githubRepository.safeParse(parts[1]?.toLowerCase()).success ||
      !githubNumber.safeParse(Number(parts[2])).success) return;
    url.hostname = "github.com";
    return url.href;
  } catch { return; }
}

export function sideQuestion(text: string): string | undefined {
  return /^\/(?:side|btw)(?:\s+([\s\S]*))?$/i.exec(text.trim())?.[1]?.trim()
    ?? (/^\/(?:side|btw)$/i.test(text.trim()) ? "" : undefined);
}

export type SendShortcut = "enter" | "mod-enter-multiline" | "mod-enter";
export type FollowUp = "queue" | "steer";

export function enterAction(
  shortcut: SendShortcut,
  text: string,
  { modifier, shift, followUp }: { modifier: boolean; shift: boolean; followUp: boolean },
): "primary" | "alternate" | undefined {
  const requiresModifier = shortcut === "mod-enter"
    || (shortcut === "mod-enter-multiline" && /[\r\n]/.test(text));
  if (requiresModifier) {
    if (!modifier) return;
    return shift ? (followUp ? "alternate" : undefined) : "primary";
  }
  if (shift) return;
  return modifier && followUp ? "alternate" : "primary";
}

export function followUpAction(canSteer: boolean, preferred: FollowUp, alternate: boolean): FollowUp {
  if (!canSteer) return "queue";
  return alternate ? preferred === "queue" ? "steer" : "queue" : preferred;
}

export function findPattern(query: string) {
  const term = query.trim();
  if (!term) return;
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/['‘’]/g, "['‘’]").replace(/[iIİ]/g, "[iIİ]");
  return new RegExp(escaped, "giu");
}

const browserComplete = /^::browser-complete\{title=(.+)\}$/;

function browserTitle(line: string): string | undefined {
  const value = browserComplete.exec(line)?.[1];
  if (!value) return;
  try {
    const title: unknown = JSON.parse(value);
    if (typeof title === "string" && title && !/[\r\n\0]/.test(title)) return title;
  } catch {}
}

export function displayAssistant(text: string, markdown = true) {
  if (!text.includes("::browser-complete")) return text;
  let fence: string | undefined;
  return text.split("\n").map((line) => {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker?.[1]) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2]?.trim()) fence = undefined;
      return line;
    }
    const title = !fence && browserTitle(line.trimEnd());
    if (!title) return line;
    return markdown ? title.replace(/[!"#$%&'()*+,./:;<=>?@[\]\\^_`{|}~-]/g, "\\$&") : title;
  }).join("\n");
}

type SearchNode = { type: string; value?: string; alt?: string | null; children?: readonly SearchNode[] };
const textCache = new WeakMap<ChatMessage, string>();

function markdownText(node: SearchNode): string {
  if (node.type === "html" || node.type === "definition") return "";
  if (node.value !== undefined) return node.value;
  if (node.alt !== undefined) return node.alt ?? "";
  const separator = ["root", "list", "listItem", "blockquote"].includes(node.type) ? "\n" : "";
  return node.children?.map(markdownText).join(separator) ?? "";
}

function searchableText(message: ChatMessage) {
  const cached = textCache.get(message);
  if (cached !== undefined) return cached;
  const text = message.role === "assistant" ? markdownText(fromMarkdown(displayAssistant(message.text)))
    : message.text.replace(/!?\[((?:\\.|[^\]\\])*)\]\([^\n)]*\)/g, "$1");
  textCache.set(message, text);
  return text;
}

export function findHits(messages: readonly ChatMessage[], query: string) {
  const pattern = findPattern(query);
  return pattern ? messages.flatMap((message) =>
    Array.from(searchableText(message).matchAll(pattern), (_, occurrence) => ({ id: message.id, occurrence }))) : [];
}

export function matchScore(value: string, query: string): number {
  const text = value.toLowerCase();
  const term = query.trim().toLowerCase();
  if (!term) return 0;
  if (text === term) return 0;
  if (text.startsWith(term)) return 1;
  if (text.includes(term)) return 2;
  let position = 0;
  for (const char of term) {
    position = text.indexOf(char, position) + 1;
    if (!position) return Infinity;
  }
  return 10 + text.length / 1000;
}

// Adapted from T3 Code v0.1.12's context-window token display.
export function compactTokens(tokens: number) {
  const count = Math.max(0, tokens);
  if (count < 1_000) return String(count);
  if (count < 10_000) return `${Number((count / 1_000).toFixed(1))}k`;
  if (count < 999_500) return `${Math.round(count / 1_000)}k`;
  return `${Number((count / 1_000_000).toFixed(1))}m`;
}
