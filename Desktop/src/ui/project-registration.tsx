import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
} from 'react'
import { Modal } from './shared/floating.tsx'
import type { ProjectRegistration, RegisterProject, RegisterResult } from '../project-registration.ts'
import { projectChoices, projectQuery, searchRepositories, type GhqCatalog } from '../project-search.ts'
import { Button, SearchField, TextField } from './shared/controls.tsx'
import { Icon } from './shared/icons.tsx'
import { usePhone } from './device.ts'
import { projectQualifiers } from './overview.tsx'
import type { ProjectIndex } from './thread-state.ts'

const sources = [
  { key: 'ghq', label: 'ghq' },
  { key: 'folder', label: 'フォルダ' },
] as const

type Source = (typeof sources)[number]['key']
const normalizeHost = (path: string) => path.replace(/^[^/]+/, (host) => host.toLowerCase())
const unavailable = '追加できませんでした。場所を確認して、もう一度お試しください。'

export function projectDrop(event: DragEvent, api: ProjectRegistration, receive?: (paths: string[]) => void) {
  if (!event.dataTransfer.types.includes('Files')) return
  event.preventDefault()
  event.stopPropagation()
  if (event.type === 'dragover') {
    event.dataTransfer.dropEffect = receive ? 'copy' : 'none'
    return
  }
  if (!receive) return
  const paths = [...event.dataTransfer.files].map((file) => api.droppedPath(file)).filter(Boolean)
  if (paths.length) receive([...new Set(paths)])
}

function Highlight({ value, matches }: { value: string; matches: number[] }) {
  return matches.length
    ? [...value].map((character, index) =>
        matches.includes(index) ? <mark key={index}>{character}</mark> : character,
      )
    : value
}

export type ProjectDestination = { project: string }

interface Props {
  api: ProjectRegistration
  projects: ProjectIndex
  folders?: string[]
  trigger: HTMLElement | null
  add: (request: RegisterProject) => Promise<RegisterResult>
  done: (destination?: ProjectDestination) => void
}

