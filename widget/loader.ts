import { execFile } from 'node:child_process'
import { readFileSync, readdirSync, lstatSync, realpathSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep, win32 } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { snapshot, validInstall, type Snapshot } from './procfs.ts'
import { out } from '../scripts/output-root.mjs'

// Windows and Linux install folders can have any name; macOS bundles still require ZCode.app/Contents.
// This selects candidates, not trusted hosts: listener verification (validInstall) and the preload probe establish trust.
export function renderer(value: string) {
  const url = URL.parse(value)
  if (!url || url.protocol !== 'file:' || url.host || /%2f|%5c|%00/i.test(url.pathname)) return false
  const kinds = url.searchParams.getAll('windowKind')
  if (kinds.length && (kinds.length !== 1 || kinds[0] !== 'main')) return false
  const install = url.pathname.match(
    /^(\/[^/]+(?:\/[^/]+)*)\/resources\/app\.asar\/out\/renderer\/index\.html$/i,
  )?.[1]
  if (!install) return false
  if (/\.app(?:\/|$)/i.test(install)) return /\/ZCode\.app\/Contents$/i.test(install)
  return true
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
export type VerifyPort = (port: number, signal?: AbortSignal) => Promise<boolean>

const VERIFY_TTL_MS = 60_000
// A refused listener is not inspected again on every heartbeat. The short window
// lets a real ZCode take the port over soon afterwards.
const VERIFY_REFUSED_MS = 15_000

// Do not resolve executable names against PATH, the package directory or the working directory.
export function program(root: string | undefined, ...parts: string[]) {
  if (!root || !/^[a-z]:\\/i.test(root) || /[/:"<>|?*\x00-\x1f]/.test(root.slice(2))) return
  if (root.split('\\').some((part) => /[. ]$/.test(part))) return
  return win32.join(root, ...parts)
}

// Only Windows compares paths without regard to case.
export function trustedFile(path: string) {
  try {
    const real = realpathSync.native(path)
    return lstatSync(path).isFile() && (process.platform === 'win32' ? real.toLowerCase() === path.toLowerCase() : real === path)
  } catch {
    return false
  }
}

const verifyScript = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$port = [int]$env:ZCODE_VERIFY_CDP_PORT
$listeners = @(Get-CimInstance -Namespace root/StandardCimv2 -ClassName MSFT_NetTCPConnection -Filter 'State = 2' |
  Where-Object { $_.LocalPort -eq $port } |
  ForEach-Object { @{ pid = [int]$_.OwningProcess; address = [string]$_.LocalAddress; port = [int]$_.LocalPort } })
$current = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$proc = $null
$sid = $null
if ($listeners.Count -eq 1) {
  $p = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $($listeners[0].pid)" -ErrorAction SilentlyContinue
  if ($p) {
    $proc = @{ pid = [int]$p.ProcessId; name = [string]$p.Name; path = [string]$p.ExecutablePath }
    try { $sid = [string](Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid -ErrorAction Stop).Sid } catch {}
  }
}
@{ listeners = $listeners; user = $current; process = $proc; sid = $sid } | ConvertTo-Json -Compress -Depth 5
`

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

async function inspectWindowsPort(
  port: number,
  signal?: AbortSignal,
): Promise<{ pid: number } | undefined> {
  try {
    if (process.platform !== 'win32' || !Number.isInteger(port) || port < 1024 || port > 65535) return
    const shell = [
      program(process.env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe'),
      program(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ].find((file) => file && trustedFile(file))
    if (!shell) return
    const options = {
      cwd: dirname(shell),
      shell: false,
      windowsHide: true,
      timeout: 8000,
      env: { ...process.env, ZCODE_VERIFY_CDP_PORT: String(port) },
      ...(signal ? { signal } : {}),
    }
    const { stdout } = await promisify(execFile)(
      shell,
      ['-NoProfile', '-NonInteractive', '-Command', verifyScript],
      options,
    )
    const data = record(JSON.parse(String(stdout)))
    const user = typeof data.user === 'string' ? data.user : ''
    const sid = typeof data.sid === 'string' ? data.sid : ''
    if (!user || !sid || user.toLowerCase() !== sid.toLowerCase()) return
    const listeners = Array.isArray(data.listeners) ? data.listeners.map(record) : []
    if (listeners.length !== 1) return
    const listener = listeners[0]!
    if (listener.port !== port || listener.address !== '127.0.0.1') return
    const pid = listener.pid
    if (!Number.isInteger(pid) || (pid as number) <= 0 || (pid as number) > 0x7fffffff) return
    const proc = record(data.process)
    if (proc.pid !== pid) return
    if (typeof proc.name !== 'string' || proc.name.toLowerCase() !== 'zcode.exe') return
    if (typeof proc.path !== 'string' || !proc.path || !validInstall(proc.path)) return
    return { pid: pid as number }
  } catch {
    return
  }
}

// The same contract as on Windows: the port's only listener is the IPv4 loopback
// and belongs to a process that runs a real Desktop install.
export function trustedListener(state: Snapshot, port: number) {
  const bound = state.listeners.filter((entry) => entry.port === port)
  if (bound.length !== 1 || bound[0]!.address !== '127.0.0.1') return
  const owner = state.desktop.find(({ pid }) => pid === bound[0]!.pid)
  if (owner?.path && validInstall(owner.path)) return { pid: owner.pid }
}

async function inspectLinuxPort(
  port: number,
  signal?: AbortSignal,
): Promise<{ pid: number } | undefined> {
  try {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return
    signal?.throwIfAborted()
    const state = await snapshot([port])
    signal?.throwIfAborted()
    return trustedListener(state, port)
  } catch {
    return
  }
}

function cachedPortVerifier(port: number, verifyPort?: VerifyPort) {
  const cache = new Map<number, { pid: number; verifiedAt: number }>()
  const refused = new Map<number, number>()
  const refuse = () => {
    refused.set(port, Date.now())
    return false
  }
  return async (signal?: AbortSignal): Promise<boolean> => {
    const cached = cache.get(port)
    if (cached && Date.now() - cached.verifiedAt < VERIFY_TTL_MS) {
      try {
        process.kill(cached.pid, 0)
        return true
      } catch {
        cache.delete(port)
      }
    } else if (cached) {
      cache.delete(port)
    }
    const failed = refused.get(port)
    if (failed !== undefined) {
      if (Date.now() - failed < VERIFY_REFUSED_MS) return false
      refused.delete(port)
    }
    try {
      if (verifyPort) {
        if (!(await verifyPort(port, signal))) return refuse()
        cache.set(port, { pid: process.pid, verifiedAt: Date.now() })
        return true
      }
      const inspected =
        process.platform === 'win32'
          ? await inspectWindowsPort(port, signal)
          : process.platform === 'linux'
            ? await inspectLinuxPort(port, signal)
            : undefined
      if (!inspected) return refuse()
      cache.set(port, { pid: inspected.pid, verifiedAt: Date.now() })
      return true
    } catch {
      return refuse()
    }
  }
}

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
export function connector(port: number, verifyPort?: VerifyPort) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Specify a valid loopback CDP port')
  // Production bundles live in dist next to the extension. TS tests read the built
  // extension from the output root instead.
  const scriptUrl: URL | string = import.meta.url.endsWith('.ts')
    ? join(out, 'extension.js')
    : new URL('./extension.js', import.meta.url)
  const script = readFileSync(scriptUrl, 'utf8')
  const endpoint = `http://127.0.0.1:${port}/json/list`
  const verify = cachedPortVerifier(port, verifyPort)
  return async (bridge: Bridge, shutdown?: AbortSignal) => {
    const deadline = AbortSignal.timeout(2500)
    const signal = shutdown ? AbortSignal.any([shutdown, deadline]) : deadline
    const res = await fetch(endpoint, { redirect: 'error', signal })
    if (!res.ok) throw Error('No CDP listener')
    const raw = (await res.json()) as unknown
    if (!Array.isArray(raw)) throw Error('Invalid CDP target list')
    const candidates: { url: string; ws: string }[] = []
    for (const target of raw) {
      const ws = pageSocket(target as Parameters<typeof pageSocket>[0], port)
      if (ws) candidates.push({ url: (target as Parameters<typeof pageSocket>[0]).url, ws })
    }
    if (!candidates.length) return 0
    shutdown?.throwIfAborted()
    if (!(await verify(shutdown))) return 0
    const version = createHash('sha256')
      .update(bridge.token + script)
      .digest('hex')
    let count = 0
    for (const target of candidates) {
      shutdown?.throwIfAborted()
      if (await attach(new WebSocket(target.ws), target.url, script, bridge, version, shutdown)) count++
    }
    return count
  }
}

// Driven by the bridge's owner heartbeat, never by a detached subprocess. A
// missing debugger must not block stdio startup or print anything on MCP stdout.
export function composerLoader(shutdown: AbortSignal, verifyPort?: VerifyPort) {
  let connectors: ReturnType<typeof connector>[] | undefined
  let busy = false
  let next = 0
  return async ({ port, token }: Bridge) => {
    if (busy || shutdown.aborted || Date.now() < next) return
    busy = true
    try {
      connectors ??= (
        process.env.ZCODEPRO_CDP_PORT ? [Number(process.env.ZCODEPRO_CDP_PORT)] : [9333, 9335]
      ).map((candidate) => connector(candidate, verifyPort))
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
