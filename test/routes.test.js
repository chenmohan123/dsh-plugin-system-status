import test from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter, getEventListeners } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { HISTORY_PATH, STREAM_PATH, registerRoutes } from '../host/routes.js'

const emptyHistory = { read: async () => ({ points: [] }) }

function fakeWebServer() {
  const routes = new Map()
  return {
    routes,
    register(route) {
      if (routes.has(route.path)) throw new Error(`duplicate route: ${route.path}`)
      routes.set(route.path, route)
      return () => {
        routes.delete(route.path)
      }
    },
  }
}

function fakeResponse(canWrite = () => true) {
  return Object.assign(new EventEmitter(), {
    status: 0,
    headers: {},
    chunks: [],
    writableEnded: false,
    destroyed: false,
    writeHead(status, headers) {
      this.status = status
      this.headers = headers ?? {}
    },
    write(chunk) {
      this.chunks.push(chunk)
      return canWrite(chunk)
    },
    end(chunk) {
      if (chunk !== undefined) this.chunks.push(chunk)
      this.writableEnded = true
      this.emit('finish')
    },
    destroy() {
      this.destroyed = true
      this.emit('close')
    },
  })
}

function ownerPeer() {
  const controller = new AbortController()
  return {
    id: 'test-owner',
    ctx: {},
    principal: { kind: 'owner' },
    interactions: 'none',
    signal: controller.signal,
    async dispose() {
      controller.abort()
    },
  }
}

function request(url, method = 'GET') {
  return Object.assign(new EventEmitter(), { method, url })
}

function fakeSampler() {
  const listeners = new Set()
  return {
    listeners,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    emit(sample) {
      for (const listener of listeners) listener(sample)
    },
  }
}

test('the stream follows the response lifetime after the GET request body ends', () => {
  const sampler = fakeSampler()
  const server = fakeWebServer()
  const dispose = registerRoutes(server, { sampler, history: emptyHistory })

  const req = request(STREAM_PATH)
  const res = fakeResponse()
  const peer = ownerPeer()
  try {
    server.routes.get(STREAM_PATH).handler(req, res, peer)
    assert.match(res.headers['content-type'], /text\/event-stream/)

    req.emit('close')
    sampler.emit({ t: 1, cpu: { total: 5 } })
    const streamed = res.chunks.join('')
    assert.ok(streamed.includes('data: {"t":1,"cpu":{"total":5}}\n\n'))

    res.destroy()
    sampler.emit({ t: 2 })
    assert.equal(res.chunks.join(''), streamed)
    assert.deepEqual(res.eventNames(), [])
    assert.deepEqual(getEventListeners(peer.signal, 'abort'), [])
  } finally {
    dispose()
  }
  assert.equal(server.routes.size, 0)
  assert.equal(sampler.listeners.size, 0)
})

test('both routes require authentication from the carrier and admit only live owners', async () => {
  const server = fakeWebServer()
  let reads = 0
  const dispose = registerRoutes(server, {
    sampler: fakeSampler(),
    history: { async read() { reads += 1; return { points: [] } } },
  })
  const revoked = ownerPeer()
  await revoked.dispose()
  try {
    for (const path of [STREAM_PATH, HISTORY_PATH]) {
      const route = server.routes.get(path)
      const checks = [
        [undefined, 401],
        [{ ...ownerPeer(), signal: undefined }, 401],
        [{ ...ownerPeer(), principal: { kind: 'guest' } }, 403],
        [revoked, 401],
      ]
      for (const [peer, expected] of checks) {
        const res = fakeResponse()
        await route.handler(request(path), res, peer)
        assert.equal(res.status, expected)
        assert.equal(res.writableEnded, true)
        assert.deepEqual(res.chunks, [])
      }
      assert.equal(route.auth, 'required')
    }
    assert.equal(reads, 0)
  } finally {
    dispose()
  }
})

test('both routes reserve reads for GET and return an Allow header', async (t) => {
  const server = fakeWebServer()
  let reads = 0
  t.after(registerRoutes(server, {
    sampler: fakeSampler(),
    history: { async read() { reads += 1; return { points: [] } } },
  }))
  for (const path of [STREAM_PATH, HISTORY_PATH]) {
    for (const method of ['POST', 'HEAD']) {
      const res = fakeResponse()
      await server.routes.get(path).handler(request(path, method), res, ownerPeer())
      assert.equal(res.status, 405)
      assert.equal(res.headers.allow, 'GET')
      assert.equal(res.writableEnded, true)
      assert.deepEqual(res.chunks, [])
    }
  }
  assert.equal(reads, 0)
})

test('the history route answers JSON for the requested range', async (t) => {
  let requested = null
  const server = fakeWebServer()
  t.after(registerRoutes(server, {
    sampler: fakeSampler(),
    history: {
      read: async (range) => {
        requested = range
        return { points: [], disabled: false }
      },
    },
  }))

  const res = fakeResponse()
  const peer = ownerPeer()
  await server.routes.get(HISTORY_PATH).handler(request(`${HISTORY_PATH}?range=6h`), res, peer)

  assert.equal(requested, '6h')
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8')
  assert.deepEqual(JSON.parse(res.chunks.join('')), { points: [], disabled: false })
  assert.deepEqual(res.eventNames(), [])
  assert.deepEqual(getEventListeners(peer.signal, 'abort'), [])
})

