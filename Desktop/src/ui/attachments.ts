import { fileName, type Attachment, type AttachmentWrite } from '../settings.ts'

type Write = (write: AttachmentWrite) => Promise<string>

export function discard(file: Attachment, write = window.thread.attachment) {
  if (file.type === 'file') void write?.({ op: 'discard', key: file.data }).catch(() => {})
}

export async function readAttachments(files: File[], existing: Attachment[], write?: Write) {
  const added: Attachment[] = []
  try {
    for (const file of files) {
      const { name, type } = file
      if (!fileName(name)) throw new Error('ファイル名を確認してください。')
      // Pi can take these images inline. All other formats can travel as files.
      if (
        file.size &&
        (type === 'image/png' || type === 'image/jpeg' || type === 'image/gif' || type === 'image/webp')
      ) {
        added.push({ name, type, data: encode(new Uint8Array(await file.arrayBuffer())) })
        continue
      }
      const text = await inlineText(file)
      if (text !== undefined) {
        added.push({ name, type: 'text', data: text })
        continue
      }
      if (!write) throw new Error('添付の保存先を利用できません。')
      const key = await write({ op: 'start', name })
      added.push({ name, type: 'file', data: key })
      for await (const bytes of file.stream()) await write({ op: 'append', key, bytes })
    }
    return existing.concat(added)
  } catch (error) {
    for (const file of added) if (write) discard(file, write)
    throw error
  }
}

async function inlineText(file: File) {
  if (file.type === 'application/pdf' || file.type === 'application/octet-stream') return
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let text = ''
  try {
    for await (const bytes of file.stream()) {
      const part = decoder.decode(bytes, { stream: true })
      if (part.includes('\0')) return
      text += part
      if (text.startsWith('%PDF-')) return
    }
    return text + decoder.decode()
  } catch (e) {
    if (!(e instanceof TypeError)) throw e
  }
}
function encode(bytes: Uint8Array) {
  const chunks: string[] = []
  for (let i = 0; i < bytes.byteLength; i += 32768)
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + 32768)))
  return btoa(chunks.join(''))
}
