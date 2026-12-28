import { Button } from './shared/controls.tsx'
import type { ThreadState } from './thread-state.ts'

export interface Handling {
  state: ThreadState
  markHandled: (id: number | null) => void
}

export function HandleButton({
  id,
  state,
  markHandled,
  compact,
}: Handling & { id: number; compact?: boolean }) {
  if (state !== 'attention' && state !== 'failed' && state !== 'handled') return null
  const handled = state === 'handled'
  const label = handled ? '片付けたのを戻す' : '片付ける'
  return (
    <Button
      label={label}
      icon={handled ? 'undo' : 'check'}
      size={15}
      stroke={2.4}
      variant="action"
      hint={handled ? label : '対応済みにする'}
      onClick={() => markHandled(handled ? null : id)}
    >
      {!compact && label}
    </Button>
  )
}
