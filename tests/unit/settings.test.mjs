import assert from 'node:assert/strict'
import {test} from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createRequire} from 'node:module'
import {build} from 'esbuild'

const native = createRequire(import.meta.url)
async function load(entry) {
  const output = await build({entryPoints:[entry],bundle:true,platform:'browser',format:'esm',write:false})
  return import('data:text/javascript;base64,' + Buffer.from(output.outputFiles[0].text).toString('base64'))
}
const prefs = await load('src/panel/settings.ts')
const diag = await load('src/panel/diagnostics.ts')
function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'pixeltrace-settings-test-'))
  const storage = new Map()
  global.window = {__adobe_cep__:{},localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)},
    cep_node:{require:key=>key === 'process' ? {env:{APPDATA:dir},versions:process.versions}:native(key)}}
  t.after(()=>{delete global.window; fs.rmSync(dir,{recursive:true,force:true})})
  return dir
}
test('preferences persist and reject occupied unmanaged cache or overlapping storage',t=>{
  const dir=sandbox(t), settings=prefs.getRuntimeSettings()
  assert.equal(settings.maxCacheMiB,256)
  prefs.savePreferences({...settings,theme:'contrast',maxCacheMiB:64})
  assert.equal(prefs.getRuntimeSettings().theme,'contrast')
  assert.equal(prefs.getRuntimeSettings().maxCacheMiB,64)
  fs.writeFileSync(path.join(dir,'original.aep'),'source')
  assert.throws(()=>prefs.savePreferences({...settings,cacheDir:dir}),/空目录/)
  assert.throws(()=>prefs.savePreferences({...settings,historyDir:settings.cacheDir}),/分别/)
  assert.throws(()=>prefs.savePreferences({...settings,maxCacheMiB:512}),/256/)
  const ownedImage=path.join(settings.cacheDir,'pt-'+'a'.repeat(64)+'.png')
  fs.writeFileSync(ownedImage,'')
  fs.truncateSync(ownedImage,33*1024*1024)
  prefs.savePreferences({...settings,maxCacheMiB:32})
  assert.equal(prefs.cacheInventory(settings.cacheDir).length,0,'Lowering the limit must trim existing managed images')
  assert.equal(fs.readFileSync(path.join(dir,'original.aep'),'utf8'),'source')
})
test('generated image cache reuses a key and cleanup keeps originals and fresh partial writes',t=>{
  sandbox(t)
  const payload=Uint8Array.from([1,2,3]); let calls=0
  const generate=()=>{calls++;return payload}
  assert.deepEqual([...prefs.cachedDerivedPng('layer-a',generate)],[1,2,3])
  assert.deepEqual([...prefs.cachedDerivedPng('layer-a',generate)],[1,2,3])
  assert.equal(calls,1)
  const dir=prefs.getRuntimeSettings().cacheDir
  const part='pt-'+'f'.repeat(64)+'.'+'c'.repeat(24)+'.part'
  fs.writeFileSync(path.join(dir,part),'active')
  fs.writeFileSync(path.join(dir,'my-frame.png'),'user')
  assert.equal(prefs.clearDerivedCache(dir),1)
  assert.ok(fs.existsSync(path.join(dir,part)))
  assert.ok(fs.existsSync(path.join(dir,'my-frame.png')))
})
test('expired render cleanup requires recorded identity, age and an exact set of owned PNG names',t=>{
  const dir=sandbox(t), token='1234567890123_1234'
  const folder=path.join(dir,'__PIXELTRACE_TMP__'+token)
  fs.mkdirSync(folder)
  fs.writeFileSync(path.join(folder,'__PIXELTRACE_TMP__frame0_00001.png'),'frame')
  prefs.recordRenderFolder(folder,token)
  assert.deepEqual(prefs.renderFolderInventory(true),{present:1,removed:0})
  const journal=path.join(dir,'PixelTrace','RenderJournal',token+'.json')
  const record=JSON.parse(fs.readFileSync(journal,'utf8')); record.created=Date.now()-2*86400000
  fs.writeFileSync(journal,JSON.stringify(record))
  fs.writeFileSync(path.join(folder,'original.aep'),'keep')
  assert.equal(prefs.renderFolderInventory(true).removed,0)
  fs.unlinkSync(path.join(folder,'original.aep'))
  fs.writeFileSync(journal,JSON.stringify({...record,inode:'0'}))
  assert.equal(prefs.renderFolderInventory(true).removed,0)
  fs.writeFileSync(journal,JSON.stringify(record))
  assert.equal(prefs.renderFolderInventory(true).removed,1)
  assert.ok(!fs.existsSync(folder) && !fs.existsSync(journal))
})
test('local diagnostics keep raw details in the viewer and export only fixed categories',t=>{
  const dir=sandbox(t)
  const traces=path.join(dir,'PixelTrace','traces');fs.mkdirSync(traces,{recursive:true})
  const secret='D:\\private\\my-client.aep'
  const raw={timestamp:Date.now(),event:'host.returned',method:'begin',state:'failed',error:'表达式 '+secret}
  fs.writeFileSync(path.join(traces,'p-'+'a'.repeat(24)+'-host.jsonl'),JSON.stringify(raw)+'\n')
  const rows=diag.recentErrors();assert.equal(rows[0].detail,raw.error)
  const data=diag.diagnosticPackage({connection:'AE 已连接',busy:false,orphan:false,aeVersion:'25.6.4',error:secret},120,0,rows)
  assert.equal(data.connection,'AE 已连接')
  const doc=fs.readFileSync(diag.writeDiagnostics(data),'utf8')
  assert.doesNotMatch(doc,/private|my-client|\.aep/)
  assert.match(doc,/表达式求值/)
})
