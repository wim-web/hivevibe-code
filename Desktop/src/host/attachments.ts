import { randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { appendFile, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  fileKey,
  fileName,
  validOptions,
  type Attachment,
  type AttachmentWrite,
  type SendOptions,
} from '../settings.ts'
import type { CommandResult } from '../thread.ts'

export function attachmentPath(root: string, file: Attachment) {
  if (file.type !== 'file' || !fileKey(file.data) || !fileName(file.name)) throw new Error('Invalid file')
  return join(root, 'attachments', file.data, file.name)
}

// Only keys issued in this renderer session are writable. Sent files are
// immutable to the upload API and remain accessible when retrying a turn.
export function attachmentStore(root: string) {
  const base = join(root, 'attachments')
  const staging = join(base, '.drafts')
  const drafts = new Map<string, string>()
  function reset() {
    drafts.clear()
    rmSync(staging, { recursive: true, force: true })
    mkdirSync(staging, { recursive: true, mode: 0o700 })
  }
  reset()
  async function write(request: AttachmentWrite) {
    if (request.op === 'start' && fileName(request.name)) {
      const key = randomUUID()
      const folder = join(staging, key)
      await mkdir(folder, { mode: 0o700 })
      await writeFile(join(folder, request.name), '', { flag: 'wx', mode: 0o600 })
      drafts.set(key, request.name)
      return key
    }
    if (request.op === 'append' || request.op === 'discard') {
      const name = drafts.get(request.key)
      if (name) {
        const folder = join(staging, request.key)
        if (request.op === 'discard') {
          drafts.delete(request.key)
          await rm(folder, { recursive: true, force: true })
        } else {
          if (!(request.bytes instanceof Uint8Array)) throw new Error('Invalid attachment bytes')
          await appendFile(join(folder, name), request.bytes)
        }
        return request.key
      }
    }
    throw new Error('Unknown attachment')
  }
  function send(options: SendOptions | undefined, submit: () => CommandResult): CommandResult {
    if (!options || !validOptions(options)) return submit()
    const moved = new Set<string>()
    let accepted = false
    try {
      for (const file of options.files) {
        if (file.type !== 'file') continue
        const key = file.data
        if (drafts.has(key) && !moved.has(key)) {
          renameSync(join(staging, key), join(base, key))
          moved.add(key)
        }
        if (!statSync(attachmentPath(root, file)).isFile()) throw new Error('Missing file')
      }
      const result = submit()
      accepted = result.ok
      return result
    } catch {
      return { ok: false, error: '添付を保存できませんでした。ファイルを選び直してください。' }
    } finally {
      for (const key of moved) {
        if (accepted) drafts.delete(key)
        else renameSync(join(base, key), join(staging, key))
      }
    }
  }
  return { reset, write, send }
}
