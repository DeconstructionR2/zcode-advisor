import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID, publicEncrypt, createPublicKey } from 'node:crypto'
import { once } from 'node:events'
import { createServer, request as httpRequest, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import { Store } from '../src/core/state-ledger.ts'
import { bridge } from '../src/mcp/bridge.ts'
import { secrets } from '../src/core/config.ts'
import { observe, owner, selector } from '../widget/anchors.ts'
import { attach, composerLoader, connector, descriptor, pageSocket, renderer } from '../widget/loader.ts'
import type { Engine } from '../src/core/consultation.ts'

test('actual loopback: bearer required for SSE and API, encrypted app credential never returned, event delivered, teardown', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bridge-'))
  const store = new Store(root, join(root, 'isolated'))
  const shutdown = new AbortController()
  t.after(() => {
    shutdown.abort()
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  const engine: Engine = { store }
  const port = await bridge(engine, shutdown.signal)
  const base = `http://127.0.0.1:${port}`
  const { token } = store.read('bridge.json', { token: '' })
  assert.equal(token.length, 64)
  if (process.platform !== 'win32') assert.equal(statSync(store.file('bridge.json')).mode & 0o777, 0o600)
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, Origin: 'null' }
  for (const path of ['/call', '/events']) {
    assert.equal((await fetch(base + path)).status, 401)
    assert.equal(
      (await fetch(base + path, { headers: { Authorization: 'Bearer ' + randomUUID() } })).status,
      401,
    )
    assert.equal(
      (await fetch(base + path, { headers: { ...headers, Origin: 'https://example.org' } })).status,
      403,
    )
  }
  // Only the exact loopback authority passes. fetch refuses to send a foreign
  // Host, so ask http directly; a DNS-rebinding name must fail before any credential is read.
  const forged = (host: string) =>
    new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest(
        { host: '127.0.0.1', port, path: '/call', method: 'POST', headers: { host } },
        (res) => {
          res.resume()
          resolve(res.statusCode)
        },
      )
      req.on('error', reject)
      req.end()
    })
  for (const host of ['evil.example', `localhost:${port}`, `127.0.0.1:${port + 1}`])
    assert.equal(await forged(host), 403, host)
  // The exact authority is not mistaken for a foreign one: it fails later, on the missing token.
  assert.equal(await forged(`127.0.0.1:${port}`), 401)
  const call = async (action: string, args = {}) =>
    fetch(base + '/call', { method: 'POST', headers, body: JSON.stringify({ action, args, id: 'draft' }) })
  const response = await call('state')
  assert.equal(response.headers.get('access-control-allow-origin'), 'null')
  const state = await response.json()
  assert.equal(state.selection.mode, 'off')
  const provider = {
    id: 'test',
    name: 'Test',
    baseURL: 'https://example.org/v1',
    protocol: 'chat',
    models: [{ id: 'x', efforts: ['high'], contextWindow: 32000, supportsImages: false }],
  }
  const secret = randomUUID()
  assert.equal((await call('save', { provider, credential: secret })).status, 400)
  const sealed = publicEncrypt(
    { key: createPublicKey({ key: state.publicKey, format: 'jwk' }), oaepHash: 'sha256' },
    Buffer.from(secret),
  ).toString('base64')
  const save = await call('save', { provider, sealed })
  assert.equal(save.status, 200)
  assert.ok(!(await save.text()).includes(secret))
  assert.ok(secrets(store).test === secret)
  assert.equal((await call('select', { reviewEverySteps: 31 })).status, 400)
  const events = await fetch(base + '/events', { headers, signal: AbortSignal.timeout(5000) })
  const stream = events.body!.getReader()
  await stream.read()
  engine.notify!('a', 'consultation_started')
  const text = new TextDecoder().decode((await stream.read()).value)
  assert.match(text, /event: consultation_started\ndata: {"sessionId":"a"}/)
  await stream.cancel()
  shutdown.abort()
  assert.equal(existsSync(store.file('bridge.json')), false)
})

