import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import {
  modelKey,
  permissions,
  type Catalog,
  type Model,
  type Permission,
  type Selection,
  type SendOptions,
} from '../settings.ts'
import { Button, TextField } from './shared/controls.tsx'
import { Confirmation, Popover } from './shared/floating.tsx'
import { AgentIcon, Icon } from './shared/icons.tsx'
import { usePhone } from './device.ts'

const starKey = 'favorite-models'
function favorites(): string[] {
  try {
    const values: unknown = JSON.parse(localStorage.getItem(starKey) ?? '[]')
    if (Array.isArray(values)) return values.filter((t) => typeof t === 'string')
  } catch {
    /* Favorites are optional. */
  }
  return []
}

let catalogRequest: Promise<Catalog> | undefined
function loadCatalog() {
  return (catalogRequest ??=
    window.thread.catalog?.().catch(() => ({ models: [] })) ?? Promise.resolve({ models: [] }))
}

function displayName(name: string) {
  return name.replace(/^Claude /i, '')
}
function providerName(value: string) {
  return value === 'openai-codex' ? 'Codex' : value === 'anthropic' ? 'Claude' : value
}
function levelName(id: string) {
  return /^(max|xhigh)$/.test(id) ? id : id.charAt(0).toUpperCase() + id.slice(1)
}

