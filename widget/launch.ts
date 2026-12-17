import type { SpawnOptions } from 'node:child_process'
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { dirname, win32 } from 'node:path'
import { attach, type descriptor, pageSocket } from './loader.ts'
import type { Snapshot } from './procfs.ts'

export type { Snapshot }
type Bridge = ReturnType<typeof descriptor>

// The long-running loader owns subsequent windows. Confirm one successful
// handshake here without starting its infinite loop or changing process.argv.
export async function connectWorkspace(
  port: number,
  bridge: Bridge,
  script: string,
  request: typeof fetch,
  socket: (url: string) => WebSocket,
) {
  const response = await request(`http://127.0.0.1:${port}/json/list`, {
    redirect: 'error',
    signal: AbortSignal.timeout(2500),
  })
  if (!response.ok) return false
  const targets = await response.json()
  if (!Array.isArray(targets)) return false
  // Match the owner heartbeat's version so it won't replace an already installed widget.
  const version = createHash('sha256').update(bridge.token + script).digest('hex')
  const signal = AbortSignal.timeout(6000)
  for (const target of targets) {
    signal.throwIfAborted()
    const ws = pageSocket(target, port)
    if (ws && (await attach(socket(ws), target.url, script, bridge, version, signal))) return true
  }
  return false
}

const port = 9335
const linux = process.platform === 'linux'
const manualExit = `Save your work, fully exit ZCode manually (including the tray), then run start-advisor.${
  linux ? 'sh' : 'cmd'
} again.`
const service = 'Install or enable ZCode Advisor, open a local workspace and check that the Advisor MCP service is running. If multiple copies are active, select one with ZCODE_PLUGIN_DATA.'

type Runtime = {
  env: NodeJS.ProcessEnv
  programs: () => (string | undefined)[]
  trustedFile: (path: string) => boolean
  inspect: () => Promise<Snapshot>
  start: (file: string, args: string[], options: SpawnOptions) => Promise<void>
  bridge: () => Bridge
  connect: (port: number, bridge: Bridge) => Promise<boolean>
  wait: (ms: number) => Promise<void>
  now: () => number
  report: (text: string) => void
}

