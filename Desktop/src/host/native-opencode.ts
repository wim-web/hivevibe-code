import { randomBytes, randomUUID } from 'node:crypto'
import { chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { Readable } from 'node:stream'
import type { Selection } from '../settings.ts'
import type { NativeMode } from './native.ts'
import { ConversationError } from './harness.ts'
import { outputLimit, runNative } from './native-process.ts'

type Command = Omit<Parameters<typeof runNative>[0], 'args' | 'input'> & { input: string }
type RecordValue = Record<string, unknown>

function permissions(mode?: NativeMode) {
  if (mode === 'full') return { '*': 'allow' }
  if (mode === 'search') return { '*': 'deny', websearch: 'allow' }
  return { '*': 'deny' }
}
const failed = () =>
  new ConversationError('OpenCodeの応答に失敗しました。CLIのバージョンと認証を確認してください。')

function record(value: unknown): RecordValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return value as RecordValue
}

async function address(stdout: Readable) {
  let buffer = ''
  for await (const chunk of stdout.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    buffer += chunk.toString('utf8')
    const match = /(?:^|\n)opencode server listening on http:\/\/127\.0\.0\.1:(\d{1,5})\r?\n/i.exec(buffer)
    const port = Number(match?.[1])
    if (port > 0 && port <= 65535) {
      stdout.resume()
      return 'http://127.0.0.1:' + port
    }
    if (buffer.length > 32_768) throw failed()
  }
  throw failed()
}

async function* events(body: ReadableStream<Uint8Array>) {
  let buffer = ''
  const decoder = new TextDecoder()
  const reader = body.getReader()
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) return
      buffer += decoder.decode(value, { stream: true })
      if (buffer.length > outputLimit) throw failed()
      let separator
      while ((separator = /\r?\n\r?\n/.exec(buffer))) {
        const frame = buffer.slice(0, separator.index)
        buffer = buffer.slice(separator.index + separator[0].length)
        const data = frame
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5))
          .join('\n')
        if (data.trim()) yield record(JSON.parse(data))
      }
    }
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

async function localCredentials(
  command: Command,
  folder: string,
  home: string | undefined,
  mode: NativeMode | undefined,
  provider: string,
) {
  const env = command.env
  const userHome = env.HOME || homedir()
  const userData = isAbsolute(env.XDG_DATA_HOME ?? '')
    ? env.XDG_DATA_HOME!
    : join(userHome, '.local', 'share')
  const data = join(folder, 'data')
  const local = join(data, 'opencode')
  const source = join(home ?? join(userData, 'opencode'), 'auth.json')
  const destination = join(local, 'auth.json')
  await mkdir(local, { recursive: true, mode: 0o700 })
  try {
    if (mode === 'full') {
      const auth = await readFile(source, 'utf8').catch((error) => {
        if (error.code === 'ENOENT') return '{}'
        throw error
      })
      const key = env.OPENCODE_API_KEY
      const selected =
        provider === 'opencode' && key ? { type: 'api', key } : record(JSON.parse(auth))[provider]
      if (selected) await writeFile(destination, JSON.stringify({ [provider]: selected }), { mode: 0o600 })
      delete env.OPENCODE_API_KEY
    } else {
      await copyFile(source, destination)
      await chmod(destination, 0o600)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw failed()
  }
  // Only credentials cross into the private config. Config, project context and
  // user-installed plugins can execute outside the session permission check.
  for (const name of Object.keys(env)) {
    if (name.startsWith('OPENCODE_') && name !== 'OPENCODE_API_KEY') delete env[name]
  }
  Object.assign(env, {
    HOME: folder,
    XDG_CONFIG_HOME: join(folder, 'config'),
    XDG_DATA_HOME: data,
    XDG_STATE_HOME: join(folder, 'state'),
    XDG_CACHE_HOME: join(folder, 'cache'),
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      permission: permissions(mode),
      plugin: [],
      mcp: {},
      autoupdate: false,
      share: 'disabled',
    }),
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
    OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
  })
}

export async function openCodeReply(
  command: Command,
  selection: Selection,
  folder: string,
  home?: string,
  mode?: NativeMode,
) {
  await localCredentials(command, folder, home, mode, selection.id.split('/')[0]!)
  const password = randomBytes(32).toString('base64url')
  Object.assign(command.env, { OPENCODE_PASSWORD: password, OPENCODE_SERVER_PASSWORD: password })
  return runNative(
    { ...command, input: undefined, args: ['serve', '--hostname=127.0.0.1', '--port=0'] },
    async ({ stdout, exited, signal }) => {
      return Promise.race([
        address(stdout).then((base) =>
          runSession({ base, password, signal, selection, text: command.input, cwd: command.cwd }, mode),
        ),
        exited.then(() => {
          throw failed()
        }),
      ])
    },
  )
}

