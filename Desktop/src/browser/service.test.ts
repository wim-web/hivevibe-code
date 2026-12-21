import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { compileRules, effectiveRules, resolveCommand } from "../keys/config";
import type { BrowserEvent, BrowserResponse } from "./contract";
import type { BrowserServiceOptions } from "./service";

const electron = {
  openExternal: vi.fn(async (_url: string) => {}),
  partitionNames: [] as string[],
  views: [] as View[],
  windows: [] as Window[],
};

class Partition extends EventEmitter {
  request = vi.fn();
  check = vi.fn();
  device = vi.fn();
  display = vi.fn();
  setPermissionRequestHandler = (handler: Function) => this.request(handler);
  setPermissionCheckHandler = (handler: Function) => this.check(handler);
  setDevicePermissionHandler = (handler: Function) => this.device(handler);
  setDisplayMediaRequestHandler = (handler: Function) => this.display(handler);
  clearStorageData = vi.fn(async (_filters?: unknown) => {});
  clearCache = vi.fn(async () => {});
}

class Content extends EventEmitter {
  constructor(readonly session: Partition) { super(); }
  navigationHistory = {
    canGoBack: vi.fn(() => false), canGoForward: vi.fn(() => false),
    goBack: vi.fn(), goForward: vi.fn(),
  };
  setWindowOpenHandler = vi.fn();
  loadURL = vi.fn(async (_url: string) => {});
  setZoomFactor = vi.fn();
  capturePage = vi.fn(async () => ({
    getSize: () => ({ width: 600, height: 320 }), isEmpty: () => false, toDataURL: () => "data:image/png;base64,dGVzdA==",
  }));
  findInPage = vi.fn(() => 99);
  stopFindInPage = vi.fn();
  reload = vi.fn();
  reloadIgnoringCache = vi.fn();
  stop = vi.fn();
  focus = vi.fn();
  isLoadingMainFrame = () => false;
  destroyed = false;
  isDestroyed = () => this.destroyed;
  close = vi.fn(() => { this.destroyed = true; });
}

class View {
  contents: Content;
  constructor(readonly options: { webPreferences: { session: Partition } }) {
    electron.views.push(this);
    this.contents = new Content(options.webPreferences.session);
  }
  get webContents() { return this.contents; }
  setVisible = vi.fn();
  setBorderRadius = vi.fn();
  setBounds = vi.fn();
}

class Window extends EventEmitter {
  webContents: Content;
  destroyed = false;
  visible = false;
  readonly parent?: Window;
  constructor(options?: { parent?: Window; webPreferences: { session: Partition } }) {
    super();
    this.parent = options?.parent;
    electron.windows.push(this);
    this.webContents = new Content(options?.webPreferences.session ?? new Partition());
  }
  private views = new Set<View>();
  contentView = {
    addChildView: vi.fn((view: View) => this.views.add(view)),
    removeChildView: vi.fn((view: View) => this.views.delete(view)),
  };
  getContentBounds = () => ({ x: 100, y: 100, width: 1000, height: 700 });
  isDestroyed = () => this.destroyed;
  destroy = () => { this.destroyed = true; this.visible = false; };
  loadURL = vi.fn(async (_url: string) => {});
  isVisible = () => this.visible;
  showInactive = () => { this.visible = true; };
  hide = () => { this.visible = false; };
  getParentWindow = () => this.parent ?? null;
}

vi.doMock("electron", () => ({
  BrowserWindow: Window, WebContentsView: View, shell: { openExternal: electron.openExternal },
  session: { fromPartition: (name: string) => {
    electron.partitionNames.push(name);
    return new Partition();
  } },
  Menu: { buildFromTemplate: () => ({ popup: vi.fn() }) },
}));

beforeEach(() => {
  electron.views.length = 0;
  electron.windows.length = 0;
  electron.partitionNames.length = 0;
  electron.openExternal.mockClear();
});

function state(result: BrowserResponse) {
  if (result.type !== "state") throw new Error("Expected browser state");
  return result.state;
}

