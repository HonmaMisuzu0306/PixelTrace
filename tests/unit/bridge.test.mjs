import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import test from 'node:test'

// Exercise both production endpoints. Only the transport, filesystem, clock
// and a counted host operation are substituted. No AE acceptance is inferred.
const hostSource = readFileSync(new URL('../../host/extendscript/pixeltrace.jsx', import.meta.url),'utf8')
const req = createRequire(import.meta.url)
const host = () => {
  const logs = []
  class Folder {
    static userData = {fullName:'user'}
    constructor(fullName) { this.fullName = fullName; this.exists = true }
  }
  class File {
    open() { return true }
    writeln(text) { logs.push(JSON.parse(text)); return true }
    close() { return true }
  }
  const context = vm.createContext({$: {global:{}}, Folder, File, app:{version:'fixture'}})
  vm.runInContext(hostSource, context)
  vm.runInContext('var PixelTrace = $.global.PixelTrace, begins = 0; PixelTrace.begin = function () { begins++; return {token:"one"}; };', context)
  return {run:script => vm.runInContext(script,context), logs}
}
function meta(panelId, taskId, sequence, generation = 1) {
  return {panelId,taskId,sequence,generation,requestId:panelId + '-' + sequence}
}
const invoke = (h, method, args, m) => JSON.parse(h.run('PixelTrace.call(' +
  [method,args,m].map(value => JSON.stringify(value)).join(',') + ')'))

test('completed requests, including mutations, return the original receipt exactly once', () => {
  const h = host(), p = 'p-' + 'a'.repeat(24), t = 't-' + 'b'.repeat(24)
  assert.equal(invoke(h,'hello',[],meta(p,p,1)).ok,true)
  const m = meta(p,t,2), original = invoke(h,'begin',[],m)
  assert.equal(original.value.token,'one')
  assert.deepEqual(invoke(h,'begin',[],m), original)
  assert.equal(invoke(h,'begin',['different'],m).ok,false)
  assert.equal(invoke(h,'begin',[],meta(p,t,3)).ok,false)
  assert.equal(h.run('begins'),1)
  assert.deepEqual(h.logs.filter(r => r.requestId === m.requestId).map(r => r.event),['host.started','host.returned'])
})

test('an undelivered request is fenced, and a retired panel cannot take back the host', () => {
  const h = host(), p = 'p-' + 'a'.repeat(24), t = 't-' + 'b'.repeat(24), other = 'p-' + 'c'.repeat(24)
  invoke(h,'hello',[],meta(p,p,1))
  const m = meta(p,t,2)
  assert.equal(JSON.parse(h.run('PixelTrace.requestStatus(' + JSON.stringify(m) + ')')).state,'unknown')
  assert.match(invoke(h,'begin',[],m).error,/过期/)
  invoke(h,'hello',[],meta(other,other,1,2))
  assert.match(invoke(h,'hello',[],meta(p,p,3)).error,/失效/)
  assert.match(invoke(h,'begin',[],meta(p,t,4)).error,/失效/)
  assert.equal(h.run('begins'),0)
})

test('a first handshake arriving after a newer panel opened cannot take ownership', () => {
  const h = host(), old = 'p-' + 'a'.repeat(24), fresh = 'p-' + 'b'.repeat(24)
  assert.equal(invoke(h,'hello',[],meta(fresh,fresh,1,2)).ok,true)
  assert.equal(invoke(h,'hello',[],meta(old,old,1,1)).ok,false)
  assert.equal(invoke(h,'pending',[],meta(fresh,fresh,2,2)).ok,true)
})

async function panel(t, transport) {
  const h = host(), logs = [], timers = new Map(), store = new Map()
  let timerId = 0
  class CS {
    getSystemPath() { return '/fixture' }
    evalScript(script, callback) { transport(h, script, callback) }
  }
  const old = globalThis.window
  globalThis.window = {
    CSInterface:CS, __adobe_cep__:{},
    cep_node:{require:name => name === 'fs' ? {
      mkdirSync() {}, appendFileSync(_file, line) { logs.push(JSON.parse(line)) },
    } : req(name)},
    localStorage:{getItem:k => store.get(k), setItem:(k,v) => store.set(k,v), removeItem:k => store.delete(k)},
    setTimeout(fn,ms) { timers.set(++timerId,{fn,ms}); return timerId },
    clearTimeout(id) { timers.delete(id) },
  }
  t.after(() => { if (old === undefined) delete globalThis.window; else globalThis.window = old })
  const bridge = await import('../../src/panel/bridge.ts?case=' + Math.random())
  return {bridge,logs,h,timers,store}
}

test('lost mutation callback recovers via receipt, late duplicate is ignored, timers are released', async t => {
  let late
  const {bridge,logs,h,timers} = await panel(t,(host,script,callback) => {
    const raw = host.run(script)
    if (script.startsWith('PixelTrace.call("begin"')) late = () => callback(raw)
    else callback(raw)
  })
  await bridge.connect()
  const task = bridge.createTask()
  const result = bridge.call('begin',[],task)
  await Promise.resolve()
  assert.equal(typeof late,'function')
  ;[...timers.values()].find(timer => timer.ms === 5000).fn()
  assert.deepEqual(await result,{token:'one'})
  late()
  assert.equal(h.run('begins'),1)
  assert.equal(timers.size,0)
  assert.equal(logs.filter(r => r.taskId === task.id && r.event === 'response.recovered').length,1)
  assert.equal(logs.filter(r => r.taskId === task.id && r.event === 'promise.resolved').length,1)
  assert.equal(logs.filter(r => r.event === 'callback.ignored').length,1)
})

test('unresponsive request and status have a deadline and a new panel observes interrupted work', async t => {
  const {bridge,timers,logs} = await panel(t,(h,script,callback) => {
    if (script.startsWith('PixelTrace.call("hello"')) callback(h.run(script))
  })
  await bridge.connect()
  const task = bridge.createTask(), result = bridge.call('begin',[],task)
  await Promise.resolve()
  ;[...timers.values()].find(timer => timer.ms === 5000).fn()
  ;[...timers.values()].find(timer => timer.ms === 60000).fn()
  await assert.rejects(result,/未返回请求或状态回执/)
  assert.equal(timers.size,0)
  const reopened = await import('../../src/panel/bridge.ts?case=reload')
  await reopened.connect()
  assert.match(reopened.interruptedNotice(),/失效/)
  assert.equal(logs.find(row => row.event === 'task.interrupted').taskId,task.id)
  const again = await import('../../src/panel/bridge.ts?case=reload-again')
  await again.connect()
  assert.equal(again.interruptedNotice(),'')
})

test('a damaged mutation callback recovers its original session token via the host receipt', async t => {
  const {bridge,logs,h} = await panel(t,(host,script,callback) => {
    const raw = host.run(script)
    callback(script.startsWith('PixelTrace.call("begin"') ? '{"ok":true,"value":"unrelated"}' : raw)
  })
  await bridge.connect()
  const task = bridge.createTask()
  assert.deepEqual(await bridge.call('begin',[],task),{token:'one'})
  assert.equal(h.run('begins'),1)
  assert.equal(logs.filter(row => row.event === 'callback.invalid').length,1)
  assert.equal(logs.filter(row => row.event === 'response.recovered').length,1)
})
