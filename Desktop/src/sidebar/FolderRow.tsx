import type { CSSProperties, ReactNode } from "react";
import type { SidebarRowLayout, SidebarSlot } from "../settings/sidebarLayout";

export function folderRowStyle(layout: SidebarRowLayout): CSSProperties {
  return {
    "--folder-title-size": layout.titleSize + "px",
    "--folder-lines": layout.titleLines,
    "--folder-icon-size": layout.iconSize + "px",
    "--folder-icon-gap": layout.iconGap + "px",
    "--folder-row-gap": layout.rowGap + "px",
    "--folder-padding": layout.padding + "px",
    "--folder-inset": layout.inset + "px",
    "--folder-action-size": layout.actionSize + "px",
    "--folder-action-gap": layout.actionGap + "px",
  } as CSSProperties;
}

type Contents<Group extends "icons" | "actions"> = Partial<Record<SidebarRowLayout[Group][number]["id"], ReactNode>>;

function slot({ id, display, reserve }: SidebarSlot, content: ReactNode) {
  if (display === "hidden" || (!content && !reserve)) return null;
  return <span key={id} data-row-item={id} data-display={display} aria-hidden={!content || undefined}
    className={id === "status" ? "hvc-sidebar-folder-status" : undefined}>{content}</span>;
}

export function FolderRow({ layout, title, icons, actions, draftAction, time }: {
  layout: SidebarRowLayout; title: ReactNode; icons: Contents<"icons">;
  actions?: Contents<"actions">; draftAction?: ReactNode; time?: string;
}) {
  const markers = <div className="hvc-sidebar-folder-icons">
    {layout.icons.map(item => slot(item, icons[item.id]))}
  </div>;
  const controls = <div className="hvc-sidebar-row-end">
    {layout.showTime && time && <span className="hvc-sidebar-row-status">{time}</span>}
    <div className="hvc-sidebar-row-actions">
      {actions ? layout.actions.map(item => slot(item, actions[item.id])) : draftAction}
    </div>
  </div>;
  const strip = <div className="hvc-sidebar-folder-strip" data-side={layout.actionSide}>
    {layout.actionSide === "left" ? <>{controls}{markers}</> : <>{markers}{controls}</>}
  </div>;
  return <div className="hvc-sidebar-folder-lines">
    {layout.titleFirst ? <>{title}{strip}</> : <>{strip}{title}</>}
  </div>;
}
