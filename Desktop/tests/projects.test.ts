import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { projectRegistration } from '../src/host/project-registration.ts'
import { projectService } from '../src/host/projects.ts'
import type { ProjectChange, ProjectDisplay } from '../src/project-registration.ts'
import { summarize } from '../src/thread.ts'
import { GhqCheckoutLocation } from '../src/host/ghq.ts'
import { projectChoices, projectQuery, searchRepositories } from '../src/project-search.ts'

function setup(t: TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'hvc-projects-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const repo = join(home, 'repos/github.com/team/hvc-docs')
  const second = join(home, 'other root/github.com/group/hvc-tools')
  const cli = join(home, 'ghq')
  for (const dir of [repo, second]) mkdirSync(dir, { recursive: true })
  writeFileSync(
    cli,
    `#!/bin/sh
set -e
case "$1" in
root) echo "$HOME/repos"; if [ "$2" = "--all" ]; then echo "$HOME/other root"; fi ;;
list)
  test "$2" = "--full-path"
  echo "$HOME/repos/github.com/team/hvc-docs"
  echo "$HOME/other root/github.com/group/hvc-tools"
  if [ -d "$HOME/repos/github.com/team/new" ]; then echo "$HOME/repos/github.com/team/new"; fi ;;
get)
  case "$2" in
  https://github.com/team/new.git)
    echo "$2" >> "$HOME/get"
    /bin/mkdir -p "$HOME/repos/github.com/team/new" ;;
  https://github.com/team/slow.git)
    echo "$$" > "$HOME/slow"
    exec /bin/sleep 30 ;;
  https://github.com/team/unlisted.git)
    /bin/mkdir -p "$HOME/repos/github.com/team/unlisted" ;;
  https://github.com/team/failed.git)
    echo 'https://username:password@example.org/?token=secret' >&2
    exit 1 ;;
  *) exit 1 ;;
  esac ;;
*) exit 1 ;;
esac
`,
    { mode: 0o700 },
  )
  const api = projectService({ HOME: home, PATH: home })
  t.after(api.close)
  return { home, repo, second, api }
}

test('search combines registered tabs and ghq roots, matching owners and fuzzy names without duplicates', async (t) => {
  const { api, repo, second } = setup(t)
  const catalog = await api.list()
  const rows = projectChoices([repo, '/work/my notes', ''], catalog)
  assert.deepEqual(
    rows.map((r) => r.path),
    [repo, '/work/my notes', '', second],
  )
  assert.deepEqual(
    rows.map((r) => r.registered),
    [true, true, true, false],
  )
  assert.equal(searchRepositories('hvtl', rows)[0]?.repository.path, second)
  assert.equal(searchRepositories('GROUP', rows)[0]?.repository.location, 'github.com/group')
  assert.equal(searchRepositories('notes', rows)[0]?.repository.path, '/work/my notes')
  assert.equal(searchRepositories('なし', rows)[0]?.repository.path, '')
})

test('adding by path resolves existing folders without Finder, even without ghq', async (t) => {
  const { home, repo } = setup(t)
  const missing = projectService({ HOME: home, PATH: '' })
  symlinkSync(repo, join(home, 'alias'))
  assert.equal(await missing.list(), undefined)
  assert.equal(await missing.folder('~/alias'), repo)
  assert.equal(await missing.folder(repo), repo)
  await assert.rejects(missing.folder('~/missing'))
  await assert.rejects(missing.folder('~/ghq'))
  await assert.rejects(missing.folder('relative'))
  await assert.rejects(missing.folder('https://github.com/team/new.git'), /絶対パス/)
  await assert.rejects(
    missing.acquire('https://github.com/team/new.git', new AbortController().signal),
    /ghq/,
  )
})

test('URL acquisition reuses an existing checkout and only clones on submission', async (t) => {
  const { api, repo, home } = setup(t)
  const { signal } = new AbortController()
  assert.deepEqual(await api.acquire('git@github.com:team/hvc-docs.git', signal), {
    path: repo,
    cloned: false,
  })
  for (const value of [
    'https://github.com/../x',
    'https://secret:token@github.com/team/new',
    '-x@host.tld:new',
    'file:///tmp/x',
    'https://github.com/a/%2e%2e/b',
  ]) {
    assert.equal(projectQuery(value).kind, 'invalid')
    await assert.rejects(api.acquire(value, signal))
  }
  const url = 'https://github.com/team/new.git'
  assert.equal(projectQuery(url).kind, 'remote')
  await api.list()
  assert.equal(existsSync(join(home, 'get')), false)
  const path = join(home, 'repos/github.com/team/new')
  assert.deepEqual(await api.acquire(url, signal), { path, cloned: true })
  assert.deepEqual(await api.acquire(url, signal), { path, cloned: false })
  assert.equal(readFileSync(join(home, 'get'), 'utf8'), url + '\n')
})

test('cancelling acquisition stops the ghq process', { timeout: 8_000 }, async (t) => {
  const { api, home } = setup(t)
  const controller = new AbortController()
  t.after(() => controller.abort())
  const pending = assert.rejects(api.acquire('https://github.com/team/slow.git', controller.signal), {
    name: 'AbortError',
  })
  const marker = join(home, 'slow')
  for (let attempt = 0; !existsSync(marker) && attempt < 200; attempt++) await setTimeout(10)
  const pid = Number(readFileSync(marker, 'utf8'))
  assert(pid > 0)
  controller.abort()
  await pending
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
})

