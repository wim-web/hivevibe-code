import {
  isPublicPermission,
  offeredPermissions,
  validProviderId,
  validSelection,
  type PublicPermission,
  type Selection,
} from './settings.ts'
import { MAX_INPUT, type Scope } from './thread.ts'

export type RolePermission = PublicPermission | 'provider'

export interface ExecutionSettings {
  selection?: Selection
  permission?: RolePermission | 'chat'
}

export interface PersonalRoleSettings extends ExecutionSettings {
  instructions?: string
}

export interface TaskProjectSettings extends ExecutionSettings {
  workFolder?: string
}

export interface ProjectRoleSettings {
  coordinator?: PersonalRoleSettings
  task?: TaskProjectSettings
  providerPermissions?: Record<string, PublicPermission>
}

export interface RoleSettings {
  assistant: PersonalRoleSettings
  defaults: { coordinator: PersonalRoleSettings; task: ExecutionSettings }
  projects: Record<string, ProjectRoleSettings>
  providerPermissions?: Record<string, PublicPermission>
  startFolder?: string
}

export interface ResolvedRoleSettings extends PersonalRoleSettings {
  permission: PublicPermission
  workFolder?: string
}

type OverrideOrReset<T> = { [Field in keyof T]?: T[Field] | null }
type RolePatch<T> = OverrideOrReset<T> & { permission?: RolePermission | null }

type ProviderPermissionChange = {
  target: 'provider'
  provider: string
  project?: string
  permission: PublicPermission | null
}

export type RoleSettingsChange =
  | ProviderPermissionChange
  | { target: 'startFolder'; value: string | null }
  | { target: 'assistant'; patch: RolePatch<PersonalRoleSettings> }
  | { target: 'defaults'; role: 'coordinator'; patch: RolePatch<PersonalRoleSettings> }
  | { target: 'defaults'; role: 'task'; patch: RolePatch<ExecutionSettings> }
  | { target: 'project'; role: 'coordinator'; project: string; patch: RolePatch<PersonalRoleSettings> }
  | { target: 'project'; role: 'task'; project: string; patch: RolePatch<TaskProjectSettings> }

export function defaultRoleSettings(): RoleSettings {
  return { assistant: {}, defaults: { coordinator: {}, task: {} }, projects: {} }
}

function supportedPermission(permission: unknown, provider?: string): PublicPermission {
  return isPublicPermission(permission) && offeredPermissions(provider).includes(permission)
    ? permission
    : 'ask'
}

export function resolveProviderPermission(
  settings: RoleSettings,
  provider: string,
  project?: string,
): PublicPermission {
  const overrides = project === undefined ? undefined : settings.projects[project]?.providerPermissions
  const permissions =
    overrides && Object.hasOwn(overrides, provider) ? overrides : settings.providerPermissions
  return supportedPermission(permissions?.[provider], provider)
}

export function resolveRoleSettings(
  settings: RoleSettings,
  scope: Scope,
  taskModel?: Selection,
  fallbackModel?: Selection,
): ResolvedRoleSettings {
  const project = scope.role === 'assistant' ? undefined : scope.project
  const overrides = project === undefined ? undefined : settings.projects[project]
  const role =
    scope.role === 'assistant'
      ? settings.assistant
      : scope.role === 'coordinator'
        ? { ...settings.defaults.coordinator, ...overrides?.coordinator, workFolder: scope.project }
        : {
            ...settings.defaults.task,
            ...overrides?.task,
            selection: taskModel ?? overrides?.task?.selection ?? settings.defaults.task.selection,
            workFolder: overrides?.task?.workFolder ?? scope.project,
          }
  const selection = role.selection ?? fallbackModel
  const permission = role.permission ?? 'provider'
  return {
    ...role,
    ...(selection && { selection }),
    permission:
      permission === 'provider' && selection
        ? resolveProviderPermission(settings, selection.provider, project)
        : supportedPermission(permission, selection?.provider),
  }
}

export const ROLE_INSTRUCTIONS_LIMIT = MAX_INPUT
export const ROLE_FOLDER_LIMIT = 4096

function record(input: unknown): input is Record<string, unknown> {
  if (!input || typeof input !== 'object') return false
  const prototype = Object.getPrototypeOf(input)
  return prototype === null || prototype === Object.prototype
}

function knownKeys(input: Record<string, unknown>, keys: string[]) {
  return Object.keys(input).every((field) => keys.includes(field))
}

export function validWorkFolder(input: unknown): input is string {
  return (
    typeof input === 'string' &&
    input.length <= ROLE_FOLDER_LIMIT &&
    !input.includes('\0') &&
    (input.startsWith('/') || input === '~' || input.startsWith('~/'))
  )
}

const rolePermission = (value: unknown) => value === 'provider' || isPublicPermission(value)
const storedRolePermission = (value: unknown) => value === 'chat' || rolePermission(value)

const execution = { selection: validSelection, permission: rolePermission }
const personal = {
  ...execution,
  instructions: (value: unknown) => typeof value === 'string' && value.length <= ROLE_INSTRUCTIONS_LIMIT,
}
const task = { ...execution, workFolder: validWorkFolder }
const storedExecution = { ...execution, permission: storedRolePermission }
const storedPersonal = { ...personal, permission: storedRolePermission }
const storedTask = { ...task, permission: storedRolePermission }

