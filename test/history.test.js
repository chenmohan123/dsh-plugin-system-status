import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { aggregate, createHistoryStore, downsample, parseLines } from '../host/history.js'

const sampleAt = (t, overrides = {}) => ({
  t,
  cpu: { total: 10, perCore: [] },
  mem: { used: 100, total: 200 },
  gpu: null,
  disks: [{ id: 'C:', total: 1000, free: 500 }],
  ...overrides,
})

const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000

function setTimeZone(t, zone) {
  const previous = process.env.TZ
  process.env.TZ = zone
  t.after(() => {
    if (previous === undefined) delete process.env.TZ
    else process.env.TZ = previous
  })
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-status-'))
  let store
  t.after(async () => {
    await store?.close()
    await rm(dir, { recursive: true, force: true })
  })
  return {
    dir,
    createStore(options) {
      store = createHistoryStore({ dir, flushMs: 60_000, ...options })
      return store
    },
    write(name, ...samples) {
      return writeFile(join(dir, name), samples.map((sample) => JSON.stringify(sample)).join('\n'))
    },
  }
}

test('parseLines skips malformed and schema-incompatible lines', () => {
  const text = [
    JSON.stringify(sampleAt(1)),
    'not json',
    '',
    JSON.stringify({ t: 2 }),
    JSON.stringify(sampleAt(3)),
  ].join('\n')
  assert.deepEqual(
    parseLines(text).map((sample) => sample.t),
    [1, 3],
  )
})

test('downsample caps the point count and keeps both ends', () => {
  const samples = Array.from({ length: 1000 }, (_, index) => sampleAt(index))
  const result = downsample(samples, 300)
  assert.equal(result.length, 300)
  assert.equal(result[0].t, 0)
  assert.equal(result[299].t, 999)
  assert.equal(downsample(samples.slice(0, 10), 300).length, 10)
})

test('aggregate averages inside a bucket and leaves empty buckets out', () => {
  const result = aggregate([sampleAt(1000), sampleAt(1500), sampleAt(5000)], 2000)
  assert.equal(result.length, 2)
  assert.equal(result[0].t, 0)
  assert.equal(result[0].cpu.total, 10)
  assert.equal(result[1].t, 4000)
})

test('the store appends, reads a window, and survives a torn line', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-status-'))
  const now = () => 1_700_000_000_000
  const store = createHistoryStore({ dir, flushMs: 60000, now })
  store.push(sampleAt(now() - 5000))
  store.push(sampleAt(now() - 1000))
  await store.flush()

  const dayFile = (await readdir(dir)).find((name) => name.endsWith('.jsonl'))
  const text = await readFile(join(dir, dayFile), 'utf8')
  assert.equal(text.trim().split('\n').length, 2)

  await writeFile(join(dir, dayFile), text + 'torn-line\n', 'utf8')
  const window = await store.read('1h')
  assert.equal(window.disabled, false)
  assert.ok(window.points.length >= 1)
  assert.ok(window.points.every((point) => point.t <= now() && point.t >= now() - 3600 * 1000))
  await store.close()
})

test('prune removes files older than the retention window', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-status-'))
  const now = () => 1_700_000_000_000
  const old = new Date(now() - 9 * 24 * 3600 * 1000)
  const name = `${old.getFullYear()}-${String(old.getMonth() + 1).padStart(2, '0')}-${String(
    old.getDate(),
  ).padStart(2, '0')}.jsonl`
  await writeFile(join(dir, name), '', 'utf8')

  const store = createHistoryStore({ dir, retentionDays: 7, now })
  await store.prune()
  assert.deepEqual(await readdir(dir), [])
  await store.close()
})

