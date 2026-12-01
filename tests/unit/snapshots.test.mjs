import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { PNG } from 'pngjs'
import { buildDifference } from '../../src/features/difference-engine/index.ts'

const req=createRequire(import.meta.url)
const {build}=createRequire(req.resolve('vite/package.json'))('esbuild')
const {outputFiles}=await build({stdin:{contents:`
  export * from './src/features/snapshots/model'
  export * from './src/features/snapshots/report'
  export * from './src/features/snapshots/store'
`,resolveDir:process.cwd()},bundle:true,format:'esm',write:false,platform:'node'})
const {capture,compareSnapshots,readMetadata,recordIdentity,renderEvidence,
  reportHTML,reportCSV,reportJSON,snapshotStore}=await import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].contents).toString('base64'))
const root=path.join(process.cwd(),'evidence','phase0')
const fixture=JSON.parse(await fs.readFile(path.join(root,'phase.json'),'utf8'))
const manifest=fixture.render.frames
const baseline=PNG.sync.read(await fs.readFile(path.join(root,manifest[0].file)))
const results=await Promise.all(manifest.slice(1).map(async(frame,index)=>{
  const png=await fs.readFile(path.join(root,frame.file))
  return {layer:{id:frame.layerId,index:index+1,name:frame.name,kind:'AV',eligible:true,reason:'',selected:true},
    png,map:buildDifference(baseline,PNG.sync.read(png))}
}))
const shape=results.find(l=>l.layer.name==='Shape')
const snapshot={compId:fixture.comp.id,name:fixture.comp.name,time:fixture.comp.time,width:baseline.width,height:baseline.height,
  frameDuration:1/25,pixelAspect:1,displayStartTime:0,aeVersion:'25.6.4',saved:true,projectName:'PixelTrace.aep',
  layers:results.map(l=>l.layer)}
const analysis={snapshot,baseline,results,warnings:[]}
const attempt={startedAt:'2026-11-30T12:00:00Z',elapsedMs:fixture.render.wallMsIncludingEvidenceCopies,candidateIds:snapshot.layers.map(l=>l.id),
  completedFrames:6,status:'completed',error:''}
