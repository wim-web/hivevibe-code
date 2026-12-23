import { useEffect, useRef, useState, type CSSProperties, type DragEvent, type PointerEvent, type ReactNode } from "react";
import { t } from "../i18n";
import { dropPane, layOutPanes, maxPanes, paneDragType, paneDropAt, resizePanes, type PaneBox, type PaneDivider, type PaneDrop, type PaneTree } from "../panes";

interface Props {
  panes: PaneTree;
  active: string;
  /** The thread being dragged from the sidebar or by a pane's header. */
  dragged?: string;
  hidden?: boolean;
  /** Each pane's content by thread ID. */
  content: Record<string, ReactNode>;
  arrange(panes: PaneTree, threadID: string): void;
  /** The user clicked or typed in a pane. */
  onEnter(threadID: string, target: Element): void;
}

const percent = (value: number) => value * 100 + "%";
const place = ({ left, top, width, height }: PaneBox): CSSProperties =>
  ({ left: percent(left), top: percent(top), width: percent(width), height: percent(height) });

function dropLabel(drop: PaneDrop) {
  if (drop.kind === "quote") return;
  if (drop.kind !== "split") return drop.kind === "open" ? t("Open here", "ここで開く") : t("Swap", "入れ替える");
  if (drop.pane) {
    switch (drop.side) {
      case "left": return t("Place on the left", "左に並べる");
      case "right": return t("Place on the right", "右に並べる");
      case "top": return t("Place above", "上に並べる");
      case "bottom": return t("Place below", "下に並べる");
    }
  }
  switch (drop.side) {
    case "left": return t("Place left of everything", "全体の左に並べる");
    case "right": return t("Place right of everything", "全体の右に並べる");
    case "top": return t("Place above everything", "全体の上に並べる");
    case "bottom": return t("Place below everything", "全体の下に並べる");
  }
}

function dropBox(drop: PaneDrop, panes: { id: string; box: PaneBox }[]): PaneBox | undefined {
  if (drop.kind === "quote") return;
  const box = drop.pane ? panes.find(({ id }) => id === drop.pane)?.box : { left: 0, top: 0, width: 1, height: 1 };
  if (!box || drop.kind !== "split") return box;
  const width = box.width / 2, height = box.height / 2;
  switch (drop.side) {
    case "left": return { ...box, width };
    case "right": return { ...box, left: box.left + width, width };
    case "top": return { ...box, height };
    case "bottom": return { ...box, top: box.top + height, height };
  }
}

