import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { BrowserWindow, Menu, WebContentsView, session, shell, type Session, type WebContents, type WebPreferences } from "electron";
import { t } from "../i18n";
import { resolveCommand, type KeybindingContext } from "../keys/config";
import type { KeyCommand } from "../keys/contract";
import type { ShortcutEventLike } from "../keys/matching";
import { defaultBrowserSearch, resolveBrowserAddress, searchTemplateIssue, webURL } from "./address";
import {
  browserRequest, browserSearchSettings, type BrowserBounds, type BrowserEvent, type BrowserProfile,
  type BrowserResponse, type BrowserSearchSettings, type BrowserState, type BrowserTab, type BrowserTabAction,
} from "./contract";
import { floatingChromeHeight, floatingControl, floatingDocument } from "./floating";
import { serverURL, ThreadServerScanner, type RunningShell } from "./servers";

interface LiveTab {
  state: BrowserTab;
  view: WebContentsView;
  owner?: BrowserWindow;
  /** Where each window lays the tab out. Null keeps the place of a tab hidden behind that window's menu. */
  places: Map<BrowserWindow, BrowserBounds | null>;
  findRequest?: number;
  navigation: number;
  retryAddress?: string;
  floating?: BrowserWindow;
  floatingHTML?: string;
}

interface LiveThread {
  id: string;
  revision: number;
  tabs: Map<string, LiveTab>;
  selectedTabID?: string;
  sessions: Map<BrowserProfile, Session>;
}

export interface BrowserHostWindow {
  window: BrowserWindow;
  /** The threads the window has on screen. */
  threadIDs: string[];
}

export interface BrowserServiceOptions {
  /** The app's windows, most recently focused first. */
  windows: () => BrowserHostWindow[];
  runningShells: () => RunningShell[];
  /** Sends an event to one window, or to all of them. */
  emit: (event: BrowserEvent, window?: BrowserWindow) => void;
  resolveShortcut?: (event: ShortcutEventLike, context: KeybindingContext) => KeyCommand | undefined;
  searchSettings?: {
    read: () => BrowserSearchSettings;
    write: (settings: BrowserSearchSettings) => void | Promise<void>;
  };
  scanner?: Pick<ThreadServerScanner, "list" | "stop">;
}

const lockedPreferences = {
  sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: false,
  nodeIntegrationInWorker: false, webSecurity: true, allowRunningInsecureContent: false,
  webviewTag: false, devTools: false, navigateOnDragDrop: false,
} satisfies WebPreferences;

// The preview session never uses the app UI's session or a browser profile on disk.
function guestSession(): Session {
  const partition = session.fromPartition(`hvc-frame-${randomUUID()}`);
  partition.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
  partition.setPermissionCheckHandler(() => false);
  partition.setDevicePermissionHandler(() => false);
  partition.setDisplayMediaRequestHandler((_request, reply) => reply({}));
  partition.on("will-download", event => event.preventDefault());
  return partition;
}