test('an unwritable directory disables persistence instead of throwing', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-status-'))
  const blocker = join(base, 'not-a-directory')
  await writeFile(blocker, 'x', 'utf8')
  const store = createHistoryStore({ dir: join(blocker, 'nested'), now: () => Date.now(), flushMs: 60000 })
  store.push(sampleAt(Date.now()))
  await store.flush()
  assert.equal(store.disabled, true)
  const result = await store.read('1h')
  assert.equal(result.disabled, true)
  assert.deepEqual(result.points, [])
  await store.close()
})

test('read reports the window and bucket it covered', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-status-'))
  const now = () => 1_700_000_000_000
  const store = createHistoryStore({ dir, now, flushMs: 60000 })
  store.push(sampleAt(now() - 1000))
  await store.flush()

  const result = await store.read('24h')
  assert.equal(result.until, now())
  assert.equal(result.from, now() - 24 * 3600 * 1000)
  assert.equal(result.bucketMs, Math.ceil((24 * 3600 * 1000) / 300))
  assert.equal(result.disabled, false)
  assert.equal(result.lastWriteAt, now())
  await store.close()
})

test('a history directory that does not exist yet is empty, not unreadable', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-status-'))
  const store = createHistoryStore({ dir: join(base, 'never-created'), now: () => Date.now(), flushMs: 60000 })
  const result = await store.read('1h')
  assert.deepEqual(result.points, [])
  assert.equal(result.reason, undefined)
  assert.equal(result.disabled, false)
  await store.close()
})

test('gpu fields are averaged only over the samples that carry them', () => {
  const withTemp = sampleAt(1000, {
    gpu: { util: 10, vramUsed: 100, vramTotal: 1000, tempC: 40, powerW: 20 },
  })
  const withoutTemp = sampleAt(1500, {
    gpu: { util: 20, vramUsed: 200, vramTotal: 1000, tempC: null, powerW: null },
  })
  const [bucket] = aggregate([withTemp, withoutTemp], 10000)
  assert.equal(bucket.gpu.util, 15)
  assert.equal(bucket.gpu.tempC, 40, 'a missing reading does not average in as zero')
  assert.equal(bucket.gpu.powerW, 20)
})

test('prune preserves the local day that still overlaps the seven-day window', async (t) => {
  const { dir, createStore, write } = await fixture(t)
  const cutoff = new Date(2026, 1, 1, 12).getTime()
  await write('2026-01-29.jsonl', sampleAt(cutoff - 3 * DAY_MS))
  await write('2026-02-01.jsonl', sampleAt(cutoff - 1), sampleAt(cutoff))

  const store = createStore({ now: () => cutoff + 7 * DAY_MS })
  await store.prune()
  assert.deepEqual(await readdir(dir), ['2026-02-01.jsonl'])
  const result = await store.read('7d')
  assert.deepEqual(result.points.map((point) => point.t), [cutoff])
  assert.equal(result.lastSampleAt, cutoff)
})

test('prune leaves files whose names do not describe a valid calendar day', async (t) => {
  const { dir, createStore, write } = await fixture(t)
  await write('2026-02-31.jsonl')
  const store = createStore({ now: () => new Date(2026, 3, 1).getTime() })
  await store.prune()
  assert.deepEqual(await readdir(dir), ['2026-02-31.jsonl'])
})

test('an idle store prunes again when a local day has fully expired', async (t) => {
  const { dir, createStore, write } = await fixture(t)
  const dayEnd = Date.UTC(2026, 1, 2, 12, 2)
  let clock = dayEnd + 7 * DAY_MS - 1
  t.mock.timers.enable({ apis: ['setInterval'] })
  await write('2026-02-01.jsonl', sampleAt(dayEnd - 1))
  const store = createStore({ now: () => clock, flushMs: 5000 })
  await store.prune()
  assert.deepEqual(await readdir(dir), ['2026-02-01.jsonl'])

  clock = dayEnd + 7 * DAY_MS
  t.mock.timers.tick(5000)
  await store.flush()
  assert.deepEqual(await readdir(dir), [])
})

