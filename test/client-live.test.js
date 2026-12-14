import assert from 'node:assert/strict'
import test from 'node:test'
import { loadClientModule } from '../test-support/load-client.js'

function clock() {
  let time = 0
  let nextId = 0
  const pending = new Map()
  return {
    now: () => time,
    setTimer(callback, delay) {
      const id = nextId++
      pending.set(id, { callback, at: time + delay })
      return id
    },
    clearTimer: (id) => pending.delete(id),
    pending: () => pending.size,
    jump: (ms) => { time += ms },
    advance(ms) {
      const until = time + ms
      for (;;) {
        const next = [...pending].sort((a, b) => a[1].at - b[1].at)[0]
        if (next === undefined || next[1].at > until) break
        const [id, { at, callback }] = next
        pending.delete(id)
        time = Math.max(time, at)
        callback()
      }
      time = until
    },
  }
}

class TestSource {
  constructor(url) {
    this.url = url
    this.closed = false
  }

  frame(payload) { this.onmessage?.({ data: JSON.stringify(payload) }) }
  close() { this.closed = true }
}

function fixture(options = {}) {
  const { createLiveFeed } = loadClientModule()
  assert.equal(typeof createLiveFeed, 'function', 'the registered client factory exposes the live feed')
  const timers = clock()
  const sources = []
  const feed = createLiveFeed({
    ...timers,
    random: () => 0.5,
    openSource(url) {
      const source = new TestSource(url)
      sources.push(source)
      return source
    },
    ...options,
  })
  return { feed, timers, sources }
}

const hostTime = 1_700_000_000_000
const sample = (t = hostTime) => ({
  t,
  cpu: { total: 0, perCore: [0, 0] },
  mem: { used: 512, total: 1024 },
  gpu: null,
  disks: [{ id: 'C:', total: 2048, free: 1024 }],
})

test('opening HTTP stays connecting and a missing first frame closes and retries', () => {
  const { feed, timers, sources } = fixture()
  feed.subscribe(() => {})
  const [first] = sources

  timers.advance(4_000)
  first.onopen?.()
  timers.advance(3_999)
  assert.equal(feed.getSnapshot().status, 'connecting')
  assert.equal(feed.getSnapshot().sample, null)
  assert.equal(first.closed, false)

  timers.advance(1)
  assert.equal(first.closed, true)
  assert.equal(feed.getSnapshot().status, 'reconnecting')
  timers.advance(1_099)
  assert.equal(sources.length, 1)
  timers.advance(1)
  assert.equal(sources.length, 2)
})

test('a complete first sample appears live even when host and client clocks differ', () => {
  const { feed, timers, sources } = fixture()
  const seen = []
  feed.subscribe(() => seen.push(feed.getSnapshot().status))
  timers.advance(7_999)
  sources[0].frame(sample())

  assert.equal(feed.getSnapshot().status, 'live')
  assert.equal(feed.getSnapshot().sample.t, hostTime)
  assert.equal(feed.getSnapshot().sample.cpu.total, 0)
  assert.deepEqual(seen, ['live'])
  timers.advance(1)
  assert.equal(sources[0].closed, false, 'a valid frame extends the original deadline')
})

test('malformed JSON and incomplete or invalid sample fields cannot provide a first frame', () => {
  const { feed, timers, sources } = fixture()
  feed.subscribe(() => {})
  const [first] = sources
  const initial = feed.getSnapshot()
  const rejected = [
    null,
    46,
    [],
    { t: hostTime },
    { ...sample(), t: String(hostTime) },
    { ...sample(), t: 9e15 },
    { ...sample(), cpu: { total: null, perCore: [0] } },
    { ...sample(), cpu: { total: 5, perCore: ['0'] } },
    { ...sample(), mem: { used: 9, total: 0 } },
    { ...sample(), gpu: {} },
    { ...sample(), disks: [null] },
  ]
  timers.advance(7_999)
  first.onmessage?.({ data: '<html>' })
  for (const invalid of rejected) {
    first.frame(invalid)
    assert.equal(feed.getSnapshot(), initial, `invalid frame: ${JSON.stringify(invalid)}`)
  }
  timers.advance(1)
  assert.equal(first.closed, true)
})

test('a GPU with unavailable measurements can appear alongside fresh CPU and memory', () => {
  const { feed, sources } = fixture()
  feed.subscribe(() => {})
  sources[0].frame({
    ...sample(),
    disks: [],
    gpu: { util: 0, vramUsed: null, vramTotal: 8192, tempC: null, powerW: null, at: hostTime },
  })
  assert.equal(feed.getSnapshot().status, 'live')
  assert.equal(feed.getSnapshot().sample.gpu.vramUsed, null)
})

