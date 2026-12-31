import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { connectWorkspace, launch, platformGate, programs, type Snapshot } from '../widget/launch.ts'
import { validInstall } from '../widget/procfs.ts'

type Runtime = Parameters<typeof launch>[0]
const linux = process.platform === 'linux'
const win32 = process.platform === 'win32'
const local = 'C:\\Users\\A & B!\\AppData\\Local'
const exe = local + '\\Programs\\ZCode\\ZCode.exe'
const bridge = { port: 43210, token: 'a'.repeat(64) }
const empty: Snapshot = { desktop: [], listeners: [] }
function running(port = 9335, path = exe): Snapshot {
  return {
    desktop: [{ pid: 42, path }],
    listeners: [{ pid: 42, address: '127.0.0.1', port }],
  }
}

function fixture(...states: Snapshot[]) {
  let now = 0
  const calls: Parameters<Runtime['start']>[] = []
  const messages: string[] = []
  const attempts: number[] = []
  const io: Runtime = {
    env: { LOCALAPPDATA: local, ProgramFiles: 'C:\\Program Files', Path: 'should not search here' },
    // The candidates follow a reassigned env, as the production launcher follows process.env.
    programs: () => programs('win32', io.env),
    trustedFile: (file) => file === exe,
    inspect: async () => states.length > 1 ? states.shift()! : states[0],
    async start(...args) { calls.push(args) },
    bridge: () => bridge,
    async connect(port) { attempts.push(port); return true },
    async wait(ms) { now += ms },
    now: () => now,
    report(text) { messages.push(text) },
  }
  return { io, calls, messages, attempts }
}

test('cold start uses an absolute executable, a child-only port and no shell; waits for service and stops after attachment', async () => {
  const { io, calls, messages, attempts } = fixture(empty, empty, running())
  io.env.ZCODEPRO_CDP_PORT = '9333'
  io.env.zcodepro_cdp_port = '9555'
  const before = { ...io.env }
  let ready = false
  io.bridge = () => {
    if (!ready) { ready = true; throw Error(bridge.token) }
    return bridge
  }
  io.connect = async (port) => {
    attempts.push(port)
    if (attempts.length === 1) throw Error(bridge.token)
    return true
  }
  assert.equal(await launch(io), undefined)
  assert.deepEqual(io.env, before)
  // The Windows scenario has a directory only on Windows.
  assert.deepEqual(calls, [[exe, ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=9335'], {
    cwd: win32 ? local + '\\Programs\\ZCode' : '.',
    env: { LOCALAPPDATA: local, ProgramFiles: 'C:\\Program Files', Path: before.Path, ZCODEPRO_CDP_PORT: '9335' },
    shell: false, detached: true, stdio: 'ignore',
  }]])
  assert.deepEqual(attempts, [9335, 9335])
  assert.ok(!messages.join(' ').includes(bridge.token))
})

test('reuse only a verified loopback owner, including Pro or an explicit port; never spawn a watcher', async () => {
  for (const port of [9333, 9335, 9511]) {
    // Only Windows paths are compared without regard to case.
    const { io, calls, attempts } = fixture(running(port, win32 ? exe.toUpperCase() : exe))
    if (port === 9511) io.env.ZCODEPRO_CDP_PORT = String(port)
    assert.equal(await launch(io), undefined)
    assert.deepEqual(attempts, [port])
    assert.deepEqual(calls, [])
  }
})

test('existing Desktop, unknown executable, unverified or exposed listener never cause a launch or connection', async () => {
  const { desktop, listeners } = running()
  for (const state of [
    { desktop, listeners: [] },
    { desktop: [], listeners },
    running(9335, 'C:\\Downloads\\ZCode.exe'),
    { desktop, listeners: [{ ...listeners[0], pid: 7 }] },
    { desktop, listeners: [{ ...listeners[0], address: '0.0.0.0' }] },
    { desktop, listeners: [...listeners, { ...listeners[0], address: '::' }] },
  ]) {
    const { io, calls, attempts } = fixture(state)
    assert.match((await launch(io))!, /manually/)
    assert.deepEqual([calls, attempts], [[], []])
  }
  const { io, calls } = fixture(running(), empty)
  io.connect = async () => false
  assert.match((await launch(io))!, /manually/)
  assert.deepEqual(calls, [], 'never restart a Desktop that exited while attaching')
})

