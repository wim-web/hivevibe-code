import { app, BrowserWindow, clipboard, ClipboardItem, dialog, ipcMain, Menu, nativeImage, protocol, session, shell,
  type IpcMainEvent, type IpcMainInvokeEvent, type MenuItemConstructorOptions } from "electron";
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
import { locate, selected, workingDirectory, type Snapshot } from "../domain";
import { installedEditors, openEditorFolder } from "../details/editorsHost";
import { t } from "../i18n";
import { threadReferenceFormat } from "../links/contract";
import { keychainService, keyringVault } from "../providers/credentials";
import { linkedVaultService } from "../keychain/protocol";
import { pairEnvironmentFromStdin } from "../tasks/linked";
import { WorkspaceStore, WorkspaceStoreError } from "../workspace/store";
import { createHost, type DesktopHost } from "./host";
import { launchOptions, loginEnvironment } from "./launch";
import { allowLocalFonts, appURL, externalURL, frameOrigin, Previews, serveUI, trustedURL } from "./origin";
import { addFolder } from "./projects";
import { existsSync, readFileSync } from "node:fs";
import { appIdentity, validBuild, type Build } from "../update/release";
import { errorText } from "./state";
import { Updater } from "../update/updater";

const home = homedir();
const resources = app.isPackaged ? process.resourcesPath : resolve(__dirname, "../..");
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
const workspaceKey = createHash("sha256").update(options.root).digest("hex");
const linkedVault = keyringVault(linkedVaultService, app.isPackaged);
let rendered: Snapshot | undefined;
let window: BrowserWindow | undefined;
let host: DesktopHost | undefined;
let browser: BrowserService | undefined;
let loading: Promise<Startup> | undefined;
let ready = false;
let closing = false;
let quitting = false;
let directClose = false;

app.setName(name);
app.setPath("userData", join(app.getPath("appData"), options.custom ? name + "-" + workspaceKey : name));
protocol.registerSchemesAsPrivileged([
  { scheme: "hvc-app", privileges: { standard: true, secure: true, supportFetchAPI: true } },
  { scheme: "hvc-frame", privileges: { standard: true, secure: true } },
]);

function emit<K extends keyof Notifications>(channel: K, data: Notifications[K]) {
  if (!ready || !window || window.isDestroyed()) return;
  if (channel === "changes") return publishState(data as Notifications["changes"]);
  window.webContents.send("tn:" + channel, data);
}

function publishState(patch?: Notifications["changes"]) {
  const next = host?.state.snapshot();
  if (!next || !rendered || !window || window.isDestroyed() || next.revision === rendered.revision) return;
  const update = patch?.from === rendered.revision && patch.revision === next.revision ? patch : changes(rendered, next);
  window.webContents.send("tn:changes", update);
  rendered = next;
}

