import {
  useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent,
} from "react";
import {
  ArrowUpRight, AtSign, Check, ChevronRight, CodeXml,
  Copy, Eye, FilePen, Files as FilesGlyph,
  Folder, FolderOpen, FolderTree, Link2, LocateFixed, Save, Table2, TextWrap, X,
} from "lucide-react";
import { t } from "../i18n";
import { SidebarMenu, type MenuEntry } from "../sidebar/controls";
import { AlertDialog, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogPopup, AlertDialogTitle } from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { RenderErrorBoundary } from "../ui/RenderErrorBoundary";
import { FileOpenInPicker } from "./FileOpenInPicker";
import { FileBrowserTree } from "./FileBrowserTree";
import { FileSourceEditor, type SourceProps } from "./FileSourceEditor";
import { CodeTokens } from "../ui/CodeTokens";
import { PierreEntryIcon } from "../ui/PierreEntryIcon";
import { WordWrapDefault } from "../settings/wordWrap";
import { writeClipboard } from "../ui/clipboard";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import type { FileEntry, FileErrorCode, FileInvoker, FileLocation, FileRequest, FileResponse } from "./contract";
import {
  discardFileEdits, displayedFileText, editFileText, flushFileEdit, restoreFileLineEndings, useFileDrafts,
} from "./drafts";
import { FileFailure, FileIconButton, FileSurfaceToggle, FileLoading, fileErrorMessage, useFileSetting } from "./fileUi";
import { isWorkspaceRelativePath, serializeFileMention } from "./links";
import { DelimitedFileTable, PreviewBody, RenderedMarkdown } from "./PreviewBody";
import "./files.css";

export interface FilesPanelProps {
  threadID: string;
  invoke: FileInvoker;
  requestedPath?: FileLocation;
  onLocationChange?: (path?: string) => void;
  projectName?: string;
  workingDirectoryKey?: string;
  onMention?: (path: string) => void;
  onOpenExternalLink?: (url: string) => void;
}

type Tree = Extract<FileResponse, { kind: "tree" }>;
const emptyTree: FileEntry[] = [];
interface PaneSelection {
  location?: FileLocation;
  folder?: string;
  trail: { path: string; file: boolean };
}
const paneSelections = new Map<string, PaneSelection>();
const paneKey = (threadID: string, workingDirectoryKey?: string) => JSON.stringify([threadID, workingDirectoryKey]);

