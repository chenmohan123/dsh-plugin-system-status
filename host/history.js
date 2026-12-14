import { createReadStream } from 'node:fs'
import { lstat, mkdir, open, opendir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
// Old batches could place a row just across either midnight. The file name
// doesn't record the writing time zone, whose offset can be UTC-12 to UTC+14.
const LEGACY_SPILL_MS = 120_000
const FILE_START_PADDING = 14 * HOUR_MS + LEGACY_SPILL_MS
const FILE_END_PADDING = 12 * HOUR_MS + LEGACY_SPILL_MS
const FILE_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/
const DRIVE_ID_RE = /^[a-z]:$/i
const MAX_POINTS = 300
const COVERAGE_GAP_MS = 9000
const MAX_COVERAGE_SEGMENTS = 256
const MAX_FILE_BOUNDS = 32
const READ_CHUNK_BYTES = 64 * 1024
// Real rows are well below this size, even for large per-core arrays.
const MAX_LINE_BYTES = 256 * 1024

/** Supported history windows, in milliseconds. */
export const RANGE_MS = {
  '1h': HOUR_MS,
  '6h': 6 * HOUR_MS,
  '24h': DAY_MS,
  '7d': 7 * DAY_MS,
}

const isByteCount = (value) => Number.isSafeInteger(value) && value >= 0

function isSample(sample) {
  const cpu = sample?.cpu?.total
  const mem = sample?.mem
  return Number.isFinite(sample?.t) && Number.isFinite(cpu) && cpu >= 0 && cpu <= 100 &&
    isByteCount(mem?.used) && isByteCount(mem?.total) && mem.total > 0 && mem.used <= mem.total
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
const GPU_CHART_FIELDS = ['util', 'tempC', 'vramPercent']

function validGpuField(field, value) {
  return Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER &&
    (field === 'tempC' || value >= 0) && (field !== 'util' || value <= 100) &&
    (field !== 'vramTotal' || value > 0)
}

function addReading(fields, field, value) {
  const reading = fields[field] ??= { sum: 0, count: 0 }
  reading.sum += value
  reading.count += 1
}

function addCoverage(segments, t) {
  const tail = segments.at(-1)
  if (tail === undefined || t >= tail[0]) {
    if (tail !== undefined && t - tail[1] <= COVERAGE_GAP_MS) {
      tail[1] = Math.max(tail[1], t)
    } else {
      if (segments.length === MAX_COVERAGE_SEGMENTS) return null
      segments.push([t, t])
    }
    return segments
  }

  let start = segments.length
  while (start > 0 && t - segments[start - 1][1] <= COVERAGE_GAP_MS) start -= 1

  let end = start
  let first = t
  let last = t
  while (end < segments.length && segments[end][0] - last <= COVERAGE_GAP_MS) {
    first = Math.min(first, segments[end][0])
    last = Math.max(last, segments[end][1])
    end += 1
  }
  // Keep exact, sorted intervals until the limit. The caller falls back to a
  // confirmed sample when retaining another interval would exceed the limit.
  if (end === start && segments.length === MAX_COVERAGE_SEGMENTS) return null
  segments.splice(start, end - start, [first, last])
  return segments
}

function recordMetricCoverage(metrics, name, t) {
  let metric = metrics[name]
  if (metric === undefined) {
    metric = { segments: [], last: t }
    metrics[name] = metric
  }
  if (metric.segments !== null) metric.segments = addCoverage(metric.segments, t)
  metric.last = Math.max(metric.last, t)
}

function createBuckets({ includeHistory = false } = {}) {
  const buckets = new Map()

  function add(key, sample) {
    let bucket = buckets.get(key)
    if (bucket === undefined) {
      bucket = {
        count: 0,
        firstSampleAt: sample.t,
        lastSampleAt: sample.t,
        coverage: includeHistory ? [] : null,
        cpuTotal: 0,
        memUsed: 0,
        memTotal: 0,
        gpu: {},
        gpuCoverage: includeHistory ? {} : null,
        disks: new Map(),
      }
      buckets.set(key, bucket)
    }
    bucket.count += 1
    bucket.firstSampleAt = Math.min(bucket.firstSampleAt, sample.t)
    bucket.lastSampleAt = Math.max(bucket.lastSampleAt, sample.t)
    if (bucket.coverage !== null) bucket.coverage = addCoverage(bucket.coverage, sample.t)
    bucket.cpuTotal += sample.cpu.total
    bucket.memUsed += sample.mem.used
    bucket.memTotal += sample.mem.total
    if (sample.gpu) {
      for (const field of GPU_FIELDS) {
        const value = sample.gpu[field]
        if (!validGpuField(field, value)) continue
        addReading(bucket.gpu, field, value)
        if (bucket.gpuCoverage !== null && GPU_CHART_FIELDS.includes(field)) {
          recordMetricCoverage(bucket.gpuCoverage, field, sample.t)
        }
      }
      const { vramUsed, vramTotal } = sample.gpu
      if (includeHistory && validGpuField('vramUsed', vramUsed) &&
        validGpuField('vramTotal', vramTotal) && vramUsed <= vramTotal) {
        addReading(bucket.gpu, 'vramPercent', vramUsed / vramTotal * 100)
        recordMetricCoverage(bucket.gpuCoverage, 'vramPercent', sample.t)
      }
    }
    if (Array.isArray(sample.disks)) {
      for (const disk of sample.disks) {
        const id = disk?.id
        if (typeof id !== 'string' || !DRIVE_ID_RE.test(id) ||
          !isByteCount(disk.total) || !isByteCount(disk.free) ||
          disk.total === 0 || disk.free > disk.total) continue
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
        if (hasGpu && includeHistory) {
          const reading = bucket.gpu.vramPercent
          gpu.vramPercent = reading === undefined ? null : round1(reading.sum / reading.count)
          gpu.coverage = {}
          for (const field of GPU_CHART_FIELDS) {
            const metric = bucket.gpuCoverage[field]
            if (metric) gpu.coverage[field] = metric.segments ?? [[metric.last, metric.last]]
          }
        }
        return {
          t: bucket.lastSampleAt,
          firstSampleAt: bucket.firstSampleAt,
          lastSampleAt: bucket.lastSampleAt,
          ...(includeHistory ? { coverage: bucket.coverage ?? [[bucket.lastSampleAt, bucket.lastSampleAt]] } : {}),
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

function fileMidnightUtc(name) {
  const match = FILE_RE.exec(name)
  if (match === null) return null
  const [, day] = match
  const midnight = new Date(`${day}T00:00:00Z`)
  const t = midnight.getTime()
  return Number.isFinite(t) && midnight.toISOString().slice(0, 10) === day ? t : null
}

async function fileStamp(path) {
  const info = await lstat(path)
  if (!info.isFile()) throw new Error('history: expected a regular file')
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`
}

async function appendLines(path, lines) {
  const file = await open(path, 'a+')
  try {
    const { size } = await file.stat()
    let separator = ''
    if (size > 0) {
      const tail = Buffer.alloc(1)
      await file.read(tail, 0, 1, size - 1)
      if (tail[0] !== 10) separator = '\n'
    }
    await file.appendFile(`${separator}${lines.join('\n')}\n`, 'utf8')
  } finally {
    await file.close()
  }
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
  const fileBounds = new Map()
  const pointLimit = Number.isFinite(maxPoints)
    ? Math.min(MAX_POINTS, Math.max(1, Math.floor(maxPoints)))
    : MAX_POINTS
  const cutoff = () => now() - retentionDays * DAY_MS
  const pruneDay = () => Math.floor((cutoff() - FILE_END_PADDING) / DAY_MS)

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
          const name = `${day}.jsonl`
          fileBounds.delete(name)
          await appendLines(join(dir, name), lines)
          lastWriteAt = now()
        }
      } catch {
        disabled = true
        buffer = []
      }
    })
    return pending
  }

  async function scanFile(name, { signal, from = -Infinity, until = Infinity, onSample } = {}) {
    signal?.throwIfAborted()
    const path = join(dir, name)
    const stamp = await fileStamp(path)
    const cached = fileBounds.get(name)
    if (cached?.stamp === stamp && (!onSample || cached.last < from || cached.first > until)) return cached

    // The original writer could place a delayed sample in the wrong date file.
    // Record the real time bounds so later reads can skip unchanged files.
    let first = Infinity
    let last = -Infinity
    await readSamples(path, signal, (sample) => {
      first = Math.min(first, sample.t)
      last = Math.max(last, sample.t)
      if (sample.t >= from && sample.t <= until) onSample?.(sample)
    })
    const checked = { stamp, first, last }
    fileBounds.delete(name)
    fileBounds.set(name, checked)
    if (fileBounds.size > MAX_FILE_BOUNDS) fileBounds.delete(fileBounds.keys().next().value)
    return checked
  }

  function prune() {
    if (closing !== null) return closing
    lastPruneDay = pruneDay()
    pending = pending.then(async () => {
      try {
        const threshold = cutoff()
        for await (const { name } of await opendir(dir)) {
          const start = fileMidnightUtc(name)
          if (start === null || start + DAY_MS + FILE_END_PADDING > threshold) continue
          try {
            const { last, stamp } = await scanFile(name)
            if (last >= threshold) continue
            const path = join(dir, name)
            // Old hosts can write to this directory too. A scan only covers
            // the revision it read, so leave a changed file for the next pass.
            if (await fileStamp(path) !== stamp) continue
            await unlink(path)
            fileBounds.delete(name)
          } catch {
            // Leave files in place when expiry cannot be verified.
          }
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
    const buckets = createBuckets({ includeHistory: true })
    const onSample = (sample) => {
      const key = Math.min(lastBucket, Math.floor((sample.t - from) / bucketMs))
      buckets.add(key, sample)
    }
    let unreadable = false
    try {
      for await (const entry of await opendir(dir)) {
        signal?.throwIfAborted()
        const { name } = entry
        const start = fileMidnightUtc(name)
        if (start === null) continue
        if (!entry.isFile()) {
          if (start - FILE_START_PADDING <= until && start + DAY_MS + FILE_END_PADDING > from) unreadable = true
          continue
        }
        try {
          await scanFile(name, { signal, from, until, onSample })
        } catch {
          signal?.throwIfAborted()
          unreadable = true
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
    // The latest possible end of a stored day does not depend on the current time zone.
    if (pruneDay() !== lastPruneDay) void prune()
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