test('a flush writes each sample to its local date across midnight', async (t) => {
  const { dir, createStore } = await fixture(t)
  const midnight = new Date(2026, 1, 2).getTime()
  const before = sampleAt(midnight - 1000)
  const after = sampleAt(midnight + 1000)
  const store = createStore({ now: () => after.t })
  store.push(before)
  store.push(after)
  await store.flush()

  assert.deepEqual((await readdir(dir)).sort(), ['2026-02-01.jsonl', '2026-02-02.jsonl'])
  assert.equal(await readFile(join(dir, '2026-02-01.jsonl'), 'utf8'), `${JSON.stringify(before)}\n`)
  assert.equal(await readFile(join(dir, '2026-02-02.jsonl'), 'utf8'), `${JSON.stringify(after)}\n`)
})

test('a flush after an unterminated row preserves the next valid sample', async (t) => {
  const { dir, createStore } = await fixture(t)
  const until = new Date(2026, 1, 1, 12).getTime()
  const store = createStore({ now: () => until })
  store.push(sampleAt(until - 30_000))
  await store.flush()
  await appendFile(join(dir, '2026-02-01.jsonl'), '{"t":')
  store.push(sampleAt(until))
  await store.flush()

  const { points } = await store.read()
  assert.deepEqual(points.map((point) => point.t), [until - 30_000, until])
})

test('read uses the true timestamp of a row in a legacy next-day file', async (t) => {
  const { createStore, write } = await fixture(t)
  const until = new Date(2026, 1, 1, 23, 59).getTime()
  const last = until - 1000
  await write('2026-02-02.jsonl', sampleAt(last), sampleAt(until + 120_000))

  const result = await createStore({ now: () => until }).read()
  assert.equal(result.points.length, 1)
  assert.equal(result.points[0].t, last)
  assert.equal(result.points[0].firstSampleAt, last)
  assert.equal(result.points[0].lastSampleAt, last)
  assert.equal(result.lastSampleAt, last)
})

test('read includes late samples on a 25-hour local day', async (t) => {
  setTimeZone(t, 'America/New_York')
  const { createStore, write } = await fixture(t)
  const late = Date.parse('2026-11-02T04:55:00Z') // Nov 1, 23:55 EST
  const until = Date.parse('2026-11-02T05:50:00Z') // Nov 2, 00:50 EST
  await write('2026-11-01.jsonl', sampleAt(late))

  const result = await createStore({ now: () => until }).read()
  assert.deepEqual(result.points.map((point) => point.t), [late])
})

test('a recent Los Angeles sample remains readable and retained after switching to Shanghai', async (t) => {
  setTimeZone(t, 'America/Los_Angeles')
  const { dir, createStore } = await fixture(t)
  const recorded = Date.parse('2026-12-07T02:00:00Z')
  let clock = recorded
  const store = createStore({ now: () => clock })
  store.push(sampleAt(recorded))
  await store.flush()
  assert.deepEqual(await readdir(dir), ['2026-12-06.jsonl'])

  process.env.TZ = 'Asia/Shanghai'
  clock = Date.parse('2026-12-13T17:00:00Z')
  const result = await store.read('7d')
  await store.prune()
  assert.deepEqual({ latest: result.lastSampleAt, files: await readdir(dir) }, {
    latest: recorded,
    files: ['2026-12-06.jsonl'],
  })
})

test('read sees a legacy next-day file across the global time zone offsets', async (t) => {
  setTimeZone(t, 'Etc/GMT+12')
  const { createStore, write } = await fixture(t)
  const recorded = Date.parse('2026-02-01T09:59:57Z') // Feb 1, 23:59:57 in UTC+14
  await write('2026-02-02.jsonl', sampleAt(recorded))

  const result = await createStore({ now: () => recorded + 1000 }).read()
  assert.equal(result.lastSampleAt, recorded)
})

