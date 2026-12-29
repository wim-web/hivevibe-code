import { Button } from './shared/controls.tsx'
import type { ThreadState } from './thread-state.ts'

export function HandleButton({
  id,
  state,
  markHandled,
}: {
  id: number
  state: ThreadState
  markHandled: (id: number | null) => void
}) {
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
    />
  )
}
