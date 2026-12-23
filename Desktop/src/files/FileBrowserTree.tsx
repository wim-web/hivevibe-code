// Adapted from T3 Code v0.1.16, components/files/FileBrowserPanel.tsx (MIT).
import { FileTree, useFileTree, useFileTreeSearch, useFileTreeSelector } from "@pierre/trees/react";
import { ChevronsDownUp, ChevronsUpDown } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { t } from "../i18n";
import { useColorScheme } from "../ui/useColorScheme";
import { InputGroup, InputGroupInput } from "../ui/input-group";
import { T3_PIERRE_ICONS } from "../ui/pierre-icons";
import { PIERRE_TREE_UNSAFE_CSS, pierreTreeStyle, titleClippedPierreTreeRow } from "../ui/pierre-tree-theme";
import { RefreshIcon } from "../ui/refresh-icon";
import type { FileEntry } from "./contract";
import { FileIconButton } from "./fileUi";
import { fileMentionDragType } from "./links";

type TreeProps = {
  threadID: string;
  name: string;
  entries: FileEntry[];
  current: string;
  reveal?: {path: string};
  drafts: Set<string>;
  onFile: (path: string) => void;
  onMenu: (position: {x: number; y: number; path: string}) => void;
  loading: boolean;
  refresh: () => void;
  actions: ReactNode;
  children: ReactNode;
};

const relative = (path: string) => path.endsWith("/") ? path.slice(0, -1) : path;
function rowPath(event: Event) {
  const row = event.composedPath().find((item): item is HTMLElement =>
    item instanceof HTMLElement && item.hasAttribute("data-item-path"));
  return relative(row?.getAttribute("data-item-path") ?? "");
}

