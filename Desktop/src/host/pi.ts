import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ConversationError, type Harness } from './harness.ts'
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

export function piHarness(cwd: string): Harness {
  return {
    name: 'pi',
    async run({ prompt, session, signal, progress }) {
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
        await runRpc({
          cwd,
          file,
          signal,
          receive(record, send) {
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
                model = data.model.id
                update()
                sent = true
                send({ id: 'send', type: 'prompt', message: prompt })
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
