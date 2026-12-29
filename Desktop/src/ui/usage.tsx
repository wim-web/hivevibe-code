import { useCallback, useEffect, useRef, useState } from 'react'
import type { UsageAccount, UsageSnapshot, UsageWindow } from '../thread.ts'
import { Button } from './shared/controls.tsx'
import { Popover } from './shared/floating.tsx'
import { AgentIcon, Icon } from './shared/icons.tsx'

const providerName = { codex: 'Codex', claude: 'Claude' }
const accountStatus = {
  ok: '',
  waiting: '観測値を待っています。',
  unconfigured: 'Quota Monitor でアカウントの設定を確認してください。',
  error: 'Quota Monitor で取得エラーが発生しました。',
  collecting: 'Quota Monitor が取得中です。',
  disabled: 'Quota Monitor で取得が停止しています。',
}
const freshness = {
  stale: '観測値が古くなっています',
  expired: 'リセット済み',
}
const unavailable = { error: 'Quota Monitor の使用量データを読み込めませんでした。' }
const percent = new Intl.NumberFormat('ja-JP', { style: 'percent', maximumFractionDigits: 1 })
const localTime = new Intl.DateTimeFormat('ja-JP', {
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
})

function canShowCurrent(account: UsageAccount) {
  return !account.retryAt && (account.status === 'ok' || account.status === 'collecting')
}

function UsagePeriod({ reading, available }: { reading: UsageWindow; available: boolean }) {
  const current = available && reading.freshness === 'current'
  return (
    <li className="usage-period" data-current={current}>
      <div className="usage-period-line">
        <b>{reading.label}</b>
        <div className="usage-values">
          <span>使用 {percent.format(1 - reading.remaining)}</span>
          <strong>残り {percent.format(reading.remaining)}</strong>
        </div>
      </div>
      <div className="usage-meter" aria-hidden="true" data-low={reading.remaining <= 0.25}>
        <span style={{ width: reading.remaining * 100 + '%' }} />
      </div>
      <div className="usage-period-line usage-times">
        <span>
          観測 <time dateTime={reading.observedAt}>{localTime.format(new Date(reading.observedAt))}</time>
        </span>
        {reading.resetsAt && (
          <span>
            リセット <time dateTime={reading.resetsAt}>{localTime.format(new Date(reading.resetsAt))}</time>
          </span>
        )}
      </div>
      {!current && (
        <small>{reading.freshness === 'current' ? '前回の観測値' : freshness[reading.freshness]}</small>
      )}
    </li>
  )
}

function UsageDetails({ account }: { account: UsageAccount }) {
  const status = accountStatus[account.status]
  return (
    <li className="usage-account">
      <div className="usage-account-name">
        <AgentIcon model={account.provider} size={15} />
        <strong>{[providerName[account.provider], ...account.profiles].join(' · ')}</strong>
      </div>
      {status && <p className="usage-status">{status}</p>}
      {account.retryAt && (
        <p className="usage-status">
          再取得可能 <time dateTime={account.retryAt}>{localTime.format(new Date(account.retryAt))}</time>
        </p>
      )}
      {!!account.windows.length && (
        <ul className="usage-periods">
          {account.windows.map((reading, i) => (
            <UsagePeriod key={i} reading={reading} available={canShowCurrent(account)} />
          ))}
        </ul>
      )}
    </li>
  )
}

export function UsageButton() {
  const [snapshot, setSnapshot] = useState<UsageSnapshot>()
  const [refreshing, setRefreshing] = useState(false)
  const pending = useRef<symbol | null>(null)
  const refresh = useCallback(async () => {
    if (pending.current) return
    const request = Symbol()
    pending.current = request
    setRefreshing(true)
    let next: UsageSnapshot
    try {
      next = (await window.thread.usage?.()) ?? unavailable
    } catch {
      next = unavailable
    }
    if (pending.current !== request) return
    pending.current = null
    setSnapshot(next)
    setRefreshing(false)
  }, [])
  useEffect(() => {
    void refresh()
    const timer = setInterval(refresh, 30_000)
    return () => {
      pending.current = null
      clearInterval(timer)
    }
  }, [refresh])

  const accounts = snapshot && 'accounts' in snapshot ? snapshot.accounts : []
  const summary = accounts
    .filter((account) => account.selected && canShowCurrent(account))
    .flatMap((account) => {
      const lowest = account.windows
        .filter((reading) => reading.freshness === 'current')
        .sort((a, b) => a.remaining - b.remaining)[0]
      return lowest ? [{ provider: account.provider, reading: lowest }] : []
    })
  const description = summary
    .map(
      ({ provider, reading }) =>
        providerName[provider] + ' ' + reading.label + ' 残り ' + percent.format(reading.remaining),
    )
    .join('、')
  return (
    <Popover
      end
      label="使用量"
      trigger={{
        label: '使用量',
        hint: description || '使用量',
        className: summary.length ? 'has-usage-summary' : undefined,
        'aria-description': description || undefined,
        children: (
          <>
            <span className="usage-trigger-icon">
              <Icon name="usage" size={17} />
            </span>
            <span className="usage-summary" aria-hidden="true">
              残り
              {summary.map(({ provider, reading }, index) => (
                <span key={index}>
                  <AgentIcon model={provider} size={13} />
                  <span className="usage-window-label ellipsis">{reading.label}</span>
                  {percent.format(reading.remaining)}
                </span>
              ))}
            </span>
          </>
        ),
      }}
    >
      {() => (
        <div className="usage-panel">
          <div className="usage-panel-heading">
            <strong>Quota Monitor</strong>
            <Button
              label="使用量を更新"
              icon="retry"
              aria-busy={refreshing || undefined}
              onClick={() => void refresh()}
            />
          </div>
          {!snapshot ? (
            <p className="usage-status" role="status">
              使用量を読み込んでいます。
            </p>
          ) : 'error' in snapshot ? (
            <p className="usage-status" role="status">
              {snapshot.error}
            </p>
          ) : !accounts.length ? (
            <p className="usage-status" role="status">
              使用量の観測値がまだありません。
            </p>
          ) : (
            <ul className="usage-accounts">
              {accounts.map((account, index) => (
                <UsageDetails key={index} account={account} />
              ))}
            </ul>
          )}
        </div>
      )}
    </Popover>
  )
}
