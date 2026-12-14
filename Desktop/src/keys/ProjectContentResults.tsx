// Adapted from T3 Code v0.1.16 components/search/ProjectContentSearchDialog.tsx (MIT).
import type { RefObject } from "react";
import { t } from "../i18n";
import { HighlightedSearchLine } from "../ui/HighlightedSearchLine";
import { PierreEntryIcon } from "../ui/PierreEntryIcon";
import { ScrollArea } from "../ui/scroll-area";
import type { PaletteRow } from "./palette";

interface Props {
  rows: PaletteRow[];
  active?: PaletteRow;
  status?: string;
  listID: string;
  viewport: RefObject<HTMLDivElement | null>;
  choose(row: PaletteRow): void;
  highlight(row: PaletteRow): void;
}

export function ProjectContentResults({ rows, active, status, listID, viewport, choose, highlight }: Props) {
  const files = new Map<string, PaletteRow[]>();
  for (const row of rows) {
    if (row.action.kind !== "file") continue;
    const path = row.action.path;
    const matches = files.get(path);
    if (matches) matches.push(row);
    else files.set(path, [row]);
  }
  const theme = document.documentElement.classList.contains("dark") ? "dark" : "light";
  return <>
    {rows.length > 0 && status && <div className="flex h-9 shrink-0 items-center border-b px-3 text-xs text-muted-foreground"
      role="status">{status}</div>}
    {rows.length === 0
      ? <div role="status" className="flex flex-1 items-center justify-center px-6 text-center text-sm text-muted-foreground">{status}</div>
      : <ScrollArea className="min-h-0 flex-1" viewportRef={viewport} scrollFade observeContent focusRing={false}>
        <div className="py-2" role="listbox" aria-label={t("Search results", "検索結果")} id={listID}>
          {[...files].map(([path, matches]) => {
            const offset = path.lastIndexOf("/");
            return <section className="pb-2" key={path}>
              <div className="sticky top-0 z-10 flex h-8 items-center gap-2 bg-popover/95 px-3 text-xs backdrop-blur-sm">
                <PierreEntryIcon pathValue={path} kind="file" className="size-3.5" />
                <span className="font-medium text-foreground">{path.slice(offset + 1)}</span>
                {offset >= 0 && <span className="min-w-0 truncate text-muted-foreground">{path.slice(0, offset)}</span>}
                <span className="ml-auto rounded-full bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground tabular-nums">{matches.length}</span>
              </div>
              {matches.map(row => <button key={row.id} type="button" data-slot="search-match" tabIndex={-1}
                id={listID + "-" + row.id} role="option" aria-selected={active === row} aria-label={row.title}
                className={"flex h-7 w-full min-w-0 scroll-mt-10 items-center gap-3 px-3 text-left font-mono text-xs hover:bg-accent/60 " +
                  (active === row ? "bg-accent text-accent-foreground forced-colors:outline-2" : "")}
                onMouseMove={() => { if (row !== active) highlight(row); }}
                onMouseDown={e => e.preventDefault()} onClick={() => choose(row)}>
                <span className="w-10 shrink-0 text-right text-muted-foreground/70 tabular-nums">{row.action.kind === "file" && row.action.line}</span>
                <span className="min-w-0 flex-1 truncate whitespace-pre">
                  <HighlightedSearchLine match={{ lineContent: row.detail ?? "", matchRanges: row.matchRanges ?? [] }} path={path} theme={theme} />
                </span>
              </button>)}
            </section>;
          })}
        </div>
      </ScrollArea>}
  </>;
}