function parentPath(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

function EntryIcon({ entry, open }: { entry: FileEntry; open?: boolean }) {
  if (entry.kind === "directory") return open ? <FolderOpen className="hvc-files-folder-icon" size={14} /> : <Folder className="hvc-files-folder-icon" size={14} />;
  if (entry.kind === "link") return <Link2 size={14} />;
  return <PierreEntryIcon pathValue={entry.path} kind="file" className="size-3.5" />;
}

function SourceEditor(props: SourceProps) {
  if (typeof ResizeObserver === "function" && typeof IntersectionObserver === "function") {
    return <RenderErrorBoundary fallback={<TextAreaEditor {...props} />}>
      <FileSourceEditor {...props} />
    </RenderErrorBoundary>;
  }
  return <TextAreaEditor {...props} />;
}

function TextAreaEditor({text, editable, location, wrap, onChange, save}: SourceProps) {
  const editor = useRef<HTMLTextAreaElement>(null);
  const source = useRef<HTMLDivElement>(null);
  const applied = useRef<FileLocation>(undefined);
  const current = useRef<HTMLElement | null>(null);
  const [composing, setComposing] = useState(false);
  useLayoutEffect(() => {
    // Opening from the explorer hands the caret to the source editor.
    if (document.activeElement?.localName === "file-tree-container") editor.current?.focus({preventScroll: true});
  }, []);
  const normalized = text.replace(/\r\n?/g, "\n");
  // Keep native editing and IME. The colored view shares the textarea's content box and
  // uses wrapping line boxes rather than multiplying by an estimated character width.
  const styled = normalized.length <= 100_000 && normalized.split("\n", 3001).length <= 3000 && !composing;
  const language = location.path.split("/").at(-1)?.split(".").at(-1);
  function syncScroll() {
    const area = editor.current;
    const content = source.current;
    if (!area || !content) return;
    content.style.width = (area.clientWidth + 34) + "px";
    content.style.transform = "translateY(" + -area.scrollTop + "px)";
    content.style.setProperty("--source-scroll", -area.scrollLeft + "px");
  }
  function syncLine() {
    const area = editor.current;
    if (!area || !source.current) return;
    const line = area.value.slice(0, area.selectionStart).split("\n").length;
    const next = source.current.querySelector<HTMLElement>('[data-line="' + line + '"]');
    if (current.current === next) return;
    current.current?.removeAttribute("data-caret");
    next?.setAttribute("data-caret", "");
    current.current = next;
  }
  useLayoutEffect(() => {
    syncScroll();
    syncLine();
    if (typeof ResizeObserver === "undefined" || !editor.current || !styled) return;
    const observer = new ResizeObserver(syncScroll);
    observer.observe(editor.current);
    return () => observer.disconnect();
  }, [styled, text, wrap]);
  useEffect(() => {
    const area = editor.current;
    if (!area || !location.line || applied.current === location) return;
    applied.current = location;
    const lines = area.value.split("\n");
    if (location.line > lines.length) return;
    let start = 0;
    for (let index = 1; index < location.line; index++) start += (lines[index - 1]?.length ?? 0) + 1;
    let end = start + (lines[location.line - 1]?.length ?? 0);
    const last = Math.min(location.endLine ?? location.line, lines.length);
    for (let index = location.line; index < last; index++) end += (lines[index]?.length ?? 0) + 1;
    if (location.column) start = Math.min(end, start + location.column - 1);
    area.focus({ preventScroll: true });
    area.setSelectionRange(start, end);
    const height = Number.parseFloat(getComputedStyle(area).lineHeight) || 19;
    syncLine();
    const offset = current.current?.offsetTop ?? (location.line - 1) * height;
    area.scrollTop = Math.max(0, offset - area.clientHeight / 2);
    syncScroll();
  }, [location, text]);

  return <div className="hvc-files-source-wrap" data-styled={styled} data-wrap={wrap}>
    {styled && <div className="hvc-files-source-lines" aria-hidden="true" ref={source} inert>
      <CodeTokens code={normalized} language={language} lines/>
    </div>}
    <textarea ref={editor} className="hvc-files-source" aria-label={t("File Contents", "ファイルの内容")}
      data-wrap={wrap} wrap={wrap ? "soft" : "off"}
      readOnly={!editable} spellCheck={false} value={text}
      onChange={(event) => onChange(restoreFileLineEndings(text, event.target.value))}
      onScroll={syncScroll} onSelect={syncLine} onFocus={syncLine}
      onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
          event.preventDefault();
          event.stopPropagation();
          save();
        }
      }} />
  </div>;
}

