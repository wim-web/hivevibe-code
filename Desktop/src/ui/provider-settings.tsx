import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import {
  providerColors,
  type ProviderCandidate,
  type ProviderChange,
  type ProviderEntry,
  type ProviderPreferences,
  type ProviderResult,
  type Providers,
} from '../providers.ts'
import { modelKey, type Model } from '../settings.ts'
import { Button, ChoiceField, SearchField, TextField } from './shared/controls.tsx'
import { Modal } from './shared/floating.tsx'
import { AgentIcon, Icon } from './shared/icons.tsx'
import { Select } from './shared/select.tsx'

interface ProviderSettingsProps {
  list?: Providers
  busy: boolean
  error: string
  refresh: () => void
  update: (change: ProviderChange) => Promise<ProviderResult>
  favorites: string[]
  saveFavorites: (keys: string[]) => void
}

type Apply = (change: ProviderChange) => Promise<boolean>

const statuses = {
  ready: '設定済み',
  checking: '確認中',
  unauthenticated: '未認証',
  missing: '未検出',
  disabled: '無効',
  error: '確認できません',
}
const authLabels = { cli: 'CLI', pi: 'Pi サインイン', key: 'API キー', local: 'ローカル' }
const colors = providerColors.map((value) => ({ value, label: value }))
const modelGroups = [
  { id: 'favorite', label: 'お気に入り' },
  { id: 'visible', label: '表示するモデル' },
  { id: 'hidden', label: '非表示のモデル' },
] as const

function providerName(entry: ProviderEntry) {
  return entry.preferences.label || entry.name
}

function ProviderMark({
  entry,
}: {
  entry: Pick<ProviderEntry, 'id'> & { preferences?: ProviderPreferences }
}) {
  return (
    <span className="provider-mark" data-color={entry.preferences?.color}>
      <AgentIcon model={entry.id} size={19} />
    </span>
  )
}

function ProviderStatus({ entry }: { entry: ProviderEntry }) {
  const status = entry.enabled ? entry.status : 'disabled'
  return (
    <span className="provider-status" data-status={status}>
      <span aria-hidden="true" />
      {statuses[status]}
    </span>
  )
}

function ProviderSwitch({
  id,
  label,
  checked,
  disabled,
  onChange,
}: {
  id?: string
  label: string
  checked: boolean
  disabled?: boolean
  onChange: (checked: boolean) => void
}) {
  return (
    <label className="provider-switch">
      <ChoiceField
        id={id}
        type="checkbox"
        role="switch"
        aria-label={label}
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span aria-hidden="true" />
    </label>
  )
}

function ProviderError({ message }: { message?: string }) {
  return message ? (
    <p className="provider-error" role="alert">
      <Icon name="alert" size={15} />
      <span>{message}</span>
    </p>
  ) : null
}

