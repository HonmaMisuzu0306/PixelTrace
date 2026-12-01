import assert from 'node:assert/strict'
import { resolveObjectURL } from 'node:buffer'
import { readFileSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import test from 'node:test'
import ts from 'typescript'
import { PNG } from 'pngjs'
import { measure } from '../../src/features/difference-engine/index.ts'

// Load the actual panel modules with the same relative imports that Vite resolves.
// Node's default TS stripping cannot emit constructor parameter properties.
const panel = new URL('../../src/panel/', import.meta.url)
const sessionURL = new URL('session.ts', panel).href
const workerURL = new URL('frame-worker.ts', panel).href
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (['./bridge', './expression-checks', './settings'].includes(specifier) && context.parentURL?.startsWith(panel.href))
      return next(new URL(specifier + '.ts', panel).href, context)
    if (specifier === './profile' && context.parentURL?.startsWith(panel.href)) {
      return next(new URL('profile.ts', panel).href, context)
    }
    if (context.parentURL === sessionURL && specifier === './frame-worker') return next(workerURL, context)
    if (context.parentURL === sessionURL && specifier === '../features/difference-engine') {
      return next(new URL('../features/difference-engine/index.ts', panel).href, context)
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url !== workerURL) return next(url, context)
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 },
    })
    return { format: 'module', source: outputText, shortCircuit: true }
  },
})
const { analyze } = await import(sessionURL)
const { FrameWorker } = await import(workerURL)
hooks.deregister()

const width = 3840, height = 2160
const native = createRequire(import.meta.url)

// CSInterface is cached by the panel. This stateless bridge dispatches to each
// test's own window. No AE process or packaged extension is needed.
class TestBridge {
  getSystemPath() { return '/fixture' }
  evalScript(script, callback) {
    const [method, , meta] = JSON.parse('[' + script.slice('PixelTrace.call('.length, -1) + ']')
    callback(JSON.stringify({ ok: true, requestId:meta.requestId, taskId:meta.taskId,
      value:method === 'hello' ? {protocol:1} : window.host(method) }))
  }
}

function fixture(t, { inputs, handle, decode, failStartup = false }) {
  const trace = { host: [], decoded: [], urls: [], terminations: 0 }
  let frameIndex = 0
  const layers = inputs.slice(1).map((_, index) => ({ id: index + 1, selected: true, eligible: true }))
  const snapshot = { width, height, compId: 1, time: 0, layers }
  class Thread extends EventTarget {
    constructor(url) {
      super()
      assert.ok(resolveObjectURL(url))
      trace.urls.push(url)
      if (failStartup) throw Error('worker blocked')
      queueMicrotask(() => this.reply({ ready: true }))
    }
    reply(data) { this.dispatchEvent(new MessageEvent('message', { data })) }
    postMessage(request, transfer) {
      const cloned = structuredClone(request, { transfer })
      queueMicrotask(() => handle(this, cloned))
    }
    terminate() { trace.terminations++ }
  }
  const requireNode = name => {
    if (name === 'fs') return {
      mkdirSync() {}, appendFileSync() {},
      statSync: key => ({ size: inputs[Number(key)].length }),
      readFileSync: (key, encoding) => encoding ? '/* fixture worker */' : inputs[Number(key)],
    }
    if (name.endsWith('png-sync.js')) return { read: bytes => { trace.decoded.push(bytes); return decode(bytes) } }
    return native(name)
  }
  const previous = globalThis.window
  globalThis.window = {
    Worker: Thread, CSInterface: TestBridge, __adobe_cep__: {}, cep_node: { require: requireNode },
    setInterval, clearInterval, setTimeout, clearTimeout,
    host(method) {
      trace.host.push(method)
      if (method === 'begin') return { token: 'fixture', total: inputs.length, warnings: [] }
      if (method === 'finish') return { warnings: [] }
      assert.equal(method, 'step')
      const i = frameIndex++
      return { layerId: i ? layers[i - 1].id : null, completed: i + 1, total: inputs.length, path: String(i) }
    },
  }
  t.after(() => {
    if (previous === undefined) delete globalThis.window
    else globalThis.window = previous
  })
  return { trace, requireNode, run: (cancelled = () => false) => analyze(snapshot, 'selected', () => {}, cancelled) }
}

