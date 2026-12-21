// Adapted from T3 Code v0.1.12 packages/shared/src/{fileLinks,markdownLinks,composerTrigger}.ts.
import type { FileLocation } from "./contract";

const positionSuffix = /:(\d+)(?::(\d+)|-(\d+))?$/;
const positionHash = /^#L(\d+)(?:C(\d+)|-L?(\d+))?$/i;
const scheme = /^[a-z][a-z\d+.-]*:/i;
const explicitPath = /^(?:~\/|\.{1,2}\/|\/)/;
const elidedSegment = /(?:^|[\\/])(?:\.{3,}|…)(?:[\\/]|$)/;
const relativePath = /^(?:[\p{L}\p{M}\p{N}._$+@()[\]-]+(?: +[\p{L}\p{M}\p{N}._$+@()[\]-]+)*\/)+(?:[\p{L}\p{M}\p{N}._$+@()[\]-]+(?: +[\p{L}\p{M}\p{N}._$+@()[\]-]+)*(?::\d+(?::\d+|-\d+)?)?)?$/u;
const relativeName = /^[\p{L}\p{M}\p{N}._$+()[\]-]+(?: +[\p{L}\p{M}\p{N}._$+()[\]-]+)*\.[\p{L}\p{M}\p{N}_-]+$/u;
// Without a directory or line number, dotted expressions also look like filenames.
const inlineExtensions = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts", "vue", "svelte", "astro", "html", "css", "scss", "less",
  "swift", "m", "mm", "c", "h", "cpp", "hpp", "cs", "go", "rs", "py", "rb", "php", "java", "kt", "kts", "scala",
  "sh", "bash", "zsh", "fish", "ps1", "lua", "sql", "graphql", "proto", "dart", "ex", "exs", "zig", "toml", "xml",
  "json", "jsonc", "jsonl", "yaml", "yml", "ini", "md", "mdx", "txt", "rst", "csv", "tsv", "diff", "patch",
  "svg", "png", "jpg", "jpeg", "gif", "webp", "pdf",
]);
const extensionlessNames = new Set([
  "Makefile", "makefile", "GNUmakefile", "Dockerfile", "Containerfile", "Justfile", "justfile",
  "Rakefile", "Gemfile", "Procfile", "Brewfile", "Caddyfile", "Vagrantfile", "Jenkinsfile",
  "Podfile", "Fastfile", "BUILD", "WORKSPACE", "LICENSE", "LICENCE", "COPYING", "NOTICE",
  "AUTHORS", "CONTRIBUTORS", "CHANGELOG", "README", "CODEOWNERS",
]);

function recognizedPath(path: string): boolean {
  const name = path.replace(positionSuffix, "");
  return !elidedSegment.test(name) && (explicitPath.test(name) || extensionlessNames.has(name) ||
    relativePath.test(path) || relativeName.test(name));
}

function position(match: RegExpMatchArray | null): Omit<FileLocation, "path"> {
  const line = Number(match?.[1]);
  const column = Number(match?.[2]);
  const endLine = Number(match?.[3]);
  const valid = (value: number) => Number.isInteger(value) && value > 0 && value <= 2_147_483_647;
  return {
    ...(valid(line) ? { line } : {}),
    ...(valid(column) ? { column } : {}),
    ...(endLine > line && valid(endLine) ? { endLine } : {}),
  };
}

export function splitFilePathPosition(path: string): FileLocation {
  const match = path.match(positionSuffix);
  return { path: match ? path.slice(0, -match[0].length) : path, ...position(match) };
}

export function parseFileLinkDestination(href: string): { path: string; fragment: Omit<FileLocation, "path"> } | undefined {
  let written = href.trim();
  if (written.startsWith("<") && written.endsWith(">")) written = written.slice(1, -1);
  if (written.startsWith("//")) return;
  let path: string;
  let hash: string;
  try {
    if (/^file:/i.test(written)) {
      const url = new URL(written);
      if (url.hostname && url.hostname !== "localhost") return;
      path = decodeURIComponent(url.pathname);
      hash = url.hash;
    } else {
      const hashAt = written.indexOf("#");
      hash = hashAt >= 0 ? written.slice(hashAt) : "";
      path = decodeURIComponent(written.slice(0, hashAt < 0 ? undefined : hashAt).split("?")[0] ?? "");
      if (scheme.test(path) && !/^[^/:#?]+\.[A-Za-z0-9_-]+:\d+(?::\d+|-\d+)?$/.test(path)) return;
    }
  } catch {
    return;
  }
  if (!path || path.includes("\0")) return;
  return { path, fragment: position(hash.match(positionHash)) };
}

export function parseFileLink(href: string): FileLocation | undefined {
  const destination = parseFileLinkDestination(href);
  if (!destination || !recognizedPath(destination.path)) return;
  return { ...splitFilePathPosition(destination.path), ...destination.fragment };
}

export function inlineFileLocation(code: string): FileLocation | undefined {
  const text = code.trim();
  if (!text || text.length > 1024 || /[\s`<>]/.test(text) || text.includes("://")) return;
  const hash = text.match(/#L\d+(?:C\d+|-L?\d+)?$/i);
  const target = hash
    ? { path: text.slice(0, -hash[0].length), ...position(hash[0].match(positionHash)) }
    : splitFilePathPosition(text);
  if (!target.path || elidedSegment.test(target.path) ||
      (hash && target.path.includes("#"))) return;
  if (!target.line && !target.path.includes("/")) {
    const extension = target.path.slice(target.path.lastIndexOf(".") + 1).toLowerCase();
    if (!relativeName.test(target.path) || !inlineExtensions.has(extension)) return;
  }
  if (explicitPath.test(target.path)) return target;
  if (target.path.endsWith("/")) return;
  const name = target.path.split("/").at(-1) ?? "";
  if (extensionlessNames.has(name) || (/\.[A-Za-z0-9_-]+$/.test(name) && !/\d\.\d[^.]*$/.test(name))) return target;
}

export function serializeFileMention(path: string): string {
  const label = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1).replace(/[\\[\]*_&]/g, "\\$&");
  const destination = encodeURI(path.toWellFormed()).replace(/[()&#?\\]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  const needsPrefix = path.length > 0 && !recognizedPath(path) && !recognizedPath(path.replaceAll("\\", "/")) &&
    !/^(?:[a-z][a-z\d+.-]*:|[\\/])/i.test(path);
  return `[${label}](${needsPrefix ? "./" : ""}${destination})`;
}

export function appendFileMention(draft: string, path: string): string {
  const boundary = !draft || /[\p{Zs}\t\n\u000b\f\r\u2028\u2029\ufeff]$/u.test(draft);
  return `${draft}${boundary ? "" : " "}${serializeFileMention(path)} `;
}

export const fileMentionDragType = "application/vnd.hvc.file-mention";

export function isWorkspaceRelativePath(path: string): boolean {
  return path.length > 0 && path.length <= 4096 && !path.includes("\0") &&
    path.split("/").every((part) => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}

export function parseFileMentionDrag(data: string, threadID: string): string | undefined {
  if (data.length > 25_000) return;
  try {
    const value: unknown = JSON.parse(data);
    if (typeof value !== "object" || value === null) return;
    if ("threadID" in value && value.threadID === threadID && "path" in value &&
        typeof value.path === "string" && isWorkspaceRelativePath(value.path)) return value.path;
  } catch {
    return;
  }
}
