import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { PNG } from 'pngjs'
import { buildDifference, measure, probeRegion } from '../src/features/difference-engine/index.ts'

// Geometry is defined by scripts/phase0_probe.jsx. Bounds allow two pixels
// around hard edges for antialiasing and a wider box for installed text fonts.
const expectations = [
  { name: 'Background', minChanged: 320 * 180 * 0.6 },
  { name: 'Shape', bounds: { x: 45, y: 71, width: 66, height: 52 }, minChanged: 62 * 48 * 0.85 },
  { name: 'Text', bounds: { x: 134, y: 115, width: 66, height: 38 }, minChanged: 15 },
  { name: 'Adjustment', bounds: { x: 190, y: 18, width: 100, height: 52 }, minChanged: 96 * 48 * 0.85 },
  { name: 'Effect', bounds: { x: 221, y: 102, width: 42, height: 36 }, minChanged: 38 * 32 * 0.85 },
]
const [framesDir, output] = process.argv.slice(2)
if (!framesDir) throw Error('Usage: node scripts/phase0_pixels.mjs <frames-directory> [output.json]')

const report = { status: 'FAIL', threshold: 0, pngSha256: {}, layers: {} }
async function load(name) {
  const bytes = await readFile(join(framesDir, name + '.png'))
  const frame = PNG.sync.read(bytes, { checkCRC: true })
  assert.equal(frame.width, 320, name + ' width')
  assert.equal(frame.height, 180, name + ' height')
  assert.equal(frame.depth, 8, name + ' PNG bit depth')
  assert.equal(frame.colorType, 6, name + ' must carry native RGBA')
  report.pngSha256[name] = createHash('sha256').update(bytes).digest('hex')
  return frame
}
function rgba(frame, x, y) {
  const start = 4 * (y * frame.width + x)
  return Array.from(frame.data.subarray(start, start + 4))
}

try {
  const baseline = await load('baseline')
  report.backgroundSample = { x: 5, y: 5, rgba: rgba(baseline, 5, 5) }
  assert.equal(report.backgroundSample.rgba[3], 255, 'baseline background should be opaque')
  const shapeProbe = probeRegion(78, 97, 2)
  const shapeMeans = []
  for (const { name, bounds, minChanged } of expectations) {
    const ablated = await load(name)
    const map = buildDifference(baseline, ablated)
    const global = measure(map, undefined, 0)
    const local = measure(map, bounds, 0)
    const corner = measure(map, probeRegion(5, 5, 0), 0)
    const shapeMean = measure(map, shapeProbe, 0).meanAbsoluteDifference
    shapeMeans.push({ name, mean: shapeMean })
    report.layers[name] = { global, expectedBounds: bounds ?? null, local,
      changedOutsideBounds: global.changedPixels - local.changedPixels, corner,
      ablatedCornerRgba: rgba(ablated, 5, 5), shapeProbeMean: shapeMean }
    assert.ok(local.changedPixels >= minChanged, name + ' did not affect its expected area')
    assert.equal(global.changedPixels, local.changedPixels, name + ' changed pixels outside its bounds')
    if (name === 'Background') {
      assert.equal(rgba(ablated, 5, 5)[3], 0, 'removing background must reveal transparency')
    } else {
      assert.equal(corner.maximumDifference, 0, name + ' changed the background sample')
    }
  }
  shapeMeans.sort((a, b) => b.mean - a.mean)
  assert.equal(shapeMeans[0].name, 'Shape', 'shape interior should identify Shape as the source')
  assert.ok(shapeMeans[0].mean > 0)
  assert.ok(shapeMeans.slice(1).every(layer => layer.mean === 0), 'unrelated layers changed the shape interior')
  report.shapeProbe = { region: shapeProbe, ranking: shapeMeans }
  report.status = 'PASS'
} catch (error) {
  report.error = String(error)
  process.exitCode = 1
}

const json = JSON.stringify(report, null, 2) + '\n'
if (output) await writeFile(output, json, 'utf8')
process.stdout.write(json)
