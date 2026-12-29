import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  powerMonitor,
  safeStorage,
  type IpcMainInvokeEvent,
} from 'electron'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Workspace } from './workspace.ts'
import { History } from './history.ts'
import { loadKernel } from './kernel.ts'
import { attachmentStore } from './attachments.ts'
import { catalog } from './catalog.ts'
import { providerCatalog } from '../providers.ts'
import { createProviders } from './providers.ts'
import { providerVault } from './provider-vault.ts'
import { providerHarness } from './provider-harness.ts'
import { cliEnvironment } from './cli-environment.ts'
import { validOptions } from '../settings.ts'
import { projectRegistration } from './project-registration.ts'
import { readUsage } from './usage.ts'

const name = 'HiveVibe Code Thread Preview'
const profile = process.env.HVC_THREAD_DATA_DIR
  ? resolve(process.env.HVC_THREAD_DATA_DIR)
  : join(app.getPath('appData'), name)
const page = join(__dirname, 'index.html')
app.setName(name)
mkdirSync(profile, { recursive: true, mode: 0o700 })
app.setPath('userData', profile)

let window: BrowserWindow | null = null
let workspace: Workspace | undefined
let closeProjects: (() => Promise<void>) | undefined
let quitting = false
let promptReady = false
let promptSerial = 0
let activePrompt: number | undefined

function finishQuit() {
  if (!workspace || quitting) return
  quitting = true
  void Promise.allSettled([closeProjects?.(), workspace.close()]).then(() => {
    workspace = undefined
    app.quit()
  })
}

function respondToQuit(request: number, stop: boolean) {
  if (activePrompt === undefined || request !== activePrompt) return
  activePrompt = undefined
  if (stop === true) finishQuit()
}

