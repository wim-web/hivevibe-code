import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { ConversationError } from './harness.ts'

export type RecordValue = Record<string, unknown>
export function isRecord(x: unknown): x is RecordValue {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

function cliEnvironment() {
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
  return { ...env, PATH: [...new Set(path)].join(delimiter), PI_TELEMETRY: '0' }
}

interface RpcOptions {
  cwd: string
  file: string
  args?: string[]
  tools?: boolean
  signal: AbortSignal
  receive: (event: RecordValue, send: (command: RecordValue) => void) => 'done' | void
}

// Pi session events have no command ID. One process per Turn binds even late
// notifications to their original Turn and gives each attempt a private file.
export function runRpc({ cwd, file, signal, receive, args = [], tools = false }: RpcOptions): Promise<void> {
  const binary = process.env.HVC_PI_BINARY || 'pi'
  if (binary !== 'pi' && !isAbsolute(binary))
    throw new ConversationError('Piの実行ファイルは絶対パスで指定してください。')
  signal.throwIfAborted()
  const child = spawn(
    binary,
    [
      '--mode',
      'rpc',
      '--session',
      file,
      '--session-dir',
      dirname(file),
      '--offline',
      ...(tools ? ['--tools', 'read,edit,write,bash'] : ['--no-tools']),
      ...args,
      '--no-mcp',
      '--no-extensions',
      '--no-skills',
      '--no-context-files',
      '--no-prompt-templates',
      '--no-approve',
    ],
    {
      cwd,
      env: cliEnvironment(),
      stdio: ['pipe', 'pipe', 'ignore'],
      detached: process.platform !== 'win32',
    },
  )
  return new Promise((resolve, reject) => {
    let closing = false
    let failure: Error | undefined
    let killTimer: NodeJS.Timeout | undefined
    let drainTimer: NodeJS.Timeout | undefined
    const timeout = () => finish(new ConversationError('Piの応答が途切れました。接続を確認してください。'))
    let deadline = setTimeout(timeout, 30_000)

    function terminate() {
      if (!child.pid) return
      try {
        if (process.platform === 'win32') child.kill('SIGKILL')
        else process.kill(-child.pid, 'SIGKILL')
      } catch {
        /* Process group already exited. */
      }
    }

    function finish(error?: Error) {
      if (closing) return
      closing = true
      failure = error
      clearTimeout(deadline)
      child.stdin.end()
      killTimer = setTimeout(terminate, 1500)
    }

    function send(command: RecordValue) {
      if (!closing) child.stdin.write(JSON.stringify(command) + '\n')
    }
    function cancel() {
      send({ id: 'stop', type: 'abort' })
      finish(new ConversationError('停止しました。'))
    }
    const disconnected = () => finish(new ConversationError('Piとの接続が切れました。'))
    signal.addEventListener('abort', cancel, { once: true })
    child.once('error', () =>
      finish(new ConversationError('Piを起動できません。インストール先を確認してください。')),
    )
    child.stdin.on('error', disconnected)
    child.stdout.on('error', disconnected)
    child.once('exit', () => {
      // A wrapper's descendant may hold stdout open after Pi exits. Allow final
      // records to drain, then release the pipes so closing the app cannot hang.
      drainTimer = setTimeout(() => {
        terminate()
        child.stdin.destroy()
        child.stdout.destroy()
      }, 250)
    })
    child.once('close', (code) => {
      clearTimeout(deadline)
      clearTimeout(killTimer)
      clearTimeout(drainTimer)
      signal.removeEventListener('abort', cancel)
      if (failure) reject(failure)
      else if (!closing || code !== 0)
        reject(new ConversationError('Piが予期せず終了しました。Piのバージョンと設定を確認してください。'))
      else resolve()
    })

    // Split only on LF. Unicode separators such as U+2028 are valid text in JSON.
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let buffer = ''
    child.stdout.on('data', (chunk: Buffer) => {
      if (closing) return
      try {
        buffer += decoder.decode(chunk, { stream: true })
        let end
        while (!closing && (end = buffer.indexOf('\n')) !== -1) {
          const record: unknown = JSON.parse(buffer.slice(0, end))
          buffer = buffer.slice(end + 1)
          if (!isRecord(record) || typeof record.type !== 'string') throw new Error()
          clearTimeout(deadline)
          deadline = setTimeout(timeout, 180_000)
          if (receive(record, send) === 'done') finish()
        }
      } catch (error) {
        finish(
          error instanceof ConversationError
            ? error
            : new ConversationError('Piの応答を読み取れませんでした。'),
        )
      }
    })
    send({ id: 'state', type: 'get_state' })
  })
}