test('a history read that throws answers 500 instead of pretending to be empty', async (t) => {
  const server = fakeWebServer()
  t.after(registerRoutes(server, {
    sampler: fakeSampler(),
    history: {
      read: async () => {
        throw new Error('boom')
      },
    },
  }))

  const res = fakeResponse()
  await server.routes.get(HISTORY_PATH).handler(request(HISTORY_PATH), res, ownerPeer())

  assert.equal(res.status, 500)
  assert.equal(JSON.parse(res.chunks.join('')).error, 'read-failed')
})

test('a revoked Peer loses its stream while other owners keep receiving samples', async (t) => {
  const server = fakeWebServer()
  const sampler = fakeSampler()
  t.after(registerRoutes(server, { sampler, history: emptyHistory }))
  const revoked = ownerPeer()
  const revokedResponse = fakeResponse()
  const liveResponse = fakeResponse()
  const { handler } = server.routes.get(STREAM_PATH)
  handler(request(STREAM_PATH), revokedResponse, revoked)
  handler(request(STREAM_PATH), liveResponse, ownerPeer())
  sampler.emit({ t: 1 })
  await revoked.dispose()
  sampler.emit({ t: 2 })

  assert.equal(revokedResponse.writableEnded, true)
  assert.deepEqual(revokedResponse.eventNames(), [])
  assert.deepEqual(getEventListeners(revoked.signal, 'abort'), [])
  assert.deepEqual(revokedResponse.chunks, ['retry: 3000\n\n', 'data: {"t":1}\n\n'])
  assert.equal(liveResponse.chunks.at(-1), 'data: {"t":2}\n\n')
})

test('the disposer ends every open stream and removes response and Peer listeners', () => {
  const sampler = fakeSampler()
  const server = fakeWebServer()
  const dispose = registerRoutes(server, { sampler, history: emptyHistory })

  const res = fakeResponse()
  const peer = ownerPeer()
  server.routes.get(STREAM_PATH).handler(request(STREAM_PATH), res, peer)
  dispose()
  dispose()
  assert.equal(res.writableEnded, true)
  assert.deepEqual(res.eventNames(), [])
  assert.deepEqual(getEventListeners(peer.signal, 'abort'), [])
})

test('a blocked stream keeps only the latest sample while healthy streams keep writing', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const server = fakeWebServer()
  const sampler = fakeSampler()
  t.after(registerRoutes(server, { sampler, history: emptyHistory }))
  const slow = fakeResponse((chunk) => chunk !== 'data: {"t":1}\n\n')
  const fast = fakeResponse()
  const { handler } = server.routes.get(STREAM_PATH)
  handler(request(STREAM_PATH), slow, ownerPeer())
  handler(request(STREAM_PATH), fast, ownerPeer())
  for (const value of [1, 2, 3]) sampler.emit({ t: value })
  assert.deepEqual(slow.chunks, ['retry: 3000\n\n', 'data: {"t":1}\n\n'])
  assert.deepEqual(fast.chunks.slice(1), ['data: {"t":1}\n\n', 'data: {"t":2}\n\n', 'data: {"t":3}\n\n'])

  slow.emit('drain')
  sampler.emit({ t: 4 })
  t.mock.timers.tick(30_000)
  assert.deepEqual(slow.chunks.slice(1), ['data: {"t":1}\n\n', 'data: {"t":3}\n\n', 'data: {"t":4}\n\n'])
  assert.equal(slow.destroyed, false)
})

test('backpressure on the initial SSE write times out without waiting for another sample', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const server = fakeWebServer()
  const sampler = fakeSampler()
  t.after(registerRoutes(server, { sampler, history: emptyHistory }))
  const res = fakeResponse(() => false)
  const peer = ownerPeer()
  server.routes.get(STREAM_PATH).handler(request(STREAM_PATH), res, peer)

  t.mock.timers.tick(15_000)
  assert.equal(res.destroyed, true)
  res.emit('drain')
  sampler.emit({ t: 1 })
  assert.deepEqual(res.chunks, ['retry: 3000\n\n'])
  assert.deepEqual(res.eventNames(), [])
  assert.deepEqual(getEventListeners(peer.signal, 'abort'), [])
})

test('revoking a blocked stream drops buffered output without waiting for drain', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const server = fakeWebServer()
  const sampler = fakeSampler()
  t.after(registerRoutes(server, { sampler, history: emptyHistory }))
  const res = fakeResponse(() => false)
  const peer = ownerPeer()
  server.routes.get(STREAM_PATH).handler(request(STREAM_PATH), res, peer)
  sampler.emit({ t: 1 })

  await peer.dispose()
  assert.equal(res.destroyed, true)
  res.emit('drain')
  assert.deepEqual(res.chunks, ['retry: 3000\n\n'])
  assert.deepEqual(res.eventNames(), [])
})

