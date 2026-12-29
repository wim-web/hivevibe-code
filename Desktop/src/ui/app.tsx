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
import { WorkspaceBar, Modes, type Navigation } from './workspace.tsx'
import { Composer } from './composer.tsx'
import { Transcript } from './transcript.tsx'
import { ThreadStore, type Item } from './store.ts'
import { ThreadOverview, type ThreadActions } from './overview.tsx'
import { WindowPicker } from './window-picker.tsx'
import type { Decision } from './snooze.ts'
import { PhoneContext, usePhone, useDevice } from './device.ts'
import { areaOf, isChat, needsResponse, type ThreadView } from './thread-state.ts'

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
  actions,
  work,
}: {
  item: Item
  position: Position
  target: Destination | null
  actions: ThreadActions
  work: ThreadView[]
}) {
  const phone = usePhone()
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
    } else if (!phone) input.current?.focus({ preventScroll: true })
  }, [target, turns, id, phone])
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
      if (phone) input.current?.blur()
      else input.current?.focus()
    },
    [id, phone],
  )
  function send() {
    void store.send(id)
    if (phone) input.current?.blur()
    else input.current?.focus()
  }
  function stop() {
    void store.stop(id, lastId)
    if (phone) input.current?.blur()
    else input.current?.focus()
  }
  return (
    <div id="thread" role="tabpanel" aria-label={view.name}>
      {turns ? (
        <Transcript
          turns={turns}
          related={isChat(view) ? work : undefined}
          actions={actions}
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
        edit={(value) => store.edit(id, value)}
        send={send}
        stop={state === 'running' ? stop : undefined}
        pending={pending}
        placeholder={
          isChat(view)
            ? lastId
              ? '相談を続ける'
              : view.scope?.role === 'assistant'
                ? 'Assistant に相談する'
                : 'Coordinator に相談する'
            : lastId
              ? '続けて伝える'
              : '何をしますか？'
        }
        options={item.options}
        update={(change) => store.configure(id, change)}
        report={(error) => store.report(id, error)}
        model={model}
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
              {!isChat(view) && !tabs.includes(view.id) && <small>タブは閉じています</small>}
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
  const phone = useDevice()
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const { items, layout, undo, loading, failed, creating, error } = snapshot
  const [windows, setWindows] = useState(false)
  const [target, setTarget] = useState<Destination | null>(null)
  const offsets = useRef(new Map<string, number>())
  const positions = useRef(new Map<string, Position>())
  useEffect(() => store.connect(), [])
  useEffect(() => {
    if (!undo) return
    const timer = setTimeout(() => store.dismissUndo(), 6000)
    return () => clearTimeout(timer)
  }, [undo])
  const views = useMemo(() => items.map((i) => i.view), [items])
  const byId = new Map(items.map((item) => [item.view.id, item]))
  const chosen = layout.overview ? layout.chat : layout.selected
  const selected = chosen ? byId.get(chosen) : undefined
  const area = selected ? areaOf(selected.view) : layout.area
  const work = views.filter((t) => !isChat(t) && (area === undefined || areaOf(t) === area))
  const allTabs = layout.tabs.map((id) => byId.get(id)!.view)
  const tabs = allTabs.filter((t) => areaOf(t) === area)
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
        void store.create(area)
      },
      board(project) {
        setWindows(false)
        setTarget(null)
        store.overview(project)
      },
      consult(project, fresh) {
        setWindows(false)
        setTarget(null)
        void store.consult(project, fresh)
      },
      folder() {
        setWindows(false)
        setTarget(null)
        void store.openProject()
      },
      back() {
        setTarget(null)
        setWindows(false)
        store.back()
      },
      group(grouping) {
        store.group(grouping)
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
    [area],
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
  useEffect(() => {
    function handleKey(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        document.querySelector('dialog[open],.popover')
      )
        return
      const key = event.key.toLowerCase()
      const command = event.metaKey && !event.altKey && !event.ctrlKey
      const { selected, overview } = layout
      const ids = tabs.map((t) => t.id)
      let action: (() => void) | undefined
      if (key === 'escape' && windows) action = nav.toggleWindows
      else if (key === 'escape' && overview && layout.chat && !(event.target instanceof HTMLTextAreaElement))
        action = nav.back
      else if (key === 'escape' && overview && !layout.chat && area !== undefined) action = nav.showOverview
      else if (key === 'escape' && overview && !layout.chat && selected) action = () => nav.open(selected)
      else if (event.ctrlKey && key === 'tab' && ids.length) {
        const index = selected ? ids.indexOf(selected) : 0
        action = () => nav.open(ids[(index + (event.shiftKey ? -1 : 1) + ids.length) % ids.length]!)
      } else if (command) {
        if (key === 'n' && !event.shiftKey)
          action = overview && layout.chat ? () => nav.consult(area, true) : nav.create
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
          const id = ids[Number(key) - 1]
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
  }, [nav, layout, windows, undo, tabs, area])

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
  const history = layout.overview ? store.history(area).map((i) => i.view) : []
  const modes = !windows && layout.overview && (
    <Modes
      nav={nav}
      area={area}
      current={selected?.view}
      history={history}
      grouping={layout.grouping}
      creating={creating}
    />
  )
  return (
    <PhoneContext.Provider value={phone}>
      <WorkspaceBar
        threads={views}
        tabs={tabs}
        selected={selected?.view}
        area={area}
        overview={layout.overview}
        windows={windows}
        creating={creating}
        nav={nav}
      />
      <div className={'workspace-content' + (modes ? (phone ? ' phone-modes' : ' desktop-modes') : '')}>
        {!phone && modes}
        {windows ? (
          <WindowPicker
            threads={views}
            tabs={allTabs}
            current={chosen ?? null}
            actions={actions}
            close={nav.close}
            resume={nav.showOverview}
          />
        ) : selected ? (
          <ThreadPanel
            key={selected.view.id}
            item={selected}
            position={positions.current.get(selected.view.id)!}
            target={target}
            actions={actions}
            work={work}
          />
        ) : (
          <ThreadOverview
            key={area ?? 'all'}
            threads={work}
            area={area}
            grouping={layout.grouping}
            actions={actions}
            board={nav.board}
            offsets={offsets.current}
          />
        )}
        {phone && modes}
      </div>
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
      {!phone && <Tooltips />}
      <SnoozeTimer views={views} nav={nav} muted={!!undo} />
      <QuitConfirmation items={items} tabs={layout.tabs} />
    </PhoneContext.Provider>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