interface PanelProps {
  catalog: Catalog
  current?: Selection
  pick: (choice: Selection) => void
  refresh: () => void
}
function Panel({ catalog, current, pick, refresh }: PanelProps) {
  const phone = usePhone()
  const { models } = catalog
  const [stars, setStars] = useState(favorites)
  const providers = [...new Set(models.map((m) => m.provider))]
  const [group, setGroup] = useState<string | null>(
    models.some((m) => stars.includes(modelKey(m))) ? null : (current?.provider ?? providers[0] ?? ''),
  )
  const [query, search] = useState('')
  const [cursor, focus] = useState<number>()
  const field = useRef<HTMLInputElement>(null)
  const list = useId()
  useEffect(() => {
    if (!phone) field.current?.focus({ preventScroll: true })
  }, [phone])
  const currentKey = current && modelKey(current)
  const descriptor = models.find((m) => modelKey(m) === currentKey)
  const q = query.trim().toLowerCase()
  const rows = models
    .filter((m) =>
      q
        ? [m.id, m.name, m.provider, providerName(m.provider)].join(' ').toLowerCase().includes(q)
        : group === null
          ? stars.includes(modelKey(m))
          : group === m.provider,
    )
    .sort((a, b) => Number(stars.includes(modelKey(b))) - Number(stars.includes(modelKey(a))))
  const active =
    cursor ??
    Math.max(
      0,
      rows.findIndex((m) => modelKey(m) === currentKey),
    )
  useEffect(() => {
    const node = document.getElementById(list)
    if (!node) return
    node.scrollTop = 0
    if (!q) node.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' })
  }, [list, group, q])
  function star(key: string) {
    const next = stars.includes(key) ? stars.filter((k) => k !== key) : [...stars, key]
    setStars(next)
    focus(undefined)
    try {
      localStorage.setItem(starKey, JSON.stringify(next))
    } catch {
      /* Still applies while open. */
    }
  }
  function choose(row: Model | undefined) {
    if (!row) return
    const { provider, id, effort } = row
    if (modelKey(row) !== currentKey) pick({ provider, id, effort, fast: false })
    if (!phone) field.current?.focus()
    else field.current?.blur()
    focus(undefined)
  }
  function changeGroup(next: string | null) {
    setGroup(next)
    focus(undefined)
    search('')
    if (!phone) field.current?.focus()
  }
  function keyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0
    if (e.metaKey && /^[1-9]$/.test(e.key)) {
      e.preventDefault()
      choose(rows[+e.key - 1])
      return
    }
    if (e.metaKey && e.shiftKey && step) {
      e.preventDefault()
      const tabs = [null, ...providers]
      changeGroup(tabs[(tabs.indexOf(group) + step + tabs.length) % tabs.length] ?? null)
      return
    }
    if (e.target !== field.current || e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return
    if (step) {
      e.preventDefault()
      const index = Math.max(0, Math.min(rows.length - 1, active + step))
      focus(index)
      document.getElementById(list + index)?.scrollIntoView({ block: 'nearest' })
    } else if (e.key === 'Enter') {
      e.preventDefault()
      choose(rows[active])
    }
  }
  const content = (
    <label className="model-search">
      <Icon name="search" />
      <TextField
        ref={field}
        type="search"
        role="combobox"
        aria-expanded
        aria-controls={list}
        aria-activedescendant={rows[active] ? list + active : undefined}
        aria-label="モデルを検索"
        placeholder="モデルを検索…"
        value={query}
        onChange={(e) => {
          search(e.target.value)
          focus(0)
        }}
      />
    </label>
  )
  return (
    <div className="model-popup" onKeyDown={keyDown}>
      <div className="model-main">
        {phone && content}
        {!q && (
          <nav className="model-rail" aria-label="プロバイダー">
            <Button
              variant="plain"
              className="starred"
              aria-pressed={group === null}
              label="お気に入り"
              icon="star"
              size={phone ? 16 : 20}
              onClick={() => changeGroup(null)}
            />
            {providers.map((p) => (
              <Button
                variant="plain"
                label={providerName(p)}
                key={p}
                hint={providerName(p) + '（Pi）'}
                aria-pressed={group === p}
                onClick={() => changeGroup(p)}
              >
                <AgentIcon model={p} size={phone ? 16 : 20} />
                {phone && providerName(p)}
              </Button>
            ))}
          </nav>
        )}
        <div className="model-center">
          {!phone && content}
          <div className="model-list" role="listbox" id={list} aria-label="モデル">
            {rows.map((m, i) => {
              const key = modelKey(m),
                chosen = key === currentKey,
                starred = stars.includes(key)
              return (
                <div key={key} className={'model-row' + (active === i ? ' highlighted' : '')}>
                  <Button
                    variant="plain"
                    id={list + i}
                    className="model-choice"
                    label={m.name}
                    role="option"
                    aria-selected={chosen}
                    onMouseEnter={() => !phone && focus(i)}
                    onClick={() => choose(m)}
                  >
                    <AgentIcon model={m.provider} size={16} />
                    <span className="ellipsis">{displayName(m.name)}</span>
                    {chosen && <Icon name="check" size={14} />}
                  </Button>
                  <Button
                    variant="plain"
                    className={'favorite' + (starred ? ' starred' : '')}
                    label={starred ? 'お気に入りから削除' : 'お気に入りに追加'}
                    aria-pressed={starred}
                    icon="star"
                    size={phone ? 16 : 13}
                    onClick={() => star(key)}
                  />
                  {!phone && <kbd>{i < 9 ? '⌘' + (i + 1) : ''}</kbd>}
                </div>
              )
            })}
            {!rows.length && (
              <div className="empty" role="status">
                {!models.length
                  ? 'Pi のモデルを取得できませんでした。'
                  : group === null && !q
                    ? 'お気に入りはまだありません'
                    : 'モデルが見つかりません'}
              </div>
            )}
          </div>
        </div>
        {current && descriptor && descriptor.levels.length > 1 && (
          <section className="reasoning">
            <div className="reason-heading">
              <span>{phone ? 'Effort' : 'Reasoning'}</span>
              <small className="ellipsis">{displayName(descriptor.name)}</small>
            </div>
            <div role="radiogroup" aria-label="Effort" className="levels">
              {descriptor.levels.map((level) => (
                <Button
                  variant="plain"
                  role="radio"
                  key={level}
                  label={levelName(level)}
                  aria-checked={level === current.effort}
                  onClick={() => pick({ ...current, effort: level })}
                >
                  <span>{levelName(level)}</span>
                  {level === descriptor.effort && (!phone || current.effort !== level) && (
                    <small>デフォルト</small>
                  )}
                  {!phone && current.effort === level && <Icon name="check" size={14} />}
                </Button>
              ))}
            </div>
          </section>
        )}
      </div>
      <footer className="model-footer">
        {current && descriptor?.supportsFast && (
          <div role="radiogroup" className="snooze-switch speed" aria-label="速度">
            {[false, true].map((fast) => (
              <Button
                key={String(fast)}
                variant="plain"
                label={fast ? 'Fast' : 'Standard'}
                role="radio"
                aria-checked={current.fast === fast}
                aria-pressed={current.fast === fast}
                icon={fast ? 'zap' : undefined}
                size={12}
                onClick={() => pick({ ...current, fast })}
              >
                {fast ? 'Fast' : 'Standard'}
              </Button>
            ))}
          </div>
        )}
        <Button variant="plain" icon="retry" size={14} label="モデル一覧を更新" onClick={refresh} />
        {catalog.current && (
          <Button
            variant="plain"
            label="デフォルトを使用"
            onClick={() => {
              pick(catalog.current!)
              changeGroup(catalog.current!.provider)
            }}
          >
            デフォルトを使用
          </Button>
        )}
      </footer>
    </div>
  )
}