test('invalid paths and ports, opt-out, inspection errors and spawn errors fail closed', async () => {
  for (const root of ['.', 'C:relative', 'C:\\here\\..\\there', '\\\\host\\share', 'C:\\dir" & bad']) {
    const { io, calls } = fixture(empty)
    io.env = { LOCALAPPDATA: root }
    io.trustedFile = () => true
    assert.match((await launch(io))!, /Install ZCode/)
    assert.deepEqual(calls, [])
  }
  for (const port of ['http://example.org', '9335/path', '80', '65536', '9333&exit']) {
    const { io, calls, attempts } = fixture(running())
    io.env.ZCODEPRO_CDP_PORT = port
    assert.match((await launch(io))!, /port number/)
    assert.deepEqual([calls, attempts], [[], []])
  }
  const { io, calls } = fixture(empty)
  io.env.ZCODE_ADVISOR_COMPOSER = '0'
  assert.match((await launch(io))!, /disabled/)
  delete io.env.ZCODE_ADVISOR_COMPOSER
  io.inspect = async () => { throw Error(bridge.token) }
  const failure = (await launch(io))!
  assert.equal(
    failure,
    linux
      ? 'Cannot verify ZCode processes and local TCP listeners. Check /proc access or use the Advisor sidebar.'
      : 'Cannot verify ZCode processes and local TCP listeners. Check PowerShell and Windows CIM access or use the Advisor sidebar.',
  )
  assert.deepEqual(calls, [])
  io.inspect = async () => empty
  io.start = async () => { throw Error(bridge.token) }
  const error = await launch(io)
  assert.match(error!, /Could not start/)
  assert.ok(!error!.includes(bridge.token))
})

test('timeouts distinguish a missing plugin, missing workspace and disabled debugger without retrying launch', async () => {
  const service = fixture(running())
  service.io.bridge = () => { throw Error(bridge.token) }
  const failure = await launch(service.io)
  assert.match(failure!, /enable.*MCP/)
  assert.ok(!failure!.includes(bridge.token))
  assert.deepEqual(service.attempts, [])
  assert.equal(service.io.now(), 45000)
  const workspace = fixture(running())
  workspace.io.connect = async () => false
  assert.match((await launch(workspace.io))!, /workspace/)
  const cold = fixture(empty)
  assert.match((await launch(cold.io))!, /exit ZCode manually/)
  assert.equal(cold.calls.length, 1)
})

test('loopback discovery refuses redirects and foreign sockets; existing widget requires a credential-free probe only', async () => {
  const url = 'file:///C:/Programs/ZCode/resources/app.asar/out/renderer/index.html'
  const ws = 'ws://127.0.0.1:9335/devtools/page/one'
  const target = { type: 'page', url, webSocketDebuggerUrl: ws }
  const sent: string[] = []
  const ok = await connectWorkspace(9335, bridge, 'script', async (input, init) => {
    assert.equal(input, 'http://127.0.0.1:9335/json/list')
    assert.equal(init?.redirect, 'error')
    assert.ok(init?.signal)
    return Response.json([
      { ...target, webSocketDebuggerUrl: ws.replace('127.0.0.1', 'example.org') },
      { ...target, url: 'https://example.org' },
      target,
    ])
  }, (address) => {
    assert.equal(address, ws)
    const socket = { send: (message: string) => sent.push(message), close() {} } as unknown as WebSocket
    queueMicrotask(() => {
      socket.onopen!(new Event('open'))
      const result = { result: { type: 'boolean', value: true } }
      socket.onmessage!(new MessageEvent('message', { data: JSON.stringify({ id: 1, result }) }))
    })
    return socket
  })
  assert.equal(ok, true)
  assert.equal(sent.length, 1)
  assert.ok(!sent[0].includes(bridge.token))
})

test('Windows double click handles spaces and metacharacters, missing Node and incomplete packages', {
  skip: process.platform !== 'win32',
}, (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'advisor test & !literal! '))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  copyFileSync(new URL('../widget/start-advisor.cmd', import.meta.url), join(cwd, 'start-advisor.cmd'))
  const root = process.env.SystemRoot!
  const run = (Path = dirname(process.execPath)) => spawnSync(join(root, 'System32', 'cmd.exe'), [
    '/d', '/v:on', '/c', 'start-advisor.cmd ignored',
  ], { cwd, env: { SystemRoot: root, Path }, encoding: 'utf8', input: '\r\n', timeout: 8000, windowsHide: true })
  assert.match(run().stdout, /Missing standalone/)
  // The only module reachable from this test's copy of the wrapper is this stub.
  writeFileSync(join(cwd, 'standalone.mjs'), 'console.log("isolated", process.argv.length)')
  const missing = run(join(cwd, 'absent'))
  assert.equal(missing.status, 1)
  assert.match(missing.stdout, /Node.js 22.16/)
  const success = run()
  assert.equal(success.status, 0, success.stderr + success.stdout)
  assert.match(success.stdout, /isolated 2/)
})

