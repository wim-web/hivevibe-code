import { app, BrowserWindow, clipboard, ClipboardItem, dialog, ipcMain, Menu, nativeImage, protocol, screen, session, shell,
  type IpcMainEvent, type IpcMainInvokeEvent, type MenuItemConstructorOptions, type Rectangle, type WebContents } from "electron";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { exportAttachment, storeAttachment } from "./attachments";
import { popupContextMenu } from "./contextMenu";
import { BrowserService } from "../browser/service";
import { browserRequest } from "../browser/contract";
import type { DesktopCommands, MenuCommand, Notifications, Startup } from "../bridge";
import { changes } from "../changes";
import { locate, workingDirectory, type Snapshot } from "../domain";
import { shownThreads } from "../panes";
import { installedEditors, openEditorFolder } from "../details/editorsHost";
import { t } from "../i18n";
import { threadReferenceFormat } from "../links/contract";
import { keychainService, keyringVault } from "../providers/credentials";
import { linkedVaultService } from "../keychain/protocol";
import { pairEnvironmentFromStdin } from "../tasks/linked";
import { WorkspaceStore, WorkspaceStoreError } from "../workspace/store";
import { cloudflareSetup } from "../remote/cloudflareSetup";
import { createPeerRenderer } from "../remote/rtcRenderer";
import { createHost, type DesktopHost } from "./host";
import { launchOptions, loginEnvironment } from "./launch";
import { allowLocalFonts, appURL, externalURL, frameOrigin, Previews, serveUI, trustedURL } from "./origin";
import { addFolder } from "./projects";
import { existsSync, readFileSync } from "node:fs";
import { appIdentity, validBuild, type Build } from "../update/release";
import { errorText, type WindowView } from "./state";
import { Updater } from "../update/updater";
import { CaptureHost, dockImage } from "../capture/host";
import { acceptsImage, captureTargets } from "../capture/model";

const home = homedir();
const resources = app.isPackaged ? process.resourcesPath : resolve(__dirname, "../..");
const remoteRoot = join(resources, "Remote");
const remoteDist = app.isPackaged ? remoteRoot : join(remoteRoot, "dist");
const helpers = join(app.isPackaged ? join(resources, "..") : __dirname, "Helpers");
const metadata = join(resources, "release.json");
const release: Build | undefined = app.isPackaged && existsSync(metadata)
  ? JSON.parse(readFileSync(metadata, "utf8")) : undefined;
if (release && !validBuild(release)) throw new Error("Invalid release metadata.");
const options = launchOptions(process.argv.slice(app.isPackaged ? 1 : 2), home, !!release);
const { name } = appIdentity(!!release);
const updater = release && !options.custom ? new Updater(release, resolve(resources, "../.."), state => {
  emit("update", state);
  host?.updateChanged();
}) : undefined;
const preview = new Previews();
const pendingURLs: string[] = options.url ? [options.url] : [];
const pendingProjects: string[] = options.project ? [options.project] : [];
const pendingImages: string[] = [];
const workspaceKey = createHash("sha256").update(options.root).digest("hex");
const linkedVault = keyringVault(linkedVaultService, app.isPackaged);

interface AppWindow {
  window: BrowserWindow;
  /** Its place in the workspace, once that is open. */
  view?: WindowView;
  ready: boolean;
  rendered?: Snapshot;
  previews: Set<string>;
  /** Unsaved edits are written before a window closes. A cancelled quit ignores the answers still on their way. */
  closing?: "saving" | "saved" | "cancelled";
}
type Failure = Extract<Startup, { status: "failed" }>;

/** Most recently focused first. */
const windows: AppWindow[] = [];
const minimum = { width: 640, height: 540 };
let host: DesktopHost | undefined;
let browser: BrowserService | undefined;
let opening: Promise<Failure | undefined> | undefined;
let closing = false;
let quitting = false;