for (const event of ['response close', 'Peer revocation', 'route disposal']) {
  test(`history cancels on ${event} and handles late read settlement`, async () => {
    const server = fakeWebServer()
    const res = fakeResponse()
    const peer = ownerPeer()
    let signal
    const delayed = Promise.withResolvers()
    const dispose = registerRoutes(server, {
      sampler: fakeSampler(),
      history: {
        read(_range, options) {
          signal = options?.signal
          return delayed.promise
        },
      },
    })
    const handled = server.routes.get(HISTORY_PATH).handler(request(HISTORY_PATH), res, peer)

    try {
      if (event === 'response close') res.destroy()
      if (event === 'Peer revocation') await peer.dispose()
      if (event === 'route disposal') dispose()
      assert.ok(signal instanceof AbortSignal)
      assert.equal(signal.aborted, true)
      assert.equal(res.destroyed, true)
      assert.deepEqual(res.eventNames(), [])
      assert.deepEqual(getEventListeners(peer.signal, 'abort'), [])
    } finally {
      dispose()
      if (event === 'Peer revocation') delayed.resolve({ points: [] })
      else delayed.reject(new Error('delayed read failure'))
      await handled
    }
    assert.equal(res.status, 0, 'cancellation must suppress a late HTTP response')
    assert.deepEqual(res.chunks, [])
  })
}

test('a duplicate history registration rolls back the live route and sampler subscription', () => {
  const server = fakeWebServer()
  const sampler = fakeSampler()
  const existing = { kind: 'exact', path: HISTORY_PATH, handler() {} }
  server.register(existing)

  assert.throws(() => registerRoutes(server, { sampler, history: emptyHistory }), /duplicate route/)
  assert.deepEqual([...server.routes.values()], [existing])
  assert.equal(sampler.listeners.size, 0)
})

test('a failing route disposer still releases the other route and active streams', () => {
  const server = fakeWebServer()
  const register = server.register
  server.register = (route) => {
    const release = register(route)
    if (route.path !== STREAM_PATH) return release
    return () => {
      release()
      throw new Error('injected stream release failure')
    }
  }
  const sampler = fakeSampler()
  const dispose = registerRoutes(server, { sampler, history: emptyHistory })
  const res = fakeResponse()
  server.routes.get(STREAM_PATH).handler(request(STREAM_PATH), res, ownerPeer())

  assert.throws(dispose)
  assert.equal(server.routes.size, 0)
  assert.equal(sampler.listeners.size, 0)
  assert.equal(res.writableEnded, true)
})

async function isolateHostResources(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-status-lifecycle-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(dir, { recursive: true, force: true })
  })

  // Keep process and timer side effects observable without launching NVIDIA or
  // waiting for either timer. The plugin still constructs the real sources.
  const children = new Set()
  const spawn = t.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter()
    child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} })
    child.kill = () => {
      children.delete(child)
      child.emit('exit', null, 'SIGTERM')
      return true
    }
    children.add(child)
    return child
  })
  syncBuiltinESMExports()
  t.after(() => {
    spawn.mock.restore()
    syncBuiltinESMExports()
  })

  const intervals = new Set()
  t.mock.method(globalThis, 'setInterval', () => {
    const handle = { unref() {} }
    intervals.add(handle)
    return handle
  })
  t.mock.method(globalThis, 'clearInterval', (handle) => intervals.delete(handle))
  return { children, intervals }
}

test('plugin resources are acquired inside the effect', async (t) => {
  const { children, intervals } = await isolateHostResources(t)
  const server = fakeWebServer()
  const refusal = new Error('effect registration refused')
  await assert.rejects(async () => await apply({
    webServer: server,
    effect() { throw refusal },
  }), (error) => error === refusal)

  assert.equal(children.size, 0)
  assert.equal(intervals.size, 0)
})

test('a failed plugin startup stops the acquired GPU process and history timer', async (t) => {
  const { children, intervals } = await isolateHostResources(t)
  const server = fakeWebServer()
  server.register({ kind: 'exact', path: HISTORY_PATH, handler() {} })
  await assert.rejects(async () => await apply({
    webServer: server,
    effect(setup) { return setup() },
  }), /duplicate route/)

  assert.equal(children.size, 0)
  assert.equal(intervals.size, 0)
})

test('plugin disposal gives the effect owner an awaitable cleanup', async (t) => {
  const { children, intervals } = await isolateHostResources(t)
  const server = fakeWebServer()
  let setupResult
  await apply({
    webServer: server,
    effect(setup) { return setupResult = setup() },
  })

  const release = await setupResult
  const completion = release()
  assert.equal(typeof completion?.then, 'function')
  await completion
  assert.equal(server.routes.size, 0)
  assert.equal(children.size, 0)
  assert.equal(intervals.size, 0)
})
