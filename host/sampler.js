import os from 'node:os'
import { execFile } from 'node:child_process'
import { win32 } from 'node:path'
import { promisify } from 'node:util'

const CPU_COUNTERS = ['user', 'nice', 'sys', 'idle', 'irq', 'iowait']
const execFileAsync = promisify(execFile)
const FIXED_VOLUME_COMMAND = [
  "$ErrorActionPreference = 'Stop'",
  "[System.IO.DriveInfo]::GetDrives() | Where-Object DriveType -eq 'Fixed' | ForEach-Object {",
  "  try { '{0},{1},{2},{3}' -f $_.Name, $_.DriveType, $_.TotalSize, $_.AvailableFreeSpace } catch {}",
  '}',
].join('\n')

/**
 * Usage percentage between two `os.cpus()` snapshots, per core and overall.
 * Cores with reset or unchanged counters report 0 and are omitted from the
 * weighted total.
 * @param {Array<{times: object}>} prevCpus snapshot taken earlier
 * @param {Array<{times: object}>} nextCpus snapshot taken now
 * @returns {{total: number, perCore: number[]}}
 */
export function cpuPercent(prevCpus, nextCpus) {
  const perCore = []
  let totalDelta = 0
  let idleDelta = 0
  const count = Math.min(prevCpus?.length ?? 0, nextCpus?.length ?? 0)
  for (let index = 0; index < count; index += 1) {
    const before = prevCpus[index].times
    const after = nextCpus[index].times
    let deltaTotal = 0
    let deltaIdle = 0
    for (const counter of CPU_COUNTERS) {
      const delta = (after[counter] ?? 0) - (before[counter] ?? 0)
      if (!Number.isFinite(delta) || delta < 0) {
        deltaTotal = 0
        break
      }
      deltaTotal += delta
      if (counter === 'idle' || counter === 'iowait') deltaIdle += delta
    }
    if (deltaTotal === 0) {
      perCore.push(0)
      continue
    }
    totalDelta += deltaTotal
    idleDelta += deltaIdle
    perCore.push(Math.round((1000 * (deltaTotal - deltaIdle)) / deltaTotal) / 10)
  }
  const total = totalDelta <= 0 ? 0 : Math.round((1000 * (totalDelta - idleDelta)) / totalDelta) / 10
  return { total, perCore }
}

/**
 * Windows drive letters classified as fixed by the OS, with total and
 * available bytes. Hosts without Windows volume discovery return no disks.
 * @returns {Promise<Array<{id: string, total: number, free: number}>>}
 */
export async function listFixedVolumes({
  platform = process.platform,
  systemRoot = process.env.SystemRoot,
  signal,
  execFileImpl = execFileAsync,
} = {}) {
  if (platform !== 'win32' || !/^[A-Za-z]:[\\/]/.test(systemRoot ?? '')) return []

  // Collect capacity in the same bounded child, including any slow OS queries.
  const command = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  let stdout
  try {
    const result = await execFileImpl(
      command,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', FIXED_VOLUME_COMMAND],
      { windowsHide: true, timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 16_384, signal },
    )
    stdout = result.stdout
  } catch {
    return []
  }

  const volumes = []
  for (const line of stdout.split('\n')) {
    const match = /^([A-Z]:)\\,Fixed,(\d+),(\d+)$/i.exec(line.trim())
    if (!match) continue
    const [, id, totalText, freeText] = match
    const total = Number(totalText)
    const free = Number(freeText)
    if (!Number.isSafeInteger(total) || total <= 0 || free > total) continue
    volumes.push({ id: id.toUpperCase(), total, free })
  }
  return volumes.sort((a, b) => a.id.localeCompare(b.id))
}

/**
 * Build status samples from CPU and memory counters, the latest GPU reading,
 * and an independently refreshed disk cache. `start()` owns the cache lifetime.
 * @param {{gpu?: {read: () => object | null} | null, now?: () => number, intervalMs?: number, volumes?: (options: {signal: AbortSignal}) => Promise<Array<object>>, volumeRefreshMs?: number, gpuStaleMs?: number}} [options]
 */
export function createSampler({
  gpu = null,
  now = () => Date.now(),
  intervalMs = 1000,
  volumes = listFixedVolumes,
  volumeRefreshMs = 60000,
  gpuStaleMs = 8000,
} = {}) {
  let prevCpus = os.cpus()
  let active = null
  let refreshingVolumes = false
  const listeners = new Set()

  async function refreshVolumes(run) {
    if (active !== run || refreshingVolumes) return
    refreshingVolumes = true
    try {
      const disks = await volumes({ signal: run.controller.signal })
      if (active === run) run.disks = disks
    } catch {
      // Keep the last disk values in this run if a probe rejects.
    } finally {
      refreshingVolumes = false
      if (active === run) {
        run.volumeTimer = setTimeout(() => void refreshVolumes(run), volumeRefreshMs)
        run.volumeTimer.unref?.()
      } else if (active !== null) {
        // A new run can start probing once the old run's abort settles.
        void refreshVolumes(active)
      }
    }
  }

  function collect() {
    const nextCpus = os.cpus()
    const cpu = cpuPercent(prevCpus, nextCpus)
    prevCpus = nextCpus
    const t = now()
    const memTotal = os.totalmem()
    const gpuSample = gpu === null ? null : gpu.read()
    // A cached GPU reading older than the staleness window is not live data:
    // a crashed nvidia-smi loop must not freeze the bar at a friendly number.
    const gpuIsStale =
      gpuSample !== null && Number.isFinite(gpuSample.at) && t - gpuSample.at > gpuStaleMs
    return {
      t,
      cpu,
      mem: { used: memTotal - os.freemem(), total: memTotal },
      gpu: gpuIsStale ? null : gpuSample,
      disks: active?.disks ?? [],
    }
  }

  return {
    async tick() {
      return collect()
    },
    start() {
      if (active !== null) return
      prevCpus = os.cpus()
      const run = { controller: new AbortController(), disks: [], sampleTimer: null, volumeTimer: null }
      active = run
      run.sampleTimer = setInterval(() => {
        if (active !== run) return
        let sample
        try {
          sample = collect()
        } catch {
          return
        }
        for (const listener of listeners) {
          if (active !== run) break
          try {
            listener(sample)
          } catch {
            /* one bad subscriber must not stop the others */
          }
        }
      }, intervalMs)
      run.sampleTimer.unref?.()
      void refreshVolumes(run)
    },
    stop() {
      if (active === null) return
      const run = active
      active = null
      clearInterval(run.sampleTimer)
      clearTimeout(run.volumeTimer)
      run.controller.abort()
    },
    /**
     * @param {(sample: object) => void} listener
     * @returns {() => void} unsubscribe
     */
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    listenerCount: () => listeners.size,
  }
}
