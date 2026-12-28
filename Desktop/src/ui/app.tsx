import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { createRoot } from 'react-dom/client'
import type { LifecycleBridge, ThreadBridge, Turn } from '../thread.ts'
import { Button } from './shared/controls.tsx'
import { Confirmation, Tooltips } from './shared/floating.tsx'
import { WorkspaceBar, type Navigation } from './workspace.tsx'
import { Composer } from './composer.tsx'
import { Transcript } from './transcript.tsx'
import { ThreadStore, type Item } from './store.ts'
import { ThreadOverview, type ThreadActions } from './overview.tsx'
import { WindowPicker } from './window-picker.tsx'
import type { Decision } from './snooze.ts'
import { needsResponse, type ThreadView } from './thread-state.ts'

declare global {
  interface Window {
    thread: ThreadBridge
    lifecycle: LifecycleBridge
  }
}

const store = new ThreadStore(window.thread, window.localStorage)

interface Position {
  top: number | null
  selection?: [number, number]
}
type Destination = { id: string; turnId?: number }

function ThreadPanel({
  item,
  position,
  target,
}: {
  item: Item
  position: Position
  target: Destination | null
}) {
  const { view, turns, pending, error } = item
  const { id, state, model, draft, lastId } = view
  const input = useRef<HTMLTextAreaElement>(null)
  const focused = useRef<Destination | null>(null)
  useEffect(() => {
    void store.load(id)
  }, [id])
  useLayoutEffect(() => {
    const el = input.current!
    if (position.selection) el.setSelectionRange(...position.selection)
    return () => {
      position.selection = [el.selectionStart, el.selectionEnd]
    }
  }, [position])
  useLayoutEffect(() => {
    if (!target || target.id !== id || !turns || focused.current === target) return
    focused.current = target
    if (target.turnId) {
      const el = document.getElementById('turn-' + target.turnId)
      el?.scrollIntoView({ block: 'center' })
      el?.focus({ preventScroll: true })
    } else input.current?.focus({ preventScroll: true })
  }, [target, turns, id])
  const markHandled = useCallback(
    (turn: number | null) => {
      store.decide(id, lastId, turn === null ? null : 'handled')
    },
    [id, lastId],
  )
  const choose = useCallback((next: Decision) => store.decide(id, lastId, next), [id, lastId])
  const retry = useCallback(
    (turn: Turn) => {
      void store.retry(id, turn)
      input.current?.focus()
    },
    [id],
  )
  function send() {
    void store.send(id)
    input.current?.focus()
  }
  function stop() {
    void store.stop(id, lastId)
    input.current?.focus()
  }
  return (
    <div id="thread" role="tabpanel" aria-label={view.name}>
      {turns ? (
        <Transcript
          turns={turns}
          position={position}
          retry={retry}
          pending={pending}
          state={state}
          markHandled={markHandled}
          until={view.until}
          choose={choose}
        />
      ) : (
        <div className="empty">
          {error ? (
            <Button variant="action" icon="retry" label="再読み込み" onClick={() => void store.load(id)}>
              再読み込み
            </Button>
          ) : (
            <span role="status" aria-label="会話を読込中" className="spinner" />
          )}
        </div>
      )}
      <Composer
        input={input}
        draft={draft}
        edit={(value, requireSave) => store.edit(id, value, requireSave)}
        send={send}
        stop={state === 'running' ? stop : undefined}
        pending={pending}
        empty={lastId === 0}
        model={model}
        reply={turns?.at(-1)?.reply?.text}
        error={error}
      />
    </div>
  )
}

