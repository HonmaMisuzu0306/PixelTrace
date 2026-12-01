type NativeRequire = (name: string) => any
interface CS {
  evalScript(script: string, callback: (result: string) => void): void
  getSystemPath(type: string): string
}
declare global {
  interface Window {
    CSInterface?: new () => CS
    __adobe_cep__?: unknown
    cep_node?: { require: NativeRequire }
    require?: NativeRequire
  }
}

let connection: CS | undefined
export function cs(): CS {
  if (!window.__adobe_cep__ || !window.CSInterface)
    throw Error('请从 After Effects 的「窗口 → 扩展」中打开 PixelTrace。')
  return connection ??= new window.CSInterface()
}
export function nativeRequire(): NativeRequire {
  const req = window.cep_node?.require ?? window.require
  if (!req) throw Error('CEP 本地文件读取不可用，请检查扩展安装。')
  return req
}

let panelId = ''
let sequence = 0
let initializedAt = 0
let generation = 0
let connectedAt = 0
export interface HostContext { aeVersion?:string; saved?:boolean; projectName?:string }
let hostContext:HostContext = {}
export function connectedHost(): HostContext { return hostContext }
let ready: Promise<void> | undefined
let traceFile = ''
let orphanNotice = ''
const unfinishedKey = 'pixeltrace.unfinished.v1'

function write(taskId: string, event: string, state: string, error = '', requestId = '', method = '', timestamp = Date.now()) {
  const line = {taskId, panelId, timestamp, event, state, error, requestId, method, side:'panel'}
  nativeRequire()('fs').appendFileSync(traceFile, JSON.stringify(line) + '\n', 'utf8')
}
function init() {
  if (panelId) return
  const req = nativeRequire(), fs = req('fs'), path = req('path')
  const id = 'p-' + req('crypto').randomBytes(12).toString('hex')
  const dir = path.join(cs().getSystemPath('userData'), 'PixelTrace', 'traces')
  fs.mkdirSync(dir, {recursive:true})
  traceFile = path.join(dir, id + '-panel.jsonl')
  initializedAt = Date.now()
  const prior = Number(window.localStorage?.getItem('pixeltrace.panelGeneration.v1')) || 0
  generation = Math.max(initializedAt, prior + 1)
  window.localStorage?.setItem('pixeltrace.panelGeneration.v1', String(generation))
  panelId = id
  write(id, 'panel.init', 'initializing')
  const old = window.localStorage?.getItem(unfinishedKey)
  if (old) {
    write(old, 'task.interrupted', 'interrupted', '上次面板在任务结束前关闭。')
    orphanNotice = '上次面板在分析完成前关闭，旧结果已失效。'
    window.localStorage.removeItem(unfinishedKey)
  }
}

export function interruptedNotice() {
  const result = orphanNotice
  orphanNotice = ''
  return result
}
let loadedVersion = ''
export function recordLoadedVersion(version:string) {
  if (loadedVersion === version) return
  write(panelId, 'product.loaded', version)
  loadedVersion = version
}
export interface TraceTask { id: string; cancelled: boolean }
export function createTask(): TraceTask {
  init()
  const id = 't-' + nativeRequire()('crypto').randomBytes(12).toString('hex')
  write(id, 'panel.init', 'initialized', '', '', '', initializedAt)
  if (connectedAt) write(id, 'host.connected', 'ready', '', '', '', connectedAt)
  write(id, 'task.created', 'initializing')
  window.localStorage?.setItem(unfinishedKey, id)
  return { id, cancelled:false }
}
export function cancelTask(task: TraceTask) {
  if (task.cancelled) return
  task.cancelled = true
  write(task.id, 'task.cancel', 'cancelling')
}
export function endTask(task: TraceTask, error?: unknown) {
  const state = task.cancelled ? 'cancelled' : error ? 'failed' : 'completed'
  write(task.id, 'task.end', state, error ? String(error) : '')
  if (window.localStorage?.getItem(unfinishedKey) === task.id) window.localStorage.removeItem(unfinishedKey)
}
export function traceEvent(task: TraceTask, event: string, state: string, error = '') {
  write(task.id, event, state, error)
}

