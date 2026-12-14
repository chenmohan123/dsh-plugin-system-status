import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createGpuSource, parseGpuLine } from '../host/gpu.js'

function fakeChild() {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stdout.setEncoding = () => {}
  child.killed = false
  child.kill = () => {
    child.killed = true
    child.emit('exit', 0)
  }
  return child
}

test('parses a full nvidia-smi csv line', () => {
  assert.deepEqual(parseGpuLine('0, 2159, 16311, 4, 47.75, 16.57'), {
    util: 4,
    vramUsed: 2159,
    vramTotal: 16311,
    tempC: 47.75,
    powerW: 16.57,
  })
})

test('legacy name and fan rows still parse', () => {
  assert.deepEqual(parseGpuLine('NVIDIA GeForce RTX 5060 Ti, 2159, 16311, 4, 47.75, 16.57, 0'), {
    util: 4,
    vramUsed: 2159,
    vramTotal: 16311,
    tempC: 47.75,
    powerW: 16.57,
  })
})

test('rejects an empty, short, or non-string line', () => {
  assert.equal(parseGpuLine(''), null)
  assert.equal(parseGpuLine('a, b, c'), null)
  assert.equal(parseGpuLine(undefined), null)
})

test('tolerates unavailable fields', () => {
  assert.deepEqual(parseGpuLine('GPU, [N/A], 16311, 4, [N/A], [N/A], [N/A]'), {
    util: 4,
    vramUsed: null,
    vramTotal: 16311,
    tempC: null,
    powerW: null,
  })
})

test('keeps the temperature and power of a card that reports neither utilization nor VRAM', () => {
  assert.deepEqual(parseGpuLine('GPU, [N/A], [Not Supported], , 40, 10, 0'), {
    util: null,
    vramUsed: null,
    vramTotal: null,
    tempC: 40,
    powerW: 10,
  })
})

test('distinguishes valid zero metrics from empty fields and unavailable capacity', () => {
  assert.deepEqual(parseGpuLine('GPU, 0, 0, 0, , 0, 0'), {
    util: 0,
    vramUsed: 0,
    vramTotal: null,
    tempC: null,
    powerW: 0,
  })
  assert.equal(parseGpuLine('GPU, , [N/A], [Not Supported], , [N/A], 0'), null)
})

test('the gpu source caches the newest complete line from the loop child', () => {
  const child = fakeChild()
  const calls = []
  const source = createGpuSource({
    spawnImpl: (...args) => {
      calls.push(args)
      return child
    },
  })

  assert.equal(calls.length, 1)
  assert.ok(calls[0][1].includes('--query-gpu=index,memory.used,memory.total,utilization.gpu,temperature.gpu,power.draw'))
  assert.ok(calls[0][1].includes('--loop-ms=1000'))
  assert.equal(source.read(), null)

  child.stdout.emit('data', '0, 100, 1000, 4, 40, 10\n')
  const first = source.read()
  assert.deepEqual(
    { util: first.util, vramUsed: first.vramUsed, vramTotal: first.vramTotal, tempC: first.tempC, powerW: first.powerW },
    { util: 4, vramUsed: 100, vramTotal: 1000, tempC: 40, powerW: 10 },
  )
  assert.ok(Number.isFinite(first.at), 'the reading carries the moment it was parsed')

  child.stdout.emit('data', '0, 200, 1000, 9, 41, 11\n0, 2')
  assert.equal(source.read().vramUsed, 200, 'a partial line waits for its newline')

  child.stdout.emit('data', '50, 1000, 12, 42, 12\n')
  assert.equal(source.read().vramUsed, 250)

  source.stop()
  assert.equal(child.killed, true)
})

