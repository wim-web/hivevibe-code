import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { agentCall, decodeAgentSession, encodeAgentSession } from './agent-call.ts'
import { ConversationError, type Harness } from './harness.ts'
import { nativeReply, type NativeMode } from './native.ts'
import { openCodeSession } from './native-opencode.ts'
import { piHarness, type ConfirmTool } from './pi.ts'
import { piKeyEnvironment, type ProviderRuntime, type createProviders } from './providers.ts'
import { agentKind } from '../providers.ts'
import {
  modelKey,
  offeredPermissions,
  type Attachment,
  type Selection,
  type Permission,
} from '../settings.ts'
import { isRecord } from './pi-rpc.ts'
import { directReviewContext, reviewOperation } from './owner-scope.ts'

type Input = Parameters<Harness['run']>[0]
type Inventory = Pick<ReturnType<typeof createProviders>, 'current' | 'list' | 'runtime'> & {
  generation?: (id: string) => number
}

function nativeMode(
  runtime: ProviderRuntime,
  permission: Permission,
  readOnly: boolean,
): NativeMode | undefined {
  const kind = runtime.entry.kind
  if (kind === 'local' || kind === 'pi' || runtime.endpoint || permission === 'chat') return
  if (permission === 'full') {
    if (!readOnly) return 'full'
    if (kind === 'codex') return 'read'
  }
  if (kind !== 'copilot') return 'search'
}

function handoff(input: Input) {
  const turns = input.history?.()
  if (!turns) throw new ConversationError('前回の会話を復元できません。元の接続先を確認してください。')
  return turns.flatMap((t) =>
    t.phase === 'completed' && t.reply?.text ? [{ user: t.prompt.text, assistant: t.reply.text }] : [],
  )
}

async function localReply(
  runtime: ProviderRuntime,
  selection: Selection,
  text: string,
  onStart: () => void,
  signal: AbortSignal,
  images: Attachment[],
) {
  const endpoint = new URL((runtime.endpoint ?? '') + '/chat/completions')
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) ||
    !['http:', 'https:'].includes(endpoint.protocol) ||
    endpoint.username ||
    endpoint.password
  ) {
    throw new ConversationError('ローカルモデルの接続先を確認してください。')
  }
  const limit = runtime.entry.preferences.contextWindow
  if (limit && text.length > limit * 4)
    throw new ConversationError('ローカルモデルのコンテキスト上限を確認してください。')
  const content = images.length
    ? [
        { type: 'text', text },
        ...images.map((i) => ({
          type: 'image_url',
          image_url: { url: 'data:' + i.type + ';base64,' + i.data },
        })),
      ]
    : text
  const response = await fetch(endpoint, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'Content-Type': 'application/json',
      ...(runtime.key ? { Authorization: 'Bearer ' + runtime.key } : {}),
    },
    signal: AbortSignal.any([signal, AbortSignal.timeout(180000)]),
    body: JSON.stringify({ model: selection.id, messages: [{ role: 'user', content }], stream: false }),
  })
  if (!response.ok)
    throw new ConversationError(
      'ローカルモデルが応答できません。「接続先とモデル」でURLとモデルを確認してください。',
    )
  onStart()
  const data: unknown = await response.json()
  const message = isRecord(data) && Array.isArray(data.choices) && data.choices[0]?.message
  if (!isRecord(message) || typeof message.content !== 'string' || !message.content.trim())
    throw new ConversationError('ローカルモデルから本文が届きませんでした。')
  return message.content
}

