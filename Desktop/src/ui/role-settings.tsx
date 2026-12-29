import { useId, useRef, useState, type ReactNode } from 'react'
import {
  ROLE_FOLDER_LIMIT,
  ROLE_INSTRUCTIONS_LIMIT,
  resolveProviderPermission,
  resolveRoleSettings,
  validWorkFolder,
  type RolePermission,
  type RoleSettings,
  type RoleSettingsChange,
} from '../role-settings.ts'
import { offeredPermissions, permissions, type PublicPermission, type Selection } from '../settings.ts'
import type { ProjectChange, RegisterResult } from '../project-registration.ts'
import { accountName, providerCatalog, type Providers } from '../providers.ts'
import { Button, TextArea, TextField } from './shared/controls.tsx'
import { Modal } from './shared/floating.tsx'
import { Select, type SelectOption } from './shared/select.tsx'
import { ModelControl } from './model-picker.tsx'
import { ProjectDetails, projectOptions } from './settings-project.tsx'
import type { ProjectIndex } from './thread-state.ts'
import type { TaskDelivery } from '../thread.ts'

type SettingsCategory = 'assistant' | 'providers' | 'project'
type ProjectTab = 'coordinator' | 'task' | 'permissions' | 'details'
type Role = 'assistant' | 'coordinator' | 'task'

export type SettingsRoute = ({ role: 'assistant' } | { role: 'coordinator' | 'task'; project?: string }) & {
  providers?: boolean
}

const projectTabs = {
  coordinator: 'Coordinator',
  task: '作業スレッド',
  permissions: '権限',
  details: '基本情報',
} satisfies Record<ProjectTab, string>

interface Props {
  delivery: TaskDelivery
  setDelivery: (value: TaskDelivery) => void
  route: SettingsRoute
  settings?: RoleSettings
  projects: ProjectIndex
  providers?: Providers
  providerPage?: ReactNode
  busy: boolean
  error: string
  close: () => void
  reload: () => void
  register?: (trigger: HTMLElement, select: (project: string) => void) => void
  update: (change: RoleSettingsChange) => Promise<boolean>
  manage?: (change: ProjectChange) => Promise<RegisterResult>
}

function TextSetting({
  label,
  value,
  description,
  multiline,
  placeholder,
  disabled,
  reset,
  save,
  draft,
  edit,
}: {
  label: string
  value: string
  description: string
  multiline?: boolean
  placeholder?: string
  disabled: boolean
  reset?: { label: string; save: () => Promise<boolean> }
  save: (value: string) => Promise<boolean>
  draft?: string
  edit: (value?: string) => void
}) {
  const id = useId()
  const text = draft ?? value
  const folder = text.trim()
  const invalid = !multiline && !!folder && !validWorkFolder(folder)
  async function commit(write: () => Promise<boolean>) {
    if (await write()) edit(undefined)
  }
  return (
    <form
      className="role-setting role-setting-text"
      onSubmit={(event) => {
        event.preventDefault()
        if (!disabled && !invalid && text !== value) void commit(() => save(multiline ? text : folder))
      }}
    >
      <label htmlFor={id} className="role-setting-label">
        {label}
      </label>
      <p id={id + '-description'}>{description}</p>
      {multiline ? (
        <TextArea
          id={id}
          aria-describedby={id + '-description'}
          maxLength={ROLE_INSTRUCTIONS_LIMIT}
          rows={5}
          disabled={disabled}
          value={text}
          onChange={(event) => edit(event.target.value)}
        />
      ) : (
        <TextField
          id={id}
          aria-describedby={id + '-description' + (invalid ? ' ' + id + '-error' : '')}
          aria-invalid={invalid || undefined}
          maxLength={ROLE_FOLDER_LIMIT}
          disabled={disabled}
          value={text}
          placeholder={placeholder}
          spellCheck={false}
          onChange={(event) => edit(event.target.value)}
        />
      )}
      {invalid && (
        <p id={id + '-error'} className="role-settings-error">
          絶対パス、~/ で始まるパス、または ~ を入力してください。
        </p>
      )}
      <div className="role-settings-actions">
        {reset && (
          <Button
            variant="plain"
            label={reset.label}
            disabled={disabled}
            onClick={() => void commit(reset.save)}
          >
            {reset.label}
          </Button>
        )}
        <Button
          type="submit"
          variant="action"
          label={label + 'を保存'}
          disabled={disabled || invalid || text === value}
        >
          保存
        </Button>
      </div>
    </form>
  )
}

