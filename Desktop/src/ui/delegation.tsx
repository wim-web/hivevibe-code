import { useEffect, useId, useRef, type ReactNode } from 'react'
import type {
  ApprovalView,
  DelegationCommand,
  DelegationView,
  ReportView,
  RequestView,
  TaskActivity,
} from '../delegation.ts'
import type { ThreadActions } from './overview.tsx'
import { Button } from './shared/controls.tsx'
import { Popover } from './shared/floating.tsx'
import { SnoozeButton } from './snooze-button.tsx'
import type { Decision } from './snooze.ts'

type Command = (action: DelegationCommand) => void
type Open = ThreadActions['open']

const roles = { coordinator: 'Coordinator', work: '作業', review: 'レビュー' } as const
const activityLabels: Record<TaskActivity, string> = {
  queued: '開始待ち',
  starting: '起動中',
  running: '実行中',
  approval: '承認待ち',
  waiting: '判断待ち',
  stopping: '停止中',
  stopped: '停止済み',
  unknown: '状況を確認',
  failed: '失敗',
  done: '完了',
}

const reportTitles: Record<ReportView['kind'], string> = {
  partial: '一部の作業を中止しました',
  completed: '完了報告',
  failed: '依頼が失敗しました',
  cancelled: '依頼を停止しました',
  question: '確認したいこと',
  approval: '操作の承認',
  unknown: '依頼の結果を確認できません',
}

export function ReportInbox({
  view,
  open,
}: {
  view: DelegationView
  open: (id: string, turnId: number, reportId?: string) => void
}) {
  const notices = view.requests.flatMap((r) =>
    r.reports
      .filter((p) => p.response !== 'handled')
      .map((p) => ({
        ...r.origin,
        reportId: p.id,
        label: p.response === 'later' ? 'あとで見る' : reportTitles[p.kind],
        excerpt: p.text,
        unread: !p.read && p.response === 'open',
        urgent: p.kind === 'approval' || p.kind === 'question',
      })),
  )
  for (const a of view.approvals)
    if (!notices.some((n) => n.reportId === a.id)) {
      notices.push({
        threadId: a.threadId,
        turnId: a.turnId,
        reportId: a.id,
        label: '操作の承認',
        excerpt: a.tool + '　' + a.detail,
        unread: true,
        urgent: true,
      })
    }
  if (!notices.length) return null
  notices.reverse().sort((a, b) => Number(b.urgent) - Number(a.urgent) || Number(b.unread) - Number(a.unread))
  const count = notices.filter((n) => n.unread || n.urgent).length
  return (
    <Popover
      end
      label="依頼の報告"
      trigger={{
        label: '依頼の報告',
        icon: 'bell',
        className: 'report-inbox',
        children: count ? <span className="count">{count}</span> : undefined,
      }}
    >
      {(close) => (
        <div className="report-list">
          {notices.map((n) => (
            <Button
              key={n.reportId}
              variant="menu"
              label={n.label + '　' + n.excerpt.slice(0, 70)}
              onClick={() => {
                close()
                open(n.threadId, n.turnId, n.reportId)
              }}
            >
              <b>
                {n.label}
                {n.unread && <span className="delegation-unread">未読</span>}
              </b>
              <span className="ellipsis">{n.excerpt.slice(0, 120)}</span>
            </Button>
          ))}
        </div>
      )}
    </Popover>
  )
}

function Report({
  report,
  active,
  command,
  openTarget,
  children,
}: {
  report: ReportView
  active: boolean
  command: Command
  openTarget?: () => void
  children: ReactNode
}) {
  const heading = useRef<HTMLHeadingElement>(null)
  const titleId = useId()
  const readRequested = useRef(false)
  const { id, kind, read, response, until } = report
  useEffect(() => {
    const title = heading.current
    if (!title || read || readRequested.current) return
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry || entry.intersectionRatio < 0.5 || document.visibilityState !== 'visible') return
        readRequested.current = true
        observer.disconnect()
        command({ kind: 'read', id })
      },
      { threshold: 0.5 },
    )
    function watch() {
      if (title && document.visibilityState === 'visible' && !readRequested.current) observer.observe(title)
      else observer.disconnect()
    }
    watch()
    document.addEventListener('visibilitychange', watch)
    return () => {
      observer.disconnect()
      document.removeEventListener('visibilitychange', watch)
    }
  }, [command, id, read])

  const settled = kind !== 'question' && kind !== 'approval'
  const waiting = active && response === 'open'
  function choose(value: Decision) {
    if (value === null) command({ kind: 'reopen', id })
    else if (value === 'handled') command({ kind: 'handled', id })
    else if (value === 'later') command({ kind: 'later', id })
    else command({ kind: 'later', id, until: value.until })
    return true
  }
  return (
    <section id={'report-' + id} tabIndex={-1} className="delegation-report" aria-labelledby={titleId}>
      <h2 className="delegation-heading" id={titleId} ref={heading}>
        {kind === 'approval' && waiting ? '操作の承認が必要です' : reportTitles[kind]}
        {!read && <span className="delegation-unread">未読</span>}
      </h2>
      <div className="reply delegation-text">{children}</div>
      {report.unverified?.length ? (
        <div className="delegation-hint">
          <b>未確認の点</b>
          {report.unverified.map((item) => (
            <div key={item}>{item}</div>
          ))}
        </div>
      ) : null}
      {kind === 'question' && waiting && <p className="delegation-hint">この会話で回答してください。</p>}
      {openTarget && (kind !== 'approval' || waiting) && (
        <div className="delegation-actions">
          <Button
            label={kind === 'approval' ? '承認するスレッドを開く' : '対象のスレッドを開く'}
            variant="action"
            icon="chevron"
            onClick={openTarget}
          >
            {kind === 'approval' ? '承認するスレッドを開く' : '対象のスレッドを開く'}
          </Button>
        </div>
      )}
      {settled && (
        <div className="delegation-actions">
          {response === 'handled' ? (
            <>
              <span className="delegation-hint">対応済み</span>
              <Button label="対応済みを取り消す" variant="action" icon="undo" onClick={() => choose(null)}>
                対応済みを取り消す
              </Button>
            </>
          ) : (
            <>
              {response === 'later' && until === undefined && (
                <span className="delegation-hint">あとで見る</span>
              )}
              <SnoozeButton choose={choose} until={until} deferred={response === 'later'} />
              {response === 'later' ? (
                <Button label="今すぐ戻す" variant="action" icon="undo" onClick={() => choose(null)}>
                  今すぐ戻す
                </Button>
              ) : (
                <Button
                  label="対応済みにする"
                  variant="action"
                  icon="check"
                  onClick={() => choose('handled')}
                >
                  対応済みにする
                </Button>
              )}
            </>
          )}
        </div>
      )}
    </section>
  )
}