// Do not resolve executable names against PATH, the package directory or the working directory.
export function program(root: string | undefined, ...parts: string[]) {
  if (!root || !/^[a-z]:\\/i.test(root) || /[/:"<>|?*\x00-\x1f]/.test(root.slice(2))) return
  if (root.split('\\').some((part) => /[. ]$/.test(part))) return
  return win32.join(root, ...parts)
}

// Linux packages keep the Desktop under /opt and link the same binary into the system path.
const locations = ['/opt/ZCode/zcode', '/usr/bin/zcode', '/usr/sbin/zcode']
export function programs(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  fixed: string[] = locations,
): (string | undefined)[] {
  if (platform === 'win32')
    return [
      program(env.LOCALAPPDATA, 'Programs', 'ZCode', 'ZCode.exe'),
      program(env.ProgramFiles, 'ZCode', 'ZCode.exe'),
    ]
  if (platform !== 'linux') return []
  // Only a package manager's link is followed. The caller still trusts the resolved file itself.
  return [
    ...new Set(
      fixed.flatMap((file) => {
        try {
          return [realpathSync.native(file)]
        } catch {
          return []
        }
      }),
    ),
  ]
}

// Only Windows x64 and Linux x64 are supported packages.
export function platformGate(platform: NodeJS.Platform, arch: string) {
  if (platform === 'win32')
    return arch === 'x64' ? undefined : 'Use Windows x64 with x64 Node.js, or use the Advisor sidebar.'
  if (platform === 'linux')
    return arch === 'x64' ? undefined : 'Use Linux x64 with x64 Node.js, or use the Advisor sidebar.'
  return 'Use Windows x64 or Linux x64 with x64 Node.js, or use the Advisor sidebar.'
}

// Only Windows compares paths without regard to case.
function same(a: string, b: string) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function trustedPort(state: Snapshot, files: string[], ports: number[]) {
  return ports.find((candidate) => {
    const bound = state.listeners.filter((entry) => entry.port === candidate)
    if (bound.length !== 1 || bound[0]!.address !== '127.0.0.1') return false
    return state.desktop.some(({ pid, path }) =>
      pid > 0 && pid === bound[0]!.pid && !!path && files.some((file) => same(file, path)),
    )
  })
}

// The plugin's owner heartbeat is the only watcher. This launcher makes a bounded
// initial connection, including when reusing a Desktop that is still starting.
export async function launch(io: Runtime): Promise<string | undefined> {
  const { env } = io
  if (env.ZCODE_ADVISOR_COMPOSER === '0')
    return 'Composer is disabled. Remove ZCODE_ADVISOR_COMPOSER=0 for this launch or use the Advisor sidebar.'
  const files = io.programs().filter((file): file is string => !!file && io.trustedFile(file))
  if (!files.length)
    return linux
      ? 'Install ZCode Desktop in /opt/ZCode, or use the Advisor sidebar.'
      : 'Install ZCode Desktop in LocalAppData\\Programs\\ZCode or Program Files\\ZCode, or use the Advisor sidebar.'

  const ports = [port, 9333]
  const configured = env.ZCODEPRO_CDP_PORT
  if (configured !== undefined) {
    if (!/^\d{4,5}$/.test(configured) || +configured < 1024 || +configured > 65535)
      return 'ZCODEPRO_CDP_PORT must be a local port number (1024-65535). Unset it to use the defaults.'
    ports.unshift(+configured)
  }

  let started = false
  let first = true
  const debuggerMissing = `ZCode did not open the local debugger. ${manualExit} If debugging is disabled, use the Advisor sidebar.`
  let failure = debuggerMissing
  const deadline = io.now() + 45000
  do {
    let state: Snapshot
    try {
      state = await io.inspect()
    } catch {
      return linux
        ? 'Cannot verify ZCode processes and local TCP listeners. Check /proc access or use the Advisor sidebar.'
        : 'Cannot verify ZCode processes and local TCP listeners. Check PowerShell and Windows CIM access or use the Advisor sidebar.'
    }
    const target = trustedPort(state, files, started ? [port] : ports)
    if (target) {
      try {
        const bridge = io.bridge()
        failure = 'No compatible ZCode workspace responded. Open a local workspace, check that debugging is allowed, then retry or use the Advisor sidebar.'
        if (await io.connect(target, bridge).catch(() => false)) return
      } catch {
        failure = service
      }
    } else if (state.listeners.some((entry) => entry.port === port)) {
      return `Port ${port} is not exclusively bound to a trusted ZCode on 127.0.0.1. Check the port manually or use the Advisor sidebar.`
    } else if (first) {
      if (state.desktop.length) {
        const running = linux
          ? 'A ZCode binary is already running without a verified local debugger.'
          : 'ZCode is already running without a verified local debugger.'
        return `${running} ${manualExit}`
      }
      const childEnv = { ...env }
      // Windows environment keys are case-insensitive, even when the copied JS object is not.
      for (const name of Object.keys(childEnv))
        if (name.toUpperCase() === 'ZCODEPRO_CDP_PORT') delete childEnv[name]
      childEnv.ZCODEPRO_CDP_PORT = String(port)
      try {
        await io.start(files[0], ['--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${port}`], {
          cwd: dirname(files[0]), env: childEnv, shell: false, detached: true, stdio: 'ignore',
        })
      } catch {
        return 'Could not start ZCode Desktop. Check the installation and permissions or use the Advisor sidebar.'
      }
      started = true
    } else if (!started) {
      return `The existing ZCode debugger is no longer available. ${manualExit}`
    } else {
      failure = debuggerMissing
    }
    first = false
    io.report(
      failure === service
        ? 'Waiting for Advisor. Enable the plugin and open a local workspace.'
        : 'Waiting for a ZCode workspace...',
    )
    await io.wait(1500)
  } while (io.now() < deadline)
  return failure
}
