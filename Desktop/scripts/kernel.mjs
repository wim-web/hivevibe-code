import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const cwd = resolve(import.meta.dirname, '../kernel')
const output = resolve(cwd, '../dist/turn.wasm')
const args = ['--edition=2021', 'turn.rs']
const options = { cwd, stdio: 'inherit' }

const sources = readdirSync(cwd, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.rs'))
  .map((entry) => join(entry.parentPath, entry.name))
  .sort()
const hash = createHash('sha256')
for (const file of [...sources, join(cwd, 'rust-toolchain.toml'), import.meta.filename]) {
  const content = readFileSync(file)
  hash
    .update(relative(cwd, file))
    .update('\0')
    .update(String(content.byteLength))
    .update('\0')
    .update(content)
}
const key = hash.digest('hex')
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
