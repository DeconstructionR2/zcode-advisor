import { execFile, spawn } from 'node:child_process'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { connectWorkspace, launch, platformGate, program, programs, type Snapshot } from './launch.ts'
import { descriptor } from './loader.ts'
import { snapshot, validInstall } from './procfs.ts'

const windows = process.platform === 'win32'

function trustedFile(path: string) {
  try {
    const real = realpathSync.native(path)
    return lstatSync(path).isFile() && (windows ? real.toLowerCase() === path.toLowerCase() : real === path)
  } catch {
    return false
  }
}

function trustedInstall(path: string) {
  return trustedFile(path) && validInstall(path)
}
// interpolated into PowerShell. A listener's self-reported CDP metadata is not proof of ownership.
const inventory = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$ports = @(9335, 9333, [int]$env:ZCODEPRO_CDP_PORT)
$desktop = @(Get-CimInstance -ClassName Win32_Process -Filter "Name = 'ZCode.exe'" -Property ProcessId,ExecutablePath |
  ForEach-Object { @{pid = $_.ProcessId; path = $_.ExecutablePath} })
$listeners = @(Get-CimInstance -Namespace root/StandardCimv2 -ClassName MSFT_NetTCPConnection -Filter 'State = 2' |
  Where-Object { $_.LocalPort -in $ports } |
  ForEach-Object { @{pid = $_.OwningProcess; address = $_.LocalAddress; port = $_.LocalPort} })
@{desktop = $desktop; listeners = $listeners} | ConvertTo-Json -Compress -Depth 4
`

async function inspect(): Promise<Snapshot> {
  if (!windows) {
    const ports = [9335, 9333]
    const configured = Number(process.env.ZCODEPRO_CDP_PORT)
    if (Number.isInteger(configured)) ports.push(configured)
    return snapshot(ports)
  }
  const shell = [
    program(process.env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe'),
    // Windows also ships the CIM cmdlets with its inbox Windows PowerShell.
    program(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  ].find((file) => file && trustedFile(file))
  if (!shell) throw Error('Missing PowerShell')
  const { stdout } = await promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command', inventory], {
    cwd: dirname(shell), shell: false, windowsHide: true, timeout: 8000,
  })
  const state = JSON.parse(stdout)
  if (!Array.isArray(state.desktop) || !Array.isArray(state.listeners)) throw Error('Missing inventory')
  return state
}

async function main() {
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (major < 22 || (major === 22 && minor < 16)) return 'Install Node.js 22.16 or newer and restart this launcher.'
  const unsupported = platformGate(process.platform, process.arch)
  if (unsupported) return unsupported
  let script: string
  try {
    script = readFileSync(new URL('./extension.js', import.meta.url), 'utf8')
    if (!script.trim()) throw Error('Empty extension')
  } catch {
    return 'Missing extension.js. Restore the complete Advisor package and try again.'
  }
  let previous = ''
  return launch({
    env: process.env,
    programs: () => programs(process.platform, process.env),
    trustedFile: trustedInstall,
    inspect,
    start(file, args, options) {
      return new Promise<void>((resolve, reject) => {
        const child = spawn(file, args, options)
        child.once('error', reject)
        child.once('spawn', () => {
          child.unref()
          resolve()
        })
      })
    },
    bridge: () => descriptor(homedir(), process.env.ZCODE_PLUGIN_DATA),
    connect: (port, bridge) => connectWorkspace(port, bridge, script, fetch, (url) => new WebSocket(url)),
    wait: sleep,
    now: Date.now,
    report(text) {
      if (text !== previous) console.log(text)
      previous = text
    },
  })
}

const failure = await main().catch(() => 'Unable to verify the local Desktop. Check the Advisor installation or use the sidebar.')
if (failure) {
  console.error(`Advisor: ${failure}`)
  process.exitCode = 1
} else console.log('Advisor attached. You can close this window.')
