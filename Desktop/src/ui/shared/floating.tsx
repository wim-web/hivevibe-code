import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Button, type ButtonProps } from './controls.tsx'

function clamp(value: number, size: number, viewport: number) {
  return Math.max(8, Math.min(value, viewport - size - 8))
}

function position(panel: HTMLElement, anchor: DOMRect, centered = false) {
  const { offsetWidth: width, offsetHeight: height } = panel
  const x = centered ? anchor.x + (anchor.width - width) / 2 : anchor.x
  const above = anchor.bottom + height + 14 > innerHeight && anchor.top > innerHeight - anchor.bottom
  panel.style.left = clamp(x, width, innerWidth) + 'px'
  panel.style.top = clamp(above ? anchor.top - height - 6 : anchor.bottom + 6, height, innerHeight) + 'px'
}

interface PopoverProps {
  trigger: ButtonProps
  label: string
  menu?: boolean
  children: (close: () => void) => ReactNode
}

export function Popover({ trigger, label, menu, children }: PopoverProps) {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const id = useId()
  function close() {
    setOpen(false)
    anchor.current?.focus({ preventScroll: true })
  }
  useLayoutEffect(() => {
    if (!open) return
    const target = anchor.current!
    const box = panel.current!
    const place = () => position(box, target.getBoundingClientRect())
    const outside = (event: Event) => {
      if (event.target instanceof Node && !target.contains(event.target) && !box.contains(event.target)) {
        setOpen(false)
      }
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(box)
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside)
    window.addEventListener('resize', place)
    const first = box.querySelector<HTMLElement>('input,button:enabled')
    ;(first ?? box).focus({ preventScroll: true })
    return () => {
      observer.disconnect()
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside)
      window.removeEventListener('resize', place)
    }
  }, [open])
  const role = menu ? 'menu' : 'dialog'
  return (
    <>
      <Button
        {...trigger}
        ref={anchor}
        aria-haspopup={role}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') {
            event.preventDefault()
            setOpen(true)
          } else if (event.key === 'Escape' && open) close()
        }}
      />
      {open &&
        createPortal(
          <div
            ref={panel}
            className="popover"
            role={role}
            id={id}
            aria-label={label}
            tabIndex={-1}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              if (event.key === 'Escape') {
                event.stopPropagation()
                event.preventDefault()
                close()
                return
              }
              if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
              if (event.target instanceof HTMLInputElement) return
              const entries = [...event.currentTarget.querySelectorAll<HTMLElement>('input,button:enabled')]
              if (!entries.length) return
              event.preventDefault()
              const i = entries.indexOf(document.activeElement as HTMLElement)
              const next =
                event.key === 'Home'
                  ? 0
                  : event.key === 'End'
                    ? entries.length - 1
                    : (i + (event.key === 'ArrowDown' ? 1 : -1) + entries.length) % entries.length
              entries[next]?.focus()
            }}
          >
            {children(close)}
          </div>,
          document.body,
        )}
    </>
  )
}

interface MenuItemProps extends ButtonProps {
  close: () => void
  select: (anchor: DOMRect) => void
}
export function MenuItem({ close, select, label, ...props }: MenuItemProps) {
  return (
    <Button
      {...props}
      label={label}
      hint=""
      variant="menu"
      role="menuitem"
      onClick={(event) => {
        const anchor = event.currentTarget.getBoundingClientRect()
        close()
        select(anchor)
      }}
    >
      {label}
    </Button>
  )
}

interface ConfirmationProps {
  anchor?: DOMRect
  title: string
  description: string
  children?: ReactNode
  action: string
  onCancel?: () => void
  close: () => void
  confirm: () => Promise<void> | void
}
export function Confirmation({
  anchor,
  title,
  description,
  children,
  action,
  onCancel,
  close,
  confirm,
}: ConfirmationProps) {
  const dialog = useRef<HTMLDialogElement>(null)
  const accept = useRef<HTMLButtonElement>(null)
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const titleId = useId()
  const descriptionId = useId()
  useLayoutEffect(() => {
    const box = dialog.current!
    box.showModal()
    if (!anchor) return () => box.close()
    const align = () => {
      const button = accept.current!
      const x = anchor.x + anchor.width / 2 - button.offsetLeft - button.offsetWidth / 2
      const y = anchor.y + anchor.height / 2 - button.offsetTop - button.offsetHeight / 2
      box.style.left = clamp(x, box.offsetWidth, innerWidth) + 'px'
      box.style.top = clamp(y, box.offsetHeight, innerHeight) + 'px'
    }
    align()
    const observer = new ResizeObserver(align)
    observer.observe(box)
    window.addEventListener('resize', align)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', align)
      box.close()
    }
  }, [anchor])
  function cancel() {
    if (pending) return
    onCancel?.()
    close()
  }
  async function perform() {
    if (pending) return
    setPending(true)
    try {
      await confirm()
      close()
    } catch {
      setFailed(true)
      setPending(false)
    }
  }
  return createPortal(
    <dialog
      className={anchor ? 'confirmation' : 'confirmation centered'}
      ref={dialog}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onCancel={(e) => {
        e.preventDefault()
        cancel()
      }}
    >
      <b id={titleId}>{title}</b>
      {children}
      <p id={descriptionId}>{description}</p>
      {failed && <div role="alert">操作に失敗しました。もう一度お試しください。</div>}
      <div className="confirmation-actions">
        <Button label="キャンセル" variant="action" disabled={pending} onClick={cancel}>
          キャンセル
        </Button>
        <Button ref={accept} label={action} variant="danger" busy={pending} onClick={perform}>
          {action}
        </Button>
      </div>
    </dialog>,
    document.body,
  )
}

export function Tooltips() {
  const [target, setTarget] = useState<HTMLElement | null>(null)
  const tip = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    const hide = () => {
      clearTimeout(timer)
      setTarget(null)
    }
    const show = (event: Event) => {
      hide()
      const button = event.target instanceof Element && event.target.closest<HTMLElement>('[data-tooltip]')
      if (!button || button.getAttribute('aria-expanded') === 'true') return
      if (event.type === 'focusin' && !button.matches(':focus-visible')) return
      timer = setTimeout(() => {
        if (button.isConnected) setTarget(button)
      }, 420)
    }
    const listeners = {
      pointerover: show,
      pointerout: hide,
      focusin: show,
      focusout: hide,
      pointerdown: hide,
      keydown: hide,
      scroll: hide,
    }
    for (const [name, fn] of Object.entries(listeners)) document.addEventListener(name, fn, true)
    window.addEventListener('blur', hide)
    return () => {
      clearTimeout(timer)
      for (const [name, fn] of Object.entries(listeners)) document.removeEventListener(name, fn, true)
      window.removeEventListener('blur', hide)
    }
  }, [])
  useLayoutEffect(() => {
    if (target && tip.current) position(tip.current, target.getBoundingClientRect(), true)
  }, [target])
  if (!target?.isConnected) return null
  return createPortal(
    <div className="hint" ref={tip} role="tooltip">
      {target.dataset.tooltip}
      {target.dataset.shortcut && <kbd>{target.dataset.shortcut}</kbd>}
    </div>,
    document.body,
  )
}
