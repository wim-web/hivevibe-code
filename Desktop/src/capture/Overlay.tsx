import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { ArrowLeft, Camera, ChevronDown, ChevronRight, Folder, MessageSquareDashed, Plus, Search, X } from "lucide-react";
import { setLanguage, t } from "../i18n";
import { actionError } from "../ui/actionError";
import { adjust, clamp, handles, search, targetKey, type CaptureBridge, type Choice, type Choices, type Grip, type Rect, type SelectionDrag } from "./model";
import "./capture.css";

const bounds = () => ({ width: window.innerWidth, height: window.innerHeight });
const key = (item: Choice) => item.windowID + "/" + targetKey(item.target);
const menuHeight = 320;

export function Overlay({ bridge }: { bridge: CaptureBridge }) {
  const [choices, setChoices] = useState<Choices>({ threads: [], starts: [] });
  const [area, setArea] = useState<Rect>();
  const [dragging, setDragging] = useState(false);
  const drag = useRef<SelectionDrag & { id: number; previous?: Rect }>(undefined);
  const [selected, setSelected] = useState<Choice>();
  const [open, setOpen] = useState(false);
  /** The menu lists projects for a new thread instead of threads. */
  const [picking, setPicking] = useState(false);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [thumbnail, setThumbnail] = useState<string>();
  const [blocked, setBlocked] = useState(false);
  const [helper, setHelper] = useState<{ name: string; icon: string }>();
  const [error, setError] = useState("");
  const busy = useRef(false);
  const toolbar = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const confirm = useRef<HTMLButtonElement>(null);
  const starting = picking || !choices.threads.length;
  const severalWindows = new Set(choices.threads.map(item => item.windowID)).size > 1;
  const detail = (item: Choice) => item.project +
    (item.shown && severalWindows ? " · " + t("Window ", "ウィンドウ ") + item.windowID : "");
  const filtered = search(starting ? choices.starts : choices.threads, query);

  useEffect(() => {
    void bridge.load().then(result => {
      setLanguage(result.language);
      setChoices({ threads: result.threads, starts: result.starts });
    }).catch(reason => setError(actionError(reason)));
  }, [bridge]);

  function toggleMenu() {
    showList(false); setOpen(!open);
  }

  function showList(starts: boolean) {
    setPicking(starts); setQuery(""); setIndex(0);
  }

  function startNew() {
    const [only, ...others] = choices.starts;
    if (only && !others.length) choose(only); else showList(true);
  }

  function choose(item: Choice) {
    setSelected(item);
    setOpen(false);
  }

  useLayoutEffect(() => {
    if (open) menu.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
    else if (selected && !dragging) confirm.current?.focus({ preventScroll: true });
  }, [open, starting, index, selected, dragging]);

  useLayoutEffect(() => {
    const bar = toolbar.current;
    if (!area || !bar) return;
    const { width, height } = bounds();
    const left = 8 + clamp(area.x + (area.width - bar.offsetWidth) / 2 - 8, width - bar.offsetWidth - 16);
    const below = area.y + area.height + 12, above = area.y - bar.offsetHeight - 12;
    const top = below + bar.offsetHeight < height - 8 ? below : above >= 8 ? above : height - bar.offsetHeight - 8;
    bar.style.left = left + "px"; bar.style.top = top + "px";
    const list = menu.current;
    if (list) {
      const room = height - top - bar.offsetHeight;
      const up = room < menuHeight + 14 && room < top;
      list.style.bottom = up ? "calc(100% + 6px)" : "auto";
      list.style.top = up ? "auto" : "calc(100% + 6px)";
      list.style.maxHeight = Math.min(menuHeight, (up ? top : room) - 14) + "px";
    }
  }, [area, dragging, open, error, blocked]);

  function begin(event: PointerEvent<HTMLDivElement>, grip: Grip) {
    if (busy.current || drag.current || event.button !== 0) return;
    event.stopPropagation();
    setOpen(false); setError(""); setBlocked(false);
    const start = { x: event.clientX, y: event.clientY };
    const initial = grip === "draw" || !area ? { ...start, width: 0, height: 0 } : area;
    drag.current = { id: event.pointerId, grip, initial, previous: area, start };
    event.currentTarget.setPointerCapture(event.pointerId);
    setArea(initial); setDragging(true);
  }

  function change(event: PointerEvent<HTMLDivElement>, end = false, cancel = false) {
    const current = drag.current;
    if (!current || current.id !== event.pointerId) return;
    const next = adjust(current, { x: event.clientX, y: event.clientY }, bounds());
    setArea(cancel || (end && (!next.width || !next.height)) ? current.previous : next);
    if (end) { drag.current = undefined; setDragging(false); }
  }

  async function take(item?: Choice) {
    if (busy.current || !area || drag.current || thumbnail) return;
    busy.current = true;
    setOpen(false);
    setError(""); setBlocked(false);
    try {
      const result = await bridge.take(area, item && { windowID: item.windowID, target: item.target });
      if (result?.kind === "image") setThumbnail(result.url);
      else if (result) setBlocked(true);
    } catch (failure) { setError(actionError(failure)); }
    finally { busy.current = false; }
  }

  async function allow() {
    if (busy.current) return;
    busy.current = true;
    setError("");
    try { setHelper(await bridge.allow()); }
    catch (failure) { setError(actionError(failure)); }
    finally { busy.current = false; }
  }

  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      if (event.isComposing) return;
      if (event.key === "Escape") {
        if (open && picking) showList(false); else if (open) setOpen(false); else bridge.close();
        return;
      }
      if (thumbnail || helper || !area || drag.current || busy.current) return;
      if (event.key === "Enter") {
        event.preventDefault();
        if (event.repeat) return;
        if (open) {
          const item = filtered[index];
          if (item) choose(item); else if (!starting) startNew();
        } else if (event.target instanceof HTMLButtonElement) event.target.click();
        else if (selected) void take(selected);
        else toggleMenu();
        return;
      }
      if (open) {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          setIndex(clamp(index + (event.key === "ArrowDown" ? 1 : -1), Math.max(0, filtered.length - Number(starting))));
        }
        return;
      }
      const dx = Number(event.key === "ArrowRight") - Number(event.key === "ArrowLeft");
      const dy = Number(event.key === "ArrowDown") - Number(event.key === "ArrowUp");
      if (dx || dy) {
        event.preventDefault();
        const next = adjust({ grip: event.shiftKey ? "se" : "move", start: { x: 0, y: 0 }, initial: area },
          { x: dx, y: dy }, bounds());
        if (next.width && next.height) setArea(next);
      }
    }
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  });

  const close = <button type="button" className="icon" aria-label={t("Close", "閉じる")} onClick={() => bridge.close()}><X size={16}/></button>;
  if (thumbnail) return <div className="cap-thumbnail">
    <img src={thumbnail} alt={t("Drag screenshot", "スクリーンショットをドラッグ")} draggable onDragStart={event => {
      event.preventDefault(); bridge.drag();
    }} />
    {close}
  </div>;
  if (helper) return <div className="cap-thumbnail cap-helper">
    <img src={helper.icon} alt={t("Drag " + helper.name, helper.name + " をドラッグ")} draggable onDragStart={event => {
      event.preventDefault(); bridge.drag();
    }} />
    <div>
      <p>{t(`Turn on ${helper.name} in the list. If it isn't there, drag this icon to the list.`,
        `一覧の ${helper.name} をオンにします。見つからなければ、このアイコンを一覧にドラッグしてください。`)}</p>
      <small>{t("Restart the app afterwards.", "許可した後はアプリを再起動してください。")}</small>
    </div>
    {close}
  </div>;
  return <div className="cap-stage" onPointerDown={event => begin(event, "draw")}
    onPointerMove={event => change(event)} onPointerUp={event => change(event, true)}
    onPointerCancel={event => change(event, true, true)} onLostPointerCapture={event => change(event, true, true)}>
    {!area ? <div className="cap-hint"><Camera size={16}/>{error || t("Drag to select a region", "ドラッグで撮影範囲を選択")}<kbd>Esc</kbd></div> :
      <div className="cap-region" style={{ left: area.x, top: area.y, width: area.width, height: area.height }}
        onPointerDown={event => begin(event, "move")}>
        {handles.map(grip => <div key={grip} className="cap-grip" style={{
          left: grip.includes("w") ? 0 : grip.includes("e") ? "100%" : "50%",
          top: grip.includes("n") ? 0 : grip.includes("s") ? "100%" : "50%", cursor: grip + "-resize",
        }} onPointerDown={event => begin(event, grip)} />)}
        {area.width > 90 && <span className="cap-size" style={{ top: area.y > 34 ? -30 : 8 }}>{area.width} × {area.height}</span>}
      </div>}
    {area && !dragging && <div className="cap-toolbar" ref={toolbar} onPointerDown={event => event.stopPropagation()}>
      <button className="cap-destination" type="button" aria-haspopup="listbox" aria-expanded={open} onClick={toggleMenu}
        title={selected && detail(selected) + " / " + selected.title}>
        <span>{selected && <small>{detail(selected)}</small>}{selected?.title ?? t("Choose a thread", "添付先を選択")}</span>
        <ChevronDown size={15}/>
      </button>
      <button ref={confirm} className="primary" disabled={!selected} onClick={() => void take(selected)}>
        {t("Capture & attach", "撮影して添付")} ↵</button>
      <button onClick={() => void take()} title={t("Drag the resulting image to an app", "撮影後に画像をドラッグできます")}>
        {t("Capture only", "撮影のみ")}</button>
      {close}
      {(error || blocked) && <div role="alert">
        {error || t("Allow this app to record the screen to take screenshots.", "撮影するには、このアプリに画面収録を許可してください。")}
        {blocked && <button type="button" onClick={() => void allow()}>{t("Open System Settings", "システム設定を開く")}</button>}
      </div>}
      {open && <div className="cap-menu" ref={menu}>
        <label>{picking ? <button type="button" className="icon" aria-label={t("Back to threads", "スレッドの一覧に戻る")}
            onClick={() => showList(false)}><ArrowLeft size={15}/></button> : <Search size={15}/>}
          <input key={String(starting)} autoFocus value={query}
            placeholder={starting ? t("Choose a project for the new thread", "新しいスレッドのプロジェクトを選択") : t("Search threads", "スレッドを検索")}
            onChange={event => { setQuery(event.target.value); setIndex(0); }} /></label>
        <div role="listbox" aria-label={starting ? t("Projects", "プロジェクト") : t("Threads", "スレッド")}>
          <div className="cap-options">
            {!filtered.length && (starting || query) && <p>{t("No matches.", "一致するものがありません。")}</p>}
            {filtered.map((item, i) => <button role="option" key={key(item)} aria-selected={i === index} onClick={() => choose(item)}>
              {starting ? <>{item.projectless ? <MessageSquareDashed size={15}/> : <Folder size={15}/>}<span>{item.project}</span></>
                : <><span>{item.title}</span><small>{detail(item)}</small></>}
            </button>)}
          </div>
          {!starting && <button role="option" className="cap-new" aria-selected={index === filtered.length} onClick={startNew}>
            <Plus size={15}/><span>{t("New thread", "新しいスレッド")}</span><ChevronRight size={15}/></button>}
        </div>
      </div>}
    </div>}
  </div>;
}
