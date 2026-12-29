import { useState } from 'react'
import { Button, TextField, type ButtonProps } from './shared/controls.tsx'
import { Popover } from './shared/floating.tsx'
import {
  after,
  formatTime,
  isFuture,
  localInput,
  parseLocal,
  tomorrowMorning,
  type Decision,
  type Unit,
} from './snooze.ts'

type Choose = (choice: Decision) => boolean

function SnoozeOptions({
  until,
  deferred,
  choose,
  close,
}: {
  until: number | null
  deferred: boolean
  choose: Choose
  close: () => void
}) {
  const [custom, setCustom] = useState(until !== null)
  const [date, setDate] = useState(() => localInput(until ?? tomorrowMorning()))
  const [amount, setAmount] = useState('30')
  const [unit, setUnit] = useState<Unit>('minutes')
  const [error, setError] = useState('')
  function apply(value: Decision) {
    if (choose(value)) close()
    else setError('設定できませんでした。保存先と会話の状態を確認してください。')
  }
  function schedule(at: number) {
    if (!isFuture(at)) {
      setError('未来の日時を指定してください。')
      return
    }
    apply({ until: at })
  }
  function setCustomTime() {
    if (!custom && !/^[1-9]\d*$/.test(amount)) {
      setError('1以上の整数を入力してください。')
      return
    }
    schedule(custom ? parseLocal(date) : after(Number(amount), unit))
  }
  return (
    <div className="snooze-options">
      <b>スヌーズを解除する時間</b>
      <div className="snooze-quick">
        <Button label="15分後" variant="action" onClick={() => schedule(after(15, 'minutes'))}>
          15分後
        </Button>
        <Button label="1時間後" variant="action" onClick={() => schedule(after(1, 'hours'))}>
          1時間後
        </Button>
        <Button label="明日 9:00" variant="action" onClick={() => schedule(tomorrowMorning())}>
          明日 9:00
        </Button>
      </div>
      <div className="snooze-switch" role="group" aria-label="時間の指定方法">
        <Button
          variant="plain"
          label="時間を指定"
          aria-pressed={!custom}
          onClick={() => {
            setCustom(false)
            setError('')
          }}
        >
          時間を指定
        </Button>
        <Button
          variant="plain"
          label="日時を指定"
          aria-pressed={custom}
          onClick={() => {
            setCustom(true)
            setError('')
          }}
        >
          日時を指定
        </Button>
      </div>
      <div
        className="snooze-entry"
        onKeyDown={(event) => {
          if (
            event.key === 'Enter' &&
            event.target instanceof HTMLInputElement &&
            !event.nativeEvent.isComposing &&
            event.nativeEvent.keyCode !== 229
          ) {
            event.preventDefault()
            if (!event.repeat) setCustomTime()
          }
        }}
      >
        {custom ? (
          <TextField
            type="datetime-local"
            aria-label="戻す日時"
            min={localInput(Date.now())}
            value={date}
            onChange={(event) => {
              setDate(event.target.value)
              setError('')
            }}
            aria-invalid={!!error}
          />
        ) : (
          <>
            <TextField
              type="number"
              step="1"
              min="1"
              aria-label="時間の長さ"
              value={amount}
              onChange={(event) => {
                setAmount(event.target.value)
                setError('')
              }}
              aria-invalid={!!error}
            />
            <div className="snooze-switch" role="group" aria-label="時間の単位">
              {(
                [
                  ['minutes', '分'],
                  ['hours', '時間'],
                  ['days', '日'],
                ] as const
              ).map(([value, label]) => (
                <Button
                  variant="plain"
                  key={value}
                  aria-pressed={unit === value}
                  label={label}
                  onClick={() => {
                    setUnit(value)
                    setError('')
                  }}
                >
                  {label}
                </Button>
              ))}
            </div>
            <span>後</span>
          </>
        )}
        <Button label="設定" variant="primary" onClick={setCustomTime}>
          設定
        </Button>
      </div>
      {error && (
        <div className="snooze-error" role="alert">
          {error}
        </div>
      )}
      <div className="snooze-extra">
        {(!deferred || until !== null) && (
          <Button variant="plain" label="期限なしであとで見る" onClick={() => apply('later')}>
            期限なしであとで見る
          </Button>
        )}
        {deferred && (
          <Button variant="plain" label="今すぐ戻す" onClick={() => apply(null)}>
            今すぐ戻す
          </Button>
        )}
      </div>
    </div>
  )
}

export function SnoozeButton({
  until = null,
  deferred = false,
  placement,
  choose,
}: {
  until?: number | null
  deferred?: boolean
  placement: 'report' | 'card' | 'pill'
  choose: Choose
}) {
  const title = until === null ? 'スヌーズ' : formatTime(until)
  const compact = placement === 'pill'
  const trigger: ButtonProps =
    placement === 'card'
      ? {
          label: 'スヌーズ',
          hint: 'スヌーズの時間を選ぶ',
          icon: 'chevron',
          size: 15,
          className: 'snooze-trigger',
        }
      : {
          variant: compact ? 'plain' : until === null ? 'icon' : 'action',
          className: compact ? 'snooze-trigger compact' : 'snooze-trigger',
          label: until === null ? 'スヌーズ' : 'スヌーズを変更',
          hint: until === null ? 'スヌーズの時間を選ぶ' : title + 'に戻ります。時刻を変更',
          icon: compact ? undefined : 'clock',
          size: 14,
          children: compact || until !== null ? title : undefined,
        }
  return (
    <Popover label="スヌーズ" trigger={trigger}>
      {(close) => <SnoozeOptions deferred={deferred} until={until} choose={choose} close={close} />}
    </Popover>
  )
}