test('a legacy previous-day file can contain a sample just after midnight', async (t) => {
  setTimeZone(t, 'UTC')
  const { dir, createStore, write } = await fixture(t)
  const recorded = Date.parse('2026-02-02T12:00:03Z') // Feb 2, 00:00:03 in UTC-12
  await write('2026-02-01.jsonl', sampleAt(recorded))
  const store = createStore({ now: () => recorded + 7 * DAY_MS })
  await store.prune()

  const result = await store.read('7d')
  assert.deepEqual(await readdir(dir), ['2026-02-01.jsonl'])
  assert.equal(result.lastSampleAt, recorded)
})

test('retention checks real rows when an old writer badly misdated a file', async (t) => {
  setTimeZone(t, 'UTC')
  const { dir, createStore, write } = await fixture(t)
  const recorded = Date.parse('2026-02-02T12:10:00Z')
  await write('2026-02-01.jsonl', sampleAt(recorded), sampleAt(recorded - DAY_MS))
  let clock = recorded + 7 * DAY_MS - 1000
  const store = createStore({ now: () => clock })
  await store.prune()
  assert.deepEqual(await readdir(dir), ['2026-02-01.jsonl'])
  assert.equal((await store.read('7d')).lastSampleAt, recorded)

  clock += 2000
  await store.prune()
  assert.deepEqual(await readdir(dir), [])
})

test('retention keeps a file if another writer appends during the expiry scan', async (t) => {
  setTimeZone(t, 'UTC')
  const { dir, createStore, write } = await fixture(t)
  const name = '2026-02-01.jsonl'
  const path = join(dir, name)
  const now = Date.parse('2026-02-10T12:00:00Z')
  const recent = sampleAt(now - 3000)
  await write(name, sampleAt(now - 9 * DAY_MS))
  const createReadStream = fs.createReadStream
  let appended = false
  const mocked = t.mock.method(fs, 'createReadStream', (file, options) => {
    const stream = createReadStream(file, options)
    if (file === path && !appended) {
      stream.once('end', () => {
        fs.appendFileSync(path, `\n${JSON.stringify(recent)}\n`)
        appended = true
      })
    }
    return stream
  })
  syncBuiltinESMExports()
  t.after(() => {
    mocked.mock.restore()
    syncBuiltinESMExports()
  })

  const store = createStore({ now: () => now })
  await store.prune()
  assert.equal(appended, true)
  assert.equal((await store.read('7d')).lastSampleAt, recent.t)
})

test('malformed optional metrics do not prevent aggregation of valid readings', async (t) => {
  const { createStore, write } = await fixture(t)
  const until = new Date(2026, 1, 1, 12).getTime()
  await write(
    '2026-02-01.jsonl',
    sampleAt(until - 1000, { cpu: { total: 30 }, disks: { id: 'C:', total: 1000, free: 500 } }),
    sampleAt(until - 3000, {
      gpu: { util: null, vramUsed: 'unknown', tempC: 41, powerW: [] },
      disks: [
        null,
        { id: 'D:', total: 'wrong', free: 100 },
        { id: 'E:', total: 1e308, free: 0 },
        { id: 'F:', total: 100, free: 200 },
        { id: 'not-a-drive', total: 1000, free: 500 },
        { id: 'C:', total: 1000, free: 500 },
      ],
    }),
  )

  const result = await createStore({ now: () => until }).read()
  assert.deepEqual(result.points, [{
    t: until - 1000,
    firstSampleAt: until - 3000,
    lastSampleAt: until - 1000,
    coverage: [[until - 3000, until - 1000]],
    cpu: { total: 20, perCore: [] },
    mem: { used: 100, total: 200 },
    gpu: {
      util: null, vramUsed: null, vramTotal: null, tempC: 41, powerW: null, vramPercent: null,
      coverage: { tempC: [[until - 3000, until - 3000]] },
    },
    disks: [{ id: 'C:', total: 1000, free: 500 }],
  }])
  assert.equal(result.lastSampleAt, until - 1000)
})