const capture = new CaptureHost({
  language: () => t("en", "ja"),
  choices: () => captureTargets(windows.flatMap(target => {
    const snapshot = target.ready && !target.closing && snapshotOf(target);
    return snapshot ? [{ windowID: target.window.id, snapshot }] : [];
  })),
  deliver({ windowID, target: destination }, image) {
    const target = windows.find(entry => entry.window.id === windowID);
    const snapshot = target && snapshotOf(target);
    if (!target?.ready || target.closing || !snapshot || closing || !acceptsImage(snapshot, destination)) return false;
    target.window.show();
    send(target, "image", image);
    return true;
  },
});

app.setName(name);
app.setPath("userData", join(app.getPath("appData"), options.custom ? name + "-" + workspaceKey : name));
protocol.registerSchemesAsPrivileged([
  { scheme: "hvc-app", privileges: { standard: true, secure: true, supportFetchAPI: true } },
  { scheme: "hvc-frame", privileges: { standard: true, secure: true } },
]);

function send<K extends keyof Notifications>(target: AppWindow, channel: K, data: Notifications[K]) {
  if (target.ready && !target.window.isDestroyed()) target.window.webContents.send("hvc:" + channel, data);
}

function emit<K extends keyof Notifications>(channel: K, data: Notifications[K]) {
  if (channel === "changes") return windows.forEach(publishState);
  const view = host?.state.view();
  for (const target of windows) if (channel !== "link" || target.view === view) send(target, channel, data);
}

function snapshotOf({ view }: AppWindow) {
  return host && view && host.state.in(view, host.state.snapshot);
}

function publishState(target: AppWindow) {
  const next = snapshotOf(target);
  if (!next || !target.ready || !target.rendered || next.revision === target.rendered.revision) return;
  send(target, "changes", changes(target.rendered, next));
  target.rendered = next;
}

function menuAction(command: MenuCommand) {
  return () => { if (windows[0]) send(windows[0], "menu", command); };
}

function buildMenu() {
  const item = (label: string, command: MenuCommand, accelerator?: string): MenuItemConstructorOptions =>
    ({ label, click: menuAction(command), accelerator });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: name, submenu: [
      item(t(`About ${name}`, `${name} について`), "about"),
      item(t("Settings…", "設定…"), "settings", "CmdOrCtrl+,"),
      item(t("Appearance Settings…", "外観設定…"), "appearance"),
      { type: "separator" }, { role: "services" }, { type: "separator" },
      { role: "hide" }, { role: "hideOthers" }, { role: "unhide" }, { type: "separator" }, { role: "quit" },
    ] },
    { label: t("File", "ファイル"), submenu: [
      { label: t("New Window", "新しいウィンドウ"), accelerator: "Ctrl+Cmd+N", click: openWindow },
      { label: capture.menuLabel, click: capture.start },
      { label: t("Add Project…", "プロジェクトを追加…"), accelerator: "CmdOrCtrl+O", click: menuAction("addProject") },
      item(t("Close", "閉じる"), "close"),
    ] },
    { label: t("Edit", "編集"), submenu: [
      { role: "undo" }, { role: "redo" }, { type: "separator" },
      { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "pasteAndMatchStyle" }, { role: "selectAll" },
      { type: "separator" }, item(t("Open Thread Link from Clipboard", "クリップボードのスレッドリンクを開く"), "openClipboard"),
    ] },
    { role: "windowMenu" },
    { label: t("Help", "ヘルプ"), submenu: [item(t("Show Welcome", "ようこそ画面を表示"), "welcome")] },
  ]));
}

async function chooseFolder(initial?: string) {
  const result = await dialog.showOpenDialog({ properties: ["openDirectory", "createDirectory"], defaultPath: initial });
  return result.canceled ? undefined : result.filePaths[0];
}
async function chooseSavePath(name: string) {
  const result = await dialog.showSaveDialog({ defaultPath: name });
  return result.canceled ? undefined : result.filePath;
}
async function openPath(path: string) {
  const failure = await shell.openPath(path);
  if (failure) throw new Error(failure);
}

