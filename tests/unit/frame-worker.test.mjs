import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { Worker } from 'node:worker_threads'
import { PNG } from 'pngjs'
import { buildDifference } from '../../src/features/difference-engine/index.ts'

test('worker retains the same AE baseline across layers and rejects invalid PNG input', async t => {
  const source = new URL('../../scripts/frame-worker.js', import.meta.url).href
  const worker = new Worker(`
    const { parentPort } = require('node:worker_threads')
    globalThis.self = globalThis
    self.postMessage = (value, transfer) => parentPort.postMessage(value, transfer)
    parentPort.on('message', data => self.onmessage({ data }))
    import(${JSON.stringify(source)})
  `, { eval: true })
  t.after(() => worker.terminate())
  assert.deepEqual((await once(worker, 'message'))[0], { ready: true })
  const send = async request => {
    const response = once(worker, 'message')
    worker.postMessage(request)
    return (await response)[0]
  }
  const sample = name => readFile(new URL('../../evidence/phase0/frames/' + name + '.png', import.meta.url))
  const bytes = await sample('baseline')
  const baseline = PNG.sync.read(bytes)
  const dims = { width: baseline.width, height: baseline.height }
  assert.ok((await send({ ...dims, baseline: false, bytes })).error)
  assert.ok((await send({ ...dims, width: dims.width + 1, baseline: true, bytes })).error)
  const badCRC = Buffer.from(bytes)
  badCRC[badCRC.length - 1] ^= 1
  assert.match((await send({ ...dims, baseline: true, bytes: badCRC })).error, /CRC/i)
  const first = await send({ ...dims, baseline: true, bytes })
  assert.deepEqual(Buffer.from(first.frame.data), baseline.data)
  assert.equal(first.frame.data.buffer.byteLength, baseline.data.length)
  assert.ok(first.decodeMs >= 0)
  assert.ok(first.copyMs >= 0)
  assert.equal(first.computeMs, 0)
  // Mutating the transferred client frame cannot change the worker baseline.
  first.frame.data.fill(0)
  for (const name of ['Shape', 'Adjustment', 'Background']) {
    const target = await sample(name)
    const response = await send({ ...dims, baseline: false, bytes: target })
    assert.ok(response.computeMs >= 0 && response.decodeMs >= 0)
    assert.deepEqual(response.map, buildDifference(baseline, PNG.sync.read(target)))
  }
})
