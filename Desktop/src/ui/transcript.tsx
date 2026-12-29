import { memo, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { type Turn } from '../thread.ts'
import { ThreadPill, type ThreadActions } from './overview.tsx'
import type { ThreadView } from './thread-state.ts'
import { Icon } from './shared/icons.tsx'
import { Button, CopyButton } from './shared/controls.tsx'
import { HandleButton, type Handling } from './handle-button.tsx'
import { SnoozeButton } from './snooze-button.tsx'
import type { Decision } from './snooze.ts'

function CodeBlock({ children }: { children?: ReactNode }) {
  const block = useRef<HTMLPreElement>(null)
  return (
    <div className="code-block">
      <pre ref={block}>{children}</pre>
      <CopyButton label="コードをコピー" text={() => block.current?.textContent ?? ''} />
    </div>
  )
}

const markdown: Components = {
  pre: CodeBlock,
  table: ({ children }) => (
    <div className="table">
      <table>{children}</table>
    </div>
  ),
  // Generated Markdown is passive. Never fetch an image or navigate the app from a reply.
  img: ({ alt }) => alt || null,
  a: ({ href, children }) => (
    <span>
      {children}
      {href && children !== href && <>（{href}）</>}
    </span>
  ),
  input: ({ checked }) => (checked ? '☑ ' : '☐ '),
}

const Exchange = memo(function Exchange({
  turn,
  canRetry,
  retry,
}: {
  turn: Turn
  canRetry: boolean
  retry: (turn: Turn) => void
}) {
  const interrupted = turn.phase === 'failed' || turn.phase === 'cancelled'
  return (
    <article className="exchange" id={'turn-' + turn.id} tabIndex={-1}>
      <div className="prompt" aria-label="あなた">
        {!!turn.options?.files.length && (
          <div className="atts">
            {turn.options.files.map((f, i) => (
              <span key={i} className="att">
                <Icon name="file" size={14} />
                <span className="ellipsis">{f.name}</span>
              </span>
            ))}
          </div>
        )}
        {turn.prompt.text}
        <CopyButton label="依頼をコピー" text={() => turn.prompt.text} />
      </div>
      {turn.reply && (
        <div className="reply" aria-label="Piの返答">
          <Markdown skipHtml remarkPlugins={[remarkGfm]} components={markdown}>
            {turn.reply.text}
          </Markdown>
          <CopyButton label="返答をコピー" text={() => turn.reply?.text ?? ''} />
        </div>
      )}
      {!turn.reply && turn.phase === 'running' && (
        <span className="dots" role="status" aria-label="返答を待っています">
          <i />
          <i />
          <i />
        </span>
      )}
      {interrupted && (
        <div className={'notice ' + turn.phase} role={turn.phase === 'failed' ? 'alert' : 'status'}>
          <span>{turn.error || '停止しました'}</span>
          {canRetry && (
            <Button label="再送" variant="action" icon="retry" className="retry" onClick={() => retry(turn)}>
              再送
            </Button>
          )}
        </div>
      )}
    </article>
  )
})

export const Transcript = memo(function Transcript({
  turns,
  position,
  related,
  actions,
  retry,
  pending,
  state,
  markHandled,
  until,
  choose,
}: Handling & {
  related?: ThreadView[]
  actions: ThreadActions
  until: number | null
  choose: (decision: Decision) => boolean
  turns: Turn[]
  position: { top: number | null }
  retry: (turn: Turn) => void
  pending: boolean
}) {
  const viewport = useRef<HTMLDivElement>(null)
  const pinnedAt = useRef<number | null>(0)
  const initial = useRef(true)
  const [showLatest, setShowLatest] = useState(false)
  const last = turns.at(-1)
  // Resolve references locally. A model never receives another conversation implicitly.
  const links =
    last?.phase === 'completed'
      ? related?.filter((t) => t.lastId && t.name.length >= 3 && last.reply?.text.includes(t.name))
      : undefined

  function jump() {
    const scroller = viewport.current
    if (!scroller) return
    scroller.scrollTop = scroller.scrollHeight
    pinnedAt.current = scroller.scrollTop
    position.top = null
    setShowLatest(false)
  }

  function followUpdate() {
    const scroller = viewport.current
    if (!scroller || pinnedAt.current === null) return
    // A delta can render after the user moves up but before Chromium dispatches scroll.
    // Allow for a shorter final reply clamping the previous position to the new bottom.
    const bottom = scroller.scrollHeight - scroller.clientHeight
    if (scroller.scrollTop < Math.min(pinnedAt.current, bottom) - 8) {
      pinnedAt.current = null
      position.top = scroller.scrollTop
      setShowLatest(true)
      return
    }
    jump()
  }

  useLayoutEffect(() => {
    if (initial.current && position.top !== null) {
      viewport.current!.scrollTop = position.top
      pinnedAt.current = null
      setShowLatest(true)
    } else jump()
    initial.current = false
  }, [last?.id, position])
  useLayoutEffect(followUpdate, [last, state])
  useLayoutEffect(() => {
    const scroller = viewport.current!
    const observer = new ResizeObserver(followUpdate)
    observer.observe(scroller)
    return () => observer.disconnect()
  }, [])

  return (
    <main>
      <div
        ref={viewport}
        className="viewport"
        aria-label="会話履歴"
        role="log"
        aria-live="off"
        onScroll={({ currentTarget }) => {
          const { scrollHeight, clientHeight, scrollTop } = currentTarget
          const bottom = scrollHeight - clientHeight - scrollTop <= 8
          pinnedAt.current = bottom ? scrollTop : null
          position.top = bottom ? null : scrollTop
          setShowLatest(!bottom)
        }}
      >
        {last ? (
          <div className="transcript">
            {turns.map((turn) => (
              <Exchange key={turn.id} turn={turn} canRetry={!pending && turn === last} retry={retry} />
            ))}
            {!!links?.length && (
              <div className="pills" aria-label="関連する作業">
                {links.map((t) => (
                  <ThreadPill key={t.id} thread={t} actions={actions} />
                ))}
              </div>
            )}
            {(state === 'attention' || state === 'failed') && (
              <div className="finish">
                <SnoozeButton choose={choose} />
                <HandleButton id={last.id} state={state} markHandled={markHandled} />
              </div>
            )}
            {state === 'later' && (
              <div className="finish">
                <SnoozeButton choose={choose} deferred until={until} />
                <Button icon="undo" label="今すぐ戻す" variant="action" onClick={() => choose(null)}>
                  今すぐ戻す
                </Button>
              </div>
            )}
          </div>
        ) : (
          <div className="empty">
            <img alt="HiveVibe Code" src="bee.svg" width="64" height="64" />
          </div>
        )}
      </div>
      <span className="voice" role="status">
        {last?.phase === 'completed' && '返答が届きました'}
      </span>
      {showLatest && <Button icon="down" label="最新の発言へ" className="latest" onClick={jump} />}
    </main>
  )
})