async function openWorkspace(restoring: boolean): Promise<Failure | undefined> {
  let store: WorkspaceStore | undefined;
  try {
    if (!host) {
      const main = windows[0];
      const env = await loginEnvironment(process.env);
      if (closing || !main || main.window.isDestroyed()) throw new Error("The workspace is closed.");
      store = new WorkspaceStore(options.root);
      const data = store.load(restoring);
      host = createHost(store, data, {
        env, language: app.getLocale(), release: !!release, allowTailscale: !options.custom,
        vault: keyringVault(options.custom ? keychainService + "." + workspaceKey : keychainService, app.isPackaged),
        linkedVault, peerFactory: options.custom ? undefined : createPeerRenderer,
        nodePath: join(helpers, "node"), clonePath: join(helpers, "clone"),
        server: join(resources, "Server"),
        remoteEntry: join(remoteDist, "server/server.js"),
        setupCloudflare: options.custom ? undefined : cloudflareSetup(join(helpers, "node"), remoteRoot, join(remoteDist, "client")),
        updates: release && updater ? {
          updater, current: release.version,
          canRestart: () => !closing && !quitting && !!windows.length && windows.every(target => target.ready && !target.closing),
          close: quit,
        } : undefined,
        chooseFolder,
        async confirmTerminalClose() {
          const choice = await dialog.showMessageBox({
            type: "question", buttons: [t("Cancel", "キャンセル"), t("Close and switch", "閉じて切り替える")],
            defaultId: 0, cancelId: 0,
            message: t("Close this thread’s terminals to switch checkouts?", "作業先の切り替えに伴い、このスレッドのターミナルを閉じますか？"),
          });
          return choice.response === 1;
        },
        files: { reveal: path => shell.showItemInFolder(path), open: openPath, chooseSavePath },
        openExternal: url => shell.openExternal(externalURL(url)),
        async openFolder(id, editor) {
          if (!host) return;
          const { project, thread } = locate(host.state.workspace(), id);
          const folder = workingDirectory(project, thread);
          if (!await openEditorFolder(folder, editor)) await openPath(folder);
        },
        async copy(text, reference) {
          if (!reference) return clipboard.writeText(text);
          const format = 'electron application/osclipboard;format="' + threadReferenceFormat + '"';
          await clipboard.write([new ClipboardItem({
            "text/plain": text, [format]: new Blob([JSON.stringify(reference)]),
          })]);
        },
        readClipboard: () => clipboard.readText(),
        async saveFile(name, bytes) {
          const path = await chooseSavePath(name);
          if (!path) return;
          if (bytes instanceof Uint8Array) await writeFile(path, bytes, { mode: 0o600 });
          else await exportAttachment(options.root, bytes, path);
        },
        resizeImage(bytes, max, format, quality) {
          const image = nativeImage.createFromBuffer(Buffer.from(bytes));
          if (image.isEmpty()) return;
          const { width, height } = image.getSize();
          const resized = Math.max(width, height) <= max ? image : image.resize(width > height ? { width: max } : { height: max });
          return format === "png" ? resized.toPNG() : resized.toJPEG(quality ?? 85);
        },
        emit, onSelection: () => browser?.refresh(), onThreadClosed: id => browser?.forgetThread(id),
      });
      const current = host;
      main.view = current.state.view();
      browser = new BrowserService({
        windows: () => windows.flatMap(target => {
          const snapshot = snapshotOf(target);
          return snapshot ? [{ window: target.window, threadIDs: shownThreads(snapshot) }] : [];
        }),
        runningShells: () => current.terminal.runningShells(),
        resolveShortcut: current.keys.resolveShortcut,
        emit: (event, window) => {
          for (const target of windows) if (!window || target.window === window) send(target, "browser", event);
        },
        searchSettings: { read: () => current.settings.device().browserSearch, write: current.settings.saveBrowserSearch },
      });
      for (const path of pendingProjects.splice(0)) receiveProject(path);
      host.start();
      buildMenu();
    }
  } catch (error) {
    browser?.dispose();
    browser = undefined;
    if (host) await host.dispose();
    else store?.close();
    host = undefined;
    for (const target of windows) target.view = undefined;
    return {
      status: "failed", path: options.root, message: errorText(error),
      canRestore: error instanceof WorkspaceStoreError && error.canRestore,
    };
  }
}

