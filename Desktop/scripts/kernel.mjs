import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const cwd = resolve(import.meta.dirname, '../kernel')
const output = resolve(cwd, '../dist/turn.wasm')
const args = ['--edition=2021', 'turn.rs']
const options = { cwd, stdio: 'inherit' }

const key = createHash('sha256')
  .update(readFileSync(join(cwd, 'turn.rs')))
  .update(readFileSync(join(cwd, 'rust-toolchain.toml')))
  .update(readFileSync(import.meta.filename))
  .digest('hex')
const stamp = output + '.stamp'
if (!existsSync(output) || !existsSync(stamp) || readFileSync(stamp, 'utf8') !== key) {
  mkdirSync(resolve(cwd, '../dist'), { recursive: true })
  const temp = output + '.' + process.pid
  execFileSync(
    'rustc',
    [
      '--target=wasm32-unknown-unknown',
      '--crate-type=cdylib',
      '-Copt-level=s',
      '-Cstrip=symbols',
      ...args,
      '-o',
      temp,
    ],
    options,
  )
  renameSync(temp, output)
  writeFileSync(stamp, key)
}

if (process.argv.includes('--verify')) {
  const { verus } = await import('./verus.mjs')
  execFileSync(verus(), ['--crate-type=lib', ...args], options)
}
