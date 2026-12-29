export interface GhqRepository {
  path: string
  relativePath: string
  name: string
  location: string
  registered: boolean
}

export interface GhqCatalog {
  root: string
  repositories: GhqRepository[]
}

export interface GhqRemote {
  argument: string
  relativePath: string
  name: string
}

// Adapted from packages/shared/src/cloneUrl.ts in T3 Code v0.1.12 (MIT).
const scpRemote = /^(?:([^@/\s]+)@)?(\[[^\]@/\s]+\]|[^:/@\s[\]]+):(?!\/\/)(.+)$/
const urlRemote = /^(https?|ssh|git):\/\/[^/?#]+(\/[^?#]*)?(?:\?[^#]*)?(?:#.*)?$/i
const dotOrControl = /^\.{1,2}$|[\\\p{Cc}]/u

export function parseGhqRemote(input: string): GhqRemote | undefined {
  const argument = input.trim()
  if (!argument || /[\s\p{Cc}]/u.test(argument)) return undefined
  const badURL = () => new Error('HTTPS、SSH、GitのURLを入力してください。')
  const badPath = () => new Error('リポジトリのURLを入力してください。')
  let host: string
  let repositoryPath: string
  if (argument.includes('://')) {
    const match = urlRemote.exec(argument)
    if (!match) throw badURL()
    let url: URL
    try {
      url = new URL(argument)
    } catch {
      throw badURL()
    }
    if (!url.hostname) throw badURL()
    if (url.password || (url.protocol !== 'ssh:' && url.username) || url.search || url.hash)
      throw new Error('パスワードを含まないGit URLを使ってください。')
    host = url.hostname
    try {
      repositoryPath = decodeURIComponent(match[2] ?? '')
    } catch {
      throw badPath()
    }
  } else {
    const match = scpRemote.exec(argument)
    if (!match?.[2] || !match[3] || (!match[1] && !match[2].includes('.'))) return undefined
    host = match[2]
    repositoryPath = match[3]
  }
  const segments = repositoryPath.split('/').filter(Boolean)
  const name = segments.at(-1)?.replace(/\.git$/, '')
  if (argument.startsWith('-') || host.startsWith('-') || !name) throw badPath()
  segments[segments.length - 1] = name
  if ([host, ...segments].some((segment) => dotOrControl.test(segment))) throw badPath()
  return { argument, relativePath: [host, ...segments].join('/'), name }
}

export type ProjectQuery =
  | { kind: 'search'; text: string }
  | { kind: 'folder'; path: string }
  | { kind: 'remote'; remote: GhqRemote }
  | { kind: 'invalid'; message: string }

export function projectQuery(input: string): ProjectQuery {
  const text = input.trim()
  if (text.startsWith('/') || text === '~' || text.startsWith('~/')) return { kind: 'folder', path: text }
  try {
    const remote = parseGhqRemote(text)
    return remote ? { kind: 'remote', remote } : { kind: 'search', text }
  } catch (error) {
    return {
      kind: 'invalid',
      message: error instanceof Error ? error.message : 'Git URLを確認してください。',
    }
  }
}

export interface RepositoryMatch {
  repository: GhqRepository
  nameHighlights: number[]
  locationHighlights: number[]
}

function scoreMatch(positions: number[], text: string[]): number {
  let score = -Math.min(positions[0]!, 10)
  for (const [offset, position] of positions.entries()) {
    score += 10
    if (position === 0 || '/-_. '.includes(text[position - 1]!)) score += 8
    if (offset === 0) continue
    const gap = position - positions[offset - 1]! - 1
    score += gap === 0 ? 6 : -(Math.min(gap, 8) + 2)
  }
  return score
}

function subsequence(needle: string[], text: string): { score: number; positions: number[] } | undefined {
  const haystack = [...text].map((character) => [...character.toLowerCase()][0]!)
  const first = needle[0]
  if (first === undefined || needle.length > haystack.length) return undefined
  let best: ReturnType<typeof subsequence>
  for (let start = 0; start < haystack.length; start++) {
    if (haystack[start] !== first) continue
    const positions = [start]
    let index = start + 1
    for (const character of needle.slice(1)) {
      while (index < haystack.length && haystack[index] !== character) index++
      if (index === haystack.length) break
      positions.push(index++)
    }
    if (positions.length !== needle.length) break
    const score = scoreMatch(positions, haystack)
    if (!best || score > best.score) best = { positions, score }
  }
  return best
}

export function searchRepositories(query: string, repositories: readonly GhqRepository[]): RepositoryMatch[] {
  const needle = [...query.toLowerCase()].filter((character) => !/\s/.test(character))
  if (!needle.length)
    return repositories.map((repository) => ({ repository, nameHighlights: [], locationHighlights: [] }))
  const matches: (RepositoryMatch & { tier: number; score: number })[] = []
  for (const repository of repositories) {
    const name = subsequence(needle, repository.name)
    if (name) {
      matches.push({
        repository,
        nameHighlights: name.positions,
        locationHighlights: [],
        tier: 0,
        score: name.score,
      })
      continue
    }
    const path = subsequence(needle, repository.relativePath)
    if (!path) continue
    const split = [...repository.location].length
    matches.push({
      repository,
      tier: 1,
      score: path.score,
      nameHighlights: path.positions
        .filter((position) => position > split)
        .map((position) => position - split - 1),
      locationHighlights: path.positions.filter((position) => position < split),
    })
  }
  return matches.sort(
    (a, b) =>
      a.tier - b.tier ||
      b.score - a.score ||
      a.repository.name.length - b.repository.name.length ||
      a.repository.relativePath.localeCompare(b.repository.relativePath),
  )
}

export function projectChoices(registered: string[], catalog?: GhqCatalog): GhqRepository[] {
  const byPath = new Map(catalog?.repositories.map((repo) => [repo.path, repo]))
  const results: GhqRepository[] = []
  for (const path of new Set(registered)) {
    const repo = byPath.get(path)
    const name = path ? path.split('/').at(-1) || path : 'プロジェクトなし'
    results.push(
      repo
        ? { ...repo, registered: true }
        : {
            path,
            name,
            registered: true,
            relativePath: path || name,
            location: path.slice(0, path.lastIndexOf('/')),
          },
    )
    byPath.delete(path)
  }
  return results.concat([...byPath.values()])
}