async function start(target: AppWindow): Promise<Startup> {
  const editors = await installedEditors();
  target.rendered = snapshotOf(target);
  if (!target.rendered) throw new Error("The workspace is closed.");
  return { status: "ready", name, update: updater?.state, version: release?.version ?? app.getVersion(), machine: hostname(), editors, snapshot: target.rendered };
}

function senderOf(event: IpcMainInvokeEvent | IpcMainEvent) {
  const target = windows.find(({ window }) => window.webContents === event.sender);
  const contents = target?.window.webContents;
  return contents && event.senderFrame && event.senderFrame === contents.mainFrame && trustedURL(contents.getURL()) ? target : undefined;
}

function requireSender(event: IpcMainInvokeEvent) {
  const target = senderOf(event);
  if (!target) throw new Error("This page cannot issue desktop commands.");
  return target;
}

function receiveProject(path: string) {
  if (!host) { pendingProjects.push(path); return; }
  try { addFolder(host.state, path); }
  catch (error) { host.state.publish({ error: errorText(error) }); }
}

function receiveURL(url: string) {
  if (!windows[0]?.ready || !host) { pendingURLs.push(url); return; }
  const current = host;
  void current.receiveLink(url).catch(error => current.state.publish({ error: errorText(error) }));
  windows[0].window.show();
}

function receiveImage(path: string) {
  const target = windows[0];
  if (!target?.ready || !host) { pendingImages.push(path); return; }
  target.window.show();
  void dockImage(path).then(image => {
    capture.dropped(path);
    if (!target.window.isDestroyed() && !target.closing) send(target, "image", image);
  }).catch(error => host?.state.publish({ error: errorText(error) }));
}

function installIPC() {
  ipcMain.handle("hvc:load", async (event, value: unknown) => {
    const target = requireSender(event);
    const action = z.enum(["retry", "restore"]).optional().parse(value);
    opening ??= openWorkspace(action === "restore").finally(() => { opening = undefined; });
    return await opening ?? start(target);
  });
  ipcMain.on("hvc:ready", event => {
    const target = senderOf(event);
    if (!target) return;
    target.ready = true;
    if (updater) send(target, "update", updater.state);
    publishState(target);
    if (host) for (const url of pendingURLs.splice(0)) receiveURL(url);
    if (host) for (const path of pendingImages.splice(0)) receiveImage(path);
  });
  ipcMain.handle("hvc:capture-start", event => {
    const target = requireSender(event);
    if (target.ready && !target.closing && !closing) capture.start();
  });
  ipcMain.on("hvc:capture-dropped", (event, path) => {
    if (senderOf(event) && typeof path === "string") capture.dropped(path);
  });
  ipcMain.handle("hvc:update", async (event, value) => {
    requireSender(event);
    if (!updater || closing) return;
    const action = z.enum(["check", "download", "install"]).parse(value);
    if (action !== "install") return updater.run(action);
    // The sidebar confirms the restart in its own dialog before it asks for the install.
    await updater.requestInstall(async () => !closing, quit);
  });
  ipcMain.handle("hvc:context-menu", (event, request: unknown) => {
    const { window } = requireSender(event);
    if (closing) return null;
    return popupContextMenu({Menu, nativeImage}, window, request);
  });
  ipcMain.handle("hvc:attach", (event, name: unknown, source: unknown) => {
    requireSender(event);
    if (!host || closing) throw new Error("The workspace is closed.");
    if (typeof name !== "string" || !(typeof source === "string" || source instanceof Uint8Array)) {
      throw new Error("Invalid attachment.");
    }
    return storeAttachment(options.root, name, source);
  });
  ipcMain.handle("hvc:preview", (event, value: unknown) => {
    const { previews } = requireSender(event);
    const url = preview.create(value);
    previews.add(url);
    return url;
  });
  ipcMain.on("hvc:release-preview", (event, url: string) => {
    if (!senderOf(event)) return;
    preview.release(url);
    for (const { previews } of windows) previews.delete(url);
  });
  ipcMain.handle("hvc:browser", (event, request) => {
    const { window } = requireSender(event);
    if (!browser) throw new Error("The workspace is closed.");
    return browser.handle(browserRequest.parse(request), window);
  });
  const handles: Record<Exclude<keyof DesktopCommands, "load" | "browser">, true> = {
    chat: true, workspace: true, project: true, terminal: true, git: true, github: true, files: true,
    provider: true, tasks: true, remote: true, settings: true, keys: true, link: true,
  };
  for (const channel of Object.keys(handles) as Array<keyof typeof handles>) {
    ipcMain.handle("hvc:" + channel, (event, request) => {
      const { view } = requireSender(event);
      if (!host || !view || closing) throw new Error("The workspace is closed.");
      const { api } = host;
      return host.state.in(view, () => Reflect.apply(api[channel], api, [request]));
    });
  }
  ipcMain.on("hvc:finish-close", (event, ok) => {
    const target = senderOf(event);
    if (!target) return;
    const cancelled = target.closing === "cancelled";
    if (cancelled) target.closing = undefined;
    if (ok !== true) keepOpen(target);
    else if (!cancelled) finishClose(target);
  });
}

