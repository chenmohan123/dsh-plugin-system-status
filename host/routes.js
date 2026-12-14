import { addAbortListener } from 'node:events'

export const STREAM_PATH = '/dsh-system-status/stream'
export const HISTORY_PATH = '/dsh-system-status/history'
const STREAM_BLOCKED_MS = 15_000

const responseEnded = (res) => res.destroyed || res.writableEnded

function admitRead(req, res, peer, disposed) {
  if (responseEnded(res)) return false
  const headers = { 'cache-control': 'no-store' }
  let status
  if (peer?.signal?.aborted !== false) status = 401
  else if (peer.principal?.kind !== 'owner') status = 403
  else if (disposed) status = 404
  else if (req.method !== 'GET') {
    status = 405
    headers.allow = 'GET'
  } else return true

  res.writeHead(status, headers)
  res.end()
  return false
}

function watchResponse(res, signal, onClose, onAbort) {
  res.once('close', onClose)
  res.once('finish', onClose)
  const abortListener = addAbortListener(signal, onAbort)
  return () => {
    res.off('close', onClose)
    res.off('finish', onClose)
    abortListener[Symbol.dispose]()
  }
}

function openStream(res, signal, clients) {
  let blockedTimer = null
  let pending = null

  function detach() {
    if (!clients.delete(client)) return false
    clearTimeout(blockedTimer)
    blockedTimer = null
    pending = null
    res.off('drain', drain)
    unwatch()
    return true
  }

  function stop() {
    const blocked = blockedTimer !== null
    if (!detach() || responseEnded(res)) return
    if (blocked) {
      res.destroy()
      return
    }
    try {
      res.end()
    } catch {
      res.destroy()
    }
  }

  function offer(frame) {
    if (responseEnded(res)) {
      detach()
      return
    }
    if (!clients.has(client)) return
    if (blockedTimer !== null) {
      pending = frame
      return
    }
    try {
      // A false return already queued this write in Node. Save only the
      // newest subsequent frame and let drain decide when to send it.
      if (!res.write(frame) && clients.has(client)) {
        blockedTimer = setTimeout(stop, STREAM_BLOCKED_MS)
        blockedTimer.unref()
      }
    } catch {
      if (detach()) res.destroy()
    }
  }

  function drain() {
    clearTimeout(blockedTimer)
    blockedTimer = null
    const frame = pending
    pending = null
    if (frame !== null) offer(frame)
  }

  const client = { offer, stop }
  const unwatch = watchResponse(res, signal, detach, stop)
  clients.add(client)
  res.on('drain', drain)
  try {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    offer('retry: 3000\n\n')
  } catch (error) {
    detach()
    throw error
  }
}

async function sendHistory(req, res, signal, history, reads) {
  let range = '1h'
  try {
    range = new URL(req.url ?? '/', 'http://local').searchParams.get('range') ?? '1h'
  } catch {
    /* keep the default window */
  }

  const controller = new AbortController()
  function detach() {
    if (!reads.delete(cancel)) return false
    unwatch()
    return true
  }
  function cancel(destroyResponse = true) {
    if (!detach()) return
    controller.abort()
    if (destroyResponse && !responseEnded(res)) res.destroy()
  }
  const unwatch = watchResponse(res, signal, () => cancel(false), () => cancel())
  reads.add(cancel)

  let status = 200
  let body
  try {
    const payload = await history.read(range, { signal: controller.signal })
    if (controller.signal.aborted) return
    body = JSON.stringify(payload)
  } catch {
    if (controller.signal.aborted) return
    status = 500
    body = JSON.stringify({ error: 'read-failed', points: [] })
  } finally {
    detach()
  }
  if (responseEnded(res)) return
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/**
 * Serve live samples and windowed history over the Host's authenticated routes.
 * Registration is transactional. Disposal also tears down active responses.
 */
export function registerRoutes(webServer, { sampler, history }) {
  const clients = new Set()
  const reads = new Set()
  const releases = []
  let disposed = false

  function dispose() {
    if (disposed) return
    disposed = true
    const errors = []
    function release(disposer) {
      try {
        disposer()
      } catch (error) {
        errors.push(error)
      }
    }
    for (const disposer of releases.splice(0).reverse()) release(disposer)
    for (const client of clients) release(client.stop)
    for (const cancel of reads) release(cancel)
    if (errors.length > 0) throw new AggregateError(errors, 'system status route cleanup failed')
  }

  try {
    releases.push(sampler.subscribe((sample) => {
      if (disposed || clients.size === 0) return
      const frame = `data: ${JSON.stringify(sample)}\n\n`
      for (const client of clients) client.offer(frame)
    }))
    releases.push(webServer.register({
      kind: 'exact',
      path: STREAM_PATH,
      auth: 'required',
      handler(req, res, peer) {
        if (admitRead(req, res, peer, disposed)) openStream(res, peer.signal, clients)
      },
    }))
    releases.push(webServer.register({
      kind: 'exact',
      path: HISTORY_PATH,
      auth: 'required',
      handler(req, res, peer) {
        if (admitRead(req, res, peer, disposed)) return sendHistory(req, res, peer.signal, history, reads)
      },
    }))
  } catch (error) {
    try {
      dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'system status route registration failed')
    }
    throw error
  }
  return dispose
}
