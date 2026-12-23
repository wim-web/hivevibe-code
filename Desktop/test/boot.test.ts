import type { MenuItemConstructorOptions } from "electron";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Desktop, Notifications, Startup } from "../src/bridge";
import { search, type Choices } from "../src/capture/model";
import { applyChanges } from "../src/changes";
import type { Snapshot, Workspace } from "../src/domain";
import { selected } from "../src/domain";
import type { HostOptions } from "../src/main/host";
import { appURL } from "../src/main/origin";
import type { WindowView } from "../src/main/state";
import type { WorkspaceStore } from "../src/workspace/store";

const root = "/fixture/workspace";
const initial: Snapshot = {
  revision: 0,
  threads: {},
  workspace: { projects: [], model: { provider: "local", model: "fixture", endpoint: "", contextWindow: 8192 } },
};

class WebContents extends EventEmitter {
  readonly mainFrame = {};
  readonly send = vi.fn();
  url = appURL;
  getURL = () => this.url;
  startDrag = vi.fn();
  setWindowOpenHandler = vi.fn();
}

class Window extends EventEmitter {
  id = 0;
  readonly webContents = new WebContents();
  readonly loadURL = vi.fn(async (url: string) => { this.webContents.url = url; });
  readonly setVisibleOnAllWorkspaces = vi.fn();
  readonly setAlwaysOnTop = vi.fn();
  readonly setBounds = vi.fn();
  readonly hide = vi.fn();
  readonly showInactive = vi.fn();
  getContentBounds = () => ({ x: -1440, y: 0, width: 1440, height: 900 });
  readonly show = vi.fn();
  private destroyed = false;
  readonly destroy = vi.fn(() => { this.destroyed = true; this.emit("closed"); });
  isDestroyed = () => this.destroyed;
  getNormalBounds = () => ({ x: 100, y: 50, width: 1380, height: 900 });
  close() { this.emit("close", { preventDefault() {} }); }
}

type Sender = { sender: WebContents; senderFrame: object | null };
type Handler = (sender: Sender, payload?: unknown) => unknown;

beforeEach(() => vi.resetModules());
afterEach(() => vi.unstubAllGlobals());

