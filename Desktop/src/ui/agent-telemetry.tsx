import type { AgentTelemetry } from '../thread.ts'

const status = {
  pending: '開始待ち',
  running: '実行中',
  waiting: '待機中',
  idle: '待機中',
  completed: '完了',
  failed: '失敗',
  cancelled: 'キャンセル',
  interrupted: '中断',
}

const tokens = (value: number) => value.toLocaleString('ja-JP')

export function AgentActivity({ telemetry, model }: { telemetry: AgentTelemetry; model: string | null }) {
  const { usage, compaction, subagents, backgroundTasks } = telemetry
  const max =
    usage?.maxTokens ??
    (model && Object.hasOwn(telemetry.contextWindows, model) ? telemetry.contextWindows[model] : undefined)
  return (
    <div className="agent-telemetry">
      {subagents.map((child, index) => (
        <details key={child.nativeId} className="native-child">
          <summary>
            {child.title || 'サブエージェント ' + (index + 1)} · {status[child.status]}
          </summary>
          {(child.model || child.effort) && <p>{[child.model, child.effort].filter(Boolean).join(' · ')}</p>}
          {child.activity && <p>{child.activity}</p>}
          {child.messages.map((message) => (
            <p key={message.id}>
              <b>{message.role === 'user' ? '依頼' : 'サブエージェント'}</b> {message.text}
            </p>
          ))}
          {child.result && child.messages.at(-1)?.text !== child.result && <p>{child.result}</p>}
        </details>
      ))}
      {backgroundTasks.map((task) => (
        <div key={task.id}>
          {task.kind === 'monitor' ? '監視中' : 'バックグラウンド実行中'} · {task.label}
        </div>
      ))}
      {usage ? (
        <div>
          コンテキスト使用量 {tokens(usage.usedTokens)}
          {max ? ' / ' + tokens(max) : ''} トークン
        </div>
      ) : (
        !!max && <div>コンテキスト上限 {tokens(max)} トークン</div>
      )}
      {compaction && (
        <div>
          {compaction.ignored ? 'コンテキストの圧縮をスキップしました' : 'コンテキストを圧縮しました'}
          {compaction.afterTokens !== undefined && (
            <>
              （{compaction.beforeTokens !== undefined && tokens(compaction.beforeTokens) + ' → '}
              {tokens(compaction.afterTokens)} トークン）
            </>
          )}
        </div>
      )}
      {telemetry.resumeCompactionDismissed && <div>再開時の圧縮確認はオフです</div>}
    </div>
  )
}