test('worker loss on a later layer reuses the delivered baseline, earlier map and current PNG', async t => {
  const inputs = [Buffer.of(0), Buffer.of(1), Buffer.of(2)]
  const data = new Uint8Array(width * height * 4)
  data[0] = 17
  const map = { width, height, blocksPerRow: 30, blocks: Array(height * 30).fill(0), byteLength: height * 30 * 8 }
  const f = fixture(t, {
    inputs,
    handle(thread, request) {
      if (request.baseline) thread.reply({ frame: { width, height, data } })
      else if (request.bytes[0] === 1) thread.reply({ map })
      else thread.dispatchEvent(new Event('messageerror'))
    },
    decode() {
      const pixels = new Uint8Array(data.length)
      pixels[0] = 27
      return { width, height, depth: 8, colorType: 6, data: pixels }
    },
  })
  const result = await f.run()
  assert.deepEqual(f.trace.host, ['begin', 'step', 'step', 'step', 'finish'])
  assert.deepEqual(f.trace.decoded, [inputs[2]])
  assert.equal(result.results[0].map, map)
  assert.equal(measure(result.results[1].map, { x: 0, y: 0, width: 1, height: 1 }).maximumDifference, 10)
  assert.equal(result.results[0].png[0], 1)
  assert.equal(result.results[1].png[0], 2)
  assert.match(result.warnings.join(' '), /改用面板线程/)
  assert.equal(f.trace.terminations, 1)
  assert.equal(resolveObjectURL(f.trace.urls[0]), undefined)
})

test('a CRC rejection from the worker is final even when main-thread decode is available', async t => {
  const bytes = readFileSync(new URL('../../evidence/phase0/frames/baseline.png', import.meta.url))
  bytes[bytes.length - 1] ^= 1
  const f = fixture(t, {
    inputs: [bytes, Buffer.of(1)],
    handle(thread, request) {
      try { PNG.sync.read(Buffer.from(request.bytes), { checkCRC: true }) }
      catch (error) { thread.reply({ error: String(error) }); return }
      thread.reply({ error: 'Expected a damaged PNG' })
    },
    decode: () => assert.fail('A data error must not trigger synchronous decoding'),
  })
  await assert.rejects(f.run(), /CRC/i)
  assert.deepEqual(f.trace.decoded, [])
  assert.deepEqual(f.trace.host, ['begin', 'step', 'finish'])
  assert.equal(f.trace.terminations, 1)
})

test('cancelling an in-flight frame terminates the worker and closes the AE session', { timeout: 3000 }, async t => {
  let started
  const inFlight = new Promise(resolve => { started = resolve })
  let cancelled = false
  const f = fixture(t, { inputs: [Buffer.of(0), Buffer.of(1)], handle: () => started() })
  const running = f.run(() => cancelled)
  await inFlight
  assert.equal(resolveObjectURL(f.trace.urls[0]), undefined, 'ready handshake releases the Blob before cancellation')
  cancelled = true
  await assert.rejects(running, /已取消/)
  assert.deepEqual(f.trace.host, ['begin', 'step', 'finish'])
  assert.equal(f.trace.terminations, 1)
  assert.deepEqual(f.trace.decoded, [])
})

test('a failed browser Worker constructor releases its source Blob', t => {
  const f = fixture(t, { inputs: [], failStartup: true })
  assert.throws(() => new FrameWorker(f.requireNode, '/fixture', () => false), /worker blocked/)
  assert.equal(f.trace.urls.length, 1)
  assert.equal(resolveObjectURL(f.trace.urls[0]), undefined)
})
