import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import type { ProjectChange, RegisterProject, RegisterResult } from '../project-registration.ts'
import { GhqCheckoutLocation, ghqUnavailable } from './ghq.ts'
import { ProjectError, projectService } from './projects.ts'
import type { Workspace } from './workspace.ts'

const registrationFailed = 'プロジェクトを登録できませんでした。保存先と空き容量を確認してください。'
const closingError = 'アプリを終了しています。'
const acquiredFolder = (path: string) => '\n取得したフォルダは ' + path + ' です。'

type Folder = { path: string; identity: string }

function validInput(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= 8192 && !value.includes('\0')
}

function validName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 120 && !/\p{Cc}/u.test(value)
}

function validRequest(value: unknown): value is RegisterProject {
  if (!value || typeof value !== 'object') return false
  const { source, input, name } = value as Record<string, unknown>
  return (
    Object.keys(value).every((key) => ['source', 'input', 'name'].includes(key)) &&
    (source === 'folder' || source === 'ghq' || source === 'url') &&
    validInput(input) &&
    (name === undefined || validName(name))
  )
}

function validChange(value: unknown): value is ProjectChange {
  if (!value || typeof value !== 'object') return false
  const { kind, project, name, folder } = value as Record<string, unknown>
  if (!validInput(project)) return false
  const keys = Object.keys(value)
  if (kind === 'detach') return keys.every((key) => ['kind', 'project'].includes(key))
  return (
    kind === 'update' &&
    keys.every((key) => ['kind', 'project', 'name', 'folder'].includes(key)) &&
    validName(name) &&
    !!name.trim() &&
    (folder === undefined || validInput(folder))
  )
}

function sameFolder(folder: Folder, candidate: Folder | undefined) {
  return folder.identity === candidate?.identity || folder.path === candidate?.path
}

export function projectRegistration(
  workspace: Pick<Workspace, 'projectFolders' | 'project' | 'changeProject' | 'list'>,
  env?: NodeJS.ProcessEnv,
) {
  const projects = projectService(env)
  let acquisition: { controller: AbortController; done: Promise<RegisterResult> } | undefined
  let mutations = Promise.resolve()
  let closing = false

  function mutate(change: () => Promise<RegisterResult>) {
    const done = mutations.then(change)
    mutations = done.then(
      () => {},
      () => {},
    )
    return done
  }

  function projectFolders() {
    return Promise.all(
      workspace.projectFolders().map(async (entry) => ({
        ...entry,
        resolved: await projects.resolveFolder(entry.folder).catch(() => undefined),
      })),
    )
  }

  async function catalog() {
    try {
      const result = await projects.list()
      if (!result) return
      const registered = (await projectFolders()).filter((entry) => !entry.detached)
      const repositories = await Promise.all(
        result.repositories.map(async (repo) => {
          const folder = await projects.resolveFolder(repo.path).catch(() => undefined)
          const active = registered.some(
            (entry) => entry.folder === repo.path || (folder && sameFolder(folder, entry.resolved)),
          )
          return active ? { ...repo, registered: true } : repo
        }),
      )
      return { ...result, repositories }
    } catch {
      throw new Error('ghq の一覧を読み込めませんでした。ghq の設定を確認してください。')
    }
  }

  async function register(request: RegisterProject, signal?: AbortSignal): Promise<RegisterResult> {
    let acquired: string | undefined
    let checkoutResolved = false
    try {
      let path = request.input
      if (request.source === 'url') {
        const checkout = await projects.acquire(path, signal)
        path = checkout.path
        checkoutResolved = true
        if (checkout.cloned) acquired = path
      }
      return await mutate(async () => {
        const folder = await projects.resolveFolder(path)
        const entries = await projectFolders()
        const matches = entries.filter(
          (entry) => entry.folder === folder.path || sameFolder(folder, entry.resolved),
        )
        const existing = matches.find((entry) => !entry.detached) ?? matches[0]
        const project =
          existing?.project ??
          (entries.some((entry) => entry.project === folder.path)
            ? '/hvc-projects/' + randomUUID()
            : folder.path)
        signal?.throwIfAborted()
        if (closing) throw new ProjectError(closingError)
        const name = request.name?.trim() || (existing ? undefined : basename(folder.path) || folder.path)
        const opened = workspace.project(project, {
          ...(name ? { name } : {}),
          ...(project !== folder.path || (existing && existing.folder !== folder.path)
            ? { folder: folder.path }
            : {}),
        })
        return { ok: true, project, items: workspace.list(), openThreadId: opened.id }
      })
    } catch (error) {
      if (error instanceof GhqCheckoutLocation) {
        const message = signal?.aborted ? '取得を中止しました。' : registrationFailed
        return {
          ok: false,
          error: message + '\nghq の保存先は ' + error.root + ' です。',
          ...(signal?.aborted ? { cancelled: true } : {}),
        }
      }
      if (signal?.aborted)
        return {
          ok: false,
          cancelled: true,
          error: '取得を中止しました。' + (acquired ? acquiredFolder(acquired) : ''),
        }
      if (error instanceof ProjectError)
        return { ok: false, error: error.message + (acquired ? acquiredFolder(acquired) : '') }
      if (request.source === 'url' && !checkoutResolved) {
        const missing = error instanceof Error && error.message === ghqUnavailable
        return {
          ok: false,
          error: missing
            ? ghqUnavailable
            : 'リポジトリを取得できませんでした。Git URLと接続を確認してください。',
        }
      }
      return { ok: false, error: registrationFailed + (acquired ? acquiredFolder(acquired) : '') }
    }
  }

  function add(request: unknown): Promise<RegisterResult> {
    if (closing) return Promise.resolve({ ok: false, error: closingError })
    if (!validRequest(request))
      return Promise.resolve({ ok: false, error: '追加元、場所と名前を確認してください。' })
    if (request.source !== 'url') return register(request)
    if (acquisition) return Promise.resolve({ ok: false, error: '別のリポジトリを取得中です。' })
    const controller = new AbortController()
    const done = register(request, controller.signal).finally(() => {
      acquisition = undefined
    })
    acquisition = { controller, done }
    return done
  }

  function manage(change: unknown): Promise<RegisterResult> {
    if (!validChange(change))
      return Promise.resolve({ ok: false, error: 'プロジェクト、名前とフォルダを確認してください。' })
    return mutate(async () => {
      const { project } = change
      try {
        let next = change
        if (change.kind === 'update') {
          next = { ...change, name: change.name.trim() }
          if (change.folder !== undefined) {
            const folder = await projects.resolveFolder(change.folder)
            const entries = await projectFolders()
            if (
              entries.some(
                (entry) =>
                  entry.project !== project &&
                  (entry.folder === folder.path || sameFolder(folder, entry.resolved)),
              )
            ) {
              throw new ProjectError('このフォルダは別のプロジェクトに関連付けられています。')
            }
            next.folder = folder.path
          }
        }
        if (closing) throw new ProjectError(closingError)
        workspace.changeProject(next)
        return { ok: true, project, items: workspace.list() }
      } catch (error) {
        return {
          ok: false,
          error: error instanceof ProjectError ? error.message : 'プロジェクトの変更を保存できませんでした。',
        }
      }
    })
  }

  async function cancel() {
    acquisition?.controller.abort()
    await acquisition?.done
  }

  async function close() {
    closing = true
    projects.close()
    await Promise.all([cancel(), mutations])
  }

  return {
    add,
    cancel,
    catalog,
    manage,
    initialFolder: (folder?: string) => (folder ? projects.folder(folder).catch(() => undefined) : undefined),
    close,
  }
}
