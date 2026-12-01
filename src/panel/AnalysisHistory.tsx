import { useEffect, useMemo, useState } from 'react'
import type { Analysis, Snapshot } from './session'
import { cs, nativeRequire } from './bridge'
import { PRODUCT_VERSION } from './product'
import { cachedDerivedPng } from './settings'
import type { Region } from '../features/difference-engine'
import { capture, compareSnapshots, statusNames, type AttemptRecord, type ImageKind, type SortBy, type TraceSnapshot } from '../features/snapshots/model'
import { recordIdentity, snapshotStore } from '../features/snapshots/store'
import { reportCSV, reportJSON, reportHTML, renderEvidence } from '../features/snapshots/report'
import './history.css'

export type { AttemptRecord } from '../features/snapshots/model'
type ExportKind = 'html' | 'json' | 'csv' | ImageKind
interface Props {
  historyDir:string; analysis:Analysis|null; snapshot:Snapshot|null; region:Region
  global:boolean; threshold:number; sortBy:SortBy; activeId:number; attempt:AttemptRecord|null
}
const imageLabels = {difference:'差异图', heatmap:'热力图', comparison:'原图 / 消融并排图'}
const runKeys = new WeakMap<Analysis,string>()
function livePNG(analysis:Analysis, id:number, kind:ImageKind) {
  const req = nativeRequire()
  if (!runKeys.has(analysis)) runKeys.set(analysis, recordIdentity(req).id)
  const key = ['snapshot-png-v1',runKeys.get(analysis),id,kind].join('-')
  return cachedDerivedPng(key, () => {
    const codec = req(cs().getSystemPath('extension')+'/node_modules/pngjs/lib/png-sync.js')
    const buf = req('buffer').Buffer
    return renderEvidence(analysis,id,kind,{
      read:bytes => codec.read(buf.from(bytes.buffer,bytes.byteOffset,bytes.byteLength)),
      write:frame => codec.write({...frame,data:buf.from(frame.data.buffer,frame.data.byteOffset,frame.data.byteLength)}),
    })
  })
}
function asBase64(bytes:Uint8Array):string { return nativeRequire()('buffer').Buffer.from(bytes).toString('base64') }
function chooseDirectory():string {
  type DirectoryDialog = {fs?:{showOpenDialog:(multiple:boolean, directory:boolean, title:string, initial:string, types:string[])=>{err:number;data:string[]}}}
  const cep = (window as Window & {cep?:DirectoryDialog}).cep
  if (!cep?.fs?.showOpenDialog) throw Error('请在导出目录输入框填写本地绝对路径。')
  const answer = cep.fs.showOpenDialog(false,true,'选择报告导出目录','',[])
  if (answer.err) throw Error('目录选择失败，CEP 错误 '+answer.err)
  return answer.data[0] || ''
}
async function writeExport(directory:string, stem:string, ext:string, data:string|Uint8Array) {
  const req = nativeRequire(), fs = req('fs').promises, path = req('path')
  if (!path.isAbsolute(directory) || !(await fs.stat(directory)).isDirectory()) throw Error('请选择已存在的绝对路径目录。')
  // Exclusive creation preserves older exports, including concurrent exports.
  const filename = path.join(directory,stem+'-'+req('crypto').randomBytes(4).toString('hex')+'.'+ext)
  const file = await fs.open(filename,'wx')
  try { await file.writeFile(data) }
  catch (e) { await file.close(); await fs.unlink(filename); throw e }
  await file.close()
  return filename as string
}
const stamp = (s:TraceSnapshot) => new Date(s.analyzedAt).toLocaleString()
const selectionLabel = (s:TraceSnapshot) => [stamp(s),s.project.name,s.comp.name,s.id.slice(0,6)].join(' · ')
function SnapshotDetail({s}:{s:TraceSnapshot}) {
  const {comp:c,performance:p,parameters:q} = s
  const r = q.region
  return <div className="history-detail"><h3>{c.name}</h3>
    <p>{s.project.name} · {stamp(s)} · {statusNames[s.status]}<br/>{c.width} × {c.height} · {c.time.toFixed(3)} s · {r ? '选区 ('+r.x+', '+r.y+') '+r.width+' × '+r.height : '全画面'} · 阈值 {q.threshold} · {q.sortBy==='mad'?'按平均差异':'按变化占比'}<br/>AE {s.aeVersion} · PixelTrace {s.productVersion} · 用时 {(p.elapsedMs/1000).toFixed(2)} 秒 · 已完成 {p.completedFrames}/{p.plannedFrames} 帧</p>
    <div className="history-scroll"><table><thead><tr>{['排名','图层','状态','平均差异','变化占比','最大差异'].map(v=><th key={v}>{v}</th>)}</tr></thead>
      <tbody>{s.layers.slice().sort((a,b)=>(a.rank??Infinity)-(b.rank??Infinity)||a.index-b.index).map(l=><tr key={l.id}><td>{l.rank??'—'}</td><td>{l.name}</td><td title={l.reason}>{statusNames[l.status]}</td><td>{l.metrics?.meanAbsoluteDifference.toFixed(2)??'—'}</td><td>{l.metrics?(l.metrics.changedPixelRatio*100).toFixed(2)+'%':'—'}</td><td>{l.metrics?.maximumDifference??'—'}</td></tr>)}</tbody></table></div>
    {[...s.errors,...s.warnings].map((v,i)=><p className="history-warning" key={i}>{v}</p>)}
  </div>
}
function Comparison({a,b}:{a:TraceSnapshot;b:TraceSnapshot}) {
  const result = useMemo(()=>compareSnapshots(a,b),[a,b])
  const signed = (n:number,places=0) => (n>0?'+':'')+n.toFixed(places)
  return <section className="history-detail"><h3>对比结果</h3>
    {result.identityReason && <p>{result.identityReason}。无法建立图层映射。</p>}
    {!!result.reasons.length && <p className="history-warning">影响指标不可直接比较 · {result.reasons.join('、')}</p>}
    {result.rankReasons.length>0 && <p>排名不可直接比较 · {result.rankReasons.join('、')}</p>}
    <p>{result.elapsedDelta===null?'耗时不可直接比较 · '+result.workReasons.join('、'):'分析耗时变化 '+signed(result.elapsedDelta/1000,3)+' 秒'}</p>
    {!result.identityReason && <div className="history-scroll"><table><thead><tr>{['图层','状态 A → B','平均差异 Δ','变化占比 Δ','最大差异 Δ','变化像素 Δ','名次 Δ'].map(v=><th key={v}>{v}</th>)}</tr></thead>
      <tbody>{result.rows.map(({old,next,delta,rankDelta})=><tr key={old.id}><td>{next && old.name!==next.name ? old.name+' → '+next.name : old.name}</td><td>{statusNames[old.status]} → {next?statusNames[next.status]:'已移除'}</td><td>{delta?signed(delta.mad,3):'—'}</td><td>{delta?signed(delta.ratio*100,3)+' 个百分点':'—'}</td><td>{delta?signed(delta.max):'—'}</td><td>{delta?signed(delta.changedPixels):'—'}</td><td>{rankDelta!==null?signed(rankDelta):'—'}</td></tr>)}
      {result.added.map(l=><tr key={l.id}><td>{l.name}</td><td>新增 → {statusNames[l.status]}</td><td colSpan={5}>—</td></tr>)}</tbody></table></div>}
  </section>
}
export function AnalysisHistory(props:Props) {
  const [mode,setMode] = useState<'current'|'records'|'compare'>('current')
  const [records,setRecords] = useState<TraceSnapshot[]>([])
  const [issues,setIssues] = useState<string[]>([])
  const [reload,setReload] = useState(0)
  const [selected,setSelected] = useState(''), [other,setOther] = useState('')
  const [project,setProject] = useState(''), [comp,setComp] = useState('')
  const [descending,setDescending] = useState(true)
  const [keepDiff,setKeepDiff] = useState(false), [keepHeat,setKeepHeat] = useState(false)
  const [localLayer,setLocalLayer] = useState(props.activeId)
  const [destination,setDestination] = useState(''), [format,setFormat] = useState<ExportKind>('html')
  const [message,setMessage] = useState(''), [fault,setFault] = useState(''), [busy,setBusy] = useState(false)
  const [confirmDelete,setConfirmDelete] = useState('')
  const [preview,setPreview] = useState('')
  const [chosenImage,setChosenImage] = useState('')
  const store = () => snapshotStore(nativeRequire(),props.historyDir)
  useEffect(()=>{
    let active = true
    setRecords([]); setIssues([])
    const load = async () => store().list()
    load().then(({records,issues})=>{if(active){setRecords(records);setIssues(issues)}})
      .catch(e=>{if(active)setIssues([String(e)])})
    return ()=>{active=false}
  },[props.historyDir,reload])
  const projectKey = (s:TraceSnapshot) => s.project.key ?? '(unsaved)'
  const compKey = (s:TraceSnapshot) => projectKey(s)+'/'+s.comp.id
  const filtered = records.filter(s=>(!project||projectKey(s)===project)&&(!comp||compKey(s)===comp))
    .sort((a,b)=>(descending?-1:1)*(Date.parse(a.analyzedAt)-Date.parse(b.analyzedAt) || a.id.localeCompare(b.id)))
  const record = filtered.find(s=>s.id===selected) ?? filtered[0]
  const second = filtered.find(s=>s.id===other && s.id!==record?.id) ?? filtered.find(s=>s.id!==record?.id)
  const live = props.analysis
  const layerId = live?.results.some(r=>r.layer.id===localLayer) ? localLayer : live?.results[0]?.layer.id
  const imageKey = (e:{kind:string;layerId:number}) => e.kind+'-'+e.layerId
  const entry = record?.evidence.find(e=>imageKey(e)===chosenImage) ?? record?.evidence[0]
  useEffect(()=>{
    let active=true
    setPreview('')
    if(mode==='records' && record && entry){
      store().image(record.id,entry).then(bytes=>{if(active)setPreview('data:image/png;base64,'+asBase64(bytes))})
        .catch(e=>{if(active)setFault(String(e))})
    }
    return ()=>{active=false}
  },[mode,props.historyDir,record?.id,entry?.kind,entry?.layerId])
  function current() {
    const source = live?.snapshot ?? props.snapshot
    if (!source || !props.attempt) throw Error('请先在工作台完成或结束一次分析。')
    return capture({...props,snapshot:source,analysis:live,attempt:props.attempt,productVersion:PRODUCT_VERSION,
      ...recordIdentity(nativeRequire(),source.saved ? source.projectPath : undefined),savedAt:new Date().toISOString()})
  }
  async function act(fn:()=>Promise<void>) {
    if (busy) return
    setBusy(true);setMessage('');setFault('')
    try {await fn()} catch(e){setFault(e instanceof Error?e.message:String(e))} finally{setBusy(false)}
  }
  async function save(){
    const s=current()
    if(live && layerId!==undefined){
      if(keepDiff)s.evidence.push({layerId,kind:'difference'})
      if(keepHeat)s.evidence.push({layerId,kind:'heatmap'})
    }
    await store().save(s,e=>livePNG(live!,e.layerId,e.kind))
    setSelected(s.id);setProject('');setComp('');setMode('records');setReload(i=>i+1);setMessage('快照已保存在本机。')
  }
  async function exportFile(){
    const folder=destination.trim()||chooseDirectory()
    if(!folder)return
    setDestination(folder)
    const s=mode==='current'?current():record
    if(!s)throw Error('请先选择快照。')
    let data:string|Uint8Array, extension:string=format, suffix=''
    if(format==='html'){
      const images:{name:string;base64:string}[]=[]
      if(mode==='current' && live && layerId!==undefined){
        images.push({name:s.layers.find(l=>l.id===layerId)!.name,base64:asBase64(livePNG(live,layerId,'heatmap'))})
      }else{
        for(const image of s.evidence.filter(e=>e.kind==='heatmap'))images.push({
          name:s.layers.find(l=>l.id===image.layerId)!.name,base64:asBase64(await store().image(s.id,image))})
      }
      data=reportHTML(s,images)
    }else if(format==='json')data=reportJSON(s)
    else if(format==='csv')data=reportCSV(s)
    else{
      if(mode==='current'&&live&&layerId!==undefined){data=livePNG(live,layerId,format);suffix='-'+format+'-'+layerId}
      else if(entry&&entry.kind===format){data=await store().image(s.id,entry);suffix='-'+entry.kind+'-'+entry.layerId}
      else throw Error('该快照未保留此图像。')
      extension='png'
    }
    const file=await writeExport(folder,'PixelTrace-'+s.id+suffix,extension,data)
    setMessage('已导出到 '+file)
  }
  async function remove(){
    if(!record || record.id!==confirmDelete)return
    await store().remove(record.id);setConfirmDelete('');setReload(i=>i+1);setMessage('已删除选中快照及其保存的图像。')
  }
  const canCurrent=!!props.attempt && !!(live?.snapshot ?? props.snapshot)
  const pngKinds:ImageKind[]=mode==='current'&&live ? ['difference','heatmap','comparison'] : mode==='records'&&entry?[entry.kind]:[]
  const canExport=mode==='current'?canCurrent:!!record
  return <section className="history-page" aria-label="分析快照与导出">
    <header><div><h2>分析快照与导出</h2><p>保存当前采样条件、图层影响和运行记录。</p></div></header>
    <nav aria-label="快照视图">{(['current','records','compare'] as const).map((key,i)=><button key={key} disabled={busy} aria-pressed={mode===key} onClick={()=>{setMode(key);setFormat('html');setFault('');setMessage('');setConfirmDelete('')}}>{['当前分析','历史记录','快照对比'][i]}</button>)}</nav>
    {mode==='current' && (canCurrent ? <section className="history-detail"><h3>{(live?.snapshot??props.snapshot)?.name}</h3><p>{statusNames[props.attempt!.status]} · {props.attempt!.candidateIds.length} 个候选图层 · {(props.attempt!.elapsedMs/1000).toFixed(2)} 秒</p>
      {live&&<><label>图像对应图层<select value={layerId} onChange={e=>setLocalLayer(Number(e.target.value))}>{live.results.map(r=><option value={r.layer.id} key={r.layer.id}>{r.layer.index} · {r.layer.name}</option>)}</select></label>
      <div className="history-fields"><label><input type="checkbox" checked={keepDiff} onChange={e=>setKeepDiff(e.target.checked)}/>保留此层差异图</label>
      <label><input type="checkbox" checked={keepHeat} onChange={e=>setKeepHeat(e.target.checked)}/>保留此层热力图</label></div></>}
      <button className="primary" disabled={busy} data-testid="snapshot-save" onClick={()=>void act(save)}>保存本次快照</button>
    </section>:<p className="history-empty">在工作台运行一次分析，即可保存快照或导出结果。</p>)}
    {mode!=='current'&&<><div className="history-fields"><label>工程<select value={project} onChange={e=>{setProject(e.target.value);setComp('')}}><option value="">全部工程</option>
      {Array.from(new Map(records.map(s=>[projectKey(s),s.project.name]))).map(([key,name])=><option key={key} value={key}>{name}{key!=='(unsaved)'?' · '+key.slice(0,6):''}</option>)}</select></label>
      <label>合成<select value={comp} onChange={e=>setComp(e.target.value)}><option value="">全部合成</option>{Array.from(new Map(records.filter(s=>!project||projectKey(s)===project).map(s=>[compKey(s),s]))).map(([key,s])=><option key={key} value={key}>{s.comp.name} · #{s.comp.id}</option>)}</select></label>
      <label>分析时间<select value={descending?'desc':'asc'} onChange={e=>setDescending(e.target.value==='desc')}><option value="desc">最新在前</option><option value="asc">最早在前</option></select></label></div>
      {record?<label>{mode==='compare'?'快照 A':'选择快照'}<select value={record.id} onChange={e=>{setSelected(e.target.value);setConfirmDelete('');setFormat('html')}}>{filtered.map(s=><option key={s.id} value={s.id}>{selectionLabel(s)}</option>)}</select></label>:<p className="history-empty">当前条件下没有已保存的记录。</p>}</>}
    {mode==='compare'&&record&&(second?<><label>快照 B<select value={second.id} onChange={e=>setOther(e.target.value)}>{filtered.filter(s=>s.id!==record.id).map(s=><option key={s.id} value={s.id}>{selectionLabel(s)}</option>)}</select></label><Comparison a={record} b={second}/></>:<p>需要两份快照才能比较。</p>)}
    {mode==='records'&&record&&<><SnapshotDetail s={record}/>
      {entry&&<div className="history-detail"><label>保存的图像<select value={imageKey(entry)} onChange={e=>{setChosenImage(e.target.value);setFormat('html')}}>{record.evidence.map(e=><option key={imageKey(e)} value={imageKey(e)}>{imageLabels[e.kind]} · {record.layers.find(l=>l.id===e.layerId)?.name}</option>)}</select></label>
        {preview&&<img className="history-preview" src={preview} alt={imageLabels[entry.kind]}/>}</div>}
      {confirmDelete===record.id ? <div className="history-fields"><span>删除此快照和随附图像？</span><button disabled={busy} onClick={()=>void act(remove)}>确认删除</button><button onClick={()=>setConfirmDelete('')}>返回</button></div>:
        <button disabled={busy} onClick={()=>setConfirmDelete(record.id)}>删除快照</button>}</>}
    {mode!=='compare'&&canExport&&<section className="history-export"><h3>导出</h3><div className="history-fields"><label>格式<select value={format} onChange={e=>setFormat(e.target.value as ExportKind)}>
      <option value="html">HTML 离线报告</option><option value="json">JSON 分析数据</option><option value="csv">CSV 图层排名</option>
      {pngKinds.map(k=><option key={k} value={k}>PNG · {imageLabels[k]}</option>)}</select></label>
      <label>导出目录<input value={destination} onChange={e=>setDestination(e.target.value)} placeholder="导出时选择文件夹"/></label>
      <button disabled={busy} data-testid="snapshot-export" onClick={()=>void act(exportFile)}>导出文件</button></div>
      {format==='html'&&<p>{mode==='current'&&live?'报告将嵌入所选图层的热力图。':record?.evidence.some(e=>e.kind==='heatmap')?'报告将嵌入保存的热力图。':'此记录未保留热力图，报告将注明图像缺失。'}</p>}</section>}
    {busy&&<p role="status">正在处理本地文件…</p>}{message&&<p role="status">{message}</p>}{fault&&<p className="history-warning" role="alert">{fault}</p>}
    {issues.length>0&&<details><summary>部分历史记录读取失败（{issues.length}）</summary>{issues.map(v=><p key={v}>{v}</p>)}</details>}
  </section>
}
