import { useRef, useState, type RefObject } from 'react'
import { MAX_INPUT, type TaskDelivery } from '../thread.ts'
import type { SendOptions } from '../settings.ts'
import { Button, TextArea, FileInput } from './shared/controls.tsx'
import { Icon } from './shared/icons.tsx'
import { Preferences, type ScopedPreferences } from './model-picker.tsx'
import { discard, readAttachments } from './attachments.ts'
import { usePhone } from './device.ts'

interface Props {
  input: RefObject<HTMLTextAreaElement | null>
  draft: string
  edit: (value: string) => void
  send: (mode?: TaskDelivery) => void
  delivery?: TaskDelivery
  stop?: () => void
  reservation?: { queued?: number }
  pending: boolean
  placeholder: string
  model: string | null
  error: string
  options: SendOptions
  scoped?: ScopedPreferences
  update: (patch: Partial<SendOptions>) => void
  report: (message: string) => void
}
export function Composer({
  input,
  draft,
  edit,
  send,
  delivery = 'queue',
  stop,
  reservation,
  pending,
  placeholder,
  model,
  error,
  options,
  scoped,
  update,
  report,
}: Props) {
  const phone = usePhone()
  const picker = useRef<HTMLInputElement>(null)
  const [reading, setReading] = useState(false)
  const { files } = options
  async function select(next: File[]) {
    setReading(true)
    try {
      update({ files: await readAttachments(next, files, window.thread.attachment) })
    } catch (e) {
      report(e instanceof Error ? e.message : '添付を読み込めませんでした。')
    } finally {
      setReading(false)
    }
  }
  const busy = pending || reading
  const hasContent = !!draft.trim() || files.length > 0
  const adding = !!stop && !!reservation && hasContent
  const canInterrupt = files.length === 0 && !scoped?.temporaryPermission && !reservation?.queued
  const mode = canInterrupt ? delivery : 'queue'
  const opposite = mode === 'queue' ? 'interrupt' : 'queue'
  const action = mode === 'queue' ? '次の実行に予約' : '割り込む'
  function submit(invert: boolean) {
    if (busy || !hasContent) return
    if (!stop) send()
    else if (reservation) send(invert && canInterrupt ? opposite : mode)
  }
  const prefs = (
    <Preferences options={options} update={update} last={model} scoped={scoped} pending={pending} />
  )
  return (
    <footer className="composer-area">
      {error && (
        <div role="alert" className="notice failed">
          {error}
        </div>
      )}
      <div className="composer">
        {adding && (
          <div className="correction-method">
            <span>{action}</span>
            {canInterrupt ? (
              <Button
                variant="plain"
                label={opposite === 'interrupt' ? '今回だけ割り込む' : '今回だけ予約'}
                shortcut={phone ? undefined : '⌘⏎'}
                disabled={busy}
                onClick={() => submit(true)}
              >
                {opposite === 'interrupt' ? '今回だけ割り込む' : '今回だけ予約'}
              </Button>
            ) : (
              <span className="delegation-hint">
                {files.length ? '添付あり' : scoped?.temporaryPermission ? '権限の指定あり' : '先に予約あり'}
              </span>
            )}
          </div>
        )}
        {files.length > 0 && (
          <div className="atts">
            {files.map((file, i) => (
              <span className="att" key={i}>
                <Icon name="file" size={14} />
                <span className="ellipsis">{file.name}</span>
                <Button
                  icon="close"
                  size={14}
                  label={file.name + 'を外す'}
                  disabled={busy}
                  onClick={() => {
                    discard(file)
                    update({ files: files.filter((_, n) => n !== i) })
                  }}
                />
              </span>
            ))}
          </div>
        )}
        <div className="composer-row">
          <FileInput field={picker} select={select} />
          <Button
            label="ファイルを添付"
            icon="file"
            size={phone ? 20 : 18}
            busy={reading}
            disabled={pending}
            onClick={() => picker.current?.click()}
          />
          <TextArea
            ref={input}
            autoFocus={!phone}
            aria-label="メッセージ"
            value={draft}
            maxLength={MAX_INPUT}
            placeholder={placeholder}
            onChange={(e) => edit(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
              if (!phone && e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                if (!e.repeat) submit(e.metaKey)
              } else if (e.key === 'Escape' && !e.repeat) stop?.()
            }}
          />
          {!phone && prefs}
          {!phone && !adding && (
            <Button icon="mic" label="話す" unavailable="このプレビューでは利用できません" />
          )}
          <Button
            label={adding ? action : stop ? '停止' : '送信'}
            icon={stop && !adding ? 'stop' : 'send'}
            variant="send"
            size={phone ? 19 : 17}
            stroke={2.4}
            busy={pending}
            disabled={stop && !adding ? false : busy || !hasContent}
            onClick={(e) => (stop && !adding ? stop() : submit(e.metaKey))}
            shortcut={phone ? undefined : stop && !adding ? 'Esc' : '⏎'}
          />
        </div>
        {phone && prefs}
      </div>
    </footer>
  )
}
