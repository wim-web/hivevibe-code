// Adapter for the standalone settings mock. Use the desktop controls with in-memory data.
import { useState } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import type { Selection } from '../settings.ts'
import { PhoneContext } from '../ui/device.ts'
import { ModelPicker, type ModelPickerProps } from '../ui/model-picker.tsx'
import { SearchField } from '../ui/shared/controls.tsx'
import { Tooltips } from '../ui/shared/floating.tsx'
import { Select, type SelectOption } from '../ui/shared/select.tsx'

const compact = () => matchMedia('(max-width: 540px)').matches

export function mountSettingsSearch(host: HTMLElement) {
  const root = createRoot(host)
  flushSync(() => {
    root.render(
      <SearchField id="query" aria-label="設定を検索" placeholder="設定を検索" autoComplete="off" spellCheck={false}>
        <kbd>⌘F</kbd>
      </SearchField>,
    )
  })
}

class PreviewSelect extends HTMLElement {
  private root?: Root
  connectedCallback() {
    const options: SelectOption[] = JSON.parse(this.dataset.options!)
    this.root = createRoot(this)
    this.root.render(
      <PhoneContext.Provider value={compact()}>
        <Select
          label={this.dataset.label!}
          value={this.dataset.value!}
          options={options}
          searchPlaceholder={this.dataset.search}
          onChange={(value) => {
            this.dispatchEvent(new CustomEvent('selection', { bubbles: true, detail: value }))
          }}
        />
      </PhoneContext.Provider>,
    )
  }
  disconnectedCallback() {
    this.root?.unmount()
  }
}
customElements.define('hvc-select', PreviewSelect)

function PreviewModelPicker(props: ModelPickerProps) {
  const [current, setCurrent] = useState<Selection | undefined>(props.current)
  const phone = compact()
  return (
    <PhoneContext.Provider value={phone}>
      <div className={phone ? 'bottom-sheet' : ''}>
        <ModelPicker
          {...props}
          current={current}
          pick={(selection) => {
            setCurrent(selection)
            props.pick(selection)
          }}
        />
      </div>
      <Tooltips />
    </PhoneContext.Provider>
  )
}

export function mountModelPicker(host: HTMLElement, props: ModelPickerProps) {
  const root = createRoot(host)
  root.render(<PreviewModelPicker {...props} />)
  return () => root.unmount()
}
