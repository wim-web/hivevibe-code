import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import type { Writable } from 'node:stream'
import { dirname, isAbsolute } from 'node:path'
import { cliEnvironment } from './cli-environment.ts'
import { ConversationError, type Steer, type SteerStatus } from './harness.ts'

export type RecordValue = Record<string, unknown>
export function isRecord(x: unknown): x is RecordValue {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

// Pi's "queued" response does not guarantee delivery (rpc-commands.md, steer).
export class Steering {
  private pending?: {
    id: string
    message: string
    queued: boolean
    seen: boolean
    receipt: Parameters<Steer>[1]
  }

  submit(
    send: (command: RecordValue) => boolean,
    input: Parameters<Steer>[0],
    receipt: Parameters<Steer>[1],
  ) {
    if (this.pending) return false
    const id = randomUUID()
    const message = 'HVC 軌道修正（版 ' + input.version + '・' + id + '）\n' + input.text
    this.pending = { id, message, queued: false, seen: false, receipt }
    if (send({ id, type: 'steer', message })) return true
    this.pending = undefined
    return false
  }

  response(record: RecordValue) {
    const pending = this.pending
    if (!pending || record.id !== pending.id) return
    if (record.success === true && isRecord(record.data) && record.data.disposition === 'queued') {
      pending.queued = true
      if (pending.seen) this.finish('received')
    } else {
      this.finish(
        !pending.seen &&
          (record.success === false || (isRecord(record.data) && record.data.disposition === 'handled'))
          ? 'rejected'
          : 'uncertain',
      )
    }
  }

  userMessage(content: unknown) {
    const pending = this.pending
    if (!pending || pending.seen) return false
    const text =
      Array.isArray(content) && content.length === 1 && isRecord(content[0]) && content[0].type === 'text'
        ? content[0].text
        : content
    if (text !== pending.message) return false
    pending.seen = true
    if (pending.queued) this.finish('received')
    return true
  }

  get awaitingResponse() {
    return !!this.pending && !this.pending.queued
  }

  finish(status: SteerStatus) {
    const pending = this.pending
    this.pending = undefined
    pending?.receipt(status)
  }
}

interface RpcOptions {
  cwd: string
  file: string
  binary?: string
  credential?: { name: string; value: string }
  args?: string[]
  toolArgs?: string[]
  nativeResources?: boolean
  nativeExtensions?: boolean
  spawned?(pid: number): void
  signal: AbortSignal
  receive: (event: RecordValue, send: (command: RecordValue) => boolean) => 'done' | void
}

// Pi session events have no command ID. One process per Turn binds even late
// notifications to their original Turn and gives each attempt a private file.
export function runRpc({
  cwd,
  file,
  signal,
  receive,
  args = [],
  toolArgs = ['--no-tools'],
  nativeResources = false,
  nativeExtensions = false,
  spawned,
  binary = process.env.HVC_PI_BINARY || 'pi',
  credential,
}: RpcOptions): Promise<void> {
  if (binary !== 'pi' && !isAbsolute(binary))
    throw new ConversationError('Piの実行ファイルは絶対パスで指定してください。')
  signal.throwIfAborted()
  const env: NodeJS.ProcessEnv = { ...cliEnvironment(), PI_TELEMETRY: '0' }
  if (credential) {
    env.PI_CODING_AGENT_DIR = dirname(file)
    delete env[credential.name]
  }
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
      ...toolArgs,
      ...args,
      ...(nativeExtensions ? [] : ['--no-mcp', '--no-extensions']),
      ...(nativeResources
        ? []
        : ['--no-skills', '--no-context-files', '--no-prompt-templates', '--no-approve']),
    ],
    {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'ignore', credential ? 'pipe' : 'ignore'],
      detached: process.platform !== 'win32',
    },
  )
  const stdin = child.stdin!
  const stdout = child.stdout!
  return new Promise((resolve, reject) => {
    let closing = false
    let failure: Error | undefined
    let killTimer: NodeJS.Timeout | undefined
    let drainTimer: NodeJS.Timeout | undefined
    const timeout = () => finish(new ConversationError('Piの応答が途切れました。接続を確認してください。'))
    let deadline = setTimeout(timeout, 30_000)
    const confirmations = new Set<unknown>()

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
      stdin.end()
      killTimer = setTimeout(terminate, 1500)
    }

    function send(command: RecordValue) {
      if (closing) return false
      if (
        command.type === 'extension_ui_response' &&
        confirmations.delete(command.id) &&
        !confirmations.size
      ) {
        deadline = setTimeout(timeout, 180_000)
      }
      stdin.write(JSON.stringify(command) + '\n')
      return true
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
    if (credential) {
      const pipe = child.stdio[3] as Writable
      pipe.on('error', disconnected)
      pipe.end(credential.value)
    }
    stdin.on('error', disconnected)
    stdout.on('error', disconnected)
    child.once('exit', () => {
      // A wrapper's descendant may hold stdout open after Pi exits. Allow final
      // records to drain, then release the pipes so closing the app cannot hang.
      drainTimer = setTimeout(() => {
        terminate()
        stdin.destroy()
        stdout.destroy()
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
    stdout.on('data', (chunk: Buffer) => {
      if (closing) return
      try {
        buffer += decoder.decode(chunk, { stream: true })
        let end
        while (!closing && (end = buffer.indexOf('\n')) !== -1) {
          const record: unknown = JSON.parse(buffer.slice(0, end))
          buffer = buffer.slice(end + 1)
          if (!isRecord(record) || typeof record.type !== 'string') throw new Error()
          clearTimeout(deadline)
          if (
            record.type === 'extension_ui_request' &&
            (record.method === 'confirm' || (record.method === 'input' && record.title === 'inspect'))
          ) {
            if (typeof record.id !== 'string' || !record.id || confirmations.has(record.id)) throw new Error()
            confirmations.add(record.id)
          }
          if (!confirmations.size) deadline = setTimeout(timeout, 180_000)
          else if (record.type === 'agent_settled')
            throw new ConversationError('操作の確認中に実行が終了しました。')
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
    try {
      if (child.pid) spawned?.(child.pid)
      send({ id: 'state', type: 'get_state' })
    } catch {
      finish(new ConversationError('実行情報を保存できませんでした。'))
    }
  })
}