async function boot({ project, custom = true, workspace = initial.workspace }: { project?: string; custom?: boolean; workspace?: Workspace } = {}) {
  vi.stubGlobal("process", Object.assign(Object.create(process), { resourcesPath: "/fixture/resources" }));
  const windows: Window[] = [];
  const createWindow = vi.fn((_options: { x?: number; y?: number; width: number; height: number }) => {
    windows.push(new Window());
    windows.at(-1)!.id = windows.length;
    return windows.at(-1)!;
  });
  const buildFromTemplate = vi.fn((_template: MenuItemConstructorOptions[]) => ({}));
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true, setName: vi.fn(), setPath: vi.fn(), getName: () => "Fixture", getFileIcon: vi.fn(),
    getPath: (name: string) => name === "exe" ? "/Applications/Fixture.app/Contents/MacOS/Fixture" : "/fixture",
    getLocale: () => "en-US", getVersion: () => "1.0.0", whenReady: async () => {},
    requestSingleInstanceLock: vi.fn(() => true), quit: vi.fn(), exit: vi.fn(),
  });
  const handlers = new Map<string, Handler>();
  const ipcMain = Object.assign(new EventEmitter(), {
    handle: (channel: string, handler: Handler) => handlers.set(channel, handler),
  });
  const releasePreview = vi.fn();
  const clipboard = { writeText: vi.fn(), write: vi.fn() };
  class ClipboardItem { constructor(readonly items: Record<string, Blob | string>) {} }
  const register = vi.fn((_key: string, _callback: () => void) => true);
  const display = { id: 541, bounds: windowBounds(), scaleFactor: 2, workArea: windowBounds() };
  function windowBounds() { return { x: -1440, y: 0, width: 1440, height: 900 }; }
  const crop = vi.fn(() => ({
    toPNG: () => new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    getSize: () => ({ width: 320, height: 200 }), resize: () => ({ toDataURL: () => "data:image/png;base64,image" }),
  }));
  const getSources = vi.fn(async () => [{ display_id: "541",
    thumbnail: { crop, isEmpty: () => false, getSize: () => ({ width: 2880, height: 1800 }) } }]);
  const screenAccess = vi.fn(() => "granted");
  const openExternal = vi.fn(async (_url: string) => {});
  const createThumbnailFromPath = vi.fn(async (_path: string) => ({ isEmpty: () => false, toDataURL: () => "data:image/png;base64,app" }));
  vi.doMock("electron", () => ({
    shell: { openExternal }, nativeImage: { createThumbnailFromPath },
    globalShortcut: { register, unregister: vi.fn() },
    desktopCapturer: { getSources }, systemPreferences: { getMediaAccessStatus: screenAccess },
    dialog: { showMessageBox: vi.fn() },
    app, ipcMain, clipboard, ClipboardItem, BrowserWindow: class { constructor(options: Parameters<typeof createWindow>[0]) { return createWindow(options); } },
    Menu: { buildFromTemplate, setApplicationMenu: vi.fn() },
    screen: { getDisplayMatching: () => ({ workArea: { x: 0, y: 25, width: 1512, height: 920 } }),
      getCursorScreenPoint: () => ({ x: -30, y: 50 }), getDisplayNearestPoint: () => display, getAllDisplays: () => [display] },
    protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
    session: { defaultSession: Object.assign(new EventEmitter(), {
      setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(),
    }) },
  }));
  vi.doMock("../src/main/launch", () => ({
    launchOptions: () => ({ root, project, custom }), loginEnvironment: async () => ({}),
  }));
  vi.doMock("../src/main/origin", async importOriginal => ({
    ...await importOriginal<typeof import("../src/main/origin")>(),
    Previews: class { create = (html: string) => "hvc-frame://frame/" + html; release = releasePreview; },
  }));
  const browser = { refresh: vi.fn(), releaseWindow: vi.fn(), dispose: vi.fn(), forgetThread: vi.fn() };
  vi.doMock("../src/browser/service", () => ({ BrowserService: class { constructor() { return browser; } } }));
  vi.doMock("../src/details/editorsHost", () => ({ installedEditors: async () => [] }));
  const keyringVault = vi.fn((service: string, packaged: boolean) => ({service, packaged}));
  vi.doMock("../src/providers/credentials", () => ({ keychainService: "fixture", keyringVault }));
  vi.doMock("../src/tasks/linked", () => ({ pairEnvironmentFromStdin: vi.fn() }));
  const loadStore = vi.fn(() => workspace);
  vi.doMock("../src/workspace/store", () => ({
    WorkspaceStore: class { root = "/"; load = loadStore; save = vi.fn(); close = vi.fn(); },
    WorkspaceStoreError: class extends Error {},
  }));

  const { WorkspaceState } = await import("../src/main/state");
  let state: InstanceType<typeof WorkspaceState> | undefined;
  let options: HostOptions | undefined;
  const dispose = vi.fn(async () => {});
  const closeView = vi.fn((view: WindowView) => state!.closeView(view));
  const releaseEditors = vi.fn();
  vi.doMock("../src/main/host", () => ({
    createHost: (store: WorkspaceStore, data: Workspace, hostOptions: HostOptions) => {
      options = hostOptions;
      state = new WorkspaceState(store, data);
      state.subscribe(() => hostOptions.emit("changes", { from: 0, revision: 0 }));
      return {
        state, start: vi.fn(), dispose, keys: { reload: vi.fn() }, settings: {}, turns: { releaseEditors }, receiveLink: vi.fn(),
        openWindow: () => state!.openView(), closeWindow: closeView,
        api: { workspace: async ({ threadID }: { threadID: string }) => state!.edit(data => {
          const project = data.projects.find(p => p.conversations.some(t => t.id === threadID))!;
          data.selectedProject = project.id;
          project.selectedConversation = threadID;
        }) },
      };
    },
  }));
  const addFolder = vi.fn((_state: unknown, path: string) => {
    if (path === "/missing") throw new Error("Choose an existing folder.");
  });
  vi.doMock("../src/main/projects", () => ({ addFolder }));

  await import("../src/main/index");
  await vi.waitFor(() => expect(windows[0]?.loadURL).toHaveBeenCalledWith(appURL));
  const senderOf = (window: Window): Sender => ({ sender: window.webContents, senderFrame: window.webContents.mainFrame });
  const window = windows[0]!;
  const sender = senderOf(window);
  const invoke = (channel: string, payload?: unknown, target = window) => handlers.get("hvc:" + channel)!(senderOf(target), payload);
  function events<K extends keyof Notifications>(channel: K, target = window) {
    return target.webContents.send.mock.calls.filter(([name]) => name === `hvc:${channel}`)
      .map(([, data]) => data as Notifications[K]);
  }
  return {
    app, addFolder, browser, closeView, createWindow, dispose, invoke, ipcMain, releasePreview, releaseEditors, sender, clipboard, window, windows,
    loadStore, keyringVault, events,
    register, crop, getSources, senderOf, screenAccess, openExternal,
    publish: (patch: Partial<Omit<Snapshot, "revision">>) => state!.publish(patch),
    copy: (...args: Parameters<HostOptions["copy"]>) => options!.copy(...args),
    emit: (...args: Parameters<HostOptions["emit"]>) => options!.emit(...args),
    async load(event = sender) { return await handlers.get("hvc:load")!(event) as Startup; },
    ready: (target = window) => ipcMain.emit("hvc:ready", senderOf(target)),
    finishClose: (target: Window, ok: boolean) => ipcMain.emit("hvc:finish-close", senderOf(target), ok),
    /** Chooses File → New Window and loads its page. */
    async openWindow() {
      const file = buildFromTemplate.mock.calls.at(-1)![0].find(({ label }) => label === "File")!.submenu as MenuItemConstructorOptions[];
      const count = windows.length;
      file.find(({ label }) => label === "New Window")!.click!({} as never, undefined, {} as never);
      if (windows.length === count) return;
      const opened = windows.at(-1)!;
      const startup = await invoke("load", undefined, opened) as Startup;
      ipcMain.emit("hvc:ready", senderOf(opened));
      opened.emit("focus");
      return { window: opened, startup };
    },
  };
}