test('acquisition failures omit credential output and identify acquired repository storage', async (t) => {
  const { api, home } = setup(t)
  const { signal } = new AbortController()
  await assert.rejects(api.acquire('https://github.com/team/failed.git', signal), /^Error: ghq get failed/)
  await assert.rejects(
    api.acquire('https://github.com/team/unlisted.git', signal),
    (error) => error instanceof GhqCheckoutLocation && error.root === join(home, 'repos'),
  )
  assert(existsSync(join(home, 'repos/github.com/team/unlisted')))
})

function projectFixture(entries: { project: string; folder: string; detached: boolean }[]) {
  const displays = new Map<string, ProjectDisplay>()
  const changes: ProjectChange[] = []
  function summary(project: string) {
    return {
      ...summarize(project + ':coordinator', '', null),
      scope: { role: 'coordinator' as const, project },
      projectDisplay: displays.get(project),
    }
  }
  return {
    changes,
    projectFolders: () => structuredClone(entries),
    list: () => entries.filter((entry) => !entry.detached).map(({ project }) => summary(project)),
    project(project: string, display?: Partial<ProjectDisplay>) {
      if (!entries.some((entry) => entry.project === project)) {
        entries.push({ project, folder: display?.folder ?? project, detached: false })
        displays.set(project, { name: display?.name ?? project, icon: 'folder' })
      }
      return summary(project)
    },
    changeProject(change: ProjectChange) {
      const entry = entries.find(({ project }) => project === change.project)!
      if (change.kind === 'detach') entry.detached = true
      else {
        if (change.folder !== undefined) entry.folder = change.folder
        displays.set(change.project, { name: change.name, icon: 'folder', folder: entry.folder })
      }
      changes.push(change)
    },
  }
}

test('adding a folder reuses its registration through aliases, including concurrent adds', async (t) => {
  const { home, repo } = setup(t)
  const alias = join(home, 'first-project-folder')
  symlinkSync(repo, alias)
  const workspace = projectFixture([])
  const registration = projectRegistration(workspace, { HOME: home, PATH: '' })
  t.after(registration.close)
  const first = await registration.add({ source: 'folder', input: alias, name: ' My Project ' })
  const added = await Promise.all([
    registration.add({ source: 'folder', input: alias, name: 'Ignored name' }),
    registration.add({ source: 'folder', input: repo }),
  ])
  assert.deepEqual(added, [first, first])
  assert.equal(first.ok && first.project, repo)
  assert.equal(first.ok && first.items[0]?.projectDisplay?.name, 'My Project')
  assert.equal(await registration.initialFolder('~/first-project-folder'), repo)
  assert.equal(await registration.initialFolder('~/missing'), undefined)
  assert.equal((await registration.add({ source: 'folder', input: repo, icon: 'folder' })).ok, false)
  assert.equal((await registration.add({ source: 'pi', id: 'old', open: true })).ok, false)
})

test('a relink claims the canonical folder once and validates the project edit', async (t) => {
  const { home, repo, second } = setup(t)
  const target = join(home, 'target')
  const alias = join(home, 'target-alias')
  mkdirSync(target)
  symlinkSync(target, alias)
  const workspace = projectFixture([
    { project: repo, folder: repo, detached: false },
    { project: second, folder: second, detached: false },
  ])
  const registration = projectRegistration(workspace, { HOME: home, PATH: '' })
  t.after(registration.close)
  const results = await Promise.all([
    registration.manage({ kind: 'update', project: repo, name: ' New Name ', folder: '~/target' }),
    registration.manage({ kind: 'update', project: second, name: 'Unavailable', folder: alias }),
  ])
  assert.equal(results[0]?.ok, true)
  assert.equal(results[1]?.ok, false)
  assert.equal(results[0]?.ok && results[0].project, repo)
  assert.deepEqual(results[0]?.ok && results[0].items[0]?.projectDisplay, {
    name: 'New Name',
    icon: 'folder',
    folder: target,
  })
  for (const change of [
    { kind: 'update', project: repo, name: '' },
    { kind: 'update', project: repo, name: 'Name', folder: 'relative' },
    { kind: 'update', project: repo, name: 'Name', icon: 'honey' },
    { kind: 'detach', project: second, folder: target },
  ]) {
    assert.equal((await registration.manage(change)).ok, false)
  }
  assert.equal(workspace.changes.length, 1)
})

test('ghq catalog keeps the real folder and marks its registration through an alias', async (t) => {
  const { home, repo } = setup(t)
  const alias = join(home, 'first-project-folder')
  symlinkSync(repo, alias)
  const workspace = projectFixture([{ project: '/old-project-id', folder: alias, detached: false }])
  const registration = projectRegistration(workspace, { HOME: home, PATH: home })
  t.after(registration.close)
  const catalog = await registration.catalog()
  const registered = catalog?.repositories.find((entry) => entry.name === 'hvc-docs')
  assert.deepEqual({ path: registered?.path, marked: registered?.registered }, { path: repo, marked: true })
})

test('a failed registration reports the location of the checkout it acquired', async (t) => {
  const { home } = setup(t)
  const registration = projectRegistration(
    {
      ...projectFixture([]),
      project() {
        throw new Error('private database failure')
      },
    },
    { HOME: home, PATH: home },
  )
  t.after(registration.close)
  const result = await registration.add({ source: 'url', input: 'https://github.com/team/new.git' })
  assert.equal(result.ok, false)
  if (result.ok) return
  assert(result.error.includes(join(home, 'repos/github.com/team/new')))
  assert(!result.error.includes('private database failure'))
})
