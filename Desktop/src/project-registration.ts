import type { ThreadSummary } from './thread.ts'
import type { GhqCatalog } from './project-search.ts'

export type ProjectIconName = 'folder' | 'honey' | 'tool' | 'book'
export interface ProjectDisplay {
  name: string
  icon: ProjectIconName
  folder?: string
}
export type RegisterProject = { source: 'folder' | 'ghq' | 'url'; input: string; name?: string }
export type ProjectChange =
  { kind: 'update'; project: string; name: string; folder?: string } | { kind: 'detach'; project: string }
export type RegisterResult =
  | { ok: true; project: string; items: ThreadSummary[]; openThreadId?: string }
  | { ok: false; error: string; cancelled?: boolean }
export interface ProjectRegistration {
  browse(): Promise<string | null>
  catalog(): Promise<GhqCatalog | undefined>
  add(request: RegisterProject): Promise<RegisterResult>
  manage?(change: ProjectChange): Promise<RegisterResult>
  cancel(): Promise<void>
  droppedPath(file: File): string
}