function requestClose(target: AppWindow) {
  if (!target.ready) { finishClose(target); return; }
  target.closing = "saving";
  send(target, "menu", "shutdown");
}

/** Closes a window whose edits are saved. Closing the last one quits the app, and a quit waits for all of them. */
function finishClose(target: AppWindow) {
  if (closing) return;
  if (!quitting && windows.length > 1) {
    browser?.releaseWindow(target.window);
    forget(target);
    target.window.destroy();
    return;
  }
  target.closing = "saved";
  if (windows.some(other => other.closing !== "saved")) return;
  if (host?.updates?.finishClose(true) === false) keepOpen(target);
  else void shutDown();
}

/** Leaves the app running when edits could not be saved or an update may no longer restart it. */
function keepOpen(target: AppWindow) {
  target.closing = undefined;
  if (!quitting) return;
  quitting = false;
  for (const other of windows) other.closing = other.closing === "saving" ? "cancelled" : undefined;
  host?.updates?.finishClose(false);
  updater?.cancelInstall();
}

function quit() {
  if (closing) return;
  quitting = true;
  for (const target of [...windows]) requestClose(target);
}

function forget(target: AppWindow) {
  const index = windows.indexOf(target);
  if (index < 0) return;
  windows.splice(index, 1);
  releasePreviews(target);
  if (target.view) host?.closeWindow(target.view);
  if (windows[0]?.view) host?.state.focusView(windows[0].view);
  browser?.refresh();
}

function releasePreviews({ previews }: AppWindow) {
  for (const url of previews) preview.release(url);
  previews.clear();
}

async function shutDown() {
  if (closing) return;
  closing = true;
  capture.dispose();
  browser?.dispose();
  await host?.dispose();
  try { await updater?.close(); }
  catch (error) { dialog.showErrorBox(t("Could not install update", "更新をインストールできませんでした"), errorText(error)); }
  for (const { window } of [...windows]) window.destroy();
  app.quit();
}

/** Offsets a new window from the one it came from and keeps it on that screen. */
function beside({ x, y, width, height }: Rectangle, area: Rectangle): Rectangle {
  const offset = 24;
  const right = area.x + area.width, bottom = area.y + area.height;
  const left = x + offset + minimum.width > right ? area.x : x + offset;
  const top = y + offset + minimum.height > bottom ? area.y : y + offset;
  return { x: left, y: top, width: Math.min(width, right - left), height: Math.min(height, bottom - top) };
}

/** Opens another window on the thread the focused one shows. */
function openWindow() {
  const source = windows[0];
  if (!host || !source?.view || closing || quitting) return;
  const bounds = source.window.getNormalBounds();
  createWindow(beside(bounds, screen.getDisplayMatching(bounds).workArea), host.state.in(source.view, host.openWindow));
}