test('malformed required metrics do not contribute to history coverage', async (t) => {
  const { dir, createStore } = await fixture(t)
  const until = new Date(2026, 1, 1, 12).getTime()
  await writeFile(join(dir, '2026-02-01.jsonl'), [
    JSON.stringify(sampleAt(until - 4000)),
    JSON.stringify(sampleAt(until - 3000, { mem: { total: 200 } })),
    JSON.stringify(sampleAt(until - 2000, { cpu: { total: 'overflow' } })).replace('"overflow"', '1e309'),
  ].join('\n'))

  const result = await createStore({ now: () => until }).read()
  assert.equal(result.points.length, 1)
  assert.equal(result.points[0].cpu.total, 10)
  assert.equal(result.points[0].mem.used, 100)
  assert.equal(result.points[0].firstSampleAt, until - 4000)
  assert.equal(result.lastSampleAt, until - 4000)
})

test('impossible finite required readings are skipped before aggregating history', async (t) => {
  const { createStore, write } = await fixture(t)
  const until = new Date(2026, 1, 1, 12).getTime()
  await write('2026-02-01.jsonl',
    sampleAt(until - 6000),
    sampleAt(until - 5000, { cpu: { total: 1e308 } }),
    sampleAt(until - 4000, { cpu: { total: -1 } }),
    sampleAt(until - 3000, { mem: { used: 200, total: 100 } }),
    sampleAt(until - 2000, { mem: { used: 0, total: 0 } }),
    sampleAt(until - 1000, { mem: { used: 0, total: 1e308 } }),
  )

  const { points, lastSampleAt } = await createStore({ now: () => until }).read()
  assert.equal(points.length, 1)
  assert.equal(points[0].cpu.total, 10)
  assert.deepEqual(points[0].mem, { used: 100, total: 200 })
  assert.equal(lastSampleAt, until - 6000)
})

test('history averages percentages of paired VRAM readings in each bucket', async (t) => {
  const { createStore, write } = await fixture(t)
  const until = new Date(2026, 1, 1, 12).getTime()
  await write('2026-02-01.jsonl',
    sampleAt(until - 6000, { gpu: { vramUsed: 0, vramTotal: 10 } }),
    sampleAt(until - 5000, { gpu: { vramUsed: 900, vramTotal: 1000 } }),
    sampleAt(until - 4000, { gpu: { vramUsed: 300 } }),
    sampleAt(until - 3000, { gpu: { vramTotal: 2000 } }),
    sampleAt(until - 2000, { gpu: { vramUsed: 300, vramTotal: 100 } }),
    sampleAt(until - 1000, { gpu: { util: 101, powerW: 1e308, vramUsed: 1e308, vramTotal: 1e308 } }),
  )

  const { points } = await createStore({ now: () => until }).read()
  assert.equal(points[0].gpu.vramPercent, 45)
  assert.equal(points[0].gpu.util, null)
  assert.equal(points[0].gpu.powerW, null)
  assert.equal(points[0].gpu.vramUsed, 375)
  assert.equal(points[0].gpu.vramTotal, 778)
})

test('history gives null VRAM percent when only separate readings are available', async (t) => {
  const { createStore, write } = await fixture(t)
  const until = new Date(2026, 1, 1, 12).getTime()
  await write('2026-02-01.jsonl',
    sampleAt(until - 6000, { gpu: { vramUsed: 300 } }),
    sampleAt(until - 3000, { gpu: { vramTotal: 1000 } }),
  )

  const { points } = await createStore({ now: () => until }).read()
  assert.deepEqual(points[0].gpu, {
    util: null, vramUsed: 300, vramTotal: 1000, tempC: null, powerW: null, vramPercent: null, coverage: {},
  })
})

