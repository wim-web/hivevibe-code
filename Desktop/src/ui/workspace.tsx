import { useEffect, useState } from 'react'
import { AgentButton } from './agent.tsx'
import { Button, TextField } from './shared/controls.tsx'
import { Icon, ProjectIcon } from './shared/icons.tsx'
import { Popover } from './shared/floating.tsx'
import { Tabs } from './tabs.tsx'
import { areaName, areaOf, isChat, needsResponse, type ThreadView } from './thread-state.ts'
import { usePhone } from './device.ts'
import type { Layout } from './layout.ts'

export interface Navigation {
  open: (id: string, turnId?: number) => void
  close: (id: string) => void
  move: (id: string, index: number) => void
  create: () => void
  showOverview: () => void
  toggleWindows: () => void
  board: (area?: string) => void
  folder: () => void
  back: () => void
  consult: (area?: string, fresh?: boolean) => void
  group: (grouping: Layout['grouping']) => void
}
interface Props {
  threads: ThreadView[]
  tabs: ThreadView[]
  selected?: ThreadView
  overview: boolean
  area?: string
  windows: boolean
  creating: boolean
  nav: Navigation
}
function Bee({ active, count, open }: { active: boolean; count: number; open: () => void }) {
  return (
    <Button
      variant="plain"
      className="bee"
      label="見渡す"
      shortcut="⌘↑"
      aria-pressed={active}
      aria-description={count ? count + '件が返事待ち' : undefined}
      onClick={open}
    >
      <img src={count ? 'bee.svg' : 'bee.svg#asleep'} width="32" height="32" alt="" />
      {!!count && <span className="count">{count}</span>}
    </Button>
  )
}

export function WorkspaceBar({ threads, tabs, selected, overview, area, windows, creating, nav }: Props) {
  const phone = usePhone()
  const due = threads.filter((t) => !isChat(t) && needsResponse(t))
  const groups = [...new Set(threads.map(areaOf).filter((g): g is string => g !== undefined))]
  const individual = !overview && !windows && selected
  const chat = overview && selected && isChat(selected)
  const bee = <Bee active={area === undefined && !windows} count={due.length} open={nav.showOverview} />
  const search = (
    <Button
      icon={windows ? 'close' : phone ? 'search' : 'windows'}
      label={windows ? '戻る' : 'ウィンドウで探す'}
      shortcut="⌘⇧A"
      aria-pressed={windows}
      onClick={nav.toggleWindows}
    />
  )
  const add = <Button label="プロジェクトを開く" icon="folder" disabled={creating} onClick={nav.folder} />
  if (phone)
    return (
      <header className="phone-heading">
        {area !== undefined && !windows ? (
          <Button icon="chevron" className="phone-back" label="戻る" onClick={nav.back} />
        ) : (
          bee
        )}
        <div className="heading-copy">
          <strong className="ellipsis">
            {windows ? '会話を探す' : individual ? selected.name : areaName(area)}
          </strong>
          {!windows && (chat || individual) && (
            <small className="ellipsis">{individual ? areaName(area) : selected?.name}</small>
          )}
        </div>
        {windows ? (
          search
        ) : chat ? (
          <Button
            label="新しい相談"
            icon="compose"
            disabled={creating}
            onClick={() => nav.consult(area, true)}
          />
        ) : (
          <>
            <Popover label="プロジェクト" trigger={{ icon: 'folder', label: 'プロジェクト' }}>
              {(close) => (
                <>
                  {groups.map((g) => (
                    <Button
                      variant="menu"
                      label={areaName(g)}
                      key={g}
                      onClick={() => {
                        close()
                        nav.board(g)
                      }}
                    >
                      <ProjectIcon />
                      {areaName(g)}
                    </Button>
                  ))}
                  <hr />
                  <Button
                    variant="menu"
                    label="プロジェクトを開く"
                    icon="folder"
                    onClick={() => {
                      close()
                      nav.folder()
                    }}
                  >
                    プロジェクトを開く
                  </Button>
                </>
              )}
            </Popover>
            {search}
          </>
        )}
        {area !== undefined && !windows && bee}
      </header>
    )
  return (
    <header className="workspace-bar">
      <div className="project-row">
        {bee}
        <div className="projects">
          {groups.map((path) => {
            const current = path === area && !windows
            const waiting = due.filter((t) => areaOf(t) === path)
            const next = waiting[(waiting.findIndex((t) => t.id === selected?.id) + 1) % waiting.length]
            return (
              <div className="project" key={path} data-current={current}>
                <Button
                  variant="plain"
                  label={areaName(path)}
                  hint={path || undefined}
                  aria-expanded={current}
                  onClick={() => nav.board(path)}
                >
                  <ProjectIcon />
                  <span className="ellipsis">{areaName(path)}</span>
                </Button>
                {next && (
                  <Button
                    variant="plain"
                    className="count"
                    label={path ? areaName(path) + 'の返事待ちの会話を開く' : '返事待ちの会話を開く'}
                    onClick={() => nav.open(next.id, next.lastId)}
                  >
                    {waiting.length}
                  </Button>
                )}
              </div>
            )
          })}
        </div>
        {add}
        {search}
        <AgentButton
          model={selected?.model ?? null}
          ring
          running={threads.some((t) => t.state === 'running')}
        />
      </div>
      {individual && (
        <div className="tab-back">
          <Button label="戻る" icon="chevron" variant="plain" onClick={nav.back}>
            戻る
          </Button>
          <Tabs
            tabs={tabs}
            selected={individual.id}
            open={nav.open}
            close={nav.close}
            move={nav.move}
            create={nav.create}
            creating={creating}
          />
        </div>
      )}
    </header>
  )
}