test('platform gate accepts x64 Windows and Linux and rejects other targets', () => {
  assert.equal(platformGate('win32', 'x64'), undefined)
  assert.equal(platformGate('win32', 'arm64'), 'Use Windows x64 with x64 Node.js, or use the Advisor sidebar.')
  assert.equal(platformGate('linux', 'x64'), undefined)
  assert.equal(platformGate('linux', 'arm64'), 'Use Linux x64 with x64 Node.js, or use the Advisor sidebar.')
  assert.equal(platformGate('darwin', 'x64'), 'Use Windows x64 or Linux x64 with x64 Node.js, or use the Advisor sidebar.')
})

test('Linux candidates follow a package link, drop duplicates and ignore anything missing', { skip: !linux }, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'advisor-link-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const real = join(root, 'opt', 'ZCode', 'zcode')
  mkdirSync(join(root, 'opt', 'ZCode'), { recursive: true })
  mkdirSync(join(root, 'bin'), { recursive: true })
  writeFileSync(real, '')
  symlinkSync(real, join(root, 'bin', 'zcode'))
  symlinkSync(join(root, 'absent'), join(root, 'broken'))
  const fixed = [join(root, 'bin', 'zcode'), real, join(root, 'broken'), join(root, 'bin', 'absent')]
  assert.deepEqual(programs('linux', { PATH: root }, fixed), [real])
  assert.deepEqual(programs('linux', {}, []), [])
  assert.deepEqual(programs('darwin', {}, fixed), [])
})

test('Linux launch reuses a verified debugger or starts the packaged Desktop; install paths are case-sensitive', {
  skip: !linux,
}, async () => {
  const exe = '/opt/ZCode/zcode'
  const trusted = (file: string) => file === exe
  const packaged = (port = 9335): Snapshot => ({
    desktop: [{ pid: 42, path: exe }],
    listeners: [{ pid: 42, address: '127.0.0.1', port }],
  })
  const pro = fixture(packaged(9333))
  pro.io.programs = () => [exe]
  pro.io.trustedFile = trusted
  assert.equal(await launch(pro.io), undefined)
  assert.deepEqual([pro.calls, pro.attempts], [[], [9333]])
  const cold = fixture(empty, empty, packaged())
  cold.io.programs = () => [exe]
  cold.io.trustedFile = trusted
  assert.equal(await launch(cold.io), undefined)
  assert.deepEqual(cold.calls, [[exe, ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=9335'], {
    cwd: '/opt/ZCode', env: { ...cold.io.env, ZCODEPRO_CDP_PORT: '9335' }, shell: false, detached: true, stdio: 'ignore',
  }]])
  // A differently cased path is another file: the running Desktop is left alone and named.
  const cased = fixture(packaged(9333))
  cased.io.programs = () => ['/opt/zcode/zcode']
  cased.io.trustedFile = () => true
  assert.match((await launch(cased.io))!, /^A ZCode binary is already running without a verified local debugger\..*start-advisor\.sh/)
  assert.deepEqual([cased.calls, cased.attempts], [[], []])
  const none = fixture(empty)
  none.io.programs = () => []
  assert.match((await launch(none.io))!, /Install ZCode Desktop in \/opt\/ZCode/)
  const blind = fixture(empty)
  blind.io.programs = () => [exe]
  blind.io.trustedFile = trusted
  blind.io.inspect = async () => { throw Error(bridge.token) }
  const failure = (await launch(blind.io))!
  assert.match(failure, /Check \/proc access/)
  assert.ok(!failure.includes(bridge.token))
})