// Breadcrumb structure and retained trail are adapted from T3 Code v0.1.16
// apps/web/src/components/files/{filePath.ts,FileBreadcrumbs.tsx} (MIT).
function Breadcrumbs({ projectName, trail, current, endsWithFile, childrenByPath, onNavigate, onContext }: {
  projectName: string; trail: string; current: string; endsWithFile: boolean;
  childrenByPath: Map<string, FileEntry[]>;
  onNavigate(path: string, kind: "file" | "directory"): void;
  onContext(event: MouseEvent<HTMLButtonElement>, path: string): void;
}) {
  const host = useRef<HTMLElement>(null);
  useEffect(() => {
    if (host.current) host.current.scrollLeft = host.current.scrollWidth;
  }, [trail]);
  const crumbs = trail.split("/").filter(Boolean);
  const parts = [projectName, ...crumbs];
  return <nav aria-label={t("File path", "ファイルパス")} className="hvc-files-breadcrumbs" ref={host}>
    {parts.map((label, index) => {
      const path = crumbs.slice(0, index).join("/");
      const file = endsWithFile && index === parts.length - 1;
      const siblings = file ? [] : childrenByPath.get(path) ?? [];
      return <span key={path} className="hvc-files-crumb">
        <button type="button" className="hvc-files-crumb-label" data-current={path === current}
          aria-current={path === current ? "location" : undefined} title={path || projectName}
          onClick={() => onNavigate(path, file ? "file" : "directory")}
          onContextMenu={(event) => onContext(event, path)}>{label}</button>
        {siblings.length > 0 && <Menu>
          <MenuTrigger render={<button type="button" className="hvc-files-crumb-menu-trigger"
            aria-label={t(`Browse ${label}`, `${label}を参照`)} title={t(`Browse ${label}`, `${label}を参照`)} /> }>
            <ChevronRight size={14} aria-hidden />
          </MenuTrigger>
          <MenuPopup align="start" className="hvc-files-browse-menu">
            {siblings.slice(0, 250).map((item) => <MenuItem key={item.path} disabled={item.kind === "link"}
              onClick={() => { if (item.kind !== "link") onNavigate(item.path, item.kind); }}>
              <EntryIcon entry={item} />{item.name}
            </MenuItem>)}
          </MenuPopup>
        </Menu>}
      </span>;
    })}
  </nav>;
}

