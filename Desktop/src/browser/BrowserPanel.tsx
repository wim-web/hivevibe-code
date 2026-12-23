import {
  ArrowLeft, ArrowRight, ArrowUpRight, Earth, EllipsisVertical, ExternalLink, Globe, Minus,
  PanelRight, PictureInPicture2, Plus, RotateCcw, X,
} from "lucide-react";
import {
  type FormEvent, type KeyboardEvent, type PointerEvent, type ReactNode, type RefObject, useEffect, useLayoutEffect, useRef, useState,
} from "react";
import { createPortal } from "react-dom";
import { t } from "../i18n";
import { effectiveShortcutLabel } from "../keys/config";
import { useKeyRules, keyboardPlatform } from "../keys/useKeybindings";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyMedia, EmptyTitle } from "../ui/empty";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { FindBar } from "../ui/FindBar";
import { RefreshIcon } from "../ui/refresh-icon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuSeparator, MenuShortcut, MenuTrigger } from "../ui/menu";
// Browser chrome and popup layout adapt T3 Code v0.1.16 apps/web/src/components/preview/
// PreviewChromeRow.tsx, PreviewMoreMenu.tsx, and PreviewEmptyState.tsx (MIT).
import type {
  BrowserBounds, BrowserInvoke, BrowserRequest, BrowserResponse, BrowserState, BrowserSubscribe,
  BrowserTab, BrowserTabAction,
} from "./contract";
import "./browser.css";

interface BrowserPanelProps {
  threadID: string;
  invoke: BrowserInvoke;
  subscribe: BrowserSubscribe;
  onClose: () => void;
  onOpen?: () => void;
  visible?: boolean;
  suspended?: boolean;
  miniContainer?: RefObject<HTMLElement | null>;
  tabContainer?: HTMLElement | null;
  onEmpty?: () => void;
  menuOpen?: boolean;
}

type Send = (request: BrowserRequest) => Promise<BrowserResponse | undefined>;

function Icon({
  label, onClick, disabled, children, small = false,
}: { label: string; onClick: () => void; disabled?: boolean; children: ReactNode; small?: boolean }) {
  return <Tooltip>
    <TooltipTrigger render={<Button variant="ghost" size={small ? "icon-tiny" : "icon-xs"} className="browser-icon"
      aria-label={label} onClick={onClick} disabled={disabled} type="button" />}>{children}</TooltipTrigger>
    <TooltipPopup>{label}</TooltipPopup>
  </Tooltip>;
}

function shortAddress(tab: BrowserTab): string {
  return URL.parse(tab.address)?.host ?? t("Browser", "ブラウザ");
}

function profileName(tab: BrowserTab): string {
  return tab.profile === "standard" ? t("Default", "デフォルト") : t("Alternate", "別プロファイル");
}

function useNativeBounds(
  node: RefObject<HTMLDivElement | null>,
  invoke: BrowserInvoke,
  threadID: string,
  tabID: string,
  surface: "panel" | "mini",
  hidden: boolean,
  covered: boolean,
) {
  const [underlay, setUnderlay] = useState<string>();
  useLayoutEffect(() => () => {
    void invoke({ type: "bounds", threadID, tabID, surface, bounds: null }).catch(() => {});
  }, [invoke, threadID, tabID, surface]);

  useLayoutEffect(() => {
    if (covered && !hidden) {
      let active = true;
      void invoke({ type: "bounds", threadID, tabID, surface, bounds: null, covered: true })
        .then(result => { if (active && result.type === "underlay") setUnderlay(result.image); })
        .catch(() => {});
      return () => { active = false; };
    }
    setUnderlay(undefined);
    const target = node.current;
    let last: string | undefined;
    let frame = 0;
    const report = (bounds: BrowserBounds | null) => {
      const key = JSON.stringify(bounds);
      if (key === last) return;
      last = key;
      void invoke({ type: "bounds", threadID, tabID, surface, bounds }).catch(() => {});
    };
    const update = () => {
      if (hidden || !target) return report(null);
      const rect = target.getBoundingClientRect();
      const x = Math.max(0, Math.ceil(rect.left));
      const y = Math.max(0, Math.ceil(rect.top));
      const width = Math.floor(Math.min(rect.right, window.innerWidth)) - x;
      const height = Math.floor(Math.min(rect.bottom, window.innerHeight)) - y;
      report(width > 0 && height > 0 ? { x, y, width, height } : null);
    };
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    };

    update();
    if (!target || hidden) return;
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(schedule);
    for (let element: HTMLElement | null = target; element; element = element.parentElement) resize?.observe(element);
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", schedule, true);
    return () => {
      cancelAnimationFrame(frame);
      resize?.disconnect();
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, true);
    };
  }, [node, invoke, threadID, tabID, surface, hidden, covered]);
  return covered && !hidden ? underlay : undefined;
}