test('Store tightens an existing 0777 data directory and overly permissive files on POSIX', {
  skip: process.platform === 'win32',
}, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'store-perms-'))
  const stores: Store[] = []
  t.after(() => {
    for (const store of stores) store.close()
    rmSync(root, { recursive: true, force: true })
  })
  const mode = (path: string) => statSync(path).mode & 0o777
  const dir = join(root, 'data')
  mkdirSync(dir, { recursive: true })
  chmodSync(dir, 0o777)
  const files = ['secrets.json', 'config.json', 'bridge.json', 'state.sqlite']
  for (const name of files) writeFileSync(join(dir, name), name === 'state.sqlite' ? '' : '{}')
  for (const name of files) chmodSync(join(dir, name), 0o777)
  const nested = join(dir, 'nested')
  mkdirSync(nested)
  chmodSync(nested, 0o777)
  stores.push(new Store(dir, join(root, 'home')))
  assert.equal(mode(dir), 0o700)
  for (const name of files) assert.equal(mode(join(dir, name)), 0o600, name)
  for (const name of ['state.sqlite-wal', 'state.sqlite-shm']) {
    if (existsSync(join(dir, name))) assert.equal(mode(join(dir, name)), 0o600, name)
  }
  assert.equal(mode(nested), 0o777, 'nested directories are not recursively changed')
  // A fresh Store pre-creates the database 0600 instead of relying on SQLite's defaults.
  const fresh = join(root, 'fresh')
  stores.push(new Store(fresh, join(root, 'home')))
  assert.equal(mode(fresh), 0o700)
  assert.equal(mode(join(fresh, 'state.sqlite')), 0o600)
  for (const name of ['state.sqlite-wal', 'state.sqlite-shm']) {
    if (existsSync(join(fresh, name))) assert.equal(mode(join(fresh, name)), 0o600, name)
  }
})

test('MutationObserver anchors immediately left, preserves split IDs, rebinds draft and removes stale mounts', async () => {
  const dom = new JSDOM('<main></main>')
  const d = dom.window.document
  const dispose = observe(d, (_, id) => {
    const host = d.createElement('span')
    host.dataset.owner = id
    return { host, dispose() {} }
  })
  const wait = () => new Promise((resolve) => setImmediate(resolve))
  d.querySelector('main')!.innerHTML = ['draft', 'other']
    .map(
      (id) => `<div data-session-id="${id}"><button data-testid="chat-model-select-trigger"></button></div>`,
    )
    .join('')
  await wait()
  const triggers = [...d.querySelectorAll(selector)]
  assert.deepEqual(triggers.map(owner), ['draft', 'other'])
  const ids = () => triggers.map((t) => t.previousElementSibling?.getAttribute('data-owner'))
  assert.deepEqual(ids(), ['draft', 'other'])
  triggers[0].parentElement!.dataset.sessionId = 'created'
  triggers[1].previousElementSibling!.remove()
  await wait()
  assert.deepEqual(ids(), ['created', 'other'])
  assert.equal(d.querySelectorAll('span').length, 2)
  triggers[0].remove()
  await wait()
  assert.equal(d.querySelectorAll('span').length, 1)
  dispose()
  assert.equal(d.querySelectorAll('span').length, 0)
  dom.window.close()
})
test('loaders refuse unrelated tabs, update windows, non-loopback or wrong debugger port', () => {
  const target = {
    type: 'page',
    url: 'file:///C:/Programs/ZCode/resources/app.asar/out/renderer/index.html?workspace=1',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/123',
  }
  assert.equal(pageSocket(target, 9333), target.webSocketDebuggerUrl)
  for (const patch of [
    { type: 'worker' },
    { url: 'https://example.org' },
    { url: target.url + '&windowKind=update-status' },
    { webSocketDebuggerUrl: 'ws://example.org/devtools/page/123' },
  ])
    assert.equal(pageSocket({ ...target, ...patch }, 9333), undefined)
  assert.equal(pageSocket(target, 9229), undefined)
})

const custom = 'file:///D:/Tools/My%20Editor/resources/app.asar/out/renderer/index.html'
const mac = 'file:///Applications/ZCode.app/Contents/Resources/app.asar/out/renderer/index.html'
const linux = 'file:///opt/ZCode/resources/app.asar/out/renderer/index.html'

