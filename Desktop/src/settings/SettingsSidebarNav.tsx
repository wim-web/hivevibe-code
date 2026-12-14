// Adapted from T3 Code v0.1.16, SettingsSidebarNav.tsx and ui/sidebar.tsx (MIT).
import { Search, X } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { flushSync } from "react-dom";
import { t } from "../i18n";
import { Button } from "../ui/button";
import { cn } from "../ui/cn";
import { Input } from "../ui/input";
import { Kbd } from "../ui/kbd";
import { PickerRowContent } from "../ui/picker-row-content";
import { ScrollArea } from "../ui/scroll-area";
import type { SettingsPage } from "./contract";
import { groupPages, pageIcon, pageTitle, searchSettings, type SettingsSearchRow } from "./navigation";

const menuButton = "peer/menu-button flex w-full cursor-pointer items-center gap-[var(--sidebar-control-gap)] overflow-hidden text-left focus-visible:outline-hidden ring-ring transition-[width,height,padding] hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset active:bg-sidebar-row-active active:text-sidebar-foreground disabled:pointer-events-none disabled:opacity-64 aria-disabled:pointer-events-none aria-disabled:opacity-64 data-[active=true]:bg-sidebar-row-selected data-[active=true]:font-medium data-[active=true]:text-sidebar-foreground data-[state=open]:hover:bg-sidebar-row-hover data-[state=open]:hover:text-sidebar-foreground group-data-[collapsible=icon]:size-8! group-data-[collapsible=icon]:p-[var(--sidebar-content-inset)]! [&>span:last-child]:truncate [&>svg:not([class*='size-'])]:size-4 [&>svg]:shrink-0 [&>svg]:text-[var(--sidebar-icon-color)] hover:[&>svg]:text-sidebar-foreground active:[&>svg]:text-sidebar-foreground data-[active=true]:[&>svg]:text-sidebar-foreground forced-colors:data-[active=true]:bg-[Highlight] forced-colors:data-[active=true]:text-[HighlightText] forced-colors:data-[active=true]:forced-color-adjust-none forced-colors:data-[active=true]:[&_*]:text-[HighlightText] forced-colors:data-[active=true]:[&>svg]:text-[HighlightText] font-medium text-sidebar-muted-foreground/80";
const sectionButton = cn(menuButton, "h-8 rounded-[var(--control-radius)] px-[var(--sidebar-row-content-inset)] py-1.5 text-sm");
const resultButton = cn(menuButton, "h-auto min-h-10 rounded-[var(--control-radius)] px-[var(--sidebar-row-content-inset)] py-2 text-xs");

function sectionKeyDown(event: KeyboardEvent<HTMLElement>) {
  const current = event.target;
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey ||
    !(current instanceof HTMLElement) || !current.matches("[data-settings-section]")) return;
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("[data-settings-section]"));
  const index = items.indexOf(current);
  const next = event.key === "ArrowDown" ? Math.min(index + 1, items.length - 1)
    : event.key === "ArrowUp" ? Math.max(index - 1, 0) : event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : undefined;
  const target = next === undefined ? undefined : items[next];
  if (!target) return;
  event.preventDefault();
  target.scrollIntoView?.({block: "nearest"});
  target.focus({preventScroll: true});
}

