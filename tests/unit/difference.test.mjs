import assert from 'node:assert/strict'
import test from 'node:test'
import { PNG } from 'pngjs'
import { buildDifference, differenceImage, measure, probeRegion, statisticsAtThreshold, summarizeRegion } from '../../src/features/difference-engine/index.ts'

// Exercise actual PNG encoding and lossless decoding. The AE fixture suite
// separately tests the renderer and real layer semantics.
function decoded(width, height, change = () => {}) {
  const png = new PNG({ width, height })
  png.data.fill(0)
  for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255
  change(png.data)
  return PNG.sync.read(PNG.sync.write(png))
}

test('separately encoded identical PNGs yield exact zero and transparent heat', () => {
  const diff = buildDifference(decoded(129, 3), decoded(129, 3))
  assert.deepEqual(measure(diff), {
    meanAbsoluteDifference: 0, changedPixelRatio: 0, maximumDifference: 0, changedPixels: 0, pixelCount: 387,
  })
  assert.ok(differenceImage(diff, 'heatmap').every(value => value === 0))
  assert.ok(diff.byteLength < 129 * 3)
})

test('a single changed PNG pixel includes alpha, keeps exact MAD and uses a strict threshold', () => {
  const offset = (1 * 4 + 2) * 4
  const diff = buildDifference(decoded(4, 3), decoded(4, 3, a => a.set([1, 2, 4, 247], offset)))
  assert.deepEqual(measure(diff, undefined, 7), {
    meanAbsoluteDifference: 15 / 48, changedPixelRatio: 1 / 12, maximumDifference: 8,
    changedPixels: 1, pixelCount: 12,
  })
  assert.equal(measure(diff, undefined, 8).changedPixels, 0)
  assert.equal(measure(diff, probeRegion(2, 1, 0)).meanAbsoluteDifference, 3.75)
  assert.deepEqual(Array.from(differenceImage(diff, 'difference').slice(offset, offset + 4)), [8, 8, 8, 255])
  assert.deepEqual(Array.from(differenceImage(diff, 'heatmap').slice(offset, offset + 4)), [255, 247, 0, 8])
})

test('a changed rectangle across storage blocks stays inside its ROI', () => {
  const width = 277
  const height = 8
  const region = { x: 92, y: 3, width: 176, height: 3 }
  const changed = decoded(width, height, a => {
    for (let y = region.y; y < region.y + region.height; y++) {
      for (let x = region.x; x < region.x + region.width; x++) a[(y * width + x) * 4] = 240
    }
  })
  const diff = buildDifference(decoded(width, height), changed)
  const local = measure(diff, region)
  assert.equal(local.meanAbsoluteDifference, 60)
  assert.equal(local.maximumDifference, 240)
  assert.equal(local.changedPixelRatio, 1)
  assert.equal(measure(diff).changedPixels, region.width * region.height)
  assert.equal(measure(diff, probeRegion(52, 5, 6)).maximumDifference, 0)
  assert.equal(measure(diff, probeRegion(0, 0, 2)).pixelCount, 9)
})

test('pure opacity changes survive PNG decode and determine peak difference', () => {
  const diff = buildDifference(decoded(1, 1), decoded(1, 1, a => { a[3] = 0 }))
  assert.equal(measure(diff).meanAbsoluteDifference, 63.75)
  assert.equal(measure(diff).maximumDifference, 255)
  assert.equal(measure(diff, undefined, 255).changedPixelRatio, 0)
})

test('mixed pixel data agrees with RGBA reference across clipped partial rows', () => {
  const width = 291
  const height = 5
  const source = decoded(width, height)
  const target = decoded(width, height, a => {
    for (let i = 0; i < a.length; i++) a[i] = (i * 137 + (i >>> 4)) & 255
  })
  const diff = buildDifference(source, target)
  const region = { x: 27, y: 2, width: 730, height: 2 }
  let sum = 0, changedPixels = 0, peak = 0, pixelCount = 0
  for (let y = 2; y <= 3; y++) {
    for (let x = 27; x < width; x++) {
      const start = (y * width + x) * 4
      let pixelPeak = 0
      for (let c = start; c < start + 4; c++) {
        const delta = Math.abs(source.data[c] - target.data[c])
        sum += delta
        pixelPeak = Math.max(pixelPeak, delta)
      }
      pixelCount++
      peak = Math.max(peak, pixelPeak)
      if (pixelPeak > 177) changedPixels++
    }
  }
  assert.deepEqual(measure(diff, region, 177), {
    meanAbsoluteDifference: sum / (4 * pixelCount), maximumDifference: peak,
    changedPixelRatio: changedPixels / pixelCount, pixelCount, changedPixels,
  })
})

test('rejects incomplete, differently sized or disjoint data rather than reporting zero impact', () => {
  const valid = decoded(2, 2)
  assert.throws(() => buildDifference(valid, { ...valid, data: new Uint8Array(1) }), RangeError)
  assert.throws(() => buildDifference(valid, decoded(1, 4)), RangeError)
  const diff = buildDifference(valid, valid)
  assert.throws(() => measure(diff, probeRegion(4, 4, 0)), RangeError)
  assert.throws(() => measure(diff, undefined, -1), RangeError)
  assert.throws(() => probeRegion(0, 1, -2), RangeError)
})

test('peak distribution counts uniform blocks and clipped ROI pixels once, including the 0 and 255 bins', () => {
  const width = 271
  const peaks = [0, 1, 31, 32, 63, 64, 95, 96, 127, 128, 159, 160, 191, 192, 223, 224, 255]
  const baseline = decoded(width, 2)
  const removed = decoded(width, 2, data => {
    for (let x = 0; x < width; x++) {
      const offset = (width + x) * 4
      const peak = x < 128 ? 64 : peaks[x % peaks.length]
      data[offset] = peak
      data[offset + 1] = peak >>> 1
    }
  })
  const map = buildDifference(baseline, removed)
  const summary = summarizeRegion(map, {x: -3, y: 1, width: width + 1, height: 7})
  const expected = Array(256).fill(0)
  for (let x = 0; x < width - 2; x++) expected[x < 128 ? 64 : peaks[x % peaks.length]]++
  assert.deepEqual(Array.from(summary.peakCounts), expected)
  for (const threshold of [0, 8, 31, 32, 63.5, 64, 224, 255]) {
    const result = statisticsAtThreshold(summary, threshold)
    const count = expected.slice(Math.floor(threshold) + 1).reduce((a, b) => a + b, 0)
    assert.equal(result.changedPixels, count)
    assert.equal(result.changedPixelRatio, count / (width - 2))
    assert.equal(result.maximumDifference, 255)
  }
})
