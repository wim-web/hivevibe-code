import type { BrowserWindow, MenuItemConstructorOptions, PopupOptions } from "electron";
import { expect, test, vi } from "vitest";
import { nativeTemplate, popupContextMenu } from "./contextMenu";
import { contextMenuRequest } from "../contextMenu";

test("native menu actions preserve nested items, separators, and time details", async () => {
  const request = contextMenuRequest.parse({
    source: "keyboard", x: 64.75, y: 410,
    items: [
      {label: "A & B", action: 0, separatorBefore: true},
      {label: "Snooze", separatorBefore: true, children: [{label: "Tomorrow", detail: "09:00", action: 1}]},
      {label: "Archive", action: 2, disabled: true},
    ],
  });
  const select = vi.fn();
  const items = nativeTemplate(request.items, select, () => undefined);
  expect(items.map(item => item.label ?? item.type)).toEqual(["A && B", "separator", "Snooze", "Archive"]);
  expect(items[3]).toMatchObject({enabled: false});
  expect(items[3]?.click).toBeUndefined();
  const popup = vi.fn();
  const host = {Menu: {buildFromTemplate(template: MenuItemConstructorOptions[]) {
    return {popup(options: PopupOptions) {
      popup(options);
      const choices = template[2]?.submenu as MenuItemConstructorOptions[];
      expect(choices[0]?.label).toBe("Tomorrow (09:00)");
      (choices[0]?.click as () => void)();
      options.callback?.();
    }};
  }}} as unknown as Parameters<typeof popupContextMenu>[0];
  const owner = {webContents: {getZoomFactor: () => 1.25}, getContentBounds: () => ({width: 800, height: 510})} as BrowserWindow;
  expect(await popupContextMenu(host, owner, request)).toBe(1);
  expect(popup).toHaveBeenCalledWith(expect.objectContaining({window: owner, sourceType: "keyboard", x: 80, y: 509}));
});

test("the context menu accepts only labels, display options and local action numbers", () => {
  const request = {source: "mouse", x: 0, y: 0, items: [{label: "A", action: 0}]};
  expect(contextMenuRequest.safeParse(request).success).toBe(true);
  for (const field of [{role: "quit"}, {accelerator: "Cmd+Q"}, {click: "quit"}, {icon: "/private/file"},
    {action: -1}, {action: 1.5}, {label: ""}, {children: []}]) {
    expect(contextMenuRequest.safeParse({...request, items: [{...request.items[0], ...field}]}).success).toBe(false);
  }
  expect(contextMenuRequest.safeParse({...request, x: NaN}).success).toBe(false);
});
