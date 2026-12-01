import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {createRequire} from 'node:module'
import {PNG} from 'pngjs'
import {verifyExpressionFrames} from '../../src/panel/expression-checks.ts'

const req = createRequire(import.meta.url)
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'pt-expression-check-'))
  t.after(() => rmSync(dir,{recursive:true,force:true}))
  const paths = Array.from({length:4},(_,i) => join(dir,'__PIXELTRACE_TMP__frame'+i+'_00000.png'))
  function write(i,value) {
    const image = new PNG({width:2,height:1})
    image.data.set([11,21,31,255,value,0,0,0])
    writeFileSync(paths[i],PNG.sync.write(image,{deflateLevel:i}))
  }
  paths.forEach((_,i) => write(i,0))
  const row = {path:paths[0],layerId:null,
    expressionChecks:['copy-repeat','source','source-repeat'].map((role,i)=>({role,path:paths[i+1]}))}
  return {row,write,check:()=>verifyExpressionFrames(row,2,1,10240,req,resolve('.'),()=>{})}
}

test('dynamic comparison accepts different PNG compression of identical RGBA',async t => {
  await fixture(t).check()
})
test('dynamic comparison distinguishes source instability, copy instability and changed source identity',async t => {
  const f=fixture(t)
  f.write(3,1)
  await assert.rejects(f.check(),/原合成在同一时间/)
  f.write(2,1)
  await assert.rejects(f.check(),/原合成与副本/)
  f.write(1,1)
  await assert.rejects(f.check(),/副本基准在同一时间/)
})
test('missing or reused dynamic references cannot produce a ranking',async t => {
  const f=fixture(t)
  const last=f.row.expressionChecks.pop()
  await assert.rejects(f.check(),/缺少/)
  f.row.expressionChecks.push({...last,path:f.row.path})
  await assert.rejects(f.check(),/重复/)
})
test('a repeatable ablation cannot hide an unverified dynamic property behind a cover',async t => {
  const f=fixture(t)
  f.row.layerId=17
  f.row.expressionChecks=f.row.expressionChecks.slice(0,1)
  await f.check()
  f.row.expressionMismatch='Comp / Hidden / Rotation'
  await assert.rejects(f.check(),/结果不确定.*Hidden/)
})
