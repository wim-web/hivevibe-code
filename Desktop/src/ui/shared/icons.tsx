const paths = {
  file: 'M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7ZM9 14h6M12 11v6',
  list: 'M8 5h13M8 12h13M8 19h13M3 5h.1M3 12h.1M3 19h.1',
  compose:
    'M13 5H5a2 2 0 0 0-2 2v12c0 1.1.9 2 2 2h12a2 2 0 0 0 2-2v-8M17 3a2.4 2.4 0 0 1 3.4 3.4l-9.3 9.3L7 17l1.2-4.1Z',
  zap: 'M13 2 3 14h8l-1 8 11-13h-8z',
  history: 'M3 12a9 9 0 1 1 2.7 6.4M3 4v8h7M12 7v5l3 2',
  star: 'M12 2l3.09 6.26L22 9.27l-5 4.87L18.18 21 12 17.75 5.82 21 7 14.14 2 9.27l6.91-1.01Z',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2',
  hex: 'M21 16V8a2 2 0 0 0-1-1.7l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.7l7 4a2 2 0 0 0 2 0l7-4a2 2 0 0 0 1-1.7Z',
  me: 'M16.5 8a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0M20 21a8 8 0 0 0-16 0',
  search: 'M18 11a7 7 0 1 1-14 0 7 7 0 1 1 14 0M21 21l-4.3-4.3',
  send: 'm5 12 7-7 7 7M12 19V5',
  stop: 'M7 7h10v10H7Z',
  retry: 'M3 12a9 9 0 1 0 9-9 9.7 9.7 0 0 0-6.7 2.7L3 8M3 3v5h5',
  copy: 'M8 10a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2zM4 16a2 2 0 0 1-1-2V5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 1',
  check: 'M20 6 9 17l-5-5',
  down: 'M12 5v14M5 12l7 7 7-7',
  alert: 'M12 3 2 20h20ZM12 10v4M12 17h.01',
  plus: 'M5 12h14M12 5v14',
  close: 'M18 6 6 18M6 6l12 12',
  mic: 'M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3ZM19 10v2a7 7 0 0 1-14 0v-2M12 19v3',
  terminal: 'm4 17 6-5-6-5M12 19h8',
  windows: 'M4 4h6.500v6.500H4zM13.500 4H20v6.500h-6.500zM4 13.500h6.500V20H4zM13.500 13.500H20V20h-6.500z',
  code: 'm8 7-5 5 5 5M16 7l5 5-5 5',
  folder: 'M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z',
  chat: 'M7.9 20A9 9 0 1 0 4 16.1L2 22Z',
  chevron: 'm9 5 7 7-7 7',
  undo: 'M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11',
  trash: 'M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
  quote: 'M4 7h6v6H4zM10 13q0 4-5 6M14 7h6v6h-6zM20 13q0 4-5 6',
}
export type IconName = keyof typeof paths
export function Icon({ name, size = 16, stroke = 1.9 }: { name: IconName; size?: number; stroke?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={name === 'stop' || name === 'zap' ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth={stroke}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  )
}

export function ProjectIcon() {
  return (
    <span className="project-icon">
      <svg viewBox="0 0 26 28" aria-hidden="true">
        <path
          d="M11.3 1.6a3.4 3.4 0 0 1 3.4 0l7.6 4.4A3.4 3.4 0 0 1 24 9v10a3.4 3.4 0 0 1-1.7 3l-7.6 4.4a3.4 3.4 0 0 1-3.4 0L3.7 22A3.4 3.4 0 0 1 2 19V9a3.4 3.4 0 0 1 1.7-3Z"
          strokeWidth="1.3"
        />
      </svg>
      <Icon name="folder" size={12} stroke={2.2} />
    </span>
  )
}

export function AgentIcon({ model, size = 14 }: { model?: string | null; size?: number }) {
  const claude = /claude|anthropic/i.test(model ?? '')
  const codex = /codex|openai|^gpt-/i.test(model ?? '')
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={claude ? 'var(--claude)' : 'currentColor'}
      aria-hidden="true"
    >
      {claude ? (
        Array.from({ length: 12 }, (_, index) => (
          <path key={index} d="m11 12-1-11 2.3-.6L13 12z" transform={`rotate(${index * 30} 12 12)`} />
        ))
      ) : codex ? (
        Array.from({ length: 6 }, (_, index) => (
          <path
            key={index}
            stroke="currentColor"
            fill="none"
            strokeWidth="1.65"
            transform={`rotate(${index * 60} 12 12)`}
            d="M9 13.7V7.1l5.9-3.4a5 5 0 0 1 7 5.6"
          />
        ))
      ) : (
        <path d="M2 5h20v4h-3v10h-4V9H9v10H5V9H2Z" />
      )}
    </svg>
  )
}
