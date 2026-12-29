import { useEffect, useState, type ComponentProps } from 'react'
import { Icon, type IconName } from './icons.tsx'

export interface ButtonProps extends Omit<ComponentProps<'button'>, 'title'> {
  label: string
  variant?: 'icon' | 'plain' | 'action' | 'primary' | 'danger' | 'send' | 'menu'
  icon?: IconName
  size?: number
  stroke?: number
  busy?: boolean
  hint?: string
  shortcut?: string
  unavailable?: string
}

export function Button({
  label,
  variant = 'icon',
  icon,
  size,
  stroke,
  busy,
  disabled,
  hint,
  shortcut,
  unavailable,
  children,
  className = '',
  ...props
}: ButtonProps) {
  const tip = unavailable ? label + '（' + unavailable + '）' : (hint ?? (children && !icon ? '' : label))
  return (
    <button
      type="button"
      aria-label={label}
      className={`button button-${variant} ${className}`}
      disabled={disabled || busy || !!unavailable}
      aria-busy={busy || undefined}
      aria-description={unavailable}
      data-tooltip={tip || undefined}
      data-shortcut={shortcut}
      {...props}
    >
      {busy ? (
        <span className="spinner" aria-hidden="true" />
      ) : (
        icon && <Icon name={icon} size={size ?? (variant === 'icon' ? 17 : 16)} stroke={stroke} />
      )}
      {children}
    </button>
  )
}

export function TextField({ className = '', ...props }: ComponentProps<'input'>) {
  return <input type="text" className={'text-field ' + className} {...props} />
}

export function ChoiceField(
  props: ComponentProps<'input'> & { type: 'checkbox' | 'radio'; checked: boolean },
) {
  return <input {...props} />
}

export function SearchField({ children, ...props }: Omit<ComponentProps<'input'>, 'type'>) {
  return (
    <label className="search-field">
      <Icon name="search" size={16} />
      <TextField type="search" {...props} />
      {children}
    </label>
  )
}

export function TextArea({ className = '', ...props }: ComponentProps<'textarea'>) {
  return <textarea rows={1} className={'text-field text-area ' + className} {...props} />
}

export function CopyButton({ label, text }: { label: string; text: () => string }) {
  const [state, setState] = useState<'copy' | 'check' | 'alert'>('copy')
  useEffect(() => {
    if (state === 'copy') return
    const timer = setTimeout(() => setState('copy'), 1800)
    return () => clearTimeout(timer)
  }, [state])
  return (
    <Button
      className="copy"
      label={state === 'copy' ? label : state === 'check' ? 'コピーしました' : 'コピーできませんでした'}
      icon={state}
      size={16}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text())
          setState('check')
        } catch {
          setState('alert')
        }
      }}
    />
  )
}

export function FileInput({
  field,
  select,
}: {
  field: React.RefObject<HTMLInputElement | null>
  select: (files: File[]) => void
}) {
  return (
    <input
      type="file"
      hidden
      multiple
      ref={field}
      onChange={(event) => {
        const files = Array.from(event.currentTarget.files ?? [])
        event.currentTarget.value = ''
        if (files.length) select(files)
      }}
    />
  )
}
