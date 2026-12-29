import { realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { projectQuery } from '../project-search.ts'
import { cliEnvironment } from './cli-environment.ts'
import { createGhq, projectHome } from './ghq.ts'

export function projectService(env: NodeJS.ProcessEnv = cliEnvironment()) {
  const ghq = createGhq(env)
  const home = projectHome(env)
  const shutdown = new AbortController()
  async function folder(input: string) {
    const query = projectQuery(input)
    let path: string
    if (query.kind === 'folder') {
      path = query.path.startsWith('~') ? join(home, query.path.slice(1)) : query.path
    } else if (query.kind === 'remote') {
      path = (await ghq.get(query.remote, shutdown.signal)).path
    } else {
      throw new Error('フォルダのパスかGit URLを入力してください。')
    }
    const canonical = await realpath(path)
    if (!(await stat(canonical)).isDirectory()) throw new Error('フォルダを選んでください。')
    return canonical
  }
  async function list() {
    const catalog = await ghq.list()
    if (!catalog) return
    await Promise.all(
      catalog.repositories.map(async (repo) => {
        repo.path = await realpath(repo.path).catch(() => repo.path)
      }),
    )
    return catalog
  }
  return { list, folder, close: () => shutdown.abort() }
}
