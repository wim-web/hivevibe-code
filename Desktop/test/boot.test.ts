import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Desktop, Notifications, Startup } from "../src/bridge";
import { applyChanges, changes } from "../src/changes";
import type { Snapshot } from "../src/domain";
import type { HostOptions } from "../src/main/host";
import { appURL } from "../src/main/origin";

const root = "/fixture/workspace";
const initial: Snapshot = {
  revision: 0,
  threads: {},
  workspace: { projects: [], model: { provider: "local", model: "fixture", endpoint: "", contextWindow: 8192 } },
};

class WebContents extends EventEmitter {
  readonly mainFrame = {};
  readonly send = vi.fn();
  getURL = () => appURL;
  setWindowOpenHandler = vi.fn();
}

class Window extends EventEmitter {
  readonly webContents = new WebContents();
  readonly loadURL = vi.fn(async (_url: string) => {});
  readonly show = vi.fn();
  readonly destroy = vi.fn();
  isDestroyed = () => false;
}

type Sender = { sender: WebContents; senderFrame: object | null };
type Handler = (sender: Sender, payload?: unknown) => unknown;

beforeEach(() => vi.resetModules());
afterEach(() => vi.unstubAllGlobals());

async function boot({ project, custom = true }: { project?: string; custom?: boolean } = {}) {
  vi.stubGlobal("process", Object.assign(Object.create(process), { resourcesPath: "/fixture/resources" }));
  const window = new Window();
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true, setName: vi.fn(), setPath: vi.fn(), getPath: () => "/fixture",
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
  vi.doMock("electron", () => ({
    app, ipcMain, clipboard, ClipboardItem, BrowserWindow: class { constructor() { return window; } },
    Menu: { buildFromTemplate: vi.fn(), setApplicationMenu: vi.fn() },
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
    Previews: class { release = releasePreview; },
  }));
  vi.doMock("../src/browser/service", () => ({ BrowserService: class { dispose = vi.fn(); } }));
  vi.doMock("../src/details/editorsHost", () => ({ installedEditors: async () => [] }));
  const keyringVault = vi.fn((service: string, packaged: boolean) => ({service, packaged}));
  vi.doMock("../src/providers/credentials", () => ({ keychainService: "fixture", keyringVault }));
  vi.doMock("../src/tasks/linked", () => ({ pairEnvironmentFromStdin: vi.fn() }));
  const loadStore = vi.fn(() => initial.workspace);
  vi.doMock("../src/workspace/store", () => ({
    WorkspaceStore: class { load = loadStore; close = vi.fn(); },
    WorkspaceStoreError: class extends Error {},
  }));

  let snapshot = initial;
  let emit: HostOptions["emit"] | undefined;
  let copy: HostOptions["copy"] | undefined;
  const publish = (patch: Partial<Omit<Snapshot, "revision">>) => {
    const previous = snapshot;
    snapshot = { ...snapshot, ...patch, revision: snapshot.revision + 1 };
    emit?.("changes", changes(previous, snapshot));
  };
  const dispose = vi.fn(async () => {});
  const state = { snapshot: () => snapshot, publish };
  vi.doMock("../src/main/host", () => ({
    createHost: (_store: unknown, _data: unknown, options: HostOptions) => {
      emit = options.emit;
      copy = options.copy;
      return { state, start: vi.fn(), dispose, keys: {}, settings: {}, links: { receive: vi.fn() } };
    },
  }));
  const addFolder = vi.fn((_state: unknown, path: string) => {
    if (path === "/missing") throw new Error("Choose an existing folder.");
  });
  vi.doMock("../src/main/projects", () => ({ addFolder }));

  await import("../src/main/index");
  await vi.waitFor(() => expect(window.loadURL).toHaveBeenCalledWith(appURL));
  const sender: Sender = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
  return {
    app, addFolder, dispose, ipcMain, publish, releasePreview, sender, clipboard, window,
    loadStore, keyringVault,
    copy: (...args: Parameters<HostOptions["copy"]>) => copy!(...args),
    async load(event = sender) { return await handlers.get("tn:load")!(event) as Startup; },
    ready: () => ipcMain.emit("tn:ready", sender),
    events<K extends keyof Notifications>(channel: K) {
      return window.webContents.send.mock.calls.filter(([name]) => name === `tn:${channel}`)
        .map(([, data]) => data as Notifications[K]);
    },
  };
}

test("selects packaged Keychain access for separate workspace and linked environment credentials", async () => {
  const app = await boot();
  await app.load();
  expect(app.keyringVault).toHaveBeenCalledWith("dev.hivevibe.code.linked-environment", true);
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

  expect(() => app.ipcMain.emit("tn:ready", stale)).not.toThrow();
  expect(() => app.ipcMain.emit("tn:release-preview", stale, "hvc-frame://frame/old")).not.toThrow();
  expect(() => app.ipcMain.emit("tn:finish-close", stale, true)).not.toThrow();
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

test("preload requires active user input to follow a file link", async () => {
  const invoke = vi.fn(async (_channel: string, _payload: unknown) => ({ kind: "ok" }));
  const expose = vi.fn<(_key: string, _bridge: Desktop) => void>();
  vi.doMock("electron", () => ({ contextBridge: { exposeInMainWorld: expose }, ipcRenderer: { invoke }, webUtils: {} }));
  vi.stubGlobal("process", Object.assign(Object.create(process), { isMainFrame: true }));
  const userActivation = { isActive: false };
  vi.stubGlobal("navigator", { userActivation });

  await import("../src/preload");
  expect(expose).toHaveBeenCalledExactlyOnceWith("hvc", expect.anything());
  const bridge = expose.mock.calls[0]![1];
  const request = { action: "followLink", threadID: "fixture", path: "/fixture/document.txt", external: true } as const;

  await expect(bridge.files(request)).rejects.toThrow("Click a file link to open it.");
  expect(invoke).not.toHaveBeenCalled();
  const tree = { action: "tree", threadID: "fixture" } as const;
  await bridge.files(tree);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("tn:files", tree);
  userActivation.isActive = true;
  await expect(bridge.files(request)).resolves.toEqual({ kind: "ok" });
  expect(invoke).toHaveBeenLastCalledWith("tn:files", request);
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
