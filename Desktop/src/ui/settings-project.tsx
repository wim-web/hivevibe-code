import { useId, useRef, useState } from 'react'
import type { ProjectChange, ProjectDisplay, RegisterResult } from '../project-registration.ts'
import { ROLE_FOLDER_LIMIT, validWorkFolder } from '../role-settings.ts'
import { projectQualifiers } from './overview.tsx'
import type { ProjectIndex } from './thread-state.ts'
import { Button, TextField } from './shared/controls.tsx'
import { Confirmation, Modal } from './shared/floating.tsx'

function EditProject({
  project,
  folder,
  name,
  submit,
  close,
}: {
  project: string
  folder?: string
  name: string
  submit: (change: ProjectChange) => Promise<RegisterResult>
  close: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const id = useId()
  const registeredFolder = folder ?? project
  const [projectName, setName] = useState(name)
  const [projectFolder, setFolder] = useState(registeredFolder)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const nextName = projectName.trim()
  const nextFolder = projectFolder.trim()
  const changedFolder = nextFolder !== registeredFolder
  const invalidFolder = !validWorkFolder(nextFolder)
  const disabled = saving || !nextName || invalidFolder || (nextName === name && !changedFolder)

  async function save() {
    setSaving(true)
    setError('')
    try {
      const result = await submit({
        kind: 'update',
        project,
        name: nextName,
        ...(changedFolder ? { folder: nextFolder } : {}),
      })
      if (result.ok) close()
      else if (!result.cancelled) setError(result.error)
    } catch {
      setError('基本情報を保存できませんでした。')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      ref={dialog}
      className="role-settings-dialog"
      aria-labelledby={id}
      onCancel={(event) => {
        event.preventDefault()
        if (!saving) close()
      }}
    >
      <h2 id={id}>基本情報を編集</h2>
      <form
        className="role-settings-edit"
        onSubmit={(event) => {
          event.preventDefault()
          if (!disabled) void save()
        }}
      >
        <label>
          プロジェクト名
          <TextField
            maxLength={120}
            value={projectName}
            onChange={(event) => setName(event.target.value)}
            disabled={saving}
            autoFocus
            required
          />
        </label>
        <label>
          登録先のフォルダ
          <TextField
            maxLength={ROLE_FOLDER_LIMIT}
            spellCheck={false}
            aria-invalid={invalidFolder || undefined}
            aria-describedby={invalidFolder ? id + '-folder-error' : undefined}
            value={projectFolder}
            onChange={(event) => setFolder(event.target.value)}
            disabled={saving}
            required
          />
        </label>
        {invalidFolder && (
          <p id={id + '-folder-error'} className="role-settings-error">
            絶対パス、~/ で始まるパス、または ~ を入力してください。
          </p>
        )}
        {error && (
          <p role="alert" className="role-settings-error">
            {error}
          </p>
        )}
        <div className="role-settings-actions">
          <Button variant="plain" label="キャンセル" disabled={saving} onClick={close}>
            キャンセル
          </Button>
          <Button type="submit" variant="action" label="基本情報を保存" busy={saving} disabled={disabled}>
            保存
          </Button>
        </div>
      </form>
    </Modal>
  )
}

export function ProjectDetails({
  project,
  display,
  busy,
  manage,
}: {
  project: string
  display: ProjectDisplay
  busy: boolean
  manage?: (change: ProjectChange) => Promise<RegisterResult>
}) {
  const [dialog, showDialog] = useState<'edit' | 'detach'>()
  return (
    <>
      <h3 className="role-settings-section-heading">基本情報</h3>
      <div className="role-setting-list">
        <div className="role-setting role-setting-row">
          <b className="role-setting-label role-setting-copy">{display.name}</b>
          {manage && (
            <Button
              variant="action"
              label="基本情報を編集"
              aria-haspopup="dialog"
              disabled={busy}
              onClick={() => showDialog('edit')}
            >
              編集
            </Button>
          )}
        </div>
      </div>
      {manage && (
        <>
          <h3 className="role-settings-section-heading">登録の解除</h3>
          <div className="role-setting-list">
            <div className="role-setting role-setting-row">
              <div className="role-setting-copy">
                <b className="role-setting-label">プロジェクトを一覧から外す</b>
                <p>フォルダと会話は残ります。</p>
              </div>
              <Button
                variant="danger"
                label="登録を解除"
                aria-haspopup="dialog"
                disabled={busy}
                onClick={() => showDialog('detach')}
              >
                登録を解除
              </Button>
            </div>
          </div>
          {dialog === 'edit' && (
            <EditProject
              project={project}
              name={display.name}
              folder={display.folder}
              submit={manage}
              close={() => showDialog(undefined)}
            />
          )}
          {dialog === 'detach' && (
            <Confirmation
              title="プロジェクトの登録を解除"
              description={display.name + ' を一覧から外します。フォルダと会話は残ります。'}
              action="登録を解除"
              close={() => showDialog(undefined)}
              confirm={async () => {
                const result = await manage({ kind: 'detach', project })
                if (!result.ok) throw new Error(result.error)
              }}
            />
          )}
        </>
      )}
    </>
  )
}

export function projectOptions(projects: ProjectIndex) {
  const candidates = new Map(
    [...projects]
      .filter(([path]) => path)
      .map(([project, { name, folder }]) => [
        project,
        { name, location: folder?.slice(0, folder.lastIndexOf('/')) },
      ]),
  )
  const qualifiers = projectQualifiers(candidates)
  return [
    { value: '', label: 'デフォルト' },
    ...[...candidates].map(([value, { name }]) => ({
      value,
      label: [name, qualifiers.get(value)].filter(Boolean).join(' · '),
    })),
  ]
}
