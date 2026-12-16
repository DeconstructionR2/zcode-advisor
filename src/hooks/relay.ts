import { spawnSync } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync, readdirSync, unlinkSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Engine } from '../core/consultation.ts'
import { debug } from '../core/debug.ts'
import { sessionId } from '../core/state-ledger.ts'
import { MAX_RELAY_TIMEOUT_MS, type Hook } from '../core/types.ts'
import { dispatch } from './dispatch.ts'

const maxFrame = 16 * 1024 * 1024
const events = new Set([
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'Stop',
])

function parseHook(body: Buffer): Hook {
  // Check the hook process's session, never the long-lived server's environment.
  const split = body.indexOf(10)
  if (split < 0 || split > 256) throw Error('Invalid header')
  const hook = JSON.parse(body.toString('utf8', split + 1))
  if (
    !hook ||
    !events.has(hook.hook_event_name) ||
    (split && body.toString('utf8', 0, split) !== hook.session_id)
  )
    throw Error('Invalid hook')
  sessionId(hook.session_id)
  if (hook.hook_event_name === 'UserPromptSubmit' && typeof hook.prompt !== 'string')
    throw Error('Invalid prompt')
  if (
    hook.hook_event_name.includes('ToolUse') &&
    (typeof hook.tool_name !== 'string' ||
      !hook.tool_name ||
      typeof hook.tool_use_id !== 'string' ||
      !hook.tool_use_id)
  ) {
    throw Error('Invalid tool event')
  }
  return hook
}

// One authenticated request per connection. No methods for inspecting the store,
// configuring the widget, or invoking MCP tools are exposed on this pipe.
function serve(socket: Socket, engine: Engine, client: Buffer, proof: Buffer) {
  const controller = new AbortController()
  function cancel() {
    controller.abort()
    socket.destroy()
  }
  let timer = setTimeout(cancel, 5000)
  socket
    .on('error', cancel)
    .once('end', cancel)
    .once('close', () => {
      clearTimeout(timer)
      controller.abort()
    })
  let pending = Buffer.alloc(32)
  let used = 0
  let stage: 'auth' | 'length' | 'hook' | 'done' = 'auth'
  socket.on('data', (chunk: Buffer) => {
    try {
      while (chunk.length) {
        if (stage === 'done') return cancel()
        const n = chunk.copy(pending, used)
        chunk = chunk.subarray(n)
        used += n
        if (used < pending.length) return
        used = 0
        if (stage === 'auth') {
          if (chunk.length || !timingSafeEqual(pending, client)) return cancel()
          socket.write(proof)
          stage = 'length'
          pending = Buffer.alloc(4)
        } else if (stage === 'length') {
          const size = pending.readUInt32LE()
          if (!size || size > maxFrame) return cancel()
          pending = Buffer.allocUnsafe(size)
          stage = 'hook'
        } else {
          if (chunk.length) return cancel()
          stage = 'done'
          const hook = parseHook(pending)
          pending = Buffer.alloc(0)
          clearTimeout(timer)
          timer = setTimeout(
            cancel,
            ['SessionStart', 'UserPromptSubmit', 'PreToolUse'].includes(hook.hook_event_name) ? 4900 : MAX_RELAY_TIMEOUT_MS,
          )
          void dispatch(engine, hook, controller.signal)
            .then((result) => {
              if (controller.signal.aborted) return
              const json = JSON.stringify(result)
              const size = Buffer.byteLength(json)
              if (size > maxFrame) return cancel()
              const reply = Buffer.allocUnsafe(size + 4)
              reply.writeUInt32LE(size)
              reply.write(json, 4)
              socket.end(reply)
            })
            .catch((err) => {
              if (controller.signal.aborted) return cancel()
              debug('relay', 'dispatch_failed', err)
              const reply = Buffer.allocUnsafe(6)
              reply.writeUInt32LE(2)
              reply.write('{}', 4)
              socket.end(reply)
            })
        }
      }
    } catch {
      cancel()
    }
  })
}

// Other MCP instances can serve the same plugin data. Never overwrite their
// records; sweep only dead PIDs left behind by an ungraceful Windows exit.
function sweep(dir: string) {
  for (const name of readdirSync(dir)) {
    if (!/^[a-f0-9]{32}\.ipc$/.test(name)) continue
    const path = join(dir, name)
    try {
      const pid = readFileSync(path).readUInt32LE()
      try {
        process.kill(pid, 0)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ESRCH') unlinkSync(path)
      }
    } catch {
      /* Another server is publishing or cleaning up. */
    }
  }
}

export async function startRelay(engine: Engine, signal: AbortSignal): Promise<void> {
  const data = process.env.ZCODE_PLUGIN_DATA
  if (process.platform !== 'win32' || !data || signal.aborted) return
  if (resolve(data) !== resolve(engine.store.dir)) throw Error('Relay data directory mismatch')
  const id = randomBytes(16).toString('hex')
  const dir = join(data, 'relay')
  const file = join(dir, `${id}.ipc`)
  const record = randomBytes(68)
  record.writeUInt32LE(process.pid)
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    serve(socket, engine, record.subarray(4, 36), record.subarray(36))
  })
  server.maxConnections = 64
  function stop() {
    signal.removeEventListener('abort', stop)
    process.off('exit', stop)
    try {
      unlinkSync(file)
    } catch {
      /* Missing or already removed. */
    }
    server.close()
    for (const socket of sockets) socket.destroy()
  }
  try {
    await new Promise<void>((ready, fail) => {
      server.once('error', fail)
      server.listen({ path: `\\\\.\\pipe\\zcode-advisor-v1-${id}`, exclusive: true }, () => {
        server.off('error', fail)
        server.on('error', stop)
        ready()
      })
    })
    if (signal.aborted) return stop()
    // Production bundles this module in dist/server.mjs. Also support TS tests.
    const exe = fileURLToPath(
      new URL(import.meta.url.endsWith('.ts') ? '../../dist/relay.exe' : './relay.exe', import.meta.url),
    )
    const child = spawnSync(exe, ['--publish'], {
      windowsHide: true,
      timeout: 3000,
      input: Buffer.concat([Buffer.from(id, 'utf16le'), record]),
    })
    if (child.status !== 0) throw Error('Cannot secure or publish hook relay')
    signal.addEventListener('abort', stop, { once: true })
    process.once('exit', stop)
    sweep(dir)
    server.unref()
  } catch (error) {
    stop()
    throw error
  }
}
