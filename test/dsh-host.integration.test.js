import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as systemStatus from '../index.js'

const enabled = process.env.DSH_SYSTEM_STATUS_INTEGRATION === '1'

async function firstSample(reader) {
  const decoder = new TextDecoder()
  let text = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) throw new Error('SSE ended before delivering a system sample')
    text += decoder.decode(value, { stream: true })
    let frameEnd
    while ((frameEnd = text.indexOf('\n\n')) !== -1) {
      const data = /^data: (.+)$/m.exec(text.slice(0, frameEnd))
      if (data) return JSON.parse(data[1])
      text = text.slice(frameEnd + 2)
    }
  }
}

test('the installed DSH authenticates the routes and releases sampling on teardown', {
  skip: !enabled,
  timeout: 20_000,
}, async () => {
  assert.ok(process.env.DSH_INSTALL_DIR, 'Set DSH_INSTALL_DIR to the installed CLI package directory')
  const require = createRequire(resolve(process.env.DSH_INSTALL_DIR, 'package.json'))
  const bundled = (name) => import(pathToFileURL(require.resolve(name)).href)
  const { Context } = await bundled('@deepseek-ai/cordis')
  const { WebServer } = await bundled('@deepseek-ai/dsh-host-webserver')
  const connection = await bundled('@deepseek-ai/dsh-client-connection')

  const parent = resolve(tmpdir())
  const dataDir = await mkdtemp(join(parent, 'dsh-status-integration-'))
  const savedHome = process.env.DSH_HOME
  const root = new Context()
  let reader
  try {
    process.env.DSH_HOME = dataDir
    await root.plugin(WebServer, { host: '127.0.0.1', port: 0, compression: 'gzip' })
    await root.plugin(connection)
    const credential = `system_status_fixture=${randomUUID()}`
    let peer
    let replacement
    await root.inject(['connection', 'connection.authentication'], (ctx) => {
      const owner = { principal: { kind: 'owner' }, interactions: 'none' }
      peer = ctx.connection.createPeer(owner)
      replacement = ctx.connection.createPeer(owner)
      ctx['connection.authentication'].register({
        authenticate(request) {
          if (request.headers.cookie === credential) return peer
          if (request.headers.cookie === `${credential}-replacement`) return replacement
          return undefined
        },
      })
    })
    // Keep the fiber object; the awaited activation result need not be disposable.
    const fiber = root.plugin(systemStatus)
    await fiber
    const origin = root.get('webServer').getOrigin()
    const history = `${origin}/dsh-system-status/history?range=1h`
    const stream = `${origin}/dsh-system-status/stream`
    for (const url of [history, stream]) {
      const response = await fetch(url, { signal: AbortSignal.timeout(3_000) })
      assert.equal(response.status, 401)
      await response.text()
    }

    const historyResponse = await fetch(history, {
      signal: AbortSignal.timeout(3_000), headers: { cookie: credential },
    })
    assert.equal(historyResponse.status, 200)
    assert.ok(Array.isArray((await historyResponse.json()).points))

    const streamResponse = await fetch(stream, {
      signal: AbortSignal.timeout(12_000), headers: { cookie: credential },
    })
    assert.equal(streamResponse.status, 200)
    assert.match(streamResponse.headers.get('content-type'), /^text\/event-stream\b/)
    const firstReader = streamResponse.body.getReader()
    reader = firstReader
    const sample = await firstSample(firstReader)
    assert.ok(Number.isFinite(sample.cpu.total) && sample.mem.total > 0)
    await peer.dispose()
    assert.equal((await firstReader.read()).done, true, 'revoking the Peer must end its SSE stream')

    const remaining = await fetch(stream, {
      signal: AbortSignal.timeout(8_000), headers: { cookie: `${credential}-replacement` },
    })
    assert.equal(remaining.status, 200)
    reader = remaining.body.getReader()
    const finalSample = await firstSample(reader)
    await fiber.dispose()
    assert.equal((await reader.read()).done, true, 'unloading the plugin must end its SSE stream')
    const detached = await fetch(history, {
      signal: AbortSignal.timeout(3_000), headers: { cookie: `${credential}-replacement` },
    })
    assert.equal(detached.status, 404)
    await detached.text()

    const historyDir = join(dataDir, 'system-status')
    const names = await readdir(historyDir)
    const stored = (await Promise.all(names.map((name) => readFile(join(historyDir, name), 'utf8'))))
      .join('').trim().split('\n').map((line) => JSON.parse(line))
    assert.ok(stored.some((point) => point.t === sample.t))
    assert.ok(stored.some((point) => point.t === finalSample.t), 'disposal must finish saving the latest sample')
  } finally {
    try {
      await reader?.cancel().catch(() => {})
      await root.fiber.dispose()
    } finally {
      if (savedHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = savedHome
      assert.equal(dirname(dataDir), parent)
      await rm(dataDir, { recursive: true, force: true })
    }
  }
})
