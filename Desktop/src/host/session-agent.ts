import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type {
  AgentHost,
  AgentOpenOptions,
  AgentSession,
  Question,
  Permission as AgentPermission,
} from './agents/agent-adapter.ts'
import { startMcpServer, toolJSON } from './agents/mcp-server.ts'
import type { AgentKind as Family } from '../providers.ts'
import type { AgentTelemetry } from '../thread.ts'
import { agentTelemetry } from './agent-telemetry.ts'
import { attachmentPath } from './attachments.ts'
import { activityLabel, ConversationError, type Harness, type RunPolicy } from './harness.ts'
import { memoryReadTool } from './memory.ts'
import { nativeEnv } from './native-process.ts'
import type { ProviderRuntime } from './providers.ts'
import type { Permission, Selection } from '../settings.ts'

type Input = Parameters<Harness['run']>[0]
export type OpenSession = (family: Family, options: AgentOpenOptions) => Promise<AgentSession>

export const openSession: OpenSession = async (family, options) => {
  switch (family) {
    case 'claude':
      return (await import('./agents/claude-agent.ts')).open(options)
    case 'codex':
      return (await import('./agents/codex-agent.ts')).open(options)
    case 'copilot':
      return (await import('./agents/copilot-agent.ts')).open(options)
    case 'opencode':
      return (await import('./agents/opencode-agent.ts')).open(options)
  }
}

const permissions: Record<Permission, AgentPermission> = {
  chat: 'supervised',
  ask: 'supervised',
  edit: 'autoAcceptEdits',
  auto: 'auto',
  full: 'fullAccess',
}

const header = 'hvc-session-v1\n'
function sessionRef(bytes?: Uint8Array) {
  if (!bytes || !Buffer.from(bytes.subarray(0, header.length)).equals(Buffer.from(header))) return
  try {
    const value = JSON.parse(Buffer.from(bytes.subarray(header.length)).toString())
    if (typeof value?.id === 'string' && value.id && typeof value.binding === 'string')
      return {
        id: value.id as string,
        binding: value.binding as string,
        instructionKey: typeof value.instructionKey === 'string' ? value.instructionKey : undefined,
      }
  } catch {}
  throw new ConversationError('保存したセッションを復元できません。')
}

