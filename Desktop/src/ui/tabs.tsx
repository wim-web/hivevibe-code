import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { ThreadFace } from './agent.tsx'
import { Button } from './shared/controls.tsx'
import { needsResponse, type ThreadView } from './thread-state.ts'

interface Drag {
  pointer: number
  id: string
  start: number
  index: number
  left: number
  x: number
  y: number
  centers: number[]
  moving: boolean
}

interface Props {
  tabs: ThreadView[]
  selected: string | null
  open: (id: string) => void
  close: (id: string) => void
  move: (id: string, index: number) => void
  create: () => void
  creating: boolean
}

export function Tabs({ tabs, selected, open, close, move, create, creating }: Props) {
  const row = useRef<HTMLDivElement>(null)
  const gesture = useRef<Drag | null>(null)
  const [drag, setDrag] = useState<Drag | null>(null)
  const ignoreClick = useRef(false)
  const order = tabs.map((tab) => tab.id).join(',')
  const shown = tabs.slice()
  const lifted = drag && tabs.find((t) => t.id === drag.id)
  if (drag && lifted) {
    shown.splice(shown.indexOf(lifted), 1)
    shown.splice(drag.index, 0, lifted)
  }
  const previewOrder = shown.map((tab) => tab.id).join(',')
  const previous = useRef(new Map<string, number>())

  useLayoutEffect(() => {
    const list = row.current!
    const edges = () => {
      list.classList.toggle('more-left', list.scrollLeft > 2)
      list.classList.toggle('more-right', list.scrollWidth - list.clientWidth - list.scrollLeft > 2)
    }
    const reveal = () => {
      const tab = list.querySelector<HTMLElement>('.current')
      if (tab && !gesture.current?.moving) {
        // Ignore temporary transforms while the tabs slide into place.
        const left = tab.offsetLeft
        const right = left + tab.offsetWidth
        if (left < list.scrollLeft + 12) list.scrollLeft = left - 24
        else if (right > list.scrollLeft + list.clientWidth - 12)
          list.scrollLeft = right - list.clientWidth + 24
      }
      edges()
    }
    reveal()
    const observer = new ResizeObserver(reveal)
    observer.observe(list)
    for (const child of list.children) observer.observe(child)
    list.addEventListener('scroll', edges)
    return () => {
      observer.disconnect()
      list.removeEventListener('scroll', edges)
    }
  }, [order, selected])

  useLayoutEffect(() => {
    const list = row.current!
    const places = new Map<string, number>()
    const reduce = matchMedia('(prefers-reduced-motion:reduce)').matches
    const style = getComputedStyle(list)
    for (const tab of list.querySelectorAll<HTMLElement>('.thread-tab')) {
      const id = tab.dataset.id!
      const left = tab.offsetLeft
      places.set(id, left)
      const old = previous.current.get(id)
      if (!reduce && old !== undefined && old !== left && !tab.classList.contains('moving')) {
        tab.animate([{ translate: old - left + 'px 0' }, { translate: '0 0' }], {
          duration: parseFloat(style.getPropertyValue('--tab-shift')),
          easing: style.getPropertyValue('--ez'),
        })
      }
    }
    previous.current = places
  }, [previewOrder])

  function begin(event: PointerEvent<HTMLButtonElement>, thread: ThreadView) {
    if (event.button !== 0 || !event.isPrimary) return
    const list = row.current!
    const button = event.currentTarget
    const left = list.getBoundingClientRect().left
    const centers = Array.from(list.querySelectorAll<HTMLElement>('.thread-tab'))
      .filter((el) => el.dataset.id !== thread.id)
      .map((el) => el.offsetLeft + el.offsetWidth / 2)
    ignoreClick.current = false
    gesture.current = {
      pointer: event.pointerId,
      id: thread.id,
      start: event.clientX,
      index: tabs.indexOf(thread),
      left,
      x: event.clientX,
      y: event.clientY,
      centers,
      moving: false,
    }
    button.setPointerCapture(event.pointerId)
  }

  function update(point: Drag) {
    const list = row.current!
    const target = point.x - point.left + list.scrollLeft
    point.index = point.centers.filter((center) => target > center).length
    setDrag({ ...point })
  }

  function dragTab(event: PointerEvent) {
    const point = gesture.current
    if (!point || point.pointer !== event.pointerId) return
    if (!point.moving && Math.abs(event.clientX - point.start) < 5) return
    ignoreClick.current = true
    // The row stays mounted when React moves the dragged tab across its siblings.
    if (!point.moving) row.current?.setPointerCapture(event.pointerId)
    point.moving = true
    point.x = event.clientX
    point.y = event.clientY
    update(point)
  }

  function end(event: PointerEvent, commit: boolean) {
    const point = gesture.current
    if (!point || point.pointer !== event.pointerId) return
    gesture.current = null
    setDrag(null)
    const bounds = row.current?.getBoundingClientRect()
    if (commit && point.moving && bounds && event.clientY >= 0 && event.clientY <= bounds.bottom + 10)
      move(point.id, point.index)
  }

  const moving = drag !== null
  useEffect(() => {
    if (!moving) return
    const cancel = () => {
      gesture.current = null
      setDrag(null)
    }
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        cancel()
      }
    }
    const scroll = setInterval(() => {
      const point = gesture.current
      const list = row.current
      if (!point || !list) return
      const edge = list.getBoundingClientRect()
      const before = list.scrollLeft
      if (point.x < edge.left + 22) list.scrollLeft -= 14
      else if (point.x > edge.right - 22) list.scrollLeft += 14
      if (before !== list.scrollLeft) update(point)
    }, 24)
    window.addEventListener('keydown', escape, true)
    window.addEventListener('blur', cancel)
    return () => {
      clearInterval(scroll)
      window.removeEventListener('keydown', escape, true)
      window.removeEventListener('blur', cancel)
    }
  }, [moving])

  return (
    <div className="thread-row">
      <div
        ref={row}
        className="thread-tabs"
        role="tablist"
        aria-label="プロジェクトなし"
        onPointerMove={dragTab}
        onPointerUp={(event) => end(event, true)}
        onPointerCancel={(event) => end(event, false)}
        onLostPointerCapture={(event) => {
          if (event.target === event.currentTarget) end(event, false)
        }}
        onWheel={(event) => {
          if (!event.ctrlKey && !event.deltaX) event.currentTarget.scrollLeft += event.deltaY
        }}
      >
        {shown.map((tab, index) => {
          const current = tab.id === selected
          const due = needsResponse(tab)
          return (
            <div
              key={tab.id}
              data-id={tab.id}
              className={[
                'thread-tab',
                tab.state,
                current ? 'current' : '',
                drag?.id === tab.id ? 'moving' : '',
              ].join(' ')}
            >
              <Button
                variant="plain"
                role="tab"
                aria-selected={current}
                aria-controls={current ? 'thread' : undefined}
                tabIndex={current ? 0 : -1}
                className="thread-title"
                aria-description={due ? '返事待ち' : undefined}
                label={tab.name}
                hint={tab.name}
                shortcut={index < 9 ? '⌘' + (index + 1) : undefined}
                onPointerDown={(e) => begin(e, tab)}
                onClick={(event) => {
                  if (!ignoreClick.current || !event.detail) open(tab.id)
                }}
                onAuxClick={(event) => {
                  if (event.button === 1) close(tab.id)
                }}
                onKeyDown={(event) => {
                  const step = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0
                  if (event.key === 'Delete') {
                    event.preventDefault()
                    close(tab.id)
                    return
                  }
                  if (!step && event.key !== 'Home' && event.key !== 'End') return
                  event.preventDefault()
                  if (event.altKey && step) {
                    move(tab.id, index + step)
                    return
                  }
                  const next =
                    event.key === 'Home'
                      ? 0
                      : event.key === 'End'
                        ? tabs.length - 1
                        : (index + step + tabs.length) % tabs.length
                  const target = tabs[next]
                  if (target) {
                    open(target.id)
                    requestAnimationFrame(() =>
                      row.current?.querySelectorAll<HTMLElement>('[role=tab]')[next]?.focus(),
                    )
                  }
                }}
              >
                <ThreadFace thread={tab} />
                <span className="ellipsis" data-title={tab.name}>
                  {tab.name}
                </span>
              </Button>
              <Button
                variant="plain"
                className="close-tab"
                icon="close"
                size={13}
                stroke={2.2}
                label={current ? 'タブを閉じる' : tab.name + 'を閉じる'}
                hint="タブを閉じる（会話は残ります）"
                onClick={() => close(tab.id)}
              />
            </div>
          )
        })}
      </div>
      <Button icon="plus" size={16} label="新しく始める" shortcut="⌘N" busy={creating} onClick={create} />
      {drag &&
        lifted &&
        createPortal(
          <div className="tab-ghost" aria-hidden="true" style={{ left: drag.x, top: drag.y }}>
            <ThreadFace thread={lifted} />
            <span className="ellipsis">{lifted.name}</span>
          </div>,
          document.body,
        )}
    </div>
  )
}
