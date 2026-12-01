import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { PNG } from 'pngjs'
import { buildDifference, measure } from '../src/features/difference-engine/index.ts'

const root = process.argv[2]
if (!root) throw Error('Usage: node scripts/benchmark_pixels.mjs <phase0-run-directory>')
const {runs} = JSON.parse(readFileSync(join(root, 'benchmark.json'), 'utf8').replace(/^\uFEFF/, ''))
const decode = file => PNG.sync.read(readFileSync(join(root, file)), {checkCRC:true})
const results = []
for (const count of [10, 30, 50]) {
  const run = runs[count]
  if (run.frames.length !== count + 1) throw Error('Incomplete render set')
  const start = performance.now()
  const baseline = decode(run.frames[0].file)
  let changedLayers = 0
  for (const row of run.frames.slice(1)) {
    const map = buildDifference(baseline, decode(row.file))
    if (measure(map).maximumDifference > 0) changedLayers++
    measure(map, {x:150, y:80, width:5, height:5})
  }
  results.push({layers:count, pngCount:run.frames.length, renderMs:run.wallMsIncludingEvidenceCopies,
    decodeAndMeasureMs:Number((performance.now() - start).toFixed(2)), changedLayers})
}
console.log(JSON.stringify(results, null, 2))
