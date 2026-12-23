import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  ArrowLeft, Check, ChevronRight, File, FileSearch, Folder, FolderPlus,
  House, MessageSquare, MessageSquareText, MessageSquareDashed, Pin, TextSearch, Settings, SquarePen, X,
} from "lucide-react";
import { Command, CommandDialog, CommandDialogPopup, CommandInput, CommandItem,
  CommandListHeading, CommandListVirtualized, CommandPanel, CommandShortcut } from "../ui/command";
import { Button } from "../ui/button";
import { PaletteFooter } from "./PaletteFooter";
import { PickerRowContent } from "../ui/picker-row-content";
import { PierreEntryIcon } from "../ui/PierreEntryIcon";
import { Toggle } from "../ui/toggle";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ProjectIcon } from "../sidebar/controls";
import { HighlightedFileText } from "./HighlightedFileText";
import { ProjectContentResults } from "./ProjectContentResults";
import type { MessageHit } from "../commands";
import { now, selected, workingDirectory, type Snapshot } from "../domain";
import type { FileInvoker, FileResponse } from "../files/contract";
import { fileErrorMessage } from "../files/fileUi";
import { t } from "../i18n";
import { projectTitle, relativeTime } from "../sidebar/model";
import { effectiveShortcutLabel, resolveCommand } from "./config";
import type { KeybindingState } from "./contract";
import {
  candidateMessageThreads, chooserRows, filePaletteGroup, messageQuery, paletteGroups, paletteToggles,
  type PaletteAction, type PaletteContext, type PaletteIcon, type PaletteMode, type PaletteRow,
} from "./palette";
import { composingKey, keyboardPlatform, useKeyRules } from "./useKeybindings";
import "./keys.css";

type SearchResponse = Extract<FileResponse, { kind: "search" }>;
type FileMode = "files" | "contents";
const isFileMode = (mode: PaletteMode): mode is FileMode => mode === "files" || mode === "contents";

type Pane = { mode: PaletteMode; query: string; highlight?: string };
type Position = Pane & { parent?: Pane };
type FileOptions = { caseSensitive: boolean; wholeWord: boolean; regex: boolean };
const defaultFileOptions: FileOptions = { caseSensitive: false, wholeWord: false, regex: false };
type SearchResult<T> =
  | { identifier: string; result: T }
  | { identifier: string; error: string };

export interface CommandPaletteProps {
  mode: PaletteMode;
  snapshot: Snapshot;
  state?: KeybindingState;
  context?: PaletteContext;
  close: () => void;
  onAction: (action: PaletteAction) => void;
  searchMessages?: (query: string, threadIDs: string[]) => Promise<MessageHit[]>;
  fileInvoke?: FileInvoker;
}

const icons = {
  chat: MessageSquare, message: MessageSquareText, folder: Folder, new: SquarePen,
  add: FolderPlus, settings: Settings, home: House, find: TextSearch, file: File, fileFind: FileSearch,
} satisfies Record<PaletteIcon, typeof Folder>;
const listFocus = "button:not([disabled]):not([tabindex='-1']), input:not([disabled])";