async function fixture(resolveShortcut?: BrowserServiceOptions["resolveShortcut"]) {
  const { BrowserService } = await import("./service");
  const window = new Window();
  const events: BrowserEvent[] = [];
  const scanner = {
    list: vi.fn(async (threadID: string) => threadID === "thread" ? [
      { id: "3:5000", threadID, pid: 3, port: 5000, owner: "terminal" as const },
    ] : []),
    stop: vi.fn(async (_threadID: string, _key: string) => {}),
  };
  const main = { window: window as unknown as BrowserWindow, threadIDs: ["thread"] };
  let windows = [main];
  const received: { event: BrowserEvent; window?: BrowserWindow }[] = [];
  const service = new BrowserService({
    windows: () => windows.map(entry => ({ ...entry })), runningShells: () => [],
    emit: (event, target) => { events.push(event); received.push({ event, window: target }); }, scanner, resolveShortcut,
  });
  const opened = state(await service.handle({ type: "ensureTab", threadID: "thread" }));
  function arrange(...next: typeof windows) { windows = next; service.refresh(); }
  return {
    service, window, main, events, received, scanner, arrange, tabID: opened.selectedTabID!, view: electron.views[0]!,
    showThread(threadID: string) { arrange({ ...main, threadIDs: [threadID] }); },
  };
}

