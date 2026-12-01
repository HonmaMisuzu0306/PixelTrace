import { nativeRequire } from './bridge'
import { PRODUCT_VERSION } from './product'

const knownEvents = new Set(['host.returned','request.status.received','promise.rejected','host.trace.failed',
  'task.end','task.interrupted','task.cleanup','callback.invalid','render.ended'])
const methods = new Set(['hello','pending','inspect','begin','step','finish','locate'])
const states = new Set(['failed','interrupted','incomplete','degraded','cancelled','waiting','unknown'])

export function errorCategory(message: string) {
  if (/表达式|expression/i.test(message)) return '表达式求值或一致性检查'
  if (/队列|queue/i.test(message)) return '渲染队列保护'
  if (/取消|cancel/i.test(message)) return '用户取消'
  if (/缓存|内存|预算|memory/i.test(message)) return '缓存预算'
  if (/目录|写入|权限|ENOSPC|EACCES/i.test(message)) return '本地存储'
  if (/回执|响应|连接|通信|CEP/i.test(message)) return 'CEP 通信'
  if (/素材|效果|代理/i.test(message)) return '合成依赖'
  return '其他错误'
}

export interface Health {
  connection:string
  busy:boolean
  orphan:boolean
  aeVersion?:string
  error:string
}

// Only bounded tails of this product's trace files are inspected. Free-form text
// can contain user paths, layer names and expressions; exports use fixed enums.
export function recentErrors() {
  const req = nativeRequire(), fs = req('fs'), path = req('path')
  const dir = path.join(req('process').env.APPDATA, 'PixelTrace', 'traces')
  const rows: {timestamp:number; event:string; method:string; state:string; category:string; detail:string}[] = []
  if (!fs.existsSync(dir)) return rows
  const files = fs.readdirSync(dir).filter((n:string) => /^p-[0-9a-f]{24}-(panel|host)\.jsonl$/.test(n))
    .map((n:string) => ({file:path.join(dir,n), st:fs.lstatSync(path.join(dir,n))}))
    .filter((f:{st:{isFile:()=>boolean}}) => f.st.isFile())
    .sort((a:{st:{mtimeMs:number}},b:{st:{mtimeMs:number}}) => b.st.mtimeMs - a.st.mtimeMs).slice(0,8)
  for (const {file,st} of files) {
    const fd = fs.openSync(file,'r')
    try {
      const length = Math.min(65536, st.size), buffer = req('buffer').Buffer.alloc(length)
      const count = fs.readSync(fd,buffer,0,length,st.size - length)
      for (const line of buffer.toString('utf8',0,count).split('\n')) {
        let r
        try { r = JSON.parse(line) } catch { continue }
        if (!r || !knownEvents.has(r.event) || !states.has(r.state) || !Number.isFinite(r.timestamp)) continue
        const detail = String(r.error || '').slice(0,1500)
        rows.push({timestamp:r.timestamp, event:r.event, state:r.state, method:methods.has(r.method) ? r.method : '', category:errorCategory(detail), detail})
      }
    } finally { fs.closeSync(fd) }
  }
  return rows.sort((a,b) => b.timestamp-a.timestamp).slice(0,20)
}

export function diagnosticPackage(health:Health, cacheBytes:number, tempCount:number, rows:ReturnType<typeof recentErrors>) {
  const req = nativeRequire(), os = req('os'), proc = req('process')
  return {
    schemaVersion:1, product:'PixelTrace', version:PRODUCT_VERSION, createdAt:new Date().toISOString(),
    system:os.platform() + ' ' + os.release(), architecture:os.arch(), cepNode:proc.versions.node,
    chromium:proc.versions.chrome || null, aeVersion:/^[0-9.x]+$/i.test(health.aeVersion || '') ? health.aeVersion : null,
    cepAvailable:!!window.__adobe_cep__, activeTask:health.busy, pendingHostSession:health.orphan,
    connection:['AE 已连接','正在连接 AE','连接异常','AE 未启动'].includes(health.connection) ? health.connection : '未知',
    latestError:health.error ? errorCategory(health.error) : null, cacheBytes, temporaryFolders:tempCount,
    events:rows.map(({timestamp,event,method,state,category}) => ({timestamp,event,method,state,category})),
  }
}

export function writeDiagnostics(data:ReturnType<typeof diagnosticPackage>) {
  const req = nativeRequire(), fs = req('fs'), path = req('path')
  const dir = path.join(req('process').env.APPDATA, 'PixelTrace', 'Diagnostics')
  fs.mkdirSync(dir, {recursive:true})
  const target = path.join(dir,'PixelTrace-' + req('crypto').randomBytes(10).toString('hex') + '.json')
  fs.writeFileSync(target,JSON.stringify(data,null,2),{flag:'wx'})
  return target
}