const codec={read:PNG.sync.read,write:frame=>PNG.sync.write({...frame,data:Buffer.from(frame.data)})}
function record(overrides={}){
  return capture({snapshot,analysis,attempt,region:{x:76,y:95,width:5,height:5},global:false,threshold:8,sortBy:'mad',
    ...recordIdentity(req,'C:/PixelTrace/sample.aep'),savedAt:new Date().toISOString(),productVersion:'0.2.0-beta.1',...overrides})
}
async function disk(t) {
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'pixeltrace-history-test-'))
  t.after(()=>fs.rm(temp,{recursive:true,force:true}))
  return {temp,store:snapshotStore(req,temp)}
}
test('real five-layer AE frames yield the verified 44.5 local MAD with four measured zeros',()=>{
  const s=record(), actual=s.layers.find(l=>l.id===shape.layer.id)
  assert.equal(actual.metrics.meanAbsoluteDifference,44.5)
  assert.equal(actual.rank,1)
  assert.equal(s.layers.filter(l=>l.status==='zero').length,4)
  const global=record({global:true}).layers.find(l=>l.id===shape.layer.id)
  assert.equal(global.metrics.changedPixels,2976)
  assert.equal(global.metrics.pixelCount,57600)
  assert.equal(global.metrics.maximumDifference,171)
  assert.equal(record({threshold:255}).layers.find(l=>l.id===shape.layer.id).status,'influence')
})
test('failed, uncertain, cancelled, excluded and unanalysed rows do not acquire statistics',()=>{
  const layers=snapshot.layers.map((l,i)=>({...l,eligible:i>0,reason:i?'':'禁用'}))
  for(const status of ['failed','uncertain','cancelled']){
    const s=record({snapshot:{...snapshot,layers},analysis:null,attempt:{...attempt,status,
      candidateIds:[shape.layer.id],completedFrames:1,error:'表达式错误'}})
    assert.equal(s.layers.find(l=>l.id===shape.layer.id).status,status)
    assert.equal(s.layers[0].status,'excluded')
    assert.ok(s.layers.some(l=>l.status==='unanalysed'))
    assert.ok(s.layers.every(l=>l.metrics===null&&l.rank===null))
    assert.deepEqual(s.errors,['表达式错误'])
    assert.deepEqual(readMetadata(reportJSON(s),s.id),s)
  }
})
test('snapshots use unique IDs and a case-insensitive, non-disclosing saved project key',()=>{
  const a=recordIdentity(req,'D:/one/Shot.aep'),b=recordIdentity(req,'d:\\ONE\\shot.aep')
  assert.notEqual(a.id,b.id)
  assert.equal(a.projectKey,b.projectKey)
  assert.match(a.projectKey,/^[0-9a-f]{64}$/)
  assert.equal(recordIdentity(req).projectKey,null)
  assert.equal(reportJSON(record()).includes('C:/PixelTrace'),false)
})
test('metadata persists across a new store instance without preserving any render images by default',async t=>{
  const {store,temp}=await disk(t),s=record()
  await store.save(s,()=>assert.fail('unexpected image request'))
  const reopened=snapshotStore(req,temp)
  assert.deepEqual(await reopened.load(s.id),s)
  assert.deepEqual((await reopened.list()).records,[s])
  assert.deepEqual(await fs.readdir(path.join(temp,'pt-'+s.id)),['snapshot.json'])
  await assert.rejects(store.save(s,()=>{}),/同 ID/)
})
test('selective PNG persistence and delete leave user files and neighboring snapshots untouched',async t=>{
  const {store,temp}=await disk(t),s=record(),other=record()
  s.evidence=[{kind:'difference',layerId:shape.layer.id},{kind:'heatmap',layerId:shape.layer.id}]
  const make=e=>renderEvidence(analysis,e.layerId,e.kind,codec)
  await store.save(s,make);await store.save(other,make)
  const folder=path.join(temp,'pt-'+s.id)
  await fs.writeFile(path.join(folder,'original.aep'),'user data')
  await assert.rejects(store.remove(s.id),/快照以外/)
  assert.equal(await fs.readFile(path.join(folder,'original.aep'),'utf8'),'user data')
  await fs.rename(path.join(folder,'original.aep'),path.join(temp,'original.aep'))
  const bytes=await store.image(s.id,s.evidence[1])
  assert.deepEqual(bytes,make(s.evidence[1]))
  await assert.rejects(store.image(s.id,{kind:'heatmap',layerId:42}),/未保存/)
  await store.remove(s.id)
  assert.deepEqual(await store.list(),{records:[other],issues:[]})
  assert.equal(await fs.readFile(path.join(temp,'original.aep'),'utf8'),'user data')
})
test('a write failure or invalid id cannot publish incomplete results or touch a parent path',async t=>{
  const {store,temp}=await disk(t),s=record()
  s.evidence=[{kind:'heatmap',layerId:shape.layer.id}]
  await assert.rejects(store.save(s,()=>{throw Error('PNG failed')}),/PNG failed/)
  assert.deepEqual(await fs.readdir(temp),[])
  await assert.rejects(store.remove('../outside'),/ID 无效/)
})
test('unknown schema versions and corrupted metrics are surfaced, never converted or deleted',async t=>{
  const {store,temp}=await disk(t),s=record()
  const dir=path.join(temp,'pt-'+s.id)
  await fs.mkdir(dir);await fs.writeFile(path.join(dir,'snapshot.json'),JSON.stringify({...s,schemaVersion:2}))
  const list=await store.list()
  assert.deepEqual(list.records,[]);assert.match(list.issues[0],/Schema 2/)
  await assert.rejects(store.remove(s.id),/Schema 2/)
  assert.throws(()=>readMetadata(reportJSON({...s,comp:null}),s.id))
  s.layers[0].metrics.changedPixels=-1
  assert.throws(()=>readMetadata(reportJSON(s),s.id),/字段无效/)
})
test('comparison uses persistent layer IDs across rename and reorder and reports added and removed layers',()=>{
  const a=record(),b=structuredClone(a)
  b.layers=b.layers.slice().reverse()
  const matched=b.layers.find(l=>l.id===shape.layer.id)
  matched.name='renamed'; matched.index=3
  const delta=compareSnapshots(a,b)
  assert.equal(delta.rows.find(l=>l.old.id===shape.layer.id).next.name,'renamed')
  assert.equal(delta.rows.find(l=>l.old.id===shape.layer.id).delta.mad,0)
  assert.equal(delta.elapsedDelta,0)
  const original=b.layers.pop()
  b.layers.push({...original,id:222})
  const changed=compareSnapshots(a,b)
  assert.equal(changed.added[0].id,222)
  assert.equal(changed.rows.find(r=>r.old.id===original.id).next,undefined)
  assert.ok(changed.rows.every(r=>r.rankDelta===null))
  assert.equal(changed.elapsedDelta,null)
})
test('different projects, comps, time, resolution, pixel aspect, ROI and thresholds suppress numeric deltas',()=>{
  const a=record()
  for(const alter of [b=>b.project.key=null,b=>b.project.key='b'.repeat(64),b=>b.comp.id++,b=>b.comp.time+=0.0000001,b=>b.comp.time+=0.04,
    b=>b.comp.width++,b=>b.comp.pixelAspect=1.3,b=>b.comp.displayStartTime=100,b=>b.comp.frameDuration=1/24,
    b=>b.parameters.region=null,b=>b.parameters.threshold++]){
    const b=structuredClone(a);alter(b)
    const compared=compareSnapshots(a,b)
    assert.ok(compared.reasons.length)
    assert.ok(compared.rows.every(r=>r.delta===null&&r.rankDelta===null))
    assert.equal(compared.elapsedDelta,null)
  }
  const b=structuredClone(a);b.parameters.sortBy='coverage'
  assert.ok(compareSnapshots(a,b).rows.every(r=>r.rankDelta===null&&r.delta!==null))
})
test('exported PNGs decode to the verified difference, heat and full lossless before/after pair',()=>{
  const at=(97*baseline.width+78)*4
  const diff=PNG.sync.read(renderEvidence(analysis,shape.layer.id,'difference',codec))
  const heat=PNG.sync.read(renderEvidence(analysis,shape.layer.id,'heatmap',codec))
  assert.deepEqual(Array.from(diff.data.slice(at,at+4)),[171,171,171,255])
  assert.deepEqual(Array.from(heat.data.slice(at,at+4)),[255,84,0,171])
  const pair=PNG.sync.read(renderEvidence(analysis,shape.layer.id,'comparison',codec)),ablated=PNG.sync.read(shape.png)
  assert.equal(pair.width,baseline.width*2)
  for(let y=0;y<baseline.height;y++){
    const stride=baseline.width*4, start=y*stride
    assert.deepEqual(pair.data.subarray(start*2,start*2+stride),baseline.data.subarray(start,start+stride))
    assert.deepEqual(pair.data.subarray(start*2+stride,start*2+stride*2),ablated.data.subarray(start,start+stride))
  }
})
test('offline HTML escapes project and error strings, embeds a PNG and includes all results; CSV guards formulas',()=>{
  const s=record(), image=renderEvidence(analysis,shape.layer.id,'heatmap',codec)
  s.project.name='<script>alert(1)</script>';s.layers[0].name=' =HYPERLINK("x"),\r\n'
  s.errors=['<img onerror=alert(1)>']
  const html=reportHTML(s,[{name:'Shape',base64:image.toString('base64')}])
  assert.equal(html.includes('<script>'),false)
  assert.match(html,/&lt;img onerror=/);assert.match(html,/data:image\/png;base64,iVBOR/)
  assert.match(html,/44\.5000/);assert.match(html,/像素比例/);assert.match(html,/端到端/);assert.match(html,/RGBA8/)
  assert.match(reportHTML(s,[]),/未保留热力图/)
  assert.throws(()=>reportHTML(s,[{name:'x',base64:'<svg>'}]),/编码无效/)
  const csv=reportCSV(s)
  assert.equal(csv.charCodeAt(0),0xfeff)
  assert.ok(csv.includes(`"' =HYPERLINK(""x""),\r\n"`))
  s.layers[0].name='　＝１２３'
  assert.ok(reportCSV(s).includes(`"'　＝１２３"`))
  assert.equal(JSON.parse(reportJSON(s)).schemaVersion,1)
})