type Fields = Record<string, (input: unknown) => boolean>

function validFields(input: unknown, fields: Fields, nullable = false) {
  return (
    record(input) &&
    Object.entries(input).every(
      ([field, value]) =>
        Object.hasOwn(fields, field) && ((nullable && value === null) || fields[field]!(value)),
    )
  )
}

function registeredPath(input: unknown): input is string {
  return validWorkFolder(input) && input.startsWith('/')
}

function validProviderPermissions(input: unknown): boolean {
  return (
    record(input) &&
    Object.entries(input).every(
      ([provider, permission]) => validProviderId(provider) && isPublicPermission(permission),
    )
  )
}

export function validRoleSettings(input: unknown): input is RoleSettings {
  return (
    record(input) &&
    knownKeys(input, ['assistant', 'defaults', 'projects', 'providerPermissions', 'startFolder']) &&
    (!Object.hasOwn(input, 'providerPermissions') || validProviderPermissions(input.providerPermissions)) &&
    (!Object.hasOwn(input, 'startFolder') || validWorkFolder(input.startFolder)) &&
    validFields(input.assistant, storedPersonal) &&
    record(input.defaults) &&
    knownKeys(input.defaults, ['coordinator', 'task']) &&
    validFields(input.defaults.coordinator, storedPersonal) &&
    validFields(input.defaults.task, storedExecution) &&
    record(input.projects) &&
    Object.entries(input.projects).every(
      ([project, roles]) =>
        registeredPath(project) &&
        record(roles) &&
        knownKeys(roles, ['coordinator', 'task', 'providerPermissions']) &&
        (!Object.hasOwn(roles, 'coordinator') || validFields(roles.coordinator, storedPersonal)) &&
        (!Object.hasOwn(roles, 'task') || validFields(roles.task, storedTask)) &&
        (!Object.hasOwn(roles, 'providerPermissions') || validProviderPermissions(roles.providerPermissions)),
    )
  )
}

export function validRoleSettingsChange(input: unknown): input is RoleSettingsChange {
  if (!record(input)) return false
  if (input.target === 'startFolder') {
    return knownKeys(input, ['target', 'value']) && (input.value === null || validWorkFolder(input.value))
  }
  if (input.target === 'provider') {
    return (
      knownKeys(input, ['target', 'provider', 'project', 'permission']) &&
      (input.project === undefined || registeredPath(input.project)) &&
      validProviderId(input.provider) &&
      (input.permission === null ||
        (isPublicPermission(input.permission) &&
          offeredPermissions(input.provider).includes(input.permission)))
    )
  }
  if (input.target === 'assistant')
    return knownKeys(input, ['target', 'patch']) && validFields(input.patch, personal, true)
  if (input.role !== 'coordinator' && input.role !== 'task') return false
  if (input.target === 'defaults')
    return (
      knownKeys(input, ['target', 'role', 'patch']) &&
      validFields(input.patch, input.role === 'coordinator' ? personal : execution, true)
    )
  return (
    input.target === 'project' &&
    knownKeys(input, ['target', 'role', 'project', 'patch']) &&
    registeredPath(input.project) &&
    validFields(input.patch, input.role === 'coordinator' ? personal : task, true)
  )
}

function apply<T extends ExecutionSettings>(value: T, patch: OverrideOrReset<T>): T {
  const next = { ...value }
  for (const field in patch) {
    const replacement = patch[field]
    if (replacement === null) delete next[field]
    else if (replacement !== undefined) next[field] = replacement
  }
  return next
}

function withProviderPermission<T extends { providerPermissions?: Record<string, PublicPermission> }>(
  settings: T,
  { provider, permission }: ProviderPermissionChange,
): T {
  const next = { ...settings }
  const permissions =
    permission === null
      ? { ...settings.providerPermissions }
      : { ...settings.providerPermissions, [provider]: permission }
  if (permission === null) delete permissions[provider]
  if (Object.keys(permissions).length) next.providerPermissions = permissions
  else delete next.providerPermissions
  return next
}

function withProjectSettings(
  settings: RoleSettings,
  project: string,
  roles: ProjectRoleSettings,
): RoleSettings {
  const projects = { ...settings.projects }
  if (Object.keys(roles).length) projects[project] = roles
  else delete projects[project]
  return { ...settings, projects }
}

export function applyRoleSettingsChange(settings: RoleSettings, change: RoleSettingsChange): RoleSettings {
  if (change.target === 'startFolder') {
    const next = { ...settings }
    if (change.value === null) delete next.startFolder
    else next.startFolder = change.value
    return next
  }
  if (change.target === 'provider') {
    if (change.project === undefined) return withProviderPermission(settings, change)
    const roles = withProviderPermission(settings.projects[change.project] ?? {}, change)
    return withProjectSettings(settings, change.project, roles)
  }
  if (change.target === 'assistant')
    return { ...settings, assistant: apply(settings.assistant, change.patch) }
  const { role } = change
  if (change.target === 'defaults')
    return {
      ...settings,
      defaults: { ...settings.defaults, [role]: apply(settings.defaults[role], change.patch) },
    }

  const roles = { ...settings.projects[change.project] }
  const next = apply(roles[role] ?? {}, change.patch)
  if (Object.keys(next).length) roles[role] = next
  else delete roles[role]
  return withProjectSettings(settings, change.project, roles)
}