export function providerHarness(
  root: string,
  providers: Inventory,
  confirm: ConfirmTool,
  runNative: typeof nativeReply = nativeReply,
): Harness {
  const harness: Harness = {
    name: 'pi',
    current: providers.current,
    generation: providers.generation,
    async run(input) {
      const { signal, policy, session } = input
      const selection = input.options?.selection ?? providers.current() ?? (await providers.list()).current
      if (!selection)
        throw new ConversationError(
          '利用できるモデルがありません。「設定 → 接続先とモデル」で接続先を確認してください。',
        )
      const generation = providers.generation?.(selection.provider)
      const current = () => providers.generation?.(selection.provider) === generation && !signal.aborted
      const runtime = await providers.runtime(selection.provider).catch(() => {
        throw new ConversationError('接続先の設定や認証情報を読み取れません。設定で再確認してください。')
      })
      const verify = () => {
        signal.throwIfAborted()
        if (!current()) throw new ConversationError('接続先の設定が変更されたため、処理を中断しました。')
      }
      verify()
      if (!runtime || !runtime.entry.enabled || runtime.entry.id !== selection.provider)
        throw new ConversationError(
          'この担当の接続先は使えません。「設定 → 接続先とモデル」で接続を確認してください。',
        )
      const { entry } = runtime
      if (entry.status !== 'ready')
        throw new ConversationError(
          entry.name + '　' + (entry.detail || 'この担当の接続先を確認してください。'),
        )
      const model = entry.models.find((m) => modelKey(m) === modelKey(selection))
      const defaultEffort = entry.kind === 'claude' && selection.effort === 'off'
      if (
        !model ||
        (!defaultEffort && !model.levels.includes(selection.effort)) ||
        (selection.fast && !model.supportsFast)
      )
        throw new ConversationError(
          entry.name + ' で選択したモデルや推論設定が利用できません。担当のモデルを選び直してください。',
        )
      signal.throwIfAborted()
      const options = { ...(input.options ?? { permission: 'ask' as const, files: [] }), selection }
      const direct = session && decodeAgentSession(session)
      const name = entry.kind === 'pi' && piKeyEnvironment(selection.provider)
      const credential = name && runtime.key ? { name, value: runtime.key } : undefined
      const directory = policy?.directory ?? join(root, 'workspace')
      if (!policy?.directory) await mkdir(directory, { recursive: true, mode: 0o700 })
      if (entry.kind !== 'local' && entry.kind !== 'pi' && agentKind(entry.id) !== entry.kind)
        throw new ConversationError('接続先が変更されています。選び直してください。')
      const effectivePolicy = policy ?? {
        system: '本人から依頼された範囲内で作業し、質問には直接答えてください。',
        directory,
        readOnly: false,
        authorize: async (tool: string, _target: string, content: string) => {
          if (!current() || options.permission === 'chat') return false
          if (
            options.permission === 'full' ||
            (options.permission === 'edit' && tool !== 'bash' && tool !== 'inspect')
          )
            return true
          if (
            options.permission === 'auto' &&
            offeredPermissions(selection.provider).includes('auto') &&
            (await reviewOperation(
              harness,
              undefined,
              selection,
              directReviewContext(input.prompt, input.history?.().at(-1)),
              signal,
              directory,
              { tool, target: directory, content },
            ))
          )
            return current()
          return current() && (await confirm(tool, directory + '\n' + content)) && current()
        },
      }
      verify()
      if (entry.kind === 'pi' && !credential) {
        const pi = piHarness(root, confirm, { binary: runtime.binary, args: runtime.args })
        const previous = direct ? handoff(input) : []
        const prompt = previous.length
          ? '同じ会話で交わした過去の発言です。今回の指示とは区別してください。\n' +
            JSON.stringify(previous) +
            '\n\n今回の発言\n' +
            input.prompt
          : input.prompt
        return pi.run({
          ...input,
          options,
          policy: effectivePolicy,
          prompt,
          session: direct ? undefined : session,
        })
      }
      const images = options.files.filter((f) => f.type.startsWith('image/'))
      if (images.length) {
        if (entry.kind !== 'local' || !entry.preferences.images)
          throw new ConversationError(
            'この接続先では画像を送信できません。画像に対応する接続先を選択してください。',
          )
        options.files = options.files.filter((f) => !f.type.startsWith('image/'))
      }
      const mode = nativeMode(runtime, options.permission, effectivePolicy.readOnly)
      const nativeTools = mode === 'full' || mode === 'read'
      return agentCall(
        {
          ...input,
          options,
          policy: effectivePolicy,
          session: session && !direct ? encodeAgentSession(handoff(input)) : session,
        },
        {
          root,
          selection,
          tools: !nativeTools && (entry.kind !== 'local' || !!entry.preferences.tools),
          reply: async (text, onStart) => {
            verify()
            if (entry.kind === 'local') return localReply(runtime, selection, text, onStart, signal, images)
            if (entry.kind === 'opencode' && runtime.endpoint) {
              if (!/^[\w.-]+\/[\w][\w./:+-]*$/.test(selection.id))
                throw new ConversationError('OpenCode のモデルは「接続先/モデル」で指定してください。')
              return openCodeSession({
                base: runtime.endpoint,
                password: runtime.key,
                selection,
                signal,
                text,
                onStart,
              })
            }
            if (credential) {
              const pi = piHarness(root, undefined, {
                binary: runtime.binary,
                args: runtime.args,
                credential,
              })
              let reply = ''
              let child: number | undefined
              await pi.run({
                prompt: text,
                signal,
                options: { selection, permission: 'chat', files: [] },
                session: undefined,
                policy: {
                  system: '指定された形式で返答してください。',
                  readOnly: true,
                  authorize: async () => false,
                  spawned: (pid) => {
                    child = pid
                  },
                  started: () => onStart(child),
                },
                progress: (p) => {
                  if (p.type === 'reply') reply = p.text
                },
              })
              return reply
            }
            if (nativeTools && policy?.nativeStarted) {
              const access = new AbortController()
              return runNative({
                runtime,
                selection,
                text,
                directory,
                mode,
                onFileChange: policy.onFileChange,
                signal: AbortSignal.any([signal, access.signal]),
                onStart: (pid) => {
                  onStart(pid)
                  policy.nativeStarted?.(() => access.abort())
                },
              })
            }
            return runNative({ runtime, selection, text, signal, directory, onStart, mode })
          },
        },
      )
    },
  }
  return harness
}
