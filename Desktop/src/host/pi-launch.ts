import { existsSync } from 'node:fs'
import { readFile, realpath, symlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { isRecord } from './pi-rpc.ts'

const piHome = () => resolve(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'))

async function readSettings(path: string) {
  try {
    const value: unknown = JSON.parse(await readFile(path, 'utf8'))
    if (isRecord(value)) return value
  } catch {}
  return {}
}

// Tools can read these files, so the model catalog contains only a non-secret bootstrap value.
export async function prepareKeyProfile(dir: string, provider: string, tools: boolean) {
  await writeFile(
    join(dir, 'models.json'),
    JSON.stringify({ providers: { [provider]: { apiKey: 'hvc-awaiting-credential' } } }),
    { mode: 0o600 },
  )
  if (!tools) return
  const home = piHome()
  for (const name of [
    'extensions',
    'themes',
    'mcp.json',
    'npm',
    'git',
    'packages',
    'skills',
    'prompts',
    'AGENTS.override.md',
    'AGENTS.md',
    'AGENTS.MD',
    'CLAUDE.md',
    'CLAUDE.MD',
    'SYSTEM.md',
    'APPEND_SYSTEM.md',
    'trust.json',
  ]) {
    const source = join(home, name)
    if (existsSync(source)) await symlink(source, join(dir, name))
  }
  const settings = await readSettings(join(home, 'settings.json'))
  // Relative resources resolve beside the user's settings, including local package sources.
  function resource(value: unknown): unknown {
    if (typeof value !== 'string' || !value || value.startsWith('!')) return value
    const marker = /^[+-]/.exec(value)?.[0] ?? ''
    const path = value.slice(marker.length)
    if (!path || isAbsolute(path) || /^(?:~|[a-z][a-z0-9+.-]*:|git@)/i.test(path)) return value
    return marker + resolve(home, path)
  }
  for (const name of ['extensions', 'skills', 'prompts', 'themes']) {
    if (Array.isArray(settings[name])) settings[name] = settings[name].map(resource)
  }
  if (Array.isArray(settings.packages)) {
    settings.packages = settings.packages.map((entry) =>
      isRecord(entry) ? { ...entry, source: resource(entry.source) } : resource(entry),
    )
  }
  await writeFile(join(dir, 'settings.json'), JSON.stringify(settings), {
    mode: 0o600,
  })
}

// Pi discovers .pi and .agents on its own. Production also includes Claude and Codex skills.
export async function otherAgentSkills(directory: string) {
  const home = piHome()
  const rule = await readSettings(join(home, 'trust.json'))
  const cwd = await realpath(directory)
  let trusted: boolean | undefined
  for (let folder = cwd; ; folder = dirname(folder)) {
    const decision = rule[folder]
    if (typeof decision === 'boolean') {
      trusted = decision
      break
    }
    if (dirname(folder) === folder) break
  }
  trusted ??= (await readSettings(join(home, 'settings.json'))).defaultProjectTrust === 'always'
  const paths = new Set<string>()
  const add = (folder: string) => {
    for (const agent of ['.claude', '.codex']) {
      const path = join(folder, agent, 'skills')
      if (existsSync(path)) paths.add(path)
    }
  }
  if (trusted) {
    for (let folder = cwd; ; folder = dirname(folder)) {
      add(folder)
      if (dirname(folder) === folder || existsSync(join(folder, '.git'))) break
    }
  }
  add(homedir())
  return [...paths].flatMap((path) => ['--skill', path])
}