export function BrowserPanel({
  threadID, invoke, subscribe, onClose, onOpen, visible = true, suspended = false, miniContainer, tabContainer, onEmpty, menuOpen,
}: BrowserPanelProps) {
  const [browserState, setBrowserState] = useState<BrowserState>();
  const [error, setError] = useState("");
  const [focusFind, setFocusFind] = useState({ id: "", request: 0 });
  const latestThread = useRef(threadID);
  latestThread.current = threadID;
  const state = browserState?.threadID === threadID ? browserState : undefined;
  const tab = state?.tabs.find(entry => entry.id === state.selectedTabID);
  const mini = state?.tabs.find(entry => entry.surface === "mini");

  function accept(next: BrowserState) {
    if (next.threadID !== latestThread.current) return;
    setBrowserState(previous => previous?.threadID === next.threadID && previous.revision > next.revision ? previous : next);
  }

  useEffect(() => subscribe(event => {
    if (event.type === "state") {
      if (event.state.threadID === threadID) accept(event.state);
    } else if (event.threadID === threadID) {
      if (event.type === "showPanel") onOpen?.();
      if (event.type === "focusFind") setFocusFind(old => ({ id: event.tabID, request: old.request + 1 }));
    }
  }), [subscribe, threadID, onOpen]);

  useEffect(() => {
    let current = true;
    setError("");
    void invoke({ type: visible ? "ensureTab" : "state", threadID }).then(result => {
      if (current && result.type === "state") accept(result.state);
    }).catch((failure: unknown) => { if (current) setError(String(failure)); });
    return () => { current = false; };
  }, [invoke, threadID, visible]);

  const send: Send = async request => {
    try {
      setError("");
      const result = await invoke(request);
      if ("threadID" in request && request.threadID !== latestThread.current) return;
      if (result.type === "state") accept(result.state);
      return result;
    } catch (failure) {
      if ("threadID" in request && request.threadID !== latestThread.current) return;
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  };
  const action = (id: string, name: BrowserTabAction) => {
    void send({ type: "action", threadID, tabID: id, action: name }).then(result => {
      if (result && (name === "mini" || name === "floating")) onClose();
    });
  };

  return <>
    {tabContainer && state?.tabs.map(entry => {
      const title = entry.title || (entry.address ? shortAddress(entry) : t("Browser", "ブラウザー"));
      const current = visible && entry.id === tab?.id;
      return createPortal(<div className="hvc-tab" data-active={current}>
        <button type="button" role="tab" aria-selected={current}
          title={entry.profile === "alternate" ? profileName(entry) + " · " + title : title}
          onClick={() => {
            if (entry.id !== tab?.id) void send({ type: "selectTab", threadID, tabID: entry.id });
            onOpen?.();
          }}>
          <Earth size={12} /><span>{title}</span>
        </button>
        <button type="button" className="icon" aria-label={t("Close " + title, title + " を閉じる")}
          title={t("Close tab", "タブを閉じる")} onClick={() => {
            void send({ type: "closeTab", threadID, tabID: entry.id }).then(result => {
              if (result?.type === "state" && !result.state.tabs.length) (onEmpty ?? onClose)();
            });
          }}><X size={12}/></button>
      </div>, tabContainer, entry.id);
    })}
    {visible && <section className="browser-panel" aria-label={t("Browser", "ブラウザ")}>
      {error && <div role="alert" className="browser-notice">{error}</div>}
      {tab?.surface === "panel" && <BrowserSession key={tab.id} tab={tab} threadID={threadID}
        invoke={invoke} send={send} action={name => action(tab.id, name)} suspended={suspended} menuVisible={menuOpen}
        focusRequest={focusFind.id === tab.id ? focusFind.request : 0} />}
      {tab && tab.surface !== "panel" && <div className="browser-page-message">
        <p>{tab.surface === "mini" ? t("This tab is in the Mini Player.", "このタブはミニプレーヤーで開いています。")
          : t("This tab is in a floating window.", "このタブはフローティングウィンドウで開いています。")}</p>
        <button type="button" onClick={() => action(tab.id, "dock")}>
          {t("Open in Browser Panel", "ブラウザパネルで開く")}
        </button>
      </div>}
    </section>}
    {mini && <MiniPlayer key={mini.id} tab={mini} subscribe={subscribe} threadID={threadID} invoke={invoke} send={send}
      action={name => action(mini.id, name)} container={miniContainer} suspended={suspended} focusRequest={focusFind.id === mini.id ? focusFind.request : 0} />}
  </>;
}

interface BrowserSessionProps {
  tab: BrowserTab;
  threadID: string;
  invoke: BrowserInvoke;
  send: Send;
  action: (action: BrowserTabAction) => void;
  focusRequest: number;
  menuVisible?: boolean;
  suspended?: boolean;
}

function BrowserSession({ tab, threadID, invoke, send, action, suspended, menuVisible, focusRequest }: BrowserSessionProps) {
  const [draft, setDraft] = useState(tab.address);
  const [inputFocused, setInputFocused] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const findShortcut = effectiveShortcutLabel("preview.find", { platform: keyboardPlatform, previewFocus: true, previewOpen: true }, useKeyRules());

  useEffect(() => {
    if (!tab.address && !suspended && !menuVisible) input.current?.focus();
  }, [tab.id, tab.address, suspended, menuVisible]);

  const menuAction = (name: BrowserTabAction) => {
    setMenuOpen(false);
    action(name);
  };

  function submit(event: FormEvent | KeyboardEvent) {
    event.preventDefault();
    const address = input.current?.value.trim();
    if (!address) return;
    void send({ type: "navigate", threadID, tabID: tab.id, address });
    input.current?.blur();
  }

  return <>
    <div className="relative shrink-0">
      <form className="mb-3 flex h-7 min-h-7 shrink-0 items-center gap-1 border-b border-transparent bg-background px-2"
        data-surface-subheader="" onSubmit={submit}>
        <div className="flex items-center gap-0.5" role="group" aria-label={t("Navigation", "ナビゲーション")}>
          <Icon label={t("Back", "戻る")} onClick={() => action("back")} disabled={!tab.canGoBack}><ArrowLeft /></Icon>
          <Icon label={t("Forward", "進む")} onClick={() => action("forward")} disabled={!tab.canGoForward}><ArrowRight /></Icon>
          <Icon label={tab.loading ? t("Stop", "停止") : t("Refresh", "更新")} onClick={() => action("reload")} disabled={!tab.address}>
            <RefreshIcon refreshing={tab.loading} />
          </Icon>
        </div>
        {tab.profile === "alternate" && <span className="browser-alt-profile">{profileName(tab)}</span>}
        <InputGroup variant="ghost" className="group/address h-7 flex-1">
          <InputGroupInput ref={input} value={inputFocused ? draft : tab.address}
            maxLength={8192} size="sm" spellCheck={false} data-preview-url-input=""
            aria-label={t("Search or enter URL", "検索または URL を入力")} placeholder={t("Search or enter URL", "検索または URL を入力")}
            onChange={event => setDraft(event.target.value)}
            onFocus={() => {
              setDraft(tab.address);
              setInputFocused(true);
              queueMicrotask(() => input.current?.select());
            }}
            onBlur={() => setInputFocused(false)}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) {
                if (event.key === "Enter") event.preventDefault();
                return;
              }
              if (event.key === "Enter") submit(event);
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setDraft(tab.address);
                input.current?.blur();
              }
            }} />
          {!!tab.address && !inputFocused && <InputGroupAddon align="inline-end">
            <span className="pointer-events-none flex opacity-0 transition-opacity focus-within:pointer-events-auto focus-within:opacity-100 group-hover/address:pointer-events-auto group-hover/address:opacity-100">
              <Icon label={t("Open in system browser", "既定のブラウザで開く")} onClick={() => action("external")}><ExternalLink /></Icon>
            </span>
          </InputGroupAddon>}
        </InputGroup>
        <Icon label={t("Open Mini Player", "プレビューをチャットの上にフローティング表示")} onClick={() => action("mini")} disabled={!!tab.error || !tab.address}>
          <PictureInPicture2 />
        </Icon>
      <Menu open={menuOpen} onOpenChange={setMenuOpen}>
        <MenuTrigger render={<Button type="button" variant="ghost" size="icon-xs" className="browser-icon"
          aria-label={t("Preview menu", "プレビューメニュー")} title={t("Preview menu", "プレビューメニュー")} />}>
          <EllipsisVertical aria-hidden="true" />
        </MenuTrigger>
        <MenuPopup align="end" sideOffset={6} className="browser-options" data-keybinding-modal="">
          <MenuItem disabled={!tab.address} onClick={() => menuAction("openFind")}>
            {t("Find on page", "ページ内を検索")}{findShortcut && <MenuShortcut>{findShortcut}</MenuShortcut>}
          </MenuItem>
          <MenuItem disabled={!tab.address} onClick={() => menuAction("hardReload")}>
            {t("Hard reload", "強制再読み込み")}
          </MenuItem>
          <MenuItem disabled={!tab.address} onClick={() => menuAction("floating")}>
            {t("Open separate preview window", "別のプレビューウィンドウを開く")}
          </MenuItem>
          <MenuSeparator />
          <MenuItem closeOnClick={false} onClick={event => event.preventDefault()} disabled={!tab.address} className="justify-between">
            <span>{t("Zoom", "ズーム")}</span>
            <span className="flex items-center gap-1">
              <Button variant="outline" size="icon-xs" aria-label={t("Zoom out", "縮小")}
                disabled={tab.zoom <= 50} onClick={() => action("zoomOut")}><Minus /></Button>
              <span className="min-w-12 text-center text-xs tabular-nums text-muted-foreground">{tab.zoom}%</span>
              <Button variant="outline" size="icon-xs" aria-label={t("Zoom in", "拡大")}
                disabled={tab.zoom >= 200} onClick={() => action("zoomIn")}><Plus /></Button>
              <Button variant="ghost" size="icon-xs" aria-label={t("Reset zoom", "ズームをリセット")}
                onClick={() => action("zoomReset")}><RotateCcw /></Button>
            </span>
          </MenuItem>
          <MenuSeparator />
          <MenuGroup>
            <MenuGroupLabel className="max-w-64">
              <span className="block truncate">{t("Profile", "プロファイル")}: {profileName(tab)}</span>
            </MenuGroupLabel>
            <MenuItem onClick={() => menuAction("clearCookies")}>{t("Clear cookies", "Cookie を消去")}</MenuItem>
            <MenuItem onClick={() => menuAction("clearCache")}>{t("Clear cache", "キャッシュを消去")}</MenuItem>
          </MenuGroup>
        </MenuPopup>
      </Menu>
      </form>
      {tab.loading && <div className="browser-loading" role="progressbar" aria-label={t("Loading page", "ページを読み込み中")} />}
    </div>
    <PageBody tab={tab} threadID={threadID} invoke={invoke} send={send} action={action} focusRequest={focusRequest}
      suspended={suspended} menuVisible={menuOpen || menuVisible} surface="panel" />
  </>;
}

