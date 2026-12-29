import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const log = (data: unknown) => appendFileSync(process.env.CODEX_TEST_LOG!, JSON.stringify(data) + '\n')
const send = (data: unknown) => process.stdout.write(JSON.stringify(data) + '\n')
const requests = new Map<number, (result: unknown) => void>()
let next = 10_000
let turnNumber = 0
async function ask(method: string, params: unknown) {
  const id = next++
  send({ id, method, params })
  return new Promise((resolve) => requests.set(id, resolve))
}

log({ args: process.argv.slice(2), pid: process.pid })
createInterface({ input: process.stdin }).on('line', async (line) => {
  const message = JSON.parse(line)
  log(message)
  const { id, method, params } = message
  if (!method) return requests.get(id)?.(message.result)
  if (method === process.env.CODEX_TEST_HANG) return
  const reply = (result: unknown) => send({ id, result })
  switch (method) {
    case 'initialize':
      return reply({ userAgent: 'codex fixture' })
    case 'initialized':
      return
    case 'config/read':
      if (process.env.CODEX_TEST_UNREADABLE)
        return send({ id, error: { code: -32603, message: 'unavailable' } })
      return reply({
        config: { developer_instructions: 'User config.', mcp_servers: { editor: { command: 'unused' } } },
      })
    case 'configRequirements/read':
      return reply({ requirements: null })
    case 'model/list':
      return reply({ data: [{ id: 'gpt-test', model: 'gpt-test' }] })
    case 'thread/start':
      return reply({
        thread: { id: 'new-session' },
        isolatedDynamicTools: process.env.CODEX_TEST_OLD_SERVER ? undefined : params.isolatedDynamicTools,
      })
    case 'thread/resume':
      return reply({ thread: { id: params.threadId } })
    case 'turn/interrupt':
      reply({})
      return send({
        method: 'turn/completed',
        params: { ...params, turn: { id: params.turnId, status: 'interrupted' } },
      })
    case 'turn/start': {
      const turnId = 'turn-' + ++turnNumber
      if (process.env.CODEX_TEST_ANNOUNCE_ONLY) {
        return send({
          method: 'turn/started',
          params: { threadId: params.threadId, turn: { id: turnId, status: 'inProgress' } },
        })
      }
      reply({ turn: { id: turnId, status: 'inProgress' } })
      if (process.env.CODEX_TEST_WAIT_FIRST && turnNumber === 1) return
      const at = { threadId: params.threadId, turnId }
      const item = (type: string, details: object) =>
        send({ method: 'item/completed', params: { ...at, item: { type, ...details } } })
      item('agentMessage', { id: 'progress', phase: 'commentary', text: 'Working.' })
      const command = await ask('item/commandExecution/requestApproval', {
        ...at,
        command: 'build',
        cwd: params.cwd,
      })
      const edit = await ask('item/fileChange/requestApproval', at)
      const permissions = await ask('item/permissions/requestApproval', {
        ...at,
        permissions: { network: { enabled: true } },
      })
      const app = await ask('mcpServer/elicitation/request', {
        ...at,
        serverName: 'research-service',
        message: 'Allow access?',
      })
      const questions = await ask('item/tool/requestUserInput', {
        ...at,
        questions: [{ id: 'q1', question: 'Continue?' }],
      })
      item('fileChange', {
        id: 'edit1',
        status: 'completed',
        changes: [{ path: 'a.ts', kind: { type: 'update', move_path: 'b.ts' } }],
      })
      item('fileChange', { id: 'failed', status: 'failed', changes: [{ path: 'no.ts' }] })
      item('agentMessage', {
        id: 'final',
        phase: 'final_answer',
        text: JSON.stringify({ command, edit, permissions, app, questions }),
      })
      return send({
        method: 'turn/completed',
        params: { ...at, turn: { id: turnId, status: 'completed' } },
      })
    }
    default:
      return reply({ data: [] })
  }
})