test('production renderer candidates allow macOS bundles, arbitrary Linux and Windows installs, only main windows', () => {
  for (const url of [
    mac,
    mac.replace('/Applications/', '/Users/test/My%20Apps/') + '?locale=zh&windowKind=main',
    linux + '?restoreSession=true&supportsSettings=true&zcodeLaunchMarks=%7B%7D',
    linux.replace('/opt/ZCode', '/opt/zcode-4.2.1'),
    linux.replace('/opt/ZCode', '/home/user/apps/zcode-desktop'),
    custom,
    custom.replace('Tools/My%20Editor', 'ZCode%20Insiders') + '?initialWorkspacePath=D%3A%5Ctest',
    custom.replace('Tools/My%20Editor', '%E7%BC%96%E8%BE%91%E5%99%A8') + '?windowKind=main',
  ])
    assert.equal(renderer(url), true, url)
  for (const url of [
    'not a URL',
    mac.replace('ZCode.app', 'Other.app'),
    mac.replace('/Contents', ''),
    'file:///resources/app.asar/out/renderer/index.html',
    custom.replace('file:///', 'file://server/'),
    custom.replace('file:///', 'https://example.org/'),
    custom.replace('My%20Editor', 'bad%2Fpath'),
    custom.replace('app.asar', 'app.asar.unpacked'),
    custom.replace('index.html', 'login.html'),
    custom + '.bak',
    custom + '?windowKind=update-status',
    custom + '?windowKind=other',
    mac + '?windowKind=',
    mac + '?windowKind=main&windowKind=update-status',
  ])
    assert.equal(renderer(url), false, url)
})

const credentials = { port: 49876, token: 'b'.repeat(64) }
const live = { ...credentials, pid: process.pid }

// Exercise both messages in memory; no browser, debugger or real extension script.
function handshake() {
  const sent: string[] = []
  const ws = { send: (message: string) => sent.push(message), close() {} } as unknown as WebSocket
  const script = 'const AdvisorExtension = { install: window.install };'
  const done = attach(ws, custom, script, credentials, 'test-version')
  ws.onopen!(new Event('open'))
  assert.equal(sent.length, 1)
  assert.ok(!sent[0].includes(credentials.token) && !sent[0].includes(script))
  const probe = JSON.parse(sent[0])
  assert.equal(probe.method, 'Runtime.evaluate')
  const evaluate = new Function('window', 'location', `return (${probe.params.expression})`)
  function reply(id: number, result: object) {
    ws.onmessage!(new MessageEvent('message', { data: JSON.stringify({ id, result }) }))
  }
  return { sent, evaluate, reply, done }
}

const preload = { bindRemoteWorkspaceSessionContext() {}, loadMcpFromUserDirectory() {} }

test('a generic Electron page, navigation or exception cannot receive bridge credentials', async () => {
  const { sent, evaluate, reply, done } = handshake()
  for (const zcode of [
    undefined,
    {},
    { loadMcpFromUserDirectory() {} },
    { bindRemoteWorkspaceSessionContext() {} },
  ])
    assert.equal(evaluate({ zcode, title: 'ZCode' }, { href: custom }), false)
  assert.equal(evaluate({ zcode: preload }, { href: mac }), false)
  reply(1, { result: { type: 'boolean', value: false } })
  assert.equal(await done, false)
  assert.equal(sent.length, 1)
  const exception = handshake()
  exception.reply(1, { exceptionDetails: {}, result: { type: 'object', objectId: 'exception' } })
  assert.equal(await exception.done, false)
  assert.equal(exception.sent.length, 1)
})

test('an installed Composer needs only a probe until its page reloads or its bridge rotates', async () => {
  const { sent, evaluate, reply, done } = handshake()
  const key = Symbol.for('zcode-advisor.installed')
  const window = { zcode: preload, [key]: { version: 'test-version' } }
  assert.equal(evaluate(window, { href: custom }), true)
  reply(1, { result: { type: 'boolean', value: true } })
  assert.equal(await done, true)
  assert.equal(sent.length, 1)
  assert.equal(evaluate({ zcode: preload }, { href: custom }), preload)
  window[key].version = 'previous-bridge'
  assert.equal(evaluate(window, { href: custom }), preload)
})

