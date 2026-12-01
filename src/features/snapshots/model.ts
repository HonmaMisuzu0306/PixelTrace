import type { Analysis, Snapshot } from '../../panel/session'
import { measure, type Statistics, type Region } from '../difference-engine'

export interface AttemptRecord {
  startedAt: string
  elapsedMs: number
  candidateIds: number[]
  completedFrames: number
  status: 'completed' | 'failed' | 'uncertain' | 'cancelled'
  error: string
}
export type SortBy = 'mad' | 'coverage'
export type LayerStatus = 'influence' | 'zero' | 'unanalysed' | 'excluded' | 'failed' | 'uncertain' | 'cancelled'
export const statusNames: Record<LayerStatus | 'completed', string> = {
  influence: '有影响', zero: '零影响', unanalysed: '未分析', excluded: '已排除',
  failed: '本轮失败', uncertain: '结果不确定', cancelled: '已取消', completed: '已完成',
}
export type ImageKind = 'heatmap' | 'difference' | 'comparison'
export type Evidence = { layerId: number; kind: 'difference' | 'heatmap' }
export interface SavedLayer {
  id: number; index: number; name: string; kind: string; candidate: boolean
  status: LayerStatus; reason: string; metrics: Statistics | null; rank: number | null
}
export interface TraceSnapshot {
  format: 'PixelTrace.AnalysisSnapshot'
  schemaVersion: 1
  id: string
  savedAt: string
  analyzedAt: string
  productVersion: string
  aeVersion: string
  project: { name: string; key: string | null }
  comp: { id: number; name: string; time: number; frameDuration: number; displayStartTime: number; width: number; height: number; pixelAspect: number }
  parameters: { region: Region | null; threshold: number; sortBy: SortBy }
  performance: { elapsedMs: number; completedFrames: number; plannedFrames: number }
  status: AttemptRecord['status']
  errors: string[]
  warnings: string[]
  layers: SavedLayer[]
  evidence: Evidence[]
}
export interface CaptureInput {
  snapshot: Snapshot; analysis: Analysis | null; attempt: AttemptRecord
  region: Region; global: boolean; threshold: number; sortBy: SortBy
  id: string; savedAt: string; productVersion: string; projectKey: string | null
}

export function capture(input: CaptureInput): TraceSnapshot {
  const { snapshot, analysis, attempt, threshold, sortBy } = input
  if (attempt.status === 'completed' && !analysis) throw Error('缺少该次分析的真实渲染结果。')
  const left = Math.max(0, input.region.x), top = Math.max(0, input.region.y)
  // A failed run has no image to sample. A previous comp's ROI is not evidence.
  const region = input.global || !analysis ? null : { x: left, y: top,
    width: Math.min(snapshot.width, input.region.x + input.region.width) - left,
    height: Math.min(snapshot.height, input.region.y + input.region.height) - top }
  const results = new Map(analysis?.results.map(row => [row.layer.id, row]))
  const candidates = new Set(attempt.candidateIds)
  const layers: SavedLayer[] = snapshot.layers.map(layer => {
    const candidate = candidates.has(layer.id)
    const result = results.get(layer.id)
    const metrics = result && attempt.status === 'completed' ? measure(result.map, region ?? undefined, threshold) : null
    const status = metrics ? (metrics.maximumDifference > 0 ? 'influence' : 'zero')
      : !layer.eligible ? 'excluded' : !candidate || attempt.status === 'completed' ? 'unanalysed' : attempt.status
    return { id: layer.id, index: layer.index, name: layer.name, kind: layer.kind, candidate,
      status, reason: layer.reason || '', metrics, rank: null }
  })
  layers.filter(row => row.metrics).sort((a,b) =>
    (sortBy === 'coverage' ? b.metrics!.changedPixels - a.metrics!.changedPixels : 0)
    || b.metrics!.meanAbsoluteDifference - a.metrics!.meanAbsoluteDifference || a.index - b.index
  ).forEach((row, i) => { row.rank = i + 1 })
  return {
    format: 'PixelTrace.AnalysisSnapshot', schemaVersion: 1, id: input.id, savedAt: input.savedAt,
    analyzedAt: attempt.startedAt, productVersion: input.productVersion, aeVersion: snapshot.aeVersion,
    project: { name: snapshot.projectName || (snapshot.saved ? '已保存工程' : '未保存工程'), key: input.projectKey },
    comp: { id: snapshot.compId, name: snapshot.name, time: snapshot.time, frameDuration: snapshot.frameDuration,
      displayStartTime: snapshot.displayStartTime, width: snapshot.width, height: snapshot.height, pixelAspect: snapshot.pixelAspect },
    parameters: { region, threshold, sortBy },
    performance: { elapsedMs: attempt.elapsedMs, completedFrames: attempt.completedFrames, plannedFrames: candidates.size + 1 },
    status: attempt.status, errors: attempt.error ? [attempt.error] : [], warnings: analysis?.warnings.slice() ?? [],
    layers, evidence: [],
  }
}