test('Linux shell wrapper handles spaces and metacharacters, missing Node, old Node and incomplete packages', {
  skip: !linux,
}, (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'advisor test & !literal! '))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  // The copy keeps the executable bit and is started through its shebang, as by a double click.
  copyFileSync(new URL('../widget/start-advisor.sh', import.meta.url), join(cwd, 'start-advisor.sh'))
  const run = (Path: string) =>
    spawnSync(join(cwd, 'start-advisor.sh'), [], {
      cwd, env: { PATH: Path, HOME: cwd }, encoding: 'utf8', timeout: 8000,
    })
  assert.match(run(dirname(process.execPath)).stdout, /Missing standalone/)
  // The only module reachable from this test's copy of the wrapper is this stub.
  writeFileSync(join(cwd, 'standalone.mjs'), 'console.log("isolated", process.argv.length)')
  assert.match(run(cwd).stdout, /Node.js 22.16/)
  mkdirSync(join(cwd, 'old'))
  writeFileSync(join(cwd, 'old', 'node'), '#!/bin/sh\nexit 1\n')
  chmodSync(join(cwd, 'old', 'node'), 0o755)
  assert.match(run(join(cwd, 'old')).stdout, /Node.js 22.16/)
  const success = run(dirname(process.execPath))
  assert.equal(success.status, 0, success.stderr + success.stdout)
  assert.match(success.stdout, /isolated 2/)
  // Found through PATH under its bare name from another folder: the wrapper locates itself.
  mkdirSync(join(cwd, 'elsewhere'))
  const bare = spawnSync('start-advisor.sh', [], {
    cwd: join(cwd, 'elsewhere'),
    env: { PATH: cwd + delimiter + dirname(process.execPath), HOME: cwd },
    encoding: 'utf8',
    timeout: 8000,
  })
  assert.equal(bare.status, 0, bare.stderr + bare.stdout)
  assert.match(bare.stdout, /isolated 2/)
  // Started as `sh start-advisor.sh` inside its own folder while absent from PATH.
  const inner = spawnSync('sh', ['start-advisor.sh'], {
    cwd,
    env: { PATH: `/bin${delimiter}${dirname(process.execPath)}`, HOME: cwd },
    encoding: 'utf8',
    timeout: 8000,
  })
  assert.equal(inner.status, 0, inner.stderr + inner.stdout)
  assert.match(inner.stdout, /isolated 2/)
  // A same-named copy earlier on PATH must not hijack `sh start-advisor.sh` from this folder.
  const other = join(cwd, 'other')
  mkdirSync(other)
  copyFileSync(new URL('../widget/start-advisor.sh', import.meta.url), join(other, 'start-advisor.sh'))
  writeFileSync(join(other, 'standalone.mjs'), 'console.log("wrong copy", process.argv.length)')
  const shadowed = spawnSync('/bin/sh', ['start-advisor.sh'], {
    cwd,
    env: { PATH: other + delimiter + dirname(process.execPath), HOME: cwd },
    encoding: 'utf8',
    timeout: 8000,
  })
  assert.equal(shadowed.status, 0, shadowed.stderr + shadowed.stdout)
  assert.match(shadowed.stdout, /isolated 2/)
  assert.doesNotMatch(shadowed.stdout, /wrong copy/)
  // Invoking through a symlink resolves the real package directory next to standalone.mjs.
  const linkDir = join(cwd, 'links')
  mkdirSync(linkDir)
  const linkPath = join(linkDir, 'start-advisor')
  symlinkSync(join(cwd, 'start-advisor.sh'), linkPath)
  const viaLink = spawnSync(linkPath, [], {
    cwd: linkDir,
    env: { PATH: `/bin${delimiter}${dirname(process.execPath)}`, HOME: cwd },
    encoding: 'utf8',
    timeout: 8000,
  })
  assert.equal(viaLink.status, 0, viaLink.stderr + viaLink.stdout)
  assert.match(viaLink.stdout, /isolated 2/)
})

test('standalone install check requires resources/app.asar next to the resolved executable', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'advisor-install-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const bareDir = join(root, 'bare')
  mkdirSync(bareDir)
  const bareExe = join(bareDir, 'zcode')
  writeFileSync(bareExe, '')
  assert.equal(validInstall(bareExe), false)
  const realDir = join(root, 'real')
  mkdirSync(join(realDir, 'resources'), { recursive: true })
  const realExe = join(realDir, 'zcode')
  writeFileSync(realExe, '')
  writeFileSync(join(realDir, 'resources', 'app.asar'), '')
  assert.equal(validInstall(realExe), true)
})