describe("BrowserService", () => {
  it("matches the persisted preview Find shortcut in the guest and preserves input during IME", async () => {
    const rules = compileRules(effectiveRules([{ command: "preview.find", key: "mod+e", when: "previewFocus" }]));
    const { service, events, tabID, view } = await fixture((input, context) => resolveCommand(input, context, rules));
    const press = (key: string, isComposing = false) => {
      const event = { preventDefault: vi.fn() };
      view.webContents.emit("before-input-event", event, {
        type: "keyDown", key, meta: process.platform === "darwin", control: process.platform !== "darwin",
        alt: false, shift: false, isComposing,
      });
      return event.preventDefault;
    };
    expect(press("f")).not.toHaveBeenCalled();
    expect(press("e", true)).not.toHaveBeenCalled();
    expect(press("e")).toHaveBeenCalledOnce();
    expect(events.filter(({ type }) => type === "focusFind")).toEqual([{ type: "focusFind", threadID: "thread", tabID }]);
    service.dispose();
  });

  it("removes the native view while a menu covers it and drops stale frames", async () => {
    const { service, view, tabID, window, showThread } = await fixture();
    const request = { type: "bounds", threadID: "thread", tabID, surface: "panel" };
    const visible = { ...request, bounds: { x: 90, y: 90, width: 600, height: 320 } };
    const covered = { ...request, bounds: null, covered: true };
    await service.handle({ type: "navigate", threadID: "thread", tabID, address: "localhost:5000" });
    await service.handle(visible);
    expect(await service.handle(covered)).toMatchObject({ type: "underlay" });
    expect(window.contentView.removeChildView).toHaveBeenCalledWith(view);
    expect(await service.handle(covered)).toEqual({ type: "ok" });
    expect(view.webContents.capturePage).toHaveBeenCalledOnce();
    await service.handle(visible);
    const pending = service.handle(covered);
    showThread("other");
    expect(await pending).toEqual({ type: "ok" });
    await expect(service.handle(covered)).rejects.toThrow("The browser thread is not open");
    expect(view.webContents.capturePage).toHaveBeenCalledTimes(2);
    service.dispose();
  });

  it("uses one ephemeral session per thread and profile and denies guest capabilities", async () => {
    const { service, view, tabID, window, showThread } = await fixture();
    const content = view.webContents;
    expect(view.options.webPreferences).toMatchObject({
      sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false, webSecurity: true, allowRunningInsecureContent: false, webviewTag: false,
    });
    expect(view.options.webPreferences).not.toHaveProperty("preload");
    expect(content.setWindowOpenHandler.mock.calls[0]?.[0]()).toEqual({ action: "deny" });
    expect(content.session.check.mock.calls[0]?.[0]()).toBe(false);
    expect(content.session.device.mock.calls[0]?.[0]()).toBe(false);
    const reply = vi.fn();
    content.session.request.mock.calls[0]?.[0](null, "media", reply);
    expect(reply).toHaveBeenCalledWith(false);
    const preventDefault = vi.fn();
    content.session.emit("will-download", { preventDefault });
    content.emit("will-frame-navigate", { isMainFrame: false, url: "file:///tmp/page", preventDefault });
    content.emit("will-redirect", { isMainFrame: true, url: "mailto:owner@example.test", preventDefault });
    content.emit("will-attach-webview", { preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(4);

    const navigate = (address: string) => service.handle({ type: "navigate", threadID: "thread", tabID, address });
    await navigate("javascript:alert(1)");
    expect(content.loadURL).not.toHaveBeenCalled();
    await navigate("localhost:5000");
    expect(content.loadURL).toHaveBeenCalledWith("http://localhost:5000/");
    await service.handle({ type: "bounds", threadID: "thread", tabID, surface: "panel", bounds: { x: 900, y: 650, width: 160, height: 150 } });
    expect(window.contentView.addChildView).toHaveBeenCalledWith(view);
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: 900, y: 650, width: 100, height: 50 });

    await service.handle({ type: "newTab", threadID: "thread", profile: "standard" });
    await service.handle({ type: "newTab", threadID: "thread", profile: "alternate" });
    expect(electron.views[1]?.webContents.session).toBe(content.session);
    expect(electron.views[2]?.webContents.session).not.toBe(content.session);
    expect(window.contentView.removeChildView).toHaveBeenCalledWith(view);
    showThread("other");
    await service.handle({ type: "ensureTab", threadID: "other" });
    expect(electron.views[3]?.webContents.session).not.toBe(content.session);
    expect(electron.partitionNames).toHaveLength(3);
    expect(electron.partitionNames.every(name => !name.startsWith("persist:"))).toBe(true);
    await expect(navigate("localhost:5000")).rejects.toThrow("not open");

    service.dispose();
    expect(electron.views.every(item => item.webContents.destroyed)).toBe(true);
  });

  it("retries a failed load, scopes find results, and retains zoom when the tab moves", async () => {
    const { service, events, view, window, tabID } = await fixture();
    const controls = { threadID: "thread", tabID };
    const contents = view.webContents;
    const action = (name: string) => service.handle({ type: "action", ...controls, action: name });
    const status = async () => state(await service.handle({ type: "state", threadID: "thread" })).tabs[0]!;
    const url = "http://localhost:5000/";
    await service.handle({ type: "navigate", ...controls, address: url });
    contents.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", url, true);
    expect((await status()).error).toBe("Connection refused");
    await action("reload");
    expect(contents.loadURL).toHaveBeenCalledTimes(2);
    await action("reload");
    expect(contents.stop).toHaveBeenCalledOnce();
    await action("reload");
    expect(contents.loadURL).toHaveBeenCalledTimes(3);
    contents.emit("did-stop-loading");
    await action("zoomIn");
    expect(contents.setZoomFactor).toHaveBeenCalledWith(1.1);
    await action("openFind");
    expect(events).toContainEqual({ type: "focusFind", ...controls });
    await service.handle({ type: "find", ...controls, query: "something", direction: "start" });
    contents.emit("found-in-page", {}, { requestId: 98, finalUpdate: true, matches: 100, activeMatchOrdinal: 10 });
    expect((await status()).find?.searching).toBe(true);
    contents.emit("found-in-page", {}, { requestId: 99, finalUpdate: true, matches: 3, activeMatchOrdinal: 1 });
    expect((await status()).find).toMatchObject({ query: "something", matches: 3, active: 1, searching: false });
    await action("closeFind");
    expect((await status()).find).toBeUndefined();

    await action("mini");
    const bounds = { x: 10, y: 10, width: 320, height: 200 };
    await service.handle({ type: "bounds", ...controls, surface: "mini", bounds });
    expect(view.setBounds).toHaveBeenLastCalledWith(bounds);
    expect(view.setBorderRadius).toHaveBeenLastCalledWith(12);
    const handle = { type: "miniControls", threadID: "thread", tabID };
    contents.emit("before-mouse-event", {}, { type: "mouseMove", x: 80, y: 4 });
    expect(events).not.toContainEqual(handle);
    contents.emit("before-mouse-event", {}, { type: "mouseMove", x: 310, y: 12 });
    expect(events).toContainEqual(handle);
    expect(window.contentView.addChildView).toHaveBeenCalledWith(view);
    await action("floating");
    const floating = electron.windows[1]!;
    expect(floating.contentView.addChildView).toHaveBeenCalledWith(view);
    expect(floating.loadURL.mock.calls[0]?.[0]).toMatch(/^data:text\/html/);
    expect((await status()).zoom).toBe(110);
    const navigation = { isMainFrame: true, url: "https://hvc.invalid/action?value=dock", preventDefault: vi.fn() };
    floating.webContents.emit("will-frame-navigate", navigation);
    expect(navigation.preventDefault).toHaveBeenCalled();
    expect(events).toContainEqual({ type: "showPanel", threadID: "thread" });
    expect((await status()).surface).toBe("panel");
    expect(floating.isDestroyed()).toBe(true);
    expect(electron.views).toHaveLength(1);
    service.dispose();
  });

  it("validates server identity, previews the loopback URL, and clears stale thread views", async () => {
    const { service, scanner, window, tabID, view, showThread } = await fixture();
    await expect(service.handle({ type: "openServer", threadID: "thread", serverID: "3:5001", external: false }))
      .rejects.toThrow("no longer running");
    await service.handle({ type: "openServer", threadID: "thread", serverID: "3:5000", external: true });
    expect(electron.openExternal).toHaveBeenCalledWith("http://localhost:5000/");
    const opened = state(await service.handle({ type: "openServer", threadID: "thread", serverID: "3:5000", external: false }));
    expect(opened.tabs.at(-1)?.address).toBe("http://localhost:5000/");
    expect(opened.selectedTabID).not.toBe(tabID);
    await service.handle({ type: "stopServer", threadID: "thread", serverID: "3:5000" });
    expect(scanner.stop).toHaveBeenCalledWith("thread", "3:5000");
    await service.handle({
      type: "bounds", threadID: "thread", tabID: opened.selectedTabID, surface: "panel",
      bounds: { x: 5, y: 7, width: 280, height: 370 },
    });
    showThread("other");
    expect(window.contentView.removeChildView).toHaveBeenCalledWith(electron.views[1]);
    service.forgetThread("thread");
    expect(view.webContents.destroyed).toBe(true);
    expect(view.webContents.session.clearStorageData).toHaveBeenCalled();
    service.dispose();
  });

  it("shows a tab in the last focused window that has room for it", async () => {
    const { service, view, window, main, received, arrange, tabID } = await fixture();
    const second = new Window();
    const other = { window: second as unknown as BrowserWindow, threadIDs: ["thread"] };
    const controls = { threadID: "thread", tabID };
    const bounds = { x: 10, y: 10, width: 320, height: 200 };
    const place = (entry: typeof main, value: typeof bounds | null, covered?: boolean) =>
      service.handle({ type: "bounds", ...controls, surface: "panel", bounds: value, ...(covered && { covered }) }, entry.window);
    await service.handle({ type: "navigate", ...controls, address: "localhost:5000" });
    await place(main, bounds);
    arrange(other, main);
    expect(second.contentView.addChildView).not.toHaveBeenCalled();
    await place(other, { ...bounds, x: 40 });
    expect(window.contentView.removeChildView).toHaveBeenCalledWith(view);
    expect(second.contentView.addChildView).toHaveBeenCalledWith(view);
    expect(view.setBounds).toHaveBeenLastCalledWith({ ...bounds, x: 40 });

    // A menu hides the tab for a moment. It must not jump to the other window meanwhile.
    expect(await place(other, null, true)).toMatchObject({ type: "underlay" });
    expect(window.contentView.addChildView).toHaveBeenCalledOnce();
    await place(other, bounds);
    arrange(main, other);
    expect(window.contentView.addChildView).toHaveBeenCalledTimes(2);
    await service.handle({ type: "action", ...controls, action: "openFind" }, other.window);
    expect(received.at(-2)).toEqual({ event: { type: "focusFind", ...controls }, window: other.window });
    expect(received.at(-1)).toMatchObject({ event: { type: "state" }, window: undefined });

    arrange({ ...main, threadIDs: ["other"] }, other);
    expect(second.contentView.addChildView).toHaveBeenCalledTimes(3);
    await expect(service.handle({ type: "state", threadID: "thread" }, main.window)).rejects.toThrow("not open");
    service.dispose();
  });

  it("serves every thread of a split window and shows only the tab whose panel is open", async () => {
    const { service, view, window, main, arrange, tabID } = await fixture();
    const bounds = { x: 10, y: 10, width: 320, height: 200 };
    const place = (threadID: string, id: string, value: typeof bounds | null) =>
      service.handle({ type: "bounds", threadID, tabID: id, surface: "panel", bounds: value }, main.window);
    await service.handle({ type: "navigate", threadID: "thread", tabID, address: "localhost:5000" });
    await place("thread", tabID, bounds);
    arrange({ ...main, threadIDs: ["thread", "beside"] });
    expect(window.contentView.removeChildView).not.toHaveBeenCalled();
    const other = state(await service.handle({ type: "ensureTab", threadID: "beside" })).selectedTabID!;
    await service.handle({ type: "navigate", threadID: "beside", tabID: other, address: "localhost:5000" });

    // The right panel follows the active pane.
    await place("thread", tabID, null);
    await place("beside", other, bounds);
    expect(window.contentView.removeChildView).toHaveBeenCalledExactlyOnceWith(view);
    expect(window.contentView.addChildView).toHaveBeenLastCalledWith(electron.views[1]);
    expect(state(await service.handle({ type: "state", threadID: "thread" })).tabs).toHaveLength(1);
    service.dispose();
  });

  it("returns a floating tab to the panel when the window it left closes", async () => {
    const { service, main, received, arrange, tabID } = await fixture();
    const second = new Window();
    const other = { window: second as unknown as BrowserWindow, threadIDs: ["thread"] };
    arrange(other, main);
    await service.handle({ type: "action", threadID: "thread", tabID, action: "floating" }, other.window);
    const floating = electron.windows.at(-1)!;
    expect(floating.getParentWindow()).toBe(second);
    service.releaseWindow(main.window);
    expect(floating.isDestroyed()).toBe(false);
    service.releaseWindow(other.window);
    expect(floating.isDestroyed()).toBe(true);
    expect(received.at(-1)).toMatchObject({ event: { type: "state", state: { tabs: [{ id: tabID, surface: "panel" }] } } });
    service.dispose();
  });

  it("keeps an unfinished search template for editing and rejects credentials", async () => {
    const { service, view, tabID } = await fixture();
    const settings = { engine: "Custom", customURL: "  https://example.test/?q= " };
    await expect(service.handle({ type: "setSearchSettings", settings })).resolves.toEqual({
      type: "searchSettings", settings: { engine: "Custom", customURL: "https://example.test/?q=" },
    });
    await expect(service.handle({ type: "setSearchSettings", settings: { ...settings, customURL: "https://a:b@host.test/?q=%s" } }))
      .rejects.toThrow("username and password");
    await service.handle({ type: "navigate", threadID: "thread", tabID, address: "fixture query" });
    expect(view.webContents.loadURL).toHaveBeenLastCalledWith("https://duckduckgo.com/?q=fixture%20query");
    await service.handle({ type: "setSearchSettings", settings: { engine: "Google", customURL: "" } });
    await service.handle({ type: "navigate", threadID: "thread", tabID, address: "different query" });
    expect(view.webContents.loadURL).toHaveBeenLastCalledWith("https://www.google.com/search?q=different%20query");
    service.dispose();
  });
});