function FilesPane({
  threadID, invoke, requestedPath, projectName, workingDirectoryKey, onMention, onOpenExternalLink, onLocationChange,
}: FilesPanelProps) {
  const key = paneKey(threadID, workingDirectoryKey);
  const [tree, setTree] = useState<Tree>();
  const [treeError, setTreeError] = useState<FileErrorCode>();
  const [preview, setPreview] = useState<{ path: string; result: FileResponse }>();
  const [location, setLocation] = useState(() => paneSelections.get(key)?.location);
  useEffect(() => { onLocationChange?.(location?.path); }, [location?.path, onLocationChange]);
  const [folder, setFolder] = useState(() => paneSelections.get(key)?.folder);
  const [trail, setTrail] = useState(() => paneSelections.get(key)?.trail ?? { path: "", file: false });
  const [treeRefresh, setTreeRefresh] = useState(0);
  const [fileRefresh, setFileRefresh] = useState(0);
  const [loadingTree, setLoadingTree] = useState(true);
  const [menu, setMenu] = useState<{ x: number; y: number; path: string }>();
  const [showDrafts, setShowDrafts] = useState(false);
  const [discard, setDiscard] = useState<string>();
  const [notice, setNotice] = useState<FileErrorCode>();
  const [copied, setCopied] = useState(false);
  const [renderMarkdown, setRenderMarkdown] = useFileSetting("render-markdown", false);
  const [renderTable, setRenderTable] = useFileSetting("render-table", true);
  const [wrap, setWrap] = useFileSetting("word-wrap", useContext(WordWrapDefault));
  const [showExplorer, setShowExplorer] = useFileSetting("explorer-open", true);
  const [renderOnLine, setRenderOnLine] = useState(false);
  const [explorerWidth, setExplorerWidth] = useState(() => {
    try { return Number(localStorage.getItem("hvc.files.explorer-width")) || 256; } catch { return 256; }
  });
  const [panelWidth, setPanelWidth] = useState(640);
  const [reveal, setReveal] = useState<{ path: string; focus?: boolean } | undefined>(() => location ? { path: location.path } : undefined);
  const host = useRef<HTMLElement>(null);
  const navigation = useRef(0);
  const drafts = useFileDrafts(threadID);
  const activeDraft = drafts.find((entry) => entry.path === location?.path);
  const entries = tree?.entries;
  const childrenByPath = useMemo(() => {
    const map = new Map<string, FileEntry[]>();
    for (const entry of entries ?? []) {
      if (entry.kind === "link") continue;
      const parent = parentPath(entry.path);
      const children = map.get(parent) ?? [];
      children.push(entry);
      map.set(parent, children);
    }
    return map;
  }, [entries]);
  const draftPaths = useMemo(() => new Set(drafts.map((draft) => draft.path)), [drafts]);
  const current = location?.path ?? folder ?? "";
  const body = preview?.path === location?.path ? preview?.result : undefined;
  const source = body?.kind === "text" && location ? displayedFileText(threadID, location.path, body) : activeDraft?.original;
  const text = activeDraft?.text ?? source?.text;
  const format = /\.(?:md|markdown|mdown|mkd)$/i.test(current) ? "markdown" : /\.(?:csv|tsv)$/i.test(current) ? "table" : undefined;
  const rendered = Boolean(format && text !== undefined && (!location?.line || renderOnLine) &&
    (format === "markdown" ? renderMarkdown : renderTable));
  const editable = Boolean(source?.writable && (!activeDraft || source.revision === activeDraft.original.revision) && activeDraft?.issue !== "changed" && activeDraft?.issue !== "missing" &&
    activeDraft?.issue !== "unsupportedPath" && activeDraft?.issue !== "readOnly");
  const maxWidth = Math.max(160, Math.min(560, panelWidth - 256));
  const width = Math.max(160, Math.min(maxWidth, explorerWidth));
  const displayName = projectName ?? tree?.displayName ?? t("Workspace", "ワークスペース");

  const call = async (request: FileRequest): Promise<FileResponse> => {
    try { return await invoke(request); } catch { return { kind: "error", code: "failed" }; }
  };
  const showFile = (target: FileLocation, options: { scroll?: boolean } = {}) => {
    if (location && location.path !== target.path) void flushFileEdit(threadID, location.path).catch(() => {});
    setLocation(target);
    setFolder(undefined);
    setTrail({ path: target.path, file: true });
    setRenderOnLine(false);
    setNotice(undefined);
    setMenu(undefined);
    setCopied(false);
    if (options.scroll) setReveal({ path: target.path });
  };
  const showFolder = (path: string) => {
    if (location) void flushFileEdit(threadID, location.path).catch(() => {});
    setLocation(undefined);
    setFolder(path);
    setMenu(undefined);
    setNotice(undefined);
    setTrail((old) => !path || old.path === path || old.path.startsWith(`${path}/`) ? old : { path, file: false });
    setReveal({ path });
  };
  const resolveLink = (path: string, base?: string) => {
    const id = ++navigation.current;
    void call({ action: "resolve", threadID, path, base }).then((result) => {
      if (navigation.current !== id) return;
      if (result.kind === "location") {
        if (result.entryKind === "file") showFile(result.location, { scroll: true });
        else showFolder(result.location.path);
      } else if (result.kind === "error") setNotice(result.code);
    });
  };

  useEffect(() => {
    paneSelections.delete(key);
    paneSelections.set(key, { location, folder, trail });
    if (paneSelections.size > 50) paneSelections.delete(paneSelections.keys().next().value!);
  }, [folder, key, location, trail]);

  useEffect(() => {
    if (!requestedPath) return;
    if (isWorkspaceRelativePath(requestedPath.path) && !/^file:/i.test(requestedPath.path)) {
      showFile({ ...requestedPath }, { scroll: true });
    } else {
      const id = ++navigation.current;
      void call({ action: "resolve", threadID, ...requestedPath }).then((result) => {
        if (navigation.current !== id) return;
        if (result.kind === "location") {
          if (result.entryKind === "file") showFile(result.location, { scroll: true });
          else showFolder(result.location.path);
        } else if (result.kind === "error") setNotice(result.code);
      });
    }
    return () => { navigation.current++; };
  }, [requestedPath, threadID, workingDirectoryKey]);

  useEffect(() => {
    let active = true;
    setLoadingTree(true);
    setTreeError(undefined);
    void call({ action: "tree", threadID }).then((result) => {
      if (!active) return;
      setLoadingTree(false);
      if (result.kind === "tree") setTree(result);
      else {
        setTree(undefined);
        setTreeError(result.kind === "error" ? result.code : "failed");
      }
    });
    return () => { active = false; };
  }, [invoke, threadID, treeRefresh, workingDirectoryKey]);

  useEffect(() => {
    if (!location) return;
    let active = true;
    setPreview(undefined);
    setNotice(undefined);
    void call({ action: "preview", threadID, path: location.path }).then((result) => {
      if (!active) return;
      setPreview({ path: location.path, result });
      if (result.kind === "text" && result.writable && activeDraft?.issue &&
          result.revision === activeDraft.original.revision) {
        void flushFileEdit(threadID, location.path).catch(() => {});
      }
    });
    return () => { active = false; };
  }, [invoke, location?.path, fileRefresh, treeRefresh, threadID, workingDirectoryKey]);

  useEffect(() => {
    if (!host.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((observations) => {
      for (const item of observations) {
        if (item.target === host.current) setPanelWidth(item.contentRect.width);
      }
    });
    observer.observe(host.current);
    return () => observer.disconnect();
  }, [showExplorer, Boolean(location), Boolean(tree)]);

  useEffect(() => {
    if (!showDrafts) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing) setShowDrafts(false);
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [showDrafts]);

  const retry = () => {
    setNotice(undefined);
    const path = location?.path;
    if (path) void flushFileEdit(threadID, path).catch(() => {});
    setFileRefresh((value) => value + 1);
  };
  const refreshTree = () => setTreeRefresh((value) => value + 1);
  const changeWidth = (next: number) => {
    const limited = Math.max(160, Math.min(maxWidth, next));
    setExplorerWidth(limited);
    try { localStorage.setItem("hvc.files.explorer-width", String(limited)); } catch { /* Storage can be unavailable. */ }
  };
  const dragResize = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const element = event.currentTarget;
    element.setPointerCapture(event.pointerId);
    const start = event.clientX;
    const drag = (movement: globalThis.PointerEvent) => changeWidth(width + start - movement.clientX);
    const finish = () => {
      element.removeEventListener("pointermove", drag);
      element.removeEventListener("lostpointercapture", finish);
    };
    element.addEventListener("pointermove", drag);
    element.addEventListener("lostpointercapture", finish, { once: true });
  };
  const save = () => {
    if (!location) return;
    setNotice(undefined);
    void flushFileEdit(threadID, location.path).catch(() => {});
  };
  const clipboard = async (value: string) => {
    try { await writeClipboard(value); return true; } catch { setNotice("failed"); return false; }
  };
  const nativeAction = (action: "open" | "reveal" | "copyPath", path: string) => {
    setMenu(undefined);
    void call({ action, threadID, path }).then((result) => {
      if (result.kind === "error") setNotice(result.code);
      if (result.kind === "path") void clipboard(result.path);
    });
  };
  const mention = (path: string, copy: boolean) => {
    setMenu(undefined);
    void call({ action: "resolve", threadID, path }).then((result) => {
      if (result.kind === "error") setNotice(result.code);
      else if (result.kind === "location") {
        if (copy) void clipboard(serializeFileMention(result.location.path));
        else onMention?.(result.location.path);
      }
    });
  };
  const contextMenu = (event: MouseEvent<HTMLButtonElement>, path: string) => {
    event.preventDefault();
    setMenu({x: event.clientX, y: event.clientY, path});
  };
  const fileActions = (path: string): MenuEntry[] => {
    const actions: MenuEntry[] = [
      {label: t("Open", "開く"), icon: <ArrowUpRight />, choose: () => nativeAction("open", path)},
      {label: t("Reveal in Finder", "Finderで表示"), icon: <LocateFixed />, choose: () => nativeAction("reveal", path)},
      "separator",
      {label: t("Copy path", "パスをコピー"), icon: <Copy />, choose: () => nativeAction("copyPath", path)},
    ];
    if (path) actions.push({label: t("Copy mention", "メンションをコピー"), icon: <FilesGlyph />, choose: () => mention(path, true)});
    if (path && onMention) actions.push({label: t("Mention in composer", "入力欄でメンション"), icon: <AtSign />, choose: () => mention(path, false)});
    return actions;
  };
  const bodyError = body?.kind === "error" ? body.code : undefined;
  const draftIssue = activeDraft?.issue ?? (activeDraft && body?.kind === "text" && source?.revision !== activeDraft.original.revision ? "changed" : undefined);
  const error = notice ?? draftIssue;
  const chromeVisible = Boolean(location || folder !== undefined);
  return <section className="hvc-files-panel" aria-label={t("Files", "ファイル")} ref={host}>
    {chromeVisible && <div className="hvc-files-file-header">
      <Breadcrumbs projectName={displayName} trail={trail.path} current={current} endsWithFile={trail.file}
        childrenByPath={childrenByPath} onNavigate={(path, kind) => {
          navigation.current++;
          if (kind === "file") showFile({ path }, { scroll: true });
          else showFolder(path);
        }} onContext={contextMenu} />
      <div className="hvc-files-tools">
        <FileOpenInPicker folder={!location} onOpen={action => nativeAction(action, current)} />
        {(!rendered && text !== undefined || body?.kind === "largeText") && <FileSurfaceToggle
          label={wrap ? t("Disable word wrap", "折り返しを無効にする") : t("Enable word wrap", "折り返しを有効にする")}
          pressed={wrap} onPress={() => setWrap(!wrap)}><TextWrap className="size-3.5" /></FileSurfaceToggle>}
        {format && text !== undefined && <FileSurfaceToggle label={rendered
          ? format === "markdown" ? t("Show markdown source", "Markdownソースを表示") : t("Show source", "ソースを表示")
          : format === "markdown" ? t("Show rendered markdown", "レンダリングしたMarkdownを表示") : t("Show table", "表を表示")}
          pressed={rendered} onPress={() => {
            setRenderOnLine(true);
            if (format === "markdown") setRenderMarkdown(!rendered);
            else setRenderTable(!rendered);
          }}>{rendered ? <CodeXml className="size-3.5" /> : format === "markdown" ? <Eye className="size-3.5" /> : <Table2 className="size-3.5" />}</FileSurfaceToggle>}
        {text !== undefined && <FileIconButton label={copied ? t("Copied", "コピー済み") : t("Copy contents", "内容をコピー")} onClick={() => {
          void clipboard(text).then((result) => setCopied(result));
        }}>{copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}</FileIconButton>}
        {activeDraft && <FileIconButton label={t("Save file", "ファイルを保存")} onClick={save} disabled={Boolean(activeDraft.inFlight)}><Save size={15} /></FileIconButton>}
        {location && <FileSurfaceToggle label={showExplorer ? t("Hide file explorer", "ファイルエクスプローラーを非表示") : t("Show file explorer", "ファイルエクスプローラーを表示")}
          pressed={showExplorer} onPress={() => setShowExplorer(!showExplorer)}><FolderTree className="size-3.5" /></FileSurfaceToggle>}
      </div>
    </div>}
    {error && <div className="hvc-files-notice hvc-files-error" role="alert">
      <span>{fileErrorMessage(error)}</span>
      {activeDraft && <button type="button" disabled={Boolean(activeDraft.inFlight)} onClick={() => setDiscard(activeDraft.path)}>
        {t("Discard Edits…", "編集内容を破棄…")}
      </button>}
    </div>}
    {!error && source && !source.writable && <div className="hvc-files-notice">{t("Read-only file", "読み取り専用ファイル")}</div>}
    <div className="hvc-files-surface">
      {location && <div className="hvc-files-preview">
        {text !== undefined && source ? rendered
          ? format === "markdown"
            ? <RenderedMarkdown text={text} onOpenFile={(path) => resolveLink(path, current)} onOpenExternalLink={onOpenExternalLink} />
            : <DelimitedFileTable key={current} text={text} tabSeparated={/\.tsv$/i.test(current)} />
          : <SourceEditor key={current} text={text} editable={editable} location={location} wrap={wrap} save={save}
            onChange={(next) => editFileText(threadID, location.path, activeDraft?.original ?? source, next, invoke)} />
          : bodyError ? <FileFailure message={fileErrorMessage(bodyError)} retry={retry} />
          : body && ["largeText", "binary", "sqlite", "archive", "image", "pdf"].includes(body.kind)
            ? <PreviewBody key={`${current}:${fileRefresh}:${treeRefresh}`} invoke={invoke} threadID={threadID} location={location}
              preview={body as Parameters<typeof PreviewBody>[0]["preview"]} wrap={wrap} retry={retry} savePdf={() => {
                if (body.kind === "pdf") void call({ action: "exportPdf", threadID, path: current, revision: body.revision })
                  .then((result) => { if (result.kind === "error") setNotice(result.code); });
              }} />
            : <FileLoading />}
      </div>}
      <aside className="hvc-files-explorer" hidden={Boolean(location && !showExplorer)}
        style={location ? { width } : undefined} data-in-preview={Boolean(location)} aria-label={t("File explorer", "ファイルエクスプローラー")}>
        {location && <div className="hvc-files-resizer" role="separator" aria-orientation="vertical" aria-valuenow={width}
          aria-valuemin={160} aria-valuemax={maxWidth} tabIndex={0} aria-label={t("Resize file explorer", "ファイルエクスプローラーの幅を変更")}
          onPointerDown={dragResize} onKeyDown={(event) => {
            const next = { ArrowLeft: width + 16, ArrowRight: width - 16, Home: 160, End: maxWidth }[event.key];
            if (next !== undefined) { event.preventDefault(); changeWidth(next); }
          }} />}
        <FileBrowserTree threadID={threadID} entries={entries ?? emptyTree} current={current} reveal={reveal}
          loading={loadingTree || !!treeError} refresh={refreshTree} name={displayName} drafts={draftPaths}
          onFile={path => { navigation.current++; showFile({path}); }} onMenu={setMenu}
          actions={drafts.length > 0 && <FileIconButton size="icon-xs" label={t("Unsaved Files", "未保存のファイル")} aria-expanded={showDrafts}
            onClick={() => setShowDrafts(!showDrafts)}><FilePen size={14} /></FileIconButton>}>
          {showDrafts && drafts.length > 0 && <div className="hvc-files-draft-list">
            {drafts.map((draft) => <div key={draft.path}>
              <button type="button" onClick={() => { showFile({ path: draft.path }, { scroll: true }); setShowDrafts(false); }}>{draft.path}</button>
              <FileIconButton label={t("Copy edits", "編集内容をコピー")} onClick={() => void clipboard(draft.text)}><Copy size={13} /></FileIconButton>
              <FileIconButton label={t("Discard edits", "編集内容を破棄")} disabled={Boolean(draft.inFlight)} onClick={() => setDiscard(draft.path)}><X size={13} /></FileIconButton>
            </div>)}
          </div>}
          {tree?.truncated && <div className="hvc-files-notice">{t("Only part of this file tree is shown.", "ファイルツリーの一部を表示しています。")}</div>}
          {treeError ? <FileFailure message={fileErrorMessage(treeError)} retry={refreshTree} />
            : !tree && loadingTree ? <FileLoading label={t("Loading files…", "ファイルを読み込み中…")} />
            : null}
        </FileBrowserTree>
      </aside>
    </div>
    {menu && <SidebarMenu label={menu.path || displayName} anchor={menu} close={() => setMenu(undefined)}
      items={fileActions(menu.path)} />}
    {discard && <AlertDialog open onOpenChange={open => { if (!open) setDiscard(undefined); }}>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("Discard unsaved edits?", "未保存の編集内容を破棄しますか？")}</AlertDialogTitle>
          <AlertDialogDescription>{discard}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <Button variant="outline" data-slot="dialog-action" onClick={() => setDiscard(undefined)}>{t("Keep Editing", "編集を続ける")}</Button>
          <Button variant="destructive" onClick={() => {
            discardFileEdits(threadID, discard);
            setDiscard(undefined);
            setNotice(undefined);
            setFileRefresh(value => value + 1);
          }}>{t("Discard Edits", "編集内容を破棄")}</Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>}
  </section>;
}

export function FilesPanel(props: FilesPanelProps) {
  return <FilesPane key={paneKey(props.threadID, props.workingDirectoryKey)} {...props} />;
}
