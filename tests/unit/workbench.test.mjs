import assert from 'node:assert/strict'
import {test} from 'node:test'
import {readFileSync} from 'node:fs'
import {candidateLayers, connectionLabels, duration, estimate, priorGuideDismissed, rememberGuide, userError} from '../../src/panel/workbench.ts'

test('workbench selection uses stable IDs, AE order and eligibility across all three scopes', () => {
  const layers = [
    {id:17, selected:true, eligible:true}, {id:8, selected:false, eligible:true},
    {id:27, selected:true, eligible:false}, {id:9, selected:true, eligible:true},
  ]
  const custom = new Set([9, 27, 8, 101])
  const ids = scope => candidateLayers(layers, scope, custom).map(row=>row.id)
  assert.deepEqual(ids('selected'), [17, 9])
  assert.deepEqual(ids('all'), [17, 8, 9])
  assert.deepEqual(ids('subset'), [8, 9])
  assert.deepEqual(candidateLayers(layers, 'subset', new Set()), [])
})

test('time ranges derive from measured matching configurations', () => {
  const reference = JSON.parse(readFileSync(new URL('../../evidence/phase1_1/profile.json',import.meta.url),'utf8'))
  for (const [count, size] of Object.entries(reference.sizes)) {
    const seconds = size.runs.map(r => r.wallMs / 1000)
    const expected = Math.floor(Math.min(...seconds)) + '–' + Math.ceil(Math.max(...seconds))
    assert.ok(estimate({width:3840,height:2160}, Number(count), []).includes(expected))
  }
  const hd = {width:1920,height:1080}
  assert.match(estimate(hd, 10, []),/暂无历史耗时区间/)
  assert.match(estimate(hd, 10, [3.12]),/3.1 秒，暂缺/)
  assert.match(estimate(hd, 10, [3.12,4.3]),/3–5 秒/)
  assert.equal(duration(59.9), '1 分 0 秒')
})

test('queue, expression and communication failures remain distinct and actionable', () => {
  assert.match(userError('Error: Render Queue contains active user jobs.'), /处理原有任务/)
  assert.match(userError('Expression evaluation failed.'), /修复报错属性/)
  assert.match(userError('结果不确定：原合成与副本不同'), /无法确认图层影响/)
  assert.match(userError('回调超时'), /重新打开 PixelTrace/)
  assert.match(userError('Error: 当前合成已切换'), /当前合成已切换/)
  assert.equal(new Set(Object.values(connectionLabels)).size,4)
})

test('first-run guide persists only on dismissal and tolerates unavailable storage', () => {
  const store = new Map()
  try {
    globalThis.window = {localStorage:{getItem:k=>store.get(k), setItem:(k,v)=>store.set(k,v)}}
    assert.equal(priorGuideDismissed(), false)
    rememberGuide()
    assert.equal(priorGuideDismissed(), true)
    globalThis.window = {get localStorage() { throw Error('storage unavailable') }}
    assert.doesNotThrow(rememberGuide)
    assert.equal(priorGuideDismissed(), false)
  } finally { delete globalThis.window }
})