function PageBody({
  tab, threadID, invoke, send, action, focusRequest, suspended, surface, menuVisible,
}: BrowserSessionProps & { surface: "panel" | "mini" }) {
  const viewport = useRef<HTMLDivElement>(null);
  const find = tab.find;
  const [query, setQuery] = useState(find?.query ?? "");
  const findOpen = !!find;
  useEffect(() => { if (!findOpen) setQuery(""); }, [findOpen]);

  const underlay = useNativeBounds(viewport, invoke, threadID, tab.id, surface, !!suspended, !!menuVisible && !!tab.address);
  const search = (query: string, direction: "start" | "next" | "previous") =>
    void send({ type: "find", threadID, tabID: tab.id, query, direction });

  return <>
    {find && <div className="relative h-15 shrink-0">
      <FindBar label={t("Find on page", "ページ内を検索")} query={query}
        countLabel={find.query && !find.searching ? (find.matches ? find.active : 0) + "/" + find.matches : ""}
        noResults={!!find.query && !find.searching && !find.matches} navigationDisabled={!find.matches}
        focusRequestId={focusRequest} onQueryChange={next => { setQuery(next); search(next, "start"); }}
        onStep={forward => { if (query) search(query, forward ? "next" : "previous"); }}
        onClose={() => action("closeFind")} />
    </div>}
    {tab.notice && <div role="status" className="browser-notice">{tab.notice}</div>}
    <div className="browser-viewport" ref={viewport}>
      {underlay && <img alt="" draggable={false} className="pointer-events-none absolute inset-0 size-full" src={underlay} />}
      {tab.error ? <div className="browser-page-message" role="status">
        <Globe size={24} />
        <strong>{t("This page can’t be reached", "このページにアクセスできません")}</strong>
        <span>{shortAddress(tab)} · {tab.error}</span>
        <button type="button" className="primary" onClick={() => action("reload")}>{t("Reload", "再読み込み")}</button>
      </div> : !tab.address && <Empty>
        <EmptyMedia variant="icon"><Globe className="size-4.5 text-muted-foreground" /></EmptyMedia>
        <EmptyTitle>{t("No preview yet", "プレビューはまだありません")}</EmptyTitle>
        <EmptyDescription>{t("Type a URL above, or run a dev script. Local servers this thread starts will show up here automatically.",
          "上に URL を入力するか、開発スクリプトを実行してください。このスレッドが起動したローカルサーバーは自動的にここに表示されます。")}</EmptyDescription>
      </Empty>}
    </div>
  </>;
}