test("selects packaged Keychain access for separate workspace and linked environment credentials", async () => {
  const app = await boot();
  await app.load();
  expect(app.keyringVault).toHaveBeenCalledWith("com.hivevibe.code.linked-environment", true);
  expect(app.keyringVault).toHaveBeenCalledWith(expect.stringMatching(/^fixture\.[0-9a-f]{64}$/), true);
});

test("catches up the renderer with changes published between load and readiness", async () => {
  const app = await boot();
  const startup = await app.load();
  if (startup.status !== "ready") throw new Error(startup.message);

  app.publish({ error: "Changed before the renderer was ready" });
  expect(app.events("changes")).toEqual([]);
  app.ready();
  app.publish({ error: "Changed after the renderer was ready" });

  const [beforeReady, afterReady] = app.events("changes");
  expect(beforeReady).toBeDefined();
  expect(afterReady).toBeDefined();
  const caughtUp = applyChanges(startup.snapshot, beforeReady!);
  expect(caughtUp).toMatchObject({ revision: 1, error: "Changed before the renderer was ready" });
  expect(applyChanges(caughtUp!, afterReady!)).toMatchObject({ revision: 2, error: "Changed after the renderer was ready" });
});

test("ignores notifications from a frame that has gone away and rejects its commands", async () => {
  const app = await boot();
  await app.load();
  app.publish({ error: "Pending renderer update" });
  const stale = { ...app.sender, senderFrame: null };

  expect(() => app.ipcMain.emit("hvc:ready", stale)).not.toThrow();
  expect(() => app.ipcMain.emit("hvc:release-preview", stale, "hvc-frame://frame/old")).not.toThrow();
  expect(() => app.ipcMain.emit("hvc:finish-close", stale, true)).not.toThrow();
  expect(app.events("changes")).toEqual([]);
  expect(app.releasePreview).not.toHaveBeenCalled();
  expect(app.dispose).not.toHaveBeenCalled();
  await expect(app.load(stale)).rejects.toThrow("This page cannot issue desktop commands.");
});

test("opens the workspace and reports an unavailable launch project", async () => {
  const app = await boot({ project: "/missing" });
  const startup = await app.load();

  expect(app.addFolder).toHaveBeenCalledWith(expect.anything(), "/missing");
  expect(startup).toMatchObject({ status: "ready", snapshot: { error: "Choose an existing folder." } });
  expect(app.dispose).not.toHaveBeenCalled();
});

