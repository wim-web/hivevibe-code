import {
  createContext,
  Fragment,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react'
import {
  modelKey,
  permissions,
  offeredPermissions,
  type Catalog,
  type Model,
  type Permission,
  type Selection,
  type SendOptions,
} from '../settings.ts'
import { accountName, agentKind, providerName, type Providers } from '../providers.ts'
import { Button, SearchField } from './shared/controls.tsx'
import { Popover } from './shared/floating.tsx'
import { Select } from './shared/select.tsx'
import { AgentIcon, Icon } from './shared/icons.tsx'
import { usePhone } from './device.ts'

const starKey = 'favorite-models'
export function favorites(): string[] {
  try {
    const values: unknown = JSON.parse(localStorage.getItem(starKey) ?? '[]')
    if (Array.isArray(values)) return values.filter((t) => typeof t === 'string')
  } catch {
    /* Favorites are optional. */
  }
  return []
}

export function persistFavorites(keys: string[]) {
  try {
    localStorage.setItem(starKey, JSON.stringify(keys))
  } catch {}
}

export const ModelSource = createContext<
  | {
      catalog?: Catalog
      list?: Providers
      version: number
      refresh: () => void
      open?: () => void
      starred: { keys: string[]; save: (keys: string[]) => void }
    }
  | undefined
>(undefined)

let catalogRequest: Promise<Catalog> | undefined
function loadCatalog() {
  return (catalogRequest ??=
    window.thread.catalog?.().catch(() => ({ models: [] })) ?? Promise.resolve({ models: [] }))
}

function inlineModelName(name: string) {
  return /^gpt-/i.test(name)
    ? name
        .slice(4)
        .replaceAll('-', ' ')
        .replace(/\b[a-z]/g, (letter) => letter.toUpperCase())
    : name
}

function listedProviders(catalog: Catalog, list?: Providers, current?: Selection) {
  const ids = list
    ? list.entries.filter((entry) => entry.enabled || entry.id === current?.provider).map((entry) => entry.id)
    : [...new Set(catalog.models.map((m) => m.provider))]
  return ids.sort((a, b) => Number(!!agentKind(b)) - Number(!!agentKind(a)))
}

function accountsOf(ids: string[], id: string) {
  const family = agentKind(id)
  return family ? ids.filter((other) => agentKind(other) === family) : [id]
}

export function modelMark(provider?: string, model?: string | null) {
  if (provider) return provider
  if (/^(?:claude|anthropic)/i.test(model ?? '')) return 'claude'
  if (/^(?:gpt-|codex|openai)/i.test(model ?? '')) return 'codex'
}

function accountLabel(id: string, list?: Providers) {
  return accountName(
    list?.entries.find((entry) => entry.id === id) ?? { id, name: providerName(id), preferences: {} },
  )
}

function levelName(id: string) {
  return /^(max|xhigh)$/.test(id) ? id : id.charAt(0).toUpperCase() + id.slice(1)
}

export interface ModelPickerProps {
  catalog: Catalog
  current?: Selection
  pick: (choice: Selection) => void
  refresh: () => void
  providers?: Record<string, { label: string; icon: string }>
  composer?: boolean
  starred?: { keys: string[]; save: (keys: string[]) => void }
}

export function ModelPicker({
  catalog,
  current,
  pick,
  refresh,
  providers: labels,
  composer = false,
  starred: preference,
}: ModelPickerProps) {
  const phone = usePhone()
  const source = useContext(ModelSource)
  const starred = preference ?? source?.starred
  const { models } = catalog
  const [stars, setStars] = useState(() => starred?.keys ?? favorites())
  const providerLabel = (p: string) => labels?.[p]?.label ?? accountLabel(p, source?.list)
  const providerIcon = (p: string) => labels?.[p]?.icon ?? p
  const providers = listedProviders(catalog, source?.list, current)
  const [group, setGroup] = useState<string | null>(
    models.some((m) => stars.includes(modelKey(m)))
      ? null
      : current && providers.includes(current.provider)
        ? current.provider
        : (models[0]?.provider ?? providers[0] ?? ''),
  )
  const accounts = group ? accountsOf(providers, group) : []
  const activeEntry = source?.list?.entries.find((e) => e.id === group)
  const rail = providers.flatMap((id) => {
    const siblings = accountsOf(providers, id)
    if (siblings[0] !== id) return []
    if (siblings.length === 1) return [{ id, name: providerLabel(id) }]
    const shown =
      siblings.find((p) => p === group) ??
      siblings.find((p) => p === current?.provider) ??
      siblings.find((p) => models.some((m) => m.provider === p)) ??
      id
    return [{ id: shown, name: providerName(id) }]
  })
  const firstPi = rail.findIndex(({ id }) => !agentKind(id))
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
        ? [m.id, m.name, m.provider, providerLabel(m.provider)].join(' ').toLowerCase().includes(q)
        : group === null
          ? stars.includes(modelKey(m))
          : group === m.provider,
    )
    .sort((a, b) => Number(stars.includes(modelKey(b))) - Number(stars.includes(modelKey(a))))
  const acrossProviders = !!q || group === null
  const nameCounts = new Map<string, number>()
  if (acrossProviders) {
    for (const { name } of rows) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1)
  }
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
    if (starred) return starred.save(next)
    persistFavorites(next)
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
      const tabs = [null, ...rail.map(({ id }) => id)]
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
    <SearchField
      ref={field}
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
            {rail.map(({ id: p, name }, index) => (
              <Fragment key={p}>
                {index > 0 && index === firstPi && <hr className="provider-rule" aria-label="Pi" />}
                <Button
                  variant="plain"
                  label={name}
                  hint={name}
                  aria-pressed={group === p}
                  onClick={() => changeGroup(p)}
                >
                  <AgentIcon model={providerIcon(p)} size={phone ? 16 : 20} />
                  {phone && name}
                </Button>
              </Fragment>
            ))}
          </nav>
        )}
        <div className="model-center">
          {!phone && content}
          {!q && group && accounts.length > 1 && (
            <Select
              label="アカウント"
              className="model-account-select"
              value={group}
              options={accounts.map((id) => ({ value: id, label: providerLabel(id) }))}
              onChange={changeGroup}
            />
          )}
          <div className="model-list" role="listbox" id={list} aria-label="モデル">
            {rows.map((m, i) => {
              const key = modelKey(m),
                chosen = key === currentKey,
                starred = stars.includes(key)
              const showAccount =
                acrossProviders &&
                ((nameCounts.get(m.name) ?? 0) > 1 || accountsOf(providers, m.provider).length > 1)
              return (
                <div key={key} className={'model-row' + (active === i ? ' highlighted' : '')}>
                  <Button
                    variant="plain"
                    id={list + i}
                    className="model-choice"
                    label={m.name}
                    hint={m.id}
                    aria-description={providerLabel(m.provider)}
                    role="option"
                    aria-selected={chosen}
                    onMouseEnter={() => !phone && focus(i)}
                    onClick={() => choose(m)}
                  >
                    <AgentIcon model={providerIcon(m.provider)} size={16} />
                    <span className="ellipsis">{m.name}</span>
                    {showAccount && (
                      <small className="model-provider-label ellipsis">{providerLabel(m.provider)}</small>
                    )}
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
                {!q && activeEntry && activeEntry.status !== 'ready'
                  ? activeEntry.detail ||
                    (activeEntry.enabled ? '接続先の設定を確認してください。' : 'この接続先は無効です。')
                  : !models.length
                    ? labels || source?.list
                      ? '利用可能なモデルがありません。'
                      : 'モデルを取得できませんでした。接続先を確認してください。'
                    : group === null && !q
                      ? 'お気に入りはまだありません'
                      : 'モデルが見つかりません'}
              </div>
            )}
          </div>
        </div>
        {current && descriptor && (descriptor.levels.length > 1 || !!descriptor.options?.length) && (
          <section className="reasoning">
            {descriptor.levels.length > 1 && (
              <>
                <div className="reason-heading">
                  <span>{phone ? 'Effort' : 'Reasoning'}</span>
                  <small className="ellipsis">
                    {composer ? inlineModelName(descriptor.name) : descriptor.name}
                  </small>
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
              </>
            )}
            {descriptor.options?.map((option) => {
              const selected = current.modelOptions?.[option.id] ?? option.currentValue
              const entries =
                option.type === 'select'
                  ? option.choices.map((choice) => ({ value: choice.id, label: choice.label }))
                  : [
                      { value: 'true', label: 'オン' },
                      { value: 'false', label: 'オフ' },
                    ]
              return (
                <div className="model-option" key={option.id}>
                  <span>{option.label}</span>
                  <Select
                    label={option.label}
                    value={selected === undefined ? '' : String(selected)}
                    options={entries}
                    onChange={(value) =>
                      pick({
                        ...current,
                        modelOptions: {
                          ...current.modelOptions,
                          [option.id]: option.type === 'boolean' ? value === 'true' : value,
                        },
                      })
                    }
                  />
                </div>
              )
            })}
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
        {source?.open && (
          <Button
            variant="plain"
            icon="settings"
            size={14}
            label="接続先とモデルを開く"
            onClick={source.open}
          />
        )}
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

function useModelCatalog() {
  const source = useContext(ModelSource)
  const [catalog, setCatalog] = useState<Catalog>()
  const [version, reload] = useState(0)
  useEffect(() => {
    if (source) return
    let alive = true
    void loadCatalog().then((c) => {
      if (alive) setCatalog(c)
    })
    return () => {
      alive = false
    }
  }, [version, !!source])
  return (
    source ?? {
      catalog,
      version,
      refresh() {
        catalogRequest = undefined
        setCatalog(undefined)
        reload((v) => v + 1)
      },
    }
  )
}

interface ModelDraftProps extends Pick<ModelPickerProps, 'catalog' | 'current' | 'refresh'> {
  save: (selection: Selection | null) => Promise<boolean>
  close: () => void
  resetLabel?: string
}

function ModelDraft({ catalog, current, refresh, save, close, resetLabel }: ModelDraftProps) {
  const [choice, pick] = useState(current)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  async function apply(selection: Selection | null) {
    setSaving(true)
    setFailed(false)
    try {
      if (await save(selection)) close()
      else setFailed(true)
    } catch {
      setFailed(true)
    } finally {
      setSaving(false)
    }
  }
  return (
    <>
      <ModelPicker composer catalog={catalog} current={choice} pick={pick} refresh={refresh} />
      {failed && (
        <p className="model-save-error" role="alert">
          モデルを保存できませんでした。
        </p>
      )}
      <div className="model-draft-actions">
        {resetLabel && (
          <Button label={resetLabel} variant="plain" disabled={saving} onClick={() => void apply(null)}>
            {resetLabel}
          </Button>
        )}
        <Button
          label="適用"
          variant="primary"
          disabled={!choice}
          busy={saving}
          onClick={() => choice && void apply(choice)}
        >
          適用
        </Button>
      </div>
    </>
  )
}

interface ModelControlProps {
  label: string
  current?: Selection
  last?: string | null
  disabled?: boolean
  field?: boolean
  resetLabel?: string
  openSettings?: () => void
  save?: ModelDraftProps['save']
  pick?: (selection: Selection) => void
}

export function ModelControl({
  label,
  current,
  last = null,
  disabled,
  field,
  resetLabel,
  openSettings,
  save,
  pick,
}: ModelControlProps) {
  const { catalog, version, refresh } = useModelCatalog()
  const source = useContext(ModelSource)
  const selection = current ?? catalog?.current
  const model = selection && catalog?.models.find((m) => modelKey(m) === modelKey(selection))
  const modelName = model?.name ?? selection?.id ?? last ?? 'モデルを選択'
  const identity = selection && accountLabel(selection.provider, source?.list)
  const multiple =
    selection &&
    catalog &&
    accountsOf(listedProviders(catalog, source?.list, selection), selection.provider).length > 1
  const name = field ? modelName : inlineModelName(modelName)
  const chipName =
    multiple && agentKind(selection.provider) === 'claude' ? name.replace(/^Claude /i, '') : name
  const effort = selection && model?.levels.length !== 1 ? levelName(selection.effort) : ''
  const value = [identity, modelName, effort, selection?.fast ? 'Fast' : ''].filter(Boolean).join(' ')
  const trigger = {
    variant: 'plain' as const,
    className: field ? 'select-trigger select-field settings-model' : 'choice choice-model',
    label: field ? label : label + ' ' + value,
    hint: value,
    'aria-description': field ? value : undefined,
    disabled,
    children: (
      <>
        <AgentIcon model={modelMark(selection?.provider, last)} size={16} />
        <span className="ellipsis">
          {multiple && <span className="model-account">{identity} </span>}
          {chipName}
        </span>
        {effort && <span className="effort">{effort}</span>}
        {selection?.fast && <Icon name="zap" size={12} />}
        {field && <Icon name="chevron" size={12} />}
      </>
    ),
  }
  if (openSettings) return <Button {...trigger} onClick={openSettings} />
  return (
    <Popover end label={label} trigger={trigger}>
      {(close) =>
        !catalog ? (
          <div className="empty">モデルを読み込み中…</div>
        ) : save ? (
          <ModelDraft
            key={version}
            catalog={catalog}
            current={selection}
            refresh={refresh}
            close={close}
            save={save}
            resetLabel={resetLabel}
          />
        ) : (
          <ModelPicker
            composer={!field}
            key={version}
            catalog={catalog}
            current={selection}
            refresh={refresh}
            pick={pick!}
          />
        )
      }
    </Popover>
  )
}

function permissionChoices(provider?: string) {
  return offeredPermissions(provider).map((value) => ({
    value,
    label: permissions[value][0],
    description: permissions[value][1],
  }))
}

export interface ScopedPreferences {
  permission: Permission
  temporaryPermission?: Permission
  setPermission: (permission?: Permission) => void
  openSettings?: () => void
  saveModel?: ModelDraftProps['save']
  hasModelOverride?: boolean
}

export function Preferences({
  options,
  update,
  last,
  scoped,
  pending,
}: {
  options: SendOptions
  update: (patch: Partial<SendOptions>) => void
  last: string | null
  scoped?: ScopedPreferences
  pending: boolean
}) {
  const choices = permissionChoices(options.selection?.provider)
  return (
    <div className="prefs" role="group" aria-label="送信設定">
      <ModelControl
        label="モデルを選択"
        current={options.selection}
        last={scoped ? null : last}
        disabled={!!scoped && pending}
        openSettings={scoped?.openSettings}
        save={scoped?.saveModel}
        resetLabel={scoped?.hasModelOverride ? 'プロジェクトの設定に戻す' : undefined}
        pick={(selection) => update({ selection })}
      />
      <Select
        label={scoped ? '次の送信の権限' : '権限'}
        value={choices.find((choice) => choice.value === options.permission)?.value ?? 'ask'}
        variant="plain"
        className="choice choice-permission"
        menuClassName="permissions"
        disabled={!!scoped && pending}
        options={choices}
        onChange={(permission) => {
          if (scoped) scoped.setPermission(permission === scoped.permission ? undefined : permission)
          else update({ permission })
        }}
      />
    </div>
  )
}