function literal(value: unknown) {
  return JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
}
function exchange<T>(method: string, args: unknown[], taskId: string): Promise<T> {
  const seq = ++sequence, requestId = panelId + '-' + seq
  const meta = {panelId, generation, taskId, requestId, sequence:seq}
  const source = 'PixelTrace.call(' + literal(method) + ',' + literal(args) + ',' + literal(meta) + ')'
  return new Promise((resolve, reject) => {
    let settled = false
    let queried = false
    const log = (event: string, state: string, error = '') => write(taskId, event, state, error, requestId, method)
    const finish = (reply?: T, failure?: Error) => {
      if (settled) return
      settled = true
      window.clearTimeout(probe)
      window.clearTimeout(deadline)
      try { log(failure ? 'promise.rejected' : 'promise.resolved', failure ? 'failed' : 'completed', failure?.message) }
      catch (error) { reject(error); return }
      if (failure) reject(failure)
      else resolve(reply as T)
    }
    const receive = (raw: string, recovered = false) => {
      try {
        if (settled) { log('callback.ignored', 'stale'); return }
        log(recovered ? 'response.recovered' : 'cep.callback', 'received')
        let reply
        try {
          if (!raw || raw === 'EvalScript error.') throw Error('AE 脚本未返回有效回执。')
          reply = JSON.parse(raw)
          if (reply?.requestId !== requestId || reply?.taskId !== taskId || typeof reply.ok !== 'boolean')
            throw Error('AE 响应标识或格式与请求不一致。')
        } catch (error) {
          if (recovered) throw error
          log('callback.invalid', 'waiting', String(error))
          queryStatus()
          return
        }
        if (reply.traceFailed) log('host.trace.failed', 'degraded', 'AE 宿主日志写入不完整。')
        if (!reply.ok) throw Error(reply.error || 'AE 请求失败。')
        finish(reply.value)
      } catch (error) { finish(undefined, error instanceof Error ? error : Error(String(error))) }
    }
    // A slow native render can block the host queue. Query only the receipt
    // of the original request. Never send begin/step/finish a second time.
    function queryStatus() {
      if (settled || queried) return
      queried = true
      try {
        log('request.status.sent', 'waiting')
        cs().evalScript('PixelTrace.requestStatus(' + literal(meta) + ')', raw => {
          if (settled) return
          try {
            const status = JSON.parse(raw)
            if (status.requestId !== requestId || status.taskId !== taskId) throw Error('AE 状态响应标识不符。')
            log('request.status.received', status.state)
            if (status.state === 'completed') receive(status.response, true)
            else finish(undefined, Error('AE 无法确认原请求已完成，已停止分析。请刷新并检查未结束的会话。'))
          } catch (error) { finish(undefined, error instanceof Error ? error : Error(String(error))) }
        })
      } catch (error) { finish(undefined, Error(String(error))) }
    }
    const probe = window.setTimeout(queryStatus, 5000)
    const deadline = window.setTimeout(() => finish(undefined,
      Error('AE 未返回请求或状态回执。请在宿主空闲后刷新并检查未结束的会话。')), method === 'step' ? 300000 : 60000)
    try { log('request.sent', 'sent'); cs().evalScript(source, receive) }
    catch (error) { finish(undefined, Error(String(error))) }
  })
}

export function connect(): Promise<void> {
  init()
  if (!ready) {
    ready = exchange<{protocol:number} & HostContext>('hello', [], panelId).then(hello => {
      if (hello.protocol !== 1) throw Error('面板与 AE 通信版本不一致，请重新打开 AE。')
      hostContext = {aeVersion:hello.aeVersion,saved:hello.saved,projectName:hello.projectName}
      connectedAt = Date.now()
      write(panelId, 'host.connected', 'ready')
    }).catch(error => { ready = undefined; throw error })
  }
  return ready
}
export function reconnect() {
  ready = undefined
  return connect()
}
export async function call<T>(method: string, args: unknown[] = [], task?: TraceTask): Promise<T> {
  await connect()
  if (task?.cancelled && method !== 'finish') throw Error('分析已取消。')
  return exchange<T>(method, args, task?.id ?? panelId)
}
