import { AgentButton } from './agent.tsx'
import { Button } from './shared/controls.tsx'
import { ProjectIcon } from './shared/icons.tsx'
import { Tabs } from './tabs.tsx'
import { needsResponse, type ThreadView } from './thread-state.ts'

export const project = 'プロジェクトなし'
export interface Navigation {
  open: (id: string, turnId?: number) => void
  close: (id: string) => void
  move: (id: string, index: number) => void
  create: () => void
  showOverview: () => void
  toggleWindows: () => void
}

export function WorkspaceBar({
  threads,
  resume,
  tabs,
  selected,
  overview,
  windows,
  creating,
  nav,
}: {
  threads: ThreadView[]
  resume: () => void
  tabs: ThreadView[]
  selected: ThreadView | undefined
  overview: boolean
  windows: boolean
  creating: boolean
  nav: Navigation
}) {
  const due = threads.filter(needsResponse)
  const showTabs = !!selected && !overview && !windows
  function next() {
    const ordered = [...new Set([...tabs.filter(needsResponse), ...due])]
    const at = selected && showTabs ? ordered.indexOf(selected) : -1
    const thread = ordered[(at + 1) % ordered.length]
    if (thread) nav.open(thread.id, thread.lastId)
  }
  return (
    <header className="workspace-bar">
      <div className="project-row">
        <Button
          variant="plain"
          className="bee"
          label="見渡す"
          shortcut="⌘↑"
          aria-description={due.length ? due.length + '件が返事待ち' : undefined}
          aria-pressed={overview && !windows}
          onClick={overview && !windows ? resume : nav.showOverview}
        >
          <img src={due.length ? 'bee.svg' : 'bee.svg#asleep'} alt="" width="32" height="32" />
          {!!due.length && <span className="count">{due.length}</span>}
        </Button>
        <div className="projects">
          <div className="project" data-current={showTabs}>
            <Button variant="plain" label={project} aria-expanded={showTabs} onClick={resume}>
              <ProjectIcon />
              <span className="ellipsis">{project}</span>
            </Button>
            {!!due.length && (
              <Button label="返事待ちの会話を開く" variant="plain" className="count" onClick={next}>
                {due.length}
              </Button>
            )}
          </div>
        </div>
        <Button
          icon="windows"
          label={windows ? '戻る' : 'ウィンドウで探す'}
          shortcut="⌘⇧A"
          aria-pressed={windows}
          aria-keyshortcuts="Meta+Shift+A"
          onClick={nav.toggleWindows}
        />
        <AgentButton
          model={selected?.model ?? null}
          ring
          running={threads.some((t) => t.state === 'running')}
        />
      </div>
      {showTabs && (
        <Tabs
          tabs={tabs}
          selected={selected.id}
          open={nav.open}
          close={nav.close}
          move={nav.move}
          create={nav.create}
          creating={creating}
        />
      )}
    </header>
  )
}
