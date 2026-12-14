import test from 'node:test'
import assert from 'node:assert/strict'
import { loadClientModule } from '../test-support/load-client.js'

const at = (time, value = 30, first = time) => ({
  t: time,
  firstSampleAt: first,
  lastSampleAt: time,
  cpu: { total: value },
  mem: { used: 40, total: 100 },
  gpu: null,
  disks: [],
})
const payload = (time = 9000) => ({
  points: [at(time)],
  lastSampleAt: time,
  from: 1000,
  until: 10_000,
  bucketMs: 1000,
})
const reply = (data) => ({ ok: true, json: async () => data })

function setupReader() {
  const calls = []
  const timers = new Map()
  const reader = loadClientModule().createHistoryReader({
    fetchImpl: (url, options) => new Promise((resolve, reject) => calls.push({ url, options, resolve, reject })),
    makeAbortController: () => new AbortController(),
    setTimer(fn, ms) {
      const id = Symbol()
      timers.set(id, { fn, ms })
      return id
    },
    clearTimer: (id) => timers.delete(id),
    now: () => 10_000,
  })
  return { reader, calls, timers }
}

test('changing the history range aborts the old request and ignores a late response', async () => {
  const { reader, calls } = setupReader()
  const oldest = reader.refresh()
  await Promise.resolve()
  const newest = reader.setRange('7d')
  assert.equal(reader.getSnapshot().range, '7d')
  assert.equal(reader.getSnapshot().payload, null)
  assert.equal(reader.getSnapshot().loading, true)
  assert.equal(calls[0].options.signal.aborted, true)
  await Promise.resolve()
  assert.match(calls[1].url, /^\.\/dsh-system-status\/history\?range=7d$/)
  calls[1].resolve(reply(payload(8000)))
  await newest
  calls[0].resolve(reply(payload(9000)))
  await oldest
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(reader.getSnapshot().payload.lastSampleAt, 8000)
})

test('a same-range refresh reuses the in-flight read and retains the chart on error', async () => {
  const { reader, calls } = setupReader()
  const first = reader.refresh()
  assert.equal(reader.refresh(), first)
  await Promise.resolve()
  assert.equal(calls.length, 1)
  calls[0].resolve(reply(payload()))
  await first
  const refresh = reader.refresh()
  assert.equal(reader.getSnapshot().payload.lastSampleAt, 9000)
  await Promise.resolve()
  calls[1].resolve({ ok: false, status: 503 })
  await refresh
  assert.equal(reader.getSnapshot().loading, false)
  assert.equal(reader.getSnapshot().payload.lastSampleAt, 9000)
  assert.match(reader.getSnapshot().error, /503/)
})

test('a timed-out history request unlocks retry even when fetch never responds', async () => {
  const { reader, calls, timers } = setupReader()
  const expired = reader.refresh()
  await Promise.resolve()
  const [{ fn, ms }] = timers.values()
  assert.equal(ms, 15_000)
  fn()
  await expired
  assert.equal(calls[0].options.signal.aborted, true)
  assert.equal(reader.getSnapshot().loading, false)
  assert.equal(reader.getSnapshot().error, 'timeout')
  const pending = reader.refresh()
  await Promise.resolve()
  assert.equal(calls.length, 2)
  reader.dispose()
  await pending
  assert.equal(calls[1].options.signal.aborted, true)
  assert.equal(timers.size, 0)
})

test('history uses the last actual sample and reads legacy timestamps', async () => {
  const { reader, calls } = setupReader()
  const request = reader.setRange('24h')
  await Promise.resolve()
  const roundedBucket = { ...at(6000), lastSampleAt: 6700 }
  const { firstSampleAt, lastSampleAt, ...legacy } = at(1000)
  calls[0].resolve(reply({ points: [legacy, roundedBucket], from: 1000, until: 9000, bucketMs: 2000 }))
  await request
  assert.equal(reader.getSnapshot().payload.lastSampleAt, 6700)
  reader.dispose()
})

test('chart picking inverts the SVG time scale including the plot padding', () => {
  const { createHistoryTimeScale } = loadClientModule()
  const time = createHistoryTimeScale(0, 604_800_000)
  assert.equal(time.toX(0), 8)
  assert.equal(time.toX(604_800_000), 632)
  assert.equal(time.timestampAt(8), 0)
  assert.equal(time.timestampAt(632), 604_800_000)
  assert.equal(time.timestampAt(320), 302_400_000)
})

test('an uncovered history interval breaks the line and keeps the tooltip empty', () => {
  const { segmentsOf, nearestHistoryPoint } = loadClientModule()
  const first = at(60_000, 25, 54_000)
  const next = at(180_000, 40, 172_000)
  const getValue = (point) => point.cpu.total
  const points = [first, next]
  assert.equal(segmentsOf(points, getValue, 60_000).length, 2)
  assert.equal(nearestHistoryPoint(points, 120_000, (point) => Number.isFinite(getValue(point)), 60_000), null)
  assert.equal(nearestHistoryPoint(points, 55_000, () => true, 60_000), 0)
})

test('long history labels distinguish dates with the same local clock time', () => {
  const { formatHistoryTime } = loadClientModule()
  const t = new Date(2026, 11, 13, 12, 34, 56).getTime()
  assert.equal(formatHistoryTime(t, '1h'), '12:34')
  assert.equal(formatHistoryTime(t, '24h'), '12-13 12:34')
  assert.equal(formatHistoryTime(t, '7d', true), '12-13 12:34:56')
})

test('unknown VRAM usage is a gap while a measured zero remains a reading', () => {
  const { vramPercent } = loadClientModule()
  assert.ok(Number.isNaN(vramPercent({ gpu: { vramUsed: null, vramTotal: 1000 } })))
  assert.equal(vramPercent({ gpu: { vramUsed: 0, vramTotal: 1000 } }), 0)
  assert.equal(vramPercent({ gpu: { vramUsed: 250, vramTotal: 1000 } }), 25)
})