test('a history bucket reports separate recording coverage for each optional GPU metric', async (t) => {
  const { createStore, write } = await fixture(t)
  const start = new Date(2026, 1, 1, 12).getTime()
  await write('2026-02-01.jsonl',
    sampleAt(start, { gpu: { util: 3, vramUsed: 200, vramTotal: 800, tempC: null } }),
    sampleAt(start + 3000, { gpu: { util: 4, tempC: 41 } }),
    sampleAt(start + 30_000),
  )
  const store = createStore({ now: () => start + 60_000, maxPoints: 1, rangeMs: { '1h': 60_000 } })
  const { points } = await store.read()
  assert.deepEqual(points[0].gpu.coverage, {
    util: [[start, start + 3000]],
    vramPercent: [[start, start]],
    tempC: [[start + 3000, start + 3000]],
  })
})

test('read keeps dense bucket coverage inside inclusive window endpoints', async (t) => {
  const { createStore, write } = await fixture(t)
  const until = new Date(2026, 1, 1, 12).getTime() + 777
  const from = until - HOUR_MS
  await write('2026-02-01.jsonl',
    sampleAt(from - 1, { cpu: { total: 99 } }),
    ...Array.from({ length: 3601 }, (_, index) => sampleAt(from + index * 1000)),
    sampleAt(until + 1, { cpu: { total: 99 } }),
  )

  const { points, bucketMs, lastSampleAt } = await createStore({ now: () => until, maxPoints: 600 }).read()
  assert.equal(points.length, 300)
  assert.equal(bucketMs, 12_000)
  assert.equal(points[0].firstSampleAt, from)
  assert.equal(points[0].lastSampleAt, from + 11_000)
  assert.equal(points.at(-1).firstSampleAt, until - 12_000)
  assert.equal(lastSampleAt, until)
  assert.ok(points.every((point) =>
    point.firstSampleAt >= from && point.firstSampleAt <= point.t &&
    point.t === point.lastSampleAt && point.lastSampleAt <= until && point.cpu.total === 10,
  ))
})

test('the inclusive end joins the final bucket when minimum bucket width applies', async (t) => {
  const { createStore, write } = await fixture(t)
  const until = new Date(2026, 1, 1, 12).getTime()
  await write('2026-02-01.jsonl', sampleAt(until - 2000), sampleAt(until - 1000), sampleAt(until))

  const { points } = await createStore({ now: () => until, rangeMs: { '1h': 2000 } }).read()
  assert.deepEqual(points.map(({ firstSampleAt, lastSampleAt }) => [firstSampleAt, lastSampleAt]), [
    [until - 2000, until - 2000],
    [until - 1000, until],
  ])
})

test('a long bucket retains separate recording periods even for out-of-order rows', async (t) => {
  const { createStore, write } = await fixture(t)
  const from = new Date(2026, 1, 1, 12).getTime()
  const samples = [60, 18, 0, 66, 63, 9].map((seconds) => sampleAt(from + seconds * 1000))
  await write('2026-02-01.jsonl', ...samples)
  const store = createStore({ now: () => from + 120_000, maxPoints: 1, rangeMs: { '1h': 120_000 } })
  const { points } = await store.read()
  assert.equal(points.length, 1)
  assert.deepEqual(points[0].coverage, [[from, from + 18_000], [from + 60_000, from + 66_000]])
})

test('coverage stays bounded when one bucket contains hundreds of isolated samples', async (t) => {
  const { createStore, write } = await fixture(t)
  const from = new Date(2026, 1, 1, 12).getTime()
  const samples = Array.from({ length: 400 }, (_, index) => sampleAt(from + index * 10_000))
  await write('2026-02-01.jsonl', ...samples)

  const store = createStore({ now: () => from + 400 * 10_000, maxPoints: 1, rangeMs: { '1h': 400 * 10_000 } })
  const { points } = await store.read()
  assert.deepEqual(points[0].coverage, [[samples.at(-1).t, samples.at(-1).t]])
  assert.equal(points[0].firstSampleAt, from)
})