export function SettingsSidebarNav({page, available, searchRows, navigate}: {
  page: SettingsPage; available: (page: SettingsPage) => boolean;
  searchRows: SettingsSearchRow[]; navigate: (row: SettingsSearchRow) => void;
}) {
  const search = useRef<HTMLInputElement>(null);
  const expand = useRef<HTMLButtonElement>(null);
  const [compactSearchOpen, setCompactSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState(0);
  const [scrollActive, setScrollActive] = useState(false);
  const matches = searchSettings(query, searchRows);
  const searching = query.trim().length > 0;
  const active = Math.min(highlight, Math.max(0, matches.length - 1));
  const clear = () => { setQuery(""); setHighlight(0); };
  const go = (row: SettingsSearchRow) => {
    clear();
    setCompactSearchOpen(false);
    navigate(row);
  };
  useEffect(() => {
    const find = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey) return;
      const target = event.target;
      if (target instanceof Element && target.closest('[role="dialog"]:not([data-app-modal]),[role="alertdialog"],[data-slot$="popup"]:not([data-app-modal]),[data-keybinding-capture]')) return;
      const shortcut = (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f" && !event.shiftKey;
      const slash = event.key === "/" && !event.metaKey && !event.ctrlKey &&
        !(target instanceof Element && target.closest("input, textarea, select, [contenteditable]"));
      if (!shortcut && !slash) return;
      event.preventDefault();
      flushSync(() => setCompactSearchOpen(true));
      search.current?.focus();
      search.current?.select();
    };
    window.addEventListener("keydown", find);
    return () => window.removeEventListener("keydown", find);
  }, []);
  const searchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || !matches.length) return;
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      setScrollActive(true);
      setHighlight((active + delta + matches.length) % matches.length);
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const match = matches[active];
      if (match) go(match);
    }
  };
  return <nav aria-label={t("Settings pages", "設定ページ")}
    onKeyDown={event => {
      if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (query || event.repeat) {
        event.stopPropagation();
        event.preventDefault();
        clear();
        search.current?.focus();
      } else if (compactSearchOpen && window.matchMedia?.("(width < 48rem)").matches) {
        event.stopPropagation();
        event.preventDefault();
        flushSync(() => setCompactSearchOpen(false));
        expand.current?.focus();
      }
    }}
    onBlur={event => {
      if (!searching && !event.currentTarget.contains(event.relatedTarget)) setCompactSearchOpen(false);
    }}
    onMouseDown={event => { if (compactSearchOpen && event.target !== search.current) event.preventDefault(); }}
    className={cn("settings-navigation flex min-h-0 min-w-0 shrink-0 flex-col border-e bg-sidebar text-sidebar-foreground",
      compactSearchOpen && "max-md:absolute max-md:inset-y-0 max-md:start-0 max-md:z-10 max-md:w-full")}>
    <ScrollArea className="h-full" focusRing={false} observeContent>
      <div className="flex flex-col gap-2 p-2">
        <div className={cn("settings-search flex h-8 shrink-0 items-center gap-2 rounded-md px-2 py-1.5 text-sm font-medium text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
          !compactSearchOpen && "max-md:hidden")}>
          <Search className="size-4 shrink-0 text-sidebar-muted-foreground/80" />
          <Input ref={search} nativeInput unstyled role="combobox" type="text" aria-autocomplete="list"
            aria-expanded={searching && matches.length > 0} aria-controls={matches.length ? "settings-results" : undefined}
            aria-activedescendant={matches.length ? "settings-result-" + active : undefined}
            aria-label={t("Search settings", "設定を検索")} placeholder={t("Search", "検索")}
            className="min-w-0 flex-1 [&_[data-slot=input]]:h-auto [&_[data-slot=input]]:p-0 [&_[data-slot=input]]:font-medium [&_[data-slot=input]]:text-sidebar-foreground [&_[data-slot=input]]:text-sm [&_[data-slot=input]]:leading-normal [&_[data-slot=input]]:placeholder:text-sidebar-muted-foreground"
            value={query} onFocus={() => setCompactSearchOpen(true)} onKeyDown={searchKeyDown}
            onChange={event => { setQuery(event.target.value); setScrollActive(true); setHighlight(0); }}/>
          {searching ? <Button size="icon-micro" variant="ghost-muted" className="shrink-0"
            aria-label={t("Clear settings search", "設定の検索をクリア")} onClick={() => { clear(); search.current?.focus(); }}>
            <X className="size-3" />
          </Button> : <Kbd>/</Kbd>}
        </div>
        {searching ? matches.length ? <div className="flex flex-col gap-1" id="settings-results" role="listbox"
          aria-label={t("Settings search results", "設定の検索結果")}>
          {matches.map((row, index) => {
            const Icon = pageIcon(row.page);
            return <button key={row.page + (row.anchor ?? "")} type="button" data-slot="sidebar-menu-button"
              className={resultButton} data-active={index === active} id={"settings-result-" + index}
              ref={scrollActive && index === active ? node => { node?.scrollIntoView?.({block: "nearest"}); } : undefined}
              role="option" aria-selected={index === active} tabIndex={-1}
              onMouseMove={() => { setScrollActive(false); setHighlight(index); }} onClick={() => go(row)}>
              <PickerRowContent icon={<Icon className="size-4 shrink-0 text-(--sidebar-icon-color)" />}
                title={<span className="truncate text-sm font-medium text-sidebar-foreground">{row.title}</span>}
                description={<span className="truncate text-2xs text-sidebar-muted-foreground/75">{pageTitle(row.page)}</span>} />
            </button>;
          })}
        </div> : <p className="px-2 py-6 text-center text-xs text-sidebar-muted-foreground" role="status">{t("No settings found", "一致する設定はありません")}</p>
          : <div className="flex flex-col gap-4">
            {!compactSearchOpen && <button ref={expand} type="button" data-slot="sidebar-menu-button" aria-label={t("Search settings", "設定を検索")}
              onClick={() => { flushSync(() => setCompactSearchOpen(true)); search.current?.focus(); }}
              className={cn(sectionButton, "md:hidden")}><Search /></button>}
            <div className="flex flex-col gap-4" onKeyDown={sectionKeyDown}>
              {groupPages.map(([label, pages], index) => {
                const visible = pages.filter(available);
                if (!visible.length) return null;
                return <div className="flex flex-col gap-1 max-md:border-t max-md:border-sidebar-border max-md:pt-4 max-md:first:border-t-0 max-md:first:pt-0" key={index}>
                  {label && <h3 id={"settings-group-" + index} className={cn("px-2 text-xs font-medium text-sidebar-muted-foreground/80",
                    index === groupPages.length - 1 ? "sr-only" : !compactSearchOpen && "max-md:sr-only")}>{t(label[0], label[1])}</h3>}
                  <div className="flex flex-col gap-1" role="group" aria-labelledby={label ? "settings-group-" + index : undefined}>
                    {visible.map(id => {
                      const Icon = pageIcon(id);
                      return <button key={id} type="button" data-slot="sidebar-menu-button" data-settings-section={id}
                        className={cn(sectionButton, "settings-nav-row")} data-active={page === id}
                        aria-current={page === id ? "page" : undefined} onClick={() => go({page: id, title: pageTitle(id)})}>
                        <Icon /><span className={cn("truncate", !compactSearchOpen && "max-md:sr-only")}>{pageTitle(id)}</span>
                      </button>;
                    })}
                  </div>
                </div>;
              })}
            </div>
          </div>}
      </div>
    </ScrollArea>
  </nav>;
}