test('shutdown cancels an in-flight Composer probe before credentials are sent', async () => {
  const shutdown = new AbortController()
  const sent: string[] = []
  const ws = { send: (message: string) => sent.push(message), close() {} } as unknown as WebSocket
  const done = attach(ws, custom, '', credentials, 'test-version', shutdown.signal)
  ws.onopen!(new Event('open'))
  shutdown.abort()
  assert.equal(await done, false)
  assert.equal(sent.length, 1)
  assert.ok(!sent[0].includes(credentials.token))
})

test('verified ZCode preload receives credentials only on the same object and URL', async () => {
  const { sent, evaluate, reply, done } = handshake()
  const installed: unknown[] = []
  const window = { zcode: preload, install: (...args: unknown[]) => installed.push(args) }
  const location = { href: custom }
  assert.equal(evaluate(window, location), preload)
  reply(1, { result: { type: 'object', objectId: 'preload-1' } })
  assert.equal(sent.length, 2)
  const { method, params } = JSON.parse(sent[1])
  assert.equal(method, 'Runtime.callFunctionOn')
  assert.equal(params.objectId, 'preload-1')
  const install = new Function('window', 'location', `return (${params.functionDeclaration})`)(
    window,
    location,
  )
  const args = params.arguments.map((arg: { value: unknown }) => arg.value)
  assert.equal(install.call({}, ...args), false)
  location.href = mac
  assert.equal(install.call(preload, ...args), false)
  assert.deepEqual(installed, [])
  location.href = custom
  const value = install.call(preload, ...args)
  reply(2, { result: { type: 'boolean', value } })
  assert.equal(await done, true)
  assert.deepEqual(installed, [[credentials, 'test-version']])
})

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'advisor-discovery-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  mkdirSync(home)
  const data = join(home, '.zcode', 'cli', 'plugins', 'data')
  function write(dir: string, value: unknown = live) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'bridge.json'), typeof value === 'string' ? value : JSON.stringify(value))
    return dir
  }
  return { root, home, data, write }
}

test('discovery ignores missing, malformed, stale and unrelated entries, then selects the sole live PID', (t) => {
  const { home, data, write } = fixture(t)
  assert.throws(() => descriptor(home))
  mkdirSync(join(data, 'zcode-advisor@empty'), { recursive: true })
  mkdirSync(join(data, 'zcode-advisor@directory', 'bridge.json'), { recursive: true })
  for (const name of ['other@store', 'zcode-advisor@', 'zcode-advisor@nested/other', 'zcode-advisor@a@b'])
    write(join(data, name))
  const invalid = [
    '{',
    null,
    credentials,
    { ...live, token: 'g'.repeat(64) },
    { ...live, token: 'a'.repeat(63) },
    ...[1023, 65536, 1024.5, '1234'].map((port) => ({ ...live, port })),
    ...[0, -1, 1.25, String(process.pid), 0x80000000].map((pid) => ({ ...live, pid })),
  ]
  invalid.forEach((value, i) => write(join(data, `zcode-advisor@invalid-${i}`), value))
  const stale = write(join(data, 'zcode-advisor@dev-zcode-advisor'), { ...live, pid: 0x7fffffff })
  assert.throws(() => descriptor(home), /valid live/)
  write(join(data, 'zcode-advisor@market.place_1'))
  assert.deepEqual(descriptor(home), credentials)
  assert.throws(() => descriptor(home, stale), /ZCODE_PLUGIN_DATA/)
})

test('ambiguous live bridges signal the override; explicit data never falls back or escapes home', (t) => {
  const { root, home, data, write } = fixture(t)
  write(join(data, 'zcode-advisor@dev-zcode-advisor'))
  const second = write(join(data, 'zcode-advisor@official'), { ...live, port: 12345 })
  assert.throws(() => descriptor(home), /Multiple live .*ZCODE_PLUGIN_DATA/)
  assert.deepEqual(descriptor(home, second), { ...credentials, port: 12345 })
  assert.deepEqual(descriptor(home, write(join(home, 'custom'))), credentials)
  const outside = write(join(root, 'outside'))
  for (const path of ['', 'custom', home, outside, join(home, 'missing'), write(join(home, 'broken'), '{')])
    assert.throws(() => descriptor(home, path))
})

