import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { SearchHit } from '../thread.ts'
import type { ProjectIndex, ThreadView } from './thread-state.ts'
import { areaName, areaOf, isChat, needsResponse } from './thread-state.ts'
import { formatTime } from './snooze.ts'
import { Button, TextField } from './shared/controls.tsx'
import { Icon } from './shared/icons.tsx'
import { ThreadFace } from './agent.tsx'
import {
  ProjectHeading,
  TextPreview,
  ThreadPill,
  projectQualifiers,
  type ThreadActions,
} from './overview.tsx'

export function WindowPicker({
  threads,
  projects,
  tabs,
  current,
  actions,
  close,
  resume,
}: {
  threads: ThreadView[]
  projects: ProjectIndex
  tabs: ThreadView[]
  current: string | null
  actions: ThreadActions
  close: (id: string) => void
  resume: () => void
}) {
  const [query, setQuery] = useState('')
  const [matches, setMatches] = useState<{ query: string; hits: SearchHit[]; error?: boolean }>({
    query: '',
    hits: [],
  })
  const [cursor, setCursor] = useState<number | null>(null)
  const grid = useRef<HTMLDivElement>(null)
  const [outside, setOutside] = useState<{ count: number; below: boolean; target: HTMLElement } | null>(null)
  const term = query.trim().toLowerCase()
  const qualifiers = projectQualifiers(projects)
  useEffect(() => {
    if (!term) return
    let live = true
    window.thread
      .search(term)
      .then((hits) => {
        if (live) setMatches({ query: term, hits })
      })
      .catch(() => {
        if (live) setMatches({ query: term, hits: [], error: true })
      })
    return () => {
      live = false
    }
  }, [term])
  const hits = term && matches.query === term ? matches.hits : []
  const latest = new Map(hits.map((hit) => [hit.threadId, hit]))
  const tabIds = new Set(tabs.map((t) => t.id))
  const match = (thread: ThreadView) =>
    !term ||
    latest.has(thread.id) ||
    [
      thread.name,
      thread.draft,
      thread.model,
      areaName(areaOf(thread), projects),
      areaOf(thread),
      thread.scope?.role,
    ].some((value) => value?.toLowerCase().includes(term))
  const visible = tabs.filter(match)
  const closed = threads.filter((t) => !tabIds.has(t.id) && match(t) && (!!term || !tabs.length || isChat(t)))
  const results = [...visible, ...closed]
  const selected = cursor === null ? null : Math.max(0, Math.min(cursor, results.length - 1))
  const resultsKey = visible.map((t) => t.id + ':' + t.state).join(',')
  useLayoutEffect(() => {
    const list = grid.current!
    const pane = list.parentElement!
    function measure() {
      const bounds = pane.getBoundingClientRect()
      const due = Array.from(list.querySelectorAll<HTMLElement>('.window-item.due'))
      const below = due.filter((card) => card.getBoundingClientRect().bottom > bounds.bottom + 4)
      const off = below.length
        ? below
        : due.filter((card) => card.getBoundingClientRect().top < bounds.top - 4).reverse()
      const target = off[0]
      setOutside(target ? { target, count: off.length, below: !!below.length } : null)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(pane)
    observer.observe(list)
    pane.addEventListener('scroll', measure)
    measure()
    return () => {
      observer.disconnect()
      pane.removeEventListener('scroll', measure)
    }
  }, [resultsKey])
  function choose(thread: ThreadView) {
    actions.open(thread.id, latest.get(thread.id)?.turnId)
  }
  useEffect(() => {
    grid.current?.querySelector('.picked')?.scrollIntoView({ block: 'nearest' })
  }, [selected, term])
  return (
    <div className="picker">
      <main className="viewport" aria-label="ウィンドウ">
        <div className="cells window-cells" ref={grid}>
          {!!visible.length && (
            <section>
              <ProjectHeading open={resume} />
              <div className="window-grid">
                {visible.map((thread, i) => {
                  const due = needsResponse(thread)
                  const path = areaOf(thread)
                  const project = path && projects.get(path)
                  const qualifier = path && qualifiers.get(path)
                  const projectLabel =
                    project && (qualifier ? `${project.name} · ${qualifier}` : project.name)
                  const snippet = latest.get(thread.id)?.text || thread.preview
                  return (
                    <article
                      key={thread.id}
                      className={'window-item ' + (due ? 'due ' : '') + (selected === i ? 'picked' : '')}
                    >
                      <div className="window-title">
                        <ThreadFace thread={thread} />
                        <Button
                          variant="plain"
                          label={thread.name}
                          aria-description={projectLabel || undefined}
                          className="window-open"
                          onClick={() => choose(thread)}
                        >
                          <span className="window-open-copy">
                            <span className="ellipsis">{thread.name}</span>
                            {projectLabel && (
                              <small className="search-project ellipsis">{projectLabel}</small>
                            )}
                          </span>
                        </Button>
                        <Button
                          icon="close"
                          label={thread.name + 'を閉じる'}
                          size={13}
                          onClick={() => close(thread.id)}
                        />
                      </div>
                      {due ? (
                        <>
                          <TextPreview />
                          <div className="window-response">
                            <p>{snippet}</p>
                            <Button
                              variant="action"
                              label="見た"
                              hint="対応済みにする"
                              onClick={() => actions.decide(thread.id, thread.lastId, 'handled')}
                            >
                              見た
                            </Button>
                          </div>
                        </>
                      ) : (
                        <>
                          <div className="window-body">
                            {!!thread.lastId && <span>{thread.prompt}</span>}
                            <p>{snippet || thread.draft}</p>
                          </div>
                          <div className="window-status ellipsis">
                            {thread.state === 'running'
                              ? '返答中'
                              : thread.state === 'handled'
                                ? '片付けました'
                                : thread.state === 'later'
                                  ? thread.until
                                    ? formatTime(thread.until) + 'に戻ります'
                                    : 'あとで見ます'
                                  : thread.draft
                                    ? '下書き'
                                    : ''}
                          </div>
                        </>
                      )}
                    </article>
                  )
                })}
              </div>
            </section>
          )}
          {!!closed.length && (
            <div className="pills" aria-label="その他の会話">
              {closed.map((thread, index) => (
                <div className={selected === index + visible.length ? 'picked' : ''} key={thread.id}>
                  <ThreadPill
                    thread={thread}
                    projects={projects}
                    actions={{ ...actions, open: () => choose(thread) }}
                  />
                </div>
              ))}
            </div>
          )}
          {!results.length && matches.query === term && (
            <div className="empty">
              <img src="bee.svg#asleep" alt="" width="64" height="64" />
              {matches.error ? '検索できませんでした' : '見つかりません'}
            </div>
          )}
        </div>
      </main>
      <div className="composer-area">
        <div className="composer">
          <div className="composer-row">
            <span className="find-icon">
              <Icon name="search" size={17} />
            </span>
            <TextField
              autoFocus
              type="search"
              value={query}
              maxLength={512}
              placeholder="開いているタブを探す"
              aria-label="開いているタブを探す"
              onChange={(event) => {
                setQuery(event.target.value)
                setCursor(null)
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
                if (event.key === 'Enter') {
                  // The destination's textarea can gain focus before the browser
                  // inserts the newline. Keep that keystroke in the picker.
                  event.preventDefault()
                  if (event.repeat || (!term && selected === null)) return
                  const thread = results[selected ?? 0]
                  if (thread) choose(thread)
                  return
                }
                const columns = window.innerWidth <= 560 ? 2 : window.innerWidth >= 900 ? 4 : 3
                const step =
                  event.key === 'ArrowUp'
                    ? -columns
                    : event.key === 'ArrowDown'
                      ? columns
                      : term
                        ? 0
                        : event.key === 'ArrowLeft'
                          ? -1
                          : event.key === 'ArrowRight'
                            ? 1
                            : 0
                if (step && results.length) {
                  event.preventDefault()
                  const from =
                    selected ??
                    Math.max(
                      0,
                      results.findIndex((t) => t.id === current),
                    )
                  setCursor(Math.min(results.length - 1, Math.max(0, from + step)))
                }
              }}
            />
            {outside && (
              <Button
                className="offscreen"
                icon={outside.below ? 'down' : 'send'}
                variant="plain"
                label={(outside.below ? '下' : '上') + 'に' + outside.count + '件、あなたの番'}
                size={15}
                stroke={2.6}
                onClick={() =>
                  outside.target.scrollIntoView({
                    block: 'center',
                    behavior: matchMedia('(prefers-reduced-motion:reduce)').matches ? 'instant' : 'smooth',
                  })
                }
              >
                {outside.count}
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
