import type { ThreadId } from '../thread.ts'

export interface Layout {
  tabs: ThreadId[]
  selected: ThreadId | null
  overview: boolean
  grouping: 'me' | 'project'
  closed: ThreadId[]
  area?: string
  chat?: ThreadId
}

export function restoreLayout(ids: ThreadId[], saved: string | null): Layout {
  const first = ids[0] ?? null
  const initial: Layout = {
    tabs: first ? [first] : [],
    selected: first,
    overview: !first,
    grouping: 'me',
    closed: [],
  }
  if (!saved) return initial
  let data: Partial<Layout>
  try {
    data = JSON.parse(saved)
  } catch {
    return initial
  }
  if (!data || !Array.isArray(data.tabs)) return initial
  const known = new Set(ids)
  const tabs = [...new Set(data.tabs.filter((id) => known.has(id)))]
  const selected = data.selected && tabs.includes(data.selected) ? data.selected : (tabs[0] ?? null)
  const closed = Array.isArray(data.closed)
    ? [...new Set(data.closed.filter((id) => known.has(id) && !tabs.includes(id)))]
    : []
  return {
    tabs,
    selected,
    closed,
    overview: !selected || data.overview === true,
    grouping: data.grouping === 'project' ? 'project' : 'me',
  }
}

export function openTab(layout: Layout, id: ThreadId): Layout {
  return {
    ...layout,
    selected: id,
    overview: false,
    tabs: layout.tabs.includes(id) ? layout.tabs : [...layout.tabs, id],
    closed: layout.closed.filter((item) => item !== id),
  }
}

export function closeTab(layout: Layout, id: ThreadId): Layout {
  const index = layout.tabs.indexOf(id)
  if (index === -1) return layout
  const tabs = layout.tabs.filter((item) => item !== id)
  const selected = layout.selected === id ? (tabs[index] ?? tabs[index - 1] ?? null) : layout.selected
  return {
    ...layout,
    tabs,
    selected,
    overview: layout.overview || !selected,
    closed: [...layout.closed, id],
  }
}

export function moveTab(layout: Layout, id: ThreadId, index: number): Layout {
  const from = layout.tabs.indexOf(id)
  if (from < 0 || !Number.isInteger(index)) return layout
  const to = Math.max(0, Math.min(index, layout.tabs.length - 1))
  if (from === to) return layout
  const tabs = layout.tabs.slice()
  tabs.splice(from, 1)
  tabs.splice(to, 0, id)
  return { ...layout, tabs }
}