export function DelegationRequest({
  request,
  approvals,
  command,
  open,
  renderText,
}: {
  request: RequestView
  approvals: ApprovalView[]
  command: Command
  open: Open
  renderText: (text: string) => ReactNode
}) {
  return (
    <div className="delegation-request">
      {!!request.tasks.length && (
        <div className="delegation-tasks" role="group" aria-label="依頼先">
          {request.tasks.map(({ threadId, title, role, activity }) => {
            const label = roles[role]
            return (
              <Button
                key={threadId}
                label={title ? label + '「' + title + '」を開く' : label + 'を開く'}
                aria-description={activity && activityLabels[activity]}
                variant="action"
                className="delegation-task"
                icon={role === 'coordinator' ? 'chat' : role === 'review' ? 'search' : 'hex'}
                onClick={() => open(threadId)}
              >
                <span className="delegation-task-role">{label}</span>
                {title && <span>{title}</span>}
                {activity && <span className="delegation-hint">{activityLabels[activity]}</span>}
              </Button>
            )
          })}
        </div>
      )}
      {request.reports.map((report) => {
        const target = report.target
        const approval = approvals.find((item) => item.id === report.id && item.threadId === target)
        return (
          <Report
            key={report.id}
            report={report}
            active={request.active}
            command={command}
            openTarget={target ? () => open(target, approval?.turnId) : undefined}
          >
            {renderText(report.text)}
          </Report>
        )
      })}
      {request.active && (
        <div className="delegation-status">
          <span className="delegation-hint" role="status">
            {request.stopping
              ? '停止を確認中です'
              : request.pendingInput
                ? '未確認の発言があります。報告を保留しています。'
                : request.pendingTarget
                  ? '追記の対象を確認しています'
                  : request.paused
                    ? '依頼を保留しています'
                    : request.reports.some((r) => r.kind === 'question' && r.response === 'open')
                      ? '回答を待っています'
                      : '依頼は進行中です'}
          </span>
          {(request.paused || request.pendingInput) && !request.stopping && (
            <Button
              label="状況を確認して再開"
              icon="retry"
              variant="action"
              onClick={() => command({ kind: 'resume', id: request.id })}
            >
              状況を確認して再開
            </Button>
          )}
          {request.stopping ? (
            <Button
              label="停止状況を確認"
              icon="retry"
              variant="action"
              onClick={() => command({ kind: 'reconcile', id: request.id })}
            >
              停止状況を確認
            </Button>
          ) : (
            <Button
              label="依頼を停止"
              variant="action"
              icon="stop"
              size={14}
              onClick={() => command({ kind: 'stop', id: request.id })}
            >
              依頼を停止
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

export function DelegationApproval({ approval, command }: { approval: ApprovalView; command: Command }) {
  const titleId = useId()
  function decide(allow: boolean) {
    command({ kind: 'approve', id: approval.id, threadId: approval.threadId, allow })
  }
  return (
    <section
      id={'report-' + approval.id}
      tabIndex={-1}
      className="delegation-approval"
      aria-labelledby={titleId}
    >
      <h2 className="delegation-heading" id={titleId}>
        承認が必要な操作
      </h2>
      <div className="delegation-operation">
        <code>{approval.tool}</code>
        {approval.detail && <pre>{approval.detail}</pre>}
      </div>
      <div className="delegation-actions">
        <Button label="拒否する" variant="action" onClick={() => decide(false)}>
          拒否する
        </Button>
        <Button label="許可する" variant="primary" onClick={() => decide(true)}>
          許可する
        </Button>
      </div>
    </section>
  )
}
