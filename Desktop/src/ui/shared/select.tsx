import { useRef, useState, type KeyboardEvent } from 'react'
import { Button, SearchField } from './controls.tsx'
import { Popover } from './floating.tsx'
import { Icon } from './icons.tsx'

export interface SelectOption<T extends string = string> {
  value: T
  label: string
  shortLabel?: string
  description?: string
  disabled?: boolean
}

interface SelectProps<T extends string> {
  label: string
  value: T
  options: readonly SelectOption<T>[]
  onChange: (value: T) => void
  variant?: 'field' | 'plain'
  className?: string
  menuClassName?: string
  searchPlaceholder?: string
  disabled?: boolean
}

function Option<T extends string>({
  option,
  selected,
  onChoose,
}: {
  option: SelectOption<T>
  selected: boolean
  onChoose: () => void
}) {
  return (
    <Button
      label={option.label}
      aria-description={option.description}
      disabled={option.disabled}
      role="menuitemradio"
      aria-checked={selected}
      variant="menu"
      onClick={onChoose}
    >
      <span>
        {option.label}
        {option.description && <small>{option.description}</small>}
      </span>
      {selected && <Icon name="check" />}
    </Button>
  )
}

function SelectOptions<T extends string>({
  label,
  value,
  options,
  onChange,
  menuClassName,
  searchPlaceholder,
  close,
}: Pick<
  SelectProps<T>,
  'label' | 'value' | 'options' | 'onChange' | 'menuClassName' | 'searchPlaceholder'
> & {
  close: () => void
}) {
  const [query, setQuery] = useState('')
  const search = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const term = query.trim().normalize('NFKC').toLowerCase()
  const matches = term
    ? options.filter((option) =>
        [option.label, option.description].some((value) =>
          value?.normalize('NFKC').toLowerCase().includes(term),
        ),
      )
    : options

  function choose(next: T) {
    close()
    if (next !== value) onChange(next)
  }

  function searchKeys(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
      event.stopPropagation()
      return
    }
    if (event.key === 'Escape' && (query || event.repeat)) {
      event.preventDefault()
      event.stopPropagation()
      setQuery('')
      search.current?.focus()
      return
    }
    if (event.target !== search.current || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey)
      return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const buttons = list.current?.querySelectorAll<HTMLButtonElement>('button:enabled')
      if (buttons) buttons[event.key === 'ArrowDown' ? 0 : buttons.length - 1]?.focus()
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const first = matches.find((option) => !option.disabled)
      if (first) choose(first.value)
    }
  }

  return (
    <div
      className={searchPlaceholder ? 'select-searchable' : undefined}
      onKeyDown={searchPlaceholder ? searchKeys : undefined}
    >
      {searchPlaceholder && (
        <SearchField
          ref={search}
          aria-label={searchPlaceholder}
          placeholder={searchPlaceholder}
          autoComplete="off"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      )}
      {matches.length ? (
        <div
          className={'select-options ' + (menuClassName ?? '')}
          ref={list}
          role={searchPlaceholder ? 'menu' : undefined}
          aria-label={searchPlaceholder ? label : undefined}
        >
          {matches.map((option) => (
            <Option
              key={option.value}
              option={option}
              selected={option.value === value}
              onChoose={() => choose(option.value)}
            />
          ))}
        </div>
      ) : (
        <div className="select-empty" role="status">
          一致する項目がありません。
        </div>
      )}
    </div>
  )
}

export function Select<T extends string>({
  label,
  value,
  options,
  onChange,
  variant = 'field',
  className = '',
  menuClassName,
  searchPlaceholder,
  disabled = false,
}: SelectProps<T>) {
  const selected = options.find((option) => option.value === value)
  const text = selected?.shortLabel ?? selected?.label ?? (value || '未選択')
  return (
    <Popover
      end
      menu={!searchPlaceholder}
      label={label}
      trigger={{
        variant: 'plain',
        className: 'select-trigger select-' + variant + ' ' + className,
        label: label + '　' + text,
        disabled: disabled || !options.some((option) => !option.disabled),
        children: (
          <>
            <span className="ellipsis">{text}</span>
            <Icon name="chevron" size={12} />
          </>
        ),
      }}
    >
      {(close) => (
        <SelectOptions
          label={label}
          value={value}
          options={options}
          onChange={onChange}
          menuClassName={menuClassName}
          searchPlaceholder={searchPlaceholder}
          close={close}
        />
      )}
    </Popover>
  )
}
