import pngjs from 'pngjs/browser.js'
import { buildDifference } from '../src/features/difference-engine/index.ts'

const signature = [137, 80, 78, 71, 13, 10, 26, 10]
// The panel reserves five full RGBA buffers in its 256 MiB analysis budget.
const maxFrameBytes = 256 * 1024 * 1024 / 5
let reference
let processing = false

async function decode(bytes, width, height) {
  if (!(bytes instanceof Uint8Array) || !Number.isSafeInteger(width) || !Number.isSafeInteger(height)
      || width < 1 || height < 1 || width * height * 4 > maxFrameBytes) {
    throw Error('无效的帧尺寸或像素内存超限。')
  }
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  // Check the declared dimensions before pngjs allocates its inflate buffers.
  if (bytes.length < 45 || !signature.every((byte, i) => bytes[i] === byte)
      || header.getUint32(8) !== 13 || header.getUint32(12) !== 0x49484452 /* IHDR */
      || bytes[24] !== 8 || bytes[25] !== 6) {
    throw Error('需要完整的 8 位 RGBA PNG。')
  }
  if (header.getUint32(16) !== width || header.getUint32(20) !== height) {
    throw Error('PNG 尺寸与已确认的合成不一致。')
  }
  if (header.getUint32(bytes.length - 8) !== 0x49454e44 /* IEND */) {
    throw Error('PNG 写入不完整。')
  }
  const image = await new Promise((resolve, reject) => {
    new pngjs.PNG({ checkCRC: true }).parse(bytes, (error, decoded) => {
      if (error) reject(error)
      else resolve(decoded)
    })
  })
  if (image.width !== width || image.height !== height || image.data.length !== width * height * 4) {
    throw Error('PNG 解码像素数量不完整。')
  }
  return { width, height, data: image.data }
}

self.onmessage = async ({ data: request }) => {
  if (processing) {
    self.postMessage({ error: '像素工作线程尚有未完成的帧。' })
    return
  }
  processing = true
  try {
    const { bytes, width, height, baseline } = request
    if (typeof baseline !== 'boolean' || (baseline ? !!reference : !reference)) {
      throw Error('像素工作线程收到的基准帧和消融帧次序不一致。')
    }
    if (!baseline && (reference.width !== width || reference.height !== height)) {
      throw Error('消融帧尺寸与基准帧不同。')
    }
    const start = performance.now()
    const frame = await decode(bytes, width, height)
    const decoded = performance.now()
    const decodeMs = decoded - start
    if (baseline) {
      // Transfer an exact-sized copy, retaining the reference samples in this worker.
      const data = new Uint8Array(frame.data)
      const copyMs = performance.now() - decoded
      reference = frame
      self.postMessage({ frame: { width, height, data }, decodeMs, computeMs: 0, copyMs }, [data.buffer])
      return
    }
    const map = buildDifference(reference, frame)
    self.postMessage({ map, decodeMs, computeMs: performance.now() - decoded })
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) })
  } finally {
    processing = false
  }
}

self.postMessage({ ready: true })
