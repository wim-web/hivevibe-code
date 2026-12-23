import type { ContextMenuItem, ShowContextMenu } from "../contextMenu";
import { projectColor, projectTint } from "./projectColors";
import { BookOpen, ChevronLeft, ChevronRight, Cloud, Code, Database, FlaskConical, Folder, Gamepad2,
  GitBranch, Globe, Image, Layers, MessageSquare, Monitor, Music, Package, Server, ShieldCheck,
  ShoppingBag, Smartphone, Sparkles, Terminal, Wrench } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type CSSProperties,
  type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { Project } from "../domain";
import { t } from "../i18n";
import { projectMonogram } from "../remote/projectMonogram";
import { projectTitle } from "./model";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export function IconButton({ label, children, className, title, side, ...props }: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "title"> & {
  label: string; children: ReactNode; title?: string; side?: "top" | "bottom" | "right";
}) {
  const trigger = <button type="button" className={"hvc-sidebar-icon " + (className ?? "")} aria-label={label} {...props}>
    {children}
  </button>;
  return <Tooltip disabled={Boolean(props.disabled || props["aria-expanded"])}>
    <TooltipTrigger render={trigger}/>
    <TooltipPopup side={side ?? "bottom"}>{title ?? label}</TooltipPopup>
  </Tooltip>;
}

const projectGlyphs = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const projectSymbols = {
  folder: Folder, "chevron.left.forwardslash.chevron.right": Code, terminal: Terminal, globe: Globe,
  "server.rack": Server, cylinder: Database, sparkles: Sparkles, iphone: Smartphone, desktopcomputer: Monitor,
  cloud: Cloud, shippingbox: Package, book: BookOpen, flask: FlaskConical, "checkmark.shield": ShieldCheck,
  gamecontroller: Gamepad2, "music.note": Music, photo: Image, bag: ShoppingBag,
  "point.topleft.down.to.point.bottomright.curvepath": GitBranch, wrench: Wrench, "square.3.layers.3d": Layers,
  "bubble.left": MessageSquare,
};

export function ProjectIcon({ project, size = 16 }: { project: Project; size?: number }) {
  const { icon } = project;
  const style: CSSProperties = { width: size, height: size, fontSize: Math.round(size * 0.57) };
  if (icon && "image" in icon) {
    return <img className="hvc-sidebar-project-icon" alt="" width={size} height={size} src={`data:image/png;base64,${icon.image.png}`} />;
  }
  if (icon && "emoji" in icon) {
    return <span className="hvc-sidebar-project-icon" aria-hidden="true" style={{ ...style, fontSize: size * 0.85 }}>{icon.emoji._0}</span>;
  }
  if (icon && "symbol" in icon) {
    const [symbol, color] = [icon.symbol._0, icon.symbol._1];
    const Glyph = projectSymbols[symbol as keyof typeof projectSymbols] ?? Folder;
    return <span className="hvc-sidebar-project-icon" aria-hidden="true" style={style}><Glyph className={projectTint(color).text} size={size - 2} /></span>;
  }
  if (project.kind && !icon) {
    return <span className="hvc-sidebar-project-icon" style={style} aria-hidden="true"><MessageSquare size={size - 2} /></span>;
  }
  // T3 Code v0.1.16 ProjectMonogram.tsx.
  const monogram = icon && "monogram" in icon ? icon.monogram : undefined;
  const text = monogram?._0 ?? projectMonogram(projectTitle(project));
  const tint = monogram ? projectTint(monogram._1) : projectColor(projectTitle(project));
  return <span className="hvc-sidebar-project-icon" data-slot="project-monogram" aria-hidden="true" style={style}>
    <svg viewBox="0 0 16 16" className={"size-full select-none overflow-hidden rounded-[25%] font-mono " + tint.text}
      style={{ backgroundColor: "color-mix(in srgb, currentColor 14%, transparent)" }}>
      <text x="8" y="10.8" textAnchor="middle" fill="currentColor" className="font-mono" fontSize="8.25" fontWeight="700"
        textLength={Array.from(projectGlyphs.segment(text)).length === 1 ? 6 : 12} lengthAdjust="spacingAndGlyphs"
        textRendering="geometricPrecision">{text}</text>
    </svg>
  </span>;
}