export function ProjectRegistrationDialog({ api, projects, folders, trigger, add, done }: Props) {
  const phone = usePhone()
  const titleId = useId()
  const box = useRef<HTMLDialogElement>(null)
  const field = useRef<HTMLInputElement>(null)
  const confirm = useRef<HTMLButtonElement>(null)
  const [source, selectSource] = useState<Source>(folders?.length ? 'folder' : 'ghq')
  const [path, setPath] = useState('')
  const [drops, setDrops] = useState(folders ?? [])
  const [name, setName] = useState('')
  const [query, setQuery] = useState('')
  const [repoPath, selectRepo] = useState('')
  const [catalog, setCatalog] = useState<GhqCatalog | null>()
  const [pending, setPending] = useState<'browse' | 'add' | 'clone' | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const [message, setMessage] = useState('')
  const [cancelled, setCancelled] = useState(false)
  const firstCompleted = useRef<ProjectDestination>(undefined)
  const search = projectQuery(query)
  const remote = search.kind === 'remote' ? search.remote : undefined
  const repositories = useMemo(() => {
    const byFolder = new Map(
      [...projects].filter(([id]) => !!id).map(([id, display]) => [display.folder ?? id, display]),
    )
    return projectChoices([...byFolder.keys()], catalog ?? undefined).map((repository) => ({
      ...repository,
      name: byFolder.get(repository.path)?.name ?? repository.name,
    }))
  }, [catalog, projects])
  const qualifiers = useMemo(
    () =>
      projectQualifiers(new Map(repositories.map(({ path, name, location }) => [path, { name, location }]))),
    [repositories],
  )
  const repositoryMatches = useMemo(() => searchRepositories(query, repositories), [query, repositories])
  const repo = remote
    ? repositories.find(
        ({ relativePath }) => normalizeHost(relativePath) === normalizeHost(remote.relativePath),
      )
    : repositories.find((repository) => repository.path === repoPath)
  const opening = source === 'ghq' && repo?.registered
  const cloning = source === 'ghq' && !!remote && !repo
  const batch = source === 'folder' && drops.length > 1
  const folder = projectQuery(path)
  const canAdd =
    source === 'folder'
      ? drops.length > 0 || folder.kind === 'folder'
      : !!repo || (cloning && catalog !== undefined)
  const action = opening ? '開く' : cloning ? '取得して追加' : '追加'

  function restoreFocus() {
    const button = trigger?.isConnected
      ? trigger
      : document.querySelector<HTMLElement>('button[data-project-register]')
    button?.focus({ preventScroll: true })
  }

  useLayoutEffect(() => {
    const dialog = box.current!
    const focus = phone ? dialog : (field.current ?? dialog)
    focus.focus({ preventScroll: true })
    return () => {
      if (document.activeElement === document.body || dialog.contains(document.activeElement)) restoreFocus()
    }
  }, [trigger])

  useEffect(() => {
    if (source !== 'ghq' || catalog !== undefined) return
    let active = true
    void api.catalog().then(
      (value) => {
        if (active) setCatalog(value ?? null)
      },
      () => {
        if (active) setCatalog(null)
      },
    )
    return () => {
      active = false
    }
  }, [api, catalog, source])

  function switchSource(next: Source) {
    selectSource(next)
    setMessage('')
  }

  function takeFolders(paths: string[]) {
    switchSource('folder')
    setDrops((current) => [...new Set([...current, ...paths])])
    setPath('')
  }

  function close(destination = firstCompleted.current) {
    box.current?.close()
    restoreFocus()
    done(destination)
  }

  async function browse() {
    setPending('browse')
    setMessage('')
    setCancelled(false)
    try {
      const folder = await api.browse()
      if (folder) {
        setPath(folder)
        setDrops([])
      }
    } catch {
      setMessage('フォルダを参照できませんでした。')
    } finally {
      setPending(null)
      requestAnimationFrame(() => {
        if (!phone) field.current?.focus({ preventScroll: true })
      })
    }
  }

  async function cancelClone() {
    if (pending !== 'clone' || cancelling) return
    setCancelling(true)
    try {
      await api.cancel()
    } catch {
      setMessage('取得を中止できませんでした。')
      setCancelling(false)
    }
  }

  async function submit(requests: RegisterProject[]) {
    if (pending || !requests.length) return
    setPending(requests[0]?.source === 'url' ? 'clone' : 'add')
    setMessage('')
    const errors: string[] = []
    setCancelled(false)
    const displayName = !opening && requests.length === 1 && name.trim()
    let destination: ProjectDestination | undefined
    for (const request of requests) {
      try {
        const result = await add(displayName ? { ...request, name: displayName } : request)
        if (!result.ok) {
          if (result.cancelled) setCancelled(true)
          errors.push(result.error || unavailable)
          continue
        }
        destination ??= { project: result.project }
        if (request.source === 'folder')
          setDrops((current) => current.filter((value) => value !== request.input))
      } catch {
        errors.push(unavailable)
      }
    }
    firstCompleted.current ??= destination
    setPending(null)
    setCancelling(false)
    if (errors.length) setMessage([...new Set(errors)].join(' '))
    else if (destination) close(destination)
  }

  function submitSelection() {
    if (!canAdd) return
    if (source === 'folder')
      void submit((drops.length ? drops : [path.trim()]).map((input) => ({ source, input })))
    else if (repo) void submit([{ source: 'ghq', input: repo.path }])
    else if (remote) void submit([{ source: 'url', input: remote.argument }])
  }

  function searchKeys(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
      event.preventDefault()
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'Enter') return
    if (remote) {
      event.preventDefault()
      confirm.current?.focus()
      return
    }
    const first = repositoryMatches[0]
    if (!first) return
    event.preventDefault()
    if (event.key === 'Enter') selectRepo(first.repository.path)
    box.current?.querySelector<HTMLElement>('.project-repositories button:enabled')?.focus()
  }

  return (
    <Modal
      ref={box}
      className="project-dialog"
      aria-labelledby={titleId}
      tabIndex={-1}
      onDragOver={(event) => projectDrop(event, api, pending ? undefined : takeFolders)}
      onDrop={(event) => projectDrop(event, api, pending ? undefined : takeFolders)}
      onCancel={(event) => {
        event.preventDefault()
        if (pending === 'clone') void cancelClone()
        else if (!pending) close()
      }}
    >
      <div className="project-dialog-frame">
        <header className="project-dialog-heading">
          <h1 id={titleId}>プロジェクトを追加</h1>
          <Button label="閉じる" icon="close" disabled={!!pending} onClick={() => close()} />
        </header>
        <form
          onKeyDown={(event) => {
            if (
              cloning &&
              event.key === 'Enter' &&
              !event.defaultPrevented &&
              !event.nativeEvent.isComposing &&
              event.nativeEvent.keyCode !== 229 &&
              event.target instanceof HTMLInputElement
            ) {
              event.preventDefault()
              confirm.current?.focus()
            }
          }}
          onSubmit={(event) => {
            event.preventDefault()
            submitSelection()
          }}
        >
          <div className="project-form-body">
            <div className="project-sources" role="group" aria-label="追加元">
              {sources.map(({ key, label }) => (
                <Button
                  key={key}
                  variant="plain"
                  label={label}
                  disabled={!!pending}
                  aria-pressed={source === key}
                  onClick={() => switchSource(key)}
                >
                  {label}
                </Button>
              ))}
            </div>
            <div className="project-source">
              {source === 'folder' ? (
                <div className="project-folder-drop">
                  <label htmlFor={titleId + '-folder'}>作業フォルダ</label>
                  <div className="project-folder-field">
                    <TextField
                      ref={field}
                      id={titleId + '-folder'}
                      placeholder="~/src/project"
                      value={path}
                      spellCheck={false}
                      autoComplete="off"
                      disabled={!!pending}
                      onChange={(event) => {
                        setPath(event.target.value)
                        setDrops([])
                        setMessage('')
                      }}
                    />
                    <Button
                      label="参照"
                      variant="action"
                      busy={pending === 'browse'}
                      disabled={!!pending}
                      onClick={() => void browse()}
                    >
                      参照
                    </Button>
                  </div>
                  {drops.length ? (
                    <ol className="project-drops" aria-label="追加するフォルダ">
                      {drops.map((item) => {
                        const label = item.split('/').filter(Boolean).at(-1) ?? 'ルートフォルダ'
                        return (
                          <li key={item}>
                            <span className="ellipsis">{label}</span>
                            <Button
                              label={label + 'を外す'}
                              icon="close"
                              disabled={!!pending}
                              onClick={() => setDrops((current) => current.filter((path) => path !== item))}
                            />
                          </li>
                        )
                      })}
                    </ol>
                  ) : (
                    <p className="project-drop-hint">
                      {path.trim() && folder.kind !== 'folder'
                        ? '絶対パスか ~/ から始まるパスを入力してください。'
                        : 'フォルダをここにドロップできます。'}
                    </p>
                  )}
                </div>
              ) : (
                <>
                  <SearchField
                    ref={field}
                    aria-label="リポジトリを検索、または Git URL を入力"
                    placeholder="リポジトリ名または Git URL"
                    spellCheck={false}
                    autoComplete="off"
                    disabled={!!pending}
                    value={query}
                    onChange={(event) => {
                      setQuery(event.target.value)
                      selectRepo('')
                      setMessage('')
                    }}
                    onKeyDown={searchKeys}
                  />
                  {search.kind === 'invalid' ? (
                    <p className="project-form-error" role="status">
                      {search.message}
                    </p>
                  ) : remote ? (
                    <div className="project-remote" role="status">
                      <strong className="ellipsis">{repo?.name ?? remote.name}</strong>
                      <p>
                        {opening
                          ? '登録済みのプロジェクトを開きます。'
                          : repo
                            ? '取得済みのリポジトリを追加します。'
                            : 'ghq でリポジトリを取得します。'}
                      </p>
                    </div>
                  ) : (
                    <div className="project-repositories" aria-label="リポジトリ">
                      {repositoryMatches.map(({ repository, nameHighlights }) => {
                        const qualifier = qualifiers.get(repository.path)
                        return (
                          <Button
                            key={repository.path}
                            label={qualifier ? `${repository.name}（${qualifier}）` : repository.name}
                            variant="menu"
                            aria-pressed={repoPath === repository.path}
                            aria-description={repository.registered ? '登録済み' : undefined}
                            disabled={!!pending}
                            onClick={() => {
                              selectRepo(repository.path)
                              setMessage('')
                            }}
                          >
                            <span className="project-candidate">
                              <strong className="ellipsis">
                                <Highlight value={repository.name} matches={nameHighlights} />
                              </strong>
                              {qualifier && <small className="ellipsis">{qualifier}</small>}
                            </span>
                            {repository.registered && <span className="project-registered">登録済み</span>}
                            {repoPath === repository.path && <Icon name="check" />}
                          </Button>
                        )
                      })}
                    </div>
                  )}
                  {catalog === undefined ? (
                    <p role="status">リポジトリを読み込んでいます…</p>
                  ) : (
                    !remote &&
                    search.kind !== 'invalid' &&
                    !repositoryMatches.length && (
                      <p role="status">
                        {catalog
                          ? '一致するリポジトリがありません。'
                          : 'ghq のリポジトリを読み込めませんでした。'}
                      </p>
                    )
                  )}
                </>
              )}
            </div>
            <div className="project-display-fields">
              <label htmlFor={titleId + '-name'}>名前</label>
              <TextField
                id={titleId + '-name'}
                placeholder={source === 'folder' ? '空欄ならフォルダ名' : '空欄ならリポジトリ名'}
                disabled={!!pending || batch || opening}
                value={batch ? '' : name}
                maxLength={80}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
          </div>
          <footer className="project-form-footer">
            <div className="project-form-message">
              {pending === 'clone' && (
                <p role="status">
                  <span className="spinner" />{' '}
                  {cancelling ? '取得を中止しています…' : 'リポジトリを取得しています…'}
                </p>
              )}
              {!!message && (
                <p
                  className={cancelled ? undefined : 'project-form-error'}
                  role={cancelled ? 'status' : 'alert'}
                >
                  {message}
                </p>
              )}
            </div>
            {pending === 'clone' ? (
              <Button
                label="取得を中止"
                variant="action"
                busy={cancelling}
                onClick={() => void cancelClone()}
              >
                取得を中止
              </Button>
            ) : (
              <>
                <Button label="キャンセル" variant="action" disabled={!!pending} onClick={() => close()}>
                  キャンセル
                </Button>
                <Button
                  ref={confirm}
                  label={action}
                  variant="primary"
                  type="submit"
                  busy={pending === 'add'}
                  disabled={!canAdd || !!pending}
                >
                  {action}
                </Button>
              </>
            )}
          </footer>
        </form>
      </div>
    </Modal>
  )
}