test("opens the new profile once without importing another workspace", async () => {
  const app = await boot({custom: false});
  const results = await Promise.all([app.load(), app.load()]);
  expect(app.app.setName).toHaveBeenCalledWith("HiveVibe Code Preview");
  expect(app.app.setPath).toHaveBeenCalledWith("userData", "/fixture/HiveVibe Code Preview");
  for (const result of results) expect(result).toMatchObject({status: "ready", name: "HiveVibe Code Preview"});
  expect(app.loadStore).toHaveBeenCalledTimes(1);
  expect(app.keyringVault).toHaveBeenCalledWith("fixture", true);
});

test("routes a second launch project to the running workspace only when the roots match", async () => {
  const app = await boot();
  await app.load();
  app.ready();

  app.app.emit("second-instance", {}, [], "/fixture", { root: "/fixture/different", project: "/different-project" });
  app.app.emit("second-instance", {}, [], "/fixture", { root, project: "/fixture/project" });

  expect(app.addFolder).toHaveBeenCalledExactlyOnceWith(expect.anything(), "/fixture/project");
});

test("preload requires active user input to follow a file link or start a capture", async () => {
  const invoke = vi.fn(async (_channel: string, _payload: unknown) => ({ kind: "ok" }));
  const expose = vi.fn<(_key: string, _bridge: Desktop) => void>();
  vi.doMock("electron", () => ({ contextBridge: { exposeInMainWorld: expose }, ipcRenderer: { invoke }, webUtils: {} }));
  vi.stubGlobal("process", Object.assign(Object.create(process), { isMainFrame: true }));
  const userActivation = { isActive: false };
  vi.stubGlobal("navigator", { userActivation });
  vi.stubGlobal("window", new EventTarget());

  await import("../src/preload");
  expect(expose).toHaveBeenCalledExactlyOnceWith("hvc", expect.anything());
  const bridge = expose.mock.calls[0]![1];
  const request = { action: "followLink", threadID: "fixture", path: "/fixture/document.txt", external: true } as const;

  await expect(bridge.files(request)).rejects.toThrow("Click a file link to open it.");
  await expect(bridge.startCapture()).rejects.toThrow("Click the camera button");
  expect(invoke).not.toHaveBeenCalled();
  const tree = { action: "tree", threadID: "fixture" } as const;
  await bridge.files(tree);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("hvc:files", tree);
  userActivation.isActive = true;
  await expect(bridge.files(request)).resolves.toEqual({ kind: "ok" });
  expect(invoke).toHaveBeenLastCalledWith("hvc:files", request);
  await bridge.startCapture();
  expect(invoke).toHaveBeenLastCalledWith("hvc:capture-start");
});

test("a submitted thread copies a plain link and the native thread reference in the same clipboard write", async () => {
  const app = await boot();
  await app.load();
  const link = { workspace: "c".repeat(64), projectID: crypto.randomUUID(), threadID: crypto.randomUUID() };
  const text = "hvc-preview://thread/v1/" + link.workspace + "/" + link.projectID + "/" + link.threadID;
  await app.copy(text, { link, title: "スレッドの名前" });
  const data = app.clipboard.write.mock.calls[0]![0][0].items;
  expect(data["text/plain"]).toBe(text);
  const item: Blob = data['electron application/osclipboard;format="dev.hivevibe.code.thread-reference.v2"'];
  expect(JSON.parse(await item.text())).toEqual({ link, title: "スレッドの名前" });
  await app.copy("plain");
  expect(app.clipboard.writeText).toHaveBeenCalledWith("plain");
  expect(app.clipboard.write).toHaveBeenCalledTimes(1);
});

function twoThreads() {
  const conversation = (title: string) => ({ id: crypto.randomUUID(), title, archived: false });
  const [one, two] = [conversation("One"), conversation("Two")];
  const project = (title: string, thread: typeof one) =>
    ({ id: crypto.randomUUID(), title, path: "/" + title, conversations: [thread], selectedConversation: thread.id });
  const projects = [project("first", one), project("second", two)];
  return { one, two, workspace: { ...initial.workspace, projects, selectedProject: projects[0]!.id } satisfies Workspace };
}

function shown(startup: Startup, updates: Notifications["changes"][]) {
  if (startup.status !== "ready") throw new Error(startup.message);
  const snapshot = updates.reduce<Snapshot | undefined>((current, update) => current && applyChanges(current, update), startup.snapshot);
  return snapshot && selected(snapshot.workspace).thread?.id;
}

