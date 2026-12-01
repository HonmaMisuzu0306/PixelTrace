import { nativeRequire } from './bridge'

export interface Preferences {
  theme: 'graphite' | 'contrast'
  cacheDir: string
  renderTempDir: string
  historyDir: string
  maxCacheMiB: number
}

const KEY = 'pixeltrace.settings.v1'
const STAMP = '.pixeltrace-derived-cache-v1'
const CACHE_FILE = /^pt-[a-f0-9]{64}\.png$/
const PART_FILE = /^pt-[a-f0-9]{64}\.[a-f0-9]{24}\.part$/

export function getRuntimeSettings(): Preferences {
  let base = ''
  try {
    const req = nativeRequire()
    base = req('path').join(req('process').env.APPDATA, 'PixelTrace')
  } catch { /* The welcome page can also explain a missing CEP runtime. */ }
  const defaults: Preferences = {
    theme:'graphite', cacheDir:base && base + '\\DerivedCache', renderTempDir:'',
    historyDir:base && base + '\\History', maxCacheMiB:256,
  }
  let saved: Partial<Preferences> = {}
  try { saved = JSON.parse(window.localStorage.getItem(KEY) || '{}') || {} } catch { /* Use defaults on older settings. */ }
  const settings = {...defaults}
  for (const key of ['cacheDir','historyDir','renderTempDir'] as const) {
    if (typeof saved[key] === 'string' && /^[a-z]:[\\/]/i.test(saved[key]!)) settings[key] = saved[key]!
  }
  if (saved.theme === 'contrast') settings.theme = 'contrast'
  if (Number.isInteger(saved.maxCacheMiB) && saved.maxCacheMiB! >= 32 && saved.maxCacheMiB! <= 256) settings.maxCacheMiB = saved.maxCacheMiB!
  if (typeof document !== 'undefined' && document.documentElement?.dataset) document.documentElement.dataset.theme = settings.theme
  return settings
}

export function savePreferences(settings: Preferences) {
  const req = nativeRequire(), fs = req('fs'), path = req('path')
  if (!Number.isInteger(settings.maxCacheMiB) || settings.maxCacheMiB < 32 || settings.maxCacheMiB > 256) {
    throw Error('请输入 32 至 256 之间的整数 MiB。')
  }
  const distinct = new Set<string>()
  for (const value of [settings.cacheDir, settings.historyDir, settings.renderTempDir].filter(Boolean)) {
    if (!/^[a-z]:[\\/]/i.test(value) || path.parse(value).root === path.resolve(value)) throw Error('请选择本机磁盘中的子目录。')
    fs.mkdirSync(value, {recursive:true})
    const stat = fs.lstatSync(value)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('请选择可写的本地目录。')
    fs.accessSync(value, fs.constants.W_OK)
    const real = fs.realpathSync(value).toLowerCase()
    if (distinct.has(real)) throw Error('请为缓存、历史和临时文件分别选择目录。')
    distinct.add(real)
  }
  if (!settings.cacheDir || !settings.historyDir) throw Error('请填写缓存与历史目录。')
  openCache(settings.cacheDir, true)
  if (!trimCache(settings.cacheDir, settings.maxCacheMiB * 1024 * 1024)) {
    throw Error('缓存文件正在写入，请稍后再调整容量。')
  }
  window.localStorage.setItem(KEY, JSON.stringify(settings))
  getRuntimeSettings()
}

function openCache(dir: string, create: boolean) {
  const req = nativeRequire(), fs = req('fs'), path = req('path')
  if (!dir) throw Error('缓存目录不可用。')
  if (!fs.existsSync(dir) && !create) return false
  if (create) fs.mkdirSync(dir, {recursive:true})
  if (fs.lstatSync(dir).isSymbolicLink()) throw Error('缓存目录不能是链接。')
  const marker = path.join(dir, STAMP)
  if (!fs.existsSync(marker)) {
    if (!create) return false
    if (fs.readdirSync(dir).length) throw Error('缓存需要一个空目录或已有 PixelTrace 缓存目录。')
    fs.writeFileSync(marker, 'PixelTrace derived PNG cache v1\n', {flag:'wx'})
  }
  if (!fs.lstatSync(marker).isFile() || fs.lstatSync(marker).size !== 32 || fs.readFileSync(marker,'utf8') !== 'PixelTrace derived PNG cache v1\n') {
    throw Error('无法确认缓存目录的归属。')
  }
  return true
}

function renderJournal(token?:string) {
  const req = nativeRequire(), path = req('path')
  const root = path.join(req('process').env.APPDATA,'PixelTrace','RenderJournal')
  if (!token) return root
  if (!/^\d{10,16}_\d{1,10}$/.test(token)) throw Error('临时会话标识无效。')
  return path.join(root,token + '.json')
}

export function recordRenderFolder(folder:string, token:string) {
  try {
    const req = nativeRequire(), fs = req('fs'), path = req('path')
    if (path.basename(folder) !== '__PIXELTRACE_TMP__' + token) return
    const st = fs.lstatSync(folder, {bigint:true})
    if (!st.isDirectory() || st.ino <= 0 || !st.birthtimeNs) return
    fs.mkdirSync(renderJournal(), {recursive:true})
    fs.writeFileSync(renderJournal(token),JSON.stringify({folder, token, created:Date.now(),
      inode:String(st.ino), birth:String(st.birthtimeNs), device:String(st.dev)}), {flag:'wx'})
  } catch { /* Host ownership and normal cleanup work without this optional recovery record. */ }
}

