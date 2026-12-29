#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const write = (message) => process.stdout.write(JSON.stringify(message) + '\n')
const record = (value) => appendFileSync(process.env.CLAUDE_TEST_LOG, JSON.stringify(value) + '\n')
const args = process.argv.slice(2)
record({
  args,
  config: process.env.CLAUDE_CONFIG_DIR,
  accountEndpoint: process.env.ANTHROPIC_BASE_URL,
  unrelated: 'UNRELATED_CONFIG_VALUE' in process.env,
  leaked: ['ANTHROPIC_API_KEY', 'ANTHROPIC_NEW_KEY', 'CLAUDE_SECURESTORAGE_CONFIG_DIR'].filter(
    (key) => key in process.env,
  ),
})
let prompt
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line)
  if (frame.type === 'control_request') {
    record({ control: frame.request.subtype, request: frame.request })
    write({
      type: 'control_response',
      response: { subtype: 'success', request_id: frame.request_id, response: {} },
    })
  } else if (frame.type === 'user') {
    prompt = frame
    record({ prompt: frame.message.content })
    if (frame.message.content === 'wait') {
      write({
        type: 'assistant',
        message: {
          id: 'msg-wait',
          content: [{ type: 'tool_use', id: 'read-id', name: 'Read', input: { file_path: 'example.txt' } }],
        },
      })
      continue
    }
    write({
      type: 'assistant',
      message: {
        id: 'msg-tool',
        content: [
          { type: 'text', text: 'Inspecting the request.' },
          {
            type: 'tool_use',
            id: 'write-id',
            name: 'Write',
            input: { file_path: 'work.txt', content: 'work' },
          },
        ],
      },
    })
    write({
      type: 'control_request',
      request_id: 'approve',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Write',
        tool_use_id: 'write-id',
        input: { file_path: 'work.txt', content: 'work' },
      },
    })
  } else if (frame.type === 'control_response' && frame.response.request_id === 'approve') {
    const decision = frame.response.response?.behavior
    record({ decision })
    write({
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'write-id',
            is_error: decision !== 'allow',
            content: 'tool result',
          },
        ],
      },
    })
    write({
      type: 'assistant',
      message: { id: 'msg-final', content: [{ type: 'text', text: '{"done":true}' }] },
    })
    write({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: '{"done":true}',
      user_message_uuids: [prompt.uuid],
    })
  }
}