function sameSet(a:number[], b:number[]) {
  const left = new Set(a)
  return left.size === b.length && b.every(id => left.has(id))
}
export function compareSnapshots(before: TraceSnapshot, after: TraceSnapshot) {
  const identityReason = !before.project.key || !after.project.key ? '缺少已保存工程的稳定标识'
    : before.project.key !== after.project.key ? '工程标识不同' : before.comp.id !== after.comp.id ? '合成 ID 不同' : ''
  const a = before.comp, b = after.comp
  const reasons = identityReason ? [identityReason] : []
  if (a.time !== b.time || a.frameDuration !== b.frameDuration || a.displayStartTime !== b.displayStartTime) reasons.push('时间点或时间基准不同')
  if (a.width !== b.width || a.height !== b.height || a.pixelAspect !== b.pixelAspect) reasons.push('分辨率或像素宽高比不同')
  const ar = before.parameters.region, br = after.parameters.region
  if (ar?.x !== br?.x || ar?.y !== br?.y || ar?.width !== br?.width || ar?.height !== br?.height) reasons.push('采样范围不同')
  if (before.parameters.threshold !== after.parameters.threshold) reasons.push('变化阈值不同')
  const workReasons = reasons.slice()
  if (!sameSet(before.layers.filter(l => l.candidate).map(l => l.id), after.layers.filter(l => l.candidate).map(l => l.id))) workReasons.push('候选图层集合不同')
  if (before.status !== 'completed' || after.status !== 'completed') workReasons.push('包含未完成的分析')
  const rankReasons = workReasons.slice()
  if (before.parameters.sortBy !== after.parameters.sortBy) rankReasons.push('排序依据不同')
  if (before.aeVersion !== after.aeVersion || before.productVersion !== after.productVersion) workReasons.push('AE 或 PixelTrace 版本不同')
  const current = new Map(after.layers.map(l => [l.id, l]))
  const previous = new Set(before.layers.map(l => l.id))
  const rows = identityReason ? [] : before.layers.map(old => {
    const next = current.get(old.id)
    const x = old.metrics, y = next?.metrics
    const delta = !reasons.length && x && y ? {
      mad: y.meanAbsoluteDifference - x.meanAbsoluteDifference,
      ratio: y.changedPixelRatio - x.changedPixelRatio, max: y.maximumDifference - x.maximumDifference,
      changedPixels: y.changedPixels - x.changedPixels,
    } : null
    return { old, next, delta, rankDelta: !rankReasons.length && old.rank && next?.rank ? next.rank - old.rank : null }
  })
  const added = identityReason ? [] : after.layers.filter(l => !previous.has(l.id))
  return { reasons, rankReasons, workReasons, identityReason, rows, added,
    elapsedDelta: workReasons.length ? null : after.performance.elapsedMs - before.performance.elapsedMs }
}
