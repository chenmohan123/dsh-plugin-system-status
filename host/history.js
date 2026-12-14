import { createReadStream } from 'node:fs'
import { appendFile, mkdir, opendir, readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'

const DAY_MS = 24 * 3600 * 1000
const FILE_RE = /^(\d{4})-(\d{2})-(\d{2})\.jsonl$/
const DRIVE_ID_RE = /^[a-z]:$/i
const MAX_POINTS = 300
const READ_CHUNK_BYTES = 64 * 1024
// Real rows are well below this size, even for large per-core arrays.
const MAX_LINE_BYTES = 256 * 1024

/** Supported history windows, in milliseconds. */
export const RANGE_MS = {
  '1h': 3600 * 1000,
  '6h': 6 * 3600 * 1000,
  '24h': 24 * 3600 * 1000,
  '7d': 7 * 24 * 3600 * 1000,
}

function isSample(sample) {
  return Number.isFinite(sample?.t) && Number.isFinite(sample.cpu?.total) &&
    Number.isFinite(sample.mem?.used) && Number.isFinite(sample.mem?.total)
}

function parseLine(text) {
  try {
    const sample = JSON.parse(text)
    return isSample(sample) ? sample : null
  } catch {
    return null
  }
}

/**
 * Parse stored JSONL text into samples, skipping torn, malformed, or
 * schema-incompatible lines instead of failing the whole read.
 * @param {string} text file contents
 * @returns {Array<object>} usable samples in file order
 */
export function parseLines(text) {
  const samples = []
  for (const line of String(text).split('\n')) {
    const sample = parseLine(line.trim())
    if (sample !== null) samples.push(sample)
  }
  return samples
}

/**
 * Uniformly thin a series down to at most `maxPoints`, keeping first and last
 * because a chart's edges carry the window bounds.
 * @param {Array<object>} samples
 * @param {number} maxPoints
 * @returns {Array<object>}
 */
export function downsample(samples, maxPoints = 300) {
  if (samples.length <= maxPoints) return samples
  const step = (samples.length - 1) / (maxPoints - 1)
  const result = []
  for (let index = 0; index < maxPoints; index += 1) {
    result.push(samples[Math.round(index * step)])
  }
  return result
}

const round1 = (value) => Math.round(value * 10) / 10
const GPU_ROUND = {
  util: round1,
  vramUsed: Math.round,
  vramTotal: Math.round,
  tempC: round1,
  powerW: round1,
}
const GPU_FIELDS = Object.keys(GPU_ROUND)

function createBuckets() {
  const buckets = new Map()

  function add(key, sample) {
    let bucket = buckets.get(key)
    if (bucket === undefined) {
      bucket = {
        count: 0,
        firstSampleAt: sample.t,
        lastSampleAt: sample.t,
        cpuTotal: 0,
        memUsed: 0,
        memTotal: 0,
        gpu: {},
        disks: new Map(),
      }
      buckets.set(key, bucket)
    }
    bucket.count += 1
    bucket.firstSampleAt = Math.min(bucket.firstSampleAt, sample.t)
    bucket.lastSampleAt = Math.max(bucket.lastSampleAt, sample.t)
    bucket.cpuTotal += sample.cpu.total
    bucket.memUsed += sample.mem.used
    bucket.memTotal += sample.mem.total
    if (sample.gpu) {
      for (const field of GPU_FIELDS) {
        const value = sample.gpu[field]
        if (!Number.isFinite(value)) continue
        const reading = bucket.gpu[field] ??= { sum: 0, count: 0 }
        reading.sum += value
        reading.count += 1
      }
    }
    if (Array.isArray(sample.disks)) {
      for (const disk of sample.disks) {
        const id = disk?.id
        if (typeof id !== 'string' || !DRIVE_ID_RE.test(id) ||
          !Number.isFinite(disk.total) || !Number.isFinite(disk.free)) continue
        const accumulator = bucket.disks.get(id) ?? { count: 0, total: 0, free: 0 }
        accumulator.count += 1
        accumulator.total += disk.total
        accumulator.free += disk.free
        bucket.disks.set(id, accumulator)
      }
    }
  }

  function points() {
    return [...buckets.entries()]
      .sort((left, right) => left[0] - right[0])
      .map(([, bucket]) => {
        const gpu = {}
        let hasGpu = false
        for (const field of GPU_FIELDS) {
          const reading = bucket.gpu[field]
          gpu[field] = reading === undefined ? null : GPU_ROUND[field](reading.sum / reading.count)
          hasGpu ||= reading !== undefined
        }
        return {
          t: bucket.lastSampleAt,
          firstSampleAt: bucket.firstSampleAt,
          lastSampleAt: bucket.lastSampleAt,
          cpu: { total: round1(bucket.cpuTotal / bucket.count), perCore: [] },
          mem: {
            used: Math.round(bucket.memUsed / bucket.count),
            total: Math.round(bucket.memTotal / bucket.count),
          },
          gpu: hasGpu ? gpu : null,
          disks: [...bucket.disks.entries()].map(([id, accumulator]) => ({
            id,
            total: Math.round(accumulator.total / accumulator.count),
            free: Math.round(accumulator.free / accumulator.count),
          })),
        }
      })
  }

  return { add, points }
}

/** Average fixed, epoch-aligned buckets, omitting empty ones. */
export function aggregate(samples, bucketMs) {
  const buckets = createBuckets()
  for (const sample of samples) {
    if (isSample(sample)) buckets.add(Math.floor(sample.t / bucketMs), sample)
  }
  return buckets.points().map(({ t, firstSampleAt, lastSampleAt, ...metrics }) => ({
    t: Math.floor(t / bucketMs) * bucketMs,
    ...metrics,
  }))
}

const dayKey = (t) => {
  const date = new Date(t)
  return `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(
    date.getDate(),
  ).padStart(2, '0')}`
}

function dayEnd(name) {
  const match = FILE_RE.exec(name)
  if (match === null) return null
  const [, year, month, day] = match
  const monthIndex = Number(month) - 1
  const dayOfMonth = Number(day)
  const midnight = new Date(0)
  midnight.setHours(0, 0, 0, 0)
  midnight.setFullYear(Number(year), monthIndex, dayOfMonth)
  if (midnight.getMonth() !== monthIndex || midnight.getDate() !== dayOfMonth) return null
  midnight.setDate(dayOfMonth + 1)
  return midnight.setHours(0, 0, 0, 0)
}

async function readSamples(path, signal, onSample) {
  let parts = []
  let lineBytes = 0

  function finishLine() {
    if (parts.length !== 0) {
      const line = parts.length === 1 ? parts[0] : Buffer.concat(parts, lineBytes)
      const sample = parseLine(line.toString('utf8').trim())
      if (sample !== null) onSample(sample)
    }
    parts = []
    lineBytes = 0
  }

  const stream = createReadStream(path, { highWaterMark: READ_CHUNK_BYTES, signal })
  for await (const chunk of stream) {
    signal?.throwIfAborted()
    let start = 0
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start)
      const end = newline === -1 ? chunk.length : newline
      const length = end - start
      lineBytes += length
      // Discard oversized lines through their next newline, including across reads.
      if (lineBytes > MAX_LINE_BYTES) parts = []
      else if (length > 0) parts.push(chunk.subarray(start, end))
      if (newline === -1) break
      finishLine()
      start = end + 1
    }
    await setImmediate()
  }
  signal?.throwIfAborted()
  finishLine()
}

