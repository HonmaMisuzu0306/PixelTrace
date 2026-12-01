import type { Evidence, TraceSnapshot } from './model'

export const idPattern = /^[a-f0-9]{32}$/
const finite = (v:unknown) => typeof v === 'number' && Number.isFinite(v)
const integer = (v:unknown, min:number) => typeof v === 'number' && Number.isSafeInteger(v) && v >= min
const string = (v:unknown) => typeof v === 'string'
const strings = (v:unknown) => Array.isArray(v) && v.every(string)
const date = (v:unknown) => typeof v === 'string' && /^\d{4}-\d\d-\d\dT.+(?:Z|[+-]\d\d:\d\d)$/.test(v) && Number.isFinite(Date.parse(v))
const validStatuses = ['influence','zero','unanalysed','excluded','uncertain','failed','cancelled']
export const evidenceName = (image: Evidence) => image.kind + '-' + image.layerId + '.png'

// File data crosses a trust boundary. A newer reader must explicitly opt in to a
// new schema before it can display, export or delete records written by it.
export function readMetadata(raw: string, id: string): TraceSnapshot {
  const s = JSON.parse(raw)
  if (s?.format !== 'PixelTrace.AnalysisSnapshot') throw Error('不是 PixelTrace 分析快照。')
  if (s.schemaVersion !== 1) throw Error('暂不支持快照 Schema ' + String(s.schemaVersion) + '。请使用对应版本打开。')
  if (s.id !== id || !idPattern.test(id)) throw Error('快照 ID 与目录不一致。')
  const c = s.comp, p = s.parameters, t = s.performance, r = p?.region
  const invalid = () => Error('快照字段无效或不完整。')
  if (!date(s.analyzedAt) || !date(s.savedAt) || !string(s.aeVersion) || !string(s.productVersion)
    || !string(s.project?.name) || !(s.project.key === null || typeof s.project.key === 'string' && /^[0-9a-f]{64}$/.test(s.project.key))
    || !string(c?.name) || !integer(c.id, 1) || !integer(c.width, 1) || !integer(c.height, 1)
    || !finite(c.time) || !finite(c.displayStartTime) || !finite(c.frameDuration) || c.frameDuration <= 0 || !finite(c.pixelAspect) || c.pixelAspect <= 0
    || !integer(p?.threshold, 0) || p.threshold > 255 || !['mad','coverage'].includes(p.sortBy)
    || !(r === null || r && integer(r.x,0) && integer(r.y,0) && integer(r.width,1) && integer(r.height,1)
      && r.x + r.width <= c.width && r.y + r.height <= c.height)
    || !finite(t?.elapsedMs) || t.elapsedMs < 0 || !integer(t.completedFrames,0) || !integer(t.plannedFrames,1) || t.completedFrames > t.plannedFrames
    || !['completed','failed','uncertain','cancelled'].includes(s.status) || !strings(s.errors) || !strings(s.warnings)
    || !Array.isArray(s.layers) || !Array.isArray(s.evidence)) throw invalid()
  const ids = new Set<number>(), measured = new Set<number>(), ranks = new Set<number>()
  for (const l of s.layers) {
    if (!integer(l?.id,1) || ids.has(l.id) || !integer(l.index,1) || !string(l.name) || !string(l.kind) || !string(l.reason)
      || typeof l.candidate !== 'boolean' || !validStatuses.includes(l.status)) throw invalid()
    ids.add(l.id)
    if (l.status === 'influence' || l.status === 'zero') {
      const m = l.metrics
      if (s.status !== 'completed' || !l.candidate || !integer(l.rank,1) || ranks.has(l.rank) || !m
        || !finite(m.meanAbsoluteDifference) || m.meanAbsoluteDifference < 0 || m.meanAbsoluteDifference > 255
        || !integer(m.maximumDifference,0) || m.maximumDifference > 255 || (l.status === 'zero') !== (m.maximumDifference === 0)
        || !integer(m.changedPixels,0) || !integer(m.pixelCount,1) || m.changedPixels > m.pixelCount
        || m.pixelCount !== (r ? r.width*r.height : c.width*c.height) || m.changedPixelRatio !== m.changedPixels/m.pixelCount) throw invalid()
      measured.add(l.id); ranks.add(l.rank)
    } else if (l.metrics !== null || l.rank !== null) throw invalid()
  }
  if (t.plannedFrames !== s.layers.filter((layer:{candidate:boolean}) => layer.candidate).length + 1
    || (s.status === 'completed' && (t.completedFrames !== t.plannedFrames || measured.size !== t.completedFrames - 1))
    || [...ranks].some(rank => rank > measured.size)) throw invalid()
  const images = new Set<string>()
  for (const img of s.evidence) {
    if (!img || !measured.has(img.layerId) || !['difference','heatmap'].includes(img.kind) || images.has(evidenceName(img))) throw invalid()
    images.add(evidenceName(img))
  }
  return s
}