function QuitConfirmation({ items, tabs }: { items: Item[]; tabs: string[] }) {
  const [request, setRequest] = useState<number | null>(null)
  useEffect(() => window.lifecycle.onQuitRequest(setRequest), [])
  if (request === null) return null
  const active = items.filter((item) => item.view.state === 'running')
  return (
    <Confirmation
      title={active.length ? '実行中の会話が' + active.length + '件あります' : 'すべての実行が終わりました'}
      description={
        active.length
          ? '終了するとPiの処理が止まります。途中の返答と下書きは残ります。再起動後に「再送」でやり直せます。'
          : 'アプリを終了しますか？'
      }
      action={active.length ? '中断して終了' : '終了する'}
      onCancel={() => {
        void window.lifecycle.respondToQuit(request, false)
      }}
      close={() => setRequest(null)}
      confirm={() => window.lifecycle.respondToQuit(request, true)}
    >
      {!!active.length && (
        <ul className="quit-list" aria-label="実行中の会話">
          {active.map(({ view }) => (
            <li key={view.id}>
              <span className="ellipsis">{view.name}</span>
              {!tabs.includes(view.id) && <small>タブは閉じています</small>}
            </li>
          ))}
        </ul>
      )}
    </Confirmation>
  )
}

function SnoozeTimer({ views, nav, muted }: { views: ThreadView[]; nav: Navigation; muted: boolean }) {
  const [returned, setReturned] = useState<ThreadView[]>([])
  const next = views.reduce((at, view) => Math.min(at, view.until ?? Infinity), Infinity)
  useEffect(() => {
    if (!Number.isFinite(next)) return
    let timer: number
    function check() {
      window.clearTimeout(timer)
      const remaining = next - Date.now()
      if (remaining > 0) {
        // Wall time can change while asleep. Recheck on focus and bound long timers.
        timer = window.setTimeout(check, Math.min(60_000, remaining))
        return
      }
      const ready = store.wakeDue()
      if (ready.length) setReturned(ready)
    }
    check()
    const unsubscribe = window.lifecycle.onResume(check)
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', check)
    return () => {
      window.clearTimeout(timer)
      unsubscribe()
      window.removeEventListener('focus', check)
      document.removeEventListener('visibilitychange', check)
    }
  }, [next])
  useEffect(() => {
    if (!returned.length) return
    const timer = setTimeout(() => setReturned([]), 6000)
    return () => clearTimeout(timer)
  }, [returned])
  if (muted || !returned.length) return null
  const active = returned.filter((entry) =>
    views.some((t) => t.id === entry.id && t.lastId === entry.lastId && needsResponse(t)),
  )
  if (!active.length) return null
  const single = active.length === 1 ? active[0] : null
  return (
    <div className="toast" role="status">
      <span className="ellipsis">{single ? single.name : active.length + '件'}</span>が戻りました
      <Button
        variant="plain"
        label="開く"
        onClick={() => {
          setReturned([])
          if (single) nav.open(single.id, single.lastId)
          else nav.showOverview()
        }}
      >
        開く
      </Button>
    </div>
  )
}