export function FileBrowserTree(props: TreeProps) {
  const {entries, current, reveal, onFile, loading, refresh, name} = props;
  const theme = useColorScheme();
  const [query, setQuery] = useState("");
  const searchField = useRef<HTMLInputElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const syncing = useRef(false);
  const dragging = useRef(false);
  const {byPath, paths, folders} = useMemo(() => {
    const paths = entries.map(entry => entry.kind === "directory" ? entry.path + "/" : entry.path);
    return {byPath: new Map(entries.map(entry => [entry.path, entry])), paths, folders: paths.filter(path => path.endsWith("/"))};
  }, [entries]);
  const latest = useRef({props, byPath});
  latest.current = {props, byPath};
  const {model} = useFileTree({
    paths: [],
    density: "compact",
    fileTreeSearchMode: "hide-non-matches",
    flattenEmptyDirectories: true,
    initialExpansion: "closed",
    icons: T3_PIERRE_ICONS,
    search: false,
    unsafeCSS: PIERRE_TREE_UNSAFE_CSS + "button[data-hvc-symlink] { opacity: 0.55; cursor: default; }",
    dragAndDrop: {
      canDrop: () => false,
      canDrag: selected => selected.every(path => latest.current.byPath.get(relative(path))?.kind !== "link"),
    },
    onSelectionChange: selected => {
      if (syncing.current || dragging.current) return;
      const path = relative(selected.at(-1) ?? "");
      if (latest.current.byPath.get(path)?.kind === "file") latest.current.props.onFile(path);
    },
    onSearchChange: value => { if (value === null && !syncing.current) setQuery(""); },
    renderRowDecoration: ({item}) => {
      const path = relative(item.path);
      if (latest.current.byPath.get(path)?.kind === "link") return {text: "↗", title: t("Symbolic link", "シンボリックリンク")};
      if (latest.current.props.drafts.has(path)) return {text: "●", title: t("Unsaved changes", "未保存の変更")};
      return null;
    },
  });
  const search = useFileTreeSearch(model);
  const allExpanded = useFileTreeSelector(model, tree => folders.length > 0 && folders.every(path => {
    const item = tree.getItem(path);
    return !!item && "isExpanded" in item && item.isExpanded();
  }));
  const toggleAll = () => {
    for (const path of allExpanded ? [...folders].reverse() : folders) {
      const item = model.getItem(path);
      if (item && "expand" in item) {
        if (allExpanded) item.collapse();
        else item.expand();
      }
    }
  };

  // Autosaves change the draft contents without changing the dots in the tree.
  const shownDrafts = useRef(props.drafts);
  useEffect(() => {
    const previous = shownDrafts.current;
    if (previous.size === props.drafts.size && [...previous].every(path => props.drafts.has(path))) return;
    shownDrafts.current = props.drafts;
    model.setComposition(model.getComposition());
  }, [model, props.drafts]);
  useLayoutEffect(() => {
    const expanded = folders.filter(path => {
      const item = model.getItem(path);
      return item && "isExpanded" in item && item.isExpanded();
    });
    const activeSearch = model.getSearchValue();
    syncing.current = true;
    try {
      model.resetPaths(paths, {initialExpandedPaths: expanded});
      if (activeSearch) model.setSearch(activeSearch);
    } finally { syncing.current = false; }
  }, [model, paths, folders]);
  useLayoutEffect(() => {
    const entry = byPath.get(current);
    if (!entry || entry.kind === "link") return;
    const key = entry.kind === "directory" ? current + "/" : current;
    const item = model.getItem(key);
    if (!item) return;
    const external = reveal?.path === current;
    if (!external && model.getSelectedPaths().includes(key)) return;
    syncing.current = true;
    try {
      if (external) { model.closeSearch(); setQuery(""); }
      for (const selected of model.getSelectedPaths()) model.getItem(selected)?.deselect();
      let folder = "";
      for (const segment of current.split("/").slice(0, -1)) {
        folder += segment + "/";
        const ancestor = model.getItem(folder);
        if (ancestor && "expand" in ancestor) ancestor.expand();
      }
      if ("expand" in item) item.expand();
      item.select();
      model.scrollToPath(key, {focus: false, offset: "center"});
    } finally { syncing.current = false; }
  }, [model, current, byPath, reveal]);

  const updateSearch = (value: string) => {
    setQuery(value);
    if (value.trim()) search.setValue(value);
    else search.close();
  };
  const empty = (!entries.length || !!query.trim() && !search.matchingPaths.length) && !loading;
  useLayoutEffect(() => {
    // Pierre recycles its row buttons and exposes no disabled-item option. Keep
    // links visibly disabled as rows mount, in addition to the action guards.
    if (empty || !entries.some(entry => entry.kind === "link")) return;
    const root = container.current?.querySelector("file-tree-container")?.shadowRoot;
    if (!root) return;
    const markLinks = () => {
      for (const row of root.querySelectorAll<HTMLButtonElement>("button[data-item-path]")) {
        const link = byPath.get(relative(row.dataset.itemPath ?? ""))?.kind === "link";
        if (link) row.dataset.hvcSymlink = "";
        else if (row.hasAttribute("data-hvc-symlink")) delete row.dataset.hvcSymlink;
        else continue;
        row.disabled = link;
      }
    };
    markLinks();
    const observer = new MutationObserver(markLinks);
    observer.observe(root, {childList: true, subtree: true, attributeFilter: ["data-item-path"]});
    return () => {
      observer.disconnect();
      for (const row of root.querySelectorAll<HTMLButtonElement>("[data-hvc-symlink]")) {
        row.disabled = false;
        delete row.dataset.hvcSymlink;
      }
    };
  }, [byPath, entries, empty]);
  const match = search.matchingPaths.find(path => byPath.get(relative(path))?.kind === "file");
  return <div ref={container} className="flex min-h-0 min-w-0 flex-1 flex-col"
    onKeyDown={event => {
      if (!event.defaultPrevented && !event.nativeEvent.isComposing && !event.altKey && !event.shiftKey &&
        (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        event.stopPropagation();
        searchField.current?.focus();
        searchField.current?.select();
      }
    }}>
    <form className="hvc-files-tree-header" data-surface-subheader="" onSubmit={event => {
      event.preventDefault();
      if (query.trim() && match) onFile(relative(match));
    }}>
      <FileIconButton label={t("Refresh workspace files", "ワークスペースのファイルを更新")} size="icon-xs"
        tip={loading ? t("Refreshing…", "更新中…") : t("Refresh files", "ファイルを更新")} onClick={refresh}>
        <RefreshIcon refreshing={loading} />
      </FileIconButton>
      <InputGroup variant="ghost" className="h-7 min-w-0 flex-1">
        <InputGroupInput ref={searchField} type="text" role="searchbox" name="project-files-search" size="sm"
          maxLength={256} value={query} spellCheck={false} data-workspace-focus-default
          aria-label={t("Search " + name + " files", name + " のファイルを検索")} placeholder={t("Search files", "ファイルを検索")}
          onChange={event => updateSearch(event.target.value)} onKeyDown={event => {
            if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (query || event.repeat) {
              event.preventDefault();
              event.stopPropagation();
              if (query) updateSearch("");
            } else event.currentTarget.blur();
          }} />
      </InputGroup>
      {folders.length > 0 && <FileIconButton size="icon-xs" label={allExpanded
        ? t("Collapse all folders", "すべてのフォルダーを折りたたむ") : t("Expand all folders", "すべてのフォルダーを展開")} onClick={toggleAll}>
        {allExpanded ? <ChevronsDownUp className="size-3.5" /> : <ChevronsUpDown className="size-3.5" />}
      </FileIconButton>}
      {props.actions}
    </form>
    {props.children}
    {empty
      ? <p role="status" className="px-3 py-4 text-xs text-muted-foreground">{query.trim()
        ? t("No matching files.", "一致するファイルがありません。") : t("No files in this folder.", "このフォルダーにファイルがありません。")}</p>
      : <FileTree model={model} aria-label={t(name + " files", name + " のファイル")}
        className="min-h-0 flex-1 overflow-hidden" style={pierreTreeStyle(theme)} onPointerOver={titleClippedPierreTreeRow}
        onContextMenuCapture={event => {
          const path = rowPath(event.nativeEvent);
          if (!path) return;
          event.preventDefault();
          if (byPath.get(path)?.kind !== "link") props.onMenu({x: event.clientX, y: event.clientY, path});
        }}
        onClickCapture={event => {
          if (event.defaultPrevented || event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || dragging.current) return;
          const path = rowPath(event.nativeEvent);
          if (byPath.get(path)?.kind === "link") { event.preventDefault(); event.stopPropagation(); return; }
          if (model.getSelectedPaths().length === 1 && model.getSelectedPaths()[0] === path && byPath.get(path)?.kind === "file") onFile(path);
        }}
        onDragStartCapture={event => {
          const path = rowPath(event.nativeEvent);
          const entry = byPath.get(path);
          if (!entry || entry.kind === "link") { event.preventDefault(); return; }
          dragging.current = true;
          event.dataTransfer.effectAllowed = "copy";
          event.dataTransfer.setData(fileMentionDragType, JSON.stringify({threadID: props.threadID, path}));
        }}
        onDragEnd={() => { dragging.current = false; }}
      />}
  </div>;
}
