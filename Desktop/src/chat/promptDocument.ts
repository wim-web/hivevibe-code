// Adapted from T3 Code v0.1.16, composer-editor-mentions.ts and ComposerPromptEditorTiptap.tsx.
// hvc stores Markdown links in the prompt, and side chat context in attachments.
import type { JSONContent } from "@tiptap/core";
import type { Node as EditorNode } from "@tiptap/pm/model";
import type { ComposerAttachment, ThreadState } from "../domain";
import { isWorkspaceRelativePath, parseFileLinkDestination, serializeFileMention } from "../files/links";
import { parseLink } from "../links/parse";

export interface PromptToken {
  kind: "mention" | "skill" | "pull-request" | "issue" | "thread" | "side" | "file";
  label: string;
  target: string;
  source: string;
}

export function promptSkills(commands: ThreadState["commands"]) {
  return new Map(commands?.filter(item => item.source === "skill").map(item => {
    const name = item.name.replace(/^skill:/, "");
    return [name, item.displayName?.trim() || name];
  }));
}

function linkToken(source: string, title: string, href: string): PromptToken | undefined {
  const label = title.replace(/\\([\\[\]*_&])/g, "$1");
  const github = /^https:\/\/github\.com\/[^/]+\/[^/]+\/(pull|issues)\/[1-9]\d*$/i.exec(href);
  if (github && label.startsWith("#")) {
    return { kind: github[1]!.toLowerCase() === "pull" ? "pull-request" : "issue", target: href, label, source };
  }
  if (/^hvc(?:-preview)?:\/\/thread\//i.test(href)) {
    try {
      const link = parseLink(href);
      if (link && "kind" in link && link.kind === "thread") return { kind: "thread", target: href, label, source };
    } catch { /* Incomplete and noncanonical links are ordinary text. */ }
    return;
  }
  const parsed = parseFileLinkDestination(href);
  if (!parsed) return;
  const target = parsed.path.replace(/^\.\//, "");
  if (isWorkspaceRelativePath(target) && serializeFileMention(target) === source) {
    return { kind: "mention", target, label, source };
  }
}

function inlineNodes(line: string, skills: ReadonlyMap<string, string>) {
  const content: JSONContent[] = [];
  // Keep the stored Markdown for copy, history and submission. Never infer a
  // local file or a side chat from pasted HTML or from a display label alone.
  const pattern = /\[((?:\\.|[^\\[\]])+)\]\(([^()\s]+)\)|(?:^|(?<=\s))\$([\w.:-]+)(?=\s)/gu;
  let offset = 0;
  for (const match of line.matchAll(pattern)) {
    const [source, title, href, skill] = match;
    const token: PromptToken | undefined = title && href ? linkToken(source, title, href)
      : skill && skills.has(skill) ? { kind: "skill", target: skill, label: skills.get(skill)!, source } : undefined;
    if (!token) continue;
    if (match.index > offset) content.push({ type: "text", text: line.slice(offset, match.index) });
    content.push({ type: "promptToken", attrs: token });
    offset = match.index + source.length;
  }
  if (offset !== line.length) content.push({ type: "text", text: line.slice(offset) });
  return content;
}

export function promptContent(text: string, references: readonly ComposerAttachment[] = [], skills: ReadonlyMap<string, string> = new Map(), plainText = false): JSONContent {
  const content = text.split("\n").map((line, index) => {
    const inline: JSONContent[] = plainText ? (line ? [{ type: "text", text: line }] : []) : inlineNodes(line, skills);
    if (!index) {
      const tokens = references.map(attachment => ({
        type: "promptToken",
        attrs: { kind: attachment.sideChatReference ? "side" : "file", target: attachment.id,
          label: attachment.sideChatReference ? attachment.name.replace(/^Side chat: /, "") : attachment.name, source: "" },
      }));
      inline.unshift(...tokens);
    }
    return { type: "paragraph", content: inline };
  });
  return { type: "doc", content };
}

function leafText(node: EditorNode): string {
  return node.type.name === "promptToken" ? node.attrs.source : "";
}

export function promptText(doc: EditorNode, to = doc.content.size) {
  return doc.textBetween(0, to, "\n", leafText);
}

export function referenceIDs(doc: EditorNode) {
  const ids: string[] = [];
  doc.descendants(node => {
    if (node.type.name === "promptToken" && (node.attrs.kind === "side" || node.attrs.kind === "file")) ids.push(node.attrs.target);
  });
  return ids;
}

// Source offsets count the original UTF-16 characters. ProseMirror represents
// an entire chip as one position and puts two boundaries around each paragraph.
export function editorPosition(doc: EditorNode, offset: number): number {
  let remaining = Math.max(0, offset);
  let at = 1;
  for (let index = 0; index < doc.childCount; ++index) {
    if (index > 0) {
      if (!remaining) break;
      remaining--;
      at += 2;
    }
    const block = doc.child(index);
    for (let i = 0; i < block.childCount; ++i) {
      const node = block.child(i);
      const length = node.isText ? node.nodeSize : leafText(node).length;
      if (remaining < length) return at + (node.isText ? remaining : Number(remaining > 0));
      remaining -= length;
      at += node.nodeSize;
    }
  }
  return at;
}
