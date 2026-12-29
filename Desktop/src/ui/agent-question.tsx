import { useState } from 'react'
import type { CommandResult, PendingQuestion, QuestionValues } from '../thread.ts'
import { Button, ChoiceField, TextField } from './shared/controls.tsx'

export type SubmitAnswer = (
  turnId: number,
  requestId: string,
  values: QuestionValues,
) => Promise<CommandResult>

export function AgentQuestion({
  request,
  turnId,
  submit,
}: {
  request: PendingQuestion
  turnId: number
  submit: SubmitAnswer
}) {
  const [values, setValues] = useState<(string | string[])[]>(() => request.questions.map(() => ''))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  function set(index: number, value: string | string[]) {
    setValues((old) => old.map((entry, i) => (index === i ? value : entry)))
  }
  async function send(answers: QuestionValues) {
    if (busy) return
    setBusy(true)
    try {
      const result = await submit(turnId, request.id, answers)
      if (!result.ok) setError(result.error)
    } catch {
      setError('回答を送信できませんでした。')
    } finally {
      setBusy(false)
    }
  }
  return (
    <form
      className="agent-question"
      aria-label="担当からの質問"
      onSubmit={(event) => {
        event.preventDefault()
        void send(values)
      }}
    >
      {request.questions.map((q, i) => {
        const value = values[i]!
        const selected = Array.isArray(value) ? value : []
        return (
          <fieldset key={i} disabled={busy}>
            <legend>{q.prompt}</legend>
            {q.options?.map((option, n) => (
              <label key={n} className="question-option">
                <ChoiceField
                  type={q.multiSelect ? 'checkbox' : 'radio'}
                  name={request.id + '/' + i}
                  checked={selected.includes(option.label)}
                  onChange={(e) =>
                    set(
                      i,
                      q.multiSelect
                        ? e.target.checked
                          ? [...selected, option.label]
                          : selected.filter((label) => label !== option.label)
                        : [option.label],
                    )
                  }
                />
                <span>
                  {option.label}
                  {option.description && <small>{option.description}</small>}
                </span>
              </label>
            ))}
            <TextField
              aria-label={q.prompt + 'への回答'}
              placeholder="回答を入力"
              maxLength={4000}
              value={typeof value === 'string' ? value : ''}
              onChange={(e) => set(i, e.target.value)}
            />
          </fieldset>
        )
      })}
      {error && <span role="alert">{error}</span>}
      <div className="delegation-actions">
        <Button variant="plain" label="回答しない" disabled={busy} onClick={() => void send(null)}>
          回答しない
        </Button>
        <Button
          variant="action"
          type="submit"
          label="回答を送信"
          busy={busy}
          disabled={!values.every((v) => (typeof v === 'string' ? v.trim().length : v.length))}
        >
          回答を送信
        </Button>
      </div>
    </form>
  )
}