/**
 * Append-only per-day JSONL history under `dir`, with retention pruning and
 * windowed reads. A directory it cannot create or write disables persistence
 * (`disabled`) instead of throwing, so the live status keeps working.
 * @param {{dir: string, retentionDays?: number, flushMs?: number, maxPoints?: number, now?: () => number, rangeMs?: Record<string, number>}} options
 */
export function createHistoryStore({
  dir,
  retentionDays = 7,
  flushMs = 5000,
  maxPoints = 300,
  now = () => Date.now(),
  rangeMs = RANGE_MS,
} = {}) {
  if (typeof dir !== 'string' || dir === '') throw new Error('history: dir is required')
  let buffer = []
  let disabled = false
  let pending = Promise.resolve()
  let closing = null
  let lastPruneDay = null
  let lastWriteAt = null
  const pointLimit = Number.isFinite(maxPoints)
    ? Math.min(MAX_POINTS, Math.max(1, Math.floor(maxPoints)))
    : MAX_POINTS
  const cutoff = () => now() - retentionDays * DAY_MS

  function flush() {
    if (disabled || buffer.length === 0) return pending
    const batch = buffer
    buffer = []
    pending = pending.then(async () => {
      if (disabled) return
      try {
        const byDay = new Map()
        for (const sample of batch) {
          const day = dayKey(sample.t)
          if (!byDay.has(day)) byDay.set(day, [])
          byDay.get(day).push(JSON.stringify(sample))
        }
        await mkdir(dir, { recursive: true })
        for (const [day, lines] of byDay) {
          await appendFile(join(dir, `${day}.jsonl`), `${lines.join('\n')}\n`, 'utf8')
          lastWriteAt = now()
        }
      } catch {
        disabled = true
        buffer = []
      }
    })
    return pending
  }

  function prune() {
    if (closing !== null) return closing
    lastPruneDay = dayKey(cutoff())
    pending = pending.then(async () => {
      try {
        const threshold = cutoff()
        for (const name of await readdir(dir)) {
          const end = dayEnd(name)
          if (end !== null && end <= threshold) await unlink(join(dir, name)).catch(() => {})
        }
      } catch {
        /* Pruning is best effort, including before the first append. */
      }
    })
    return pending
  }

  async function read(range = '1h', { signal } = {}) {
    signal?.throwIfAborted()
    const selected = Object.hasOwn(rangeMs, range) ? rangeMs[range] : undefined
    const windowMs = selected ?? rangeMs['1h'] ?? RANGE_MS['1h']
    const until = now()
    const from = until - windowMs
    const bucketMs = Math.max(1000, Math.ceil(windowMs / pointLimit))
    const lastBucket = Math.max(0, Math.ceil(windowMs / bucketMs) - 1)
    const buckets = createBuckets()
    let unreadable = false
    // Older versions could put samples from the end of one day in the next day's file.
    const tomorrow = new Date(until)
    tomorrow.setDate(tomorrow.getDate() + 1)
    const lastFile = `${dayKey(tomorrow.getTime())}.jsonl`
    try {
      for await (const { name } of await opendir(dir)) {
        signal?.throwIfAborted()
        if (name > lastFile) continue
        const end = dayEnd(name)
        if (end === null || end <= from) continue
        try {
          await readSamples(join(dir, name), signal, (sample) => {
            if (sample.t < from || sample.t > until) return
            const key = Math.min(lastBucket, Math.floor((sample.t - from) / bucketMs))
            buckets.add(key, sample)
          })
        } catch (error) {
          signal?.throwIfAborted()
          // A date file can disappear between enumeration and opening during prune.
          if (error?.code !== 'ENOENT') unreadable = true
        }
      }
    } catch (error) {
      signal?.throwIfAborted()
      // The directory is created on the first successful write.
      if (error?.code !== 'ENOENT') unreadable = true
    }
    signal?.throwIfAborted()
    const points = buckets.points()
    return {
      points,
      from,
      until,
      bucketMs,
      disabled,
      reason: unreadable ? 'unreadable' : disabled ? 'unwritable' : undefined,
      lastWriteAt,
      lastSampleAt: points.at(-1)?.lastSampleAt ?? null,
    }
  }

  function close() {
    if (closing === null) {
      clearInterval(flushTimer)
      closing = flush()
    }
    return closing
  }

  const flushTimer = setInterval(() => {
    void flush()
    // Expiration can advance when the rolling cutoff enters a new local day.
    if (dayKey(cutoff()) !== lastPruneDay) void prune()
  }, flushMs)
  flushTimer.unref?.()
  void prune()

  return {
    /**
     * @param {object} sample one sample in the documented shape
     */
    push(sample) {
      if (disabled || closing !== null) return
      buffer.push(sample)
      if (buffer.length >= 12) void flush()
    },
    flush,
    read,
    prune,
    close,
    get disabled() {
      return disabled
    },
    get lastWriteAt() {
      return lastWriteAt
    },
    buffered: () => buffer.length,
  }
}
