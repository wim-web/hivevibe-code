import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { DelegationCommand, DelegationView } from '../src/delegation.ts'
import type { QuestionValues, Turn } from '../src/thread.ts'
import { Composer } from '../src/ui/composer.tsx'
import { PhoneContext, useDevice } from '../src/ui/device.ts'
import { Transcript } from '../src/ui/transcript.tsx'

type Destination = { id: string; turnId?: number }

export interface DelegationFixture {
  initial: DelegationView
  threads: Record<string, Turn[]>
  commands: DelegationCommand[]
  opened: Destination[]
  sent: { threadId: string; text: string }[]
  answers?: { threadId: string; turnId: number; requestId: string; values: QuestionValues }[]
  navigate?: (id: string) => void
  replace?: (view: DelegationView) => void
}

declare global {
  interface Window {
    delegationFixture: DelegationFixture
  }
}

function Fixture() {
  const bridge = window.delegationFixture
  const phone = useDevice()
  const [destination, setDestination] = useState<Destination>({ id: 'origin' })
  const [view, setView] = useState(bridge.initial)
  const [draft, setDraft] = useState('')
  const input = useRef<HTMLTextAreaElement>(null)
  const turns = bridge.threads[destination.id] ?? []
  const position = useMemo(() => ({ top: null }), [destination.id])
  useLayoutEffect(() => {
    bridge.navigate = (id) => setDestination({ id })
    bridge.replace = setView
  }, [bridge])
  useLayoutEffect(() => {
    if (destination.turnId === undefined) return
    const target = document.getElementById('turn-' + destination.turnId)
    target?.scrollIntoView({ block: 'center' })
    target?.focus({ preventScroll: true })
  }, [destination])
  function open(id: string, turnId?: number) {
    bridge.opened.push({ id, turnId })
    setDestination({ id, turnId })
  }
  return (
    <PhoneContext.Provider value={phone}>
      <header />
      <div id="thread">
        <Transcript
          key={destination.id}
          turns={turns}
          position={position}
          open={open}
          answer={async (turnId, requestId, values) => {
            bridge.answers?.push({ threadId: destination.id, turnId, requestId, values })
            return { ok: true }
          }}
          retry={() => {}}
          pending={false}
          delegation={{ view, threadId: destination.id, command: (action) => bridge.commands.push(action) }}
        />
        <Composer
          input={input}
          draft={draft}
          edit={setDraft}
          send={() => {
            bridge.sent.push({ threadId: destination.id, text: draft })
            setDraft('')
          }}
          pending={false}
          placeholder="相談を続ける"
          model={null}
          error=""
          options={{ files: [], permission: 'ask' }}
          update={() => {}}
          report={() => {}}
        />
      </div>
    </PhoneContext.Provider>
  )
}

window.thread = {} as typeof window.thread
window.lifecycle = {} as typeof window.lifecycle
createRoot(document.getElementById('root')!).render(<Fixture />)