export type PopupAnchor = { x: number; y: number; restoreFocus?: HTMLElement; source?: "mouse" | "keyboard" } | { element: HTMLElement };

export function Popup({ anchor, className, label, width, children, close, closeOnEscape = true, role = "dialog", align = "end", glass = false }: {
  anchor: PopupAnchor; className?: string; label: string; width: number; children: ReactNode;
  close: (keyboard?: boolean) => void; closeOnEscape?: boolean; role?: "menu" | "dialog"; align?: "start" | "end"; glass?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: 0, top: 0, visibility: "hidden" } as CSSProperties);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const place = () => {
      const rect = "element" in anchor ? anchor.element.getBoundingClientRect() : undefined;
      const x = "x" in anchor ? anchor.x : align === "start" ? rect!.left : rect!.right - node.offsetWidth;
      const y = "y" in anchor ? anchor.y : rect!.bottom + 4;
      const maxTop = window.innerHeight - node.offsetHeight - 6;
      const top = y > maxTop && rect ? Math.min(maxTop, rect.top - node.offsetHeight - 4) : Math.min(y, maxTop);
      setPosition({ left: Math.max(6, Math.min(x, window.innerWidth - node.offsetWidth - 6)),
        top: Math.max(6, top), visibility: "visible" });
    };
    place();
    window.addEventListener("resize", place);
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(place);
    observer?.observe(node);
    return () => { window.removeEventListener("resize", place); observer?.disconnect(); };
  }, [align, anchor]);
  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || target.closest("[data-sidebar-popup]")) return;
      if ("element" in anchor && anchor.element.contains(target)) return;
      close(false);
    };
    window.addEventListener("pointerdown", dismiss, true);
    return () => window.removeEventListener("pointerdown", dismiss, true);
  }, [anchor, close]);
  return createPortal(<div ref={ref} className={`hvc-sidebar-popup${glass ? " dropdown-glass is-glass" : ""} ${className ?? ""}`} data-sidebar-popup data-keybinding-modal
    role={role} aria-label={label} style={{ ...position, width }} onKeyDown={event => {
      if (event.key === "Escape" && closeOnEscape && !event.defaultPrevented) {
        event.preventDefault();
        event.stopPropagation();
        close(true);
      }
    }}>{children}</div>, document.body);
}

export type MenuItem = { label: string; icon?: ReactNode; detail?: string; danger?: boolean; disabled?: boolean }
  & ({ choose: () => void } | { items: MenuItem[] });
export type MenuEntry = MenuItem | "separator";

type SidebarMenuProps = {
  label: string; items: MenuEntry[]; anchor: PopupAnchor; close: (keyboard?: boolean) => void;
};

export function buildContextMenu(entries: MenuEntry[]) {
  const choices: Array<() => void> = [];
  function leaf(item: MenuItem) {
    if (!("choose" in item)) throw new Error("Unsupported submenu depth");
    return {label: item.label, detail: item.detail, disabled: item.disabled,
      destructive: item.danger, action: choices.push(item.choose) - 1};
  }
  const items: ContextMenuItem[] = [];
  let separatorBefore = false;
  for (const item of entries) {
    if (item === "separator") { separatorBefore = items.length > 0; continue; }
    if ("items" in item) {
      if (!item.items.length) continue;
      items.push({label: item.label, detail: item.detail, disabled: item.disabled, separatorBefore,
        children: item.items.map(leaf)});
    } else items.push({...leaf(item), separatorBefore});
    separatorBefore = false;
  }
  return {items, choices};
}

export function SidebarMenu(props: SidebarMenuProps) {
  const show = window.hvc?.showContextMenu;
  if (show) return <NativeMenu {...props} show={show} />;
  return <WebMenu {...props} />;
}

