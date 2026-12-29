import { constants } from 'node:fs'
import { access, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { projectQuery } from '../project-search.ts'
import { cliEnvironment } from './cli-environment.ts'
import { createGhq, projectHome } from './ghq.ts'

export class ProjectError extends Error {}

export function projectService(env: NodeJS.ProcessEnv = cliEnvironment()) {
  const ghq = createGhq(env)
  const home = projectHome(env)
  const shutdown = new AbortController()

  async function resolveFolder(input: string) {
    const expanded = (path: string) =>
      path === '~' || path.startsWith('~/') ? join(home, path.slice(1)) : path
    const raw = expanded(input)
    const trimmed = expanded(input.trim())
    if (!isAbsolute(trimmed) || input.includes('\0'))
      throw new ProjectError('フォルダの絶対パスを入力してください。')
    try {
      const canonical = await realpath(isAbsolute(raw) ? raw : trimmed).catch((error) => {
        if (raw === trimmed || !isAbsolute(raw)) throw error
        return realpath(trimmed)
      })
      const location = await stat(canonical, { bigint: true })
      if (!location.isDirectory()) throw new ProjectError('フォルダを選んでください。')
      await access(canonical, constants.R_OK | constants.X_OK)
      return { path: canonical, identity: `${location.dev}:${location.ino}` }
    } catch (error) {
      if (error instanceof ProjectError) throw error
      throw new ProjectError('フォルダを開けませんでした。パスとアクセス権を確認してください。')
    }
  }

  async function acquire(input: string, signal?: AbortSignal) {
    const query = projectQuery(input)
    if (query.kind !== 'remote') {
      throw new ProjectError(query.kind === 'invalid' ? query.message : 'Git URLを入力してください。')
    }
    const result = await ghq.get(
      query.remote,
      signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal,
    )
    return { path: result.repository.path, cloned: result.cloned }
  }

  async function list() {
    const catalog = await ghq.list(shutdown.signal)
    if (!catalog) return
    const repositories = await Promise.all(
      catalog.repositories.map(async (repo) => ({
        ...repo,
        path: await realpath(repo.path).catch(() => repo.path),
      })),
    )
    return { ...catalog, repositories: [...new Map(repositories.map((repo) => [repo.path, repo])).values()] }
  }

  return {
    list,
    resolveFolder,
    folder: async (input: string) => (await resolveFolder(input)).path,
    acquire,
    close: () => shutdown.abort(),
  }
}
