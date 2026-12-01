import { call, cs, nativeRequire, createTask, cancelTask, endTask, traceEvent, type TraceTask } from './bridge'
import { buildDifference, type DifferenceMap, type Frame } from '../features/difference-engine'
import { FrameWorker } from './frame-worker'
import { verifyExpressionFrames, type ExpressionCheck } from './expression-checks'
import { profileDuration, profileSync } from './profile'
import { getRuntimeSettings, recordRenderFolder, forgetCleanFolder } from './settings'

export interface Layer {
  id: number
  index: number
  name: string
  kind: string
  eligible: boolean
  reason: string
  selected: boolean
}
export interface Snapshot {
  compId: number
  name: string
  time: number
  frameDuration: number
  displayStartTime: number
  width: number
  height: number
  pixelAspect: number
  aeVersion: string
  saved: boolean
  projectName?: string
  projectPath?: string
  renderIssue?: string
  layers: Layer[]
}
export interface Pending { token: string; name: string; completed: number; total: number }
export type Scope = 'selected' | 'all' | 'subset'
export interface Analysis {
  snapshot: Snapshot
  baseline: Frame
  results: { layer: Layer; map: DifferenceMap; png: Uint8Array }[]
  warnings: string[]
}
export const inspect = () => call<Snapshot>('inspect')
export const pending = () => call<Pending | null>('pending')
export const finish = (token: string, task?: TraceTask) => call<{ warnings: string[] }>('finish', [token], task)
export const locate = (compId: number, id: number) => call<{id:number; name:string; index:number}>('locate', [compId, id])

export function decodePNG(bytes: Uint8Array): Frame {
  const req = nativeRequire()
  const codec = req(cs().getSystemPath('extension') + '/node_modules/pngjs/lib/png-sync.js')
  const buffer = req('buffer').Buffer
  const png = codec.read(buffer.isBuffer(bytes) ? bytes : buffer.from(bytes), {checkCRC: true})
  if (png.depth !== 8 || png.colorType !== 6) throw Error('需要 8 位 RGBA PNG。')
  return {width: png.width, height: png.height, data: png.data}
}

