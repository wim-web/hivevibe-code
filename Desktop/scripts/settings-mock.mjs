// Rebuild only the embedded React controls. The rest of the mock is editable, standalone HTML.
import { build } from 'esbuild'
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const desktop = resolve(import.meta.dirname, '..')
const path = resolve(desktop, '../docs/settings-mock.html')
const html = await readFile(path, 'utf8')
const start = '<!-- HVC controls: begin -->'
const end = '<!-- HVC controls: end -->'
const from = html.indexOf(start)
const to = html.indexOf(end)
if (from < 0 || to < from) throw Error('Missing controls section in ' + path)

const options = {
  absWorkingDir: desktop,
  bundle: true,
  write: false,
  minify: true,
  legalComments: 'eof',
  target: ['safari18', 'chrome125'],
}
const [js, css] = await Promise.all([
  build({
    ...options,
    entryPoints: ['src/preview/settings.tsx'],
    globalName: 'HvcControls',
    jsx: 'automatic',
  }),
  build({
    ...options,
    stdin: {
      contents: ['shared/tokens', 'shared/controls', 'shared/floating', 'snooze', 'model-picker']
        .map((file) => '@import "./' + file + '.css";')
        .join('\n'),
      loader: 'css',
      resolveDir: resolve(desktop, 'src/ui'),
    },
  }),
])
const script = js.outputFiles[0].text.replaceAll(/<\/script/gi, '<\\/script')
const embedded = [
  start,
  '<!-- Generated with Desktop/scripts/settings-mock.mjs -->',
  '<style>' + css.outputFiles[0].text + '</style>',
  '<script>' + script + '</script>',
].join('\n')
const next = html.slice(0, from) + embedded + '\n' + html.slice(to)
if (next.length > 400000) throw Error('The mock exceeds the inline preview limit')
if (html !== next) await writeFile(path, next)
