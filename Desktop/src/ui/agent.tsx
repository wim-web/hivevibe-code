import type { ThreadView } from './thread-state.ts'
import { AgentIcon, Icon } from './shared/icons.tsx'
import { Popover } from './shared/floating.tsx'

export function ThreadFace({ thread }: { thread: ThreadView }) {
  return (
    <span className={'face ' + thread.state} aria-hidden="true">
      <AgentIcon model={thread.model} />
      {(thread.state === 'handled' || thread.state === 'later') && (
        <i>
          <Icon name={thread.state === 'later' ? 'clock' : 'check'} stroke={3} size={9} />
        </i>
      )}
    </span>
  )
}

export function AgentButton({
  model,
  ring = false,
  running = false,
}: {
  model: string | null
  ring?: boolean
  running?: boolean
}) {
  return (
    <Popover
      label="Pi の情報"
      trigger={{
        label: 'Pi の情報',
        hint: model ? `Pi · ${model}` : 'Pi',
        variant: ring ? 'plain' : 'icon',
        className: ring ? 'ring' + (running ? ' running' : '') : 'agent',
        children: (
          <>
            {ring && (
              <svg className="ring-outline" viewBox="0 0 26 26" aria-hidden="true">
                <circle cx="13" cy="13" r="11" />
              </svg>
            )}
            <AgentIcon model={model} size={ring ? 14 : 16} />
          </>
        ),
      }}
    >
      {() => (
        <div className="model-info">
          <b>
            <AgentIcon model={model} size={17} />
            Pi
          </b>
          <span>{model ?? 'Piで設定したモデルを使います'}</span>
        </div>
      )}
    </Popover>
  )
}
