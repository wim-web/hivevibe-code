import './kernel.mjs'
import { build } from 'esbuild'
import { copyFile } from 'node:fs/promises'
import { resolve } from 'node:path'

process.chdir(resolve(import.meta.dirname, '..'))
await Promise.all([
  build({
    entryPoints: { main: 'src/host/main.ts', preload: 'src/preload.ts' },
    outdir: 'dist',
    outExtension: { '.js': '.cjs' },
    bundle: true,
    external: ['electron'],
    platform: 'node',
    format: 'cjs',
    target: 'node24',
  }),
  build({
    entryPoints: ['src/ui/app.tsx'],
    outfile: 'dist/app.js',
    bundle: true,
    jsx: 'automatic',
    target: 'chrome140',
    minify: true,
    legalComments: 'eof',
  }),
  build({ entryPoints: ['src/ui/app.css'], outfile: 'dist/app.css', bundle: true, target: 'chrome140' }),
  ...['index.html', 'bee.svg'].map((file) => copyFile('src/ui/' + file, 'dist/' + file)),
])