function ProviderList({
  list,
  busy,
  refresh,
  open,
  add,
  apply,
}: {
  list?: Providers
  busy: boolean
  refresh: () => void
  open: (id: string) => void
  add: () => void
  apply: Apply
}) {
  const groups = [
    { id: 'agents', title: 'エージェント', entries: list?.entries.filter((entry) => entry.auth === 'cli') },
    { id: 'pi', title: 'Pi', entries: list?.entries.filter((entry) => entry.auth !== 'cli') },
  ]
  return (
    <>
      <header className="provider-heading">
        <h2>アカウント</h2>
        <div className="provider-actions">
          <Button label="接続状態を更新" variant="plain" icon="retry" busy={busy} onClick={refresh}>
            {busy ? '確認中…' : '更新'}
          </Button>
          <Button label="接続先を追加" variant="action" icon="plus" disabled={!list} onClick={add}>
            追加
          </Button>
        </div>
      </header>
      {list ? (
        <div className="provider-card">
          {groups.map((group) => (
            <section key={group.id} className="provider-list-group" data-provider-group={group.id}>
              <h3>{group.title}</h3>
              {group.entries?.length ? (
                <ul>
                  {group.entries.map((entry) => (
                    <li key={entry.id} className="provider-list-row">
                      <Button
                        label={providerName(entry) + ' の設定を開く'}
                        className="provider-list-trigger"
                        data-provider-id={entry.id}
                        variant="plain"
                        aria-description={statuses[entry.enabled ? entry.status : 'disabled']}
                        onClick={() => open(entry.id)}
                      >
                        <ProviderMark entry={entry} />
                        <span className="provider-name">
                          <strong>{providerName(entry)}</strong>
                          <small>
                            {entry.account && entry.account !== providerName(entry)
                              ? entry.account
                              : authLabels[entry.auth]}
                          </small>
                        </span>
                        <ProviderStatus entry={entry} />
                        <Icon name="chevron" size={14} />
                      </Button>
                      <ProviderSwitch
                        label={providerName(entry) + ' を有効にする'}
                        checked={entry.enabled}
                        disabled={busy}
                        onChange={(enabled) => void apply({ kind: 'edit', id: entry.id, patch: { enabled } })}
                      />
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="provider-empty">
                  {group.id === 'pi' ? 'Pi 経由の接続先は追加されていません。' : 'エージェントがありません。'}
                </p>
              )}
            </section>
          ))}
        </div>
      ) : (
        busy && (
          <p className="provider-empty" role="status">
            接続状態を確認しています…
          </p>
        )
      )}
    </>
  )
}

function ProviderDialog({
  title,
  busy,
  close,
  children,
}: {
  title: string
  busy: boolean
  close: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const id = useId()
  return (
    <Modal
      ref={ref}
      aria-labelledby={id}
      className="provider-dialog"
      onCancel={(event) => {
        event.preventDefault()
        if (!busy) close()
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') event.stopPropagation()
      }}
    >
      <header>
        <h2 id={id}>{title}</h2>
        <Button label="閉じる" icon="close" disabled={busy} onClick={close} />
      </header>
      {children}
    </Modal>
  )
}

function AddProviderDialog({
  list,
  busy,
  initial,
  error,
  close,
  add,
}: {
  list?: Providers
  busy: boolean
  initial?: ProviderCandidate
  error: string
  close: () => void
  add: (change: Extract<ProviderChange, { kind: 'add' }>) => Promise<void>
}) {
  const [candidate, choose] = useState(initial)
  const [query, search] = useState('')
  const [name, setName] = useState('')
  const [home, setHome] = useState('')
  const results = useRef<HTMLDivElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const nameInput = useRef<HTMLInputElement>(null)
  const homeHint = useId()
  const term = query.trim().normalize('NFKC').toLowerCase()
  const matches =
    list?.addable.filter((item) =>
      [item.name, item.id, authLabels[item.auth]].some((value) =>
        value.normalize('NFKC').toLowerCase().includes(term),
      ),
    ) ?? []
  const groups = [
    { title: 'エージェント', choices: matches.filter((item) => item.auth === 'cli') },
    { title: 'サインイン', choices: matches.filter((item) => item.auth === 'pi') },
    { title: 'API キー', choices: matches.filter((item) => item.auth === 'key') },
    { title: 'ローカル', choices: matches.filter((item) => item.auth === 'local') },
  ]
  const named = candidate?.auth === 'cli'
  useEffect(() => {
    ;(candidate ? nameInput.current : searchInput.current)?.focus()
  }, [candidate])

  function pick(item: ProviderCandidate) {
    if (busy) return
    if (item.auth === 'cli' || item.auth === 'local') {
      choose(item)
      return
    }
    void add({ kind: 'add', candidate: item.id })
  }

  return (
    <ProviderDialog
      title={named ? candidate.name + ' のアカウントを追加' : '接続先を追加'}
      busy={busy}
      close={close}
    >
      <ProviderError message={error || list?.error} />
      {candidate ? (
        <form
          className="provider-add-form"
          onSubmit={(event) => {
            event.preventDefault()
            if (busy || !name.trim()) return
            void add({
              kind: 'add',
              candidate: candidate.id,
              name: name.trim() || undefined,
              home: named ? home.trim() || undefined : undefined,
            })
          }}
        >
          <label>
            表示名
            <TextField
              ref={nameInput}
              required
              autoComplete="off"
              readOnly={busy}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          {named && (
            <label>
              設定ディレクトリ
              <TextField
                autoComplete="off"
                spellCheck={false}
                placeholder="自動で割り当てる"
                aria-label="設定ディレクトリ"
                aria-describedby={homeHint}
                readOnly={busy}
                value={home}
                onChange={(event) => setHome(event.target.value)}
              />
              <small id={homeHint}>追加後は変更できません。</small>
            </label>
          )}
          <div className="provider-dialog-actions">
            <Button
              label={initial ? 'キャンセル' : '接続先の種類に戻る'}
              variant="plain"
              disabled={busy}
              onClick={() => {
                if (initial) close()
                else {
                  choose(undefined)
                  setName('')
                  setHome('')
                }
              }}
            >
              {initial ? 'キャンセル' : '戻る'}
            </Button>
            <Button label="追加" variant="primary" type="submit" disabled={busy || !name.trim()}>
              追加
            </Button>
          </div>
        </form>
      ) : (
        <>
          <SearchField
            ref={searchInput}
            aria-label="接続先を検索"
            placeholder="接続先を検索"
            value={query}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => search(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return
              if (event.key === 'Escape' && query) {
                event.preventDefault()
                search('')
              } else if (event.key === 'Enter' || event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                const buttons = results.current?.querySelectorAll<HTMLButtonElement>('button:enabled')
                const choice =
                  event.key === 'ArrowUp' ? buttons?.item((buttons?.length ?? 0) - 1) : buttons?.item(0)
                if (!choice) return
                event.preventDefault()
                if (event.key === 'Enter') choice.click()
                else choice.focus()
              }
            }}
          />
          <div
            className="provider-candidates"
            ref={results}
            onKeyDown={(event) => {
              if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
              event.preventDefault()
              const options = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')]
              const index = options.indexOf(event.target as HTMLButtonElement)
              const next = options[index + (event.key === 'ArrowDown' ? 1 : -1)]
              if (next) next.focus()
              else if (event.key === 'ArrowUp') searchInput.current?.focus()
            }}
          >
            {groups.map(
              (group) =>
                group.choices.length > 0 && (
                  <section key={group.title}>
                    <h3>{group.title}</h3>
                    {group.choices.map((item) => (
                      <Button
                        key={item.id}
                        label={item.name}
                        variant="menu"
                        disabled={busy}
                        onClick={() => pick(item)}
                      >
                        <ProviderMark entry={item} />
                        <span>{item.name}</span>
                        <Icon name="chevron" size={14} />
                      </Button>
                    ))}
                  </section>
                ),
            )}
            {!matches.length && (
              <p className="provider-empty" role="status">
                {term ? '一致する接続先がありません。' : '追加できる接続先がありません。'}
              </p>
            )}
          </div>
        </>
      )}
    </ProviderDialog>
  )
}

function ProviderSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="provider-section">
      <h3>{title}</h3>
      <div className="provider-card">{children}</div>
    </section>
  )
}

function ProviderRow({ label, note, children }: { label: string; note?: string; children: ReactNode }) {
  return (
    <div className="provider-setting">
      <div>
        <div className="provider-label">{label}</div>
        {note && <small>{note}</small>}
      </div>
      <div className="provider-setting-control">{children}</div>
    </div>
  )
}

function TextSetting({
  label,
  note,
  value = '',
  placeholder,
  busy,
  bounds,
  save,
}: {
  label: string
  note?: string
  value?: string
  placeholder?: string
  busy: boolean
  bounds?: readonly [number, number]
  save: (value: string) => Promise<boolean>
}) {
  const [draft, setDraft] = useState(value)
  const [invalid, setInvalid] = useState(false)
  const id = useId()
  useEffect(() => {
    setDraft(value)
    setInvalid(false)
  }, [value])

  function commit() {
    const clean = draft.trim()
    if (busy) return
    if (clean === value) {
      setDraft(value)
      return
    }
    if (bounds && clean && (!/^\d+$/.test(clean) || Number(clean) < bounds[0] || Number(clean) > bounds[1])) {
      setInvalid(true)
      return
    }
    void save(clean).then((saved) => {
      if (saved) setDraft(clean)
    })
  }

  return (
    <ProviderRow label={label} note={note}>
      <div className="provider-input-wrap">
        <TextField
          value={draft}
          aria-label={label}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? id : undefined}
          placeholder={placeholder}
          inputMode={bounds ? 'numeric' : undefined}
          autoComplete="off"
          spellCheck={false}
          readOnly={busy}
          onChange={(event) => {
            setDraft(event.target.value)
            setInvalid(false)
          }}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.key === 'Enter') {
              event.preventDefault()
              event.currentTarget.blur()
            } else if (event.key === 'Escape' && (draft !== value || invalid)) {
              event.preventDefault()
              event.stopPropagation()
              setDraft(value)
              setInvalid(false)
            }
          }}
        />
        {invalid && bounds && (
          <small id={id} className="provider-invalid" role="alert">
            {bounds[0].toLocaleString()}〜{bounds[1].toLocaleString()} の整数を入力してください。
          </small>
        )}
      </div>
    </ProviderRow>
  )
}