test('duplicates and out-of-order frames cannot replace or extend the last valid reading', () => {
  const { feed, timers, sources } = fixture()
  feed.subscribe(() => {})
  const [first] = sources
  first.frame(sample())
  timers.advance(3_000)
  first.frame(sample(hostTime + 3_000))
  const current = feed.getSnapshot()
  timers.advance(7_999)
  first.frame({ ...sample(hostTime + 3_000), cpu: { total: 10, perCore: [10] } })
  first.frame(sample(hostTime + 2_000))
  assert.equal(feed.getSnapshot(), current)
  assert.equal(first.closed, false)

  timers.advance(1)
  assert.equal(first.closed, true)
  assert.equal(feed.getSnapshot().status, 'stale')
  assert.equal(feed.getSnapshot().sample, current.sample)
  assert.equal(feed.getSnapshot().sample.t, hostTime + 3_000)

  timers.advance(1_100)
  sources[1].frame(sample(hostTime + 3_000))
  assert.equal(feed.getSnapshot().status, 'stale')
  sources[1].frame(sample(hostTime + 12_000))
  assert.equal(feed.getSnapshot().status, 'live')
  assert.equal(feed.getSnapshot().sample.t, hostTime + 12_000)
})

test('an overdue stream cannot refresh the readout when a queued message precedes its timer', () => {
  const { feed, timers, sources } = fixture()
  feed.subscribe(() => {})
  const [first] = sources
  first.frame(sample())
  timers.jump(20_000)
  first.frame(sample(hostTime + 3_000))
  assert.equal(first.closed, true)
  assert.equal(feed.getSnapshot().status, 'stale')
  assert.equal(feed.getSnapshot().sample.t, hostTime)
  timers.advance(1_100)
  assert.equal(sources.length, 2)
})

test('retry delays grow despite HTTP opens, stay capped, and reset on a fresh sample', () => {
  const { feed, timers, sources } = fixture()
  feed.subscribe(() => {})

  for (const delay of [1_100, 2_000, 4_000, 8_000, 16_000, 27_000, 27_000]) {
    const count = sources.length
    const current = sources.at(-1)
    current.onopen?.()
    current.onerror?.()
    assert.equal(current.closed, true)
    timers.advance(delay - 1)
    assert.equal(sources.length, count)
    timers.advance(1)
    assert.equal(sources.length, count + 1)
  }

  const recovered = sources.at(-1)
  recovered.frame(sample())
  assert.equal(feed.getSnapshot().status, 'live')
  recovered.onerror?.()
  const count = sources.length
  timers.advance(1_099)
  assert.equal(sources.length, count)
  timers.advance(1)
  assert.equal(sources.length, count + 1)
})

test('a synchronous source constructor failure also uses the backoff', () => {
  let attempts = 0
  const { feed, timers } = fixture({
    openSource() {
      attempts += 1
      throw new Error('could not start EventSource')
    },
  })
  feed.subscribe(() => {})
  assert.equal(feed.getSnapshot().status, 'reconnecting')
  assert.equal(attempts, 1)
  timers.advance(1_100)
  assert.equal(attempts, 2)
  timers.advance(1_999)
  assert.equal(attempts, 2)
  timers.advance(1)
  assert.equal(attempts, 3)
})

test('the same failure can retry at different times within the backoff bounds', () => {
  for (const [random, delay] of [[0, 1_000], [0.99, 1_198]]) {
    const { feed, timers, sources } = fixture({ random: () => random })
    feed.subscribe(() => {})
    sources[0].onerror?.()
    timers.advance(delay - 1)
    assert.equal(sources.length, 1)
    timers.advance(1)
    assert.equal(sources.length, 2)
  }
})

test('two subscribers share a single source until the last unsubscribe', () => {
  const { feed, timers, sources } = fixture()
  assert.equal(sources.length, 0)
  const seen = []
  const offA = feed.subscribe(() => seen.push('a'))
  const offB = feed.subscribe(() => seen.push('b'))
  assert.equal(sources.length, 1)
  sources[0].frame(sample())
  assert.deepEqual(seen, ['a', 'b'])

  offA()
  offA()
  assert.equal(sources[0].closed, false)
  sources[0].frame(sample(hostTime + 3_000))
  assert.deepEqual(seen, ['a', 'b', 'b'])
  offB()
  assert.equal(sources[0].closed, true)
  assert.equal(timers.pending(), 0)
  timers.advance(60_000)
  assert.equal(sources.length, 1)

  feed.subscribe(() => {})
  assert.equal(sources.length, 2)
  assert.equal(feed.getSnapshot().status, 'stale')
  sources[1].frame(sample(hostTime + 3_000))
  assert.equal(feed.getSnapshot().status, 'stale', 'a remount does not turn a repeated sample into live data')
})