export function CommandPalette({
  mode, snapshot, state, context, close, onAction, searchMessages, fileInvoke,
}: CommandPaletteProps) {
  const [pane, setPane] = useState<Position>(() => ({ mode, query: "" }));
  const [options, setOptions] = useState(defaultFileOptions);
  const [messages, setMessages] = useState<SearchResult<MessageHit[]>>();
  const [files, setFiles] = useState<SearchResult<SearchResponse>>();
  const [opened] = useState(now);
  const chooserOrder = useRef<string[]>([]);
  const restoreFocus = useRef(true);
  const searchField = useRef<HTMLInputElement>(null);
  // The portal can mount after the palette's own layout effect.
  const attachSearch = useCallback((input: HTMLInputElement | null) => {
    searchField.current = input;
    if (input && (document.activeElement === document.body || input.closest('[role="dialog"]')?.contains(document.activeElement))) {
      input.focus({ preventScroll: true });
    }
  }, []);
  const dialog = useRef<HTMLDivElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const listID = useId();
  const rules = useKeyRules(state);
  const { project, thread } = selected(snapshot.workspace);
  const threadID = thread?.id;
  const workspacePath = project && workingDirectory(project, thread);
  const name = project && projectTitle(project);
  const fileMode = isFileMode(pane.mode) ? pane.mode : undefined;
  const previousMode = useRef(mode);
  const cleanQuery = pane.query.trim();
  const candidates = useMemo(() => pane.mode === "default" && searchMessages
    ? candidateMessageThreads(snapshot, pane.query) : [], [pane.mode, pane.query, searchMessages, snapshot]);
  const messageID = candidates.length ? JSON.stringify([pane.query, candidates, snapshot.threads[threadID ?? ""]?.messages.at(-1)?.id]) : "";
  const fileID = fileMode && threadID && fileInvoke && (fileMode === "files" || cleanQuery)
    ? JSON.stringify([fileMode, threadID, workspacePath, cleanQuery, options]) : "";
  const currentMessage = messageID && messages?.identifier === messageID ? messages : undefined;
  const currentFile = fileID && files?.identifier === fileID ? files : undefined;

  useEffect(() => {
    if (previousMode.current !== mode) {
      previousMode.current = mode;
      setPane({ mode, query: "" });
      setOptions(defaultFileOptions);
    }
  }, [mode]);
  useLayoutEffect(() => {
    const previous = document.activeElement;
    searchField.current?.focus();
    return () => {
      if (!restoreFocus.current || !(previous instanceof HTMLElement) || !previous.isConnected) return;
      if (document.activeElement === document.body || dialog.current?.contains(document.activeElement)) {
        previous.focus({ preventScroll: true });
      }
    };
  }, []);
  useLayoutEffect(() => { searchField.current?.focus(); }, [pane.mode]);
  useEffect(() => {
    if (pane.mode !== "projects") {
      chooserOrder.current = [];
      return;
    }
    const known = new Set(chooserOrder.current);
    chooserOrder.current.push(...chooserRows(snapshot).map(row => row.id).filter(id => !known.has(id)));
  }, [pane.mode, snapshot]);

  useEffect(() => {
    if (!messageID || !searchMessages) return;
    let active = true;
    const [query, ids] = JSON.parse(messageID) as [string, string[]];
    const timer = setTimeout(() => {
      void searchMessages(messageQuery(query), ids).then(result => {
        if (active) setMessages({ identifier: messageID, result });
      }).catch(() => {
        if (active) setMessages({ identifier: messageID, error: t("Couldn't search thread messages.", "スレッドのメッセージを検索できませんでした。") });
      });
    }, 150);
    return () => { active = false; clearTimeout(timer); };
  }, [messageID, searchMessages]);

  useEffect(() => {
    if (!fileID || !fileMode || !threadID || !fileInvoke) return;
    let active = true;
    const timer = setTimeout(() => {
      void fileInvoke({
        action: "search", threadID, query: cleanQuery, mode: fileMode === "files" ? "path" : "content",
        ...options, ...(fileMode === "files" ? { includeDirectories: false } : {}),
      }).then(result => {
        if (!active) return;
        if (result.kind === "search") setFiles({ identifier: fileID, result });
        else if (result.kind === "error") setFiles({ identifier: fileID, error: fileErrorMessage(result.code) });
      }).catch(() => {
        if (active) setFiles({ identifier: fileID, error: t("Couldn't search project files.", "プロジェクトのファイルを検索できませんでした。") });
      });
    }, cleanQuery ? 120 : 0);
    return () => { active = false; clearTimeout(timer); };
  }, [fileID, fileInvoke, fileMode, threadID, cleanQuery, options]);

  const fileResult = currentFile && "result" in currentFile ? currentFile.result : undefined;
  const groups = fileMode
    ? fileResult?.entries.length && threadID ? [filePaletteGroup(fileMode, threadID, fileResult.entries, name)] : []
    : paletteGroups({
      snapshot, mode: pane.mode === "projects" ? "projects" : "default", query: pane.query, context, bindings: state,
      hits: currentMessage && "result" in currentMessage ? currentMessage.result : undefined,
      filesAvailable: Boolean(fileInvoke), chooserOrder: chooserOrder.current,
    });
  const rows = groups.flatMap(group => group.rows);
  const index = Math.max(0, rows.findIndex(row => row.id === pane.highlight));
  const highlighted = rows[index];
  const showSelection = !!pane.highlight || !!fileMode || (pane.mode === "default" && !cleanQuery);
  const optionID = showSelection && highlighted ? listID + "-" + highlighted.id : undefined;
  useLayoutEffect(() => {
    if (!optionID) return;
    const item = document.getElementById(optionID);
    if (index === 0 && results.current) results.current.scrollTop = 0;
    else item?.scrollIntoView?.({ block: "nearest" });
  }, [optionID, index]);

  function navigate(next: PaletteMode, preserve = false) {
    if (results.current) results.current.scrollTop = 0;
    setOptions(defaultFileOptions);
    setPane({ mode: next, query: "", parent: preserve ? { mode: pane.mode, query: pane.query, highlight: pane.highlight } : undefined });
  }
  function back() {
    setPane(pane.parent ?? { mode: "default", query: "" });
    setOptions(defaultFileOptions);
  }
  function choose(row: PaletteRow) {
    const { action } = row;
    if (action.kind === "chooseProject") {
      navigate("projects", true);
    } else if (action.kind === "search") {
      navigate(action.mode, true);
    } else {
      restoreFocus.current = false;
      close();
      onAction(action);
    }
  }
  function pin(target: PaletteRow) {
    if (!target.pinProject) return;
    const { id: projectID, pinned } = target.pinProject;
    onAction({ kind: "pinProject", projectID, pinned: !pinned });
  }
  function keyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || composingKey(event.nativeEvent)) return;
    const consume = () => { event.preventDefault(); event.stopPropagation(); };
    const modified = event.metaKey || event.ctrlKey || event.altKey;
    const command = resolveCommand(event.nativeEvent, { platform: keyboardPlatform }, rules);
    if (command && Object.hasOwn(paletteToggles, command)) {
      consume();
      if (event.repeat) return;
      const next = paletteToggles[command as keyof typeof paletteToggles];
      if (next === pane.mode || next === "default" && pane.mode === "projects") close();
      else navigate(next);
      return;
    }
    if (event.key === "Tab" && !modified) {
      const focusable = Array.from(dialog.current?.querySelectorAll<HTMLElement>(listFocus) ?? []);
      const boundary = event.shiftKey ? focusable[0] : focusable.at(-1);
      if (boundary === document.activeElement) {
        consume();
        (event.shiftKey ? focusable.at(-1) : focusable[0])?.focus();
      }
      return;
    }
    if (event.key === "Escape" && !modified && !event.shiftKey) {
      consume();
      if (event.repeat) return;
      if (fileMode) back();
      else close();
      return;
    }
    if (event.target !== searchField.current) return;
    if (pane.mode === "projects" && command) {
      const shortcut = rows.find(row => row.shortcut === command);
      if (shortcut || command.startsWith("thread.jump.") || command === "chat.newWithoutProject") {
        consume();
        if (!event.repeat && shortcut) choose(shortcut);
        return;
      }
      if (command === "thread.pin" && highlighted?.pinProject) {
        consume();
        if (!event.repeat) pin(highlighted);
        return;
      }
    }
    if (modified || event.shiftKey) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      consume();
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next = !showSelection ? (step === 1 ? 0 : rows.length - 1) : (index + step + rows.length) % rows.length;
      if (rows.length) setPane({ ...pane, highlight: rows[next]?.id });
    } else if (event.key === "Enter") {
      consume();
      if (!event.repeat && highlighted) choose(highlighted);
    } else if (event.key === "Backspace" && !pane.query && pane.mode === "projects" && !event.repeat) {
      consume();
      back();
    }
  }

  const actionOnly = pane.mode === "default" && pane.query.startsWith(">");
  const title = pane.mode === "projects" ? t("New thread in…", "新しいスレッドのプロジェクトを選択…")
    : pane.mode === "files" ? t("File picker", "ファイル選択")
    : pane.mode === "contents" ? t("Search project contents", "プロジェクトの内容を検索")
    : t("Command palette", "コマンドパレット");
  const placeholder = pane.mode === "projects" ? t("Search...", "検索...")
    : pane.mode === "files" ? t("Search files…", "ファイルを検索…")
    : pane.mode === "contents" ? (name ? t("Search in " + name, name + " 内を検索") : t("Search file contents…", "ファイルの中身を検索…"))
    : t("Search commands, projects, and threads…", "コマンド、プロジェクト、スレッドを検索...");

  let status: string | undefined;
  if (fileMode) {
    if (!threadID || !fileInvoke) status = t("Open a thread with an available checkout to search its files.", "ファイルを検索するには、利用可能なチェックアウトのあるスレッドを開いてください。");
    else if (currentFile && "error" in currentFile) status = currentFile.error;
    else if (fileID && !fileResult) status = cleanQuery ? t("Searching workspace files…", "ワークスペースのファイルを検索中…") : t("Indexing workspace files…", "ワークスペースのファイルを索引付け中…");
    else if (fileResult?.invalidRegex) status = t("Invalid regular expression. Showing literal matches.", "正規表現が正しくありません。文字列として検索した結果を表示します。");
    else if (fileMode === "contents" && !cleanQuery) status = t("Type to search file contents.", "入力するとプロジェクト全体を検索します。");
    else if (!rows.length) status = t("No matching files.", "一致するファイルはありません。");
    else if (fileMode === "contents") {
      const count = fileResult?.entries.length ?? 0;
      const filesMatched = new Set(fileResult?.entries.map(entry => entry.path)).size;
      const prefix = String(count) + (fileResult?.limited ? "+" : "");
      status = t(prefix + " results in " + filesMatched + " files", filesMatched + " 個のファイルに " + prefix + " 件の結果");
    } else if (fileResult?.limited) status = t("Keep typing to narrow the results.", "入力を続けて結果を絞り込んでください。");
  } else if (messageID && !currentMessage && !rows.length) status = t("Searching thread messages…", "スレッドのメッセージを検索中…");
  else if (currentMessage && "error" in currentMessage) status = currentMessage.error;
  else if (!rows.length) status = actionOnly ? t("No matching actions.", "一致するアクションがありません。")
    : pane.mode === "projects" ? t("No matching projects.", "一致するプロジェクトがありません。")
    : t("No matching commands, projects, or threads.", "一致するコマンド、プロジェクト、スレッドはありません。");

  const contents = pane.mode === "contents";
  const projectChooser = pane.mode === "projects";
  const highlight = (item: PaletteRow) => setPane({ ...pane, highlight: item.id });
  const values = rows.map(row => row.id);
  const positions = new Map(values.map((value, i) => [value, i]));
  return <CommandDialog open onOpenChange={open => { if (!open) close(); }}>
    <CommandDialogPopup className={"overflow-hidden " + (contents ? "h-105" : "")} data-command-palette="true"
      data-keybinding-modal="" data-palette-mode={pane.mode} aria-label={title}
      onKeyDownCapture={keyDown} finalFocus={() => restoreFocus.current}>
      <div ref={dialog} className="contents">
        <Command mode="none" items={values} autoHighlight={false} virtualized value={pane.query}
          onValueChange={query => setPane({ ...pane, query, highlight: undefined })}>
          <div className="group/search relative">
            <CommandInput ref={attachSearch} autoFocus={false} autoComplete="off" spellCheck={false}
              placeholder={placeholder} aria-label={placeholder} aria-controls={listID} aria-activedescendant={optionID}
              className={contents ? "pe-30" : undefined} maxLength={fileMode ? 256 : 500}
              {...(projectChooser ? { startAddon: <button data-slot="command-back" type="button"
                className="-mx-1 flex size-6 cursor-pointer items-center justify-center rounded-md hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                aria-label={t("Back", "戻る")} onClick={back}><ArrowLeft /></button> } : {})} />
            {contents && <div className="absolute inset-e-2.5 top-1/2 flex shrink-0 -translate-y-1/2 items-center gap-0.5 rounded-lg border bg-muted/30 p-0.5">
              {([
                ["caseSensitive", "Aa", t("Match case", "大文字と小文字を区別する")],
                ["wholeWord", "ab", t("Match whole word", "単語単位で検索する")],
                ["regex", ".*", t("Use regular expression", "正規表現を使用する")],
              ] as const).map(([key, value, label]) => <Tooltip key={key}>
                <TooltipTrigger render={<Toggle aria-label={label} pressed={options[key]} size="segmented" variant="segmented"
                  onMouseDown={event => event.preventDefault()}
                  onClick={() => setOptions(current => ({ ...current, [key]: !current[key] }))} />}>
                  <span className={"font-mono " + (key === "wholeWord" ? "underline decoration-2 underline-offset-2" : "")}>{value}</span>
                </TooltipTrigger><TooltipPopup>{label}</TooltipPopup>
              </Tooltip>)}
            </div>}
            {pane.query && <Button type="button" size="icon-xs" variant="ghost-muted"
              className={"absolute top-1/2 -translate-y-1/2 opacity-0 focus-visible:opacity-100 group-hover/search:opacity-100 " + (contents ? "end-36" : "end-3")}
              aria-label={t("Clear search", "検索を消去")} onClick={() => {
                setPane({ ...pane, query: "", highlight: undefined });
                searchField.current?.focus();
              }}><X /></Button>}
          </div>
          <CommandPanel className={contents ? "flex min-h-0 flex-1 flex-col" : "flex max-h-[min(28rem,70vh)] min-h-0 flex-col"}>
            {contents ? <ProjectContentResults rows={rows} active={highlighted} status={status}
              listID={listID} viewport={results} choose={choose} highlight={highlight} />
              : rows.length ? <>
              {status && <div className="px-4 py-3 text-sm text-muted-foreground" role="status">{status}</div>}
              <CommandListVirtualized aria-label={t("Search results", "検索結果")} id={listID}>
                <div ref={results} className="hvc-palette-results min-h-0 scroll-py-6 overflow-x-hidden overflow-y-auto overscroll-y-contain p-2">
                    {groups.map((group, groupIndex) => <div role="group" aria-label={group.title} key={group.kind}>
                      <CommandListHeading className={groupIndex ? "mt-1.5" : undefined}>{group.title}</CommandListHeading>
                      {group.rows.map(row => {
                        const noProject = row.action.kind === "newThread" && !row.action.projectID;
                        const Icon = noProject ? MessageSquareDashed : icons[row.icon];
                        const selected = row.id === highlighted?.id && showSelection;
                        const shortcut = row.shortcut && effectiveShortcutLabel(row.shortcut,
                          { platform: keyboardPlatform, previewFocus: row.action.kind === "findBrowser" }, rules);
                        const path = row.action.kind === "file" ? row.action.path : undefined;
                        const twoLines = !!row.pinProject || row.action.kind === "message";
                        const detail = row.detail && (path ? <HighlightedFileText query={cleanQuery} value={row.detail} /> : row.detail);
                        return <CommandItem key={row.id} index={positions.get(row.id)} value={row.id}
                          render={<div id={listID + "-" + row.id} />} aria-selected={selected} active={selected}
                          className="group/result" onMouseMove={() => { if (!selected) highlight(row); }}
                          onMouseDown={event => event.preventDefault()} onClick={() => choose(row)}>
                          <PickerRowContent variant="palette" icon={row.pinProject ? <ProjectIcon project={row.pinProject} /> :
                            path ? <PierreEntryIcon pathValue={path} kind={row.icon === "folder" ? "directory" : "file"} /> :
                            <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />}
                            title={<>
                              <span className="truncate" dir="auto">{path ? <HighlightedFileText query={cleanQuery} value={row.title} />
                                : row.id === "new-current" && name && row.title.startsWith(name)
                                  ? <><strong className="font-semibold">{name}</strong>{row.title.slice(name.length)}</>
                                  : row.title}</span>
                              {!twoLines && detail && <span className="min-w-0 max-w-[45%] shrink-0 truncate text-muted-foreground/70 text-xs">{detail}</span>}
                            </>}
                            description={twoLines && detail ? <span className="min-w-0 truncate text-muted-foreground/70 text-xs">{detail}</span> : undefined} />
                          {pane.mode === "projects" && project && (project.kind ? noProject : row.pinProject?.id === project.id) &&
                            <Check className="size-3.5 shrink-0" aria-label={t("Current", "現在")} />}
                          {row.pinProject && <Button type="button" variant="ghost-muted" size="icon-xs" tabIndex={selected ? 0 : -1}
                            className="opacity-0 group-hover/result:opacity-100 group-data-active/result:opacity-100 aria-pressed:opacity-100 focus-visible:opacity-100"
                            aria-label={row.pinProject.pinned ? t("Unpin project", "プロジェクトのピン留めを解除") : t("Pin project", "プロジェクトをピン留め")}
                            aria-pressed={!!row.pinProject.pinned} onClick={e => { e.stopPropagation(); pin(row); }}>
                            <Pin className={row.pinProject.pinned ? "fill-current" : undefined} /></Button>}
                          {row.timestamp !== undefined && <time className="min-w-12 shrink-0 text-right text-xs tabular-nums text-muted-foreground/70">{relativeTime(row.timestamp, opened)}</time>}
                          {shortcut && <CommandShortcut>{shortcut}</CommandShortcut>}
                          {row.action.kind === "chooseProject" && <ChevronRight className="-me-0.5 ms-auto size-4 shrink-0 text-muted-foreground/70" />}
                        </CommandItem>;
                      })}
                    </div>)}
                </div>
              </CommandListVirtualized>
            </> : <div className="py-10 text-center text-sm text-muted-foreground" role="status">{status}</div>}
          </CommandPanel>
          <PaletteFooter action={fileMode ? t("Open file", "ファイルを開く") : t("Select", "選択")} back={projectChooser}
            escape={fileMode ? t("Back", "戻る") : undefined} />
        </Command>
      </div>
    </CommandDialogPopup>
  </CommandDialog>;
}
