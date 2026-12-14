import { createHash } from "node:crypto";
import { z } from "zod";
import { modelSchema, type ModelSettings } from "../domain";
import { parseGithubLocation, type GithubDetail, type GithubFile, type GithubGuide, type GithubItemRef, type GithubScope } from "../github/contract";
import { encodeJSON, parseJSON } from "../workspace/index-format";
import { WorkspaceDirectory } from "../workspace/io";

export type GuideWriter = (
  scope: GithubScope, input: { instructions: string; context: string; signal?: AbortSignal },
) => Promise<{ text: string; model: ModelSettings }>;

const attention = z.object({
  kind: z.enum(["tradeoff", "contract", "product", "risk", "accessibility"]),
  note: z.string(),
});
const anchor = z.object({
  path: z.string(), side: z.enum(["new", "old"]), start: z.number().int(), end: z.number().int(), caption: z.string(),
});
const file = z.object({ path: z.string(), note: z.string() });
const note = z.object({ path: z.string(), line: z.number().int(), title: z.string(), body: z.string() });
const proseFields = {
  title: z.string(), summary: z.string(), attention: attention.nullish(),
  files: z.array(file), notes: z.array(note), questions: z.array(z.string()),
};
const reply = z.object({ stops: z.array(z.object({ ...proseFields, excerpts: z.array(anchor) })) });
const savedGuide = z.object({
  reference: z.string(), headOID: z.string().regex(/^[0-9a-f]{40}$/), generatedAt: z.number(),
  model: modelSchema, limitedContext: z.boolean(), position: z.number().int().nonnegative(),
  seen: z.array(z.number().int().nonnegative()),
  stops: z.array(z.object({ ...proseFields, excerpts: z.array(z.object({ anchor, lines: z.array(z.string()) })) })).min(1).max(8),
});
type SavedGuide = z.infer<typeof savedGuide>;
type GuideAnchor = z.infer<typeof anchor>;
type GuideStop = SavedGuide["stops"][number];
type GuideExcerpt = GuideStop["excerpts"][number];
type GuideInput = ReturnType<typeof guideInput>;
const invalidResponse = "The model didn’t return a valid guide anchored to this pull request. Try again.";
const invalidSavedGuide = "The saved review guide could not be read. Write a new guide to replace it.";
const int32Max = 2 ** 31 - 1;

export function bounded(text: string, bytes: number): string {
  return Buffer.byteLength(text) <= bytes ? text : Buffer.from(text).subarray(0, bytes).toString();
}

function safePath(path: string): boolean {
  return Buffer.byteLength(path) <= 512 && !/[\\\p{Cc}]/u.test(path)
    && path.split("/").every(part => part !== "" && part !== "." && part !== "..");
}

function prose(text: string, bytes: number): string {
  return bounded(text.replaceAll("\0", ""), bytes).trim();
}

export function guideInput(detail: GithubDetail, source: readonly GithubFile[], partial: boolean) {
  if (!detail.headSha || !detail.baseSha) throw new Error("GitHub didn’t provide the pull request revision.");
  const title = bounded(detail.title, 1024);
  const description = bounded(detail.body, 8192);
  const fileCount = detail.changedFiles ?? source.length;
  let limitedContext = partial || title !== detail.title || description !== detail.body;
  let remaining = 64 * 1024;
  const paths = new Set<string>();
  const files = source.slice(0, 90).flatMap(record => {
    if (!safePath(record.path) || paths.has(record.path)) return [];
    paths.add(record.path);
    const size = record.patch ? Buffer.byteLength(record.patch) : 0;
    const patch = size && size <= remaining && size <= 32 * 1024 ? record.patch : undefined;
    if (patch) {
      remaining -= size;
      const lines = patch.split("\n");
      limitedContext ||= lines.filter(line => line.startsWith("+")).length < record.additions
        || lines.filter(line => line.startsWith("-")).length < record.deletions;
    } else limitedContext = true;
    return [{
      path: record.path, previousPath: record.previousPath && safePath(record.previousPath) ? record.previousPath : undefined,
      status: bounded(record.status, 32), additions: record.additions, deletions: record.deletions, patch,
    }];
  });
  if (!files.length) throw new Error("There are no changed files available for a review guide.");
  return {
    reference: detail.ref.url, headOID: detail.headSha, baseOID: detail.baseSha, title, description, fileCount,
    limitedContext: limitedContext || files.length < fileCount, files,
  };
}

