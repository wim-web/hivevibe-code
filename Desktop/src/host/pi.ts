import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { activityLabel as safeLabel, ConversationError, UnconfirmedStart, type Harness } from './harness.ts'
import { validSelection, type Selection } from '../settings.ts'
import { attachmentPath } from './attachments.ts'
import { fastModels } from './catalog.ts'
import { otherAgentSkills, prepareKeyProfile } from './pi-launch.ts'
import { policy } from './pi-policy.ts'
import { inspectCommand } from './agent-call.ts'
import { memoryReadTool } from './memory.ts'
import { isRecord, runRpc, Steering, type RecordValue } from './pi-rpc.ts'

function activityLabel(tool: string, args: unknown) {
  const keys: Record<string, string> = {
    bash: 'command',
    powershell: 'command',
    inspect: 'command',
    read: 'path',
    edit: 'path',
    write: 'path',
    ls: 'path',
    grep: 'pattern',
    find: 'pattern',
  }
  const value = isRecord(args) && Object.hasOwn(keys, tool) ? args[keys[tool]!] : undefined
  const detail = typeof value === 'string' && value.trim().split(/[\r\n]/, 1)[0]
  return (detail ? tool + ' ' + detail : tool).slice(0, 200)
}

function providerError(message: unknown, selection?: Selection) {
  const detail = typeof message === 'string' ? message : ''
  if (/429|quota|rate.?limit|overloaded/i.test(detail)) {
    return new ConversationError('AIの利用上限に達したか、混み合っています。少し待って再送してください。')
  }
  if (
    /\b(?:unauthori[sz]ed|auth(?:entication|ori[sz]ation)?|unauthenticated|oauth|401|403|credential[s]?)\b|api[_ -]?key|log[ -]?in/i.test(
      detail,
    )
  ) {
    const name = selection ? selection.provider + ' / ' + selection.id : 'Pi 経由のモデル'
    return new ConversationError(
      name +
        ' への接続で認証エラーが発生しました。「設定 → 接続先とモデル」でこの担当の接続先を確認してください。',
    )
  }
  if (/network|connect|fetch|timed? ?out/i.test(detail)) {
    return new ConversationError('AIに接続できませんでした。ネットワークを確認してください。')
  }
  return new ConversationError('Piが依頼を処理できませんでした。モデルと認証を確認してください。')
}

