import { cp, mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'

// Resolve the esbuild installation supplied by Vite, including nested npm layouts.
const require = createRequire(import.meta.url)
const { build } = createRequire(require.resolve('vite/package.json'))('esbuild')
await build({
  entryPoints: ['scripts/frame-worker.js'],
  outfile: 'dist/frame-worker.js',
  platform: 'browser',
  target: 'chrome88',
  format: 'iife',
  bundle: true,
  minify: true,
})

for (const path of ['index.html', 'CSXS', 'vendor', 'host']) {
  await cp(path, 'dist/' + path, {recursive:true})
}
for (const name of ['lib', 'package.json', 'LICENSE']) {
  await cp('node_modules/pngjs/' + name, 'dist/node_modules/pngjs/' + name, {recursive:true})
}
await mkdir('dist/licenses', {recursive:true})
for (const name of ['react', 'react-dom', 'scheduler']) {
  await cp('node_modules/' + name + '/LICENSE', 'dist/licenses/' + name + '.txt')
}