test('read recovers after an oversized malformed line and accepts a final row without a newline', async (t) => {
  const { dir, createStore } = await fixture(t)
  const until = new Date(2026, 1, 1, 12).getTime()
  const first = sampleAt(until - 30_000)
  const last = sampleAt(until - 1000)
  await writeFile(join(dir, '2026-02-01.jsonl'), `${JSON.stringify(first)}\r\n${'x'.repeat(1024 * 1024)}\n${JSON.stringify(last)}`)

  const result = await createStore({ now: () => until }).read()
  assert.deepEqual(result.points.map((point) => point.t), [first.t, last.t])
})

test('read reports an unreadable candidate file while returning other history', async (t) => {
  const { dir, createStore, write } = await fixture(t)
  const until = new Date(2026, 1, 2, 0, 5).getTime()
  await mkdir(join(dir, '2026-02-02.jsonl'))
  await write('2026-02-01.jsonl', sampleAt(until - 600_000))

  const result = await createStore({ now: () => until }).read()
  assert.equal(result.reason, 'unreadable')
  assert.equal(result.disabled, false)
  assert.equal(result.points.length, 1)
})

test('a candidate deleted after enumeration is reported as unreadable', async (t) => {
  const { dir, createStore, write } = await fixture(t)
  const until = new Date(2026, 1, 1, 12).getTime()
  const path = join(dir, '2026-02-01.jsonl')
  await write('2026-02-01.jsonl', sampleAt(until - 1000))
  const createReadStream = fs.createReadStream
  const mocked = t.mock.method(fs, 'createReadStream', (file, options) => {
    if (file === path) fs.unlinkSync(path)
    return createReadStream(file, options)
  })
  syncBuiltinESMExports()
  t.after(() => {
    mocked.mock.restore()
    syncBuiltinESMExports()
  })

  const { points, reason } = await createStore({ now: () => until }).read()
  assert.deepEqual(points, [])
  assert.equal(reason, 'unreadable')
})

test('read ignores far-future date files when reporting an empty window', async (t) => {
  const { dir, createStore } = await fixture(t)
  await mkdir(join(dir, '2026-03-01.jsonl'))
  const result = await createStore({ now: () => new Date(2026, 1, 1, 12).getTime() }).read()
  assert.deepEqual(result.points, [])
  assert.equal(result.reason, undefined)
  assert.equal(result.lastSampleAt, null)
})

test('unsupported range names use the default one-hour window', async (t) => {
  const { createStore } = await fixture(t)
  const until = new Date(2026, 1, 1, 12).getTime()
  const result = await createStore({ now: () => until }).read('constructor')
  assert.equal(result.from, until - HOUR_MS)
})

test('read rejects an already aborted request', async (t) => {
  const { createStore } = await fixture(t)
  const store = createStore()
  await assert.rejects(store.read('7d', { signal: AbortSignal.abort() }), { name: 'AbortError' })
})

test('read rejects cancellation after starting', async (t) => {
  const { createStore, write } = await fixture(t)
  const until = new Date(2026, 1, 1, 12).getTime()
  await write('2026-02-01.jsonl', sampleAt(until - 1000))
  const controller = new AbortController()
  const reading = createStore({ now: () => until }).read('1h', { signal: controller.signal })
  controller.abort()
  await assert.rejects(reading, { name: 'AbortError' })
})

test('repeated close calls wait for a flush that already drained the buffer', async (t) => {
  const { dir, createStore } = await fixture(t)
  const now = new Date(2026, 1, 1, 12).getTime()
  const sample = sampleAt(now)
  const store = createStore({ now: () => now })
  store.push(sample)
  const writing = store.flush()
  await Promise.resolve()

  try {
    await Promise.all([store.close(), store.close()])
    assert.equal(store.lastWriteAt, now)
    assert.equal(await readFile(join(dir, '2026-02-01.jsonl'), 'utf8'), `${JSON.stringify(sample)}\n`)
  } finally {
    await writing
  }
})