function menuAction(command: MenuCommand) {
  return () => emit("menu", command);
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

async function openWorkspace(restoring: boolean): Promise<Startup> {
  let store: WorkspaceStore | undefined;
  try {
    if (!host) {
      const main = window;
      const env = await loginEnvironment(process.env);
      if (closing || !main || main.isDestroyed()) throw new Error("The workspace is closed.");
      store = new WorkspaceStore(options.root);
      const data = store.load(restoring);
      host = createHost(store, data, {
        env, language: app.getLocale(), release: !!release, allowTailscale: !options.custom,
        vault: keyringVault(options.custom ? keychainService + "." + workspaceKey : keychainService, app.isPackaged),
        linkedVault,
        nodePath: join(helpers, "node"), clonePath: join(helpers, "clone"),
        server: join(resources, "Server"),
        remoteEntry: join(resources, app.isPackaged ? "Remote" : "Remote/dist", "server/server.js"),
        updates: release && updater ? {
          updater, current: release.version,
          canRestart: () => ready && !closing && !directClose && !quitting && !main.isDestroyed(),
          close: () => main.close(),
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
        emit, onSelection: id => browser?.showThread(id), onThreadClosed: id => browser?.forgetThread(id),
      });
      const current = host;
      browser = new BrowserService({
        window: () => window,
        runningShells: () => current.terminal.runningShells(),
        resolveShortcut: current.keys.resolveShortcut,
        hasThread: id => selected(current.state.workspace()).thread?.id === id,
        emit: event => emit("browser", event),
        searchSettings: { read: () => current.settings.device().browserSearch, write: current.settings.saveBrowserSearch },
      });
      for (const path of pendingProjects.splice(0)) receiveProject(path);
      host.start();
      buildMenu();
    }
    const editors = await installedEditors();
    rendered = host.state.snapshot();
    return { status: "ready", name, update: updater?.state, version: release?.version ?? app.getVersion(), machine: hostname(), editors, snapshot: rendered };
  } catch (error) {
    browser?.dispose();
    browser = undefined;
    if (host) await host.dispose();
    else store?.close();
    host = undefined;
    return {
      status: "failed", path: options.root, message: errorText(error),
      canRestore: error instanceof WorkspaceStoreError && error.canRestore,
    };
  }
}

function isSender(event: IpcMainInvokeEvent | IpcMainEvent) {
  const contents = window?.webContents;
  return !!contents && event.sender === contents && !!event.senderFrame &&
    event.senderFrame === contents.mainFrame && trustedURL(contents.getURL());
}

function assertSender(event: IpcMainInvokeEvent) {
  if (!isSender(event)) throw new Error("This page cannot issue desktop commands.");
}

function receiveProject(path: string) {
  if (!host) { pendingProjects.push(path); return; }
  try { addFolder(host.state, path); }
  catch (error) { host.state.publish({ error: errorText(error) }); }
}

function receiveURL(url: string) {
  if (!ready || !host) { pendingURLs.push(url); return; }
  const current = host;
  void current.links.receive(url).catch(error => current.state.publish({ error: errorText(error) }));
  window?.show();
}

function installIPC() {
  ipcMain.handle("tn:load", (event, value: unknown) => {
    assertSender(event);
    const action = z.enum(["retry", "restore"]).optional().parse(value);
    if (!loading) loading = openWorkspace(action === "restore").finally(() => { loading = undefined; });
    return loading;
  });
  ipcMain.on("tn:ready", event => {
    if (!isSender(event)) return;
    ready = true;
    if (updater) emit("update", updater.state);
    publishState();
    if (host) for (const url of pendingURLs.splice(0)) receiveURL(url);
  });
  ipcMain.handle("tn:update", async (event, value) => {
    assertSender(event);
    if (!updater || !window || closing) return;
    const action = z.enum(["check", "download", "install"]).parse(value);
    if (action !== "install") return updater.run(action);
    const main = window;
    // The sidebar confirms the restart in its own dialog before it asks for the install.
    await updater.requestInstall(async () => !closing, () => main.close());
  });
  ipcMain.handle("tn:context-menu", (event, request: unknown) => {
    assertSender(event);
    if (!window || closing) return null;
    return popupContextMenu({Menu, nativeImage}, window, request);
  });
  ipcMain.handle("tn:attach", (event, name: unknown, source: unknown) => {
    assertSender(event);
    if (!host || closing) throw new Error("The workspace is closed.");
    if (typeof name !== "string" || !(typeof source === "string" || source instanceof Uint8Array)) {
      throw new Error("Invalid attachment.");
    }
    return storeAttachment(options.root, name, source);
  });
  ipcMain.handle("tn:preview", (event, value: unknown) => {
    assertSender(event);
    return preview.create(value);
  });
  ipcMain.on("tn:release-preview", (event, url: string) => {
    if (isSender(event)) preview.release(url);
  });
  ipcMain.handle("tn:browser", (event, request) => {
    assertSender(event);
    if (!browser) throw new Error("The workspace is closed.");
    return browser.handle(browserRequest.parse(request));
  });
  const handles: Record<Exclude<keyof DesktopCommands, "load" | "browser">, true> = {
    chat: true, workspace: true, project: true, terminal: true, git: true, github: true, files: true,
    provider: true, tasks: true, remote: true, settings: true, keys: true, link: true,
  };
  for (const channel of Object.keys(handles) as Array<keyof typeof handles>) {
    ipcMain.handle("tn:" + channel, (event, request) => {
      assertSender(event);
      if (!host || closing) throw new Error("The workspace is closed.");
      return Reflect.apply(host.api[channel], host.api, [request]);
    });
  }
  ipcMain.on("tn:finish-close", (event, ok) => {
    if (!isSender(event)) return;
    const saved = ok === true;
    if (!(host?.updates?.finishClose(saved) ?? saved)) { updater?.cancelInstall(); quitting = false; directClose = false; return; }
    void shutDown();
  });
}

async function shutDown() {
  if (closing) return;
  closing = true;
  browser?.dispose();
  await host?.dispose();
  try { await updater?.close(); }
  catch (error) { dialog.showErrorBox(t("Could not install update", "更新をインストールできませんでした"), errorText(error)); }
  window?.destroy();
  app.quit();
}

function createWindow() {
  const main = new BrowserWindow({
    title: name, width: 1380, height: 900, minWidth: 820, minHeight: 540,
    titleBarStyle: "hidden", trafficLightPosition: { x: 14, y: 14 }, backgroundColor: "#19191b", show: false,
    webPreferences: {
      additionalArguments: release ? ["--hvc-release"] : [],
      preload: join(__dirname, "preload.cjs"), sandbox: true, contextIsolation: true, nodeIntegration: false,
      webSecurity: true, webviewTag: false, allowRunningInsecureContent: false,
    },
  });
  main.webContents.on("will-navigate", e => e.preventDefault());
  main.webContents.on("will-frame-navigate", e => {
    if (e.isMainFrame || !e.url.startsWith(frameOrigin)) e.preventDefault();
  });
  main.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  main.webContents.on("did-start-navigation", event => {
    if (!event.isMainFrame || event.isSameDocument) return;
    ready = false;
    rendered = undefined;
    host?.turns.releaseEditors();
    preview.clear();
  });
  main.webContents.on("render-process-gone", () => {
    ready = false;
    if (!closing) main.webContents.reload();
  });
  main.once("ready-to-show", () => main.show());
  main.on("focus", () => host?.keys.reload());
  main.on("close", event => {
    if (closing) return;
    event.preventDefault();
    if (!ready) { void shutDown(); return; }
    directClose = true;
    emit("menu", "shutdown");
  });
  main.on("closed", () => { window = undefined; });
  window = main;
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
    window?.show();
  });
  app.on("open-url", (event, url) => { event.preventDefault(); receiveURL(url); });
  app.on("before-quit", event => {
    if (closing || !window) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    if (directClose) return;
    window.close();
  });
  await app.whenReady();
  protocol.handle("hvc-app", request => serveUI(join(__dirname, "ui"), request));
  protocol.handle("hvc-frame", request => preview.serve(request));
  session.defaultSession.setPermissionRequestHandler((contents, permission, respond, details) =>
    respond(contents === window?.webContents && allowLocalFonts(permission, contents.getURL(), details)));
  session.defaultSession.setPermissionCheckHandler((contents, permission, _origin, details) =>
    !!contents && contents === window?.webContents && allowLocalFonts(permission, contents.getURL(), details));
  session.defaultSession.on("will-download", event => event.preventDefault());
  installIPC();
  buildMenu();
  createWindow();
  updater?.start();
}

void run().catch(error => {
  process.stderr.write(errorText(error) + "\n");
  app.exit(1);
});