test('discovery and explicit paths reject linked directories, including ancestors inside home', (t) => {
  const { home, data, write } = fixture(t)
  const dir = write(join(home, 'actual', 'bridge'))
  mkdirSync(data, { recursive: true })
  const link = join(data, 'zcode-advisor@linked')
  symlinkSync(dir, link, 'junction')
  assert.throws(() => descriptor(home), /valid live/)
  assert.throws(() => descriptor(home, link))
  symlinkSync(join(home, 'actual'), join(home, 'alias'), 'junction')
  assert.throws(() => descriptor(home, join(home, 'alias', 'bridge')))
  const other = fixture(t)
  other.write(join(other.home, 'config', 'cli', 'plugins', 'data', 'zcode-advisor@market'))
  symlinkSync(join(other.home, 'config'), join(other.home, '.zcode'), 'junction')
  assert.throws(() => descriptor(other.home), /non-linked/)
})

test('bridge descriptors with a second filesystem link are rejected', (t) => {
  const { home, data, write } = fixture(t)
  const dir = write(join(data, 'zcode-advisor@market'))
  linkSync(join(dir, 'bridge.json'), join(home, 'copy.json'))
  assert.throws(() => descriptor(home), /valid live/)
  assert.throws(() => descriptor(home, dir), /ZCODE_PLUGIN_DATA/)
})

test('a symlinked bridge.json is never a candidate', (t) => {
  const { home, data, write } = fixture(t)
  const dir = join(data, 'zcode-advisor@linked')
  mkdirSync(dir, { recursive: true })
  const source = write(join(home, 'actual'))
  try {
    symlinkSync(join(source, 'bridge.json'), join(dir, 'bridge.json'), 'file')
  } catch (error) {
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM')
      return t.skip('Windows file symlinks require Developer Mode or extra privileges')
    throw error
  }
  assert.throws(() => descriptor(home), /valid live/)
  assert.throws(() => descriptor(home, dir), /ZCODE_PLUGIN_DATA/)
})

type FakeSocketState = { buffer: Buffer; messages: string[] }

function readClientFrames(state: FakeSocketState, chunk: Buffer) {
  state.buffer = Buffer.concat([state.buffer, chunk])
  const messages: string[] = []
  let closed = false
  for (;;) {
    const buffer = state.buffer
    if (buffer.length < 2) break
    const opcode = buffer[0]! & 0x0f
    const masked = (buffer[1]! & 0x80) !== 0
    let length = buffer[1]! & 0x7f
    let offset = 2
    if (length === 126) {
      if (buffer.length < 4) break
      length = buffer.readUInt16BE(2)
      offset = 4
    } else if (length === 127) {
      if (buffer.length < 10) break
      length = Number(buffer.readBigUInt64BE(2))
      offset = 10
    }
    const maskOffset = offset
    if (masked) offset += 4
    if (buffer.length < offset + length) break
    const payload = Buffer.from(buffer.subarray(offset, offset + length))
    if (masked) {
      const mask = buffer.subarray(maskOffset, maskOffset + 4)
      for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i % 4]!
    }
    state.buffer = buffer.subarray(offset + length)
    if (opcode === 1) messages.push(payload.toString('utf8'))
    if (opcode === 8) closed = true
  }
  return { messages, closed }
}

function serverFrame(text: string) {
  const payload = Buffer.from(text)
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload])
  const header = Buffer.alloc(4)
  header[0] = 0x81
  header[1] = 126
  header.writeUInt16BE(payload.length, 2)
  return Buffer.concat([header, payload])
}