async function memoryServer(read: NonNullable<RunPolicy['readMemory']>) {
  return startMcpServer({
    name: 'hvc_memory',
    tools: [
      {
        name: memoryReadTool,
        description:
          'Read the named note from the current scoped memory index using its exact key and version.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['key', 'version'],
          properties: {
            key: { type: 'string', pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$', maxLength: 64 },
            version: { type: 'integer', minimum: 1, maximum: 4294967295 },
          },
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
        call: (args) => toolJSON(read(args)),
      },
    ],
  })
}

function failure(family: Family, error: unknown) {
  if (error instanceof ConversationError) return error
  const detail = error instanceof Error ? error.message : String(error)
  const name = { codex: 'Codex', claude: 'Claude Code', copilot: 'GitHub Copilot', opencode: 'OpenCode' }[
    family
  ]
  const message = /429|rate.?limit|quota|usage limit/i.test(detail)
    ? 'の利用上限に達しました。時間をおいて再送してください。'
    : /401|403|oauth|authenticat|sign(ed)? (in|out)|login|api.?key/i.test(detail)
      ? 'の認証を確認してください。'
      : /model_not_found|unsupported model|unknown model|invalid model/i.test(detail)
        ? 'のモデルを選び直してください。'
        : /executable|not installed|not found on PATH/i.test(detail)
          ? 'の実行ファイルを確認してください。'
          : /network|connect|timeout|timed out/i.test(detail)
            ? 'との接続を確認してください。'
            : 'のセッションで応答を取得できませんでした。'
  return new ConversationError(name + message)
}

interface Config {
  family: Family
  runtime: ProviderRuntime
  root: string
  directory: string
  selection: Selection
  policy: RunPolicy
  generation?: number
  handoff(): string
  current(): boolean
}

interface ActiveTurn extends Pick<AgentHost, 'approve' | 'ask'> {
  policy: RunPolicy
  progress(status?: string): void
}

class Connection {
  readonly lifetime = new AbortController()
  readonly key: string
  client?: AgentSession
  id?: string
  active?: ActiveTurn
  memory?: Awaited<ReturnType<typeof memoryServer>>
  pid?: number
  telemetry?: AgentTelemetry
  private readonly resetTurnTelemetry: () => AgentTelemetry | undefined

  readonly host: AgentHost

  constructor(key: string, session?: string) {
    this.key = key
    this.id = session
    const { beginTurn, ...telemetryHost } = agentTelemetry((snapshot) => {
      this.telemetry = snapshot
      this.active?.progress()
    })
    this.resetTurnTelemetry = beginTurn
    this.host = {
      saveSession: (id) => {
        this.id = id
      },
      approve: async (request) => this.active?.approve(request) ?? false,
      ask: async (items, signal) => this.active?.ask(items, signal) ?? { status: 'cancelled' },
      notice: (level) => {
        if (level === 'warning') this.active?.progress('接続先の応答を確認中')
      },
      ...telemetryHost,
    }
  }

  beginTurn() {
    this.telemetry = this.resetTurnTelemetry()
  }

  async close() {
    this.active = undefined
    this.memory?.close()
    this.lifetime.abort()
    await this.client?.close().catch(() => {})
  }
}

const digest = (text: string) => createHash('sha256').update(text).digest('hex')

export class NativeSessions {
  private readonly open: OpenSession
  private readonly threads = new Map<string, Connection>()

  constructor(open: OpenSession) {
    this.open = open
  }

  async release(threadId: string) {
    const connection = this.threads.get(threadId)
    this.threads.delete(threadId)
    await connection?.close()
  }

  async close() {
    await Promise.all([...this.threads.keys()].map((id) => this.release(id)))
  }

  async turn(input: Input, config: Config) {
    const { family, runtime, root, directory, selection, policy, current } = config
    const permission = input.options?.permission ?? 'ask'
    const privateTurn = permission === 'chat'
    const named = selection.provider !== family
    if (
      !isAbsolute(directory) ||
      (named && !runtime.home) ||
      (runtime.home && !isAbsolute(runtime.home)) ||
      (family !== 'opencode' && (runtime.endpoint || runtime.key))
    )
      throw new ConversationError('接続先の設定と作業フォルダを確認してください。')
    const env = nativeEnv()
    if (family === 'codex' && named) {
      for (const key of [
        'OPENAI_API_KEY',
        'OPENAI_ACCESS_TOKEN',
        'OPENAI_BASE_URL',
        'CODEX_API_KEY',
        'CODEX_ACCESS_TOKEN',
      ])
        delete env[key]
    }
    const binding = JSON.stringify([
      selection.provider,
      runtime.home ?? '',
      directory,
      ...(runtime.endpoint ? [runtime.endpoint] : []),
    ])
    const previous = privateTurn ? undefined : sessionRef(input.session)
    const instructionKey = digest(policy.system)
    const sameRole = previous?.instructionKey === instructionKey
    // A resumed Claude session restores its original system prompt snapshot.
    const session =
      previous?.binding === binding && (family !== 'claude' || sameRole) ? previous.id : undefined
    const thread = privateTurn ? undefined : input.threadId
    const key = digest(
      JSON.stringify([
        binding,
        selection.id,
        selection.effort,
        selection.fast,
        Object.entries(selection.modelOptions ?? {}).sort(([a], [b]) => a.localeCompare(b)),
        config.generation,
        runtime.binary,
        runtime.args,
        runtime.key,
        permission,
        policy.readOnly,
        instructionKey,
        !!policy.readMemory,
      ]),
    )
    let existing = thread ? this.threads.get(thread) : undefined
    if (existing?.active) throw new ConversationError('この会話は実行中です。')
    if (thread && existing && (existing.key !== key || !session || existing.id !== session)) {
      await this.release(thread)
      existing = undefined
    }
    const connection = existing ?? new Connection(key, session)
    if (thread) this.threads.set(thread, connection)
    const signal = connection.lifetime.signal
    const cancel = () => connection.lifetime.abort()
    input.signal.addEventListener('abort', cancel, { once: true })
    let partial = ''
    let activity: string | undefined
    const progress = (status?: string) => {
      if (!privateTurn && current() && !signal.aborted)
        input.progress({
          type: 'update',
          text: partial,
          activity: status ?? activity,
          model: selection.id,
          telemetry: connection.telemetry,
        })
    }
    let question = ''
    const formatQuestions = (items: Question[]) =>
      items.map((q) => [q.prompt, ...(q.options ?? []).map((o) => '・' + o.label)].join('\n')).join('\n\n')
    const activeTurn: ActiveTurn = {
      policy,
      progress,
      approve: async ({ tool, details, title, reason }) => {
        if (privateTurn || signal.aborted || !current()) return false
        const detail = [title, details, reason].filter(Boolean).join('\n')
        const accepted = await policy.approveNative?.(tool, detail, signal)
        return !!accepted && connection.active === activeTurn && current() && !signal.aborted
      },
      ask: async (questions, requestSignal) => {
        if (privateTurn || signal.aborted || !current()) return { status: 'cancelled' }
        if (input.ask)
          return input.ask(questions, requestSignal ? AbortSignal.any([signal, requestSignal]) : signal)
        question = formatQuestions(questions)
        return { status: 'cancelled' }
      },
    }
    connection.beginTurn()
    connection.active = activeTurn
    let completed = false
    try {
      input.signal.throwIfAborted()
      if (!current()) throw new ConversationError('接続先が変更されました。')
      const files = input.options?.files ?? []
      const images = files
        .filter((f) => f.type.startsWith('image/'))
        .map((f) => ({ mimeType: f.type, data: f.data }))
      const text = [
        input.prompt,
        ...files.flatMap((f) =>
          f.type === 'text'
            ? ['添付ファイル ' + f.name + '\n' + f.data]
            : f.type === 'file'
              ? ['添付ファイル ' + JSON.stringify(attachmentPath(root, f))]
              : [],
        ),
      ]
        .filter(Boolean)
        .join('\n\n')
      if (!connection.client) {
        if (!privateTurn && policy.readMemory) {
          connection.memory = await memoryServer(
            (target) =>
              connection.active?.policy.readMemory?.(target) ?? { ok: false, reason: 'unavailable' },
          )
        }
        signal.throwIfAborted()
        connection.client = await this.open(family, {
          cwd: directory,
          model: selection.id,
          effort: selection.effort,
          modelOptions:
            family === 'claude'
              ? { fastMode: selection.fast }
              : family === 'codex'
                ? { serviceTier: selection.fast ? 'priority' : 'default' }
                : selection.modelOptions,
          permission: permissions[permission],
          session,
          instructions: policy.system,
          resumeInstructions: sameRole ? '' : policy.system,
          readOnly: policy.readOnly,
          privateTurn,
          runtime: {
            binaryPath: runtime.binary,
            env,
            home: runtime.home,
            namedClaude: family === 'claude' && named,
            launchArgs: family === 'codex' ? undefined : runtime.args.join(' '),
            serverUrl: runtime.endpoint,
            serverPassword: runtime.key,
          },
          mcp: connection.memory ? [connection.memory.config] : undefined,
          host: connection.host,
          signal,
          spawned: (pid) => {
            connection.pid = pid
            connection.active?.policy.spawned?.(pid)
          },
          onFileChange: (path) => connection.active?.policy.onFileChange?.(path),
        })
      } else if (connection.pid) policy.spawned?.(connection.pid)
      const client = connection.client
      signal.throwIfAborted()
      await client.prepare?.()
      signal.throwIfAborted()
      if (!current()) throw new ConversationError('接続先が変更されました。')
      if (images.length && !client.supportsImages)
        throw new ConversationError('選択したモデルは画像を利用できません。')
      const active = client
      policy.started?.(
        !privateTurn && active.steer
          ? (instruction, receipt) => {
              if (connection.active !== activeTurn || signal.aborted || !current()) return false
              let received = false
              void active.steer!({
                text: instruction.text,
                interrupt: true,
                onAccepted: () => {
                  if (connection.active !== activeTurn || received || signal.aborted || !current())
                    return false
                  received = true
                  partial = ''
                  receipt('received')
                  return true
                },
              }).then(
                (ok) => {
                  if (!received) receipt(ok ? 'received' : 'rejected')
                },
                () => {
                  if (!received) receipt('uncertain')
                },
              )
              return true
            }
          : undefined,
      )
      if (!privateTurn)
        policy.nativeStarted?.(() => {
          if (connection.active === activeTurn) cancel()
        })
      signal.throwIfAborted()
      const transfer = !!input.session && (privateTurn ? !!input.history : !session || client.lostSession)
      const prefix = transfer ? config.handoff() : ''
      const prompt = prefix + text
      const mentions = privateTurn
        ? { from: 0, to: 0 }
        : { from: prefix.length, to: prefix.length + input.prompt.length }
      const result = await client.turn({
        text: prompt,
        context: policy.turnContext,
        images,
        signal,
        mentions,
        onText: (reply) => {
          activity = undefined
          partial = reply
          progress()
        },
        onActivity: (label) => {
          activity = activityLabel(label)
          progress()
        },
      })
      signal.throwIfAborted()
      if (!current()) throw new ConversationError('接続先が変更されました。')
      if (result.error && !question) throw failure(family, result.error)
      const asynchronous = result.asyncQuestions?.length ? formatQuestions(result.asyncQuestions) : ''
      const questions = [question, asynchronous].filter(Boolean).join('\n\n')
      const reply = result.text.trim() ? result.text : ''
      if (!reply && !questions) throw new ConversationError('モデルから返答が届きませんでした。')
      const telemetry = privateTurn ? undefined : connection.telemetry
      if (input.scope && questions)
        input.progress({ type: 'reply', text: reply, questions, model: selection.id, telemetry })
      else
        input.progress({
          type: 'reply',
          text: [reply, questions].filter(Boolean).join('\n\n'),
          model: selection.id,
          telemetry,
        })
      if (privateTurn) return input.session ?? new Uint8Array()
      if (!connection.id) throw new ConversationError('会話のセッションを保存できませんでした。')
      completed = true
      return Buffer.from(header + JSON.stringify({ binding, id: connection.id, instructionKey }))
    } catch (error) {
      if (input.signal.aborted) throw input.signal.reason
      if (signal.aborted)
        throw new ConversationError('権限または依頼の状態が変わったため実行を停止しました。')
      throw failure(family, error)
    } finally {
      input.signal.removeEventListener('abort', cancel)
      connection.active = undefined
      if (!thread || !completed) {
        if (thread && this.threads.get(thread) === connection) this.threads.delete(thread)
        await connection.close()
      }
    }
  }
}
