import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, type IpcMainInvokeEvent } from 'electron'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Conversation } from './conversation.ts'
import { History } from './history.ts'
import { loadKernel } from './kernel.ts'
import { piHarness } from './pi.ts'

const name = 'HiveVibe Code Thread Preview'
const profile = process.env.HVC_THREAD_DATA_DIR
  ? resolve(process.env.HVC_THREAD_DATA_DIR)
  : join(app.getPath('appData'), name)
const page = join(__dirname, 'index.html')
app.setName(name)
mkdirSync(profile, { recursive: true, mode: 0o700 })
app.setPath('userData', profile)

let window: BrowserWindow | null = null
let conversation: Conversation | undefined
let quitting = false

function authorize(event: IpcMainInvokeEvent) {
  if (
    !window ||
    event.sender !== window.webContents ||
    event.senderFrame !== window.webContents.mainFrame ||
    event.senderFrame.url !== pathToFileURL(page).href
  ) {
    throw new Error('Invalid sender')
  }
}

function start() {
  const root = join(profile, 'thread')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const chat = new Conversation(
    new History(join(root, 'history.sqlite')),
    loadKernel(join(__dirname, 'turn.wasm')),
    piHarness(root),
    (turn) => {
      if (window && !window.isDestroyed()) window.webContents.send('thread:turn', turn)
    },
  )
  conversation = chat

  ipcMain.handle('thread:read', (event) => {
    authorize(event)
    return chat.read()
  })
  ipcMain.handle('thread:send', (event, text, after) => {
    authorize(event)
    return chat.send(text, after)
  })
  ipcMain.handle('thread:stop', (event, id) => {
    authorize(event)
    return chat.stop(id)
  })

  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { role: 'appMenu' },
      { role: 'editMenu' },
      {
        role: 'viewMenu',
        submenu: [
          { role: 'reload' },
          { type: 'separator' },
          { role: 'resetZoom' },
          { role: 'zoomIn' },
          { role: 'zoomOut' },
          { type: 'separator' },
          { role: 'togglefullscreen' },
        ],
      },
      { role: 'windowMenu' },
    ]),
  )

  const win = new BrowserWindow({
    title: name,
    width: 960,
    height: 780,
    minWidth: 390,
    minHeight: 360,
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#19191d' : '#ffffff',
    titleBarStyle: 'hiddenInset',
    titleBarOverlay: process.platform === 'darwin',
    trafficLightPosition: { x: 8, y: 13 },
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
      webviewTag: false,
    },
  })
  window = win
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event) => event.preventDefault())
  win.webContents.session.setPermissionRequestHandler((contents, permission, respond) => {
    respond(contents === win.webContents && permission === 'clipboard-sanitized-write')
  })
  win.webContents.session.setPermissionCheckHandler(
    (contents, permission) => contents === win.webContents && permission === 'clipboard-sanitized-write',
  )
  win.webContents.session.on('will-download', (event) => event.preventDefault())
  win.once('ready-to-show', () => win.show())
  win.once('closed', () => {
    window = null
  })
  return win.loadFile(page)
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore()
    window?.focus()
  })
  app.on('window-all-closed', () => app.quit())
  app.on('before-quit', (event) => {
    if (!conversation) return
    event.preventDefault()
    if (quitting) return
    quitting = true
    void conversation.close().finally(() => {
      conversation = undefined
      app.quit()
    })
  })
  app
    .whenReady()
    .then(start)
    .catch(() => {
      dialog.showErrorBox(
        '会話を開けませんでした',
        '保存先の空き容量とアクセス権、アプリのビルドを確認してください。',
      )
      app.quit()
    })
}
