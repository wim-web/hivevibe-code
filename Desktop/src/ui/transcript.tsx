import { memo, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { type Turn } from '../thread.ts'
import type { DelegationCommand, DelegationView } from '../delegation.ts'
import type { ThreadActions } from './overview.tsx'
import { DelegationApproval, DelegationRequest } from './delegation.tsx'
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

function renderText(text: string) {
  return (
    <Markdown skipHtml remarkPlugins={[remarkGfm]} components={markdown}>
      {text}
    </Markdown>
  )
}

const Exchange = memo(function Exchange({
  turn,
  canRetry,
  retry,
  approvals,
  requests,
  original,
  adjustments,
  withdraw,
  feedback,
  connections,
}: {
  turn: Turn
  canRetry: boolean
  retry: (turn: Turn) => void
  approvals?: ReactNode
  requests?: ReactNode
  original?: ReactNode
  adjustments?: ReactNode
  withdraw?: ReactNode
  feedback?: ReactNode
  connections?: () => void
}) {
  const interrupted = turn.phase === 'failed' || turn.phase === 'cancelled'
  const author =
    turn.relay?.from === 'assistant'
      ? 'Assistant からの依頼'
      : turn.relay?.from === 'coordinator'
        ? 'Coordinator からの依頼'
        : 'HVC からの連絡'
  return (
    <article className="exchange" id={'turn-' + turn.id} tabIndex={-1}>
      <div className="prompt" aria-label={turn.relay ? author : 'あなた'}>
        {turn.relay && (
          <div className="relay-header">
            <b>{author}</b>
            {original}
          </div>
        )}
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
      {adjustments}
      {approvals}
      {turn.reply && (
        <div className="reply" aria-label="AIの返答">
          {renderText(turn.reply.text)}
          <CopyButton label="返答をコピー" text={() => turn.reply?.text ?? ''} />
        </div>
      )}
      {feedback}
      {!turn.reply && turn.phase === 'running' && !approvals && !requests && (
        <span className="dots" role="status" aria-label="返答を待っています">
          <i />
          <i />
          <i />
        </span>
      )}
      {interrupted && !requests && (
        <div className={'notice ' + turn.phase} role={turn.phase === 'failed' ? 'alert' : 'status'}>
          <span>{turn.error || '停止しました'}</span>
          {connections && turn.phase === 'failed' && /接続先|認証|モデル/.test(turn.error ?? '') && (
            <Button label="接続先とモデルを開く" variant="action" icon="settings" onClick={connections}>
              接続先とモデル
            </Button>
          )}
          {canRetry && !turn.relay && (
            <Button label="再送" variant="action" icon="retry" className="retry" onClick={() => retry(turn)}>
              再送
            </Button>
          )}
        </div>
      )}
      {withdraw}
      {requests}
    </article>
  )
})

export const Transcript = memo(function Transcript({
  turns,
  position,
  delegation,
  actions,
  retry,
  pending,
  state,
  markHandled,
  until,
  choose,
  readOnly,
  connections,
}: Handling & {
  readOnly?: boolean
  connections?: () => void
  delegation?: {
    view: DelegationView
    threadId: string
    command: (action: DelegationCommand) => void
  }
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
  const requests =
    delegation &&
    Map.groupBy(
      delegation.view.requests.filter(({ origin }) => origin.threadId === delegation.threadId),
      ({ origin }) => origin.turnId,
    )
  const approvals =
    delegation &&
    Map.groupBy(
      delegation.view.approvals.filter(({ threadId }) => threadId === delegation.threadId),
      ({ turnId }) => turnId,
    )
  const lastDelegated = last && requests?.has(last.id)
  const receipts = new Map<number, ReactNode>()
  const emptyReplies = new Set(turns.filter((t) => t.phase === 'completed' && !t.reply).map((t) => t.id))
  for (const r of delegation?.view.requests ?? []) {
    if (!delegation) break
    const linked = r.origin.threadId === delegation.threadId
    const link = linked && (
      <Button
        variant="plain"
        label="元の依頼を開く"
        onClick={() => actions.open(r.origin.threadId, r.origin.turnId)}
      >
        元の依頼
      </Button>
    )
    if (linked)
      for (const id of r.followups ?? []) {
        if (emptyReplies.has(id)) {
          receipts.set(
            id,
            <div className="delegation-actions input-feedback">元の依頼に追記しました。{link}</div>,
          )
        }
      }
    const waiting = r.pendingTurns?.filter((m) => m.threadId === delegation.threadId)
    for (const input of waiting ?? []) {
      if (!r.active || r.stopping || input.threadId !== delegation.threadId) continue
      receipts.set(
        input.turnId,
        <div className="delegation-actions input-feedback" role="status">
          <span className="delegation-hint">
            {input.state === 'deferred'
              ? '前の発言の確認が終わるまで、この追記は保留です。'
              : 'この発言はまだ依頼に反映されていません。'}
          </span>
          {link}
          {input === waiting?.at(-1) && (
            <Button
              variant="action"
              label="未反映の発言を確認して再開"
              icon="retry"
              onClick={() => delegation.command({ kind: 'resume', id: r.id })}
            >
              確認して再開
            </Button>
          )}
        </div>,
      )
    }
  }
  const adjustments =
    delegation &&
    Map.groupBy(
      delegation.view.requests
        .flatMap((r) => r.adjustments ?? [])
        .filter((m) => m.threadId === delegation.threadId),
      (m) => m.turnId,
    )
  const origins = new Map(delegation?.view.requests.map((r) => [r.id, r.origin]))
  const clarifications = new Map<number, string>()
  for (const request of delegation?.view.requests ?? []) {
    const message = request.pendingTarget
    if (message && message.threadId === delegation?.threadId)
      clarifications.set(message.turnId, message.messageId)
  }
  function withdrawButton(turnId: number) {
    const id = clarifications.get(turnId)
    if (!id || !delegation) return
    return (
      <div className="delegation-actions">
        <Button
          variant="action"
          icon="undo"
          label="この追記を取り消す"
          onClick={() => delegation.command({ kind: 'withdraw-followup', threadId: delegation.threadId, id })}
        >
          この追記を取り消す
        </Button>
      </div>
    )
  }
  const pendingMessages = delegation?.view.requests.flatMap((r) =>
    r.active
      ? r.tasks.filter((t) => t.threadId === delegation.threadId).flatMap((t) => t.pendingMessages ?? [])
      : [],
  )
  function originLink(turn: Turn) {
    const origin = turn.relay && origins.get(turn.relay.requestId)
    return (
      origin && (
        <Button
          label="元の依頼を開く"
          variant="plain"
          onClick={() => actions.open(origin.threadId, origin.turnId)}
        >
          元の依頼
        </Button>
      )
    )
  }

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
  useLayoutEffect(followUpdate, [last, state, delegation?.view.revision])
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
              <Exchange
                key={turn.id}
                turn={turn}
                canRetry={!readOnly && !pending && turn === last}
                feedback={receipts.get(turn.id)}
                connections={connections}
                retry={retry}
                original={originLink(turn)}
                withdraw={withdrawButton(turn.id)}
                adjustments={adjustments?.get(turn.id)?.map((m) => (
                  <div key={m.messageId} className="prompt" aria-label="あなたの軌道修正">
                    <div className="relay-header">
                      <b>軌道修正</b>
                    </div>
                    {m.text}
                    <CopyButton label="軌道修正をコピー" text={() => m.text} />
                  </div>
                ))}
                approvals={
                  delegation &&
                  approvals
                    ?.get(turn.id)
                    ?.map((approval) => (
                      <DelegationApproval
                        key={approval.id}
                        approval={approval}
                        command={delegation.command}
                      />
                    ))
                }
                requests={
                  delegation &&
                  requests
                    ?.get(turn.id)
                    ?.map((request) => (
                      <DelegationRequest
                        key={request.id}
                        request={request}
                        approvals={delegation.view.approvals}
                        command={delegation.command}
                        open={actions.open}
                        renderText={renderText}
                      />
                    ))
                }
              />
            ))}
            {pendingMessages?.map((m) => (
              <div key={m.messageId} className="prompt reserved-prompt" aria-label="送信待ちの追記">
                <div className="relay-header">
                  <b>
                    {
                      {
                        queued: '次の実行に予約',
                        sending: '軌道修正を送信中',
                        rejected: '未送信・受付拒否',
                        uncertain: '到着未確認',
                      }[m.state]
                    }
                  </b>
                </div>
                {m.text}
                {m.files.length > 0 && <div className="delegation-hint">{m.files.join('、')}</div>}
              </div>
            ))}
            {!readOnly &&
              !lastDelegated &&
              !receipts.has(last.id) &&
              (state === 'attention' || state === 'failed') && (
                <div className="finish">
                  <SnoozeButton choose={choose} />
                  <HandleButton id={last.id} state={state} markHandled={markHandled} />
                </div>
              )}
            {!readOnly && !lastDelegated && state === 'later' && (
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
        {!readOnly && !lastDelegated && last?.phase === 'completed' && last.reply && '返答が届きました'}
      </span>
      {showLatest && <Button icon="down" label="最新の発言へ" className="latest" onClick={jump} />}
    </main>
  )
})