test("a new window opens beside the first and selects threads on its own", async () => {
  const { one, two, workspace } = twoThreads();
  const app = await boot({ workspace });
  expect(await app.openWindow()).toBeUndefined();
  const first = await app.load();
  app.ready();
  const second = (await app.openWindow())!;
  expect(app.createWindow).toHaveBeenCalledTimes(2);
  expect(app.createWindow.mock.calls[1]![0]).toMatchObject({ x: 124, y: 74, width: 1380, height: 871 });
  expect(app.loadStore).toHaveBeenCalledOnce();
  expect(shown(second.startup, [])).toBe(one.id);

  await app.invoke("workspace", { threadID: two.id }, second.window);
  expect(shown(second.startup, app.events("changes", second.window))).toBe(two.id);
  expect(shown(first, app.events("changes"))).toBe(one.id);
  app.window.emit("focus");
  await app.invoke("workspace", { threadID: two.id });
  await app.invoke("workspace", { threadID: one.id }, second.window);
  expect(shown(first, app.events("changes"))).toBe(two.id);
  expect(shown(second.startup, app.events("changes", second.window))).toBe(one.id);

  app.emit("terminal", { kind: "activity" } as Notifications["terminal"]);
  expect(app.events("terminal")).toHaveLength(1);
  expect(app.events("terminal", second.window)).toHaveLength(1);
  app.emit("link", { type: "state", state: {} });
  expect(app.events("link")).toHaveLength(1);
  expect(app.events("link", second.window)).toHaveLength(0);
});

test("closing one of two windows saves and closes only that one, and closing the last quits", async () => {
  const app = await boot({ workspace: twoThreads().workspace });
  await app.load();
  app.ready();
  const { window } = (await app.openWindow())!;
  const url = await app.invoke("preview", "page", window);
  window.close();
  expect(app.events("menu", window)).toEqual(["shutdown"]);
  expect(app.events("menu")).toEqual([]);
  app.finishClose(window, false);
  expect(window.destroy).not.toHaveBeenCalled();
  window.close();
  app.finishClose(window, true);
  expect(window.destroy).toHaveBeenCalledOnce();
  expect(app.browser.releaseWindow).toHaveBeenCalledExactlyOnceWith(window);
  expect(app.closeView).toHaveBeenCalledOnce();
  expect(app.releasePreview).toHaveBeenCalledExactlyOnceWith(url);
  expect(app.dispose).not.toHaveBeenCalled();

  app.window.close();
  app.finishClose(app.window, true);
  await vi.waitFor(() => expect(app.app.quit).toHaveBeenCalledOnce());
  expect(app.dispose).toHaveBeenCalledOnce();
  expect(app.window.destroy).toHaveBeenCalledOnce();
});

test("quitting waits until every window has saved, and one failure keeps them all open", async () => {
  const app = await boot({ workspace: twoThreads().workspace });
  await app.load();
  app.ready();
  const { window } = (await app.openWindow())!;
  const quit = () => app.app.emit("before-quit", { preventDefault() {} });
  quit();
  expect(app.events("menu")).toEqual(["shutdown"]);
  expect(app.events("menu", window)).toEqual(["shutdown"]);
  app.finishClose(window, false);
  // This answer belongs to the cancelled quit and must not close its window.
  app.finishClose(app.window, true);
  expect(app.window.destroy).not.toHaveBeenCalled();
  expect(window.destroy).not.toHaveBeenCalled();

  quit();
  app.finishClose(app.window, true);
  expect(app.dispose).not.toHaveBeenCalled();
  app.finishClose(window, true);
  await vi.waitFor(() => expect(app.app.quit).toHaveBeenCalledOnce());
  expect(app.dispose).toHaveBeenCalledOnce();
  expect(app.window.destroy).toHaveBeenCalledOnce();
  expect(window.destroy).toHaveBeenCalledOnce();
});

