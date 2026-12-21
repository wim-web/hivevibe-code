import { execFile } from "node:child_process";
import { basename } from "node:path";
import { promisify } from "node:util";
import type { AnalysisInput, AnalysisOutput } from "./analysis";
import { fileEntryLimit, textByteLimit, type FileEntry, type FileRequest, type FileResponse } from "./contract";
import type { WorkspaceDisk } from "./disk";
import { isArchive } from "./archive";
import { FileError } from "./errors";
import { isWorkspaceRelativePath } from "./links";
import { mediaMimeType } from "./media";
import { decodeText } from "./text";

type SearchRequest = Extract<FileRequest, { action: "search" }>;
type SearchResponse = Extract<FileResponse, { kind: "search" }>;
const git = promisify(execFile);
const compare = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }).compare;
const byteBudget = 32 * 1024 * 1024;

async function gitPaths(
  disk: WorkspaceDisk,
  args: string[],
  signal?: AbortSignal,
  pathspec = ["."],
): Promise<{ paths: string[]; limited: boolean } | undefined> {
  let bytes: Buffer;
  let limited = false;
  try {
    const output = await git("git", ["-c", "core.fsmonitor=false", "ls-files", ...args, "-z", "--", ...pathspec], {
      cwd: disk.path, encoding: "buffer", maxBuffer: 2 * 1024 * 1024, timeout: 5000, signal,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
    });
    bytes = output.stdout;
  } catch (error) {
    signal?.throwIfAborted();
    const failure = error as { code?: string | number; stdout?: Buffer };
    if (failure.code === 128 || failure.code === "ENOENT") return;
    if (failure.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" || !Buffer.isBuffer(failure.stdout)) throw error;
    bytes = failure.stdout;
    limited = true;
  }
  const complete = bytes.subarray(0, Math.max(0, bytes.lastIndexOf(0)));
  const paths = complete.toString("utf8").split("\0").filter((path) => !path.includes("\ufffd") && isWorkspaceRelativePath(path));
  limited ||= paths.length > fileEntryLimit;
  return { paths: paths.slice(0, fileEntryLimit), limited };
}

async function listing(disk: WorkspaceDisk, signal?: AbortSignal, pathspec?: string[]): Promise<{ entries: FileEntry[]; limited: boolean }> {
  const found = await gitPaths(disk, ["--cached", "--others", "--exclude-standard"], signal, pathspec);
  signal?.throwIfAborted();
  if (!found) {
    const tree = await disk.tree();
    return { entries: tree.entries.filter((entry) => entry.kind !== "link"), limited: tree.truncated };
  }
  const ignored = found.paths.some((path) => path === ".ignore" || path.endsWith("/.ignore"))
    ? await gitPaths(disk, ["--cached", "--others", "--ignored", "--exclude-per-directory=.ignore"], signal, pathspec)
    : undefined;
  const excluded = new Set(ignored?.paths);
  const files = [...new Set(found.paths)].filter((path) => !excluded.has(path));
  const directories = new Set<string>();
  for (const path of files) {
    for (let slash = path.lastIndexOf("/"); slash >= 0; slash = path.lastIndexOf("/", slash - 1)) {
      const directory = path.slice(0, slash);
      if (directories.has(directory)) break;
      directories.add(directory);
    }
  }
  disk.assertCurrent();
  return {
    limited: found.limited || Boolean(ignored?.limited),
    entries: [
      ...files.map((path): FileEntry => ({ path, name: basename(path), kind: "file" })),
      ...[...directories].map((path): FileEntry => ({ path, name: basename(path), kind: "directory" })),
    ],
  };
}

export async function filesEndingWith(disk: WorkspaceDisk, path: string): Promise<string[]> {
  // Filter before Git's output reaches the listing limit, keeping the project's ignore rules.
  const literal = path.replace(/[\\*?\[]/g, "\\$&");
  const { entries, limited } = await listing(disk, undefined, [":(glob)**/" + literal, ":(glob)**/.ignore"]);
  // A partial listing can't establish that a match is unique.
  if (limited) return [];
  const matches: string[] = [];
  for (const entry of entries) {
    if (entry.kind !== "file" || !entry.path.endsWith("/" + path)) continue;
    try {
      if (disk.item(entry.path).kind === "file") matches.push(entry.path);
    } catch (error) {
      // Git also lists deleted files and symlinks.
      if (error instanceof FileError && error.code === "changed") throw error;
    }
  }
  return matches.sort(compare);
}

function pathRank(entry: FileEntry, term: string, fuzzy: string): number {
  const path = entry.path.toLowerCase();
  const name = entry.name.toLowerCase();
  if (path === term) return 0;
  if (!fuzzy || path === fuzzy) return 1;
  if (name === term || name === fuzzy) return 2;
  if (name.startsWith(fuzzy)) return 3;
  if (path.includes(fuzzy)) return 4;
  const sequence = [...fuzzy];
  let matched = 0;
  for (const character of path) {
    if (character === sequence[matched] && ++matched === sequence.length) return 5;
  }
  return Infinity;
}

const empty = (): SearchResponse => ({ kind: "search", entries: [], limited: false, invalidRegex: false });

async function sortedListing(disk: WorkspaceDisk, signal?: AbortSignal) {
  const found = await listing(disk, signal);
  return { limited: found.limited, entries: found.entries.sort((left, right) => compare(left.path, right.path)) };
}

/** The files and folders whose path matches what was typed, the closest first. */
export async function searchPaths(
  disk: WorkspaceDisk,
  request: Pick<SearchRequest, "query" | "includeDirectories">,
  signal?: AbortSignal,
): Promise<SearchResponse> {
  const found = await sortedListing(disk, signal);
  const term = request.query.trim().toLowerCase();
  const fuzzy = term.replace(/^[@./]+/, "").replace(/\s/g, "");
  const folders = request.includeDirectories !== false;
  const limit = folders ? 80 : 200;
  const ranked = found.entries.filter((entry) => folders || entry.kind === "file")
    .map((entry) => ({ entry, rank: pathRank(entry, term, fuzzy) }))
    .filter(({ rank }) => Number.isFinite(rank))
    .sort((left, right) => left.rank - right.rank);
  const result: SearchResponse = { ...empty(), limited: found.limited };
  for (const { entry } of ranked) {
    signal?.throwIfAborted();
    try {
      if (disk.item(entry.path).kind !== entry.kind) continue;
    } catch (error) {
      if (error instanceof FileError && error.code === "changed") throw error;
      continue;
    }
    if (result.entries.length >= limit) return { ...result, limited: true };
    result.entries.push(entry);
  }
  return result;
}

export async function searchWorkspace(
  disk: WorkspaceDisk,
  request: SearchRequest,
  analyze: (input: AnalysisInput, signal?: AbortSignal) => Promise<AnalysisOutput>,
  signal?: AbortSignal,
): Promise<SearchResponse> {
  if (request.mode !== "content") return searchPaths(disk, request, signal);
  if (!request.query.trim()) return empty();
  const { entries, ...found } = await sortedListing(disk, signal);

  let budget = byteBudget;
  let limited = found.limited;
  const deadline = performance.now() + 1800;
  const files: { name: string; path: string; text: string }[] = [];
  for (const entry of entries) {
    signal?.throwIfAborted();
    if (budget <= 0 || performance.now() > deadline) {
      limited = true;
      break;
    }
    if (entry.kind !== "file" || mediaMimeType(entry.name) || isArchive(entry.name)) continue;
    try {
      const text = await disk.file(entry.path, async (file) => {
        const limit = Math.min(textByteLimit, budget);
        if (file.stat.size > limit) {
          limited = true;
          return;
        }
        const bytes = await file.read(Number(file.stat.size) + 1);
        budget -= bytes.length;
        return decodeText(bytes);
      });
      if (text) files.push({ path: entry.path, name: entry.name, text });
    } catch {
      disk.assertCurrent();
    }
  }
  const response = await analyze({ kind: "search", files, options: request }, signal);
  if (response.kind === "error") throw new FileError(response.code);
  if (response.kind !== "search") throw new FileError("failed");
  return { ...response, limited: limited || response.limited };
}
