import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FakeHub } from './fakehub.mjs'
import { MemoryStore } from '../src/store.js'
import { SyncClient } from '../src/sync.js'

const replica = '1234567890abcdef'
const batch = { replica, bseq: 1, ops: [] }
const never = () => new Promise(() => {})

async function client(t, fetch, { store = new MemoryStore(), EventSource = null, ingest = () => {} } = {}) {
  const sync = new SyncClient({ store, replica, fetch, EventSource, ingest, requestTimeoutMs: 20 })
  t.after(() => sync.stop())
  await sync.start()
  clearTimeout(sync.timer) // each test chooses when its cycle starts
  sync.timer = null
  return sync
}

for (const phase of ['headers', 'body']) {
  test(`a stalled push ${phase} times out, preserves the batch, and retries it idempotently`, { timeout: 1500 }, async t => {
    const hub = new FakeHub()
    const store = new MemoryStore()
    await store.addLocal('[]', batch)
    let stuck = true, signal
    const sync = await client(t, async (url, init) => {
      const res = await hub.fetch(url, init) // server accepted it; its reply is lost
      if (stuck && init.method === 'POST') {
        signal = init.signal
        return phase === 'headers' ? never() : { ok: true, status: 200, text: never }
      }
      return res
    }, { store })
    await sync.kick()
    assert.equal(sync.state, 'offline')
    assert.equal(sync.cycling, null, 'pull-to-refresh can start another cycle')
    assert.equal(signal.aborted, true)
    assert.deepEqual(await store.listOutbox(), [batch], 'no acknowledgement without a response')
    assert.equal(hub.head, 1)
    stuck = false
    await sync.kick()
    assert.equal(sync.state, 'online')
    assert.equal(sync.pending, 0)
    assert.equal(sync.cursor, 1)
    assert.equal(hub.head, 1, 'retry did not duplicate the accepted edit')
  })
}

test('foreground resume cancels a stale request and reconnects without dropping an edit', { timeout: 1500 }, async t => {
  const hub = new FakeHub()
  const store = new MemoryStore()
  await store.addLocal('[]', batch)
  let first = true, signal, entered
  const requested = new Promise(resolve => { entered = resolve })
  const sync = await client(t, async (url, init) => {
    if (first && init.method === 'POST') {
      first = false
      signal = init.signal
      entered()
      return never()
    }
    return hub.fetch(url, init)
  }, { store, EventSource: hub.EventSource })
  sync.requestTimeoutMs = 10000 // foreground recovery must not wait for this deadline
  const original = sync.kick()
  await requested
  await sync.resume()
  await original
  assert.equal(signal.aborted, true)
  assert.equal(sync.state, 'online')
  assert.equal(sync.pending, 0)
  assert.equal(hub.head, 1)
  assert.equal(hub.sources.size, 1, 'the old event stream was closed')
})

test('a response body arriving after its timeout cannot advance the cursor', { timeout: 1500 }, async t => {
  const hub = new FakeHub()
  hub.handle('POST', '/api/batches', JSON.stringify(batch))
  let finishBody, stuck = true
  const ingested = []
  const sync = await client(t, async (url, init) => {
    if (stuck) return { ok: true, status: 200, text: () => new Promise(resolve => { finishBody = resolve }) }
    return hub.fetch(url, init)
  }, { ingest: ops => ingested.push(ops) })
  await sync.kick()
  assert.equal(sync.cursor, 0)
  finishBody(JSON.stringify({ head: 999, batches: [] }))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(sync.head, 0)
  assert.equal(sync.cursor, 0)
  assert.equal(ingested.length, 0)
  stuck = false
  await sync.kick()
  assert.equal(sync.head, 1)
  assert.equal(sync.cursor, 1)
})

test('stopping a client aborts an outstanding request and keeps its outbox', { timeout: 1500 }, async t => {
  const store = new MemoryStore()
  await store.addLocal('[]', batch)
  let entered, signal
  const requested = new Promise(resolve => { entered = resolve })
  const sync = await client(t, (_, init) => { signal = init.signal; entered(); return never() }, { store })
  sync.requestTimeoutMs = 10000
  const cycle = sync.kick()
  await requested
  sync.stop()
  await cycle
  assert.equal(signal.aborted, true)
  assert.deepEqual(await store.listOutbox(), [batch])
  assert.equal(sync.cycling, null)
})

test('a successful HTTP sync is up to date even if the event stream never opens', async t => {
  const hub = new FakeHub()
  class StalledEvents {
    readyState = 0
    addEventListener() {}
    close() { this.readyState = 2 }
  }
  const sync = await client(t, hub.fetch, { EventSource: StalledEvents })
  await sync.kick()
  assert.equal(sync.state, 'online')
})

test('an event-stream notification does not hide a sync conflict', async t => {
  const hub = new FakeHub()
  const store = new MemoryStore()
  await store.addLocal('[]', { ...batch, bseq: 5 })
  const sync = await client(t, hub.fetch, { store, EventSource: hub.EventSource })
  await sync.kick()
  assert.equal(sync.state, 'conflict')
  sync.es.ring(0)
  assert.equal(sync.state, 'conflict')
})
