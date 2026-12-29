import type { SendOptions } from '../settings.ts'
import type { History } from './history.ts'

interface SecureStorage {
  isEncryptionAvailable(): boolean
  encryptString(text: string): Buffer
  decryptString(encrypted: Buffer): string
}

const record = 'provider-credentials-v1'

export function providerVault(db: Pick<History, 'value' | 'setValue'>, crypto: SecureStorage) {
  const read = () => {
    const stored = db.value(record)
    if (stored === undefined) return new Map<string, string>()
    if (
      !Array.isArray(stored) ||
      stored.some((row) => !Array.isArray(row) || row.length !== 2 || row.some((v) => typeof v !== 'string'))
    )
      throw new Error('Invalid credential record')
    return new Map<string, string>(stored)
  }
  const decrypt = (encrypted: string) => {
    if (!crypto.isEncryptionAvailable()) throw new Error('Secure storage unavailable')
    return crypto.decryptString(Buffer.from(encrypted, 'base64'))
  }
  return {
    async get(id: string) {
      const encrypted = read().get(id)
      if (encrypted !== undefined) return decrypt(encrypted)
    },
    async set(id: string, value: string | null) {
      const next = read()
      if (value === null) next.delete(id)
      else {
        if (!crypto.isEncryptionAvailable()) throw new Error('Secure storage unavailable')
        next.set(id, crypto.encryptString(value).toString('base64'))
      }
      db.setValue(record, [...next])
    },
    safeInput(text: string, options?: SendOptions) {
      const values = [
        text,
        ...(options?.files ?? []).flatMap((f) => (f.type === 'text' ? [f.name, f.data] : [f.name])),
      ]
      try {
        for (const encrypted of read().values()) {
          let key: string
          try {
            key = decrypt(encrypted)
          } catch {
            continue
          }
          if (key && values.some((value) => value.includes(key))) return false
        }
        return true
      } catch {
        return false
      }
    },
  }
}