async function fakeCdp(t: TestContext) {
  const sockets = new Set<Duplex>()
  const connections: FakeSocketState[] = []
  let port = 0
  const server = createServer((req, res) => {
    if (req.url === '/json/list') {
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify([
          {
            type: 'page',
            url: 'file:///C:/ZCode/resources/app.asar/out/renderer/index.html',
            webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/fake`,
          },
        ]),
      )
      return
    }
    res.statusCode = 404
    res.end()
  })
  server.on('upgrade', (req, socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    const state: FakeSocketState = { buffer: Buffer.alloc(0), messages: [] }
    connections.push(state)
    const key = req.headers['sec-websocket-key']
    const accept = createHash('sha1')
      .update(String(key) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64')
    socket.on('data', (chunk: Buffer) => {
      const parsed = readClientFrames(state, Buffer.from(chunk))
      for (const message of parsed.messages) {
        state.messages.push(message)
        let response: string
        try {
          const request = JSON.parse(message) as { id?: number; method?: string }
          if (request.method === 'Runtime.evaluate')
            response = JSON.stringify({ id: request.id, result: { result: { type: 'object', objectId: 'preload-1' } } })
          else if (request.method === 'Runtime.callFunctionOn')
            response = JSON.stringify({ id: request.id, result: { result: { type: 'boolean', value: true } } })
          else response = JSON.stringify({ id: request.id, error: { message: 'Unsupported' } })
        } catch {
          response = JSON.stringify({ id: 0, error: { message: 'Invalid' } })
        }
        socket.write(serverFrame(response))
      }
      if (parsed.closed) {
        socket.write(Buffer.from([0x88, 0x00]))
        socket.end()
      }
    })
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  port = address.port
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  return { port, connections }
}

test('CDP attachment verifies listener ownership before sending bridge credentials and caches it', async (t) => {
  const server = await fakeCdp(t)
  const bridge = { port: 49876, token: 'b'.repeat(64) }
  const shutdown = new AbortController()
  const blocked = connector(server.port, async () => false)
  assert.equal(await blocked(bridge, shutdown.signal), 0)
  assert.equal(server.connections.length, 0)
  const defaultBlocked = connector(server.port)
  assert.equal(await defaultBlocked(bridge, shutdown.signal), 0)
  assert.equal(server.connections.length, 0)

  const previous = process.env.ZCODEPRO_CDP_PORT
  process.env.ZCODEPRO_CDP_PORT = String(server.port)
  try {
    let loaderChecks = 0
    const load = composerLoader(shutdown.signal, async () => {
      loaderChecks++
      return false
    })
    await load(bridge)
    assert.equal(loaderChecks, 1)
    assert.equal(server.connections.length, 0)
  } finally {
    if (previous === undefined) delete process.env.ZCODEPRO_CDP_PORT
    else process.env.ZCODEPRO_CDP_PORT = previous
  }

  let verifiedCalls = 0
  const verified = connector(server.port, async () => {
    verifiedCalls++
    return true
  })
  assert.equal(await verified(bridge, shutdown.signal), 1)
  assert.equal(await verified(bridge, shutdown.signal), 1)
  assert.equal(verifiedCalls, 1)
  assert.equal(server.connections.length, 2)
  for (const connection of server.connections) {
    assert.ok(connection.messages.some((message) => message.includes('Runtime.evaluate')))
    assert.ok(
      connection.messages.some(
        (message) => message.includes('Runtime.callFunctionOn') && message.includes(bridge.token),
      ),
    )
  }
})

test('a refused listener is remembered across heartbeats and inspected again after a short window', async (t) => {
  const server = await fakeCdp(t)
  const bridge = { port: 49876, token: 'b'.repeat(64) }
  const shutdown = new AbortController()
  t.mock.timers.enable({ apis: ['Date'] })
  let checks = 0
  const connect = connector(server.port, async () => {
    checks++
    return false
  })
  assert.equal(await connect(bridge, shutdown.signal), 0)
  assert.equal(checks, 1)
  // Fourteen seconds of heartbeats cost no further inspection.
  for (let beat = 0; beat < 7; beat++) {
    t.mock.timers.tick(2000)
    assert.equal(await connect(bridge, shutdown.signal), 0)
  }
  assert.equal(checks, 1)
  // Sixteen seconds later the listener gets another chance.
  t.mock.timers.tick(2000)
  assert.equal(await connect(bridge, shutdown.signal), 0)
  assert.equal(checks, 2)

  const previous = process.env.ZCODEPRO_CDP_PORT
  process.env.ZCODEPRO_CDP_PORT = String(server.port)
  try {
    let loaderChecks = 0
    const load = composerLoader(shutdown.signal, async () => {
      loaderChecks++
      return false
    })
    for (let beat = 0; beat < 6; beat++) {
      t.mock.timers.tick(2000)
      await load(bridge)
    }
    assert.equal(loaderChecks, 1)
    for (let beat = 0; beat < 6; beat++) {
      t.mock.timers.tick(2000)
      await load(bridge)
    }
    assert.equal(loaderChecks, 2)
  } finally {
    if (previous === undefined) delete process.env.ZCODEPRO_CDP_PORT
    else process.env.ZCODEPRO_CDP_PORT = previous
  }
  // No verdict ever opened a socket, so nothing could carry the token.
  assert.equal(server.connections.length, 0)
})

test('the bridge publishes a port bound to IPv4 loopback', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bridge-'))
  const store = new Store(root, join(root, 'isolated'))
  const shutdown = new AbortController()
  t.after(() => {
    shutdown.abort()
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  const address = t.mock.method(Server.prototype, 'address')
  const port = await bridge({ store }, shutdown.signal)
  assert.deepEqual(address.mock.calls.at(-1)?.result, { address: '127.0.0.1', family: 'IPv4', port })
  assert.equal(store.read('bridge.json', { port: 0 }).port, port)
})

test('loopback bridge caps JSON bodies at 512 KiB and concurrent event streams at 32', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bridge-limits-'))
  const store = new Store(root, join(root, 'isolated'))
  const shutdown = new AbortController()
  t.after(() => {
    shutdown.abort()
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  const port = await bridge({ store }, shutdown.signal)
  const base = `http://127.0.0.1:${port}`
  const { token } = store.read('bridge.json', { token: '' })
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }
  const call = async (size: number) => {
    const body = JSON.stringify({ id: 'draft', action: 'state' }).padEnd(size)
    const res = await fetch(base + '/call', { method: 'POST', headers, body, signal: AbortSignal.timeout(5000) })
    await res.text()
    return res.status
  }
  assert.equal(await call(512 * 1024), 200)
  assert.equal(await call(512 * 1024 + 1), 413)

  const streams: Response[] = []
  try {
    for (let i = 0; i <= 32; i++) {
      const res = await fetch(base + '/events', { headers, signal: AbortSignal.timeout(10000) })
      streams.push(res)
      assert.equal(res.status, i < 32 ? 200 : 429, `stream ${i + 1}`)
    }
  } finally {
    await Promise.all(streams.map((res) => res.body?.cancel()))
  }
})

async function isolatedBridge(t: TestContext, onOwner?: () => void) {
  const root = mkdtempSync(join(tmpdir(), 'advisor-owner-'))
  const store = new Store(root, join(root, 'isolated'))
  const shutdown = new AbortController()
  t.after(() => {
    shutdown.abort()
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  const port = await bridge({ store }, shutdown.signal, onOwner)
  return { store, shutdown, port }
}

test('bridge refuses authenticated JSON sent with the wrong media type', async (t) => {
  const { store, port } = await isolatedBridge(t)
  const { token } = store.read('bridge.json', { token: '' })
  const response = await fetch(`http://127.0.0.1:${port}/call`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain' },
    body: JSON.stringify({ id: 'draft', action: 'state' }),
    signal: AbortSignal.timeout(5000),
  })
  assert.equal(response.status, 415)
})

test('bridge renewal defers to a live peer and shutdown preserves its descriptor', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let refreshes = 0
  const { store, shutdown } = await isolatedBridge(t, () => refreshes++)
  t.mock.timers.tick(2000)
  assert.equal(refreshes, 1)
  const peer = { pid: process.pid + 1, token: randomUUID(), port: 1 }
  const probe = t.mock.method(process, 'kill', () => true)
  store.write('bridge.json', peer)
  t.mock.timers.tick(2000)
  assert.equal(probe.mock.callCount(), 1)
  assert.deepEqual(probe.mock.calls[0].arguments, [peer.pid, 0])
  assert.equal(refreshes, 1)
  assert.equal(store.read('bridge.json', { pid: 0 }).pid, peer.pid)
  shutdown.abort()
  assert.equal(store.read('bridge.json', { pid: 0 }).pid, peer.pid)
})
