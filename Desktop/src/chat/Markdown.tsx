import { Children, createContext, createElement, isValidElement, memo, use, useEffect, useMemo, useRef, useState, type HTMLAttributes, type ReactNode } from "react";
import type { Link, Nodes, Parent, Root, Text } from "mdast";
import Markdown, { type Components, type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Check, Copy, ImageOff, Play, WrapText } from "lucide-react";
import type { FileLocation } from "../files/contract";
import { inlineFileLocation, parseFileLink, parseFileLinkDestination } from "../files/links";
import { t } from "../i18n";
import { ContextChip, ContextChipLabel } from "../ui/ContextChip";
import { PierreEntryIcon } from "../ui/PierreEntryIcon";
import { syntheticFileNameForLanguageId } from "../ui/pierre-icons";
import { CodeTokens } from "../ui/CodeTokens";
import { Button } from "../ui/button";
import { writeClipboard } from "../ui/clipboard";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useWordWrap } from "../settings/wordWrap";
import { parseLink } from "../links/parse";
import { runnableCommand } from "../terminal/contract";
import { ExpandedImage } from "./ExpandedImage";
import { displayAssistant, findPattern, githubPullRequestURL } from "./logic";
import { highlightCode } from "./syntax";

export interface MarkdownActions {
  onFileLink?: (location: FileLocation, href: string, external?: boolean) => void;
  onExternalLink?: (url: string, external?: boolean) => void;
  onRunCode?: (command: string) => Promise<void> | void;
  onLoadMarkdownImage?: (href: string) => Promise<string | undefined>;
  onLoadVisualization?: (path: string) => Promise<string | undefined>;
}

export function CopyButton({ text, label, write, icon: Icon = Copy, size = "icon-xs" }: {
  text: string;
  label?: string;
  write?: (text: string) => Promise<void>;
  icon?: typeof Copy;
  size?: "icon-xs" | "icon-sm";
}) {
  const [status, setStatus] = useState<"idle" | "copied" | "error">("idle");
  const reset = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(reset.current), []);
  const title = status === "copied" ? t("Copied", "コピーしました")
    : status === "error" ? t("Could not copy", "コピーできませんでした") : label ?? t("Copy", "コピー");
  return <Tooltip><TooltipTrigger render={<Button type="button" variant="ghost-muted" size={size} aria-label={title} onClick={async () => {
    clearTimeout(reset.current);
    try {
      await (write ?? writeClipboard)(text);
      setStatus("copied");
    } catch {
      setStatus("error");
    }
    reset.current = setTimeout(() => setStatus("idle"), 1800);
  }} />}>
    {status === "copied" ? <Check className={size === "icon-sm" ? "size-3.5" : "size-3"} /> : <Icon className={size === "icon-sm" ? "size-3.5" : "size-3"} />}
  </TooltipTrigger><TooltipPopup>{title}</TooltipPopup></Tooltip>;
}

// Adapted from T3 Code v0.1.16 apps/web/src/components/chat/MarkdownCodeBlock.tsx (MIT).
function nodeText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return nodeText(node.props.children);
  return "";
}

function closedFence(source: string, code: string) {
  const opening = /^[ \t>]*(`{3,}|~{3,})/.exec(source)?.[1];
  const closing = /(?:^|\n)[ \t>]*(`{3,}|~{3,})[ \t\r]*$/.exec(source)?.[1];
  return opening === undefined || (closing !== undefined && opening[0] === closing[0]
    && closing.length >= opening.length
    && source.replace(/\r$/, "").split(/\r\n|\r|\n/).length > code.split(/\r\n|\r|\n/).length);
}

export function highlighted(text: string, query: string): ReactNode {
  const pattern = findPattern(query);
  if (!pattern) return text;
  const parts: ReactNode[] = [];
  let offset = 0;
  for (const match of text.matchAll(pattern)) {
    parts.push(text.slice(offset, match.index), <mark key={match.index}>{match[0]}</mark>);
    offset = match.index + match[0].length;
  }
  return parts.length ? [...parts, text.slice(offset)] : text;
}