function History({ items, choose }: { items: ThreadView[]; choose: (t: ThreadView) => void }) {
  const [query, filter] = useState('')
  const [hits, setHits] = useState<string[]>([])
  const q = query.trim().toLowerCase()
  useEffect(() => {
    let live = true
    setHits([])
    if (q)
      void window.thread
        .search(q)
        .then((matches) => {
          if (live) setHits(matches.map((m) => m.threadId))
        })
        .catch(() => {})
    return () => {
      live = false
    }
  }, [q])
  const results = items.filter(
    (t) => [t.name, t.draft, t.preview].join(' ').toLowerCase().includes(q) || hits.includes(t.id),
  )
  return (
    <div className="history-panel">
      <label className="find">
        <Icon name="search" size={15} />
        <TextField
          type="search"
          aria-label="相談履歴を検索"
          placeholder="相談履歴を検索"
          value={query}
          onChange={(e) => filter(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter' && results[0]) {
              e.preventDefault()
              choose(results[0])
            }
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              e.currentTarget.closest('.history-panel')?.querySelector('button')?.focus()
            }
          }}
        />
      </label>
      <div className="histories">
        {results.map((t) => (
          <Button
            variant="menu"
            label={t.lastId ? t.name : t.draft || t.name}
            key={t.id}
            aria-current={t === items[0]}
            onClick={() => choose(t)}
          >
            <Icon name="chat" size={15} />
            <span className="history-desc">
              <strong className="ellipsis">{t.name}</strong>
              <small className="ellipsis">{t.draft ? '下書き　' + t.draft : t.preview}</small>
            </span>
            {t === items[0] && <Icon name="check" size={14} />}
          </Button>
        ))}
        {!results.length && <p className="none-found">該当する相談はありません</p>}
      </div>
    </div>
  )
}

export function Modes({
  nav,
  area,
  current,
  history,
  grouping,
  creating,
}: {
  nav: Navigation
  area?: string
  current?: ThreadView
  history: ThreadView[]
  grouping: Layout['grouping']
  creating: boolean
}) {
  const phone = usePhone()
  const role = area ? 'Coordinator' : 'Assistant'
  const chat = !!current
  const hasDraft = history.some((t) => t.draft)
  return (
    <nav className="modebar" aria-label="画面の切り替え">
      <div className="snooze-switch scope-switch" role="group" aria-label={areaName(area)}>
        <Button
          variant="plain"
          label="一覧"
          icon="list"
          size={16}
          aria-pressed={!chat}
          onClick={() => {
            if (chat) nav.board(area)
          }}
        >
          一覧
        </Button>
        {area !== '' && (
          <Button
            variant="plain"
            label={role + ' とチャット'}
            icon="chat"
            size={16}
            aria-pressed={chat}
            disabled={creating}
            onClick={() => {
              if (!chat) nav.consult(area)
            }}
          >
            <span>{role} とチャット</span>
            {!chat && hasDraft && <i className="has-draft" aria-label="下書きあり" />}
          </Button>
        )}
      </div>
      {current ? (
        <>
          {!phone && <span className="current-name ellipsis">{current.name}</span>}
          <Popover
            end
            label={role + ' の履歴'}
            trigger={{
              variant: 'plain',
              className: 'history-trigger',
              label: '相談履歴',
              icon: 'history',
              size: 15,
              children: '履歴',
            }}
          >
            {(close) => (
              <History
                items={history}
                choose={(t) => {
                  close()
                  nav.open(t.id)
                }}
              />
            )}
          </Popover>
          {!phone && (
            <Button
              icon="compose"
              label="新しい相談"
              disabled={creating}
              onClick={() => nav.consult(area, true)}
            />
          )}
        </>
      ) : area === undefined ? (
        <div className="snooze-switch list-sort" role="group" aria-label="まとめ方">
          <Button
            variant="plain"
            icon="hex"
            label="プロジェクトごと"
            aria-pressed={grouping === 'project'}
            onClick={() => nav.group('project')}
          />
          <Button
            variant="plain"
            icon="me"
            label="あなたの番を先に"
            aria-pressed={grouping === 'me'}
            onClick={() => nav.group('me')}
          />
        </div>
      ) : (
        <Button
          variant={phone ? 'icon' : 'plain'}
          label="作業を作成"
          className="desk-new"
          icon="compose"
          disabled={creating}
          onClick={nav.create}
        >
          {!phone && '作業を作成'}
        </Button>
      )}
    </nav>
  )
}
