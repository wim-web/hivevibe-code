import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'

export function cliEnvironment() {
  // Finder does not normally inherit the shell's PATH or Aqua configuration.
  const env = { ...process.env }
  delete env.NODE_OPTIONS
  delete env.ELECTRON_RUN_AS_NODE
  const config = join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'aquaproj-aqua', 'aqua.yaml')
  if (!env.AQUA_GLOBAL_CONFIG && existsSync(config)) env.AQUA_GLOBAL_CONFIG = config
  const path = [
    ...(env.PATH ?? '').split(delimiter).filter(isAbsolute),
    ...[
      '.local/bin',
      '.local/share/aquaproj-aqua/bin',
      '.local/share/mise/shims',
      '.bun/bin',
      '.volta/bin',
      '.npm-global/bin',
    ].map((dir) => join(homedir(), dir)),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ]
  return { ...env, PATH: [...new Set(path)].join(delimiter) }
}