function App() {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const { items, layout, undo, loading, failed, creating, error, homeDraft } = snapshot
  const [windows, setWindows] = useState(false)
  const [target, setTarget] = useState<Destination | null>(null)
  const homeInput = useRef<HTMLTextAreaElement>(null)
  const positions = useRef(new Map<string, Position>())
  useEffect(() => store.connect(), [])
  useEffect(() => {
    if (!undo) return
    const timer = setTimeout(() => store.dismissUndo(), 6000)
    return () => clearTimeout(timer)
  }, [undo])
  const nav = useMemo<Navigation>(
    () => ({
      open(id, turnId) {
        setWindows(false)
        setTarget({ id, turnId })
        store.open(id)
      },
      close(id) {
        setTarget(null)
        store.close(id)
        if (!store.getSnapshot().layout.tabs.length) setWindows(false)
      },
      move(id, index) {
        store.move(id, index)
      },
      create() {
        setWindows(false)
        setTarget(null)
        void store.create()
      },
      showOverview() {
        setWindows(false)
        setTarget(null)
        store.overview()
      },
      toggleWindows() {
        setTarget(null)
        setWindows((active) => !active)
      },
    }),
    [],
  )
  const actions = useMemo<ThreadActions>(
    () => ({
      open: nav.open,
      stop: (id, turnId) => {
        void store.stop(id, turnId)
      },
      decide: (id, turnId, decision) => store.decide(id, turnId, decision),
    }),
    [nav],
  )
  const views = useMemo(() => items.map((item) => item.view), [items])
  const byId = new Map(items.map((item) => [item.view.id, item]))
  const tabs = layout.tabs.map((id) => byId.get(id)!.view)
  const selected = layout.selected ? byId.get(layout.selected) : undefined
  function resume() {
    const id = layout.selected ?? layout.closed.at(-1) ?? views[0]?.id
    if (id) nav.open(id)
    else nav.create()
  }
  useEffect(() => {
    function handleKey(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        document.querySelector('dialog[open]')
      )
        return
      const key = event.key.toLowerCase()
      const command = event.metaKey && !event.altKey && !event.ctrlKey
      const { tabs, selected, overview } = layout
      let action: (() => void) | undefined
      if (key === 'escape' && windows) action = nav.toggleWindows
      else if (key === 'escape' && overview && selected) action = () => nav.open(selected)
      else if (event.ctrlKey && key === 'tab' && tabs.length) {
        const index = selected ? tabs.indexOf(selected) : 0
        action = () => nav.open(tabs[(index + (event.shiftKey ? -1 : 1) + tabs.length) % tabs.length]!)
      } else if (command) {
        if (key === 'n' && !event.shiftKey) action = nav.create
        else if (key === 'w' && !event.shiftKey && selected && !overview && !windows)
          action = () => nav.close(selected)
        else if (key === 't' && event.shiftKey)
          action = () => {
            setWindows(false)
            setTarget(null)
            store.reopen()
          }
        else if (key === 'a' && event.shiftKey) action = nav.toggleWindows
        else if (
          key === 'arrowup' &&
          !(event.target instanceof HTMLInputElement) &&
          !(event.target instanceof HTMLTextAreaElement && event.target.value)
        )
          action = nav.showOverview
        else if (/^[1-9]$/.test(key)) {
          const id = tabs[Number(key) - 1]
          if (id) action = () => nav.open(id)
        } else if (
          key === 'z' &&
          !event.shiftKey &&
          undo &&
          !(event.target instanceof HTMLInputElement) &&
          !(event.target instanceof HTMLTextAreaElement && event.target.value)
        )
          action = () => store.undo()
      }
      if (action) {
        event.preventDefault()
        if (!event.repeat) action()
      }
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [nav, layout, windows, undo])

  if (failed)
    return (
      <div className="empty" role="alert">
        会話を読み込めませんでした。
        <Button icon="retry" variant="action" label="再読み込み" onClick={() => location.reload()}>
          再読み込み
        </Button>
      </div>
    )
  if (loading) return null
  if (selected && !positions.current.has(selected.view.id))
    positions.current.set(selected.view.id, { top: null })
  return (
    <>
      <WorkspaceBar
        threads={views}
        resume={resume}
        tabs={tabs}
        selected={selected?.view}
        overview={layout.overview}
        windows={windows}
        creating={creating}
        nav={nav}
      />
      {windows ? (
        <WindowPicker
          threads={views}
          tabs={tabs}
          current={layout.selected}
          actions={actions}
          close={nav.close}
          resume={resume}
        />
      ) : layout.overview || !selected ? (
        <div className="overview-page">
          <ThreadOverview
            key={layout.grouping}
            threads={views}
            grouping={layout.grouping}
            actions={actions}
            resume={resume}
          />
          <Composer
            input={homeInput}
            draft={homeDraft}
            edit={(value, requireSave) => store.edit(null, value, requireSave)}
            send={() => {
              if (homeDraft.trim()) void store.create(true)
            }}
            pending={creating}
            empty
            model={null}
            error=""
            overview={{ grouping: layout.grouping, group: (g) => store.group(g), create: nav.create }}
          />
        </div>
      ) : (
        <ThreadPanel
          key={selected.view.id}
          item={selected}
          position={positions.current.get(selected.view.id)!}
          target={target}
        />
      )}
      {error && (
        <div className="save-error" role="alert">
          {error}
        </div>
      )}
      {undo && (
        <div className="toast" role="status">
          {undo.label}
          <Button variant="plain" label="取り消す" icon="undo" shortcut="⌘Z" onClick={() => store.undo()}>
            取り消す
          </Button>
        </div>
      )}
      <Tooltips />
      <SnoozeTimer views={views} nav={nav} muted={!!undo} />
      <QuitConfirmation items={items} tabs={layout.tabs} />
    </>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