export function forgetCleanFolder(folder:string | undefined, token:string) {
  if (!folder) return
  try {
    const fs = nativeRequire()('fs')
    if (!fs.existsSync(folder)) fs.unlinkSync(renderJournal(token))
  } catch { /* An old record can be pruned during explicit maintenance. */ }
}

export function renderFolderInventory(clean = false) {
  const req = nativeRequire(), fs = req('fs'), path = req('path'), base = renderJournal()
  let present = 0, removed = 0
  if (!fs.existsSync(base)) return {present, removed}
  for (const name of fs.readdirSync(base)) {
    if (!/^\d{10,16}_\d{1,10}\.json$/.test(name)) continue
    const entry = path.join(base,name), st = fs.lstatSync(entry)
    if (!st.isFile() || st.size > 8192) continue
    let item
    try { item = JSON.parse(fs.readFileSync(entry,'utf8')) } catch { continue }
    if (!item || typeof item.folder !== 'string' || item.token + '.json' !== name ||
        !path.isAbsolute(item.folder) || path.basename(item.folder) !== '__PIXELTRACE_TMP__' + item.token) continue
    if (!fs.existsSync(item.folder)) { if (clean) fs.unlinkSync(entry); continue }
    const s = fs.lstatSync(item.folder,{bigint:true})
    if (!s.isDirectory() || !s.ino || String(s.ino) !== item.inode || String(s.birthtimeNs) !== item.birth || String(s.dev) !== item.device) continue
    present++
    if (!clean || !Number.isFinite(item.created) || Date.now() - item.created < 86400000) continue
    const names: string[] = fs.readdirSync(item.folder)
    if (!names.every(n => /^__PIXELTRACE_TMP__frame\d+_-?\d+\.png$/i.test(n) && fs.lstatSync(path.join(item.folder,n)).isFile())) continue
    for (const n of names) fs.unlinkSync(path.join(item.folder,n))
    fs.rmdirSync(item.folder)
    fs.unlinkSync(entry)
    removed++
  }
  return {present, removed}
}

export function cacheInventory(dir: string) {
  const req = nativeRequire(), fs = req('fs'), path = req('path')
  const files: {file:string; bytes:number; modified:number; partial:boolean}[] = []
  if (openCache(dir, false)) for (const name of fs.readdirSync(dir)) {
    if (!CACHE_FILE.test(name) && !PART_FILE.test(name)) continue
    const file = path.join(dir, name), stat = fs.lstatSync(file)
    if (stat.isFile()) files.push({file, bytes:stat.size, modified:stat.mtimeMs, partial:PART_FILE.test(name)})
  }
  return files
}

export function clearDerivedCache(dir: string) {
  const fs = nativeRequire()('fs')
  let removed = 0
  for (const entry of cacheInventory(dir)) {
    if (entry.partial && Date.now() - entry.modified < 86400000) continue
    fs.unlinkSync(entry.file)
    removed++
  }
  return removed
}

function trimCache(dir: string, limit: number) {
  const fs = nativeRequire()('fs')
  const entries = cacheInventory(dir).sort((a,b) => a.modified - b.modified)
  let total = entries.reduce((n,entry) => n + entry.bytes, 0)
  for (const entry of entries) {
    if (entry.partial && Date.now() - entry.modified < 86400000) continue
    if (entry.partial || total > limit) {
      try { fs.unlinkSync(entry.file) }
      catch (error) { if ((error as {code?:string}).code !== 'ENOENT') throw error }
      total -= entry.bytes
    }
  }
  return total <= limit
}

export function cachedDerivedPng(key: string, produce:()=>Uint8Array): Uint8Array {
  const {cacheDir, maxCacheMiB} = getRuntimeSettings()
  const req = nativeRequire(), fs = req('fs'), path = req('path'), crypto = req('crypto')
  const stem = 'pt-' + crypto.createHash('sha256').update(key).digest('hex')
  const target = path.join(cacheDir, stem + '.png')
  const budget = maxCacheMiB * 1024 * 1024
  try {
    openCache(cacheDir, true)
    if (fs.existsSync(target)) {
      const st = fs.lstatSync(target)
      if (st.isFile() && st.size <= budget) return fs.readFileSync(target)
    }
  } catch { return produce() }
  const bytes = produce()
  if (bytes.length > budget) return bytes
  let part = ''
  try {
    if (trimCache(cacheDir, budget - bytes.length)) {
      part = path.join(cacheDir, stem + '.' + crypto.randomBytes(12).toString('hex') + '.part')
      fs.writeFileSync(part, bytes, {flag:'wx'})
      fs.renameSync(part, target)
      part = ''
    }
  } catch { /* A full disk or competing panel does not prevent an export. */ }
  finally { if (part) { try { fs.unlinkSync(part) } catch { /* Expired parts are cleared by data management. */ } } }
  return bytes
}
