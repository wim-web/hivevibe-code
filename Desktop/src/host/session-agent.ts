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
import { attachmentPath } from './attachments.ts'
import { activityLabel, ConversationError, type Harness, type RunPolicy } from './harness.ts'
import { memoryReadTool } from './memory.ts'
import { nativeEnv } from './native-process.ts'
import type { ProviderRuntime } from './providers.ts'
import type { Permission, Selection } from '../settings.ts'

type Input = Parameters<Harness['run']>[0]
type Family = 'claude' | 'codex'
export type OpenSession = (family: Family, options: AgentOpenOptions) => Promise<AgentSession>

export const openSession: OpenSession = async (family, options) => {
  const adapter =
    family === 'codex' ? await import('./agents/codex-agent.ts') : await import('./agents/claude-agent.ts')
  return adapter.open(options)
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
  const name = family === 'codex' ? 'Codex' : 'Claude Code'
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

export async function sessionTurn(
  input: Input,
  config: {
    family: Family
    runtime: ProviderRuntime
    root: string
    directory: string
    selection: Selection
    policy: RunPolicy
    open: OpenSession
    handoff: () => string
    current: () => boolean
  },
) {
  const { family, runtime, root, directory, selection, policy, open, current } = config
  const permission = input.options?.permission ?? 'ask'
  const privateTurn = permission === 'chat'
  const named = selection.provider !== family
  if (
    !isAbsolute(directory) ||
    (named && !runtime.home) ||
    (runtime.home && !isAbsolute(runtime.home)) ||
    runtime.endpoint ||
    runtime.key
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
  const binding = JSON.stringify([selection.provider, runtime.home ?? '', directory])
  const previous = privateTurn ? undefined : sessionRef(input.session)
  let session = previous?.binding === binding ? previous.id : undefined
  const context = policy.turnContext
  const stable =
    context && policy.system.endsWith(context) ? policy.system.slice(0, -context.length) : policy.system
  const instructionKey = createHash('sha256').update(stable).digest('hex')
  const resumeInstructions =
    context && previous?.instructionKey === instructionKey
      ? '今回のHVC参照データ。以前の依頼状態はこの内容で更新する。\n' + context
      : policy.system
  const controller = new AbortController()
  const signal = AbortSignal.any([input.signal, controller.signal])
  let partial = ''
  const progress = (activity?: string) => {
    if (!privateTurn && current() && !signal.aborted)
      input.progress({ type: 'update', text: partial, activity, model: selection.id })
  }
  let question = ''
  const formatQuestions = (items: Question[]) =>
    items.map((q) => [q.prompt, ...(q.options ?? []).map((o) => '・' + o.label)].join('\n')).join('\n\n')
  const host: AgentHost = {
    saveSession: (id) => {
      session = id
    },
    approve: async ({ tool, details, title, reason }) => {
      if (privateTurn || signal.aborted || !current()) return false
      const detail = [title, details, reason].filter(Boolean).join('\n')
      const accepted = await policy.approveNative?.(tool, detail, signal)
      return !!accepted && current() && !signal.aborted
    },
    ask: async (questions, requestSignal) => {
      if (privateTurn || signal.aborted || !current()) return { status: 'cancelled' }
      if (input.ask)
        return input.ask(questions, requestSignal ? AbortSignal.any([signal, requestSignal]) : signal)
      question = formatQuestions(questions)
      return { status: 'cancelled' }
    },
    notice: (level) => {
      if (level === 'warning') progress('接続先の応答を確認中')
    },
    contextUsage() {},
    contextCompaction() {},
    resumeCompactionDismissed() {},
    contextWindow() {},
    subagent() {},
    subagentMessage() {},
    subagentActivity() {},
    backgroundTasks() {},
  }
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
  let client: AgentSession | undefined
  const memory = !privateTurn && policy.readMemory ? await memoryServer(policy.readMemory) : undefined
  try {
    signal.throwIfAborted()
    if (!current()) throw new ConversationError('接続先が変更されました。')
    client = await open(family, {
      cwd: directory,
      model: selection.id,
      effort: selection.effort,
      modelOptions:
        family === 'claude'
          ? { fastMode: selection.fast }
          : { serviceTier: selection.fast ? 'priority' : 'default' },
      permission: permissions[permission],
      session,
      instructions: policy.system,
      resumeInstructions,
      readOnly: policy.readOnly,
      privateTurn,
      runtime: {
        binaryPath: runtime.binary,
        env,
        home: runtime.home,
        namedClaude: family === 'claude' && named,
        launchArgs: family === 'claude' ? runtime.args.join(' ') : undefined,
      },
      mcp: memory ? [memory.config] : undefined,
      host,
      signal,
      spawned: policy.spawned,
      onFileChange: policy.onFileChange,
    })
    signal.throwIfAborted()
    if (!current()) throw new ConversationError('接続先が変更されました。')
    if (images.length && !client.supportsImages)
      throw new ConversationError('選択したモデルは画像を利用できません。')
    await client.prepare?.()
    signal.throwIfAborted()
    const active = client
    policy.started?.(
      !privateTurn && active.steer
        ? (instruction, receipt) => {
            if (signal.aborted || !current()) return false
            let received = false
            void active.steer!({
              text: instruction.text,
              interrupt: true,
              onAccepted: () => {
                if (received || signal.aborted || !current()) return false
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
    if (!privateTurn) policy.nativeStarted?.(() => controller.abort())
    signal.throwIfAborted()
    const transfer = !!input.session && (privateTurn ? !!input.history : !session || client.lostSession)
    const prefix = transfer ? config.handoff() : ''
    const prompt = prefix + text
    const mentions = privateTurn
      ? { from: 0, to: 0 }
      : { from: prefix.length, to: prefix.length + input.prompt.length }
    const result = await client.turn({
      text: prompt,
      images,
      signal,
      mentions,
      onText: (reply) => {
        partial = reply
        progress()
      },
      onActivity: (label) => progress(activityLabel(label)),
    })
    signal.throwIfAborted()
    if (!current()) throw new ConversationError('接続先が変更されました。')
    if (result.error && !question) throw failure(family, result.error)
    const asynchronous = result.asyncQuestions?.length ? formatQuestions(result.asyncQuestions) : ''
    const questions = [question, asynchronous].filter(Boolean).join('\n\n')
    const reply = result.text.trim() ? result.text : ''
    if (!reply && !questions) throw new ConversationError('モデルから返答が届きませんでした。')
    if (input.scope && questions)
      input.progress({ type: 'reply', text: reply, questions, model: selection.id })
    else
      input.progress({
        type: 'reply',
        text: [reply, questions].filter(Boolean).join('\n\n'),
        model: selection.id,
      })
    if (privateTurn) return input.session ?? new Uint8Array()
    if (!session) throw new ConversationError('会話のセッションを保存できませんでした。')
    return Buffer.from(header + JSON.stringify({ binding, id: session, instructionKey }))
  } catch (error) {
    if (input.signal.aborted) throw input.signal.reason
    if (controller.signal.aborted)
      throw new ConversationError('権限または依頼の状態が変わったため実行を停止しました。')
    throw failure(family, error)
  } finally {
    try {
      await client?.close()
    } finally {
      memory?.close()
    }
  }
}
