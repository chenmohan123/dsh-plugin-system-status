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

test('a legacy response does not present the last bucket start as an exact sample time', async () => {
  const { reader, calls } = setupReader()
  const request = reader.refresh()
  await Promise.resolve()
  calls[0].resolve(reply({ ...payload(), points: [{ t: 8000, cpu: { total: 30 } }], lastSampleAt: undefined }))
  await request
  const { lastSampleAt, lastBucketAt } = reader.getSnapshot().payload
  assert.equal(lastSampleAt, null)
  assert.equal(lastBucketAt, 8000)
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

test('a visible seven-day marker can be picked a few screen pixels away', () => {
  const { createHistoryTimeScale, nearestHistoryPoint } = loadClientModule()
  const time = createHistoryTimeScale(0, 604_800_000)
  const points = [at(302_400_000)]
  const screenWidth = 300
  const hitTolerance = time.millisecondsForPixels(6, screenWidth)
  const timestampAtPixel = (pixel) => time.timestampAt(pixel * 640 / screenWidth)
  assert.equal(nearestHistoryPoint(points, timestampAtPixel(154), () => true, 2_016_000, hitTolerance), 0)
  assert.equal(nearestHistoryPoint(points, timestampAtPixel(180), () => true, 2_016_000, hitTolerance), null)
})

test('a selected time stays in its bucket when leading buckets slide out on refresh', () => {
  const { historyPointAt } = loadClientModule()
  const selected = 55_000
  const refreshed = [at(62_000, 30, 54_000), at(86_000, 35, 74_000)]
  assert.equal(historyPointAt(refreshed, selected, () => true), refreshed[0])
  assert.equal(historyPointAt(refreshed.slice(1), selected, () => true), null)
})

test('an outage inside a single history bucket remains a gap', () => {
  const { historyPointAt, nearestHistoryPoint, segmentsOf } = loadClientModule()
  const spanning = {
    ...at(120_000, 40, 60_000),
    coverage: [[60_000, 63_000], [117_000, 120_000]],
  }
  const points = [at(55_000), spanning]
  assert.equal(segmentsOf(points, (point) => point.cpu.total, 60_000).length, 2)
  assert.equal(historyPointAt(points, 90_000, () => true), null)
  assert.equal(nearestHistoryPoint(points, 90_000, () => true, 60_000, 1000), null)
  assert.equal(historyPointAt(points, 62_000, () => true), spanning)
})

test('GPU history does not mark periods where only CPU and memory were sampled', () => {
  const { gpuHistoryCoverage, historyPointAt, segmentsOf, vramPercent } = loadClientModule()
  const point = {
    ...at(120_000, 40, 60_000),
    coverage: [[60_000, 63_000], [117_000, 120_000]],
    gpu: { vramPercent: 25, coverage: { vramPercent: [[60_000, 63_000]] } },
  }
  const intervals = (sample) => gpuHistoryCoverage(sample, 'vramPercent')
  const hasReading = (sample) => Number.isFinite(vramPercent(sample))
  assert.equal(historyPointAt([point], 120_000, hasReading, intervals), null)
  assert.equal(historyPointAt([point], 62_000, hasReading, intervals), point)
  const runs = segmentsOf([point], vramPercent, 60_000, intervals)
  assert.equal(runs.length, 1)
  assert.equal(runs[0][0].end, 63_000)
})

test('a heavily fragmented history series draws a bounded number of visible markers', () => {
  const { historySeriesPaths, createHistoryTimeScale } = loadClientModule()
  const bucketMs = 2_016_000
  const buckets = Array.from({ length: 300 }, (_, index) => {
    const start = index * bucketMs
    const coverage = Array.from({ length: 168 }, (_, offset) => {
      const t = start + offset * 12_000
      return [t, t]
    })
    return { ...at(coverage.at(-1)[1], 25, start), coverage }
  })
  const time = createHistoryTimeScale(0, 604_800_000)
  const { lines, marks } = historySeriesPaths(buckets, (point) => point.cpu.total, bucketMs, time.toX, (value) => 100 - value)
  assert.equal(lines, '', 'isolated points must not be connected')
  const markers = marks.match(/M/g)?.length ?? 0
  assert.ok(markers > 0 && markers <= 640, `expected at most one marker per plot column, found ${markers}`)
})

test('long history labels distinguish dates with the same local clock time', () => {
  const { formatHistoryTime } = loadClientModule()
  const t = new Date(2026, 11, 13, 12, 34, 56).getTime()
  assert.equal(formatHistoryTime(t, '1h'), '12:34')
  assert.equal(formatHistoryTime(t, '24h'), '12-13 12:34')
  assert.equal(formatHistoryTime(t, '7d', true), '12-13 12:34:56')
})

test('a short history window crossing local midnight also displays the dates', () => {
  const { historyNeedsDate, formatHistoryTime } = loadClientModule()
  const start = new Date(2026, 11, 13, 23, 30).getTime()
  const end = new Date(2026, 11, 14, 0, 30).getTime()
  const includeDate = historyNeedsDate('1h', start, end)
  assert.equal(includeDate, true)
  assert.equal(formatHistoryTime(start, '1h', false, includeDate), '12-13 23:30')
  assert.equal(formatHistoryTime(end, '1h', false, includeDate), '12-14 00:30')
})

test('unknown VRAM usage is a gap while a measured zero remains a reading', () => {
  const { vramPercent } = loadClientModule()
  assert.ok(Number.isNaN(vramPercent({ gpu: { vramUsed: null, vramTotal: 1000 } })))
  assert.equal(vramPercent({ gpu: { vramUsed: 0, vramTotal: 1000 } }), 0)
  assert.equal(vramPercent({ gpu: { vramUsed: 250, vramTotal: 1000 } }), 25)
})

test('a modern VRAM bucket uses only same-sample pairs for its percentage', () => {
  const { vramPercent } = loadClientModule()
  assert.ok(Number.isNaN(vramPercent({ gpu: { vramUsed: 250, vramTotal: 1000, vramPercent: null } })))
  assert.equal(vramPercent({ gpu: { vramUsed: 250, vramTotal: 1000, vramPercent: 15 } }), 15)
})
