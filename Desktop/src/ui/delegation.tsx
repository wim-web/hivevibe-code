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
  failed: '作業に失敗しました',
  cancelled: '作業を停止しました',
  question: '確認したいこと',
  approval: '操作の承認',
  unknown: '作業の結果を確認できません',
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
      label="作業の報告"
      trigger={{
        label: '作業の報告',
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
  const deferred = response === 'later'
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
      <div className="delegation-report-header">
        <h2 className="delegation-heading" id={titleId} ref={heading}>
          {kind === 'approval' && waiting ? '操作の承認が必要です' : reportTitles[kind]}
          {!read && <span className="delegation-unread">未読</span>}
        </h2>
        {settled && (
          <div className="delegation-actions">
            {response === 'handled' ? (
              <>
                <span className="delegation-hint">対応済み</span>
                <Button label="対応済みを取り消す" icon="undo" size={15} onClick={() => choose(null)} />
              </>
            ) : (
              <>
                {deferred && until === undefined && <span className="delegation-hint">あとで見る</span>}
                <SnoozeButton placement="report" choose={choose} until={until} deferred={deferred} />
                {deferred ? (
                  <Button label="今すぐ戻す" icon="undo" size={15} onClick={() => choose(null)} />
                ) : (
                  <Button label="対応済みにする" icon="check" size={15} onClick={() => choose('handled')} />
                )}
              </>
            )}
          </div>
        )}
      </div>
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
    </section>
  )
}

type WorkView = Pick<RequestView, 'id' | 'origin' | 'tasks' | 'reports' | 'active'> & {
  recovery?: 'reconcile' | 'resume'
}

export function visibleDelegationWork(
  { id, origin, tasks, reports, active, stopping, paused, pendingInput }: RequestView,
  resumeInReceipt: boolean,
): WorkView | undefined {
  let recovery: WorkView['recovery']
  if (active) {
    if (stopping) recovery = 'reconcile'
    else if ((paused || pendingInput) && !resumeInReceipt) recovery = 'resume'
  }
  if (tasks.length || reports.length || recovery) return { id, origin, tasks, reports, active, recovery }
}

export function DelegatedWork({
  work: { id, tasks, reports, active, recovery },
  approvals,
  command,
  open,
  renderText,
}: {
  work: WorkView
  approvals: ApprovalView[]
  command: Command
  open: Open
  renderText: (text: string) => ReactNode
}) {
  const recoveryLabel = recovery === 'reconcile' ? '停止状況を確認' : '状況を確認して再開'
  return (
    <div className="delegated-work">
      {!!tasks.length && (
        <div className="delegation-tasks" role="group" aria-label="関連する作業">
          {tasks.map(({ threadId, title, role, activity }) => {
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
      {reports.map((report) => {
        const target = report.target
        const approval = approvals.find((item) => item.id === report.id && item.threadId === target)
        return (
          <Report
            key={report.id}
            report={report}
            active={active}
            command={command}
            openTarget={target ? () => open(target, approval?.turnId) : undefined}
          >
            {renderText(report.text)}
          </Report>
        )
      })}
      {recovery && (
        <div className="delegation-actions">
          <Button
            label={recoveryLabel}
            icon="retry"
            variant="action"
            onClick={() => command({ kind: recovery, id })}
          >
            {recoveryLabel}
          </Button>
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
