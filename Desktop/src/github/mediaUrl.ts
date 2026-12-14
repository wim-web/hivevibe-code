import { githubRepository, githubSha } from "./contract";

export type MarkdownRevision = { repository: string; head: string };
const assetId = "[a-zA-Z0-9_-]{1,200}";
const upload = new RegExp("^/user-attachments/assets/" + assetId + "/?$");
const legacyUpload = new RegExp("^/([a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+)/assets/\\d+/" + assetId + "/?$");
export function markdownWebUrl(raw: string | undefined, base?: string): URL | undefined {
  if (!raw?.trim() || raw.includes("\0")) return;
  try {
    const url = new URL(raw, base);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) return url;
  } catch { return; }
}

export function githubAttachment(url: URL): { repository?: string } | undefined {
  if (!["github.com", "www.github.com"].includes(url.hostname) || !httpsOrigin(url)) return;
  if (upload.test(url.pathname)) return {};
  const repo = legacyUpload.exec(url.pathname)?.[1]?.toLowerCase();
  if (repo && githubRepository.safeParse(repo).success) return { repository: repo };
}

export function resolveMarkdownMedia(raw: string | undefined, base: string, revision?: MarkdownRevision): URL | undefined {
  if (!raw) return;
  let url = markdownWebUrl(raw);
  if (!url && raw.startsWith("/")) {
    if (raw.startsWith("//")) return;
    url = markdownWebUrl(raw, base);
  }
  if (!url && revision && githubRepository.safeParse(revision.repository).success && githubSha.safeParse(revision.head).success) {
    const prefix = `/${revision.repository}/${revision.head}/`;
    url = markdownWebUrl(raw, "https://raw.githubusercontent.com" + prefix);
    if (url?.hostname !== "raw.githubusercontent.com" || !url.pathname.startsWith(prefix) || !url.pathname.slice(prefix.length)) return;
  }
  if (!url) return;
  if (githubAttachment(url)) {
    url.hostname = "github.com";
    return url;
  }
  if (["github.com", "www.github.com"].includes(url.hostname) && httpsOrigin(url)) {
    const parts = /^\/([\w.-]+\/[\w.-]+)\/(?:blob|raw)\/(.+)$/.exec(url.pathname);
    const repository = parts?.[1]?.toLowerCase();
    if (repository && parts?.[2] && githubRepository.safeParse(repository).success) {
      url.hostname = "raw.githubusercontent.com";
      url.pathname = "/" + repository + "/" + parts[2];
      url.searchParams.delete("raw");
    }
  }
  return url;
}

export function githubMediaRepository(url: URL): string | undefined {
  if (!httpsOrigin(url)) return;
  const path = url.hostname === "raw.githubusercontent.com" ? url.pathname
    : url.hostname === "media.githubusercontent.com" && url.pathname.startsWith("/media/") ? url.pathname.slice(6) : undefined;
  const repository = path && /^\/([\w.-]+\/[\w.-]+)\/[^/]+\/.+$/.exec(path)?.[1]?.toLowerCase();
  return repository && githubRepository.safeParse(repository).success ? repository : undefined;
}

function httpsOrigin(url: URL) {
  return url.protocol === "https:" && !url.port && !url.username && !url.password;
}

export function supportedGithubMedia(url: URL) {
  return httpsOrigin(url) && Boolean(githubAttachment(url) || githubMediaRepository(url) || [
    "user-images.githubusercontent.com", "private-user-images.githubusercontent.com", "objects.githubusercontent.com",
    "github-production-user-asset-6210df.s3.amazonaws.com",
  ].includes(url.hostname));
}

export function markdownMediaKind(url: URL): "image" | "video" | "attachment" | undefined {
  if (githubAttachment(url)) return "attachment";
  const extension = /\.([^./]+)$/.exec(url.pathname.toLowerCase())?.[1];
  if (extension && ["png", "jpg", "jpeg", "gif", "webp", "avif", "heic", "heif", "svg"].includes(extension)) return "image";
  if (extension && ["mp4", "webm", "mov", "m4v", "ogv"].includes(extension)) return "video";
}