/** The window's threads side by side. Dropping a dragged thread on an edge splits, and on a center replaces or swaps. */
export function Panes({ panes: saved, active, dragged, hidden, content, arrange, onEnter }: Props) {
  const area = useRef<HTMLElement>(null);
  const [resized, setResized] = useState<{ from: PaneTree; panes: PaneTree }>();
  const [drop, setDrop] = useState<PaneDrop>();
  useEffect(() => setDrop(undefined), [dragged]);
  const tree = resized?.from === saved ? resized.panes : saved;
  const { panes, dividers } = layOutPanes(tree);
  const split = panes.length > 1;
  const moves = panes.some(({ id }) => id === dragged);
  const target = dragged ? drop : undefined;
  const highlight = target && dropBox(target, panes);

  const accepts = (event: DragEvent) => !!dragged && event.dataTransfer.types.includes(paneDragType);
  function find(event: DragEvent): PaneDrop | undefined {
    if (!dragged || !area.current) return;
    const bounds = area.current.getBoundingClientRect();
    return paneDropAt(tree, dragged, {
      x: event.clientX - bounds.left, y: event.clientY - bounds.top, width: bounds.width, height: bounds.height,
      quotes: event.target instanceof Element && !!event.target.closest("[data-takes-quote]"),
      // A new thread has its composer in the middle instead of the dock. There the whole pane is the target.
      composerTop: id => {
        const composer = area.current?.querySelector(`[data-pane="${id}"] .hvc-chat-dock [data-composer-surface]`);
        return composer ? composer.getBoundingClientRect().top - bounds.top : undefined;
      },
    });
  }
  function resize({ path }: PaneDivider, ratio: number) {
    const next = resizePanes(tree, path, ratio);
    setResized({ from: saved, panes: next });
    return next;
  }
  function startResize(event: PointerEvent<HTMLElement>, divider: PaneDivider) {
    const handle = event.currentTarget;
    const bounds = area.current!.getBoundingClientRect();
    const { box, split: { direction } } = divider;
    let next: PaneTree | undefined;
    handle.setPointerCapture(event.pointerId);
    const move = (moved: globalThis.PointerEvent) => {
      next = resize(divider, direction === "row" ? ((moved.clientX - bounds.left) / bounds.width - box.left) / box.width
        : ((moved.clientY - bounds.top) / bounds.height - box.top) / box.height);
    };
    window.addEventListener("pointermove", move);
    handle.addEventListener("lostpointercapture", () => {
      window.removeEventListener("pointermove", move);
      if (next) arrange(next, active);
    }, { once: true });
  }

  return <main ref={area} className="hvc-panes" hidden={hidden} data-split={split || undefined} data-dragging={!!dragged || undefined} data-drop={target?.kind}
    onDragOverCapture={event => {
      if (!accepts(event)) return;
      const next = find(event);
      setDrop(current => JSON.stringify(current) === JSON.stringify(next) ? current : next);
      if (next?.kind === "quote") return;
      event.stopPropagation();
      if (!next) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
    }}
    onDragLeave={event => {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDrop(undefined);
    }}
    onDropCapture={event => {
      const next = accepts(event) ? find(event) : undefined;
      setDrop(undefined);
      if (!dragged || !accepts(event) || next?.kind === "quote") {
        // The composer takes the quote or the file, and its pane becomes the active one.
        const pane = event.target instanceof Element && event.target.closest<HTMLElement>("[data-pane]")?.dataset.pane;
        if (split && pane) onEnter(pane, event.target as Element);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (next) arrange(dropPane(tree, dragged, next), dragged);
    }}>
    {/* Panes stay in the same DOM order, because moving one would lose its scroll position and reload its widgets. */}
    {panes.toSorted((a, b) => a.id.localeCompare(b.id)).map(({ id, box }) => <div key={id} className="hvc-pane" data-pane={id}
      data-active={id === active || undefined} data-dragged={split && id === dragged || undefined} style={place(box)}
      onPointerDownCapture={event => {
        // The header's buttons act on their own pane, so they activate it themselves.
        if (split && event.target instanceof Element && !event.target.closest(".hvc-thread-header-tools")) onEnter(id, event.target);
      }}
      onKeyDownCapture={event => { if (split && event.target instanceof Element) onEnter(id, event.target); }}>
      {content[id]}
    </div>)}
    {dividers.map(divider => {
      const { path, box, split: { direction, ratio } } = divider;
      const row = direction === "row";
      return <div key={path} role="separator" tabIndex={0} className="hvc-pane-divider" data-direction={direction}
        aria-label={t("Resize panes", "分割の幅を変更")} aria-orientation={row ? "vertical" : "horizontal"}
        aria-valuemin={20} aria-valuemax={80} aria-valuenow={Math.round(ratio * 100)}
        style={row ? { left: percent(box.left + box.width * ratio), top: percent(box.top), height: percent(box.height) }
          : { top: percent(box.top + box.height * ratio), left: percent(box.left), width: percent(box.width) }}
        onPointerDown={event => startResize(event, divider)} onDoubleClick={() => arrange(resize(divider, .5), active)}
        onKeyDown={event => {
          const step = event.key === (row ? "ArrowLeft" : "ArrowUp") ? -.02 : event.key === (row ? "ArrowRight" : "ArrowDown") ? .02 : 0;
          if (!step) return;
          event.preventDefault();
          arrange(resize(divider, ratio + step), active);
        }} />;
    })}
    {dragged && split && (moves || panes.length < maxPanes) && <div className="hvc-pane-edges" />}
    {target && highlight && <div className="hvc-pane-drop" style={place(highlight)}><span>{dropLabel(target)}</span></div>}
  </main>;
}
