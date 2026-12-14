import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import os from 'node:os'
import { createGpuSource } from '../host/gpu.js'
import { cpuPercent, createSampler, listFixedVolumes } from '../host/sampler.js'

const cpus = (user, idle) => [{ times: { user, nice: 0, sys: 0, idle, irq: 0, iowait: 0 } }]
const nextTurn = () => new Promise(setImmediate)

test('cpuPercent reports a fully busy core', () => {
  assert.deepEqual(cpuPercent(cpus(0, 100), cpus(100, 100)), { total: 100, perCore: [100] })
})

test('cpuPercent reports an idle core', () => {
  assert.deepEqual(cpuPercent(cpus(0, 100), cpus(0, 200)), { total: 0, perCore: [0] })
})

test('cpuPercent refuses to divide by a counter that did not advance', () => {
  assert.deepEqual(cpuPercent(cpus(5, 5), cpus(5, 5)), { total: 0, perCore: [0] })
})

test('cpuPercent ignores a reset core even when its total time still increases', () => {
  const before = [...cpus(150, 250), ...cpus(100, 100)]
  const after = [...cpus(180, 10), ...cpus(12, 400)]
  const busyBefore = cpus(10, 10)
  const busyAfter = cpus(60, 60)

  assert.deepEqual(cpuPercent([...before, ...busyBefore], [...after, ...busyAfter]), {
    total: 50,
    perCore: [0, 0, 50],
  })
})

test('Windows capacity comes from OS-classified fixed volumes only', async () => {
  const signal = new AbortController().signal
  const calls = []
  const disks = await listFixedVolumes({
    platform: 'win32',
    systemRoot: 'D:\\Windows',
    signal,
    execFileImpl: async (...args) => {
      calls.push(args)
      return {
        stdout: 'C:\\,Fixed,1000,250\r\nD:\\,Network,1000,900\r\nE:\\,Removable,500,0\r\n' +
          'F:\\,CDRom,900,0\r\nG:\\,Fixed,5000,0\r\nH:\\,Fixed,0,0\r\nI:\\,Fixed,200,300\r\n',
      }
    },
  })

  assert.deepEqual(disks, [
    { id: 'C:', total: 1000, free: 250 },
    { id: 'G:', total: 5000, free: 0 },
  ])
  assert.equal(calls.length, 1)
  const [command, , options] = calls[0]
  assert.equal(command, 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  assert.equal(options.signal, signal)
  assert.ok(options.timeout > 0 && options.timeout <= 10_000, 'volume detection has a deadline')
  assert.ok(options.maxBuffer > 0 && options.maxBuffer <= 65_536, 'captured output is bounded')
})

test('a failed Windows volume probe reports no disks', async () => {
  assert.deepEqual(await listFixedVolumes({
    platform: 'win32',
    systemRoot: 'C:\\Windows',
    execFileImpl: async () => { throw new Error('volume discovery unavailable') },
  }), [])
})

test('non-Windows hosts skip Windows volume discovery', async () => {
  let calls = 0
  const disks = await listFixedVolumes({
    platform: 'linux',
    systemRoot: 'C:\\Windows',
    execFileImpl: async () => { calls += 1; return { stdout: '' } },
  })
  assert.deepEqual(disks, [])
  assert.equal(calls, 0)
})

test('a tick builds a complete sample from the injected sources', async (t) => {
  const gpu = {
    read: () => ({ util: 4, vramUsed: 2159, vramTotal: 16311, tempC: 47.75, powerW: 16.57 }),
  }
  let volumeCalls = 0
  const sampler = createSampler({
    gpu,
    now: () => 1_700_000_000_000,
    volumes: async () => {
      volumeCalls += 1
      return [{ id: 'C:', total: 1000, free: 250 }]
    },
  })
  t.after(() => sampler.stop())
  sampler.start()
  await nextTurn()

  const sample = await sampler.tick()

  assert.equal(sample.t, 1_700_000_000_000)
  assert.equal(sample.cpu.perCore.length, os.cpus().length)
  assert.ok(sample.cpu.total >= 0 && sample.cpu.total <= 100)
  assert.equal(sample.mem.total, os.totalmem())
  assert.ok(sample.mem.used >= 0 && sample.mem.used <= sample.mem.total)
  assert.deepEqual(sample.disks, [{ id: 'C:', total: 1000, free: 250 }])
  assert.equal(sample.gpu.util, 4)

  await sampler.tick()
  assert.equal(volumeCalls, 1, 'volumes are cached between ticks')
})

test('a sampler without a GPU still produces samples', async () => {
  const sampler = createSampler({ now: () => 1, volumes: async () => [] })
  const sample = await sampler.tick()
  assert.equal(sample.gpu, null)
  assert.deepEqual(sample.disks, [])
})

test('the sampler ages real GPU source readings independently of wall-clock jumps', async (t) => {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stdout.setEncoding = () => {}
  child.kill = () => {}
  let elapsed = 100
  const gpu = createGpuSource({ spawnImpl: () => child, monotonicNow: () => elapsed })
  t.after(() => gpu.stop())
  child.stdout.emit('data', '0, 200, 1000, 20, 41, 11\n')
  const parsedAt = gpu.read().at
  let time = parsedAt + 1
  const sampler = createSampler({ now: () => time, gpu })
  assert.equal((await sampler.tick()).gpu.util, 20)
  time = parsedAt - 20_000
  elapsed = 110
  assert.equal((await sampler.tick()).gpu.util, 20)
  time = parsedAt + 20_000
  assert.equal((await sampler.tick()).gpu.util, 20)
  elapsed = 8200
  assert.equal((await sampler.tick()).gpu, null)
})

test('the cache starts and refreshes before the first published sample', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  let volumeCalls = 0
  const sampler = createSampler({
    intervalMs: 100,
    volumeRefreshMs: 10,
    volumes: async () => [{ id: 'C:', total: 1000, free: (volumeCalls += 1) * 100 }],
  })
  const seen = []
  t.after(() => sampler.stop())
  sampler.subscribe((sample) => seen.push(sample))

  sampler.start()
  await nextTurn()
  assert.equal(volumeCalls, 1, 'start primes the cache independently of publication')
  t.mock.timers.tick(10)
  await nextTurn()
  assert.deepEqual(seen, [])
  assert.deepEqual((await sampler.tick()).disks, [{ id: 'C:', total: 1000, free: 200 }])
})

