import { useState } from 'react'
import type { Layout } from './layout.ts'
import { Button } from './shared/controls.tsx'
import { Icon, ProjectIcon } from './shared/icons.tsx'
import { ThreadFace } from './agent.tsx'
import { HandleButton } from './handle-button.tsx'
import { SnoozeButton } from './snooze-button.tsx'
import { needsResponse, type Decision, type ThreadView } from './thread-state.ts'
import { project } from './workspace.tsx'

export interface ThreadActions {
  open: (id: string, turnId?: number) => void
  decide: (id: string, turnId: number, value: Decision) => boolean
  stop: (id: string, turnId: number) => void
}

export function ProjectHeading({ open }: { open: () => void }) {
  return (
    <Button variant="plain" label={project} className="overview-title" onClick={open}>
      <ProjectIcon />
      {project}
      <Icon name="chevron" />
    </Button>
  )
}

export function ThreadPill({ thread, actions }: { thread: ThreadView; actions: ThreadActions }) {
  const label = !thread.lastId && thread.draft.trim() ? thread.draft.trim().slice(0, 40) : thread.name
  return (
    <div className={thread.state === 'later' ? 'pill-group deferred' : 'pill-group'}>
      <Button
        variant="plain"
        className={'thread-pill ' + thread.state}
        label={label}
        hint={thread.preview || label}
        onClick={() => actions.open(thread.id)}
      >
        <ThreadFace thread={thread} />
        <span className="ellipsis" data-title={label}>
          {label}
        </span>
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
          <Button
            icon="clock"
            label="あとで見る"
            hint="あとで見る（期限なし）"
            size={15}
            onClick={() => actions.decide(thread.id, thread.lastId, 'later')}
          />
          <SnoozeButton
            placement="card"
            choose={(value) => actions.decide(thread.id, thread.lastId, value)}
          />
        </div>
        <p className="work-result">{thread.preview}</p>
        <div className="work-actions">
          <HandleButton
            id={thread.lastId}
            state={thread.state}
            compact
            markHandled={() => actions.decide(thread.id, thread.lastId, 'handled')}
          />
        </div>
      </div>
    </article>
  )
}

export function ThreadOverview({
  threads,
  grouping,
  actions,
  resume,
}: {
  threads: ThreadView[]
  grouping: Layout['grouping']
  actions: ThreadActions
  resume: () => void
}) {
  // While pointing at a target, keep newly completed jobs in their own slots.
  // They still get the attention color and count immediately.
  const [fixed, setFixed] = useState<Set<string> | null>(null)
  const cards = threads.filter((thread) => needsResponse(thread) && (!fixed || fixed.has(thread.id)))
  const expanded = new Set(cards.map((t) => t.id))
  const small = threads.filter((t) => !expanded.has(t.id))
  const head = <ProjectHeading open={resume} />
  const large = cards.map((t) => <ThreadCard key={t.id} thread={t} actions={actions} />)
  const pills = small.length > 0 && (
    <div className="pills">
      {small.map((t) => (
        <ThreadPill thread={t} key={t.id} actions={actions} />
      ))}
    </div>
  )
  return (
    <main className="viewport overview" aria-label="会話の一覧">
      <div className="cells" onPointerEnter={() => setFixed(expanded)} onPointerLeave={() => setFixed(null)}>
        {grouping === 'project' ? (
          <section className="project-group">
            {head}
            <div className="work-grid">
              {large}
              {pills}
            </div>
          </section>
        ) : (
          <>
            {large.length > 0 && (
              <section className="your-turn" aria-label="あなたの番">
                <div className="project-group">
                  {head}
                  <div className="work-grid">{large}</div>
                </div>
              </section>
            )}
            {pills && (
              <section className="other-work project-group" aria-label="そのほか">
                {head}
                {pills}
              </section>
            )}
          </>
        )}
      </div>
    </main>
  )
}