test('unsubscribing during backoff cancels the timer and a remount respects the existing retry time', () => {
  const { feed, timers, sources } = fixture()
  const off = feed.subscribe(() => {})
  sources[0].onerror?.()
  timers.advance(500)
  off()
  assert.equal(timers.pending(), 0)

  feed.subscribe(() => {})
  assert.equal(sources.length, 1)
  timers.advance(599)
  assert.equal(sources.length, 1)
  timers.advance(1)
  assert.equal(sources.length, 2)
})

test('late callbacks from retired sources cannot change the active reading or schedule retries', () => {
  const { feed, timers, sources } = fixture()
  feed.subscribe(() => {})
  const [first] = sources
  const lateMessage = first.onmessage
  const lateError = first.onerror
  first.onerror?.()
  timers.advance(1_100)
  sources[1].frame(sample())

  lateMessage({ data: JSON.stringify(sample(hostTime + 3_000)) })
  lateError()
  assert.equal(feed.getSnapshot().sample.t, hostTime)
  assert.equal(feed.getSnapshot().status, 'live')
  assert.equal(sources[1].closed, false)
  timers.advance(7_999)
  assert.equal(sources.length, 2)
})

test('a host clock rollback recovers only after lower timestamps advance on a new stream', () => {
  const { feed, timers, sources } = fixture()
  feed.subscribe(() => {})
  const [first] = sources
  const hostAfterRollback = hostTime - 3_600_000
  first.frame(sample())
  timers.advance(3_000)
  first.frame(sample(hostAfterRollback))
  timers.advance(3_000)
  first.frame(sample(hostAfterRollback + 3_000))
  assert.equal(feed.getSnapshot().sample.t, hostTime)

  timers.advance(3_100)
  assert.equal(first.closed, true)
  const second = sources[1]
  second.frame(sample(hostAfterRollback + 6_000))
  second.frame(sample(hostAfterRollback + 9_000))
  assert.equal(feed.getSnapshot().status, 'stale', 'an immediate burst does not establish a new host clock')
  timers.advance(3_000)
  second.frame(sample(hostAfterRollback + 9_000))
  assert.equal(feed.getSnapshot().status, 'stale', 'a repeated rollback candidate is still a duplicate')
  second.frame(sample(hostAfterRollback + 12_000))
  assert.equal(feed.getSnapshot().status, 'live')
  assert.equal(feed.getSnapshot().sample.t, hostAfterRollback + 12_000)
})

test('disposing the plugin retires the stream, timers, and future subscriptions', () => {
  const { feed, timers, sources } = fixture()
  const off = feed.subscribe(() => {})
  const lateError = sources[0].onerror
  feed.dispose()
  feed.dispose()
  off()
  assert.equal(sources[0].closed, true)
  assert.equal(timers.pending(), 0)

  lateError()
  feed.subscribe(() => assert.fail('disposed feed invoked a new subscriber'))
  timers.advance(60_000)
  assert.equal(sources.length, 1)
  assert.equal(timers.pending(), 0)
})

test('a retained reading displays its sample date and time while stale', () => {
  const { formatLiveStatus } = loadClientModule()
  assert.equal(typeof formatLiveStatus, 'function', 'the dock exposes its status formatter')
  const labels = { stale: 'Stale', lastSample: 'Last sample' }
  const previous = sample(new Date(2026, 11, 14, 12, 34, 56).getTime())
  assert.equal(formatLiveStatus({ status: 'stale', sample: previous }, (key) => labels[key]), 'Stale · Last sample 12-14 12:34:56')
})

test('the live request resolves within the page’s DSH mount prefix', () => {
  const { feed, sources } = fixture()
  feed.subscribe(() => {})
  for (const prefix of ['/', '/ui/']) {
    const page = `https://dsh.example${prefix}?key=local#conversation`
    assert.equal(new URL(sources[0].url, page).href, `https://dsh.example${prefix}dsh-system-status/stream`)
  }
})

test('the history request resolves within the page’s DSH mount prefix', () => {
  const { HISTORY_URL } = loadClientModule()
  for (const prefix of ['/', '/ui/']) {
    const page = `https://dsh.example${prefix}?key=local#conversation`
    assert.equal(new URL(HISTORY_URL, page).href, `https://dsh.example${prefix}dsh-system-status/history`)
  }
})