const edgeDirections = ["n", "e", "s", "w", "nw", "ne", "sw", "se"] as const;
type Edge = typeof edgeDirections[number];
const clamp = (number: number, min: number, max: number) => Math.min(Math.max(number, min), Math.max(min, max));

function miniArea(container?: RefObject<HTMLElement | null>) {
  const rect = container?.current?.getBoundingClientRect();
  if (rect && rect.width >= 150 && rect.height >= 120) return rect;
  return { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight, width: window.innerWidth, height: window.innerHeight };
}

function miniFrame({ x, y, width }: { x: number; y: number; width: number }, area: ReturnType<typeof miniArea>, aspect: number) {
  const maxWidth = Math.max(1, Math.min(area.width - 24, (area.height - 24) * aspect));
  width = clamp(width, Math.min(150 * aspect, maxWidth), maxWidth);
  const height = Math.round(width / aspect);
  return {
    x: Math.round(clamp(x, area.left + 12, area.right - 12 - width)),
    y: Math.round(clamp(y, area.top + 12, area.bottom - 12 - height)),
    width: Math.round(width), height,
  };
}

// T3 Code v0.1.16 previewMiniPlayerLayout and ThreadPreviewMiniPlayer (MIT).
function initialMiniFrame(container: RefObject<HTMLElement | null> | undefined, aspect: number) {
  const area = miniArea(container);
  const width = Math.min(320, 320 * aspect);
  const x = area.right - width - 12;
  const composer = container?.current?.querySelector("[data-slot=composer-shell]")?.getBoundingClientRect();
  const floor = composer && x < composer.right + 12 ? composer.top : area.bottom;
  return miniFrame({ x, y: floor - width / aspect - 12, width }, area, aspect);
}

