/** Unassociated 8-bit RGBA samples in PNG scanline order. */
export interface Frame {
  width: number
  height: number
  data: Uint8Array | Uint8ClampedArray
}

/** Pixel coordinates from the top left, with an exclusive right/bottom edge. */
export interface Region {
  x: number
  y: number
  width: number
  height: number
}

export interface Statistics {
  meanAbsoluteDifference: number
  changedPixelRatio: number
  maximumDifference: number
  changedPixels: number
  pixelCount: number
}

// A uniform block (including all-zero background) needs only its packed value.
// A varying block retains one packed sum and peak per pixel for later ROI scans.
const BLOCK_WIDTH = 128
export interface DifferenceMap {
  width: number
  height: number
  blocksPerRow: number
  blocks: (number | Uint32Array)[]
  /** Numeric block slots and typed-array payloads, excluding JS object overhead. */
  byteLength: number
}

function validateFrame(frame: Frame) {
  if (!Number.isSafeInteger(frame.width) || !Number.isSafeInteger(frame.height)
    || frame.width < 1 || frame.height < 1 || !ArrayBuffer.isView(frame.data)
    || frame.data.BYTES_PER_ELEMENT !== 1 || frame.data.length !== frame.width * frame.height * 4) {
    throw new RangeError('Expected a complete RGBA8 frame')
  }
}

function packedDelta(a: Frame['data'], b: Frame['data'], offset: number) {
  const r = Math.abs(a[offset] - b[offset])
  const g = Math.abs(a[offset + 1] - b[offset + 1])
  const blue = Math.abs(a[offset + 2] - b[offset + 2])
  const alpha = Math.abs(a[offset + 3] - b[offset + 3])
  return ((r + g + blue + alpha) << 8) | Math.max(r, g, blue, alpha)
}

export function buildDifference(baseline: Frame, ablated: Frame): DifferenceMap {
  validateFrame(baseline)
  validateFrame(ablated)
  const { width, height } = baseline
  if (width !== ablated.width || height !== ablated.height) {
    throw new RangeError('Baseline and ablation dimensions differ')
  }
  const blocksPerRow = Math.ceil(width / BLOCK_WIDTH)
  const blocks = new Array<number | Uint32Array>(blocksPerRow * height)
  let byteLength = blocks.length * 8
  let index = 0
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x += BLOCK_WIDTH) {
      const n = Math.min(width - x, BLOCK_WIDTH)
      const start = (y * width + x) * 4
      const first = packedDelta(baseline.data, ablated.data, start)
      let varying: Uint32Array | undefined
      for (let i = 1; i < n; i++) {
        const value = packedDelta(baseline.data, ablated.data, start + i * 4)
        if (!varying && value !== first) {
          varying = new Uint32Array(n)
          varying.fill(first, 0, i)
          byteLength += varying.byteLength
        }
        if (varying) varying[i] = value
      }
      blocks[index++] = varying ?? first
    }
  }
  return { width, height, blocksPerRow, blocks, byteLength }
}

export function probeRegion(x: number, y: number, radius: number): Region {
  if (![x, y, radius].every(Number.isSafeInteger) || radius < 0) {
    throw new RangeError('Probe coordinates and radius must be integer pixels')
  }
  return { x: x - radius, y: y - radius, width: 2 * radius + 1, height: 2 * radius + 1 }
}

/** Count each pixel once at its largest absolute channel difference, including zero. */
export function summarizeRegion(map: DifferenceMap, region?: Region) {
  const roi = region ?? { x: 0, y: 0, width: map.width, height: map.height }
  if (![roi.x, roi.y, roi.width, roi.height].every(Number.isSafeInteger)) {
    throw new RangeError('Region coordinates must be integer pixels')
  }
  const left = Math.max(0, roi.x)
  const top = Math.max(0, roi.y)
  const right = Math.min(map.width, roi.x + roi.width)
  const bottom = Math.min(map.height, roi.y + roi.height)
  if (right <= left || bottom <= top) throw new RangeError('Region contains no frame pixels')

  let sum = 0
  const peakCounts = new Uint32Array(256)
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right;) {
      const blockIndex = Math.floor(x / BLOCK_WIDTH)
      const local = x - blockIndex * BLOCK_WIDTH
      const length = Math.min(BLOCK_WIDTH - local, right - x)
      const block = map.blocks[y * map.blocksPerRow + blockIndex]
      if (typeof block === 'number') {
        const peak = block & 255
        sum += (block >>> 8) * length
        peakCounts[peak] += length
      } else {
        for (let i = local; i < local + length; i++) {
          const value = block[i]
          const peak = value & 255
          sum += value >>> 8
          peakCounts[peak]++
        }
      }
      x += length
    }
  }
  const pixelCount = (right - left) * (bottom - top)
  let maximumDifference = 255
  while (maximumDifference && !peakCounts[maximumDifference]) maximumDifference--
  return { meanAbsoluteDifference: sum / (4 * pixelCount), maximumDifference, pixelCount, peakCounts }
}

/** Changing the threshold only scans 256 counts and never reads a frame again. */
export function statisticsAtThreshold(summary: ReturnType<typeof summarizeRegion>, threshold: number): Statistics {
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 255) {
    throw new RangeError('Threshold must be in [0, 255]')
  }
  const { meanAbsoluteDifference, maximumDifference, pixelCount, peakCounts } = summary
  let changedPixels = 0
  for (let peak = Math.floor(threshold) + 1; peak <= maximumDifference; peak++) changedPixels += peakCounts[peak]
  return {
    meanAbsoluteDifference,
    changedPixelRatio: changedPixels / pixelCount,
    maximumDifference, changedPixels, pixelCount,
  }
}

export function measure(map: DifferenceMap, region?: Region, threshold = 8): Statistics {
  return statisticsAtThreshold(summarizeRegion(map, region), threshold)
}

/** Grayscale uses the peak channel delta. Heat moves yellow to red with linear alpha. */
export function differenceImage(map: DifferenceMap, mode: 'difference' | 'heatmap'): Uint8ClampedArray<ArrayBuffer> {
  const pixels = new Uint8ClampedArray(map.width * map.height * 4)
  let offset = 0
  for (let i = 0; i < map.blocks.length; i++) {
    const block = map.blocks[i]
    const length = Math.min(BLOCK_WIDTH, map.width - (i % map.blocksPerRow) * BLOCK_WIDTH)
    for (let j = 0; j < length; j++) {
      const peak = (typeof block === 'number' ? block : block[j]) & 255
      if (mode === 'difference') {
        pixels[offset] = pixels[offset + 1] = pixels[offset + 2] = peak
        pixels[offset + 3] = 255
      } else if (peak > 0) {
        pixels[offset] = 255
        pixels[offset + 1] = 255 - peak
        pixels[offset + 3] = peak
      }
      offset += 4
    }
  }
  return pixels
}