type Hunk = Record<GuideAnchor["side"], Map<number, string>>;

function hunk(header: string, body: string[]): Hunk | undefined {
  const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@.*$/.exec(header);
  if (!match) return;
  const oldStart = Number(match[1]);
  const newStart = Number(match[3]);
  const oldCount = Number(match[2] ?? 1);
  const newCount = Number(match[4] ?? 1);
  if (oldCount > body.length || newCount > body.length || oldStart > int32Max - oldCount
    || newStart > int32Max - newCount || oldCount > 0 && oldStart === 0 || newCount > 0 && newStart === 0) return;
  const result: Hunk = { old: new Map(), new: new Map() };
  let before = oldStart;
  let after = newStart;
  for (const line of body) {
    const prefix = line[0];
    if (line === "\\ No newline at end of file") continue;
    if (prefix !== "-" && prefix !== "+" && prefix !== " ") return;
    if (prefix !== "+") result.old.set(before++, line.slice(1));
    if (prefix !== "-") result.new.set(after++, line.slice(1));
  }
  if (before - oldStart === oldCount && after - newStart === newCount) return result;
}

function readHunks(patch?: string): Hunk[] {
  if (!patch) return [];
  const rows = patch.split("\n");
  if (rows.at(-1) === "") rows.pop();
  const hunks = [];
  for (let start = 0; start < rows.length;) {
    let end = start + 1;
    while (end < rows.length && !rows[end]!.startsWith("@@")) end++;
    const parsed = hunk(rows[start]!, rows.slice(start + 1, end));
    if (parsed) hunks.push(parsed);
    start = end;
  }
  return hunks;
}

function readExcerpt(hunks: Map<string, Hunk[]>, anchor: GuideAnchor): GuideExcerpt | undefined {
  const { start, end, side, path } = anchor;
  if (start <= 0 || end < start || end - start >= 25) return;
  for (const hunk of hunks.get(path) ?? []) {
    const lines = Array.from({ length: end - start + 1 }, (_, i) => hunk[side].get(start + i));
    if (lines.every(line => line !== undefined)) {
      return { anchor: { ...anchor, caption: prose(anchor.caption, 512) }, lines };
    }
  }
}

export function guideFromReply(input: GuideInput, text: string, model: ModelSettings, time: number): SavedGuide {
  let result: z.infer<typeof reply>;
  try {
    if (Buffer.byteLength(text) > 128 * 1024) throw new Error(invalidResponse);
    result = reply.parse(JSON.parse(text));
  } catch {
    throw new Error(invalidResponse);
  }
  const hunks = new Map(input.files.map(file => [file.path, readHunks(file.patch)]));
  const covered = new Set<string>();
  const stops = result.stops.slice(0, 8).flatMap(stop => {
    const title = prose(stop.title, 256);
    if (!title) return [];
    const excerpts = stop.excerpts.flatMap(anchor => readExcerpt(hunks, anchor) ?? []).slice(0, 3);
    const listed = new Set(excerpts.map(excerpt => excerpt.anchor.path));
    const files = stop.files.flatMap(entry => {
      if (!hunks.has(entry.path) || listed.has(entry.path)) return [];
      listed.add(entry.path);
      return [{ path: entry.path, note: prose(entry.note, 512) }];
    });
    const notes = stop.notes.flatMap(note => {
      const title = prose(note.title, 256);
      return title && excerpts.some(({ anchor }) => anchor.path === note.path && anchor.start <= note.line && note.line <= anchor.end)
        ? [{ ...note, title, body: prose(note.body, 1024) }] : [];
    }).slice(0, 3);
    const questions = stop.questions.map(question => prose(question, 512)).filter(Boolean).slice(0, 2);
    const attentionNote = stop.attention && prose(stop.attention.note, 1024);
    const attention = attentionNote ? { kind: stop.attention!.kind, note: attentionNote } : undefined;
    const summary = prose(stop.summary, 2048);
    if (!excerpts.length && !files.length && !summary) return [];
    for (const path of listed) covered.add(path);
    return [{ title, summary, attention, excerpts, files, notes, questions }];
  });
  if (!covered.size) throw new Error(invalidResponse);
  return {
    reference: input.reference, headOID: input.headOID, generatedAt: time, model,
    limitedContext: input.limitedContext || covered.size !== hunks.size, position: 0, seen: [], stops,
  };
}