function MiniPlayer({ container, subscribe, ...props }: BrowserSessionProps & {
  container?: RefObject<HTMLElement | null>; subscribe: BrowserSubscribe;
}) {
  const { tab, action, threadID } = props;
  const aspect = tab.miniAspect ?? 1;
  const [frame, setFrame] = useState(() => initialMiniFrame(container, aspect));
  const [showControls, setShowControls] = useState(false);
  const placed = useRef(false);
  useEffect(() => subscribe(event => {
    if (event.type === "miniControls" && event.threadID === threadID && event.tabID === tab.id) setShowControls(true);
  }), [subscribe, threadID, tab.id]);
  const [dragging, setDragging] = useState(false);
  const gesture = useRef<{ edge?: Edge; frame: typeof frame; x: number; y: number }>(undefined);

  useEffect(() => {
    const resize = () => setFrame(previous => placed.current
      ? miniFrame(previous, miniArea(container), aspect) : initialMiniFrame(container, aspect));
    // The host grows after the panel is hidden. Anchor to that final content box.
    resize();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(resize);
    if (container?.current) observer?.observe(container.current);
    window.addEventListener("resize", resize);
    return () => {
      window.removeEventListener("resize", resize);
      observer?.disconnect();
    };
  }, [container, aspect]);

  const start = (event: PointerEvent<HTMLElement>, edge?: Edge) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    gesture.current = { frame, edge, x: event.clientX, y: event.clientY };
    setDragging(true);
  };
  const move = (event: PointerEvent<HTMLElement>) => {
    if (!gesture.current) return;
    const { frame: original, edge, x, y } = gesture.current;
    const dx = event.clientX - x, dy = event.clientY - y;
    placed.current = true;
    if (!edge) {
      setFrame(miniFrame({ ...original, x: original.x + dx, y: original.y + dy }, miniArea(container), aspect));
      return;
    }
    const horizontal = edge.includes("w") ? -dx : edge.includes("e") ? dx : 0;
    const vertical = (edge.includes("n") ? -dy : edge.includes("s") ? dy : 0) * aspect;
    const size = miniFrame({ ...original, width: original.width + (Math.abs(horizontal) > Math.abs(vertical) ? horizontal : vertical) }, miniArea(container), aspect);
    setFrame(miniFrame({
      ...size,
      x: edge.includes("w") ? original.x + original.width - size.width : original.x,
      y: edge.includes("n") ? original.y + original.height - size.height : original.y,
    }, miniArea(container), aspect));
  };
  const end = () => {
    gesture.current = undefined;
    setDragging(false);
  };
  const pointer = { onPointerMove: move, onPointerUp: end, onLostPointerCapture: end };

  return createPortal(<section className="browser-mini" aria-label={t("Mini Player", "ミニプレーヤー")}
    style={{ left: frame.x, top: frame.y, width: frame.width, height: frame.height, display: props.suspended ? "none" : undefined }}>
    <div className="browser-mini-controls" data-open={showControls || dragging}
      onPointerEnter={() => setShowControls(true)} onPointerLeave={() => { if (!dragging) setShowControls(false); }}
      onFocus={() => setShowControls(true)}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setShowControls(false); }}>
      <span className="browser-mini-handle" title={t("Move Mini Player", "ミニプレーヤーを移動")}
        {...pointer} onPointerDown={event => start(event)} />
      <div className="browser-mini-toolbar" {...pointer}
        onPointerDown={event => { if (!(event.target as Element).closest("button")) start(event); }}>
        <Icon label={t("Open preview in right panel", "プレビューを右パネルで開く")} onClick={() => action("dock")}><PanelRight /></Icon>
        <Icon label={t("Open separate preview window", "プレビューを別のウィンドウにポップアウト")} onClick={() => action("floating")}><ArrowUpRight /></Icon>
        <Icon label={t("Close Mini Player", "フローティングプレビューを閉じる")} onClick={() => action("dismiss")}><X /></Icon>
      </div>
    </div>
    {edgeDirections.map(edge => <span key={edge} className={`browser-mini-edge browser-mini-edge-${edge}`} aria-hidden="true"
      {...pointer} onPointerDown={event => start(event, edge)} />)}
    <PageBody {...props} surface="mini" menuVisible={showControls || dragging} />
  </section>, document.body);
}
