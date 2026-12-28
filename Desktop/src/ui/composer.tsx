import { useState, type RefObject } from 'react'
import { MAX_INPUT } from '../thread.ts'
import { Button, TextArea } from './shared/controls.tsx'
import { Confirmation, MenuItem, Popover } from './shared/floating.tsx'
import { AgentButton } from './agent.tsx'
import type { Layout } from './layout.ts'

interface ComposerProps {
  input: RefObject<HTMLTextAreaElement | null>
  draft: string
  edit: (value: string, requireSave?: boolean) => void
  send: () => void
  stop?: () => void
  pending: boolean
  empty: boolean
  reply?: string
  model: string | null
  error: string
  overview?: {
    grouping: Layout['grouping']
    group: (grouping: Layout['grouping']) => void
    create: () => void
  }
}

export function Composer({
  input,
  draft,
  edit,
  send,
  stop,
  pending,
  empty,
  reply,
  model,
  error,
  overview,
}: ComposerProps) {
  const [discard, setDiscard] = useState<DOMRect | null>(null)
  const [insertionError, setInsertionError] = useState('')
  function insert(quote: boolean) {
    const field = input.current!
    const start = field.selectionStart
    const end = field.selectionEnd
    const selection = draft.slice(start, end)
    const block = quote
      ? (reply ?? '')
          .split('\n')
          .map((line) => '> ' + line)
          .join('\n') + '\n\n'
      : '```\n' + selection + '\n```\n'
    const text = (start && draft[start - 1] !== '\n' ? '\n' : '') + block
    const value = draft.slice(0, start) + text + draft.slice(end)
    field.focus()
    if (value.length > MAX_INPUT) {
      setInsertionError('入力できる文字数を超えるため、追加できませんでした。')
      return
    }
    setInsertionError('')
    edit(value)
    const cursor = start + text.length - (quote ? 0 : 5)
    requestAnimationFrame(() => field.setSelectionRange(cursor, cursor))
  }
  return (
    <footer className={overview ? 'composer-area home-composer' : 'composer-area'}>
      {(error || insertionError) && (
        <div className="notice failed" role="alert">
          {error || insertionError}
        </div>
      )}
      {overview && (
        <div className="grouping" role="group" aria-label="まとめ方">
          <Button
            label="プロジェクトごと"
            icon="hex"
            aria-pressed={overview.grouping === 'project'}
            onClick={() => overview.group('project')}
          />
          <Button
            label="あなたの番を先に"
            icon="me"
            aria-pressed={overview.grouping === 'me'}
            onClick={() => overview.group('me')}
          />
        </div>
      )}
      <div className="composer">
        <div className="composer-row">
          <Popover menu trigger={{ label: '添える', icon: 'plus', size: 18 }} label="入力に添える">
            {(close) => (
              <>
                {overview ? (
                  <MenuItem icon="plus" label="新しく始める" select={overview.create} close={close} />
                ) : (
                  <MenuItem
                    icon="quote"
                    label="直前の返答を引用"
                    disabled={!reply || !!stop}
                    select={() => insert(true)}
                    close={close}
                  />
                )}
                <MenuItem
                  icon="code"
                  label="コードブロックを挿入"
                  select={() => insert(false)}
                  close={close}
                />
                {draft && (
                  <>
                    <hr />
                    <MenuItem
                      icon="trash"
                      label="下書きを破棄…"
                      className="destructive"
                      select={setDiscard}
                      close={close}
                    />
                  </>
                )}
              </>
            )}
          </Popover>
          {!overview && (
            <Button icon="terminal" label="端末" unavailable="このプレビューでは利用できません" />
          )}
          <TextArea
            ref={input}
            autoFocus
            aria-label={overview ? '一覧から新しい依頼' : 'メッセージ'}
            placeholder={overview ? '頼む、探す、聞く' : empty ? '何をしますか？' : '続けて伝える'}
            value={draft}
            maxLength={MAX_INPUT}
            onChange={(event) => {
              setInsertionError('')
              edit(event.target.value)
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault()
                if (!event.repeat && !stop) send()
              } else if (event.key === 'Escape' && !event.repeat) {
                stop?.()
              }
            }}
          />
          {!overview && <AgentButton model={model} />}
          <Button icon="mic" label="話す" unavailable="このプレビューでは利用できません" />
          <Button
            label={stop ? '停止' : '送信'}
            variant="send"
            icon={stop ? 'stop' : 'send'}
            size={17}
            stroke={2.4}
            busy={pending}
            disabled={!stop && !draft.trim()}
            onClick={stop ?? send}
            hint={stop ? '止める' : overview ? '新しい会話に送る' : '送る'}
            shortcut={stop ? 'Esc' : '⏎'}
          />
        </div>
      </div>
      {discard && (
        <Confirmation
          anchor={discard}
          title="下書きを破棄しますか？"
          description="入力中の文章だけを消します。送信済みの会話は残ります。"
          action="破棄する"
          confirm={() => {
            edit('', true)
            setInsertionError('')
          }}
          close={() => {
            setDiscard(null)
            requestAnimationFrame(() => input.current?.focus())
          }}
        />
      )}
    </footer>
  )
}
