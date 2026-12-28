import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { isActive, type CommandResult, type ThreadBridge, type Turn } from '../thread.ts'
import { Button } from './shared/controls.tsx'
import { Tooltips } from './shared/floating.tsx'
import { WorkspaceBar, ThreadOverview } from './workspace.tsx'
import { describeThread } from './thread-state.ts'
import { Composer } from './composer.tsx'
import { Transcript } from './transcript.tsx'

declare global {
  interface Window {
    thread: ThreadBridge
  }
}

function append(turns: Turn[], turn: Turn) {
  const last = turns.at(-1)
  if (!last || last.id < turn.id) return [...turns, turn]
  if (last.id !== turn.id || !isActive(last)) return turns
  return [...turns.slice(0, -1), turn]
}

function useTranscript() {
  const [turns, setTurns] = useState<Turn[] | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let loading = true
    const early: Turn[] = []
    const unsubscribe = window.thread.onTurn((turn) => {
      if (loading) early.push(turn)
      else setTurns((current) => append(current ?? [], turn))
    })
    void window.thread
      .read()
      .then((thread) => {
        loading = false
        setTurns(early.reduce(append, thread.turns))
      })
      .catch(() => setFailed(true))
    return unsubscribe
  }, [])
  return { turns, failed }
}

function readLocal(key: string) {
  try {
    return localStorage.getItem(key) ?? ''
  } catch {
    return ''
  }
}

function App() {
  const { turns, failed } = useTranscript()
  const last = turns?.at(-1)
  const active = isActive(last)
  const input = useRef<HTMLTextAreaElement>(null)
  const [draft, setDraft] = useState(() => readLocal('draft'))
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [overview, setOverview] = useState(false)
  const [handled, setHandled] = useState(() => Number(readLocal('handled')) || null)
  const [undo, setUndo] = useState<number | null>(null)
  const busy = useRef(false)
  const thread = useMemo(() => describeThread(turns ?? [], handled), [turns, handled])
  const showOverview = useCallback(() => setOverview(true), [])

  function edit(value: string, requireSave = false) {
    try {
      if (value) localStorage.setItem('draft', value)
      else localStorage.removeItem('draft')
    } catch (reason) {
      if (requireSave) throw reason
      setError('下書きを保存できませんでした。')
    }
    setDraft(value)
  }

  const markHandled = useCallback((id: number | null) => {
    try {
      if (id === null) localStorage.removeItem('handled')
      else localStorage.setItem('handled', String(id))
      setHandled(id)
      setUndo(id)
    } catch {
      setError('対応状況を保存できませんでした。')
    }
  }, [])

  const open = useCallback((id?: number) => {
    setOverview(false)
    requestAnimationFrame(() => {
      if (id) {
        const target = document.getElementById('turn-' + id)
        target?.scrollIntoView({ block: 'center' })
        target?.focus({ preventScroll: true })
      } else input.current?.focus({ preventScroll: true })
    })
  }, [])
  useEffect(() => {
    if (undo === null) return
    if (last?.id !== undo) {
      setUndo(null)
      return
    }
    const timer = setTimeout(() => setUndo(null), 6000)
    return () => clearTimeout(timer)
  }, [undo, last?.id])
  useEffect(() => {
    function handleKey(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || document.querySelector('dialog[open]')) return
      if (event.key === 'Escape' && overview) open()
      if (!event.metaKey || event.altKey || event.ctrlKey) return
      if (event.shiftKey && event.key.toLowerCase() === 'a') {
        event.preventDefault()
        document.querySelector<HTMLButtonElement>('[aria-keyshortcuts="Meta+Shift+A"]')?.click()
      }
      if (
        event.target instanceof HTMLInputElement ||
        (event.target instanceof HTMLTextAreaElement && event.target.value)
      )
        return
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setOverview(true)
      }
      if (event.key === 'z' && undo !== null && last?.id === undo) {
        event.preventDefault()
        markHandled(null)
      }
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [overview, open, undo, last?.id, markHandled])

  const execute = useCallback(async (command: () => Promise<CommandResult>, sent?: string) => {
    if (busy.current) return
    busy.current = true
    setPending(true)
    setError('')
    try {
      const result = await command()
      if (!result.ok) setError(result.error)
      else if (sent !== undefined && input.current?.value === sent) edit('')
    } catch {
      setError('アプリとの接続が切れました。画面を再読み込みしてください。')
    } finally {
      busy.current = false
      setPending(false)
      input.current?.focus()
    }
  }, [])

  const retry = useCallback(
    (turn: Turn) => {
      if (turn.phase === 'failed' || turn.phase === 'cancelled') {
        void execute(() => window.thread.send(turn.prompt.text, turn.id))
      }
    },
    [execute],
  )

  function send() {
    if (!active && draft.trim()) void execute(() => window.thread.send(draft, last?.id ?? 0), draft)
  }
  function stop() {
    if (active && last) void execute(() => window.thread.stop(last.id))
  }

  return (
    <>
      <WorkspaceBar
        thread={thread}
        turns={turns ?? []}
        overview={overview}
        open={open}
        showOverview={showOverview}
      />
      {failed ? (
        <div className="empty" role="alert">
          会話を読み込めませんでした。
          <Button icon="retry" variant="action" label="再読み込み" onClick={() => location.reload()}>
            再読み込み
          </Button>
        </div>
      ) : (
        turns && (
          <>
            {overview && (
              <ThreadOverview thread={thread} open={open} lastId={last?.id} markHandled={markHandled} />
            )}
            <div id="thread" role="tabpanel" aria-label={thread.name} hidden={overview}>
              <Transcript
                turns={turns}
                retry={retry}
                pending={pending}
                state={thread.state}
                markHandled={markHandled}
              />
              <Composer
                input={input}
                draft={draft}
                edit={edit}
                send={send}
                stop={active ? stop : undefined}
                pending={pending}
                empty={!last}
                model={thread.model}
                reply={last?.reply?.text}
                error={error}
              />
            </div>
          </>
        )
      )}
      {undo && undo === last?.id && (
        <div className="toast" role="status">
          片付けました
          <Button
            variant="plain"
            label="取り消す"
            icon="undo"
            shortcut="⌘Z"
            onClick={() => markHandled(null)}
          >
            取り消す
          </Button>
        </div>
      )}
      <Tooltips />
    </>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