function SecretSetting({
  entry,
  label,
  apply,
  busy,
}: {
  entry: ProviderEntry
  label: string
  apply: Apply
  busy: boolean
}) {
  const [value, setValue] = useState('')
  return (
    <ProviderRow label={label} note={entry.keySaved ? '保存済み' : undefined}>
      <form
        className="provider-inline-form"
        onSubmit={async (event) => {
          event.preventDefault()
          if (!busy && value.trim() && (await apply({ kind: 'secret', id: entry.id, value }))) setValue('')
        }}
      >
        <TextField
          type="password"
          autoComplete="off"
          spellCheck={false}
          aria-label={label}
          value={value}
          readOnly={busy}
          onChange={(event) => setValue(event.target.value)}
        />
        <Button label={label + 'を保存'} variant="action" type="submit" disabled={busy || !value.trim()}>
          保存
        </Button>
        {entry.keySaved && (
          <Button
            label={label + 'を消去'}
            icon="trash"
            disabled={busy}
            onClick={async () => {
              if (await apply({ kind: 'secret', id: entry.id, value: null })) setValue('')
            }}
          />
        )}
      </form>
    </ProviderRow>
  )
}

function SignInSetting({
  command,
  refresh,
  busy,
  status,
}: {
  command: string
  refresh: () => void
  busy: boolean
  status: ProviderEntry['status']
}) {
  const [feedback, setFeedback] = useState('')
  useEffect(() => {
    if (feedback !== 'コピーしました' || status !== 'unauthenticated') return
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [feedback, status, refresh])

  return (
    <ProviderRow label="サインイン" note="コマンドをターミナルで実行してから、接続状態を更新します。">
      <Button
        label="サインインコマンドをコピー"
        variant="action"
        icon="copy"
        disabled={busy}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(command)
            setFeedback('コピーしました')
          } catch {
            setFeedback('コピーできませんでした')
          }
        }}
      >
        コマンドをコピー
      </Button>
      <span className="provider-copy-feedback" role="status">
        {feedback}
      </span>
    </ProviderRow>
  )
}

