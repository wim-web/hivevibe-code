import { useState, useRef, useLayoutEffect } from 'react'
import type { Layout } from './layout.ts'
import { usePhone } from './device.ts'
import { Button } from './shared/controls.tsx'
import { Icon } from './shared/icons.tsx'
import { ThreadFace } from './agent.tsx'
import { HandleButton } from './handle-button.tsx'
import { SnoozeButton } from './snooze-button.tsx'
import {
  areaName,
  areaOf,
  needsResponse,
  type Decision,
  type ProjectIndex,
  type ThreadView,
} from './thread-state.ts'

export interface ThreadActions {
  open: (id: string, turnId?: number) => void
  decide: (id: string, turnId: number, value: Decision) => boolean
  stop: (id: string, turnId: number) => void
}

export function projectQualifiers(
  projects?: ReadonlyMap<string, { name: string; location?: string; folder?: string }>,
) {
  const qualifiers = new Map<string, string>()
  for (const group of Map.groupBy(projects ?? [], ([, project]) => project.name).values()) {
    if (group.length < 2) continue
    const locations = Map.groupBy(group, ([id, { location, folder }]) => {
      const path = folder ?? id
      const segments = (location ?? path.slice(0, path.lastIndexOf('/'))).split('/').filter(Boolean)
      const owner = segments.at(-1)
      const host = location && !location.startsWith('/') ? segments[0] : undefined
      return [owner, host && host !== owner ? host : undefined].filter(Boolean).join(' · ')
    })
    for (const [label, entries] of locations) {
      for (const [index, [path]] of entries.entries()) {
        const number = String(index + 1)
        qualifiers.set(path, label ? (entries.length === 1 ? label : `${label} · ${number}`) : number)
      }
    }
  }
  return qualifiers
}

export function ProjectHeading({
  open,
  area,
  projects,
}: {
  open: () => void
  area?: string
  projects?: ProjectIndex
}) {
  const name = areaName(area, projects)
  const qualifier = area === undefined ? undefined : projectQualifiers(projects).get(area)
  return (
    <Button
      variant="plain"
      label={name + ' の一覧'}
      aria-description={qualifier}
      className="overview-title"
      onClick={open}
    >
      <span className="project-tab-copy">
        <span className="ellipsis">{name}</span>
        {qualifier && <small className="ellipsis">{qualifier}</small>}
      </span>
      <Icon name="chevron" />
    </Button>
  )
}

export function ThreadPill({
  thread,
  actions,
  projects,
}: {
  thread: ThreadView
  actions: ThreadActions
  projects?: ProjectIndex
}) {
  const path = areaOf(thread)
  const project = path && projects?.get(path)
  const qualifier = path && projectQualifiers(projects).get(path)
  const projectLabel = project && (qualifier ? `${project.name} · ${qualifier}` : project.name)
  const label = !thread.lastId && thread.draft.trim() ? thread.draft.trim().slice(0, 40) : thread.name
  return (
    <div className={thread.state === 'later' ? 'pill-group deferred' : 'pill-group'}>
      <Button
        variant="plain"
        className={'thread-pill ' + thread.state}
        label={label}
        hint={thread.preview || label}
        aria-description={projectLabel || undefined}
        onClick={() => actions.open(thread.id)}
      >
        <ThreadFace thread={thread} />
        <span className="ellipsis" data-title={label}>
          {label}
        </span>
        {projectLabel && <small className="search-project ellipsis">{projectLabel}</small>}
      </Button>
      {thread.state === 'running' && (
        <Button
          variant="icon"
          size={12}
          icon="stop"
          label={thread.name + 'を停止'}
          onClick={() => actions.stop(thread.id, thread.lastId)}
        />
      )}
      {thread.state === 'later' && (
        <>
          <SnoozeButton
            placement="pill"
            deferred
            until={thread.until}
            choose={(value) => actions.decide(thread.id, thread.lastId, value)}
          />
          <Button
            variant="plain"
            className="wake-now"
            icon="undo"
            size={14}
            label={thread.until ? '今すぐ戻す' : 'あとで見るのをやめる'}
            onClick={() => actions.decide(thread.id, thread.lastId, null)}
          />
        </>
      )}
      <HandleButton
        id={thread.lastId}
        state={thread.state}
        compact
        markHandled={(value) => actions.decide(thread.id, thread.lastId, value === null ? null : 'handled')}
      />
    </div>
  )
}

export function TextPreview() {
  return (
    <div className="text-preview" aria-hidden="true">
      <i />
      <i />
      <i />
      <i />
      <i />
    </div>
  )
}

