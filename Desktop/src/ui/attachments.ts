import { MAX_BYTES, MAX_FILES, validOptions, type Attachment } from '../settings.ts'
export async function readAttachments(files: File[], existing: Attachment[]) {
  if (existing.length + files.length > MAX_FILES || files.reduce((n, f) => n + f.size, 0) > MAX_BYTES)
    throw new Error('合計8件・8MB以内で添付してください。')
  const result = existing.slice()
  for (const file of files) {
    const bytes = new Uint8Array(await file.arrayBuffer())
    if (!bytes.length) throw new Error('空のファイルは添付できません。')
    const name = file.name
    const type = file.type
    if (type === 'image/png' || type === 'image/jpeg' || type === 'image/gif' || type === 'image/webp') {
      result.push({ name, type, data: encode(bytes) })
    } else {
      try {
        const data = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
        if (data.includes('\0') || data.startsWith('%PDF-')) throw new Error()
        result.push({ name, type: 'text', data })
      } catch {
        throw new Error('UTF-8のテキストか、PNG・JPEG・GIF・WebPを選んでください。')
      }
    }
  }
  if (!validOptions({ files: result, permission: 'chat' }))
    throw new Error('ファイル名と合計サイズ（8MB以内）を確認してください。')
  return result
}

function encode(bytes: Uint8Array) {
  const chunks: string[] = []
  for (let i = 0; i < bytes.byteLength; i += 32768)
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + 32768)))
  return btoa(chunks.join(''))
}