function restoreModelFocus(id: string) {
  requestAnimationFrame(() => {
    if (document.activeElement === document.body) document.getElementById(id)?.focus()
  })
}

function ProviderModels({
  entry,
  busy,
  edit,
  favorites,
  saveFavorites,
}: {
  entry: ProviderEntry
  busy: boolean
  edit: (patch: ProviderPreferences) => Promise<boolean>
  favorites: string[]
  saveFavorites: (keys: string[]) => void
}) {
  const [query, search] = useState('')
  const [adding, setAdding] = useState(false)
  const [customID, setCustomID] = useState('')
  const addButton = useRef<HTMLButtonElement>(null)
  const modelControl = useId()
  const models = new Map(entry.models.map((model) => [model.id, model]))
  const custom = new Set(entry.preferences.customModels)
  for (const id of custom) {
    if (!models.has(id))
      models.set(id, {
        provider: entry.id,
        id,
        name: id,
        effort: 'off',
        fast: false,
        levels: [],
        supportsFast: false,
      })
  }
  const hidden = new Set(entry.preferences.hidden)
  const order = [...new Set([...(entry.preferences.order ?? []), ...models.keys()])]
  const stars = new Set(favorites)
  const term = query.trim().normalize('NFKC').toLowerCase()
  const rows = order.flatMap((id) => {
    const model = models.get(id)
    if (
      !model ||
      (term && ![model.name, id].some((part) => part.normalize('NFKC').toLowerCase().includes(term)))
    )
      return []
    const star = stars.has(modelKey(model))
    const group = hidden.has(id) ? 'hidden' : star ? 'favorite' : 'visible'
    return [{ model, star, group }]
  })
  const standard = [...models.keys()].filter((id) => !custom.has(id))
  const allHidden = standard.every((id) => hidden.has(id))
  const canAddCustom = entry.auth !== 'pi'
  const nextID = customID.trim()
  const invalidID = !!nextID && (!/^[\w][\w./:+-]*$/.test(nextID) || models.has(nextID))

  function finishAdding() {
    setCustomID('')
    setAdding(false)
    requestAnimationFrame(() => addButton.current?.focus({ preventScroll: true }))
  }

  function move(id: string, neighbor: Model | undefined) {
    if (!neighbor) return
    const from = order.indexOf(id)
    const to = order.indexOf(neighbor.id)
    const swapped = [...order]
    swapped[from] = neighbor.id
    swapped[to] = id
    void edit({ order: swapped })
  }

  return (
    <ProviderSection title="モデル">
      <div className="provider-model-tools">
        {(models.size > 8 || query) && (
          <SearchField
            aria-label="モデルを検索"
            placeholder="モデルを検索"
            value={query}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => search(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.key === 'Escape' &&
                !event.nativeEvent.isComposing &&
                event.keyCode !== 229 &&
                query
              ) {
                event.preventDefault()
                event.stopPropagation()
                search('')
              }
            }}
          />
        )}
        <div className="provider-actions">
          {standard.length > 0 && (
            <Button
              label={allHidden ? '標準モデルをすべて表示' : '標準モデルをすべて非表示'}
              variant="plain"
              disabled={busy}
              onClick={() => {
                for (const id of standard) {
                  if (allHidden) hidden.delete(id)
                  else hidden.add(id)
                }
                void edit({ hidden: [...hidden] })
              }}
            >
              {allHidden ? 'すべて表示' : 'すべて非表示'}
            </Button>
          )}
          {canAddCustom && !adding && (
            <Button
              ref={addButton}
              label="カスタムモデルを追加"
              variant="action"
              icon="plus"
              disabled={busy}
              onClick={() => setAdding(true)}
            >
              カスタムモデルを追加
            </Button>
          )}
        </div>
      </div>
      {adding && (
        <form
          className="provider-custom-form"
          onSubmit={async (event) => {
            event.preventDefault()
            if (!busy && nextID && !invalidID && (await edit({ customModels: [...custom, nextID] })))
              finishAdding()
          }}
        >
          <div className="provider-inline-form">
            <TextField
              autoFocus
              autoComplete="off"
              spellCheck={false}
              aria-label="モデル ID"
              placeholder="モデル ID"
              value={customID}
              aria-invalid={invalidID || undefined}
              readOnly={busy}
              onChange={(event) => setCustomID(event.target.value)}
              onKeyDown={(event) => {
                if (
                  event.key === 'Escape' &&
                  !event.nativeEvent.isComposing &&
                  event.keyCode !== 229 &&
                  !busy
                ) {
                  event.preventDefault()
                  event.stopPropagation()
                  finishAdding()
                }
              }}
            />
            <Button label="追加" variant="primary" type="submit" disabled={busy || !nextID || invalidID}>
              追加
            </Button>
            <Button label="キャンセル" variant="plain" disabled={busy} onClick={finishAdding}>
              キャンセル
            </Button>
          </div>
          {invalidID && (
            <small className="provider-invalid" role="alert">
              {models.has(nextID) ? 'このモデルは追加済みです。' : '有効なモデル ID を入力してください。'}
            </small>
          )}
        </form>
      )}
      {!rows.length && (
        <p className="provider-empty" role="status">
          {term ? '一致するモデルがありません。' : 'モデルが見つかりません。'}
        </p>
      )}
      {modelGroups.map(({ id, label }) => {
        const group = rows.filter((row) => row.group === id)
        if (!group.length) return null
        const reorder = id !== 'hidden' && !term && group.length > 1
        return (
          <section key={id} className="provider-model-group">
            {(id !== 'visible' || rows.length !== group.length) && <h4>{label}</h4>}
            <ul>
              {group.map(({ model, star }, index) => {
                const label = model.name
                const isCustom = custom.has(model.id)
                const control = modelControl + '-' + model.id
                return (
                  <li
                    key={model.id}
                    className="provider-model-row"
                    data-hidden={id === 'hidden' || undefined}
                  >
                    <Button
                      id={control + '-star'}
                      label={label + (star ? ' をお気に入りから外す' : ' をお気に入りに追加')}
                      icon="star"
                      size={16}
                      className="provider-star"
                      aria-pressed={star}
                      disabled={busy}
                      onClick={() => {
                        if (star) stars.delete(modelKey(model))
                        else stars.add(modelKey(model))
                        saveFavorites([...stars])
                        restoreModelFocus(control + '-star')
                      }}
                    />
                    <span
                      className="provider-model-name"
                      tabIndex={0}
                      data-tooltip={label === model.id ? label : label + ' · ' + model.id}
                    >
                      <span className="ellipsis">{label}</span>
                      {label !== model.id && <small className="ellipsis">{model.id}</small>}
                    </span>
                    <div className="provider-model-actions">
                      {reorder && (
                        <>
                          <Button
                            label={label + ' を上に移動'}
                            icon="down"
                            size={14}
                            className="provider-up"
                            disabled={busy || index === 0}
                            onClick={() => move(model.id, group[index - 1]?.model)}
                          />
                          <Button
                            label={label + ' を下に移動'}
                            icon="down"
                            size={14}
                            disabled={busy || index === group.length - 1}
                            onClick={() => move(model.id, group[index + 1]?.model)}
                          />
                        </>
                      )}
                      {isCustom && (
                        <Button
                          label={label + ' を削除'}
                          icon="close"
                          size={15}
                          disabled={busy}
                          onClick={async () => {
                            if (
                              !(await edit({
                                customModels: [...custom].filter((id) => id !== model.id),
                                hidden: [...hidden].filter((id) => id !== model.id),
                                order: order.filter((id) => id !== model.id),
                              }))
                            )
                              return
                            if (star) saveFavorites(favorites.filter((key) => key !== modelKey(model)))
                          }}
                        />
                      )}
                      <ProviderSwitch
                        id={control + '-visible'}
                        label={label + ' をモデルの選択メニューに表示'}
                        checked={!hidden.has(model.id)}
                        disabled={busy}
                        onChange={async (shown) => {
                          if (shown) hidden.delete(model.id)
                          else hidden.add(model.id)
                          await edit({ hidden: [...hidden] })
                          restoreModelFocus(control + '-visible')
                        }}
                      />
                    </div>
                  </li>
                )
              })}
            </ul>
          </section>
        )
      })}
    </ProviderSection>
  )
}

