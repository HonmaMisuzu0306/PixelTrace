import type { Layer, Snapshot } from './session'

export type Connection = 'connecting' | 'connected' | 'error' | 'stopped'
export const connectionLabels: Record<Connection, string> = {
  connecting: '正在连接 AE', connected: 'AE 已连接', error: '连接异常', stopped: 'AE 未启动',
}
export type Scope = 'selected' | 'all' | 'subset'

export function candidateLayers(layers: Layer[], scope: Scope, subset: Set<number>) {
  return layers.filter(l => l.eligible && (scope === 'all' || (scope === 'subset' ? subset.has(l.id) : l.selected)))
}

// Phase 1.1: three runs on the same AE 25.6.4 / 4K native shape fixture.
const measured4k: Record<number, [number, number]> = {10:[7.912, 10.053], 30:[22.283, 24.296], 50:[38.536, 41.443]}
export function estimate(snapshot: Pick<Snapshot, 'width'|'height'>, count: number, local: number[]) {
  if (local.length > 1) return '本次打开面板期间，同工程、合成、帧及图层组合实测 ' +
    Math.floor(Math.min(...local)) + '–' + Math.ceil(Math.max(...local)) + ' 秒。'
  const range = snapshot.width === 3840 && snapshot.height === 2160 && measured4k[count]
  if (range) return '历史 4K 色块测试工程同层数实测 ' + Math.floor(range[0]) + '–' + Math.ceil(range[1]) + ' 秒。复杂效果和动态表达式会延长耗时。'
  if (local.length) return '相同范围上一次实测 ' + local[0].toFixed(1) + ' 秒，暂缺足够样本估计区间。'
  return '此配置暂无历史耗时区间。可先分析少量图层，了解本机渲染速度。'
}

export function duration(seconds: number) {
  const value = Math.ceil(Math.max(0, seconds))
  return value < 60 ? value + ' 秒' : Math.floor(value / 60) + ' 分 ' + value % 60 + ' 秒'
}

export function userError(detail: string) {
  if (/结果不确定/.test(detail)) return '此次采样无法确认图层影响。请核对动态表达式或更换采样帧，再尝试分析。'
  if (/expression evaluation failed|表达式报错/i.test(detail)) return 'AE 无法计算工程中的表达式。请先在时间轴修复报错属性，再分析此帧。'
  if (/active user jobs|队列中已有|AE 正在渲染/i.test(detail)) return 'AE 渲染队列中已有任务。请先完成或处理原有任务，再开始分析。'
  if (/缺失素材|missing footage/i.test(detail)) return '工程引用的素材离线。请在 AE 项目面板重新链接素材后重试。'
  if (/回调|握手|面板(?:会话|连接)已失效|连接超时|transport/i.test(detail)) return '面板与 AE 的通信中断。请先打开目标工程，再从「窗口 → 扩展」重新打开 PixelTrace。'
  if (/输出模块|output module/i.test(detail)) return '请在 AE 中配置原尺寸、8 位直通 RGB + Alpha 的 PNG 序列输出模板，再重试。'
  if (/取消/.test(detail)) return '已取消本次分析，可在时间轴调整选择后重新开始。'
  return detail.replace(/^(Error:\s*)+/i, '').split('\n')[0]
}

export function priorGuideDismissed() {
  try { return window.localStorage.getItem('pixeltrace.guide.v1') === 'seen' } catch { return false }
}
export function rememberGuide() {
  try { window.localStorage.setItem('pixeltrace.guide.v1', 'seen') } catch { /* Welcome remains accessible without persistence. */ }
}
