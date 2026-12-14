// Adapted from T3 Code v0.1.16 apps/desktop/src/electron/ElectronMenu.ts (MIT).
import type { BrowserWindow, MenuItemConstructorOptions, NativeImage } from "electron";
import { contextMenuRequest, type ContextMenuItem } from "../contextMenu";

type MenuHost = Pick<typeof import("electron"), "Menu" | "nativeImage">;

export function nativeTemplate(items: ContextMenuItem[], select: (id: number) => void,
  trashIcon: () => NativeImage | undefined): MenuItemConstructorOptions[] {
  const template: MenuItemConstructorOptions[] = [];
  let separated = false;
  for (const entry of items) {
    if (template.length && (entry.separatorBefore || (entry.destructive && !separated))) {
      template.push({type: "separator"});
      separated = true;
    }
    const label = entry.detail ? entry.label + " (" + entry.detail + ")" : entry.label;
    const item: MenuItemConstructorOptions = { label: label.replaceAll("&", "&&"), enabled: !entry.disabled };
    if ("children" in entry) item.submenu = nativeTemplate(entry.children, select, trashIcon);
    else {
      if (entry.destructive) item.icon = trashIcon();
      if (!entry.disabled) item.click = () => select(entry.action);
    }
    template.push(item);
  }
  return template;
}

export function popupContextMenu(host: MenuHost, owner: BrowserWindow, request: unknown): Promise<number | null> {
  const {x, y, source, items} = contextMenuRequest.parse(request);
  const zoom = owner.webContents.getZoomFactor();
  const {width, height} = owner.getContentBounds();
  const point = (value: number, size: number) => Math.max(0, Math.min(size - 1, Math.floor(value * zoom)));
  const trashIcon = () => {
    if (process.platform !== "darwin") return;
    const icon = host.nativeImage.createFromNamedImage("trash");
    if (icon.isEmpty()) return;
    const small = icon.resize({width: 12, height: 12});
    small.setTemplateImage(true);
    return small;
  };
  return new Promise(resolve => {
    const menu = host.Menu.buildFromTemplate(nativeTemplate(items, resolve, trashIcon));
    menu.popup({window: owner, x: point(x, width), y: point(y, height), sourceType: source, callback: () => resolve(null)});
  });
}
