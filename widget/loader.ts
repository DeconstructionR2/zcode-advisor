import { readFileSync, readdirSync, lstatSync, realpathSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

// A Windows install folder can have any name. This selects candidates, not trusted hosts.
export function renderer(value: string) {
  const url = URL.parse(value)
  if (!url || url.protocol !== 'file:' || url.host || /%2f|%5c|%00/i.test(url.pathname)) return false
  const kinds = url.searchParams.getAll('windowKind')
  if (kinds.length && (kinds.length !== 1 || kinds[0] !== 'main')) return false
  const install = url.pathname.match(
    /^(\/[^/]+(?:\/[^/]+)*)\/resources\/app\.asar\/out\/renderer\/index\.html$/i,
  )?.[1]
  if (!install) return false
  return /^\/[a-z]:\//i.test(install) || /\/(?:ZCode|ZCode\.app\/Contents)$/i.test(install)
}
export function pageSocket(
  target: { type: string; url: string; webSocketDebuggerUrl: string },
  port: number,
) {
  try {
    if (target.type !== 'page' || !renderer(target.url)) return
    const ws = new URL(target.webSocketDebuggerUrl)
    if (
      ws.protocol === 'ws:' &&
      ws.host === `127.0.0.1:${port}` &&
      /^\/devtools\/page\/[a-zA-Z0-9_-]+$/.test(ws.pathname) &&
      !ws.username &&
      !ws.password &&
      !ws.hash &&
      !ws.search
    )
      return ws.href
  } catch {
    return
  }
}

type Bridge = { port: number; token: string }

export function attach(
  ws: WebSocket,
  url: string,
  script: string,
  bridge: Bridge,
  version: string,
  signal?: AbortSignal,
) {
  return new Promise<boolean>((resolve) => {
    const cancel = () => finish(false)
    const timer = setTimeout(cancel, 4000)
    let pending = 1
    function finish(ok: boolean) {
      if (!pending) return
      pending = 0
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      ws.close()
      resolve(ok)
    }
    if (signal?.aborted) return cancel()
    signal?.addEventListener('abort', cancel, { once: true })
    // ZCode 4.2 desktop preload exposes both methods on window.zcode. Probe without credentials.
    const href = JSON.stringify(url)
    const expression = `location.href===${href} &&
      typeof window.zcode?.bindRemoteWorkspaceSessionContext==='function' &&
      typeof window.zcode?.loadMcpFromUserDirectory==='function' &&
      (window[Symbol.for('zcode-advisor.installed')]?.version===${JSON.stringify(version)} || window.zcode)`
    ws.onopen = () =>
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, silent: true } }))
    ws.onerror = ws.onclose = () => finish(false)
    ws.onmessage = (e) => {
      try {
        const response = JSON.parse(String(e.data))
        if (!pending || response.id !== pending) return
        if (response.error || response.result?.exceptionDetails) return finish(false)
        const result = response.result?.result
        if (pending === 2 || result?.type === 'boolean') return finish(result?.value === true)
        if (result?.type !== 'object' || typeof result.objectId !== 'string' || !result.objectId)
          return finish(false)
        // Bind installation to the probed object, not a new default context after navigation.
        pending = 2
        ws.send(
          JSON.stringify({
            id: 2,
            method: 'Runtime.callFunctionOn',
            params: {
              objectId: result.objectId,
              functionDeclaration: `function(bridge, version) {
                if (location.href!==${href} || this!==window.zcode) return false;
                if (window[Symbol.for('zcode-advisor.installed')]?.version!==version) {
                  ${script}\nAdvisorExtension.install(bridge, version)
                }
                return true
              }`,
              arguments: [{ value: bridge }, { value: version }],
              returnByValue: true,
              silent: true,
            },
          }),
        )
      } catch {
        finish(false)
      }
    }
  })
}

class BridgeError extends Error {}

function dataDirectory(home: string, path: string) {
  const rel = relative(home, path)
  if (
    !isAbsolute(path) ||
    !rel ||
    isAbsolute(rel) ||
    rel.includes(':') ||
    rel.split(sep).includes('..') ||
    path.split(/[\\/]/).includes('..')
  )
    throw new BridgeError('Bridge data must be under user home.')
  if (!lstatSync(home).isDirectory()) throw new BridgeError('Expected a non-linked home directory.')
  let dir = realpathSync(home)
  for (const part of rel.split(sep)) {
    dir = join(dir, part)
    if (!lstatSync(dir).isDirectory()) throw new BridgeError('Expected a non-linked bridge directory.')
  }
  return dir
}

