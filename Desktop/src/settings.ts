export const permissions = {
  chat: ['会話のみ', '入力と添付だけを使います。ツールは実行しません。'],
  ask: ['監督付き', '読み取り、編集、コマンドの実行前に確認します。'],
  edit: ['編集を自動承認', '読み取りと編集を許可し、コマンド実行前に確認します。'],
  full: ['フルアクセス', '読み取り、編集、コマンド実行を確認なしで許可します。'],
} as const
export type Permission = keyof typeof permissions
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
  type: 'text' | 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif'
  data: string
}
export const MAX_FILES = 8
export const MAX_BYTES = 8 * 1024 * 1024
export interface SendOptions {
  selection?: Selection
  permission: Permission
  files: Attachment[]
}

export function modelKey(model: Pick<Selection, 'provider' | 'id'>) {
  return model.provider + '/' + model.id
}

export function validSelection(input: unknown): input is Selection {
  if (!input || typeof input !== 'object') return false
  const { provider, id, effort, fast } = input as Selection
  return (
    typeof provider === 'string' &&
    /^[\w.-]+$/.test(provider) &&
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
    typeof input.permission !== 'string' ||
    !Object.hasOwn(permissions, input.permission) ||
    !Array.isArray(input.files) ||
    input.files.length > MAX_FILES
  )
    return false
  if (input.selection !== undefined && !validSelection(input.selection)) return false
  let bytes = 0
  for (const file of input.files) {
    if (
      !file ||
      typeof file.name !== 'string' ||
      !file.name ||
      file.name.length > 255 ||
      /[\r\n\0]/.test(file.name) ||
      typeof file.data !== 'string' ||
      !file.data.length ||
      file.data.length > Math.ceil(MAX_BYTES / 3) * 4
    )
      return false
    if (file.type === 'text') bytes += new TextEncoder().encode(file.data).length
    else if (
      ['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(file.type) &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(file.data)
    )
      bytes += Math.floor((file.data.replace(/=+$/, '').length * 3) / 4)
    else return false
    if (bytes > MAX_BYTES) return false
  }
  return true
}
