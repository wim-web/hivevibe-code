import { app, BrowserWindow, desktopCapturer, dialog, globalShortcut, ipcMain, nativeImage, screen, shell, systemPreferences,
  type Display, type IpcMainEvent, type IpcMainInvokeEvent, type NativeImage } from "electron";
import { constants, rmSync } from "node:fs";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { imageMime, maxSourceBytes } from "../chat/attachments";
import { t } from "../i18n";
import { appURL } from "../main/origin";
import { cropPixels, type Choices, type Destination, type IncomingImage, type Rect, type TakeResult } from "./model";

const shortcut = "Control+Shift+S";
const captureURL = appURL + "#capture";
const screenAccessURL = "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";
const request = z.strictObject({
  area: z.strictObject({ x: z.int(), y: z.int(), width: z.int().positive(), height: z.int().positive() }),
  destination: z.strictObject({ windowID: z.int(), target: z.union([
    z.strictObject({ threadID: z.string() }), z.strictObject({ projectID: z.string().nullable() }),
  ]) }).optional(),
});
interface Capture {
  window: BrowserWindow;
  display: Display;
  busy?: boolean;
  /** Once set, the overlay is a small card in the corner, and this file can be dragged out of it. */
  card?: { file: string; icon: NativeImage; directory?: string };
}

class ScreenAccessError extends Error {}

/** The running app as Finder shows it, such as /Applications/HiveVibe Code.app. */
async function appBundle() {
  const file = resolve(app.getPath("exe"), "../../..");
  const icon = await nativeImage.createThumbnailFromPath(file, { width: 64, height: 64 }).catch(() => undefined);
  return { file, icon: icon && !icon.isEmpty() ? icon : await app.getFileIcon(file) };
}

function showCard({ window, display: { workArea } }: Capture, width: number, height: number) {
  window.setBounds({ x: workArea.x + workArea.width - width - 16, y: workArea.y + workArea.height - height - 16, width, height });
  window.showInactive();
}

async function takeRegion(display: Display, area: Rect, viewport: Rect) {
  const { bounds, scaleFactor } = display;
  const region = { ...area, x: viewport.x - bounds.x + area.x, y: viewport.y - bounds.y + area.y };
  cropPixels(region, bounds, bounds);
  // Let the window server present the underlying application before taking a frame.
  await delay(80);
  const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: {
    width: Math.round(bounds.width * scaleFactor), height: Math.round(bounds.height * scaleFactor),
  } }).catch(() => []);
  const image = sources.find(source => source.display_id === String(display.id))?.thumbnail;
  if (systemPreferences.getMediaAccessStatus("screen") !== "granted") {
    throw new ScreenAccessError();
  }
  const current = screen.getAllDisplays().find(d => d.id === display.id);
  if (!image || image.isEmpty() || !current || current.bounds.width !== bounds.width || current.bounds.height !== bounds.height ||
      current.bounds.x !== bounds.x || current.bounds.y !== bounds.y || current.scaleFactor !== scaleFactor) {
    throw new Error(t("The display changed or could not be captured.", "画面構成が変更されたか、画面を撮影できませんでした。"));
  }
  return image.crop(cropPixels(region, bounds, image.getSize()));
}

export async function dockImage(path: string): Promise<IncomingImage> {
  const invalid = new Error(t("Choose a PNG or JPEG up to 50 MB.", "50 MB以下のPNGまたはJPEGを選択してください。"));
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !stat.size || stat.size > maxSourceBytes) throw invalid;
    const bytes = new Uint8Array(stat.size);
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) throw invalid;
      offset += bytesRead;
    }
    if (!imageMime(bytes)) throw invalid;
    return { name: basename(path), bytes };
  } finally { await file.close(); }
}

export class CaptureHost {
  private active?: Capture;
  private registered = false;
  private readonly directories = new Set<string>();

  constructor(private options: {
    choices(): Choices;
    language(): string;
    deliver(target: Destination, image: IncomingImage): boolean;
  }) {}