export type ConfirmTool = (title: string, details: string) => Promise<boolean>
export function piHarness(
  cwd: string,
  confirmTool?: ConfirmTool,
  runtime?: { binary?: string; args: string[]; credential?: { name: string; value: string } },
): Harness {
  return {
    name: 'pi',
    async run({ prompt, session, signal: parentSignal, progress, options, scope, policy: run }) {
      const { permission = 'chat', selection, files = [] } = options ?? {}
      const tools = permission !== 'chat'
      const revoke = tools ? new AbortController() : undefined
      const signal = revoke ? AbortSignal.any([parentSignal, revoke.signal]) : parentSignal
      const extensionId = tools ? 'hvc-' + randomUUID() : undefined
      const dir = await mkdtemp(join(cwd, 'run-'))
      const file = resolve(dir, 'thread.jsonl')
      let model: string | null = null
      let activeModel: Selection | undefined
      let text = ''
      let sent = false
      let answered = false
      let disposition: 'started' | 'queued' | 'rejected' | undefined
      let agentStarted = false
      let confirmed = false
      let settled = false
      let aborted = false
      let needsAssistantStart = false
      const steering = new Steering()
      function confirmStart(send: (command: RecordValue) => boolean) {
        if (confirmed || signal.aborted || !agentStarted || disposition !== 'started') return
        confirmed = true
        run?.started?.(
          (input, receipt) => !settled && !signal.aborted && steering.submit(send, input, receipt),
        )
        if (revoke) run?.nativeStarted?.(() => revoke.abort())
        if (answered) progress({ type: 'reply', text, model })
      }

      function completion() {
        if (!settled || !disposition || steering.awaitingResponse) return
        if (!confirmed) throw new UnconfirmedStart()
        steering.finish('uncertain')
        if (failure) throw failure
        if (aborted || !answered) throw new ConversationError('Piの返答が完了しませんでした。')
        return 'done' as const
      }
      let failure: ConversationError | undefined
      let timer: NodeJS.Timeout | undefined
      function update() {
        timer = undefined
        progress({ type: 'update', text, model })
      }

      try {
        if (session) await writeFile(file, session, { mode: 0o600 })
        const args: string[] = [...(runtime?.args ?? [])]
        const inspect = tools && !!run?.readOnly && process.platform === 'darwin'
        const scopedTools = [
          ...(tools && run?.readOnly ? ['read', 'grep', 'find', 'ls'] : []),
          ...(inspect ? ['inspect'] : []),
          ...(run?.readMemory ? [memoryReadTool] : []),
        ]
        const toolArgs = tools
          ? [
              ...(scopedTools.length ? ['--tools', scopedTools.map((name) => '+' + name).join(',')] : []),
              ...(run?.readOnly ? ['--exclude-tools', 'bash,powershell,edit,write'] : []),
            ]
          : scopedTools.length
            ? ['--tools', scopedTools.join(',')]
            : ['--no-tools']
        if (runtime?.credential) {
          if (!selection) throw new ConversationError('認証するモデルを選び直してください。')
          await prepareKeyProfile(dir, selection.provider, tools)
        }
        const project = scope && scope.role !== 'assistant' ? scope.project : undefined
        const role =
          scope?.role === 'assistant' ? 'Assistant' : scope?.role === 'coordinator' ? 'Coordinator' : null
        if (role && !run?.system)
          args.push(
            '--append-system-prompt',
            role === 'Assistant'
              ? 'あなたはユーザー専属の Assistant です。プロジェクトを横断する相談を受けます。'
              : 'あなたは現在のプロジェクトの Coordinator です。担当プロジェクトの相談を受けます。',
          )
        if (selection)
          args.push('--model', selection.provider + '/' + selection.id, '--thinking', selection.effort)
        const fast = selection?.fast ?? false
        if (fast && (selection?.provider !== 'openai-codex' || !(await fastModels()).has(selection.id)))
          throw new ConversationError('このモデルではFastを使用できません。Standardを選んでください。')
        let ready = !tools && !fast && !run && !runtime?.credential
        if (!ready) {
          const path = join(dir, 'policy.mjs')
          await writeFile(
            path,
            policy(
              permission,
              fast,
              run,
              inspect,
              runtime?.credential && selection?.provider,
              extensionId,
              path,
            ),
            { mode: 0o600 },
          )
          args.push('-e', path)
        }
        const images = files
          .filter((f) => f.type.startsWith('image/'))
          .map((f) => ({ type: 'image', mimeType: f.type, data: f.data }))
        const requestText =
          [
            prompt,
            !tools && files.some((f) => f.type === 'file')
              ? 'ツールが無効のため、以下のローカルパスの内容は参照できません。読み取りが必要な場合は権限の変更を案内してください。'
              : '',
            ...files.map((f) => {
              if (f.type === 'text') return '添付ファイル ' + f.name + '\n' + f.data
              if (f.type === 'file')
                return '添付ファイル（ローカルパス） ' + JSON.stringify(attachmentPath(cwd, f))
              return ''
            }),
          ]
            .filter(Boolean)
            .join('\n\n') || '添付画像を確認してください。'
        const workingDirectory = run?.directory ?? project ?? (tools ? join(cwd, 'workspace') : cwd)
        if (!project && tools) await mkdir(workingDirectory, { recursive: true, mode: 0o700 })
        if (tools && !args.includes('--no-skills') && !args.includes('-ns'))
          args.push(...(await otherAgentSkills(workingDirectory)))
        await runRpc({
          cwd: workingDirectory,
          binary: runtime?.binary,
          credential: runtime?.credential,
          toolArgs,
          nativeResources: tools,
          spawned: run?.spawned,
          args,
          file,
          signal,
          receive(record, send) {
            if (record.type === 'extension_ui_request') {
              if (record.method === 'notify' && record.message === (extensionId ?? 'hvc-policy-ready'))
                ready = true
              if (record.method === 'notify' && record.message === 'hvc-credential-failed')
                throw new ConversationError(
                  'Pi に保存済みキーを設定できません。Pi のバージョンを確認してください。',
                )
              if (record.method === 'input' && typeof record.id === 'string' && record.id) {
                const response = { type: 'extension_ui_response', id: record.id }
                const target = record.placeholder
                const command = inspect && record.title === 'inspect'
                if (
                  !ready ||
                  !sent ||
                  signal.aborted ||
                  !run ||
                  (!command && (!run.readMemory || record.title !== memoryReadTool)) ||
                  typeof target !== 'string' ||
                  target.length > (command ? 256 * 1024 : 512)
                ) {
                  send({ ...response, cancelled: true })
                } else {
                  let params: unknown
                  try {
                    params = JSON.parse(target)
                  } catch {
                    send({ ...response, cancelled: true })
                    return
                  }
                  if (command) {
                    void inspectCommand(params, run, signal, workingDirectory, activeModel).then(
                      (result) => send({ ...response, value: JSON.stringify(result) }),
                      () => send({ ...response, cancelled: true }),
                    )
                  } else send({ ...response, value: JSON.stringify(run.readMemory!(params)) })
                }
              }
              if (
                tools &&
                ['select', 'editor'].includes(String(record.method)) &&
                typeof record.id === 'string'
              )
                send({ type: 'extension_ui_response', id: record.id, cancelled: true })
              if (record.method === 'confirm') {
                const respond = (confirmed: boolean) =>
                  send({ type: 'extension_ui_response', id: record.id, confirmed })
                if (
                  !ready ||
                  !tools ||
                  !sent ||
                  typeof record.title !== 'string' ||
                  typeof record.message !== 'string'
                )
                  respond(false)
                else if (extensionId && !record.title.startsWith(extensionId + ':')) {
                  const approval = run?.approveNative
                    ? run.approveNative(record.title, record.message, signal)
                    : confirmTool?.(record.title, record.message)
                  if (approval) void approval.then(respond, () => respond(false))
                  else respond(false)
                } else if (run) {
                  void run
                    .authorize(
                      extensionId ? record.title.slice(extensionId.length + 1) : record.title,
                      workingDirectory,
                      record.message,
                      signal,
                      activeModel,
                    )
                    .then(respond, () => respond(false))
                } else if (confirmTool)
                  void confirmTool(
                    extensionId ? record.title.slice(extensionId.length + 1) : record.title,
                    workingDirectory + '\n' + String(record.message),
                  ).then(respond, () => respond(false))
                else respond(false)
              }
              return
            }
            if (record.type === 'response') {
              if (record.command === 'steer') {
                steering.response(record)
                return completion()
              }
              if (sent && record.id === 'send' && record.command === 'prompt') {
                if (disposition) return
                if (record.success !== true) {
                  disposition = 'rejected'
                  throw providerError(record.error, activeModel ?? selection)
                }
                const value = isRecord(record.data) && record.data.disposition
                if (value === 'handled') {
                  disposition = 'rejected'
                  throw new ConversationError('Piがこの入力をコマンドとして処理しました。')
                }
                if (value !== 'started' && value !== 'queued') throw new UnconfirmedStart()
                disposition = value
                confirmStart(send)
                return completion()
              }
              if (record.id !== 'state' || record.command !== 'get_state' || sent) return
              if (record.success !== true) throw providerError(record.error, selection)
              const data = isRecord(record.data) ? record.data : {}
              if (
                data.sessionFile !== file ||
                (session && !(typeof data.messageCount === 'number' && data.messageCount > 0))
              ) {
                throw new ConversationError('前回の会話をPiで復元できなかったため、送信を止めました。')
              }
              if (!isRecord(data.model) || typeof data.model.id !== 'string') {
                throw new ConversationError(
                  'この担当のモデルが使えません。「設定 → 接続先とモデル」で認証とモデルの選択を確認してください。',
                )
              }
              if (!ready)
                throw new ConversationError('Piで権限または速度を設定できないため送信を止めました。')
              if (
                selection &&
                (selection.id !== data.model.id ||
                  selection.provider !== data.model.provider ||
                  data.thinkingLevel !== selection.effort)
              )
                throw new ConversationError(
                  '選んだモデルまたはEffortを利用できません。選択し直してください。',
                )
              if (fast && data.model.api !== 'openai-codex-responses')
                throw new ConversationError('Fastに対応しない接続先です。')
              if (images.length && Array.isArray(data.model.input) && !data.model.input.includes('image'))
                throw new ConversationError('画像に対応するモデルを選択してください。')
              const observed = {
                provider: data.model.provider,
                id: data.model.id,
                effort: data.thinkingLevel,
                fast,
              }
              if (validSelection(observed)) activeModel = observed
              model = data.model.id
              update()
              sent = true
              send({
                id: 'send',
                type: 'prompt',
                message: requestText,
                ...(images.length ? { images } : {}),
              })
              return
            }
            if (!sent) return
            if (record.type === 'agent_start') {
              agentStarted = true
              confirmStart(send)
            }
            const message = isRecord(record.message) ? record.message : null
            if (
              record.type === 'message_start' &&
              message?.role === 'user' &&
              steering.userMessage(message.content)
            ) {
              needsAssistantStart = true
              answered = false
              failure = undefined
              text = ''
            }
            if (record.type === 'message_start' && message?.role === 'assistant') {
              needsAssistantStart = false
              // A provider can retry after an unsuccessful attempt.
              if (typeof message.model === 'string') model = message.model
              failure = undefined
              text = ''
            }
            if (record.type === 'tool_execution_start' && typeof record.toolName === 'string') {
              clearTimeout(timer)
              timer = undefined
              const activity = safeLabel(activityLabel(record.toolName, record.args))
              const event = { type: 'update' as const, text, model, activity }
              progress(event)
            }
            if (record.type === 'message_update') {
              const part = record.assistantMessageEvent
              if (isRecord(part) && part.type === 'text_delta' && typeof part.delta === 'string') {
                text += part.delta
                timer ??= setTimeout(update, 50)
              }
            }
            if (record.type === 'message_end' && message?.role === 'assistant' && !needsAssistantStart) {
              clearTimeout(timer)
              timer = undefined
              const blocks = Array.isArray(message.content) ? message.content : []
              const final = blocks
                .filter(isRecord)
                .filter((b) => b.type === 'text' && typeof b.text === 'string')
                .map((b) => b.text)
                .join('\n\n')
              if (final) text = final
              if (message.stopReason === 'stop' && text.trim()) {
                answered = true
                if (confirmed) progress({ type: 'reply', text, model })
              } else {
                update()
                failure =
                  message.stopReason === 'length'
                    ? new ConversationError('返信がモデルの出力上限で中断されました。')
                    : providerError(message.errorMessage, activeModel ?? selection)
              }
            }
            if (record.type === 'agent_settled') {
              settled = true
              aborted = !!record.aborted
              return completion()
            }
          },
        })
        const data = await readFile(file)
        if (!data.length || (session && data.equals(session)))
          throw new ConversationError('Piの会話履歴が更新されませんでした。')
        return data
      } catch (error) {
        if (
          sent &&
          !confirmed &&
          disposition !== 'rejected' &&
          !signal.aborted &&
          !(error instanceof UnconfirmedStart)
        ) {
          throw new UnconfirmedStart(error instanceof ConversationError ? error.message : '')
        }
        throw error
      } finally {
        steering.finish('uncertain')
        clearTimeout(timer)
        await rm(dir, { recursive: true, force: true })
      }
    },
  }
}