test('one pending disk refresh leaves the sample cadence and order intact', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  const slow = Promise.withResolvers()
  let now = 0
  let volumeCalls = 0
  const sampler = createSampler({
    now: () => now,
    intervalMs: 10,
    volumeRefreshMs: 5,
    volumes: () => {
      volumeCalls += 1
      return slow.promise
    },
  })
  const seen = []
  t.after(() => sampler.stop())
  sampler.subscribe((sample) => seen.push(sample))
  sampler.start()

  for (now = 10; now <= 30; now += 10) {
    t.mock.timers.tick(10)
    await nextTurn()
  }
  assert.deepEqual(seen.map((sample) => sample.t), [10, 20, 30])
  assert.ok(seen.every((sample) => sample.disks.length === 0))
  assert.equal(volumeCalls, 1, 'the unfinished probe cannot overlap another')

  slow.resolve([{ id: 'C:', total: 1000, free: 250 }])
  await nextTurn()
  t.mock.timers.tick(10)
  await nextTurn()
  assert.deepEqual(seen.map((sample) => sample.t), [10, 20, 30, 40])
  assert.deepEqual(seen.at(-1).disks, [{ id: 'C:', total: 1000, free: 250 }])
})

test('a stopped probe cannot publish or repopulate the next run', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  const old = Promise.withResolvers()
  const current = Promise.withResolvers()
  const seen = []
  let volumeCalls = 0
  let oldSignal
  const sampler = createSampler({
    intervalMs: 10,
    volumes: ({ signal } = {}) => {
      if (++volumeCalls === 1) {
        oldSignal = signal
        return old.promise
      }
      return current.promise
    },
  })
  t.after(() => sampler.stop())
  sampler.subscribe((sample) => seen.push(sample))
  sampler.start()
  t.mock.timers.tick(10)
  await nextTurn()
  sampler.stop()
  const seenAtStop = seen.length

  sampler.start()
  old.resolve([{ id: 'C:', total: 1000, free: 250 }])
  await nextTurn()
  assert.equal(seen.length, seenAtStop, 'the old probe must never publish a delayed frame')
  assert.equal(oldSignal?.aborted, true)
  assert.equal(volumeCalls, 2, 'the next run probes when the abandoned probe settles')
  assert.deepEqual((await sampler.tick()).disks, [])

  current.resolve([{ id: 'D:', total: 5000, free: 750 }])
  await nextTurn()
  t.mock.timers.tick(10)
  await nextTurn()
  assert.deepEqual(seen.at(-1).disks, [{ id: 'D:', total: 5000, free: 750 }])
})

test('a listener that stops the sampler also ends the current publication', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const sampler = createSampler({ intervalMs: 10, volumes: async () => [] })
  t.after(() => sampler.stop())
  sampler.subscribe(() => sampler.stop())
  const seen = []
  sampler.subscribe((sample) => seen.push(sample))
  sampler.start()
  t.mock.timers.tick(10)
  await nextTurn()
  assert.deepEqual(seen, [])
})

test('start publishes ticks to subscribers and stop halts them', async () => {
  const sampler = createSampler({ now: () => Date.now(), intervalMs: 10, volumes: async () => [] })
  const seen = []
  const unsubscribe = sampler.subscribe((sample) => seen.push(sample.t))
  sampler.start()
  await new Promise((resolve) => setTimeout(resolve, 60))
  sampler.stop()
  const countAfterStop = seen.length
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.ok(countAfterStop > 0)
  assert.equal(seen.length, countAfterStop)
  unsubscribe()
  assert.equal(sampler.listenerCount(), 0)
})