function markChildren(children: ReactNode, query: string) {
  return Children.map(children, (node) => typeof node === "string" ? highlighted(node, query) : node);
}

function safeExternal(href: string) {
  try {
    const url = new URL(href);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password
      ? url.href : undefined;
  } catch { return; }
}

function appLink(href: string) {
  if (!/^hvc(?:-preview)?:\/\//i.test(href)) return;
  try { return parseLink(href) && href; } catch { return; }
}

function fileLink(href: string) {
  if (!/\p{Cc}/u.test(href)) return parseFileLink(href);
}

type ProseFilePart = Text | (Link & { children: [Text] });

function proseFileParts(text: string, limit: number): ProseFilePart[] {
  if (limit <= 0) return [{ type: "text", value: text }];
  const parts: ProseFilePart[] = [];
  let offset = 0;
  for (const match of text.matchAll(/(?:^|(?<=[\s(\["'「（]))(?:~\/|\/)[^\s<>"'\x60]+/gu)) {
    const value = match[0].replace(/[.,;:!?\])}、。）」]+$/u, "");
    const fragment = /#L\d+(?:C\d+|-L?\d+)?$/i.exec(value)?.[0] ?? "";
    const path = fragment ? value.slice(0, -fragment.length) : value;
    if (path.startsWith("//")) continue;
    const url = encodeURI(path.toWellFormed()).replaceAll("#", "%23").replaceAll("?", "%3F") + fragment;
    if (!fileLink(url)) continue;
    parts.push({ type: "text", value: text.slice(offset, match.index) },
      { type: "link", url, children: [{ type: "text", value }] });
    offset = match.index + value.length;
    if (--limit === 0) break;
  }
  parts.push({ type: "text", value: text.slice(offset) });
  return parts;
}

function remarkProseFiles() {
  return (tree: Root) => {
    let remaining = 64;
    function addLinks(node: Nodes) {
      if (!remaining || !("children" in node) || node.type === "link" || node.type === "linkReference") return;
      const parent: Parent = node;
      for (let index = 0; remaining && index < parent.children.length; index++) {
        const child = parent.children[index]!;
        if (child.type !== "text") {
          addLinks(child);
          continue;
        }
        const parts = proseFileParts(child.value, remaining);
        if (parts.length === 1) continue;
        remaining -= (parts.length - 1) / 2;
        parent.children.splice(index, 1, ...parts);
        index += parts.length - 1;
      }
    }
    addLinks(tree);
  };
}

// A linked image follows its link, so only an image outside a working link opens the enlarged preview.
const LinkedImage = createContext(false);

function ChatLink({ href, children, actions, inlineFile, prosePath }: {
  href: string; children: ReactNode; actions: MarkdownActions; inlineFile?: FileLocation; prosePath?: boolean;
}) {
  const file = inlineFile ?? fileLink(href);
  const url = file ? undefined : appLink(href) ?? safeExternal(href);
  if (file ? !actions.onFileLink : !url || !actions.onExternalLink) return <span>{children}</span>;
  const pullRequest = !!url && !!githubPullRequestURL(url);
  const anchor = <a className={prosePath ? "tn-chat-prose-path" : undefined} href={inlineFile ? encodeURI(inlineFile.path.toWellFormed()) : href} title={file?.path ?? href}
    onClick={(event) => {
      event.preventDefault();
      if (event.button !== 0) return;
      if (file) actions.onFileLink?.(file, href, event.metaKey || undefined);
      if (url && (!pullRequest || (!event.ctrlKey && !event.shiftKey && (!event.altKey || event.metaKey)))) {
        actions.onExternalLink?.(url, event.metaKey || undefined);
      }
    }}
    onAuxClick={(event) => event.preventDefault()}>
    {file && !prosePath ? <>
      <PierreEntryIcon pathValue={file.path} kind="file" />
      <ContextChipLabel>{children}</ContextChipLabel>
    </> : <LinkedImage value>{children}</LinkedImage>}
  </a>;
  return file && !prosePath ? <ContextChip kind="mention" className="tn-chat-file-link" render={anchor} dir="ltr" /> : anchor;
}

function CodeBlock({ language, code, closed, query, run }: {
  language?: string; code: string; closed: boolean; query: string;
  run?: MarkdownActions["onRunCode"];
}) {
  const [running, setRunning] = useState(false);
  const [wrap, setWrap] = useWordWrap();
  const wrapLabel = wrap ? t("Disable line wrap", "行の折り返しを無効にする") : t("Wrap lines", "行を折り返す");
  const tokens = useMemo(() => highlightCode(code, language), [code, language]);
  const [error, setError] = useState("");
  const command = run ? runnableCommand(language, code, closed) : undefined;
  const languageLabel = language || t("Text", "テキスト");
  const languageName = language?.toLowerCase().split(/[\s{,:]/u, 1)[0];
  return <div className={`tn-chat-code-block ${wrap ? "is-wrapping" : ""}`}
    data-language={language || "text"} data-wrap={wrap ? "true" : "false"}>
    <div className="tn-chat-code-header">
      <span className="tn-chat-code-language" role="img" aria-label={languageLabel} title={languageLabel}>
        <PierreEntryIcon pathValue={syntheticFileNameForLanguageId(languageName ?? "txt")} kind="file" className="size-3.5"/>
      </span>
      <div role="toolbar" aria-label={t("Code block actions", "コードブロックの操作")}>
        <Tooltip>
          <TooltipTrigger render={<Button type="button" size="icon-xs" variant={wrap ? "secondary" : "ghost-muted"}
            aria-label={wrapLabel} aria-pressed={wrap} onClick={() => setWrap(!wrap)}/>}>
            <WrapText className="size-3"/>
          </TooltipTrigger>
          <TooltipPopup>{wrapLabel}</TooltipPopup>
        </Tooltip>
        {command && run && <button className="icon" type="button" disabled={running}
          title={t("Run in terminal", "ターミナルで実行")} aria-label={t("Run in terminal", "ターミナルで実行")}
          onClick={async () => {
            setRunning(true);
            setError("");
            try { await run(command); }
            catch (failure) { setError(failure instanceof Error ? failure.message : t("Could not run the command.", "コマンドを実行できませんでした。")); }
            finally { setRunning(false); }
          }}><Play size={13} /></button>}
        <CopyButton text={code} label={t("Copy code", "コードをコピー")} />
      </div>
    </div>
    <pre><code>{findPattern(query)?.test(code) ? highlighted(code, query) : <CodeTokens code={code} language={language}>{tokens.map(({ text, color }, index) =>
      color ? <span className={`tn-chat-token-${color}`} key={index}>{text}</span> : text)}</CodeTokens>}</code></pre>
    {error && <p role="alert">{error}</p>}
  </div>;
}

function imageLabel(src: string, alt: string) {
  if (alt.trim()) return alt;
  const name = src.split(/[?#]/, 1)[0]?.split("/").at(-1);
  if (!name) return t("Image", "画像");
  try { return decodeURIComponent(name); } catch { return name; }
}

function Bitmap({ src, alt, load }: { src: string; alt: string; load?: MarkdownActions["onLoadMarkdownImage"] }) {
  const [result, setResult] = useState<{ src: string; image?: string }>();
  const [failed, setFailed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const linked = use(LinkedImage);
  const label = imageLabel(src, alt);
  useEffect(() => {
    let cancelled = false;
    if (load && src) void load(src).then(
      (image) => { if (!cancelled) setResult({ src, image: image && /^data:image\/png;base64,[a-z\d+/=]+$/i.test(image) ? image : undefined }); },
      () => { if (!cancelled) setResult({ src }); },
    );
    return () => { cancelled = true; };
  }, [src, load]);
  const image = result?.src === src ? result.image : undefined;
  if (image && !failed) {
    const picture = <img className="tn-chat-markdown-image" src={image} alt={label} loading="lazy"
      referrerPolicy="no-referrer" onError={() => setFailed(true)} />;
    if (linked) return picture;
    return <>
      <button type="button" className="tn-chat-image-button" aria-haspopup="dialog"
        title={t("Enlarge image", "画像を拡大")} onClick={() => setExpanded(true)}>{picture}</button>
      {expanded && <ExpandedImage src={image} name={label} close={() => setExpanded(false)} />}
    </>;
  }
  return <span className="tn-chat-image-note"><ImageOff size={14} />{label}
    {load && src && result?.src !== src ? t(" · Loading…", " · 読み込み中…") : t(" · Image unavailable", " · 画像を表示できません")}</span>;
}

const csp = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; "
  + "font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; "
  + "form-action 'none'; base-uri 'none'; object-src 'none'";

const widgetTheme = {
  text: "--fg", "text-secondary": "--muted", background: "--canvas", surface: "--surface",
  "surface-muted": "--hover", border: "--border", accent: "--accent", "on-accent": "--on-accent",
  link: "--accent", success: "--green", warning: "--warning", danger: "--danger", info: "--accent",
  "code-background": "--surface",
};

function frameTheme(frame: HTMLElement) {
  const style = getComputedStyle(frame);
  const safe = (value: string) => value.replace(/[;{}<>]/g, "").trim();
  const colors = Object.entries(widgetTheme).map(([name, token]) => {
    const value = safe(style.getPropertyValue(token));
    return value ? `--color-${name}:${value};` : "";
  }).join("");
  const scheme = style.colorScheme === "dark" ? "dark" : "light dark";
  const font = safe(style.fontFamily) || "system-ui, sans-serif";
  const mono = safe(style.getPropertyValue("--mono")) || "ui-monospace, monospace";
  return `:root{color-scheme:${scheme};${colors}--font-sans:${font};--font-mono:${mono};--radius:10px;
    color:var(--color-text,CanvasText)}body{display:flow-root;margin:0;font:14px var(--font-sans)}`;
}

// The sandboxed frame has an opaque origin, so its document reports its own height.
const frameScript = `addEventListener("DOMContentLoaded", () => {
  const body = document.body;
  let last;
  const report = () => {
    const height = Math.ceil(Math.max(body.getBoundingClientRect().height, body.scrollHeight));
    if (height === last) return;
    last = height;
    parent.postMessage({ type: "hvc-preview-height", height }, "*");
  };
  new ResizeObserver(report).observe(body);
  addEventListener("load", report, true);
  report();
});`;

// A row that scrolls back into the virtual list starts at the height it had before.
const frameHeights = new Map<string, number>();

export function Visualization({ title, reference, load }: {
  title: string; reference: string; load?: (reference: string) => Promise<string | undefined>;
}) {
  const [result, setResult] = useState<{ reference: string; html?: string }>();
  const [theme, setTheme] = useState("");
  const [sized, setSized] = useState<{ reference: string; height: number }>();
  const wrapper = useRef<HTMLDivElement>(null);
  const iframe = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    const resize = (event: MessageEvent) => {
      if (event.origin !== "null" || !iframe.current || event.source !== iframe.current.contentWindow
        || event.data?.type !== "hvc-preview-height") return;
      const { height } = event.data;
      if (typeof height !== "number" || !Number.isFinite(height)) return;
      const next = Math.max(44, Math.ceil(height));
      frameHeights.delete(reference);
      frameHeights.set(reference, next);
      if (frameHeights.size > 200) frameHeights.delete(frameHeights.keys().next().value!);
      setSized({ reference, height: next });
    };
    window.addEventListener("message", resize);
    return () => window.removeEventListener("message", resize);
  }, [reference]);
  useEffect(() => {
    if (!wrapper.current) return;
    const measure = () => { if (wrapper.current) setTheme(frameTheme(wrapper.current)); };
    measure();
    const observer = new MutationObserver(measure);
    observer.observe(document.documentElement, { attributes: true });
    observer.observe(document.body, { attributes: true });
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!load) return;
    let active = true;
    void load(reference).then((html) => { if (active) setResult({ reference, html }); },
      () => { if (active) setResult({ reference }); });
    return () => { active = false; };
  }, [reference, load]);
  const html = result?.reference === reference ? result.html : undefined;
  const srcDoc = useMemo(() => html ? `<!doctype html><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="${csp}">
    <style>${theme}</style><script>${frameScript}</script>${html}` : undefined, [html, theme]);
  const [frame, setFrame] = useState<{ document: string; src: string }>();
  useEffect(() => {
    if (!srcDoc || !window.hvc?.preview) return;
    let closed = false;
    let ownedURL: string | undefined;
    void window.hvc.preview(srcDoc).then(src => {
      if (closed) window.hvc.releasePreview(src);
      else {
        ownedURL = src;
        setFrame({ document: srcDoc, src });
      }
    }, () => setResult({ reference }));
    return () => {
      closed = true;
      if (ownedURL) window.hvc.releasePreview(ownedURL);
    };
  }, [reference, srcDoc]);
  const src = frame?.document === srcDoc ? frame?.src : undefined;
  const inline = !window.hvc?.preview ? srcDoc : undefined;
  const height = sized?.reference === reference ? sized.height : frameHeights.get(reference);
  return <div ref={wrapper}>
    {src || inline ? <iframe ref={iframe} className="tn-chat-visualization" title={title} src={src} srcDoc={inline} sandbox="allow-scripts"
      referrerPolicy="no-referrer" loading="lazy" style={height ? { height } : undefined} />
      : <p className="tn-chat-image-note">{!load || result?.reference === reference
        ? t("Unable to load this HTML preview.", "HTMLプレビューを読み込めません。") : t("Loading preview…", "プレビューを読み込み中…")}</p>}
  </div>;
}

const visualizeDirective = /^\uE200visualize\uE202(.+)\uE201\s*$/u;

function splitVisualizations(text: string) {
  const parts: ({ text: string } | { path: string; title: string })[] = [];
  let lines: string[] = [];
  let fence: string | undefined;
  for (const line of text.split("\n")) {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker?.[1]) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2]?.trim()) fence = undefined;
    }
    const directive = !fence && visualizeDirective.exec(line)?.[1];
    if (directive) {
      try {
        const value: { path?: unknown; title?: unknown } = JSON.parse(directive);
        if (typeof value.path === "string" && /\.html?$/i.test(value.path) && !/[\r\n\0]/.test(value.path)) {
          if (lines.length) parts.push({ text: lines.join("\n") });
          lines = [];
          parts.push({ path: value.path, title: typeof value.title === "string" ? value.title : value.path });
          continue;
        }
      } catch {}
    }
    lines.push(line);
  }
  if (lines.length) parts.push({ text: lines.join("\n") });
  return parts;
}

export const MessageMarkdown = memo(function MessageMarkdown({ text, actions, query = "" }: {
  text: string; actions: MarkdownActions; query?: string;
}) {
  return <div className="tn-chat-markdown">
    {splitVisualizations(displayAssistant(text)).map((part, index) => "text" in part
      ? <MarkdownPart key={index} text={part.text} actions={actions} query={query} />
      : <Visualization key={index} title={part.title} reference={part.path} load={actions.onLoadVisualization} />)}
  </div>;
});

function MarkdownPart({ text, actions, query }: { text: string; actions: MarkdownActions; query: string }) {
  const components: Components = {
    a: ({ href = "", children }) => <ChatLink href={href} actions={actions}>{markChildren(children, query)}</ChatLink>,
    img: ({ src, alt }) => <Bitmap key={String(src)} src={typeof src === "string" ? src : ""} alt={alt ?? ""} load={actions.onLoadMarkdownImage} />,
    pre: ({ node, children }) => {
      const child = Children.toArray(children)[0];
      const className = isValidElement<{ className?: string }>(child) ? child.props.className : undefined;
      const language = /(?:^|\s)language-(\S+)/.exec(className ?? "")?.[1];
      const code = nodeText(children).replace(/\n$/, "");
      const start = node?.position?.start.offset;
      const end = node?.position?.end.offset;
      return <CodeBlock code={code} language={language} query={query} run={actions.onRunCode}
        closed={start !== undefined && end !== undefined && closedFence(text.slice(start, end), code)} />;
    },
    code: ({ node, children, className }) => {
      const code = nodeText(children);
      const file = node?.position && parseFileLinkDestination(code) && inlineFileLocation(code);
      return <code className={className}>{file && actions.onFileLink
        ? <ChatLink href={code} inlineFile={file} actions={actions}>{highlighted(code, query)}</ChatLink>
        : highlighted(code, query)}</code>;
    },
    table: ({ children }) => <div className="tn-chat-markdown-table"><table>{children}</table></div>,
  };
  const markComponents = Object.fromEntries(
    ["p", "li", "strong", "em", "del", "th", "td", "h1", "h2", "h3", "h4", "h5", "h6"].map((tag) => [
      tag, ({ node: _node, children, ...props }: HTMLAttributes<HTMLElement> & ExtraProps) =>
        createElement(tag, props, markChildren(children, query)),
    ]),
  );
  Object.assign(components, markComponents);
  return <Markdown skipHtml remarkPlugins={[remarkGfm, remarkProseFiles]} components={components}
    urlTransform={(url, key) => {
      // Markdown escapes the brackets around IPv6 hosts, which URL requires literally.
      if (key === "href") url = url.replace(/^(https?:\/\/)%5B([\da-f:.]+)%5D/i, "$1[$2]");
      return (fileLink(url) || safeExternal(url) || (key === "href" && appLink(url))) ? url : "";
    }}>{text}</Markdown>;
}

export function UserMessageText({ text, actions, query, prefix }: { text: string; actions: MarkdownActions; query: string; prefix?: ReactNode }) {
  const links = /\[((?:\\.|[^\]\\\r\n])+)\]\((<[^>\r\n]+>|[^\s)]+)\)|(?<![\w:/?&=@.%+\-])(https:\/\/(?:www\.)?github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+(?:[/?#][^\s<>()\[\]{}"'\x60]*)?)(?![\w/])/gi;
  const parts: ReactNode[] = [];
  let offset = 0;
  let remaining = 64;
  function appendProse(value: string) {
    for (const part of proseFileParts(value, remaining)) {
      if (part.type === "text") parts.push(highlighted(part.value, query));
      else {
        remaining--;
        parts.push(<ChatLink key={parts.length} href={part.url} actions={actions} prosePath>
          {highlighted(part.children[0].value, query)}
        </ChatLink>);
      }
    }
  }
  for (const match of text.matchAll(links)) {
    const raw = match[3]?.replace(/[.,;:!?]+$/, "");
    const href = match[2]?.replace(/^<|>$/g, "") ?? raw;
    const label = match[1]?.replace(/\\([\\[\]*_&])/g, "$1") ?? raw;
    if (!label || !href || !(fileLink(href) || safeExternal(href) || appLink(href))) continue;
    appendProse(text.slice(offset, match.index));
    parts.push(<ChatLink key={`link-${match.index}`} href={href} actions={actions}>{highlighted(label, query)}</ChatLink>);
    offset = match.index + (raw?.length ?? match[0].length);
  }
  appendProse(text.slice(offset));
  return <div className="tn-chat-user-text">{prefix}{parts}</div>;
}