export function Preferences({
  options,
  update,
  last,
}: {
  options: SendOptions
  update: (patch: Partial<SendOptions>) => void
  last: string | null
}) {
  const [catalog, setCatalog] = useState<Catalog>()
  const [confirm, request] = useState<Permission>()
  const [version, reload] = useState(0)
  useEffect(() => {
    let alive = true
    void loadCatalog().then((c) => {
      if (alive) setCatalog(c)
    })
    return () => {
      alive = false
    }
  }, [version])
  const selection = options.selection ?? catalog?.current
  const model = selection && catalog?.models.find((m) => modelKey(m) === modelKey(selection))
  const name = displayName(model?.name ?? selection?.id ?? last ?? 'Pi')
    .replace(/^GPT-/, '')
    .replaceAll('-', ' ')
  const effort = selection && model?.levels.length !== 1 ? levelName(selection.effort) : ''
  const mode = options.permission
  return (
    <div className="prefs" role="group" aria-label="送信設定">
      <Popover
        end
        label="モデルを選択"
        trigger={{
          variant: 'plain',
          className: 'choice choice-model',
          label: [
            'モデルを選択',
            selection?.provider,
            model?.name ?? name,
            effort,
            selection?.fast ? 'Fast' : '',
          ]
            .filter(Boolean)
            .join(' '),
          children: (
            <>
              <AgentIcon model={selection?.provider ?? last} size={16} />
              <span className="ellipsis">{name}</span>
              {effort && <span className="effort">{effort}</span>}
              {selection?.fast && <Icon name="zap" size={12} />}
            </>
          ),
        }}
      >
        {() =>
          catalog ? (
            <Panel
              key={version}
              catalog={catalog}
              current={selection}
              pick={(selection) => update({ selection })}
              refresh={() => {
                catalogRequest = undefined
                setCatalog(undefined)
                reload((v) => v + 1)
              }}
            />
          ) : (
            <div className="empty">Pi のモデルを読み込み中…</div>
          )
        }
      </Popover>
      <Popover
        end
        menu
        label="権限"
        trigger={{
          variant: 'plain',
          className: 'choice choice-permission',
          label: '権限　' + permissions[mode][0],
          children: (
            <>
              {permissions[mode][0]}
              <Icon name="chevron" size={12} />
            </>
          ),
        }}
      >
        {(close) => (
          <div className="permissions">
            {(Object.keys(permissions) as Permission[]).map((k) => (
              <Button
                key={k}
                label={permissions[k][0]}
                role="menuitemradio"
                aria-checked={k === mode}
                variant="menu"
                onClick={() => {
                  close()
                  if (k === mode) return
                  if (k === 'full' || k === 'edit') request(k)
                  else update({ permission: k })
                }}
              >
                <span>
                  {permissions[k][0]}
                  <small>{permissions[k][1]}</small>
                </span>
                {k === mode && <Icon name="check" />}
              </Button>
            ))}
          </div>
        )}
      </Popover>
      {confirm && (
        <Confirmation
          title={permissions[confirm][0] + 'を許可しますか？'}
          description={
            permissions[confirm][1] + ' この会話での操作はプロジェクト外にも影響する場合があります。'
          }
          action="許可する"
          close={() => request(undefined)}
          confirm={() => update({ permission: confirm })}
        />
      )}
    </div>
  )
}
