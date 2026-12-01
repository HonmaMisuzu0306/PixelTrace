import type { DifferenceMap, Frame } from '../features/difference-engine'
import { profileDuration } from './profile'

interface Reply {
  ready?: boolean
  error?: string
  frame?: Frame
  map?: DifferenceMap
  decodeMs?: number
  computeMs?: number
  copyMs?: number
}

interface Request {
  bytes: Uint8Array
  width: number
  height: number
  baseline: boolean
}

/** One ordered request at a time, including the worker's startup handshake. */
export class FrameWorker {
  private readonly thread: Worker
  private url?: string
  private failure?: Error
  private receive?: (reply: Reply) => void
  private reject?: (error: Error) => void

  constructor(requireNode: (name: string) => any, extension: string, private readonly cancelled: () => boolean) {
    if (typeof window.Worker !== 'function') throw Error('当前 CEP 不提供浏览器工作线程。')
    const path = requireNode('path').join(extension, 'frame-worker.js')
    const source = requireNode('fs').readFileSync(path, 'utf8')
    this.url = URL.createObjectURL(new Blob([source], {type: 'application/javascript'}))
    try {
      this.thread = new window.Worker(this.url, {name: 'PixelTrace frame analysis'})
    } catch (error) {
      this.releaseURL()
      throw error
    }
    const fail = (reason: string) => {
      this.releaseURL()
      this.failure = new Error(reason)
      this.reject?.(this.failure)
    }
    this.thread.addEventListener('message', event => this.receive?.(event.data))
    this.thread.addEventListener('messageerror', () => fail('无法读取后台线程的消息。'))
    this.thread.addEventListener('error', event => {
      event.preventDefault()
      fail(event.message || '后台线程加载或执行失败。')
    })
  }

  private releaseURL() {
    if (this.url) URL.revokeObjectURL(this.url)
    this.url = undefined
  }

  async ready() {
    try {
      const message = await this.wait(5000)
      if (!message?.ready) throw Error('后台线程握手失败。')
    } finally {
      this.releaseURL()
    }
  }

  async process(request: Request) {
    const start = performance.now()
    const message = await this.wait(30000, request)
    profileDuration('workerRoundTrip', performance.now() - start)
    if (!message || (typeof message.error !== 'string' && !(request.baseline ? message.frame : message.map))) {
      throw Error('后台线程返回了不完整的消息。')
    }
    if (message.decodeMs !== undefined) profileDuration('pngDecode', message.decodeMs)
    if (message.copyMs !== undefined) profileDuration('pixelCopy', message.copyMs)
    if (message.computeMs !== undefined) profileDuration('difference', message.computeMs)
    return message
  }

  private async wait(timeoutMs: number, request?: Request): Promise<Reply> {
    if (this.failure) throw this.failure
    if (this.cancelled()) throw Error('分析已取消。')
    let timer: number | undefined
    try {
      return await new Promise<Reply>((resolve, reject) => {
        this.receive = resolve
        this.reject = reject
        const deadline = Date.now() + timeoutMs
        timer = window.setInterval(() => {
          if (this.cancelled()) reject(Error('分析已取消。'))
          else if (Date.now() >= deadline) reject(Error('后台线程响应超时。'))
        }, 100)
        if (request) {
          // Transfer a browser-owned copy; pooled CEP/Node Buffers stay intact
          // for preview and synchronous recovery, and no pool slack is copied.
          const copyStart = performance.now()
          const bytes = new Uint8Array(request.bytes)
          profileDuration('pixelCopy', performance.now() - copyStart)
          this.thread.postMessage({...request, bytes}, [bytes.buffer])
        }
      })
    } finally {
      window.clearInterval(timer)
      this.receive = undefined
      this.reject = undefined
    }
  }

  close() {
    try {
      this.thread.terminate()
    } finally {
      this.releaseURL()
    }
  }
}