  install() {
    this.registered = globalShortcut.register(shortcut, this.start);
    ipcMain.handle("hvc:capture-load", event => {
      const session = this.sender(event);
      if (!session) throw new Error("Invalid capture window.");
      session.window.show();
      return { ...this.options.choices(), language: this.options.language() };
    });
    ipcMain.handle("hvc:capture-take", async (event, data): Promise<TakeResult | undefined> => {
      const session = this.sender(event);
      if (!session || session.busy || session.card) throw new Error("Invalid capture session.");
      const { area, destination } = request.parse(data);
      const { window, display } = session;
      const viewport = window.getContentBounds();
      cropPixels(area, viewport, viewport);
      session.busy = true;
      window.hide();
      try {
        const image = await takeRegion(display, area, viewport);
        if (this.active !== session) return;
        const name = "Screenshot-" + Date.now() + ".png";
        const bytes = image.toPNG();
        if (destination && this.options.deliver(destination, { name, bytes, target: destination.target })) {
          window.destroy();
          return;
        }
        // Only a native file drag needs a file on disk. Keep a usable thumbnail if the selected pane closed.
        const directory = await mkdtemp(join(tmpdir(), "hvc-capture-"));
        const file = join(directory, name);
        try {
          await writeFile(file, bytes, { mode: 0o600, flag: "wx" });
          if (session !== this.active) return;
          const { width, height } = image.getSize();
          const scale = Math.min(176 / width, 146 / height, 1);
          const icon = image.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) });
          session.card = { directory, file, icon };
          this.directories.add(directory);
          showCard(session, 210, 168);
          if (destination) void dialog.showMessageBox(window, { type: "warning",
            message: t("The chosen destination is no longer available. Drag the screenshot to another thread.",
              "選んだ添付先は使えなくなりました。画像を別のスレッドへドラッグしてください。") });
          return { kind: "image", url: icon.toDataURL() };
        } finally {
          if (!session.card) await rm(directory, { recursive: true, force: true });
        }
      } catch (error) {
        if (this.active === session) window.show();
        if (error instanceof ScreenAccessError) return { kind: "permission" };
        throw error;
      } finally { session.busy = false; }
    });
    ipcMain.handle("hvc:capture-allow", async event => {
      const session = this.sender(event);
      if (!session || session.busy || session.card) throw new Error("Invalid capture session.");
      session.busy = true;
      // The overlay covers the whole display, so System Settings would open behind it.
      session.window.hide();
      try {
        const bundle = await appBundle();
        await shell.openExternal(screenAccessURL);
        if (this.active !== session) return;
        session.card = bundle;
        showCard(session, 340, 150);
        return { name: app.getName(), icon: bundle.icon.toDataURL() };
      } catch (error) {
        if (this.active === session) session.window.show();
        throw error;
      } finally { session.busy = false; }
    });
    ipcMain.on("hvc:capture-drag", event => {
      const card = this.sender(event)?.card;
      if (card) event.sender.startDrag({ file: card.file, icon: card.icon });
    });
    ipcMain.on("hvc:capture-close", event => this.sender(event)?.window.destroy());
  }

  private sender(event: IpcMainEvent | IpcMainInvokeEvent) {
    const current = this.active;
    return current && current.window.webContents === event.sender && event.senderFrame === event.sender.mainFrame
      && event.sender.getURL() === captureURL ? current : undefined;
  }

  get menuLabel() {
    return this.registered ? t("Capture Region…  ⌃⇧S", "範囲を撮影…  ⌃⇧S")
      : t("Capture Region… (⌃⇧S unavailable)", "範囲を撮影…（⌃⇧S は使用できません）");
  }

  start = () => {
    if (this.active?.busy) return;
    if (this.active && !this.active.card) { this.active.window.show(); return; }
    this.active?.window.destroy();
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const window = new BrowserWindow({
      ...display.bounds, type: "panel", frame: false, transparent: true, hasShadow: false, show: false,
      resizable: false, movable: false, fullscreenable: false, enableLargerThanScreen: true,
      webPreferences: { preload: join(__dirname, "preload.cjs"), additionalArguments: ["--hvc-capture"],
        contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    const session: Capture = { window, display };
    this.active = session;
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    window.setAlwaysOnTop(true, "screen-saver");
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", e => e.preventDefault());
    window.webContents.on("render-process-gone", () => window.destroy());
    window.once("closed", () => {
      if (this.active === session) this.active = undefined;
      const directory = session.card?.directory;
      // The drop target may still be reading the file after the drag has finished.
      if (directory) setTimeout(() => {
        if (this.directories.has(directory)) void rm(directory, { recursive: true, force: true })
          .then(() => this.directories.delete(directory)).catch(() => {});
      }, 60_000).unref();
    });
    void window.loadURL(captureURL).catch(() => { if (!window.isDestroyed()) window.destroy(); });
  };

  dropped(path: string) {
    if (this.active?.card?.file === path) this.active.window.destroy();
  }

  dispose() {
    if (this.registered) globalShortcut.unregister(shortcut);
    this.active?.window.destroy();
    for (const directory of this.directories) {
      try { rmSync(directory, { recursive: true, force: true }); } catch { /* Best effort on quit. */ }
    }
    this.directories.clear();
  }
}