function ProviderRuntime({
  entry,
  busy,
  edit,
  apply,
}: {
  entry: ProviderEntry
  busy: boolean
  edit: (patch: ProviderPreferences) => Promise<boolean>
  apply: Apply
}) {
  const { kind, preferences: prefs } = entry
  return (
    <ProviderSection title="実行環境">
      {kind !== 'local' && (
        <TextSetting
          label="実行ファイル"
          placeholder="PATH から検出"
          value={prefs.binary}
          busy={busy}
          save={(binary) => edit({ binary })}
        />
      )}
      {(kind === 'codex' || kind === 'claude') &&
        (entry.extra ? (
          <ProviderRow label="設定ディレクトリ">
            <small>専用フォルダ</small>
          </ProviderRow>
        ) : (
          <TextSetting
            label="設定ディレクトリ"
            placeholder="既定の場所"
            value={prefs.home}
            busy={busy}
            save={(home) => edit({ home })}
          />
        ))}
      {kind === 'opencode' ? (
        <>
          <TextSetting
            label="サーバー URL"
            placeholder="既定のサーバー"
            value={prefs.endpoint}
            busy={busy}
            save={(endpoint) => edit({ endpoint })}
          />
          {prefs.endpoint && (
            <SecretSetting entry={entry} label="サーバーパスワード" apply={apply} busy={busy} />
          )}
        </>
      ) : (
        kind !== 'local' && (
          <TextSetting
            label="起動引数"
            placeholder="指定なし"
            value={prefs.args}
            busy={busy}
            save={(args) => edit({ args })}
          />
        )
      )}
      {kind === 'local' && (
        <>
          <TextSetting
            label="ベース URL"
            note="この端末の OpenAI 互換サーバー"
            placeholder="http://127.0.0.1:11434/v1"
            value={prefs.endpoint}
            busy={busy}
            save={(endpoint) => edit({ endpoint })}
          />
          <TextSetting
            label="コンテキスト長"
            note="8,192〜2,000,000 トークン"
            placeholder="8192"
            bounds={[8192, 2000000]}
            value={prefs.contextWindow?.toString()}
            busy={busy}
            save={(value) => edit({ contextWindow: value ? Number(value) : 8192 })}
          />
          <ProviderRow label="ツール対応">
            <ProviderSwitch
              label="ツール対応"
              checked={!!prefs.tools}
              disabled={busy}
              onChange={(tools) => void edit({ tools })}
            />
          </ProviderRow>
          <ProviderRow label="画像入力">
            <ProviderSwitch
              label="画像入力"
              checked={!!prefs.images}
              disabled={busy}
              onChange={(images) => void edit({ images })}
            />
          </ProviderRow>
        </>
      )}
    </ProviderSection>
  )
}

