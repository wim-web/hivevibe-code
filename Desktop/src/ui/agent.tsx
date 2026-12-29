import type { ThreadView } from './thread-state.ts'
import { AgentIcon, Icon } from './shared/icons.tsx'
import { Popover } from './shared/floating.tsx'
import { useContext } from 'react'
import { ModelSource, modelMark } from './model-picker.tsx'
import { accountName, providerKind, providerName } from '../providers.ts'

export function ThreadFace({ thread }: { thread: ThreadView }) {
  return (
    <span className={'face ' + thread.state} aria-hidden="true">
      <AgentIcon model={modelMark(thread.provider, thread.model)} />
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
  provider,
  ring = false,
  running = false,
}: {
  model: string | null
  provider?: string
  ring?: boolean
  running?: boolean
}) {
  const source = useContext(ModelSource)
  const id = provider ?? (model ? undefined : source?.catalog?.current?.provider)
  const kind = providerKind(id)
  const info = source?.list?.entries.find((e) => e.id === id)
  const label = info ? accountName(info) : id ? providerName(id) : model ? 'Pi' : 'モデル'
  const title = kind === 'pi' ? 'Pi の情報' : label + ' の情報'
  const modelId = model ?? (provider ? null : source?.catalog?.current?.id)
  const picked = info?.models.find((m) => m.id === modelId)?.name ?? modelId
  const mark = modelMark(id, model)
  return (
    <Popover
      label={title}
      trigger={{
        label: title,
        hint: picked ? label + ' · ' + picked : label,
        variant: ring ? 'plain' : 'icon',
        className: ring ? 'ring' + (running ? ' running' : '') : 'agent',
        children: (
          <>
            {ring && (
              <svg className="ring-outline" viewBox="0 0 26 26" aria-hidden="true">
                <circle cx="13" cy="13" r="11" />
              </svg>
            )}
            <AgentIcon model={mark} size={ring ? 14 : 16} />
          </>
        ),
      }}
    >
      {() => (
        <div className="model-info">
          <b>
            <AgentIcon model={mark} size={17} />
            {label}
          </b>
          <span>{picked ?? 'モデルの設定を確認してください'}</span>
        </div>
      )}
    </Popover>
  )
}