// The red window button and macOS Quit must both ask before destroying the
// renderer. Only the host knows about every live job, including closed tabs.
function requestQuit(event: Electron.Event) {
  if (!workspace) return
  event.preventDefault()
  if (quitting || activePrompt !== undefined) return
  const count = workspace.runningCount
  if (!count || !window || window.isDestroyed()) return finishQuit()
  if (window.isMinimized()) window.restore()
  window.show()
  const request = ++promptSerial
  activePrompt = request
  if (promptReady && !window.webContents.isCrashed()) {
    window.webContents.send('quit:request', request)
    return
  }
  // A reload or renderer crash must not silently discard a running job.
  void dialog
    .showMessageBox(window, {
      type: 'warning',
      buttons: ['キャンセル', '中断して終了'],
      defaultId: 0,
      cancelId: 0,
      message: '実行中の会話が' + count + '件あります',
      detail: '終了すると担当の処理が止まります。途中の返答は残り、再起動後に「再送」でやり直せます。',
    })
    .then(
      ({ response }) => respondToQuit(request, response === 1),
      () => respondToQuit(request, false),
    )
}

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
  const files = attachmentStore(root)
  const db = new History(join(root, 'history.sqlite'))
  const vault = providerVault(db, safeStorage)
  const providers = createProviders({
    root,
    env: cliEnvironment(),
    vault,
    load: () => db.value('providers'),
    save: (value) => db.setValue('providers', value),
    pi: () => catalog(root),
    inUse: (id): boolean => chat.usesProvider(id),
    onBindingChanged: () => chat.providersChanged(),
  })
  const chat = new Workspace(
    db,
    loadKernel(join(__dirname, 'turn.wasm')),
    providerHarness(root, providers, async (tool, detail) => {
      if (!window || window.isDestroyed() || quitting || detail.length > 8000) return false
      const result = await dialog.showMessageBox(window, {
        type: 'question',
        message: tool + ' の実行を許可しますか？',
        detail,
        buttons: ['許可しない', '今回のみ許可'],
        defaultId: 0,
        cancelId: 0,
      })
      return result.response === 1
    }),
    (turn) => {
      if (window && !window.isDestroyed()) window.webContents.send('thread:turn', turn)
    },
    {
      memoryRoot: join(root, 'memory'),
      changed(view) {
        if (window && !window.isDestroyed()) window.webContents.send('thread:delegations', view)
      },
    },
  )
  workspace = chat
  let firstInventory: ReturnType<typeof providers.list> | undefined
  function initializeProviders() {
    return (firstInventory ??= providers.initial().catch((error) => {
      firstInventory = undefined
      throw error
    }))
  }
  const projects = projectRegistration(chat)
  closeProjects = projects.close

  ipcMain.handle('quit:ready', (event) => {
    authorize(event)
    promptReady = true
  })
  ipcMain.handle('quit:respond', (event, request, stop) => {
    authorize(event)
    respondToQuit(request, stop)
  })

  ipcMain.handle('thread:list', (event) => {
    authorize(event)
    return chat.list()
  })
  ipcMain.handle('thread:usage', (event) => {
    authorize(event)
    return readUsage()
  })
  ipcMain.handle('thread:role-settings', (event) => {
    authorize(event)
    return chat.roleSettings()
  })
  ipcMain.handle('thread:update-role-settings', (event, change) => {
    authorize(event)
    return chat.updateRoleSettings(change)
  })
  ipcMain.handle('thread:model', (event, id, selection) => {
    authorize(event)
    return chat.setThreadModel(id, selection)
  })
  ipcMain.handle('thread:consult', (event, id) => {
    authorize(event)
    chat.consult(id)
  })
  ipcMain.handle('thread:delegations', (event) => {
    authorize(event)
    return chat.delegations()
  })
  ipcMain.handle('thread:respond', (event, action) => {
    authorize(event)
    return chat.respond(action)
  })
  ipcMain.handle('providers:list', (event, refresh: unknown) => {
    authorize(event)
    return refresh || firstInventory ? providers.list(refresh === true) : initializeProviders()
  })
  ipcMain.handle('providers:update', (event, change) => {
    authorize(event)
    return providers.update(change)
  })
  ipcMain.handle('thread:catalog', async (event) => {
    authorize(event)
    try {
      return providerCatalog(await providers.list())
    } catch {
      return { models: [] }
    }
  })
  ipcMain.handle('projects:browse', async (event) => {
    authorize(event)
    const defaultPath = await projects.initialFolder(chat.roleSettings().startFolder)
    if (quitting || !window || window.isDestroyed()) return null
    const result = await dialog.showOpenDialog(window, {
      title: 'プロジェクトフォルダを選択',
      defaultPath,
      properties: ['openDirectory'],
    })
    const folder = result.filePaths[0]
    if (result.canceled || !folder || quitting) return null
    return folder
  })
  ipcMain.handle('projects:catalog', (event) => {
    authorize(event)
    return projects.catalog()
  })
  ipcMain.handle('projects:add', (event, request: unknown) => {
    authorize(event)
    return projects.add(request)
  })
  ipcMain.handle('projects:manage', (event, change: unknown) => {
    authorize(event)
    return projects.manage(change)
  })
  ipcMain.handle('projects:cancel', (event) => {
    authorize(event)
    return projects.cancel()
  })
  ipcMain.handle('thread:create', (event, scope) => {
    authorize(event)
    return chat.create(scope)
  })
  ipcMain.handle('thread:read', (event, threadId) => {
    authorize(event)
    return chat.read(threadId)
  })
  ipcMain.handle('thread:search', (event, query) => {
    authorize(event)
    return chat.search(query)
  })
  ipcMain.handle('thread:attachment', async (event, request) => {
    authorize(event)
    try {
      return await files.write(request)
    } catch {
      throw new Error('添付を保存できませんでした。保存先を確認してください。')
    }
  })
  ipcMain.handle(
    'thread:send',
    async (event, threadId, text, after, options, temporaryPermission, messageId, delivery) => {
      authorize(event)
      try {
        const initial = await initializeProviders()
        if (
          !options?.selection &&
          !providers.current() &&
          initial.entries.some((entry) => entry.status === 'checking')
        ) {
          await providers.list()
          if (!providers.current())
            return {
              ok: false,
              error: '利用できるモデルがありません。「接続先とモデル」で確認してください。',
            }
        }
      } catch {
        return { ok: false, error: '接続先を読み込めません。接続先とモデルの設定を確認してください。' }
      }
      if (quitting) return { ok: false, error: 'アプリを終了しています。' }
      if (activePrompt !== undefined) return { ok: false, error: '終了の確認を閉じてから送信してください。' }
      if (typeof text !== 'string' || (options !== undefined && !validOptions(options)))
        return { ok: false, error: '送信内容と設定を確認してください。' }
      if (!vault.safeInput(text, options))
        return { ok: false, error: '保存した認証情報が送信内容に含まれていないか確認してください。' }
      return files.send(options, () =>
        chat.send(threadId, text, after, options, temporaryPermission, messageId, delivery),
      )
    },
  )
  ipcMain.handle('thread:answer', (event, threadId, turnId, requestId, values) => {
    authorize(event)
    if (
      values !== null &&
      (!Array.isArray(values) ||
        values.length > 12 ||
        !values.every((answer: unknown) => {
          const parts = Array.isArray(answer) ? answer : [answer]
          return (
            parts.length <= 100 &&
            parts.every(
              (text: unknown) => typeof text === 'string' && text.length <= 4000 && vault.safeInput(text),
            )
          )
        }))
    )
      return { ok: false, error: '回答の内容を確認してください。' }
    return chat.answer(threadId, turnId, requestId, values)
  })
  ipcMain.handle('thread:stop', (event, threadId, turnId) => {
    authorize(event)
    return chat.stop(threadId, turnId)
  })

  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { role: 'appMenu' },
      { role: 'editMenu' },
      {
        role: 'viewMenu',
        submenu: [
          { role: 'reload' },
          {
            id: 'phone',
            label: 'スマホ表示',
            type: 'checkbox',
            click: (item) => window?.webContents.send('window:phone', item.checked),
          },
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
  const resume = () => {
    if (!win.isDestroyed()) win.webContents.send('system:resume')
  }
  powerMonitor.on('resume', resume)
  win.once('closed', () => powerMonitor.off('resume', resume))
  win.on('close', requestQuit)
  win.webContents.on('did-finish-load', () => {
    if (Menu.getApplicationMenu()?.getMenuItemById('phone')?.checked)
      win.webContents.send('window:phone', true)
  })
  const resetPrompt = () => {
    if (promptReady) activePrompt = undefined
    promptReady = false
    files.reset()
    void projects.cancel()
  }
  win.webContents.on('did-start-loading', resetPrompt)
  win.webContents.on('render-process-gone', resetPrompt)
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
  app.on('before-quit', requestQuit)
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
