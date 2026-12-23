import { Button } from "../ui/button";
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, Film } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { highlightCode } from "../chat/syntax";
import { t } from "../i18n";
import { parseGithubLocation, type GithubDetail, type GithubInvoke, type GithubScope } from "./contract";
import { markdownMediaKind, markdownWebUrl, resolveMarkdownMedia, supportedGithubMedia, type MarkdownRevision } from "./mediaUrl";
import type { GithubNavigation } from "./ui";

type MediaKind = "image" | "video" | "attachment";
type Loader = (url: URL, kind: MediaKind) => Promise<{ mimeType: string; bytes: Uint8Array } | undefined>;
type Section = { kind: "markdown"; text: string }
  | { kind: "disclosure"; summary?: string; open: boolean; children: Section[] }
  | { kind: "media"; media: "image" | "video"; src: string; alt?: string; width?: number };

function attribute(attributes: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>]+))`, "i").exec(attributes);
  const value = match?.[1] ?? match?.[2] ?? match?.[3];
  return value?.replaceAll("&amp;", "&").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">");
}

const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const detailsOpen = /^ {0,3}<details(?:\s+(open)(?:\s*=\s*(?:"open"|'open'|open))?)?\s*>[ \t]*(.*)$/i;
const summaryTag = /^\s*<summary\s*>(.*?)<\/summary\s*>\s*$/i;
const imageTag = /^ {0,3}<img\b([^<>]*)\/?>\s*$/i;
const videoOpen = /^ {0,3}<video\b([^<>]*)>[ \t]*(.*)$/i;

export function markdownSections(text: string): Section[] {
  const lines = text.split("\n");
  const root: Section[] = [];
  type Frame = { start: number; section: Extract<Section, { kind: "disclosure" }>; summarySeen: boolean };
  const stack: Frame[] = [];
  let codeFence: string | undefined;
  function sections() { return stack.at(-1)?.section.children ?? root; }
  function append(line: string) {
    const items = sections();
    const previous = items.at(-1);
    if (previous?.kind === "markdown") previous.text += "\n" + line;
    else items.push({ kind: "markdown", text: line });
  }
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const delimiter = fence.exec(line);
    if (delimiter?.[1]) {
      if (codeFence && delimiter[1][0] === codeFence[0] && delimiter[1].length >= codeFence.length && !delimiter[2]?.trim()) codeFence = undefined;
      else if (!codeFence) codeFence = delimiter[1];
      append(line);
      continue;
    }
    if (codeFence) {
      append(line);
      continue;
    }
    const opening = detailsOpen.exec(line);
    if (opening && stack.length < 16) {
      const frame: Frame = { start: index, section: { kind: "disclosure", open: Boolean(opening[1]), children: [] }, summarySeen: false };
      stack.push(frame);
      const rest = opening[2]?.trim();
      if (rest && /^<summary/i.test(rest)) {
        const inline = /^<summary\s*>(.*?)<\/summary\s*>(.*)$/i.exec(rest);
        if (inline) {
          frame.section.summary = inline[1];
          frame.summarySeen = true;
          const content = inline[2]?.trim();
          if (content && /<\/details\s*>$/i.test(content)) {
            const inner = content.replace(/<\/details\s*>$/i, "");
            if (inner.trim()) append(inner);
            stack.pop();
            sections().push(frame.section);
          } else if (content) append(content);
        } else append(rest);
      } else if (rest) append(rest);
      continue;
    }
    const current = stack.at(-1);
    if (current && !current.summarySeen && current.section.children.every((section) => section.kind === "markdown" && !section.text.trim())) {
      const summary = summaryTag.exec(line);
      if (summary) {
        current.section.summary = summary[1];
        current.summarySeen = true;
        continue;
      }
    }
    if (current && /^ {0,3}<\/details\s*>\s*$/i.test(line)) {
      stack.pop();
      sections().push(current.section);
      continue;
    }
    const image = imageTag.exec(line);
    const video = videoOpen.exec(line);
    if (image) {
      const attrs = image[1] ?? "";
      const src = attribute(attrs, "src");
      const width = Number(attribute(attrs, "width"));
      if (src) {
        sections().push({ kind: "media", media: "image", src, alt: attribute(attrs, "alt"),
          width: Number.isSafeInteger(width) && width > 0 && width <= 1800 ? width : undefined });
        continue;
      }
    } else if (video) {
      const attrs = video[1] ?? "";
      let body = video[2] ?? "";
      let end = index;
      while (!/<\/video\s*>/i.test(body) && end + 1 < lines.length && end - index < 20) body += "\n" + lines[++end];
      if (/<\/video\s*>/i.test(body)) {
        const source = /<source\b([^<>]*)>/i.exec(body)?.[1];
        const src = attribute(attrs, "src") ?? (source && attribute(source, "src"));
        if (src) {
          sections().push({ kind: "media", media: "video", src });
          index = end;
          continue;
        }
      }
    }
    append(line);
  }
  if (stack.length) root.push({ kind: "markdown", text: lines.slice(stack[0]!.start).join("\n") });
  return root;
}

type MarkdownNode = { type: string; value?: string; url?: string; alt?: string; children?: MarkdownNode[] };
function inlineMarkdownImages() {
  return (tree: MarkdownNode) => {
    function visit(node: MarkdownNode) {
      if (node.type === "html" && node.value) {
        const image = imageTag.exec(node.value);
        const attrs = image?.[1] ?? "";
        const src = attribute(attrs, "src");
        if (src) {
          node.type = "image";
          node.url = src;
          node.alt = attribute(attrs, "alt");
        }
      }
      node.children?.forEach(visit);
    }
    visit(tree);
  };
}

export function GithubMarkdown({ text, base, nav, detail, invoke, scope }: {
  text: string; base: string; nav: GithubNavigation; detail?: GithubDetail; invoke?: GithubInvoke; scope?: GithubScope;
}) {
  const revision: MarkdownRevision | undefined = detail?.headSha ? {
    repository: detail.headRepository ?? detail.ref.repository, head: detail.headSha,
  } : undefined;
  const rows = useMemo(() => markdownSections(text), [text]);
  const load: Loader | undefined = invoke && scope && detail ? async (url, kind) => {
    const result = await invoke({ op: "media", scope, target: detail.ref.url, kind: detail.ref.kind, url: url.href, mediaKind: kind });
    if (result.type === "media") return result.data;
  } : undefined;
  return <div className="gh-markdown">{rows.map((section, index) =>
    <MarkdownSection key={index} section={section} {...{ base, nav, revision, load }} />)}</div>;
}

function MarkdownSection({ section, base, nav, revision, load }: {
  section: Section; base: string; nav: GithubNavigation; revision?: MarkdownRevision; load?: Loader;
}) {
  if (section.kind === "disclosure") return <details open={section.open || undefined}>
    <summary>{section.summary ? <ReactMarkdown skipHtml components={{ p: ({ children }) => <>{children}</>, a: ({ children }) => <>{children}</>, img: ({ alt }) => <>{alt}</> }}>{section.summary}</ReactMarkdown>
      : t("Details", "詳細")}</summary>
    {section.children.map((item, index) => <MarkdownSection key={index} section={item} {...{ base, nav, revision, load }} />)}
  </details>;
  if (section.kind === "media") {
    const url = resolveMarkdownMedia(section.src, base, revision);
    return url ? <Media {...{ url, nav, load }} kind={section.media} alt={section.alt} width={section.width} /> : <span>{section.alt}</span>;
  }

  return <ReactMarkdown remarkPlugins={[remarkGfm, inlineMarkdownImages]} skipHtml
    urlTransform={(url, key) => {
      if (key === "src") return resolveMarkdownMedia(url, base, revision)?.href ?? "";
      const target = markdownWebUrl(url, base);
      if (target && !markdownWebUrl(url) && !url.startsWith("/") && !url.startsWith("#")) {
        return resolveMarkdownMedia(url, base, revision)?.href ?? target.href;
      }
      return target?.href ?? "";
    }}
    components={{
      a({ node: _node, href, children }) {
        const normal = markdownWebUrl(href, base);
        if (!normal) return <span>{children}</span>;
        const media = resolveMarkdownMedia(href, base, revision);
        const kind = media && markdownMediaKind(media);
        if (media && kind && (kind !== "image" || supportedGithubMedia(media))) {
          return <Media url={media} kind={kind} nav={nav} load={load} />;
        }
        return <a href={normal.href} onClick={(event) => {
          event.preventDefault();
          const location = parseGithubLocation(normal.href);
          if (location && !event.metaKey && !event.ctrlKey) nav.openLocation(location);
          else void nav.openExternal(normal.href);
        }}>{children}</a>;
      },
      img({ node: _node, src, alt }) {
        const url = typeof src === "string" ? resolveMarkdownMedia(src, base, revision) : undefined;
        return url ? <Media url={url} kind="image" nav={nav} load={load} alt={alt ?? ""} /> : <span>{alt}</span>;
      },
      code({ node: _node, className, children }) {
        const language = /^language-(.+)$/.exec(className ?? "")?.[1];
        return <code className={className}>{language && typeof children === "string"
          ? highlightCode(children, language).map((token, index) => token.color
            ? <span key={index} className={"hvc-chat-token-" + token.color}>{token.text}</span> : token.text)
          : children}</code>;
      },
    }}>{section.text}</ReactMarkdown>;
}

function Media({ url, kind, nav, load, alt, width }: {
  url: URL; kind: MediaKind; nav: GithubNavigation; load?: Loader; alt?: string; width?: number;
}) {
  const [attempt, setAttempt] = useState(false);
  const [imageFailed, setImageFailed] = useState(false);
  const [result, setResult] = useState<{ key: string; blob?: string; mimeType?: string }>();
  const loader = useRef(load);
  loader.current = load;
  const key = url.href + ":" + kind;
  const canLoad = Boolean(load && supportedGithubMedia(url));
  useEffect(() => {
    if (!(attempt || imageFailed) || !canLoad) return;
    let active = true;
    let objectURL: string | undefined;
    const selected = loader.current;
    if (!selected) return;
    void selected(url, kind).then((data) => {
      if (!active) return;
      if (data?.bytes?.byteLength && /^(?:image|video)\//.test(data.mimeType)) {
        objectURL = URL.createObjectURL(new Blob([new Uint8Array(data.bytes)], { type: data.mimeType }));
        setResult({ key, blob: objectURL, mimeType: data.mimeType });
      } else setResult({ key });
    }, () => { if (active) setResult({ key }); });
    return () => {
      active = false;
      if (objectURL) URL.revokeObjectURL(objectURL);
    };
  }, [attempt, imageFailed, canLoad, key]);

  const loaded = result?.key === key ? result : undefined;
  const open = <button type="button" className="gh-open-media" onClick={() => void nav.openExternal(url.href)}>
    <ArrowUpRight size={13} /> {t("Open media", "メディアを開く")}
  </button>;
  if (kind === "image" && !imageFailed && !loaded) {
    return <img src={url.href} alt={alt ?? ""} width={width} loading="lazy" referrerPolicy="no-referrer" onError={() => setImageFailed(true)} />;
  }
  if (loaded?.blob && loaded.mimeType?.startsWith("image/")) return <img src={loaded.blob} alt={alt ?? ""} width={width} loading="lazy" />;
  if (loaded?.blob && loaded.mimeType?.startsWith("video/") || kind === "video" && !canLoad) {
    return <span className="gh-media-embed"><video src={loaded?.blob ?? url.href} controls preload="metadata" />{open}</span>;
  }
  return <span className="gh-media-embed">
    {alt && <span>{alt}</span>}
    {canLoad && !attempt && !imageFailed && <Button size="xs" variant="outline" type="button" onClick={() => setAttempt(true)}><Film size={14} /> {t("Preview", "プレビュー")}</Button>}
    {canLoad && (attempt || imageFailed) && !loaded && <span className="gh-muted" role="status">{t("Loading media…", "メディアを読み込み中…")}</span>}
    {open}
  </span>;
}