function ThreadCard({ thread, actions }: { thread: ThreadView; actions: ThreadActions }) {
  const phone = usePhone()
  const snooze = (
    <>
      {' '}
      <Button
        icon="clock"
        label="あとで見る"
        hint="あとで見る（期限なし）"
        size={15}
        onClick={() => actions.decide(thread.id, thread.lastId, 'later')}
      />
      <SnoozeButton placement="card" choose={(value) => actions.decide(thread.id, thread.lastId, value)} />
    </>
  )
  return (
    <article className={'work-card ' + thread.state}>
      <TextPreview />
      <div className="work-body">
        <div className="work-title">
          <ThreadFace thread={thread} />
          <Button
            variant="plain"
            label={thread.name}
            className="work-open"
            onClick={() => actions.open(thread.id)}
          >
            <span>{thread.name}</span>
          </Button>
          {!phone && snooze}
        </div>
        <p className="work-result">{thread.preview}</p>
        <div className="work-actions">
          <HandleButton
            id={thread.lastId}
            state={thread.state}
            compact
            markHandled={() => actions.decide(thread.id, thread.lastId, 'handled')}
          />
          {phone && snooze}
        </div>
      </div>
    </article>
  )
}

export function ThreadOverview({
  threads,
  grouping,
  actions,
  area,
  board,
  offsets,
  projects,
}: {
  threads: ThreadView[]
  grouping: Layout['grouping']
  actions: ThreadActions
  area?: string
  board: (area: string) => void
  offsets: Map<string, number>
  projects: ProjectIndex
}) {
  const pane = useRef<HTMLElement>(null)
  const slot = JSON.stringify([area, grouping])
  useLayoutEffect(() => {
    const el = pane.current!
    el.scrollTop = offsets.get(slot) ?? 0
    return () => {
      offsets.set(slot, el.scrollTop)
    }
  }, [slot, offsets])
  // While pointing at a target, keep newly completed jobs in their own slots.
  // They still get the attention color and count immediately.
  const [fixed, setFixed] = useState<Set<string> | null>(null)
  const cards = threads.filter((thread) => needsResponse(thread) && (!fixed || fixed.has(thread.id)))
  const expanded = new Set(cards.map((t) => t.id))
  const small = threads.filter((t) => !expanded.has(t.id))

  const groups = [...new Set(threads.map((t) => areaOf(t)!))]
  const section = (path: string, kind: 'all' | 'due' | 'rest') => {
    const large = kind === 'rest' ? [] : cards.filter((t) => areaOf(t) === path)
    const rest = kind === 'due' ? [] : small.filter((t) => areaOf(t) === path)
    if (!large.length && !rest.length) return null
    const pills = rest.length > 0 && (
      <div className="pills">
        {rest.map((t) => (
          <ThreadPill key={t.id} thread={t} actions={actions} />
        ))}
      </div>
    )
    return (
      <section className={kind === 'rest' ? 'project-group other-work' : 'project-group'} key={path}>
        <ProjectHeading area={path} projects={projects} open={() => board(path)} />
        {kind === 'rest' ? (
          pills
        ) : (
          <div className="work-grid">
            {large.map((t) => (
              <ThreadCard key={t.id} thread={t} actions={actions} />
            ))}
            {pills}
          </div>
        )}
      </section>
    )
  }
  return (
    <main
      className={'viewport overview' + (area !== undefined ? ' local-board' : '')}
      ref={pane}
      aria-label="会話の一覧"
    >
      <div
        className="cells"
        onPointerEnter={(event) => {
          if (event.pointerType !== 'touch') setFixed(expanded)
        }}
        onPointerLeave={() => setFixed(null)}
      >
        {area !== undefined ? (
          <>
            {!!cards.length && (
              <section className="your-turn">
                <div className="project-group">
                  <div className="overview-title">あなたの番</div>
                  <div className="work-grid">
                    {cards.map((t) => (
                      <ThreadCard key={t.id} thread={t} actions={actions} />
                    ))}
                  </div>
                </div>
              </section>
            )}
            {!!small.length && (
              <section className="work-lines">
                <div className="overview-title">{cards.length ? 'ほかの作業' : '作業一覧'}</div>
                {small.map((t) =>
                  t.state === 'later' ? (
                    <ThreadPill key={t.id} thread={t} actions={actions} />
                  ) : (
                    <Button
                      key={t.id}
                      className="work-detail"
                      variant="plain"
                      label={t.name}
                      onClick={() => actions.open(t.id)}
                    >
                      <ThreadFace thread={t} />
                      <span className="summary">
                        <strong className="ellipsis">{t.name}</strong>
                        <small className="ellipsis">
                          {t.draft
                            ? '下書き　' + t.draft
                            : t.readOnlyHistory
                              ? 'Pi の履歴（読み取り専用）'
                              : t.state === 'running'
                                ? '返答中'
                                : t.preview || 'まだメッセージはありません'}
                        </small>
                      </span>
                      <Icon name="chevron" size={15} />
                    </Button>
                  ),
                )}
              </section>
            )}
          </>
        ) : grouping === 'project' ? (
          groups.map((g) => section(g, 'all'))
        ) : (
          <>
            {!!cards.length && (
              <section className="your-turn" aria-label="あなたの番">
                {groups.map((g) => section(g, 'due'))}
              </section>
            )}
            {groups.map((g) => section(g, 'rest'))}
          </>
        )}
        {!threads.length && <p className="empty">まだ作業はありません</p>}
      </div>
    </main>
  )
}
