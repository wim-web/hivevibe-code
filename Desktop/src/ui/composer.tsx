import { useRef, useState, type RefObject } from 'react'
import { MAX_INPUT } from '../thread.ts'
import type { SendOptions } from '../settings.ts'
import { Button, TextArea, FileInput } from './shared/controls.tsx'
import { Icon } from './shared/icons.tsx'
import { Preferences } from './model-picker.tsx'
import { discard, readAttachments } from './attachments.ts'
import { usePhone } from './device.ts'

interface Props {
  input: RefObject<HTMLTextAreaElement | null>
  draft: string
  edit: (value: string) => void
  send: () => void
  stop?: () => void
  pending: boolean
  placeholder: string
  model: string | null
  error: string
  options: SendOptions
  update: (patch: Partial<SendOptions>) => void
  report: (message: string) => void
}
export function Composer({
  input,
  draft,
  edit,
  send,
  stop,
  pending,
  placeholder,
  model,
  error,
  options,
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
  const prefs = <Preferences options={options} update={update} last={model} />
  return (
    <footer className="composer-area">
      {error && (
        <div role="alert" className="notice failed">
          {error}
        </div>
      )}
      <div className="composer">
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
                if (!e.repeat && !stop && !busy) send()
              } else if (e.key === 'Escape' && !e.repeat) stop?.()
            }}
          />
          {!phone && prefs}
          {!phone && <Button icon="mic" label="話す" unavailable="このプレビューでは利用できません" />}
          <Button
            label={stop ? '停止' : '送信'}
            icon={stop ? 'stop' : 'send'}
            variant="send"
            size={phone ? 19 : 17}
            stroke={2.4}
            busy={pending}
            disabled={!stop && (busy || (!draft.trim() && !files.length))}
            onClick={stop ?? send}
            shortcut={phone ? undefined : stop ? 'Esc' : '⏎'}
          />
        </div>
        {phone && prefs}
      </div>
    </footer>
  )
}
