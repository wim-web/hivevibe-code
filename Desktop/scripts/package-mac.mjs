import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { packager } from '@electron/packager'
import { Resvg } from '@resvg/resvg-js'

if (process.platform !== 'darwin') throw new Error('This preview requires macOS.')
process.chdir(resolve(import.meta.dirname, '..'))
const { name, productName, version, devDependencies } = JSON.parse(readFileSync('package.json', 'utf8'))
const staging = mkdtempSync(join(tmpdir(), 'hvc-thread-preview-'))

function makeIcon() {
  const iconset = join(staging, 'HiveVibe.iconset')
  const icon = join(staging, 'HiveVibe.icns')
  mkdirSync(iconset)
  const bee = readFileSync('src/ui/bee.svg', 'utf8')
  const source = bee
    .replace(
      '<g ',
      '<rect x="2" y="2" width="44" height="44" rx="10" fill="#faf8f1"/><g transform="translate(5 5) scale(.8)"><g ',
    )
    .replace('</svg>', '</g></svg>')
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const png = new Resvg(source, { fitTo: { mode: 'width', value: size * scale } }).render().asPng()
      writeFileSync(join(iconset, `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`), png)
    }
  }
  execFileSync('iconutil', ['--convert', 'icns', '-o', icon, iconset])
  return icon
}

try {
  // Only the built app goes into the bundle, never the workspace or a test profile.
  const dir = join(staging, 'app')
  mkdirSync(dir)
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, productName, version, main: 'main.cjs' }))
  for (const file of [
    'main.cjs',
    'preload.cjs',
    'claude-agent.mjs',
    'turn.wasm',
    'index.html',
    'app.js',
    'app.css',
    'bee.svg',
  ]) {
    copyFileSync(join('dist', file), join(dir, file))
  }
  copyFileSync('../LICENSE-T3-Code', join(dir, 'LICENSE-T3-Code'))
  const [output] = await packager({
    dir,
    name: productName,
    platform: 'darwin',
    arch: process.arch,
    electronVersion: devDependencies.electron,
    appBundleId: 'com.hivevibe.code.thread-preview',
    icon: makeIcon(),
    out: resolve('../dist', version),
    overwrite: true,
    prune: false,
    asar: true,
  })
  const app = join(output, productName + '.app')
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app])
  execFileSync('codesign', ['--verify', '--deep', '--strict', app])
  console.log(app)
} finally {
  rmSync(staging, { recursive: true, force: true })
}
