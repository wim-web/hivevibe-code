import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test, type TestContext } from 'node:test'
import { attachmentPath, attachmentStore } from '../src/host/attachments.ts'
import { readAttachments } from '../src/ui/attachments.ts'
import { validOptions, type SendOptions } from '../src/settings.ts'

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hvc-attachments-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, ...attachmentStore(root) }
}

test('multiple selections accept more than eight files and more than 8 MiB without a type filter', async (t) => {
  const { root, write, send, reset } = fixture(t)
  const bytes = Buffer.alloc(8 * 1024 * 1024 + 17, 0xcc)
  const first = await readAttachments(
    Array.from({ length: 9 }, (_, i) => new File(['文'], i + '.md')),
    [],
    write,
  )
  const files = await readAttachments(
    [
      new File([bytes], 'archive.data', { type: 'application/octet-stream' }),
      new File(['%PDF-1.5'], 'doc.pdf'),
      new File([], 'empty'),
      new File([Uint8Array.of(255, 254, 1, 0)], 'utf16.txt'),
      new File(['abc'], 'img.png', { type: 'image/png' }),
      new File(['x'.repeat(bytes.length)], 'large.txt'),
    ],
    first,
    write,
  )
  const options: SendOptions = { permission: 'ask', files }
  assert.equal(files.length, 15)
  assert.ok(validOptions(options))
  assert.equal(files[13]!.data, 'YWJj')
  assert.equal(files[14]!.data.length, bytes.length)
  assert.equal(send(options, () => ({ ok: false, error: 'stale' })).ok, false)
  assert.equal(existsSync(attachmentPath(root, files[9]!)), false)
  assert.equal(send(options, () => ({ ok: true })).ok, true)
  reset()
  assert.equal(send(options, () => ({ ok: true })).ok, true)
  assert.deepEqual(readFileSync(attachmentPath(root, files[9]!)), bytes)
  assert.equal(readFileSync(attachmentPath(root, files[10]!), 'utf8'), '%PDF-1.5')
  assert.equal(files[11]!.data, '')
  assert.deepEqual(readFileSync(attachmentPath(root, files[12]!)), Buffer.from([255, 254, 1, 0]))
  await assert.rejects(write({ op: 'discard', key: files[9]!.data }))
})

test('only staged keys can be written or discarded, and filenames cannot escape their folder', async (t) => {
  const { root, write, reset } = fixture(t)
  const key = await write({ op: 'start', name: 'x' })
  const file = { type: 'file', name: 'x', data: key } as const
  const options: SendOptions = { permission: 'ask', files: [file] }
  for (const bad of ['../x', '/x', '..', '.', 'a\0b']) {
    await assert.rejects(write({ op: 'start', name: bad }))
    assert.ok(!validOptions({ ...options, files: [{ ...file, name: bad }] }))
    assert.throws(() => attachmentPath(root, { ...file, data: bad }))
  }
  await write({ op: 'discard', key })
  await assert.rejects(write({ op: 'append', key, bytes: new Uint8Array() }))
  const next = await write({ op: 'start', name: 'x' })
  reset()
  await assert.rejects(write({ op: 'append', key: next, bytes: new Uint8Array() }))
})
