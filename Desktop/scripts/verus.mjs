import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'

const version = '0.2026.12.20.7c69201'
const releases = {
  'arm64-macos': '2b4d17369c8e8e19d20455cda8ac057685c0f0735483ea964f99f4c7ba56627c',
  'x86-macos': '0b9bceedafd35b5965216d9f4fa5e488e4e2fa2c9048e2c5293add2d9e68843a',
}

export function verus() {
  if (process.env.VERUS) return resolve(process.env.VERUS)
  if (process.platform !== 'darwin') return 'verus'
  const target = (process.arch === 'x64' ? 'x86' : process.arch) + '-macos'
  const sha256 = releases[target]
  if (!sha256) throw new Error('Set VERUS to the path to the Verus executable.')
  const dest = resolve(import.meta.dirname, '../../.build/verus', version)
  const binary = join(dest, 'verus-' + target, 'verus')
  if (!existsSync(binary)) {
    mkdirSync(dest, { recursive: true })
    const tmp = mkdtempSync(join(dest, 'download-'))
    try {
      const zip = join(tmp, 'verus.zip')
      const url = `https://github.com/verus-lang/verus/releases/download/release/${version}/verus-${version}-${target}.zip`
      execFileSync('curl', [
        '--fail',
        '--location',
        '--silent',
        '--show-error',
        '--retry',
        '2',
        url,
        '-o',
        zip,
      ])
      if (createHash('sha256').update(readFileSync(zip)).digest('hex') !== sha256) {
        throw new Error('Invalid Verus archive checksum')
      }
      execFileSync('unzip', ['-q', zip, '-d', tmp])
      renameSync(join(tmp, 'verus-' + target), join(dest, 'verus-' + target))
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
  return binary
}