test('the gpu source sticks with the lowest device index when row order changes', (t) => {
  const child = fakeChild()
  const source = createGpuSource({ spawnImpl: () => child })
  t.after(() => source.stop())

  child.stdout.emit('data', '2, 200, 2000, 22, 42, 12, 0\n9, 900, 9000, 99, 49, 19, 0\n')
  assert.equal(source.read()?.util, 22)
  child.stdout.emit('data', '9, 900, 9000, 98, 49, 19\n2, [N/A], 2000, 23, 42, 12\n')
  assert.equal(source.read()?.util, 23)
  assert.equal(source.read()?.vramUsed, null)
  child.stdout.emit('data', '9, 900, 9000, 97, 49, 19\n')
  assert.equal(source.read()?.util, 23, 'a newer reading on another device cannot replace the selection')
})

test('a selected GPU with no current measurements clears the last reading', (t) => {
  const child = fakeChild()
  const source = createGpuSource({ spawnImpl: () => child })
  t.after(() => source.stop())
  child.stdout.emit('data', '1, 200, 2000, 22, 42, 12\n')
  assert.equal(source.read()?.util, 22)
  child.stdout.emit('data', '1, [N/A], [N/A], [N/A], [N/A], [N/A]\n2, 900, 9000, 99, 49, 19\n')
  assert.equal(source.read(), null)
})

test('a silent GPU reading expires by elapsed time', (t) => {
  const child = fakeChild()
  let elapsed = 100
  const source = createGpuSource({ spawnImpl: () => child, monotonicNow: () => elapsed })
  t.after(() => source.stop())
  child.stdout.emit('data', '0, 200, 1000, 9, 41, 11\n')
  elapsed = 8000
  assert.equal(source.read(8000).util, 9)
  elapsed = 8200
  assert.equal(source.read(8000), null)
})

test('the retry clears stale data and isolates stdout between GPU children', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const [old, current] = [fakeChild(), fakeChild()]
  const children = [old, current]
  const source = createGpuSource({ retryMs: 5, spawnImpl: () => children.shift() })
  t.after(() => source.stop())

  old.stdout.emit('data', '0, 100, 1000, 4, 40, 10, 0\n0, ')
  assert.equal(source.read()?.util, 4)
  old.emit('exit', 1)
  assert.equal(source.read(), null)
  t.mock.timers.tick(5)

  current.stdout.emit('data', '250, 1000, 12, 42, 12\n')
  assert.equal(source.read(), null, 'the previous child must not complete a new child’s row')
  current.stdout.emit('data', '2, 300, 1000, 31, 43, 13\n')
  old.stdout.emit('data', '0, 100, 1000, 4, 40, 10, 0\n')
  assert.equal(source.read()?.util, 31, 'late stdout from an old child cannot overwrite current data')

  source.stop()
  current.stdout.emit('data', '2, 200, 1000, 25, 41, 12\n')
  assert.equal(source.read(), null)
})

test('the gpu source discards an oversized line and recovers at its newline', (t) => {
  const child = fakeChild()
  const source = createGpuSource({ spawnImpl: () => child })
  t.after(() => source.stop())
  child.stdout.emit('data', '1, 200, 2000, 22, 42, 12, 0\n')
  assert.equal(source.read()?.util, 22)

  child.stdout.emit('data', ' '.repeat(64 * 1024))
  child.stdout.emit('data', '0, 900, 9000, 99, 49, 19, 0\r\n')
  assert.equal(source.read()?.util, 22, 'a valid-looking suffix cannot salvage the discarded row')
  child.stdout.emit('data', '1, 300, 2000, 23, 42, 12\r\n')
  assert.equal(source.read()?.util, 23)
})

test('a dead child is retried, and never after stop', async () => {
  const children = []
  const source = createGpuSource({
    retryMs: 5,
    spawnImpl: () => {
      const child = fakeChild()
      children.push(child)
      return child
    },
  })

  assert.equal(children.length, 1)
  children[0].emit('exit', 1)
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(children.length, 2, 'a missing driver is retried')

  source.stop()
  children[1].emit('exit', 1)
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(children.length, 2, 'stop ends the retry loop')
})