test("captures only on confirmation and routes to the named window even if focus moves", async () => {
  const { two, workspace } = twoThreads();
  const f = await boot({ workspace });
  await f.load();
  f.ready();
  const other = (await f.openWindow())!.window;
  await f.invoke("workspace", { threadID: two.id }, other);
  expect(f.register).toHaveBeenCalledWith("Control+Shift+S", expect.any(Function));
  f.register.mock.calls[0]![1]();
  const overlay = f.windows.at(-1)!;
  expect(overlay.loadURL).toHaveBeenCalledWith(appURL + "#capture");
  expect(() => f.invoke("capture-load")).toThrow();
  await expect(f.load(f.senderOf(overlay))).rejects.toThrow("cannot issue desktop commands");
  const destination = { windowID: other.id, target: { threadID: two.id } };
  expect(f.invoke("capture-load", undefined, overlay)).toMatchObject({
    threads: [{ ...destination, title: "Two", project: "second", shown: true }, { windowID: 1, shown: true }],
  });
  f.window.emit("focus");
  const area = { x: 8, y: 10, width: 160, height: 100 };
  await expect(f.invoke("capture-take", { area: { ...area, x: -1 } }, overlay)).rejects.toThrow();
  expect(f.getSources).not.toHaveBeenCalled();
  await f.invoke("capture-take", { area, destination }, overlay);
  expect(overlay.hide).toHaveBeenCalledBefore(f.getSources);
  expect(f.crop).toHaveBeenCalledWith({ x: 16, y: 20, width: 320, height: 200 });
  expect(f.events("image", other)).toMatchObject([{ target: { threadID: two.id } }]);
  expect(f.events("image")).toHaveLength(0);
  expect(overlay.destroy).toHaveBeenCalledOnce();
});

test("capture only gives the overlay a draggable PNG, never a workspace bridge or a default thread", async () => {
  const f = await boot({ workspace: twoThreads().workspace });
  await f.load();
  f.ready();
  await f.invoke("capture-start");
  const overlay = f.windows.at(-1)!;
  expect(overlay.loadURL).toHaveBeenCalledWith(appURL + "#capture");
  expect(f.getSources).not.toHaveBeenCalled();
  expect(() => f.invoke("capture-start", undefined, overlay)).toThrow("cannot issue desktop commands");
  const area = { x: 10, y: 20, width: 200, height: 90 };
  try {
    expect(await f.invoke("capture-take", { area }, overlay)).toMatchObject({ kind: "image", url: expect.stringContaining("data:image/png") });
    f.ipcMain.emit("hvc:capture-drag", f.sender);
    expect(f.window.webContents.startDrag).not.toHaveBeenCalled();
    f.ipcMain.emit("hvc:capture-drag", f.senderOf(overlay));
    expect(overlay.webContents.startDrag).toHaveBeenCalledWith({ file: expect.stringMatching(/\.png$/), icon: expect.anything() });
    expect(f.events("image")).toHaveLength(0);
    f.ipcMain.emit("hvc:capture-dropped", f.sender, overlay.webContents.startDrag.mock.calls[0]![0].file);
    expect(overlay.destroy).toHaveBeenCalledOnce();
  } finally {
    f.window.close();
    f.finishClose(f.window, true);
  }
});

test("Dock images arriving before workspace readiness ask for a destination", async () => {
  const f = await boot();
  const preventDefault = vi.fn();
  f.app.emit("open-file", { preventDefault }, fileURLToPath(new URL("../../Remote/public/icon-180.png", import.meta.url)));
  expect(preventDefault).toHaveBeenCalledOnce();
  expect(f.events("image")).toHaveLength(0);
  await f.load();
  f.ready();
  await vi.waitFor(() => expect(f.events("image")).toHaveLength(1));
  const image = f.events("image")[0]!;
  expect(image.name).toBe("icon-180.png");
  expect(image.target).toBeUndefined();
  expect(image.bytes[0]).toBe(137);
});

test("offers threads that no window shows, by recent activity, and attaches to one of them", async () => {
  const { one, two, workspace } = twoThreads();
  const thread = (title: string, extra = {}) => ({ id: crypto.randomUUID(), title, archived: false, ...extra });
  const [older, newer] = [thread("Older", { lastActiveAt: 1 }), thread("Newer", { lastActiveAt: 3 })];
  workspace.projects[1]!.conversations = [{ ...two, lastActiveAt: 2 } as typeof two, older, newer, thread("Archived", { archived: true })];
  const f = await boot({ workspace });
  await f.load();
  f.ready();
  f.register.mock.calls[0]![1]();
  const overlay = f.windows.at(-1)!;
  const { threads, starts } = f.invoke("capture-load", undefined, overlay) as Choices;
  expect(threads.map(({ title, shown }) => [title, shown])).toEqual([["One", true], ["Newer", false], ["Two", false], ["Older", false]]);
  expect(threads[0]!.target).toEqual({ threadID: one.id });
  expect(starts.map(({ project }) => project)).toEqual(["first", "No project", "second"]);
  expect(search(threads, "SECOND old").map(({ title }) => title)).toEqual(["Older"]);
  await f.invoke("capture-take", {
    area: { x: 8, y: 8, width: 100, height: 100 }, destination: { windowID: threads[0]!.windowID, target: { threadID: older.id } },
  }, overlay);
  expect(f.events("image")).toMatchObject([{ target: { threadID: older.id } }]);
});

