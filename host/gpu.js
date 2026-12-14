import { spawn } from 'node:child_process'
import { performance } from 'node:perf_hooks'

/** Fields requested from nvidia-smi, in the order the CSV line reports them. */
const GPU_FIELDS = [
  'index',
  'memory.used',
  'memory.total',
  'utilization.gpu',
  'temperature.gpu',
  'power.draw',
]
const MAX_LINE_CHARS = 4096

function gpuNumber(text, min = 0, max = Infinity) {
  if (text === '') return null
  const value = Number(text)
  return Number.isFinite(value) && value >= min && value <= max ? value : null
}

function parseGpuRow(line) {
  if (typeof line !== 'string') return null
  const parts = line.trim().split(',').map((part) => part.trim())
  const [device, used, capacity, utilization, temperature, power] = parts
  const index = /^\d+$/.test(device) ? Number(device) : null
  // The standalone parser also accepts legacy rows with a name and fan column.
  const legacy = parts.length === GPU_FIELDS.length + 1 && device !== ''
  if (!legacy && (parts.length !== GPU_FIELDS.length || !Number.isSafeInteger(index))) return null

  const vramTotal = gpuNumber(capacity)
  const sample = {
    util: gpuNumber(utilization, 0, 100),
    vramUsed: gpuNumber(used),
    vramTotal: vramTotal > 0 ? vramTotal : null,
    tempC: gpuNumber(temperature, -Infinity),
    powerW: gpuNumber(power),
  }
  return {
    index,
    sample: Object.values(sample).some((value) => value !== null) ? sample : null,
  }
}

/**
 * Parse one `--format=csv,noheader,nounits` row from nvidia-smi. Individual
 * fields can be null and a row with no usable metrics has no sample.
 * @param {string} line raw CSV line
 * @returns {{util: number | null, vramUsed: number | null, vramTotal: number | null, tempC: number | null, powerW: number | null} | null}
 */
export function parseGpuLine(line) {
  return parseGpuRow(line)?.sample ?? null
}

/**
 * A persistent nvidia-smi sampler. It caches the newest reading from the
 * lowest index seen by its current `--loop-ms` child.
 * @param {{command?: string, intervalMs?: number, retryMs?: number, spawnImpl?: typeof spawn, monotonicNow?: () => number}} [options]
 * @returns {{read: (maxAgeMs?: number) => object | null, stop: () => void}}
 */
export function createGpuSource({
  command = 'nvidia-smi',
  intervalMs = 1000,
  retryMs = 60000,
  spawnImpl = spawn,
  monotonicNow = () => performance.now(),
} = {}) {
  let latest = null
  let latestElapsed = 0
  let child = null
  let retryTimer = null
  let stopped = false

  const scheduleRetry = () => {
    if (stopped || retryTimer !== null) return
    retryTimer = setTimeout(() => {
      retryTimer = null
      spawnChild()
    }, retryMs)
    retryTimer.unref?.()
  }

  const spawnChild = () => {
    if (stopped) return
    let started
    try {
      started = spawnImpl(
        command,
        [
          `--query-gpu=${GPU_FIELDS.join(',')}`,
          '--format=csv,noheader,nounits',
          `--loop-ms=${intervalMs}`,
        ],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
      )
    } catch {
      scheduleRetry()
      return
    }
    child = started
    let selectedIndex = Infinity
    let pending = ''
    const onEnd = () => {
      if (child !== started) return
      child = null
      latest = null
      pending = ''
      scheduleRetry()
    }
    started.on('error', onEnd)
    started.on('exit', onEnd)
    started.stdout?.setEncoding('utf8')
    started.stdout?.on('data', (chunk) => {
      if (child !== started) return
      let from = 0
      while (from < chunk.length) {
        const newline = chunk.indexOf('\n', from)
        const end = newline === -1 ? chunk.length : newline
        // After an oversized row, discard the remainder through its newline.
        if (pending !== null) {
          pending = pending.length + end - from <= MAX_LINE_CHARS
            ? pending + chunk.slice(from, end)
            : null
        }
        if (newline === -1) break

        const row = pending === null ? null : parseGpuRow(pending)
        if (row && Number.isSafeInteger(row.index) && row.index <= selectedIndex) {
          // Keep the lowest device index seen for this child, independent of row order.
          selectedIndex = row.index
          latest = row.sample === null ? null : { ...row.sample, at: Date.now() }
          latestElapsed = monotonicNow()
        }
        pending = ''
        from = newline + 1
      }
    })
  }

  spawnChild()

  return {
    read(maxAgeMs = Infinity) {
      if (latest === null || monotonicNow() - latestElapsed > maxAgeMs) return null
      return { ...latest }
    },
    stop() {
      stopped = true
      if (retryTimer !== null) {
        clearTimeout(retryTimer)
        retryTimer = null
      }
      const running = child
      child = null
      latest = null
      try {
        running?.kill()
      } catch {
        /* already gone */
      }
    },
  }
}