function fence(lines: string[]) {
  const text = lines.join("\n");
  const ticks = "`".repeat(Math.max(3, ...(text.match(/`+/g) ?? []).map(run => run.length + 1)));
  return ticks + "\n" + text + "\n" + ticks;
}

function toGithubGuide(guide: SavedGuide) {
  const markdown = guide.stops.map(stop => [
    "## " + stop.title, stop.summary, stop.attention?.note,
    ...stop.excerpts.map(({ anchor, lines }) => [anchor.path + ":" + anchor.start, anchor.caption, fence(lines)].filter(Boolean).join("\n\n")),
    ...stop.files.map(file => "- " + file.path + (file.note ? " " + file.note : "")),
    ...stop.notes.map(note => "### " + note.title + "\n\n" + note.body),
    ...stop.questions.map(question => "- " + question),
  ].filter(Boolean).join("\n\n")).join("\n\n");
  return {
    reference: guide.reference, headSha: guide.headOID, createdAt: guide.generatedAt, markdown,
    model: guide.model, position: guide.position, seen: guide.seen, limitedContext: guide.limitedContext,
    stops: guide.stops.map(stop => ({
      ...stop, attention: stop.attention ?? undefined,
      excerpts: stop.excerpts.map(({ anchor, lines }) => ({
        ...anchor, digest: createHash("sha256").update(anchor.path).digest("hex"), lines,
      })),
    })),
  };
}

export function createGuideStore(root: string) {
  const name = (reference: string) => "review-guide-" + createHash("sha256").update(reference).digest("hex") + ".json";
  return {
    loadGuide(ref: GithubItemRef): GithubGuide | undefined {
      if (ref.kind !== "pullRequest") return;
      const directory = WorkspaceDirectory.open(root);
      try {
        const data = directory.read(name(ref.url));
        if (!data) return;
        let guide: SavedGuide;
        try { guide = savedGuide.parse(parseJSON(data)); }
        catch { throw new Error(invalidSavedGuide); }
        if (parseGithubLocation(guide.reference)?.ref.url !== ref.url || guide.position >= guide.stops.length) {
          throw new Error(invalidSavedGuide);
        }
        return toGithubGuide(guide);
      } finally {
        directory.close();
      }
    },
    saveGuide(guide: GithubGuide) {
      const parsed = savedGuide.parse({
        reference: guide.reference, headOID: guide.headSha, generatedAt: guide.createdAt,
        model: guide.model, position: guide.position, seen: guide.seen, limitedContext: guide.limitedContext,
        stops: guide.stops?.map(stop => ({
          ...stop, excerpts: stop.excerpts.map(({ lines, ...anchor }) => ({ anchor, lines })),
        })),
      });
      const directory = WorkspaceDirectory.open(root);
      try { directory.write(name(guide.reference), encodeJSON(parsed)); }
      finally { directory.close(); }
    },
  };
}

export async function generateGuide(
  write: GuideWriter,
  scope: GithubScope,
  detail: GithubDetail,
  files: GithubFile[],
  limitedContext: boolean,
  instructions: string,
  time: () => number,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const input = guideInput(detail, files, limitedContext);
  const { text, model } = await write(scope, { instructions: bounded(instructions, 4096), context: JSON.stringify(input), signal });
  signal?.throwIfAborted();
  return toGithubGuide(guideFromReply(input, text, model, time()));
}