function NativeMenu({label, items, anchor, close, show}: SidebarMenuProps & {show: ShowContextMenu}) {
  const [fallback, setFallback] = useState(false);
  const current = useRef({items, close});
  current.current = {items, close};
  useEffect(() => {
    let active = true;
    const run = async () => {
      if (!active) return;
      const {items, choices} = buildContextMenu(current.current.items);
      const keyboard = "element" in anchor || anchor.source === "keyboard";
      const bounds = "element" in anchor ? anchor.element.getBoundingClientRect() : anchor;
      const selection = await show({x: bounds.x, y: "bottom" in bounds ? bounds.bottom : bounds.y,
        source: keyboard ? "keyboard" : "mouse", items});
      if (!active) return;
      current.current.close(keyboard);
      if (selection !== null) choices[selection]?.();
    };
    queueMicrotask(() => { void run().catch(() => { if (active) setFallback(true); }); });
    return () => { active = false; };
  }, [anchor, show]);
  return fallback ? <WebMenu label={label} items={items} anchor={anchor} close={close} /> : null;
}

function WebMenu({label, items, anchor, close}: SidebarMenuProps) {
  const [pages, setPages] = useState<Array<{ label: string; items: MenuEntry[] }>>([]);
  const list = useRef<HTMLDivElement>(null);
  const page = pages.at(-1);
  const entries = page?.items ?? items;
  const focusable = () => Array.from(list.current?.querySelectorAll<HTMLButtonElement>("button[role='menuitem']:not(:disabled)") ?? []);
  useEffect(() => { focusable()[0]?.focus(); }, [page]);
  function onKeyDown(event: KeyboardEvent) {
    const buttons = focusable();
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    let next: HTMLButtonElement | undefined;
    switch (event.key) {
      case "ArrowDown": next = buttons[(index + 1) % buttons.length]; break;
      case "ArrowUp": next = buttons[(index < 0 ? buttons.length - 1 : index + buttons.length - 1) % buttons.length]; break;
      case "Home": next = buttons[0]; break;
      case "End": next = buttons.at(-1); break;
      case "ArrowRight": {
        const current = buttons[index];
        if (current?.hasAttribute("aria-haspopup")) current.click();
        break;
      }
      case "ArrowLeft":
      case "Escape":
        if (page) setPages(pages => pages.slice(0, -1));
        else { close(true); }
        break;
      case "Tab": close(false); return;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
    next?.focus();
  }
  return <Popup anchor={anchor} className="hvc-sidebar-menu" width={238} label={page?.label ?? label} role="menu" close={close}>
    <div ref={list} className="hvc-sidebar-menu-list" onKeyDown={onKeyDown}>
      {page && <button role="menuitem" type="button" className="hvc-sidebar-menu-entry hvc-sidebar-menu-back"
        onClick={() => setPages(pages => pages.slice(0, -1))}><ChevronLeft />{t("Back", "戻る")}</button>}
      {entries.map((entry, index) => entry === "separator" ? <hr key={index} role="separator" />
        : <button role="menuitem" key={`${entry.label}-${index}`} type="button" className={`hvc-sidebar-menu-entry${entry.danger ? " is-danger" : ""}`}
          aria-haspopup={"items" in entry || undefined} disabled={entry.disabled} onClick={event => {
            if ("items" in entry) setPages(pages => [...pages, { label: entry.label, items: entry.items }]);
            else { close(event.detail === 0); entry.choose(); }
          }}>
          <span className="hvc-sidebar-menu-glyph" aria-hidden="true">{entry.icon}</span>
          <span className="hvc-sidebar-ellipsis">{entry.label}</span>
          {entry.detail && <small>{entry.detail}</small>}
          {"items" in entry && <ChevronRight className="hvc-sidebar-menu-chevron" />}
        </button>)}
    </div>
  </Popup>;
}

export function restorePopupFocus(anchor?: PopupAnchor) {
  const element = anchor && ("element" in anchor ? anchor.element : anchor.restoreFocus);
  element?.focus({ preventScroll: true });
}
