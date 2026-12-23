// Adapted from T3 Code v0.1.16 DiffPanel, AnnotatableCodeView and StyledDiffCodeView (MIT).
import { parsePatchFiles, type FileDiffMetadata } from "@pierre/diffs";
import { CodeView } from "@pierre/diffs/react";
import { ChevronDown, ChevronRight, FileInput } from "lucide-react";
import { useMemo } from "react";
import { useColorScheme } from "../ui/useColorScheme";
import { t } from "../i18n";
import { Button } from "../ui/button";
import { DIFF_THEME_NAMES, PREFERRED_HIGHLIGHTER } from "../ui/syntaxHighlighting";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { GitPatch } from "./contract";
import { DiffStatLabel } from "./DiffStatLabel";
import surfaceStyles from "./diffSurface.css?raw";

interface ReviewFile {
  id: string;
  fileDiff: FileDiffMetadata;
  additions: number;
  deletions: number;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function parseReview(patch?: GitPatch) {
  // Keep the original preview and single-file selection for partial and unparseable patches.
  if (!patch?.text || patch.truncated) return;
  try {
    const results = parsePatchFiles(patch.text, { throwOnError: true }).flatMap(section => section.files);
    if (!results.length) return;
    let additions = 0;
    let deletions = 0;
    const files = results.map((source, index): ReviewFile => {
      // git diff --no-index uses "./" to keep untracked paths literal.
      const name = source.name.replace(/^\.\//, "");
      const fileDiff = name === source.name ? source : { ...source, name };
      const file = { id: String(index) + ":" + name, fileDiff, additions: 0, deletions: 0 };
      for (const hunk of source.hunks) {
        file.additions += hunk.additionLines;
        file.deletions += hunk.deletionLines;
      }
      additions += file.additions;
      deletions += file.deletions;
      return file;
    }).sort((a, b) => collator.compare(a.fileDiff.name, b.fileDiff.name));
    return { files, additions, deletions };
  } catch {
    return;
  }
}

export function DiffView({ files, version, expanded, onToggle, wrap, onOpenFile }: {
  files: ReviewFile[];
  version: number;
  expanded: ReadonlySet<string>;
  onToggle(id: string, open: boolean): void;
  wrap: boolean;
  onOpenFile?(path: string): void;
}) {
  const theme = useColorScheme();
  const byID = useMemo(() => new Map(files.map(file => [file.id, file])), [files]);
  // CodeView reuses a file by ID until its version changes. Reserve the low bit for expansion.
  const items = useMemo(() => files.map(({ id, fileDiff }) => ({
    id, fileDiff, type: "diff" as const, version: version * 2 + Number(expanded.has(id)), collapsed: !expanded.has(id),
  })), [files, version, expanded]);
  return <CodeView
    className="hvc-diff-view min-h-0 flex-1 overflow-auto outline-none"
    items={items}
    options={{
      diffStyle: "unified", lineDiffType: "none", useTokenTransformer: true, tokenizeMaxLineLength: 1_000,
      overflow: wrap ? "wrap" : "scroll",
      preferredHighlighter: PREFERRED_HIGHLIGHTER, themeType: theme, theme: DIFF_THEME_NAMES[theme],
      stickyHeaders: true, unsafeCSS: surfaceStyles,
      itemMetrics: { diffHeaderHeight: 32, hunkSeparatorHeight: 24, spacing: 0, paddingTop: 0, paddingBottom: 8 },
      layout: { paddingTop: 0, paddingBottom: 0, gap: 0 },
      onItemCollapsedChange: (_, item) => onToggle(item.id, !item.collapsed),
    }}
    renderHeaderPrefix={item => {
      if (item.type !== "diff") return null;
      const path = item.fileDiff.name;
      const label = item.collapsed ? t("Expand " + path, path + " を展開") : t("Collapse " + path, path + " を折りたたむ");
      const Icon = item.collapsed ? ChevronRight : ChevronDown;
      return <Tooltip>
        <TooltipTrigger render={<Button size="icon-micro" variant="ghost" className="-ms-0.5"
          aria-label={label} aria-expanded={!item.collapsed}
          onClick={event => { event.stopPropagation(); onToggle(item.id, !!item.collapsed); }} />}>
          <Icon className="size-4 text-muted-foreground/80" />
        </TooltipTrigger>
        <TooltipPopup>{item.collapsed ? t("Expand diff", "差分を展開") : t("Collapse diff", "差分を折りたたむ")}</TooltipPopup>
      </Tooltip>;
    }}
    renderHeaderFilenameSuffix={item => item.type === "diff" && onOpenFile && item.fileDiff.type !== "deleted" ?
      <span className="hvc-diff-open"><Tooltip>
        <TooltipTrigger render={<Button size="icon-micro" variant="ghost-muted" aria-label={t("Open Source File", "ソースファイルを開く")}
          onClick={event => { event.stopPropagation(); onOpenFile(item.fileDiff.name); }} />}>
          <FileInput className="size-3" />
        </TooltipTrigger>
        <TooltipPopup>{t("Open Source File", "ソースファイルを開く")}</TooltipPopup>
      </Tooltip></span> : null}
    renderHeaderMetadata={item => {
      const file = byID.get(item.id);
      return file ? <DiffStatLabel additions={file.additions} deletions={file.deletions} /> : null;
    }}
  />;
}