function ProviderDetail({
  entry,
  busy,
  refresh,
  back,
  error,
  candidate,
  openAdd,
  askForConfirmation,
  apply,
  favorites,
  saveFavorites,
}: {
  entry: ProviderEntry
  busy: boolean
  refresh: () => void
  back: () => void
  error: string
  candidate?: ProviderCandidate
  openAdd: (candidate: ProviderCandidate) => void
  askForConfirmation: (action: 'reset' | 'remove') => void
  apply: Apply
  favorites: string[]
  saveFavorites: (keys: string[]) => void
}) {
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    heading.current?.focus({ preventScroll: true })
    heading.current?.closest('.role-settings-content')?.scrollTo({ top: 0 })
  }, [])
  const name = providerName(entry)
  const edit = (patch: ProviderPreferences) => apply({ kind: 'edit', id: entry.id, patch })
  const removable = entry.extra || entry.auth !== 'cli'
  const hasPreferences = Object.keys(entry.preferences).some((key) => key !== 'enabled')

  return (
    <>
      <Button
        className="provider-back"
        label="アカウント一覧に戻る"
        variant="plain"
        icon="chevron"
        onClick={back}
      >
        アカウント
      </Button>
      <header className="provider-heading provider-detail-heading">
        <ProviderMark entry={entry} />
        <div className="provider-name">
          <h2 tabIndex={-1} ref={heading}>
            {name}
          </h2>
          <ProviderStatus entry={entry} />
          {entry.account && entry.account !== name && <small>{entry.account}</small>}
        </div>
        <div className="provider-actions">
          <Button label="接続状態を更新" icon="retry" busy={busy} onClick={refresh} />
          {candidate && (
            <Button
              label="アカウントを追加"
              variant="action"
              icon="plus"
              disabled={busy}
              onClick={() => openAdd(candidate)}
            >
              アカウントを追加
            </Button>
          )}
        </div>
      </header>
      <ProviderError message={error} />
      <div className="provider-card">
        <ProviderRow label="有効にする" note={entry.detail}>
          <ProviderSwitch
            label={name + ' を有効にする'}
            checked={entry.enabled}
            disabled={busy}
            onChange={(enabled) => void edit({ enabled })}
          />
        </ProviderRow>
        <TextSetting
          label="表示名"
          value={entry.preferences.label}
          placeholder={entry.name}
          busy={busy}
          save={(label) => edit({ label })}
        />
        <ProviderRow label="識別色">
          <Select
            label="識別色"
            className="provider-color-select"
            menuClassName="provider-color-options"
            options={colors}
            value={entry.preferences.color ?? '標準'}
            disabled={busy}
            onChange={(color) => void edit({ color })}
          />
        </ProviderRow>
        {entry.signInCommand && (
          <SignInSetting command={entry.signInCommand} busy={busy} refresh={refresh} status={entry.status} />
        )}
        {(entry.auth === 'key' || entry.auth === 'local') && (
          <SecretSetting
            entry={entry}
            label={entry.auth === 'local' ? 'API キー（任意）' : 'API キー'}
            apply={apply}
            busy={busy}
          />
        )}
      </div>
      <ProviderModels
        entry={entry}
        busy={busy}
        edit={edit}
        favorites={favorites}
        saveFavorites={saveFavorites}
      />
      <ProviderRuntime entry={entry} busy={busy} edit={edit} apply={apply} />
      <ProviderSection title="設定の管理">
        <ProviderRow label="詳細設定の初期化" note="認証と有効状態を維持します。">
          <Button
            label="詳細設定を初期化"
            variant="action"
            disabled={busy || !hasPreferences}
            onClick={() => askForConfirmation('reset')}
          >
            初期化
          </Button>
        </ProviderRow>
        {removable && (
          <ProviderRow label={entry.extra && entry.auth === 'cli' ? 'アカウントを削除' : '接続先を削除'}>
            <Button
              label={entry.extra && entry.auth === 'cli' ? 'アカウントを削除' : '接続先を削除'}
              variant="action"
              className="provider-danger-text"
              disabled={busy}
              onClick={() => askForConfirmation('remove')}
            >
              削除
            </Button>
          </ProviderRow>
        )}
      </ProviderSection>
    </>
  )
}

