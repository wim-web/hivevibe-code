import { memo, useState } from 'react'
import type { Turn } from '../thread.ts'
import type { ThreadView } from './thread-state.ts'
import { Button, TextField } from './shared/controls.tsx'
import { AgentIcon, Icon, ProjectIcon } from './shared/icons.tsx'
import { HandleButton, type Handling } from './handle-button.tsx'
import { Popover } from './shared/floating.tsx'

const project = 'プロジェクトなし'

function ThreadFace({ thread }: { thread: ThreadView }) {
  return (
    <span className={'face ' + thread.state} aria-hidden="true">
      <AgentIcon model={thread.model} />
      {thread.state === 'handled' && (
        <i>
          <Icon name="check" stroke={3} size={9} />
        </i>
      )}
    </span>
  )
}

export function AgentButton({
  model,
  ring = false,
  running = false,
}: {
  model: string | null
  ring?: boolean
  running?: boolean
}) {
  return (
    <Popover
      label="Pi の情報"
      trigger={{
        label: 'Pi の情報',
        hint: model ? `Pi · ${model}` : 'Pi',
        variant: ring ? 'plain' : 'icon',
        className: ring ? 'ring' + (running ? ' running' : '') : 'agent',
        children: (
          <>
            {ring && (
              <svg className="ring-outline" viewBox="0 0 26 26" aria-hidden="true">
                <circle cx="13" cy="13" r="11" />
              </svg>
            )}
            <AgentIcon model={model} size={ring ? 14 : 16} />
          </>
        ),
      }}
    >
      {() => (
        <div className="model-info">
          <b>
            <AgentIcon model={model} size={17} />
            Pi
          </b>
          <span>{model ?? 'Piで設定したモデルを使います'}</span>
        </div>
      )}
    </Popover>
  )
}

interface Navigation {
  thread: ThreadView
  open: (turn?: number) => void
}

function FindThread({
  thread,
  turns,
  open,
  close,
}: Navigation & {
  turns: Turn[]
  close: () => void
}) {
  const [text, setText] = useState('')
  const query = text.trim().toLocaleLowerCase()
  const hits = query
    ? turns
        .flatMap((turn) => {
          const message = [turn.prompt.text, turn.reply?.text].find((value) =>
            value?.toLocaleLowerCase().includes(query),
          )
          if (!message) return []
          const start = Math.max(0, message.toLocaleLowerCase().indexOf(query) - 10)
          return [{ id: turn.id, title: (start ? '…' : '') + message.slice(start, start + 80) }]
        })
        .reverse()
    : [{ id: undefined, title: thread.name }]
  function select(id?: number) {
    close()
    open(id)
  }
  return (
    <div className="finder">
      <TextField
        type="search"
        value={text}
        aria-label="会話内を検索"
        placeholder="会話内を検索"
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (
            event.key === 'Enter' &&
            !event.nativeEvent.isComposing &&
            event.nativeEvent.keyCode !== 229 &&
            hits.length
          )
            select(hits[0]?.id)
        }}
      />
      {hits.slice(0, 20).map((hit) => (
        <Button key={hit.id ?? 'thread'} variant="menu" label={hit.title} onClick={() => select(hit.id)}>
          <ThreadFace thread={thread} />
          <span className="ellipsis">{hit.title}</span>
        </Button>
      ))}
      {!hits.length && <p role="status">見つかりませんでした</p>}
    </div>
  )
}

export const WorkspaceBar = memo(function WorkspaceBar({
  thread,
  turns,
  overview,
  open,
  showOverview,
}: Navigation & {
  turns: Turn[]
  overview: boolean
  showOverview: () => void
}) {
  const due = thread.state === 'attention'
  return (
    <header className="workspace-bar">
      <div className="project-row">
        <Button
          variant="plain"
          className="bee"
          label="見渡す"
          shortcut="⌘↑"
          aria-pressed={overview}
          onClick={overview ? () => open() : showOverview}
        >
          <img src={due ? 'bee.svg' : 'bee.svg#asleep'} alt="" width="32" height="32" />
          {due && <span className="count">1</span>}
        </Button>
        <div className="projects">
          <div className="project" data-current={!overview}>
            <Button variant="plain" label={project} aria-expanded={!overview} onClick={() => open()}>
              <ProjectIcon />
              <span className="ellipsis">{project}</span>
            </Button>
            {due && (
              <Button
                label="返事待ちの会話を開く"
                variant="plain"
                className="count"
                onClick={() => open(turns.at(-1)?.id)}
              >
                1
              </Button>
            )}
          </div>
        </div>
        <Popover
          label="ウィンドウで探す"
          trigger={{
            icon: 'windows',
            label: 'ウィンドウで探す',
            shortcut: '⌘⇧A',
            'aria-keyshortcuts': 'Meta+Shift+A',
          }}
        >
          {(close) => <FindThread turns={turns} thread={thread} close={close} open={open} />}
        </Popover>
        <AgentButton model={thread.model} ring running={thread.state === 'running'} />
      </div>
      {!overview && (
        <div className="thread-row">
          <div className="thread-tabs" role="tablist" aria-label={project}>
            <div className={'thread-tab ' + thread.state}>
              <Button
                variant="plain"
                role="tab"
                aria-selected="true"
                aria-controls="thread"
                className="thread-title"
                aria-description={due ? '返事待ち' : undefined}
                label={thread.name}
                hint={thread.name}
                onClick={() => open()}
              >
                <ThreadFace thread={thread} />
                <span className="ellipsis" data-title={thread.name}>
                  {thread.name}
                </span>
              </Button>
              <Button
                variant="plain"
                className="close-tab"
                icon="close"
                size={13}
                stroke={2.2}
                label="タブを閉じる"
                hint="タブを閉じる（会話は残ります）"
                onClick={showOverview}
              />
            </div>
          </div>
          <Button icon="plus" size={16} label="新しく始める" unavailable="現在は会話1件のみ" />
        </div>
      )}
    </header>
  )
})

export function ThreadOverview({
  thread,
  open,
  lastId,
  markHandled,
}: Navigation & { lastId?: number; markHandled: Handling['markHandled'] }) {
  return (
    <div className="overview">
      <section>
        <Button variant="plain" label={project} className="overview-title" onClick={() => open()}>
          <ProjectIcon />
          {project}
          <Icon name="chevron" />
        </Button>
        <div className="overview-actions">
          <Button
            variant="plain"
            className={'thread-pill ' + thread.state}
            label={thread.name}
            onClick={() => open()}
          >
            <ThreadFace thread={thread} />
            <span className="ellipsis">{thread.name}</span>
          </Button>
          {lastId !== undefined && (
            <HandleButton compact id={lastId} state={thread.state} markHandled={markHandled} />
          )}
        </div>
      </section>
    </div>
  )
}
