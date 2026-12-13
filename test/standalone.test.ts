import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { connectWorkspace, launch, type Snapshot } from '../widget/launch.ts'

type Runtime = Parameters<typeof launch>[0]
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
  assert.deepEqual(calls, [[exe, ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=9335'], {
    cwd: local + '\\Programs\\ZCode',
    env: { LOCALAPPDATA: local, ProgramFiles: 'C:\\Program Files', Path: before.Path, ZCODEPRO_CDP_PORT: '9335' },
    shell: false, detached: true, stdio: 'ignore',
  }]])
  assert.deepEqual(attempts, [9335, 9335])
  assert.ok(!messages.join(' ').includes(bridge.token))
})

test('reuse only a verified loopback owner, including Pro or an explicit port; never spawn a watcher', async () => {
  for (const port of [9333, 9335, 9511]) {
    const { io, calls, attempts } = fixture(running(port, exe.toUpperCase()))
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
  assert.match((await launch(io))!, /PowerShell/)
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