function preventGuests(contents: WebContents): void {
  contents.on("will-attach-webview", event => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
}

function deniedAddress(): string {
  return t("Could not open this address. Enter an HTTP or HTTPS URL.", "このアドレスを開けません。HTTP または HTTPS の URL を入力してください。");
}

function friendlyError(code: number): string {
  switch (code) {
    case -102: return t("Connection refused", "接続が拒否されました");
    case -105: return t("DNS address could not be found", "DNS アドレスが見つかりませんでした");
    case -7:
    case -118: return t("Connection timed out", "接続がタイムアウトしました");
    default: return t("Network error", "ネットワークエラー");
  }
}

const ok = { type: "ok" } as const;

export class BrowserService {
  private readonly threads = new Map<string, LiveThread>();
  private readonly scanner: Pick<ThreadServerScanner, "list" | "stop">;
  private shown: BrowserHostWindow[] = [];
  private localSettings = defaultBrowserSearch;
  private settingsWrites = Promise.resolve();
  private disposed = false;

  constructor(private readonly options: BrowserServiceOptions) {
    this.scanner = options.scanner ?? new ThreadServerScanner(options.runningShells, id => this.isShown(id));
    this.refresh();
  }

  /** Call when a window opens, closes, takes focus or shows other threads. */
  refresh(): void {
    const previous = this.shown;
    this.shown = this.disposed ? [] : this.options.windows();
    if (previous.length === this.shown.length && previous.every((entry, index) =>
      entry.window === this.shown[index]!.window && isDeepStrictEqual(entry.threadIDs, this.shown[index]!.threadIDs))) return;
    for (const thread of this.threads.values()) {
      for (const tab of thread.tabs.values()) {
        for (const window of tab.places.keys()) if (!this.showsIn(window, thread.id)) tab.places.delete(window);
        this.syncView(thread, tab);
      }
    }
  }

  /** Returns a closing window's floating tabs to the panel before the window takes them down. */
  releaseWindow(window: BrowserWindow): void {
    for (const thread of this.threads.values()) {
      for (const tab of thread.tabs.values()) {
        tab.places.delete(window);
        if (tab.owner === window) this.detach(tab);
        if (tab.floating?.getParentWindow() !== window) continue;
        this.presentation(thread, tab, "panel");
        this.publish(thread);
      }
    }
  }

  private showsIn(window: BrowserWindow | undefined, threadID: string): boolean {
    return this.shown.some(entry => entry.window === window && entry.threadIDs.includes(threadID));
  }

  private isShown(threadID: string): boolean {
    return this.shown.some(entry => entry.threadIDs.includes(threadID));
  }

  /** A native view can be in one window. Prefer the last focused one that has room for it. */
  private place(thread: LiveThread, tab: LiveTab): { window: BrowserWindow; bounds: BrowserBounds | null } | undefined {
    for (const { window, threadIDs } of this.shown) {
      const bounds = threadIDs.includes(thread.id) ? tab.places.get(window) : undefined;
      if (bounds !== undefined) return { window, bounds };
    }
  }

  forgetThread(threadID: string): void {
    const thread = this.threads.get(threadID);
    if (!thread) return;
    this.threads.delete(threadID);
    for (const tab of thread.tabs.values()) this.close(tab);
    for (const partition of thread.sessions.values()) {
      void Promise.all([partition.clearStorageData(), partition.clearCache()]).catch(() => {});
    }
  }

  dispose(): void {
    this.disposed = true;
    this.shown = [];
    for (const threadID of this.threads.keys()) this.forgetThread(threadID);
  }

  /** Handles a request from one of the windows, by default the last focused one. */
  async handle(raw: unknown, window = this.shown[0]?.window): Promise<BrowserResponse> {
    const request = browserRequest.parse(raw);
    if (this.disposed) throw new Error("Browser service is closed.");
    if (request.type === "searchSettings") {
      await this.settingsWrites;
      return { type: "searchSettings", settings: this.settings() };
    }
    if (request.type === "setSearchSettings") {
      const settings = { ...request.settings, customURL: request.settings.customURL.trim() };
      const write = this.settingsWrites.then(() => this.saveSettings(settings));
      this.settingsWrites = write.catch(() => {});
      await write;
      return { type: "searchSettings", settings };
    }

    const { threadID } = request;
    this.requireThread(threadID, window);
    if (request.type === "servers") return { type: "servers", servers: await this.scanner.list(threadID) };
    if (request.type === "stopServer") {
      await this.scanner.stop(threadID, request.serverID);
      return ok;
    }

    const thread = this.thread(threadID);
    if (request.type === "openServer") {
      const server = (await this.scanner.list(threadID)).find(candidate => candidate.id === request.serverID);
      this.requireThread(threadID, window);
      if (!server) throw new Error(t("This server is no longer running.", "このサーバーはすでに停止しています。"));
      if (request.external) await shell.openExternal(serverURL(server));
      else {
        const existing = [...thread.tabs.values()].find(tab => tab.state.address === serverURL(server));
        if (existing) {
          this.select(thread, existing);
          this.presentation(thread, existing, "panel");
        } else this.navigate(thread, this.addTab(thread, "standard"), serverURL(server));
        this.publish(thread);
      }
      return { type: "state", state: this.snapshot(thread) };
    }

    if (request.type === "state") return { type: "state", state: this.snapshot(thread) };
    if (request.type === "ensureTab" || request.type === "newTab") {
      if (request.type === "newTab" || !thread.tabs.size) {
        this.addTab(thread, request.type === "newTab" ? request.profile : "standard");
        this.publish(thread);
      }
      return { type: "state", state: this.snapshot(thread) };
    }

    const tab = thread.tabs.get(request.tabID);
    if (!tab) {
      if (request.type === "bounds") return ok;
      throw new Error(t("This browser tab is closed.", "このブラウザタブは閉じられています。"));
    }
    switch (request.type) {
      case "bounds":
        if (tab.state.surface === request.surface) {
          if (request.surface === "panel" && thread.selectedTabID !== tab.state.id) return ok;
          if (!window) return ok;
          // Native child views paint above the entire renderer, including its menus.
          // Keep just the visible guest frame behind an open menu, never a window or desktop capture.
          const navigation = tab.navigation;
          const frame = request.covered && !request.bounds && tab.owner === window && tab.places.get(window)
            ? tab.view.webContents.capturePage().catch(() => undefined) : undefined;
          if (request.bounds || request.covered) tab.places.set(window, request.bounds);
          else tab.places.delete(window);
          this.syncView(thread, tab);
          if (frame) {
            const image = await frame;
            if (image && !image.isEmpty() && !tab.places.get(window) && tab.navigation === navigation &&
                this.showsIn(window, thread.id) && thread.tabs.get(tab.state.id) === tab && tab.state.surface === request.surface) {
              const { width, height } = image.getSize();
              const factor = Math.min(1, 1600 / Math.max(width, height));
              const preview = factor < 1 ? image.resize({ width: Math.max(1, Math.round(width * factor)) }) : image;
              return { type: "underlay", image: preview.toDataURL() };
            }
          }
        }
        return ok;
      case "selectTab":
        this.select(thread, tab);
        break;
      case "closeTab": {
        const index = [...thread.tabs.keys()].indexOf(tab.state.id);
        thread.tabs.delete(tab.state.id);
        this.close(tab);
        if (thread.selectedTabID === tab.state.id) {
          const tabs = [...thread.tabs.values()];
          thread.selectedTabID = tabs[Math.min(index, tabs.length - 1)]?.state.id;
        }
        break;
      }
      case "navigate":
        this.submitAddress(thread, tab, request.address);
        break;
      case "find":
        this.find(tab, request.query, request.direction);
        break;
      case "action":
        await this.action(thread, tab, request.action, window);
        break;
    }
    this.publish(thread);
    return { type: "state", state: this.snapshot(thread) };
  }

  private settings(): BrowserSearchSettings {
    return browserSearchSettings.safeParse(this.options.searchSettings?.read() ?? this.localSettings).data ?? defaultBrowserSearch;
  }

  private async saveSettings(settings: BrowserSearchSettings): Promise<void> {
    const issue = searchTemplateIssue(settings.customURL);
    if (settings.engine === "Custom" && issue === "credentials") {
      throw new Error(t("Remove the username and password from the search URL.", "検索 URL からユーザー名とパスワードを削除してください。"));
    }
    if (settings.engine !== "Custom" && settings.customURL && issue) settings.customURL = this.settings().customURL;
    if (this.options.searchSettings) await this.options.searchSettings.write(settings);
    else this.localSettings = settings;
  }

  private requireThread(threadID: string, window?: BrowserWindow): void {
    if (this.disposed || !this.showsIn(window, threadID)) {
      throw new Error(t("The browser thread is not open.", "ブラウザを使用するスレッドが開かれていません。"));
    }
  }

  private thread(id: string): LiveThread {
    const existing = this.threads.get(id);
    if (existing) return existing;
    const thread: LiveThread = { id, revision: 0, tabs: new Map(), sessions: new Map() };
    this.threads.set(id, thread);
    return thread;
  }

  private snapshot(thread: LiveThread): BrowserState {
    return {
      threadID: thread.id, revision: thread.revision, selectedTabID: thread.selectedTabID,
      tabs: [...thread.tabs.values()].map(({ state }) => ({ ...state, find: state.find && { ...state.find } })),
    };
  }

  private publish(thread: LiveThread): void {
    if (this.disposed || this.threads.get(thread.id) !== thread) return;
    thread.revision++;
    for (const tab of thread.tabs.values()) this.syncView(thread, tab);
    this.options.emit({ type: "state", state: this.snapshot(thread) });
  }

  private addTab(thread: LiveThread, profile: BrowserProfile): LiveTab {
    let partition = thread.sessions.get(profile);
    if (!partition) {
      partition = guestSession();
      partition.on("will-download", (_event, _item, contents) => {
        const tab = [...thread.tabs.values()].find(entry => entry.view.webContents === contents);
        if (!tab) return;
        tab.state.notice = t("Browser preview can’t display this file type.", "ブラウザプレビューでこの形式のファイルを表示できません。");
        this.publish(thread);
      });
      thread.sessions.set(profile, partition);
    }
    // WebContentsView coordinates follow the native host rectangle, as in T3 Code v0.1.12
    // apps/desktop/src/preview/DesktopBrowserHost.ts (MIT).
    const view = new WebContentsView({ webPreferences: { ...lockedPreferences, session: partition } });
    view.setVisible(false);
    const state: BrowserTab = {
      id: randomUUID(), profile, surface: "panel", address: "", title: "", loading: false,
      canGoBack: false, canGoForward: false, zoom: 100,
    };
    const tab: LiveTab = { state, view, navigation: 0, places: new Map() };
    thread.tabs.set(state.id, tab);
    this.select(thread, tab);
    this.bindNavigation(thread, tab);
    return tab;
  }

  private bindNavigation(thread: LiveThread, tab: LiveTab): void {
    const contents = tab.view.webContents;
    const { state } = tab;
    preventGuests(contents);
    contents.on("will-prevent-unload", event => event.preventDefault());
    const guard = (event: { url: string; isMainFrame: boolean; preventDefault(): void }) => {
      if (webURL(event.url) || (!event.isMainFrame && ["about:blank", "about:srcdoc"].includes(event.url))) return;
      event.preventDefault();
      if (event.isMainFrame) {
        state.notice = deniedAddress();
        this.publish(thread);
      }
    };
    contents.on("will-frame-navigate", guard);
    contents.on("will-redirect", guard);
    contents.on("did-start-navigation", event => {
      if (!event.isMainFrame || event.isSameDocument || !webURL(event.url)) return;
      if (!state.loading || state.address !== event.url) ++tab.navigation;
      state.address = event.url;
      tab.retryAddress = undefined;
      state.loading = true;
      state.error = undefined;
      state.notice = undefined;
      state.title = "";
      tab.findRequest = undefined;
      this.publish(thread);
    });
    contents.on("did-redirect-navigation", event => {
      if (!event.isMainFrame || !webURL(event.url)) return;
      state.address = event.url;
      this.publish(thread);
    });
    const committed = (url: string) => {
      if (!webURL(url)) return;
      state.address = url;
      state.canGoBack = contents.navigationHistory.canGoBack();
      state.canGoForward = contents.navigationHistory.canGoForward();
      this.publish(thread);
    };
    contents.on("did-navigate", (_event, url) => committed(url));
    contents.on("did-navigate-in-page", (_event, url, mainFrame) => { if (mainFrame) committed(url); });
    contents.on("did-stop-loading", () => {
      if (contents.isDestroyed()) return;
      state.loading = contents.isLoadingMainFrame();
      state.canGoBack = contents.navigationHistory.canGoBack();
      state.canGoForward = contents.navigationHistory.canGoForward();
      if (!state.loading && !state.error && state.find?.query) this.find(tab, state.find.query, "start");
      this.publish(thread);
    });
    contents.on("page-title-updated", (_event, title) => {
      state.title = title.slice(0, 512);
      this.publish(thread);
    });
    contents.on("did-fail-load", (_event, code, _description, url, mainFrame) => {
      const address = webURL(url)?.href;
      if (!mainFrame || code === -3 || address !== state.address) return;
      this.navigationFailed(thread, tab, code);
    });
    contents.on("render-process-gone", () => {
      state.loading = false;
      tab.retryAddress = state.address || undefined;
      state.error = t("The browser page closed unexpectedly.", "ブラウザページが予期せず終了しました。");
      this.publish(thread);
    });
    contents.on("found-in-page", (_event, result) => {
      if (!result.finalUpdate || !state.find || result.requestId !== tab.findRequest) return;
      state.find = { query: state.find.query, matches: result.matches, active: result.activeMatchOrdinal, searching: false };
      this.publish(thread);
    });
    contents.on("before-mouse-event", (_, event) => {
      const bounds = tab.owner && tab.places.get(tab.owner);
      if (event.type === "mouseMove" && state.surface === "mini" && bounds && event.x >= bounds.width - 22 && event.y < 22) {
        this.options.emit({ type: "miniControls", threadID: thread.id, tabID: state.id }, tab.owner);
      }
    });
    contents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown" || !this.isShown(thread.id) || input.isComposing ||
        input.key === "Process" || input.key === "Dead" && !input.meta) return;
      const resolve = this.options.resolveShortcut ?? resolveCommand;
      const command = resolve({
        key: input.key, code: input.code, metaKey: input.meta, ctrlKey: input.control, altKey: input.alt,
        shiftKey: input.shift, getModifierState: () => input.modifiers?.includes("altgr") ?? false,
      }, {
        platform: process.platform === "darwin" ? "Mac" : process.platform,
        previewFocus: true, previewOpen: true, rightPanelOpen: state.surface === "panel",
      });
      if (command === "preview.find") {
        event.preventDefault();
        if (!input.isAutoRepeat) {
          this.openFind(thread, tab, tab.owner);
          this.publish(thread);
        }
      } else if (input.key === "Escape" && state.find && !input.meta && !input.control && !input.alt && !input.shift) {
        event.preventDefault();
        this.closeFind(tab);
        this.publish(thread);
      }
    });
  }

  private select(thread: LiveThread, tab: LiveTab): void {
    const previous = thread.selectedTabID && thread.tabs.get(thread.selectedTabID);
    if (previous && previous !== tab && previous.state.surface === "panel") {
      previous.places.clear();
      this.closeFind(previous);
    }
    thread.selectedTabID = tab.state.id;
  }

  private submitAddress(thread: LiveThread, tab: LiveTab, address: string): void {
    const url = resolveBrowserAddress(address, this.settings());
    if (url) this.navigate(thread, tab, url);
    else tab.state.notice = deniedAddress();
  }

  private navigate(thread: LiveThread, tab: LiveTab, url: string): void {
    const { state } = tab;
    const navigation = ++tab.navigation;
    state.address = url;
    tab.retryAddress = undefined;
    state.loading = true;
    state.error = undefined;
    state.notice = undefined;
    void tab.view.webContents.loadURL(url).catch((error: { errno?: number }) => {
      if (tab.navigation !== navigation || !thread.tabs.has(state.id) || error.errno === -3) return;
      this.navigationFailed(thread, tab, error.errno ?? 0);
    });
  }

  private navigationFailed(thread: LiveThread, tab: LiveTab, code: number): void {
    tab.state.loading = false;
    tab.retryAddress = tab.state.address || undefined;
    tab.state.error = friendlyError(code);
    this.publish(thread);
  }

  private find(tab: LiveTab, query: string, direction: "start" | "next" | "previous"): void {
    const { state, view } = tab;
    const newQuery = direction === "start" || state.find?.query !== query;
    tab.findRequest = undefined;
    if (newQuery) view.webContents.stopFindInPage("clearSelection");
    state.find = { query, matches: 0, active: 0, searching: !!query && !state.error };
    if (!query || state.loading || state.error || !state.address) {
      state.find.searching = !!query && state.loading;
      return;
    }
    tab.findRequest = view.webContents.findInPage(query, { forward: direction !== "previous", findNext: newQuery });
  }

  private closeFind(tab: LiveTab): void {
    if (!tab.state.find) return;
    tab.findRequest = undefined;
    tab.state.find = undefined;
    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.stopFindInPage("clearSelection");
  }

  private openFind(thread: LiveThread, tab: LiveTab, window: BrowserWindow | undefined): void {
    tab.state.find ??= { query: "", matches: 0, active: 0, searching: false };
    if (tab.floating) tab.floating.webContents.focus();
    else this.options.emit({ type: "focusFind", threadID: thread.id, tabID: tab.state.id }, window);
  }

  private async action(thread: LiveThread, tab: LiveTab, action: BrowserTabAction, window = this.floatingHome(thread, tab)): Promise<void> {
    const { state, view } = tab;
    const contents = view.webContents;
    switch (action) {
      case "back":
        if (contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
        break;
      case "forward":
        if (contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
        break;
      case "reload":
        if (state.loading) {
          ++tab.navigation;
          tab.retryAddress = state.address || undefined;
          contents.stop();
          state.loading = false;
        } else if (tab.retryAddress) this.navigate(thread, tab, tab.retryAddress);
        else if (state.address) contents.reload();
        break;
      case "hardReload":
        if (tab.retryAddress) this.navigate(thread, tab, tab.retryAddress);
        else if (state.address) contents.reloadIgnoringCache();
        break;
      case "external": {
        const url = webURL(state.address);
        if (url) await shell.openExternal(url.href);
        break;
      }
      case "zoomIn":
      case "zoomOut":
      case "zoomReset":
        state.zoom = action === "zoomReset" ? 100 : Math.min(200, Math.max(50, state.zoom + (action === "zoomIn" ? 10 : -10)));
        contents.setZoomFactor(state.zoom / 100);
        break;
      case "clearCookies":
        await contents.session.clearStorageData({ storages: ["cookies"] });
        state.notice = t("Cookies cleared", "Cookie を消去しました");
        break;
      case "clearCache":
        await contents.session.clearCache();
        state.notice = t("Cache cleared", "キャッシュを消去しました");
        break;
      case "mini":
      case "floating":
        this.presentation(thread, tab, action, window);
        break;
      case "dismiss":
      case "dock":
        this.presentation(thread, tab, "panel");
        if (action === "dock") {
          this.select(thread, tab);
          this.options.emit({ type: "showPanel", threadID: thread.id }, window);
        }
        break;
      case "openFind":
        this.openFind(thread, tab, window);
        break;
      case "closeFind":
        this.closeFind(tab);
        if (tab.owner) contents.focus();
        break;
    }
  }

  private presentation(thread: LiveThread, tab: LiveTab, surface: BrowserTab["surface"], window?: BrowserWindow): void {
    if (tab.state.surface === surface) return;
    if (surface !== "panel") {
      for (const other of thread.tabs.values()) {
        if (other !== tab && other.state.surface !== "panel") this.presentation(thread, other, "panel");
      }
    }
    const bounds = tab.owner && tab.places.get(tab.owner);
    if (surface === "mini" && bounds) tab.state.miniAspect = bounds.width / bounds.height;
    this.detach(tab);
    tab.places.clear();
    if (tab.floating) this.closeFloating(tab);
    tab.state.surface = surface;
    tab.view.setBorderRadius(surface === "mini" ? 12 : 0);
    if (surface === "floating") this.createFloating(thread, tab, window);
  }

  private createFloating(thread: LiveThread, tab: LiveTab, parent?: BrowserWindow): void {
    const window = new BrowserWindow({
      parent, width: 500, height: 360, minWidth: 320, minHeight: 200,
      show: false, alwaysOnTop: true, autoHideMenuBar: true,
      title: t("Floating Browser Preview", "フローティングブラウザプレビュー"),
      webPreferences: { ...lockedPreferences, session: guestSession() },
    });
    tab.floating = window;
    preventGuests(window.webContents);
    window.webContents.on("will-frame-navigate", event => {
      event.preventDefault();
      if (!event.isMainFrame || tab.floating !== window || !this.isShown(thread.id)) return;
      const control = floatingControl(event.url);
      if (!control) return;
      if (control.type === "menu") {
        this.floatingMenu(thread, tab, window);
        return;
      }
      if (control.type === "address") this.submitAddress(thread, tab, control.value);
      if (control.type === "find") this.find(tab, control.query, control.direction);
      if (control.type === "action") {
        void this.action(thread, tab, control.action).then(() => this.publish(thread)).catch(() => {});
      } else this.publish(thread);
    });
    window.webContents.on("will-redirect", event => event.preventDefault());
    window.on("resize", () => this.syncView(thread, tab));
    window.on("close", event => {
      if (tab.floating !== window) return;
      event.preventDefault();
      this.presentation(thread, tab, "panel");
      this.publish(thread);
    });
  }

  /** The window a floating tab returns to: the one it left, unless that no longer shows its thread. */
  private floatingHome(thread: LiveThread, tab: LiveTab): BrowserWindow | undefined {
    const parent = tab.floating?.getParentWindow() ?? undefined;
    return this.showsIn(parent, thread.id) ? parent : this.shown.find(entry => entry.threadIDs.includes(thread.id))?.window;
  }

  private floatingMenu(thread: LiveThread, tab: LiveTab, window: BrowserWindow): void {
    const item = (label: string, action: BrowserTabAction, enabled = true) => ({
      label, enabled,
      click: () => {
        if (tab.floating !== window || !this.isShown(thread.id)) return;
        void this.action(thread, tab, action).then(() => this.publish(thread)).catch(() => {});
      },
    });
    Menu.buildFromTemplate([
      item(t("Open in system browser", "既定のブラウザで開く"), "external", !!tab.state.address),
      item(t("Hard reload", "キャッシュを無視して再読み込み"), "hardReload", !!tab.state.address),
      { type: "separator" },
      item(t("Zoom out", "縮小"), "zoomOut", tab.state.zoom > 50),
      item(t("Zoom in", "拡大"), "zoomIn", tab.state.zoom < 200),
      item(t(`Reset zoom (${tab.state.zoom}%)`, `ズームをリセット (${tab.state.zoom}%)`), "zoomReset"),
      { type: "separator" },
      item(t("Clear cookies", "Cookie を消去"), "clearCookies"),
      item(t("Clear cache", "キャッシュを消去"), "clearCache"),
    ]).popup({ window, x: window.getContentBounds().width - 25, y: 39 });
  }

  private syncView(thread: LiveThread, tab: LiveTab): void {
    if (tab.view.webContents.isDestroyed()) return;
    const { state } = tab;
    const floating = tab.floating;
    let owner: BrowserWindow | undefined;
    let bounds: BrowserBounds | null = null;
    if (floating && !floating.isDestroyed()) {
      if (!this.isShown(thread.id)) floating.hide();
      else {
        const html = floatingDocument(state);
        if (tab.floatingHTML !== html) {
          tab.floatingHTML = html;
          void floating.loadURL(html).catch(() => {});
        }
        if (!floating.isVisible()) floating.showInactive();
        const { width, height } = floating.getContentBounds();
        const y = floatingChromeHeight(state);
        owner = floating;
        bounds = { x: 0, y, width, height: Math.max(1, height - y) };
      }
    } else if (state.surface === "mini" || thread.selectedTabID === state.id) {
      const place = this.place(thread, tab);
      if (place) ({ window: owner, bounds } = place);
    }
    if (!owner || owner.isDestroyed() || !bounds || !state.address || state.error) {
      this.detach(tab);
      return;
    }
    const { width, height } = owner.getContentBounds();
    const visible = { ...bounds, width: Math.min(bounds.width, width - bounds.x), height: Math.min(bounds.height, height - bounds.y) };
    if (visible.width < 1 || visible.height < 1) {
      this.detach(tab);
      return;
    }
    if (tab.owner !== owner) {
      this.detach(tab);
      owner.contentView.addChildView(tab.view);
      tab.owner = owner;
    }
    tab.view.setBounds(visible);
    tab.view.setVisible(true);
  }

  private detach(tab: LiveTab): void {
    if (!tab.owner) return;
    if (!tab.owner.isDestroyed()) tab.owner.contentView.removeChildView(tab.view);
    tab.view.setVisible(false);
    tab.owner = undefined;
  }

  private closeFloating(tab: LiveTab): void {
    const window = tab.floating;
    tab.floating = undefined;
    tab.floatingHTML = undefined;
    if (window && !window.isDestroyed()) window.destroy();
  }

  private close(tab: LiveTab): void {
    this.detach(tab);
    this.closeFloating(tab);
    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close({ waitForBeforeUnload: false });
  }
}