function readBridge(dir: string): Bridge | undefined {
  try {
    const file = join(dir, 'bridge.json')
    if (!lstatSync(dir).isDirectory()) return
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096) return
    if (relative(dir, realpathSync(file)) !== 'bridge.json') return
    const { port, token, pid } = JSON.parse(readFileSync(file, 'utf8'))
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return
    if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return
    process.kill(pid, 0)
    return { port, token }
  } catch {
    // Missing, unreadable, malformed or stale descriptors are not candidates.
    return
  }
}

export function descriptor(home: string, explicit?: string): Bridge {
  if (explicit !== undefined) {
    const bridge = readBridge(dataDirectory(home, explicit))
    if (!bridge) throw new BridgeError('No valid live bridge in ZCODE_PLUGIN_DATA.')
    return bridge
  }
  const data = dataDirectory(home, join(home, '.zcode', 'cli', 'plugins', 'data'))
  let selected: Bridge | undefined
  for (const name of readdirSync(data)) {
    if (!/^zcode-advisor@[\w-][\w.-]*$/.test(name)) continue
    const bridge = readBridge(join(data, name))
    if (!bridge) continue
    if (selected)
      throw new BridgeError('Multiple live Advisor bridges found. Set ZCODE_PLUGIN_DATA to select one.')
    selected = bridge
  }
  if (!selected) throw new BridgeError('Waiting for a valid live Advisor bridge.')
  return selected
}
function connector(port: number) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Specify a valid loopback CDP port')
  const script = readFileSync(new URL('./extension.js', import.meta.url), 'utf8')
  const endpoint = `http://127.0.0.1:${port}/json/list`
  return async (bridge: Bridge, shutdown?: AbortSignal) => {
    const deadline = AbortSignal.timeout(2500)
    const signal = shutdown ? AbortSignal.any([shutdown, deadline]) : deadline
    const res = await fetch(endpoint, { redirect: 'error', signal })
    if (!res.ok) throw Error('No CDP listener')
    const targets = (await res.json()) as Parameters<typeof pageSocket>[0][]
    const version = createHash('sha256')
      .update(bridge.token + script)
      .digest('hex')
    let count = 0
    for (const target of targets) {
      shutdown?.throwIfAborted()
      const ws = pageSocket(target, port)
      if (ws && (await attach(new WebSocket(ws), target.url, script, bridge, version, shutdown))) count++
    }
    return count
  }
}

// Driven by the bridge's owner heartbeat, never by a detached subprocess. A
// missing debugger must not block stdio startup or print anything on MCP stdout.
export function composerLoader(shutdown: AbortSignal) {
  let connectors: ReturnType<typeof connector>[] | undefined
  let busy = false
  let next = 0
  return async ({ port, token }: Bridge) => {
    if (busy || shutdown.aborted || Date.now() < next) return
    busy = true
    try {
      connectors ??= (
        process.env.ZCODEPRO_CDP_PORT ? [Number(process.env.ZCODEPRO_CDP_PORT)] : [9333, 9335]
      ).map(connector)
      let count = 0
      let reached = false
      for (const connect of connectors) {
        try {
          count += await connect({ port, token }, shutdown)
          reached = true
          if (count) break
        } catch {
          /* Try the next configured loopback debugger port. */
        }
      }
      next = Date.now() + (count ? 4000 : reached ? 1000 : 10000)
    } catch {
      // Desktop may start before Pro, or the debugger may be disabled.
      next = Date.now() + 10000
    } finally {
      busy = false
    }
  }
}

export async function load(port: number) {
  const connect = connector(port)
  let previous = ''
  function status(text: string) {
    if (previous !== text) {
      console.log(text)
      previous = text
    }
  }
  do {
    try {
      const bridge = descriptor(homedir(), process.env.ZCODE_PLUGIN_DATA)
      const count = await connect(bridge)
      if (!count) throw Error('No ZCode window')
      status(`Advisor: attached to ${count} ZCode window(s).`)
    } catch (error) {
      status(
        error instanceof BridgeError
          ? `Advisor: ${error.message}`
          : 'Advisor: waiting for the plugin bridge and a ZCode workspace on the selected CDP port.',
      )
      if (process.argv.includes('--once')) process.exitCode = 1
    }
    if (process.argv.includes('--once')) return
    await sleep(3000)
  } while (true)
}