type ProviderOverlay = { kind: 'add'; candidate?: ProviderCandidate } | { kind: 'reset' | 'remove' }

export function ProviderSettings({
  list,
  busy,
  error,
  refresh,
  update,
  favorites,
  saveFavorites,
}: ProviderSettingsProps) {
  const [selected, select] = useState<string>()
  const [overlay, setOverlay] = useState<ProviderOverlay>()
  const [failure, setFailure] = useState('')
  const [saving, setSaving] = useState(false)
  const pending = useRef(false)
  const page = useRef<HTMLDivElement>(null)
  const entry = list?.entries.find(({ id }) => id === selected)
  const warning = failure || error || list?.error || ''
  const disabled = busy || saving

  async function submit(change: ProviderChange) {
    if (pending.current) return
    pending.current = true
    setSaving(true)
    setFailure('')
    try {
      const result = await update(change)
      if (result.ok) return result
      setFailure(result.error)
    } catch (error) {
      setFailure(error instanceof Error ? error.message : '接続先の設定を更新できませんでした。')
    } finally {
      pending.current = false
      setSaving(false)
    }
  }
  const apply: Apply = async (change) => !!(await submit(change))

  function reload() {
    setFailure('')
    refresh()
  }

  function open(id: string) {
    setFailure('')
    select(id)
  }

  function back() {
    select(undefined)
    setFailure('')
    requestAnimationFrame(() => {
      const buttons = Array.from(
        page.current?.querySelectorAll<HTMLButtonElement>('.provider-list-trigger') ?? [],
      )
      const target = buttons.find((button) => button.dataset.providerId === selected) ?? buttons[0]
      target?.focus()
    })
  }

  function closeOverlay() {
    setOverlay(undefined)
    setFailure('')
  }

  return (
    <div className="provider-page" ref={page}>
      {entry ? (
        <ProviderDetail
          key={entry.id}
          entry={entry}
          busy={disabled}
          refresh={reload}
          back={back}
          error={overlay ? '' : warning}
          candidate={list?.addable.find((option) => option.kind === entry.kind && option.auth === 'cli')}
          openAdd={(candidate) => {
            setFailure('')
            setOverlay({ kind: 'add', candidate })
          }}
          askForConfirmation={(kind) => {
            setFailure('')
            setOverlay({ kind })
          }}
          apply={apply}
          favorites={favorites}
          saveFavorites={saveFavorites}
        />
      ) : (
        <>
          <ProviderError message={overlay ? '' : warning} />
          <ProviderList
            list={list}
            busy={disabled}
            refresh={reload}
            open={open}
            add={() => {
              setFailure('')
              setOverlay({ kind: 'add' })
            }}
            apply={apply}
          />
        </>
      )}
      {overlay?.kind === 'add' && (
        <AddProviderDialog
          list={list}
          busy={disabled}
          initial={overlay.candidate}
          error={warning}
          close={closeOverlay}
          add={async (change) => {
            const result = await submit(change)
            if (!result) return
            setOverlay(undefined)
            if (result.selected) select(result.selected)
          }}
        />
      )}
      {overlay && overlay.kind !== 'add' && entry && (
        <ProviderDialog
          title={overlay.kind === 'reset' ? '詳細設定を初期化しますか？' : '接続先を削除しますか？'}
          busy={disabled}
          close={closeOverlay}
        >
          <p>
            {overlay.kind === 'reset'
              ? providerName(entry) + ' の認証と有効状態を維持し、詳細設定を既定に戻します。'
              : providerName(entry) + ' を接続先の一覧から削除します。'}
          </p>
          <ProviderError message={failure} />
          <div className="provider-dialog-actions">
            <Button label="キャンセル" variant="plain" disabled={disabled} autoFocus onClick={closeOverlay}>
              キャンセル
            </Button>
            <Button
              label={overlay.kind === 'reset' ? '初期化' : '削除'}
              variant={overlay.kind === 'reset' ? 'primary' : 'danger'}
              busy={saving}
              disabled={busy}
              onClick={async () => {
                if (!(await submit({ kind: overlay.kind, id: entry.id }))) return
                setOverlay(undefined)
                if (overlay.kind === 'remove') back()
              }}
            >
              {overlay.kind === 'reset' ? '初期化' : '削除'}
            </Button>
          </div>
        </ProviderDialog>
      )}
    </div>
  )
}