const WORKER_MIN_PIXELS = 3840 * 2160
export async function analyze(snapshot: Snapshot, scope: Scope,
  onProgress: (done: number, total: number) => void, cancelled: () => boolean, task = createTask()): Promise<Analysis> {
  try {
    const result = await runAnalysis(snapshot, scope, onProgress, cancelled, task)
    if (cancelled() || task.cancelled) throw Error('分析已取消。')
    traceEvent(task, 'analysis.returned', 'completed')
    endTask(task)
    return result
  } catch (error) {
    if (cancelled()) cancelTask(task)
    endTask(task, error)
    throw error
  }
}
async function runAnalysis(snapshot: Snapshot, scope: Scope,
  onProgress: (done: number, total: number) => void, cancelled: () => boolean, task: TraceTask): Promise<Analysis> {
  const layers = snapshot.layers.filter(l => l.eligible && (scope === 'all' || l.selected))
  const settings = getRuntimeSettings()
  const cacheBudget = settings.maxCacheMiB * 1024 * 1024
  const frameBytes = snapshot.width * snapshot.height * 4
  if (frameBytes * 5 > cacheBudget) throw Error('当前帧超出面板可用内存预算，请使用较小尺寸的合成。')
  const session = await call<{token:string; total:number; warnings:string[]; verifyExpressions:boolean; tempFolder?:string}>('begin',
    [snapshot.compId, scope, snapshot.time, layers.map(l => l.id), settings.renderTempDir, snapshot.projectPath], task)
  if (session.tempFolder) recordRenderFolder(session.tempFolder,session.token)
  const warnings = session.warnings.slice()
  const results: Analysis['results'] = []
  let cached = frameBytes
  let baseline: Frame | undefined
  let worker: FrameWorker | undefined
  let failure: Error | undefined
  function checkCancel() { if (cancelled() || task.cancelled) throw Error('分析已取消。') }
  function stopWorker() {
    if (worker) {
      worker.close()
      worker = undefined
    }
  }
  function useMainThread(reason: unknown) {
    stopWorker()
    checkCancel()
    warnings.push('本次分析已改用面板线程计算：' + String(reason))
  }
  try {
    onProgress(0, session.total)
    checkCancel()
    if (snapshot.width * snapshot.height >= WORKER_MIN_PIXELS) {
      try {
        const initStart = performance.now()
        worker = new FrameWorker(nativeRequire(), cs().getSystemPath('extension'), cancelled)
        await worker.ready()
        profileDuration('workerInitialization', performance.now() - initStart)
      } catch (error) { useMainThread(error) }
    }
    for (let i = 0; i < session.total; i++) {
      checkCancel()
      const row = await call<{layerId:number|null; path:string; completed:number; total:number; backend:string; expressionChecks?:ExpressionCheck[]}>('step', [session.token, i], task)
      checkCancel()
      if (row.completed !== i + 1 || row.total !== layers.length + 1 || row.layerId !== (i ? layers[i-1].id : null)) {
        throw Error('AE 返回的渲染序列与已确认的图层不一致。')
      }
      const fs = nativeRequire()('fs')
      const size = fs.statSync(row.path).size
      // The ordinary path reserves four raw frames for decode, diff and preview
      // scratch. The worker additionally holds its baseline and a cloned PNG.
      const syncBytes = cached + frameBytes * 4 + size
      if (syncBytes > cacheBudget) {
        throw Error('本轮图像缓存达到 ' + settings.maxCacheMiB + ' MiB，请减少选中的图层后重试。')
      }
      if (worker && syncBytes + frameBytes + size > cacheBudget) {
        useMainThread('工作线程的基准帧与 PNG 副本将超出 ' + settings.maxCacheMiB + ' MiB 预算。')
      }
      if (session.verifyExpressions) {
        const maxFileBytes = cacheBudget - cached - frameBytes * (worker ? 5 : 4)
        await verifyExpressionFrames(row,snapshot.width,snapshot.height,maxFileBytes,nativeRequire(),cs().getSystemPath('extension'),checkCancel)
      }
      const bytes: Uint8Array = profileSync('pngRead', () => fs.readFileSync(row.path))
      let computed: {frame?: Frame; map?: DifferenceMap; error?: string} | undefined
      if (worker) {
        try {
          computed = await worker.process({bytes, width: snapshot.width, height: snapshot.height, baseline: !baseline})
        } catch (error) { useMainThread(error) }
      }
      checkCancel()
      // Data errors reported by a working decoder (CRC, dimensions, format)
      // are definitive. Infrastructure failures alone retry this same PNG.
      if (typeof computed?.error === 'string') throw Error(computed.error)
      if (!computed) {
        const frame = profileSync('pngDecode', () => decodePNG(bytes))
        if (frame.width !== snapshot.width || frame.height !== snapshot.height) throw Error('渲染尺寸与合成不一致。')
        const reference = baseline
        computed = reference ? {map: profileSync('difference', () => buildDifference(reference, frame))} : {frame}
      }
      if (baseline) {
        const map = computed.map
        if (!map || map.width !== snapshot.width || map.height !== snapshot.height ||
            !Array.isArray(map.blocks) || !Number.isSafeInteger(map.byteLength) || map.byteLength < 0) {
          throw Error('差异图与合成不一致。')
        }
        if (cached + map.byteLength + bytes.byteLength > cacheBudget) throw Error('图像缓存超过 ' + settings.maxCacheMiB + ' MiB。')
        results.push({layer: layers[i-1], map, png: bytes})
        cached += map.byteLength + bytes.byteLength
      } else {
        const frame = computed.frame
        if (!frame || frame.width !== snapshot.width || frame.height !== snapshot.height ||
            !ArrayBuffer.isView(frame.data) || frame.data.BYTES_PER_ELEMENT !== 1 || frame.data.length !== frameBytes) {
          throw Error('基准帧与合成不一致。')
        }
        baseline = frame
      }
      onProgress(i + 1, session.total)
      // Give CEP time to repaint and deliver Cancel before dispatching the next frame.
      await new Promise<void>(resolve => window.setTimeout(resolve, 0))
    }
    checkCancel()
  } catch (error) {
    failure = error instanceof Error ? error : Error(String(error))
  } finally {
    try { stopWorker() }
    catch (error) { warnings.push(String(error)) }
    try {
      const cleanup = await finish(session.token, task)
      if (session.tempFolder) forgetCleanFolder(session.tempFolder,session.token)
      warnings.push(...cleanup.warnings)
      traceEvent(task, 'task.cleanup', cleanup.warnings.length ? 'incomplete' : 'completed', cleanup.warnings.join('\n'))
    } catch (error) {
      traceEvent(task, 'task.cleanup', 'failed', String(error))
      failure ??= Error('结束 AE 会话失败：' + String(error))
    }
  }
  if (failure) throw Error([failure.message, ...warnings].join('\n'))
  if (!baseline || results.length !== layers.length) throw Error('AE 未返回完整分析。')
  return {snapshot, baseline, results, warnings}
}
