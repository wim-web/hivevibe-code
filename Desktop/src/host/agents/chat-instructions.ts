export const chatInstructions =
  'Use Markdown for ordinary replies when it helps the user read the answer. ' +
  'Put shell commands in fenced code blocks tagged `sh`, without a leading shell prompt.'

export function withChatInstructions(own?: unknown) {
  return typeof own === 'string' && own ? `${own}\n\n${chatInstructions}` : chatInstructions
}