interface SessionOptions {
  base: string
  password?: string
  signal: AbortSignal
  selection: Selection
  text: string
  cwd?: string
  onStart?: () => void
}

export function openCodeSession(options: SessionOptions) {
  return runSession(options)
}

async function runSession(
  { base, password, signal, selection, text, cwd, onStart }: SessionOptions,
  mode?: NativeMode,
) {
  const headers = {
    ...(password ? { Authorization: 'Basic ' + Buffer.from('opencode:' + password).toString('base64') } : {}),
    'Content-Type': 'application/json',
  }
  const request = async (path: string, method = 'GET', body?: unknown) => {
    const result = await fetch(base + path, {
      method,
      headers,
      signal:
        method === 'DELETE'
          ? AbortSignal.timeout(1500)
          : AbortSignal.any([signal, AbortSignal.timeout(path === '/api/event' ? 180_000 : 10_000)]),
      redirect: 'error',
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!result.ok) {
      await result.body?.cancel()
      throw failed()
    }
    return result
  }

  const info = record(await (await request('/api/info')).json())
  if (typeof info.version !== 'string' || !/^2\./.test(info.version)) {
    throw new ConversationError('OpenCode 2が必要です。')
  }
  const body = (await request('/api/event')).body
  if (!body) throw failed()
  const updates = events(body)
  let session: string | undefined
  try {
    let event = await updates.next()
    while (!event.done && event.value.type !== 'server.connected') event = await updates.next()
    if (event.done) throw failed()

    const [providerID, ...segments] = selection.id.split('/')
    const rules = Object.entries(permissions(mode)).map(([action, effect]) => ({
      action,
      resource: '*',
      effect,
    }))
    const created = record(
      (
        await (
          await request('/api/session', 'POST', {
            title: 'HiveVibe Code',
            ...(cwd ? { location: { directory: cwd } } : {}),
            model: {
              providerID,
              id: segments.join('/'),
              ...(selection.effort !== 'off' ? { variant: selection.effort } : {}),
            },
            permissions: rules,
          })
        ).json()
      ).data,
    )
    if (typeof created.id !== 'string' || !/^ses_[\w-]+$/.test(created.id)) throw failed()
    session = '/api/session/' + encodeURIComponent(created.id)
    const confirmed = created.permissions
    if (
      !Array.isArray(confirmed) ||
      confirmed.length !== rules.length ||
      rules.some((rule, i) =>
        Object.entries(rule).some(([key, value]) => record(confirmed[i])[key] !== value),
      )
    ) {
      throw new ConversationError(
        mode
          ? 'OpenCodeのツール権限を確認できませんでした。'
          : 'OpenCodeの組み込みツールを無効にできませんでした。',
      )
    }
    onStart?.()
    const reply = await request(session + '/prompt', 'POST', {
      id: 'msg_hvc_' + randomUUID().replaceAll('-', ''),
      text,
    })
    await reply.body?.cancel()

    const texts = new Map<string, string>()
    let size = 0
    for await (const next of updates) {
      const data = record(next.data)
      if (data.sessionID !== created.id && record(data.form).sessionID !== created.id) continue
      if (
        next.type === 'session.tool.input.started' &&
        (mode === 'full' || (mode === 'search' && data.name === 'websearch'))
      ) {
        texts.clear()
      } else if (next.type === 'session.text.ended' && typeof data.text === 'string') {
        size += Buffer.byteLength(data.text)
        if (size > outputLimit) throw failed()
        texts.set(data.assistantMessageID + ':' + data.ordinal, data.text)
      } else if (next.type === 'session.execution.succeeded') {
        const result = [...texts.values()].join('\n')
        if (!result.trim()) throw failed()
        return result
      } else if (
        next.type === 'session.execution.failed' ||
        next.type === 'session.execution.interrupted' ||
        next.type === 'permission.asked' ||
        next.type === 'form.created' ||
        (typeof next.type === 'string' &&
          next.type.startsWith('session.tool.') &&
          mode !== 'full' &&
          (mode !== 'search' || (next.type === 'session.tool.input.started' && data.name !== 'websearch')))
      ) {
        throw failed()
      }
    }
    throw failed()
  } finally {
    await updates.return(undefined)
    if (session) {
      const result = await request(session, 'DELETE').catch(() => undefined)
      await result?.body?.cancel().catch(() => {})
    }
  }
}
