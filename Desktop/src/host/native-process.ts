import { spawn } from 'node:child_process'
import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Readable } from 'node:stream'
import { cliEnvironment } from './cli-environment.ts'
import { ConversationError } from './harness.ts'

export const outputLimit = 4 * 1024 * 1024
const replyTimeout = 180_000

interface Command {
  binary: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  input?: string
  label: string
  signal: AbortSignal
  onStart?: (pid: number) => void
}

interface Running {
  stdout: Readable
  exited: Promise<number | null>
  signal: AbortSignal
}

export function cancelled() {
  return new DOMException('停止しました。', 'AbortError')
}

export function nativeEnv(source: NodeJS.ProcessEnv = cliEnvironment()) {
  return Object.fromEntries(
    Object.entries(source).filter(
      ([key]) =>
        !/^(HVC_|PI_|GIT_|BASH_ENV$|ENV$|ZDOTDIR$|PWD$|OLDPWD$|INIT_CWD$|CODEX_THREAD_ID$|CODEX_INTERNAL_ORIGINATOR_OVERRIDE$|CLAUDECODE$|CLAUDE_CODE_(SSE_PORT|ENTRYPOINT|SESSION_ID|HOST_SESSION_ID|CHILD_SESSION|SESSION_ATTENDED|MESSAGING_SOCKET|MESSAGING_TOKEN)$|ELECTRON_RUN_AS_NODE$|NODE_OPTIONS$|NODE_PATH$|BROWSER$)/.test(
          key,
        ),
    ),
  )
}

export function homePath(path: string, env: NodeJS.ProcessEnv) {
  const home = env.HOME || homedir()
  return path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path
}

function inside(directory: string, path: string) {
  const part = relative(directory, path)
  return !part || (!isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep))
}

function trusted(path: string, project: string | undefined, explicit: boolean, executable: boolean) {
  try {
    const real = realpathSync(path)
    if (project && (inside(project, resolve(path)) || inside(project, real))) return false
    accessSync(real, constants.X_OK)
    const stat = statSync(real)
    if (executable ? !stat.isFile() : !stat.isDirectory()) return false
    for (const candidate of new Set([resolve(path), real])) {
      for (let item = candidate; ; item = dirname(item)) {
        const { uid, mode } = statSync(item)
        const ours = process.getuid?.()
        if (ours !== undefined && uid !== 0 && uid !== ours) return false
        if (mode & 0o022 && !(item !== candidate && mode & 0o1000 && explicit)) return false
        if (existsSync(join(item, '.git'))) return false
        if (item === dirname(item)) break
      }
    }
    return true
  } catch {
    return false
  }
}

export function nativeBinary(
  configured: string | undefined,
  kind: string,
  directory: string,
  env: NodeJS.ProcessEnv,
) {
  const project = existsSync(directory) ? realpathSync(directory) : resolve(directory)
  const home = env.HOME || homedir()
  const restricted = project === resolve(home) || project === resolve('/') ? undefined : project
  const name = homePath(configured ?? kind, env)
  if (!isAbsolute(name) && !/^[\w.-]+$/.test(name)) return
  const folders = [
    ...(env.PATH ?? '').split(delimiter),
    ...['.local/bin', '.bun/bin', '.volta/bin', '.npm-global/bin', '.local/share/aquaproj-aqua/bin'].map(
      (p) => join(home, p),
    ),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ]
  const allowed = [...new Set(folders)].filter(
    (folder) => isAbsolute(folder) && trusted(folder, restricted, false, false),
  )
  env.PATH = allowed.join(delimiter)
  const candidates = isAbsolute(name) ? [name] : allowed.map((folder) => join(folder, name))
  return candidates.find((path) => trusted(path, restricted, isAbsolute(name), true))
}

const active = new Set<() => void>()
function terminateAll() {
  for (const stop of active) stop()
}

export async function runNative<T>(options: Command, consume: (run: Running) => Promise<T>): Promise<T> {
  const { binary, args, cwd, env, input, label, signal, onStart } = options
  if (signal.aborted) throw cancelled()
  const unavailable = () =>
    new ConversationError(label + 'を起動できません。実行ファイルと設定を確認してください。')
  const disconnected = () => new ConversationError(label + 'との接続が切れました。')
  const detached = process.platform !== 'win32'
  let child
  try {
    child = spawn(binary, args, {
      cwd,
      env,
      detached,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    })
  } catch {
    throw unavailable()
  }

  const stop = () => {
    if (!child.pid) return
    try {
      if (detached) process.kill(-child.pid, 'SIGKILL')
      else child.kill('SIGKILL')
    } catch {}
  }
  if (!active.size) process.once('exit', terminateAll)
  active.add(stop)

  const abort = new AbortController()
  let reject!: (error: Error) => void
  const failed = new Promise<never>((_, fail) => {
    reject = fail
  })
  const cancel = () => reject(cancelled())
  signal.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(
    () => reject(new ConversationError(label + 'の応答が時間内に完了しませんでした。')),
    replyTimeout,
  )
  let drain: NodeJS.Timeout | undefined
  let release: NodeJS.Timeout | undefined
  const exited = new Promise<number | null>((done) => child.once('close', done))
  child.once('exit', () => {
    drain = setTimeout(() => {
      stop()
      release = setTimeout(() => {
        child.stdout.destroy()
        child.stdin.destroy()
      }, 250)
    }, 250)
  })
  child.once('error', () => reject(unavailable()))
  child.stdout.on('error', () => reject(disconnected()))
  // A nonzero exit can close stdin before consuming it. Preserve the exit failure.
  child.stdin.on('error', () => {})

  try {
    if (signal.aborted) cancel()
    child.once('spawn', () => {
      try {
        if (signal.aborted || child.pid === undefined) return
        onStart?.(child.pid)
        if (!signal.aborted) child.stdin.end(input)
      } catch {
        reject(disconnected())
      }
    })
    return await Promise.race([consume({ stdout: child.stdout, exited, signal: abort.signal }), failed])
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
    abort.abort()
    stop()
    child.stdin.destroy()
    child.stdout.destroy()
    await exited
    clearTimeout(drain)
    clearTimeout(release)
    active.delete(stop)
    if (!active.size) process.removeListener('exit', terminateAll)
  }
}

export async function stdoutText(stdout: Readable, label: string) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of stdout as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > outputLimit) throw new ConversationError(label + 'の応答が大きすぎます。')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}
