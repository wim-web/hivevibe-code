import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ConversationError, type Harness } from './harness.ts'
import { attachmentPath } from './attachments.ts'
import { fastModels } from './catalog.ts'
import { policy } from './pi-policy.ts'
import { isRecord, runRpc } from './pi-rpc.ts'

function providerError(message: unknown) {
  const detail = typeof message === 'string' ? message : ''
  if (/auth|api.?key|401|403|log.?in|credential/i.test(detail)) {
    return new ConversationError('Piの認証を確認し、ターミナルでログインしてから再送してください。')
  }
  if (/429|quota|rate.?limit|overloaded/i.test(detail)) {
    return new ConversationError('AIの利用上限に達したか、混み合っています。少し待って再送してください。')
  }
  if (/network|connect|fetch|timed? ?out/i.test(detail)) {
    return new ConversationError('AIに接続できませんでした。ネットワークを確認してください。')
  }
  return new ConversationError('Piが依頼を処理できませんでした。モデルと認証を確認してください。')
}

export type ConfirmTool = (title: string, details: string) => Promise<boolean>
export function piHarness(cwd: string, confirmTool?: ConfirmTool): Harness {
  return {
    name: 'pi',
    async run({ prompt, session, signal, progress, options, scope }) {
      const dir = await mkdtemp(join(cwd, 'run-'))
      const file = join(dir, 'thread.jsonl')
      let model: string | null = null
      let text = ''
      let sent = false
      let answered = false
      let failure: ConversationError | undefined
      let timer: NodeJS.Timeout | undefined
      function update() {
        timer = undefined
        progress({ type: 'update', text, model })
      }

      try {
        if (session) await writeFile(file, session, { mode: 0o600 })
        const { permission = 'chat', selection, files = [] } = options ?? {}
        const args: string[] = []
        const tools = permission !== 'chat'
        const project = scope && scope.role !== 'assistant' ? scope.project : undefined
        const role =
          scope?.role === 'assistant' ? 'Assistant' : scope?.role === 'coordinator' ? 'Coordinator' : null
        if (role)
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
        let ready = !tools && !fast
        if (!ready) {
          const path = join(dir, 'policy.mjs')
          await writeFile(path, policy(permission, fast), { mode: 0o600 })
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
        const workingDirectory = project ?? (tools ? join(cwd, 'workspace') : cwd)
        if (!project && tools) await mkdir(workingDirectory, { recursive: true, mode: 0o700 })
        await runRpc({
          cwd: workingDirectory,
          tools,
          args,
          file,
          signal,
          receive(record, send) {
            if (record.type === 'extension_ui_request') {
              if (record.method === 'notify' && record.message === 'hvc-policy-ready') ready = true
              if (record.method === 'confirm') {
                const respond = (confirmed: boolean) =>
                  send({ type: 'extension_ui_response', id: record.id, confirmed })
                if (!ready || !tools || !confirmTool || !sent) respond(false)
                else
                  void confirmTool(
                    String(record.title),
                    workingDirectory + '\n' + String(record.message),
                  ).then(respond, () => respond(false))
              }
              return
            }
            if (record.type === 'response') {
              if (record.success !== true) throw providerError(record.error)
              const data = isRecord(record.data) ? record.data : {}
              if (record.id === 'state' && record.command === 'get_state' && !sent) {
                if (session && !(typeof data.messageCount === 'number' && data.messageCount > 0)) {
                  throw new ConversationError('前回の会話をPiで復元できなかったため、送信を止めました。')
                }
                if (!isRecord(data.model) || typeof data.model.id !== 'string') {
                  throw new ConversationError(
                    'ターミナルでPiにログインし、モデルを選んでから再送してください。',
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
                model = data.model.id
                update()
                sent = true
                send({
                  id: 'send',
                  type: 'prompt',
                  message: requestText,
                  ...(images.length ? { images } : {}),
                })
              } else if (record.command === 'prompt' && data.disposition === 'handled') {
                throw new ConversationError('Piがこの入力をコマンドとして処理しました。')
              }
              return
            }
            if (!sent) return
            const message = isRecord(record.message) ? record.message : null
            if (record.type === 'message_start' && message?.role === 'assistant') {
              // A provider can retry after an unsuccessful attempt.
              if (typeof message.model === 'string') model = message.model
              failure = undefined
              text = ''
            }
            if (record.type === 'message_update') {
              const part = record.assistantMessageEvent
              if (isRecord(part) && part.type === 'text_delta' && typeof part.delta === 'string') {
                text += part.delta
                timer ??= setTimeout(update, 50)
              }
            }
            if (record.type === 'message_end' && message?.role === 'assistant') {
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
                progress({ type: 'reply', text, model })
              } else {
                update()
                failure =
                  message.stopReason === 'length'
                    ? new ConversationError('返信がモデルの出力上限で中断されました。')
                    : providerError(message.errorMessage)
              }
            }
            if (record.type === 'agent_settled') {
              if (failure) throw failure
              if (record.aborted || !answered) throw new ConversationError('Piの返答が完了しませんでした。')
              return 'done'
            }
          },
        })
        const data = await readFile(file)
        if (!data.length || (session && data.equals(session)))
          throw new ConversationError('Piの会話履歴が更新されませんでした。')
        return data
      } finally {
        clearTimeout(timer)
        await rm(dir, { recursive: true, force: true })
      }
    },
  }
}