function permissionOptions(provider?: string): SelectOption<PublicPermission>[] {
  return offeredPermissions(provider).map((value) => ({
    value,
    label: permissions[value][0],
    description: permissions[value][1],
  }))
}

function connectionOptions(
  provider: string | undefined,
  selected: RolePermission | '',
): SelectOption<RolePermission | ''>[] {
  const options: SelectOption<RolePermission | ''>[] = [
    { value: 'provider', label: '接続先の設定を使う' },
    ...permissionOptions(provider),
  ]
  if (selected && selected !== 'provider' && !options.some(({ value }) => value === selected)) {
    options.push({
      value: selected,
      label: permissions[selected][0] + '（この接続先では非対応）',
      disabled: true,
    })
  }
  return options
}

function SectionHeading({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="role-settings-section-heading">
      <h3>{children}</h3>
      {action}
    </div>
  )
}

function PermissionGuide({ close }: { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const title = useId()
  return (
    <Modal
      ref={dialog}
      className="role-settings-dialog"
      aria-labelledby={title}
      onCancel={(event) => {
        event.preventDefault()
        close()
      }}
    >
      <h2 id={title}>権限の違い</h2>
      <dl className="role-permission-guide">
        {Object.entries(permissions).map(([value, [label, description]]) => (
          <div key={value}>
            <dt>{label}</dt>
            <dd>{description}</dd>
          </div>
        ))}
      </dl>
      <p>操作できる範囲は、本人の指示と接続先が対応する機能にも従います。</p>
      <div className="role-settings-actions">
        <Button variant="action" label="閉じる" onClick={close}>
          閉じる
        </Button>
      </div>
    </Modal>
  )
}

function AccessPanel({
  settings,
  providers,
  project,
  busy,
  update,
  openProviders,
}: Pick<Props, 'providers' | 'busy' | 'update'> & {
  settings: RoleSettings
  project: string
  openProviders: () => void
}) {
  const [guide, showGuide] = useState(false)
  const entries = providers?.entries.filter((entry) => entry.enabled && entry.status === 'ready') ?? []
  return (
    <>
      <SectionHeading
        action={
          <Button variant="plain" label="権限の違い" aria-haspopup="dialog" onClick={() => showGuide(true)}>
            権限の違い
          </Button>
        }
      >
        接続先ごとの権限
      </SectionHeading>
      <div className="role-setting-list">
        {entries.length ? (
          entries.map((entry) => {
            const { id, account } = entry
            const name = accountName(entry)
            const detail = account !== name ? account : undefined
            const effective = resolveProviderPermission(settings, id, project)
            const own = project ? settings.projects[project]?.providerPermissions?.[id] : undefined
            const options: SelectOption<PublicPermission | ''>[] = permissionOptions(id)
            if (project)
              options.unshift({
                value: '',
                label: 'デフォルトを使用',
                description: permissions[resolveProviderPermission(settings, id)][0],
              })
            return (
              <div className="role-setting role-setting-row" key={id}>
                <div className="role-setting-copy">
                  <b className="role-setting-label">{name}</b>
                  {detail && <p>{detail}</p>}
                  {project && !own && <p>デフォルトを継承 · {permissions[effective][0]}</p>}
                </div>
                <div className="role-setting-control">
                  <Select<PublicPermission | ''>
                    label={[name, detail].filter(Boolean).join(' · ') + ' の権限'}
                    value={project && !own ? '' : effective}
                    options={options}
                    disabled={busy}
                    onChange={(permission) =>
                      void update({
                        target: 'provider',
                        provider: id,
                        project: project || undefined,
                        permission: permission || null,
                      })
                    }
                  />
                </div>
              </div>
            )
          })
        ) : (
          <div className="role-setting role-setting-row">
            <p>利用可能な接続先がありません。</p>
            <Button variant="action" label="接続先を設定" onClick={openProviders}>
              接続先を設定
            </Button>
          </div>
        )}
      </div>
      <p className="role-setting-note">各役割が「接続先の設定を使う」を選んだときに適用します。</p>
      {guide && <PermissionGuide close={() => showGuide(false)} />}
    </>
  )
}

function RolePanel({
  role,
  project,
  settings,
  providers,
  busy,
  update,
  draft,
  edit,
  delivery,
  setDelivery,
  openProviders,
}: Pick<Props, 'providers' | 'busy' | 'delivery' | 'setDelivery' | 'update'> & {
  role: Role
  project: string
  settings: RoleSettings
  draft?: string
  edit: (value?: string) => void
  openProviders: () => void
}) {
  const name = role === 'assistant' ? 'Assistant' : projectTabs[role]
  const scoped = role !== 'assistant' && !!project
  const raw =
    role === 'assistant'
      ? settings.assistant
      : scoped
        ? settings.projects[project]?.[role]
        : settings.defaults[role]
  const fallback = providers && providerCatalog(providers).current
  const effective = resolveRoleSettings(
    settings,
    role === 'assistant' ? { role } : { role, project },
    undefined,
    fallback,
  )
  const provider = effective.selection?.provider
  const account = providers?.entries.find((e) => e.id === provider)
  const origin = raw?.selection ? '' : scoped ? 'デフォルトを継承' : '自動選択'
  const permission = raw?.permission === 'chat' ? 'ask' : (raw?.permission ?? (scoped ? '' : 'provider'))
  const choices = connectionOptions(provider, permission)
  if (scoped) choices.unshift({ value: '', label: 'デフォルトを使用' })
  const target =
    role === 'assistant'
      ? ({ target: 'assistant' } as const)
      : scoped
        ? ({ target: 'project', project, role } as const)
        : ({ target: 'defaults', role } as const)
  const updateModel = (selection: Selection | null) => update({ ...target, patch: { selection } })
  const resetModel = scoped ? 'モデルをデフォルトに戻す' : 'モデルを自動選択に戻す'

  return (
    <>
      <SectionHeading
        action={
          <Button
            variant="plain"
            icon="chevron"
            className="role-settings-link"
            label="接続先を管理"
            onClick={openProviders}
          >
            接続先を管理
          </Button>
        }
      >
        {role === 'assistant' ? '本人専属の AI' : role === 'coordinator' ? '担当の AI' : '作業用の AI'}
      </SectionHeading>
      <div className="role-setting-list">
        <div className="role-setting role-setting-row">
          <div className="role-setting-copy">
            <b className="role-setting-label">モデル</b>
            {(origin || account) && (
              <p>{[account && accountName(account), origin].filter(Boolean).join(' · ')}</p>
            )}
            {provider && providers && (!account || account.status !== 'ready') && (
              <p className="role-settings-error">
                この接続先は使えません。接続先を管理するか、別のモデルを選択してください。
              </p>
            )}
          </div>
          <div className="role-setting-control">
            <ModelControl
              label={name + ' のモデルを選択'}
              current={effective.selection}
              field
              disabled={busy}
              save={updateModel}
            />
            {raw?.selection && (
              <Button
                variant="plain"
                label={resetModel}
                disabled={busy}
                onClick={() => void updateModel(null)}
              >
                {resetModel}
              </Button>
            )}
          </div>
        </div>
        <div className="role-setting role-setting-row">
          <div className="role-setting-copy">
            <b className="role-setting-label">権限</b>
            <p>適用される権限：{permissions[effective.permission][0]}</p>
          </div>
          <div className="role-setting-control">
            <Select<RolePermission | ''>
              label={name + ' の権限'}
              value={permission}
              options={choices}
              disabled={busy}
              onChange={(mode) => void update({ ...target, patch: { permission: mode || null } })}
            />
          </div>
        </div>
      </div>
      {role === 'task' ? (
        <div className="role-setting-list">
          {project ? (
            <TextSetting
              label="作業フォルダ"
              draft={draft}
              edit={edit}
              value={settings.projects[project]?.task?.workFolder ?? ''}
              placeholder="~/.hvc"
              description="空欄の場合は、登録先のフォルダを使います。"
              disabled={busy}
              save={(value) =>
                update({ target: 'project', project, role, patch: { workFolder: value || null } })
              }
            />
          ) : (
            <div className="role-setting role-setting-row">
              <div className="role-setting-copy">
                <b className="role-setting-label">作業中の送信</b>
                <p>この端末で作業担当に追記するときの送り方です。送信ごとに切り替えられます。</p>
              </div>
              <div className="role-setting-control">
                <Select<TaskDelivery>
                  label="作業中の送信"
                  value={delivery}
                  options={[
                    {
                      value: 'queue',
                      label: '次の実行に予約',
                      description: '今の実行が終わってから届けます。',
                    },
                    {
                      value: 'interrupt',
                      label: '割り込む',
                      description: '対応する実行にすぐ届けます。未対応の場合は予約します。',
                    },
                  ]}
                  onChange={setDelivery}
                />
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="role-setting-list">
          <TextSetting
            label={name + ' への指示'}
            draft={draft}
            edit={edit}
            value={effective.instructions ?? ''}
            multiline
            description={
              name +
              ' だけに適用されます。' +
              (scoped && !(raw && 'instructions' in raw) ? 'デフォルトを継承しています。' : '')
            }
            disabled={busy}
            reset={
              scoped && raw && 'instructions' in raw
                ? {
                    label: '指示をデフォルトに戻す',
                    save: () =>
                      update({
                        target: 'project',
                        project,
                        role: 'coordinator',
                        patch: { instructions: null },
                      }),
                  }
                : undefined
            }
            save={(instructions) =>
              role === 'assistant'
                ? update({ target: 'assistant', patch: { instructions } })
                : scoped
                  ? update({ target: 'project', role, project, patch: { instructions } })
                  : update({ target: 'defaults', role, patch: { instructions } })
            }
          />
        </div>
      )}
    </>
  )
}

export function RoleSettingsScreen({
  route,
  delivery,
  setDelivery,
  settings,
  projects,
  providers,
  providerPage,
  busy,
  error,
  close,
  reload,
  register,
  update,
  manage,
}: Props) {
  const [category, setCategory] = useState<SettingsCategory>(
    route.providers ? 'providers' : route.role === 'assistant' ? 'assistant' : 'project',
  )
  const [tab, setTab] = useState<ProjectTab>(route.role === 'task' ? 'task' : 'coordinator')
  const [picked, select] = useState(route.role === 'assistant' ? '' : (route.project ?? ''))
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [visitedProviders, setVisitedProviders] = useState(!!route.providers)
  const project = projects.has(picked) ? picked : ''
  const display = project ? projects.get(project) : undefined
  const projectCategory = category === 'project'
  const role = category === 'assistant' ? category : tab === 'coordinator' || tab === 'task' ? tab : undefined
  const title =
    category === 'assistant' ? 'Assistant' : category === 'providers' ? '接続先とモデル' : 'プロジェクト'
  const draftKey = category === 'assistant' ? 'assistant' : tab + ':' + project
  function editDraft(value?: string) {
    setDrafts((current) => {
      if (value !== undefined) return { ...current, [draftKey]: value }
      const next = { ...current }
      delete next[draftKey]
      return next
    })
  }
  function openProviders() {
    setVisitedProviders(true)
    setCategory('providers')
  }
  async function manageProject(change: ProjectChange) {
    if (!manage) return { ok: false, error: 'プロジェクトを更新できませんでした。' } as const
    const result = await manage(change)
    if (result.ok) select(change.kind === 'detach' ? '' : result.project)
    return result
  }

  return (
    <main className="role-settings">
      <header className="role-settings-header">
        <Button label="設定を閉じる" icon="chevron" variant="plain" onClick={close} autoFocus>
          戻る
        </Button>
        <h1>設定</h1>
      </header>
      <div className="role-settings-layout">
        <nav className="role-settings-nav" aria-label="設定カテゴリ">
          <Button
            variant="plain"
            label="Assistant"
            icon="chat"
            aria-current={category === 'assistant' ? 'page' : undefined}
            onClick={() => setCategory('assistant')}
          >
            Assistant
          </Button>
          <Button
            variant="plain"
            label="接続先とモデル"
            icon="settings"
            aria-current={category === 'providers' ? 'page' : undefined}
            onClick={openProviders}
          >
            接続先とモデル
          </Button>
          <Button
            variant="plain"
            label="プロジェクト"
            icon="folder"
            aria-current={projectCategory ? 'page' : undefined}
            onClick={() => setCategory('project')}
          >
            プロジェクト
          </Button>
        </nav>
        <div className="role-settings-content">
          <h2>{title}</h2>
          {projectCategory && (
            <div className="role-project">
              <div className="role-project-controls">
                <span>設定の対象</span>
                <Select
                  label="設定の対象"
                  value={project}
                  options={projectOptions(projects)}
                  searchPlaceholder="プロジェクトを検索"
                  onChange={select}
                />
                {register && (
                  <Button
                    icon="plus"
                    label="プロジェクトを追加"
                    aria-haspopup="dialog"
                    data-project-register=""
                    onClick={(event) => register(event.currentTarget, select)}
                  />
                )}
              </div>
              <nav aria-label="プロジェクトの設定" className="role-project-tabs">
                {(Object.entries(projectTabs) as [ProjectTab, string][]).map(([value, label]) => (
                  <Button
                    key={value}
                    variant="plain"
                    label={label}
                    aria-pressed={tab === value}
                    onClick={() => setTab(value)}
                  >
                    {label}
                  </Button>
                ))}
              </nav>
            </div>
          )}
          {visitedProviders && (
            <section
              className="role-settings-section role-provider-section"
              aria-label="接続先とモデル"
              hidden={category !== 'providers'}
            >
              {providerPage ?? <p role="status">利用可能な接続先がありません。</p>}
            </section>
          )}
          {category !== 'providers' && (
            <section
              className="role-settings-section"
              aria-label={projectCategory ? projectTabs[tab] : 'Assistant'}
              aria-busy={busy}
            >
              {error && (
                <p role="alert" className="role-settings-error">
                  {error}
                </p>
              )}
              {!settings ? (
                error ? (
                  <Button variant="action" label="設定を再読み込み" onClick={reload}>
                    再読み込み
                  </Button>
                ) : (
                  <p role="status">設定を読み込み中…</p>
                )
              ) : role ? (
                <RolePanel
                  role={role}
                  project={project}
                  settings={settings}
                  providers={providers}
                  busy={busy}
                  draft={drafts[draftKey]}
                  edit={editDraft}
                  delivery={delivery}
                  setDelivery={setDelivery}
                  update={update}
                  openProviders={openProviders}
                />
              ) : tab === 'permissions' ? (
                <AccessPanel
                  settings={settings}
                  providers={providers}
                  project={project}
                  busy={busy}
                  update={update}
                  openProviders={openProviders}
                />
              ) : display ? (
                <ProjectDetails
                  key={project}
                  project={project}
                  display={display}
                  busy={busy}
                  manage={manage && manageProject}
                />
              ) : (
                <>
                  <SectionHeading>プロジェクトの追加</SectionHeading>
                  <div className="role-setting-list">
                    <TextSetting
                      label="開始フォルダ"
                      draft={drafts[draftKey]}
                      edit={editDraft}
                      value={settings.startFolder ?? ''}
                      placeholder="~/.hvc"
                      description="フォルダを選んでプロジェクトを追加するときの開始位置です。"
                      disabled={busy}
                      save={(value) => update({ target: 'startFolder', value: value || null })}
                    />
                  </div>
                </>
              )}
            </section>
          )}
        </div>
      </div>
    </main>
  )
}