type Require = (name: string) => any
export function recordIdentity(req: Require, projectPath?: string) {
  const path = req('path'), crypto = req('crypto')
  return { id: crypto.randomBytes(16).toString('hex') as string,
    projectKey: projectPath ? crypto.createHash('sha256').update(path.win32.normalize(projectPath).toLowerCase()).digest('hex') as string : null }
}

export function snapshotStore(req: Require, root: string) {
  const fs = req('fs').promises, path = req('path')
  if (!path.isAbsolute(root)) throw Error('请在设置中指定绝对路径作为历史记录目录。')
  function dir(id: string) {
    if (!idPattern.test(id)) throw Error('快照 ID 无效。')
    return path.join(root, 'pt-' + id)
  }
  async function regular(filename:string) {
    if (!(await fs.lstat(filename)).isFile()) throw Error('拒绝访问链接或非普通文件。')
  }
  async function load(id:string) {
    const folder = dir(id)
    if (!(await fs.lstat(folder)).isDirectory()) throw Error('快照目录不是普通目录。')
    const meta = path.join(folder, 'snapshot.json')
    await regular(meta)
    return readMetadata(await fs.readFile(meta, 'utf8'), id)
  }
  async function save(s:TraceSnapshot, makeImage:(e:Evidence)=>Uint8Array) {
    const target = dir(s.id)
    const raw = JSON.stringify(s, null, 2)
    readMetadata(raw, s.id)
    await fs.mkdir(root, {recursive:true})
    try { await fs.lstat(target); throw Error('已有同 ID 的快照。') }
    catch (error) { if ((error as {code?:string}).code !== 'ENOENT') throw error }
    const temp = await fs.mkdtemp(path.join(root, '.pt-writing-'))
    const owned: string[] = []
    try {
      for (const evidence of s.evidence) {
        const bytes = makeImage(evidence)
        const file = path.join(temp, evidenceName(evidence))
        owned.push(file)
        await fs.writeFile(file, bytes, {flag:'wx'})
      }
      const file = path.join(temp, 'snapshot.json')
      owned.push(file)
      await fs.writeFile(file, raw, {flag:'wx'})
      await fs.rename(temp,target)
    } catch (err) {
      for (const file of owned) await fs.unlink(file).catch((error:{code:string}) => { if (error.code !== 'ENOENT') throw error })
      await fs.rmdir(temp)
      throw err
    }
  }
  async function list() {
    const records:TraceSnapshot[] = [], issues:string[] = []
    let entries: string[]
    try { entries = await fs.readdir(root) } catch (e) {
      if ((e as {code?:string}).code === 'ENOENT') return {records,issues}
      throw e
    }
    for (const name of entries.filter(n => /^pt-[a-f0-9]{32}$/.test(n))) {
      try { records.push(await load(name.slice(3))) }
      catch (e) { issues.push(name + ' · ' + String(e)) }
    }
    return {records,issues}
  }
  async function image(id:string, entry:Evidence):Promise<Uint8Array> {
    const s = await load(id)
    if (!s.evidence.some(e => e.layerId === entry.layerId && e.kind === entry.kind)) throw Error('此快照未保存所选图像。')
    const file = path.join(dir(id), evidenceName(entry))
    await regular(file)
    const bytes = await fs.readFile(file)
    if (bytes.length < 33 || bytes.toString('hex',0,8) !== '89504e470d0a1a0a' ||
      bytes.readUInt32BE(16) !== s.comp.width || bytes.readUInt32BE(20) !== s.comp.height) throw Error('快照图像损坏或尺寸不符。')
    return bytes
  }
  async function remove(id:string) {
    const s = await load(id), folder = dir(id)
    const names = ['snapshot.json', ...s.evidence.map(evidenceName)]
    const actual:string[] = await fs.readdir(folder)
    if (actual.some(name => !names.includes(name))) throw Error('目录中含快照以外的文件。请先移出这些文件。')
    for (const name of actual) await regular(path.join(folder, name))
    // Unpublish atomically so a concurrent history scan never reads a partial snapshot.
    const deleting = path.join(root, '.pt-deleting-' + id + '-' + req('crypto').randomBytes(6).toString('hex'))
    await fs.rename(folder, deleting)
    // Keep metadata until the last step. If an antivirus scanner locks an image,
    // restore the visible record so the user can retry the same deletion.
    try {
      for (const name of actual.filter(name => name !== 'snapshot.json')) await fs.unlink(path.join(deleting,name))
      await fs.unlink(path.join(deleting,'snapshot.json'))
      await fs.rmdir(deleting)
    } catch (error) {
      try {
        await fs.writeFile(path.join(deleting,'snapshot.json'),JSON.stringify(s,null,2),{flag:'wx'})
      } catch (e) { if ((e as {code?:string}).code !== 'EEXIST') throw e }
      await fs.rename(deleting,folder)
      throw error
    }
  }
  return {save, load, list, remove, image}
}
