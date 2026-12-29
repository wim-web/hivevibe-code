export const permissions = {
  ask: ['要承認', '読み取り、編集、コマンドの実行前に確認します。'],
  edit: ['編集を自動承認', '読み取りと編集を許可し、コマンド実行前に確認します。'],
  auto: ['自動レビュー', '対応した接続先がツールの操作を確認します。'],
  full: ['フルアクセス', '読み取り、編集、コマンド実行を確認なしで許可します。'],
} as const
export type PublicPermission = keyof typeof permissions
export type Permission = PublicPermission | 'chat'

export function offeredPermissions(provider?: string): PublicPermission[] {
  return provider && /^(codex(?:--[\w.-]+)?|claude(?:--[\w.-]+)?|copilot)$/.test(provider)
    ? ['ask', 'edit', 'auto', 'full']
    : ['ask', 'edit', 'full']
}

export function isPublicPermission(input: unknown): input is PublicPermission {
  return typeof input === 'string' && Object.hasOwn(permissions, input)
}

export interface Selection {
  provider: string
  id: string
  effort: string
  fast: boolean
}
export interface Model extends Selection {
  name: string
  levels: string[]
  supportsFast: boolean
}
export interface Catalog {
  models: Model[]
  current?: Selection
}
export interface Attachment {
  name: string
  type: 'text' | 'file' | 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif'
  data: string
}
export type AttachmentWrite =
  | { op: 'start'; name: string }
  | { op: 'append'; key: string; bytes: Uint8Array }
  | { op: 'discard'; key: string }

export function fileName(name: unknown): name is string {
  return typeof name === 'string' && !!name && name !== '.' && name !== '..' && !/[\0/]/.test(name)
}

export function fileKey(key: unknown): key is string {
  return typeof key === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(key)
}

export interface SendOptions {
  selection?: Selection
  permission: Permission
  files: Attachment[]
}

export function modelKey(model: Pick<Selection, 'provider' | 'id'>) {
  return model.provider + '/' + model.id
}

export function validProviderId(input: unknown): input is string {
  return typeof input === 'string' && /^[\w.-]+$/.test(input)
}

export function validSelection(input: unknown): input is Selection {
  if (!input || typeof input !== 'object') return false
  const { provider, id, effort, fast } = input as Selection
  return (
    validProviderId(provider) &&
    typeof id === 'string' &&
    /^[\w][\w./:+-]*$/.test(id) &&
    typeof effort === 'string' &&
    /^(off|minimal|low|medium|high|xhigh|max)$/.test(effort) &&
    typeof fast === 'boolean'
  )
}

export function validOptions(input: SendOptions) {
  if (
    !input ||
    (input.permission !== 'chat' && !isPublicPermission(input.permission)) ||
    !Array.isArray(input.files)
  )
    return false
  if (input.selection !== undefined && !validSelection(input.selection)) return false
  return input.files.every((file) => {
    if (!file || !fileName(file.name) || typeof file.data !== 'string') return false
    if (file.type === 'text') return true
    if (file.type === 'file') return fileKey(file.data)
    return (
      ['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(file.type) &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(file.data)
    )
  })
}