function createWindow(bounds: Partial<Rectangle> = { width: 1380, height: 900 }, view?: WindowView) {
  const main = new BrowserWindow({
    title: name, ...bounds, minWidth: minimum.width, minHeight: minimum.height,
    titleBarStyle: "hidden", trafficLightPosition: { x: 14, y: 14 }, backgroundColor: "#19191b", show: false,
    webPreferences: {
      additionalArguments: release ? ["--hvc-release"] : [],
      preload: join(__dirname, "preload.cjs"), sandbox: true, contextIsolation: true, nodeIntegration: false,
      webSecurity: true, webviewTag: false, allowRunningInsecureContent: false,
    },
  });
  const target: AppWindow = { window: main, view, ready: false, previews: new Set() };
  windows.push(target);
  main.webContents.on("will-navigate", e => e.preventDefault());
  main.webContents.on("will-frame-navigate", e => {
    if (e.isMainFrame || !e.url.startsWith(frameOrigin)) e.preventDefault();
  });
  main.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  main.webContents.on("did-start-navigation", event => {
    if (!event.isMainFrame || event.isSameDocument) return;
    target.ready = false;
    target.rendered = undefined;
    if (target.view) host?.turns.releaseEditors(target.view);
    releasePreviews(target);
  });
  main.webContents.on("render-process-gone", () => {
    target.ready = false;
    if (!closing) main.webContents.reload();
  });
  main.once("ready-to-show", () => main.show());
  main.on("focus", () => {
    const index = windows.indexOf(target);
    if (index < 0) return;
    windows.splice(index, 1);
    windows.unshift(target);
    if (target.view) host?.state.focusView(target.view);
    browser?.refresh();
    host?.keys.reload();
  });
  main.on("close", event => {
    if (closing) return;
    event.preventDefault();
    requestClose(target);
  });
  main.on("closed", () => { if (!closing) forget(target); });
  void main.loadURL(appURL);
}

async function run() {
  if (options.pair) {
    await pairEnvironmentFromStdin(options.root, options.pair, process.stdin, linkedVault);
    app.exit(0);
    return;
  }
  const { root, project, url } = options;
  if (!app.requestSingleInstanceLock({ root, project, url })) { app.quit(); return; }
  app.on("second-instance", (_event, _argv, _cwd, data) => {
    const request = z.object({ root: z.literal(root), project: z.string().optional(), url: z.string().optional() }).safeParse(data);
    if (!request.success) return;
    if (request.data.project) receiveProject(request.data.project);
    if (request.data.url) receiveURL(request.data.url);
    windows[0]?.window.show();
  });
  app.on("open-url", (event, url) => { event.preventDefault(); receiveURL(url); });
  app.on("open-file", (event, path) => {
    if (!/\.(?:png|jpe?g)$/i.test(path)) return;
    event.preventDefault();
    receiveImage(path);
  });
  app.on("before-quit", event => {
    if (closing || !windows.length) return;
    event.preventDefault();
    quit();
  });
  await app.whenReady();
  protocol.handle("hvc-app", request => serveUI(join(__dirname, "ui"), request));
  protocol.handle("hvc-frame", request => preview.serve(request));
  const isApp = (contents: WebContents) => windows.some(({ window }) => window.webContents === contents);
  session.defaultSession.setPermissionRequestHandler((contents, permission, respond, details) =>
    respond(isApp(contents) && allowLocalFonts(permission, contents.getURL(), details)));
  session.defaultSession.setPermissionCheckHandler((contents, permission, _origin, details) =>
    !!contents && isApp(contents) && allowLocalFonts(permission, contents.getURL(), details));
  session.defaultSession.on("will-download", event => event.preventDefault());
  installIPC();
  capture.install();
  buildMenu();
  createWindow();
  updater?.start();
}

void run().catch(error => {
  process.stderr.write(errorText(error) + "\n");
  app.exit(1);
});