test("a blank draft on screen stands for the new thread of its project instead of a row of its own", async () => {
  const { one, two, workspace } = twoThreads();
  Object.assign(one, { title: "New thread", isDraft: true });
  const f = await boot({ workspace });
  await f.load();
  f.ready();
  f.register.mock.calls[0]![1]();
  const { threads, starts } = f.invoke("capture-load", undefined, f.windows.at(-1)!) as Choices;
  expect(threads.map(({ target }) => target)).toEqual([{ threadID: two.id }]);
  expect(starts.map(({ target }) => target)).toEqual([{ threadID: one.id }, { projectID: null }, { projectID: workspace.projects[1]!.id }]);
});

test.each(["project", "none"])("a capture can go to a new thread (%s), which the window starts", async kind => {
  const { workspace } = twoThreads();
  const f = await boot({ workspace });
  await f.load();
  f.ready();
  f.register.mock.calls[0]![1]();
  const overlay = f.windows.at(-1)!;
  f.invoke("capture-load", undefined, overlay);
  const target = { projectID: kind === "project" ? workspace.projects[1]!.id : null };
  expect(await f.invoke("capture-take", {
    area: { x: 8, y: 8, width: 100, height: 100 }, destination: { windowID: f.window.id, target },
  }, overlay)).toBeUndefined();
  expect(f.events("image")).toMatchObject([{ target }]);
});

test("without screen access the overlay opens System Settings and becomes a card with the draggable app", async () => {
  const f = await boot({ workspace: twoThreads().workspace });
  await f.load();
  f.ready();
  f.screenAccess.mockReturnValue("denied");
  f.register.mock.calls[0]![1]();
  const overlay = f.windows.at(-1)!;
  const area = { x: 8, y: 8, width: 100, height: 100 };
  expect(await f.invoke("capture-take", { area }, overlay)).toEqual({ kind: "permission" });
  expect(overlay.show).toHaveBeenCalled();
  expect(f.openExternal).not.toHaveBeenCalled();
  await expect(f.invoke("capture-allow")).rejects.toThrow("Invalid capture session");

  expect(await f.invoke("capture-allow", undefined, overlay)).toEqual({ name: "Fixture", icon: "data:image/png;base64,app" });
  expect(f.openExternal).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Privacy_ScreenCapture"));
  expect(overlay.setBounds).toHaveBeenCalledWith({ x: -356, y: 734, width: 340, height: 150 });
  f.ipcMain.emit("hvc:capture-drag", f.senderOf(overlay));
  expect(overlay.webContents.startDrag).toHaveBeenCalledWith({ file: "/Applications/Fixture.app", icon: expect.anything() });
  // The shortcut starts over instead of bringing the card back.
  f.register.mock.calls[0]![1]();
  expect(overlay.destroy).toHaveBeenCalledOnce();
  expect(f.windows.at(-1)).not.toBe(overlay);
});

test("a chosen thread that can no longer take images leaves a thumbnail instead of attaching elsewhere", async () => {
  const { one, workspace } = twoThreads();
  const f = await boot({ workspace });
  await f.load();
  f.ready();
  f.register.mock.calls[0]![1]();
  const overlay = f.windows.at(-1)!;
  f.invoke("capture-load", undefined, overlay);
  f.publish({ threads: { [one.id]: { supportsImages: false } as Snapshot["threads"][string] } });
  try {
    const result = await f.invoke("capture-take", {
      area: { x: 8, y: 8, width: 100, height: 100 }, destination: { windowID: f.window.id, target: { threadID: one.id } },
    }, overlay);
    expect(result).toMatchObject({ kind: "image" });
    expect(f.events("image")).toHaveLength(0);
  } finally {
    f.window.close();
    f.finishClose(f.window, true);
  }
});
