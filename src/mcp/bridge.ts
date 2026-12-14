import { createServer, type ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { unlinkSync } from 'node:fs'
import { act } from './actions.ts'
import { debug } from '../core/debug.ts'
import type { Engine, Notify } from '../core/consultation.ts'
import { sessionId } from '../core/state-ledger.ts'

export async function bridge(
  engine: Engine,
  shutdown: AbortSignal,
  onOwner?: (descriptor: { port: number; token: string }) => void,
) {
  const { store } = engine
  const clients = new Set<ServerResponse>()
  const token = randomBytes(32).toString('hex')
  const auth = Buffer.from(`Bearer ${token}`)
  let port: number
  const notify: Notify = (id, event) => {
    const line = `event: ${event}\ndata: ${JSON.stringify({ sessionId: id })}\n\n`
    for (const client of clients) if (!client.write(line)) client.destroy()
  }
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 10000 }, async (req, res) => {
    const end = (status: number) => {
      res.writeHead(status)
      res.end()
    }
    const origin = req.headers.origin
    res.setHeader('cache-control', 'no-store')
    if (req.headers.host !== `127.0.0.1:${port}` || (origin && origin !== 'null' && origin !== 'file://'))
      return end(403)
    if (origin) {
      res.setHeader('access-control-allow-origin', origin)
      res.setHeader('vary', 'Origin')
    }
    if (req.method === 'OPTIONS') {
      res.setHeader('access-control-allow-methods', 'GET, POST')
      res.setHeader('access-control-allow-headers', 'Authorization, Content-Type')
      return end(204)
    }
    const bearer = Buffer.from(req.headers.authorization ?? '')
    if (auth.length !== bearer.length || !timingSafeEqual(bearer, auth)) return end(401)
    if (req.method === 'GET' && req.url === '/events') {
      if (clients.size >= 32) return end(429)
      res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'keep-alive' })
      clients.add(res)
      res.on('close', () => clients.delete(res))
      res.write(': connected\n\n')
      return
    }
    if (req.method !== 'POST' || req.url !== '/call') return end(404)
    if (req.headers['content-type'] !== 'application/json') return end(415)
    const controller = new AbortController()
    res.once('close', () => controller.abort())
    try {
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > 512 * 1024) return end(413)
        chunks.push(chunk)
      }
      const { id, action, args } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const view = await act(
        engine,
        sessionId(id),
        action,
        args ?? {},
        AbortSignal.any([controller.signal, shutdown]),
      )
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(view))
    } catch {
      if (!res.destroyed) end(400)
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw Error('Missing listener')
  }
  port = address.port
  const descriptor = { port, token, pid: process.pid }
  try {
    store.write('bridge.json', descriptor)
  } catch (e) {
    server.close()
    throw e
  }
  engine.notify = notify
  let lastVersion = 0
  const timer = setInterval(() => {
    try {
      // Other workspace MCP servers and standalone hooks share the same private ledger.
      if (clients.size) {
        const version = Number(store.db.prepare('PRAGMA data_version').get()?.data_version)
        if (version !== lastVersion) notify('*', 'changed')
        lastVersion = version
      }
      const owner = store.read<Partial<typeof descriptor>>('bridge.json', {})
      if (owner.pid && owner.pid !== process.pid) {
        try {
          process.kill(owner.pid, 0)
          return
        } catch {
          /* stale process descriptor */
        }
      }
      if (owner.token !== token) store.write('bridge.json', descriptor)
      // Only the published bridge may refresh the widget. Other workspace
      // servers must not keep replacing it with different bearer tokens.
      onOwner?.(descriptor)
    } catch (err) {
      /* A failed descriptor refresh cannot disable the MCP server. */
      debug('bridge', 'renew_failed', err)
    }
  }, 2000)
  shutdown.addEventListener(
    'abort',
    () => {
      clearInterval(timer)
      server.close()
      server.closeAllConnections()
      try {
        if (store.read<Partial<typeof descriptor>>('bridge.json', {}).token === token)
          unlinkSync(store.file('bridge.json'))
      } catch {
        /* Another process can replace the descriptor concurrently. */
      }
    },
    { once: true },
  )
  return port
}
