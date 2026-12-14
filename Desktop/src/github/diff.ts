import type { GithubInlineComment } from "./contract";

export type DiffLine = { kind: "context" | "addition" | "deletion" | "notice"; old?: number; new?: number; text: string };
export type DiffHunk = { header: string; lines: DiffLine[] };

export function parsePatch(patch: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let old = 0;
  let next = 0;
  let hunk: DiffHunk | undefined;
  for (const line of patch.split("\n")) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (header) {
      old = Number(header[1]);
      next = Number(header[2]);
      hunk = { header: line, lines: [] };
      hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;
    const text = line.slice(1);
    if (line.startsWith("+")) hunk.lines.push({ kind: "addition", new: next++, text });
    else if (line.startsWith("-")) hunk.lines.push({ kind: "deletion", old: old++, text });
    else if (line.startsWith(" ")) hunk.lines.push({ kind: "context", old: old++, new: next++, text });
    else if (line.startsWith("\\")) hunk.lines.push({ kind: "notice", text });
  }
  return hunks;
}

export function inlineCommentFits(patch: string, comment: GithubInlineComment): boolean {
  const side = comment.side ?? "new";
  const begin = comment.startLine ?? comment.line;
  return parsePatch(patch).some(({ lines }) => lines.some((row) => row[side] === begin) &&
    lines.some((row) => row[side] === comment.line));
}

// Adapted from getFileViewedRange in apps/web/src/components/pullRequest/pullRequestDiff.logic.ts,
// T3 Code v0.1.12 (MIT).
export function fileRange<T extends { path: string }>(files: readonly T[], path: string, anchor?: string): readonly T[] {
  const index = files.findIndex((file) => file.path === path);
  if (index === -1) return [];
  const anchorIndex = files.findIndex((file) => file.path === anchor);
  if (anchorIndex === -1) return files.slice(index, index + 1);
  return files.slice(Math.min(index, anchorIndex), Math.max(index, anchorIndex) + 1);
}
