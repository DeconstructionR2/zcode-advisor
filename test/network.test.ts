import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { Resolver } from 'node:dns/promises'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import tls from 'node:tls'
import { post } from '../src/core/network.ts'
import { request } from '../src/core/provider-client.ts'

// No environment credentials, ambient proxy, public DNS or external provider.
function env(t: TestContext) {
  const isolated = { ...process.env }
  for (const key of Object.keys(isolated)) if (/^(https?|no|all)_proxy$/i.test(key)) delete isolated[key]
  t.mock.property(process, 'env', isolated)
  return isolated
}

async function listen(t: TestContext, server: http.Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string' && address.address === '127.0.0.1')
  return `http://127.0.0.1:${address.port}`
}

test('configured gateway reaches localhost directly with or without NO_PROXY; redirects never followed', async (t) => {
  const proxy = env(t)
  let hits = 0
  const base = await listen(
    t,
    http.createServer((req, res) => {
      hits++
      assert.equal(req.url, '/v1/chat/completions')
      assert.equal(req.headers['proxy-authorization'], undefined)
      if (hits === 3) res.writeHead(307, { location: '/redirected' })
      res.end(JSON.stringify({ choices: [{ message: { content: 'gateway' } }] }))
    }),
  )
  proxy.HTTP_PROXY = 'http://127.0.0.1:1'
  proxy.NO_PROXY = 'localhost,127.0.0.1,::1'
  const model = { id: 'review', contextWindow: 32000, supportsImages: false, efforts: [] }
  const call = (useName = false) =>
    request(
      {
        id: 'local',
        name: 'Gateway',
        baseURL: (useName ? base.replace('127.0.0.1', 'localhost') : base) + '/v1',
        models: [model],
        protocol: 'chat',
      },
      model,
      undefined,
      randomUUID(),
      { system: 'test', blocks: [{ type: 'text', text: 'test' }] },
      AbortSignal.timeout(3000),
    )
  assert.equal((await call()).text, 'gateway')
  delete proxy.NO_PROXY
  assert.equal((await call(true)).text, 'gateway')
  await assert.rejects(call(), { message: 'unavailable' })
  assert.equal(hits, 3)
})

test('HTTP_PROXY forwards absolute-form HTTP; NO_PROXY matches exact hosts, suffix boundaries, ports and wildcard', async (t) => {
  const proxy = env(t)
  const paths: string[] = []
  proxy.HTTP_PROXY = await listen(
    t,
    http.createServer((req, res) => {
      paths.push(req.url!)
      assert.equal(req.headers.host, new URL(req.url!).host)
      res.end('forwarded')
    }),
  )
  proxy.HTTPS_PROXY = 'http://127.0.0.1:1'
  // Direct routes reach the local DNS guard. Deliberately return metadata so
  // no packet can leave the fixture even if a bypass rule is incorrect.
  const lookup = t.mock.method(Resolver.prototype, 'resolve4', async () => ['169.254.169.254'])
  t.mock.method(Resolver.prototype, 'resolve6', async () => [])
  proxy.NO_PROXY = 'api.example.com:8000, .example.org,*.sample.com'
  const urls = [
    'http://api.example.com:8000/v1',
    'http://sub.example.org/v1',
    'http://api.sample.com/v1',
    'http://api.example.com:8001/v1',
    'http://otherexample.org/v1',
  ] as const
  const call = (index: number) => post(new URL(urls[index]), {}, '{}', AbortSignal.timeout(3000))
  for (const i of [0, 1, 2]) await assert.rejects(call(i), { message: 'unavailable' })
  for (const i of [3, 4]) assert.equal((await call(i)).body, 'forwarded')
  proxy.no_proxy = '*'
  await assert.rejects(call(4), { message: 'unavailable' })
  assert.equal(lookup.mock.callCount(), 4)
  assert.deepEqual(paths, urls.slice(3))
})

test('metadata, private networks and reserved literals are rejected even with proxy settings', async (t) => {
  const proxy = env(t)
  const deny = () => {
    throw Error('unexpected transport')
  }
  const httpWire = t.mock.method(http, 'request', deny)
  const tlsWire = t.mock.method(https, 'request', deny)
  proxy.http_proxy = proxy.https_proxy = 'http://127.0.0.1:7897'
  for (const url of [
    'http://169.254.169.254',
    'https://169.254.170.2',
    'https://168.63.129.16',
    'http://100.100.100.200',
    'http://[fd00:ec2::254]',
    'https://[::ffff:169.254.169.254]',
    'http://metadata.google.internal',
    'http://metadata.tencentyun.com',
    'https://192.168.1.1',
    'http://198.18.1.2',
    'http://localhost',
  ]) {
    await assert.rejects(post(new URL(url), {}, '{}', AbortSignal.timeout(1500)), { message: 'unavailable' })
  }
  for (const bad of ['http://169.254.169.254', 'https://[fd00:ec2::254]', 'socks5://127.0.0.1:7897']) {
    proxy.https_proxy = bad
    await assert.rejects(post(new URL('https://api.example.org'), {}, '{}', AbortSignal.timeout(1500)), {
      message: 'unavailable',
    })
  }
  assert.equal(httpWire.mock.callCount() + tlsWire.mock.callCount(), 0)
})

test('HTTPS_PROXY CONNECT preserves TLS verification and keeps target and proxy credentials separate', async (t) => {
  const proxy = env(t)
  const dir = mkdtempSync(join(tmpdir(), 'advisor-tls-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const openssl =
    process.platform === 'win32' &&
    existsSync('C:\\Program Files\\Git\\usr\\bin\\openssl.exe') &&
    !process.env.PATH?.toLowerCase().includes('\\git\\usr\\bin')
      ? 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe'
      : 'openssl'
  execFileSync(
    openssl,
    [
      'req',
      '-x509',
      '-nodes',
      '-newkey',
      'rsa:2048',
      '-days',
      '1',
      '-subj',
      '/CN=api.example.org',
      '-addext',
      'subjectAltName=DNS:api.example.org',
      '-keyout',
      'server.key',
      '-out',
      'server.crt',
    ],
    { cwd: dir, stdio: 'ignore', windowsHide: true },
  )
  const cert = readFileSync(join(dir, 'server.crt'), 'utf8')
  const roots = tls.getCACertificates()
  tls.setDefaultCACertificates([cert])
  t.after(() => tls.setDefaultCACertificates(roots))
  const credential = randomUUID()
  let received = 0
  const origin = https.createServer({ cert, key: readFileSync(join(dir, 'server.key')) }, (req, res) => {
    received++
    assert.equal(req.url, '/messages')
    assert.equal(req.headers.host, 'api.example.org:8443')
    assert.ok(req.headers.authorization === `Bearer ${credential}`)
    assert.equal(req.headers['proxy-authorization'], undefined)
    res.end('tunneled')
  })
  const authorities: string[] = []
  const server = http.createServer()
  server.on('connect', (req, socket) => {
    authorities.push(req.url!)
    assert.ok(req.headers['proxy-authorization']?.startsWith('Basic '))
    assert.equal(req.headers.authorization, undefined)
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    origin.emit('connection', socket)
  })
  const relay = new URL(await listen(t, server))
  relay.username = 'fixture'
  relay.password = randomUUID()
  proxy.HTTPS_PROXY = relay.href
  proxy.HTTP_PROXY = 'http://127.0.0.1:1'
  const headers = { authorization: `Bearer ${credential}` }
  const valid = new URL('https://api.example.org:8443/messages')
  const wrong = new URL('https://wrong.example.org:8443/messages')
  assert.equal((await post(valid, headers, '{}', AbortSignal.timeout(4000))).body, 'tunneled')
  await assert.rejects(post(wrong, headers, '{}', AbortSignal.timeout(4000)), {
    code: 'ERR_TLS_CERT_ALTNAME_INVALID',
  })
  assert.deepEqual(authorities, ['api.example.org:8443', 'wrong.example.org:8443'])
  assert.equal(received, 1)
})

test('CONNECT rejection or abort never replays the POST directly', async (t) => {
  const proxy = env(t)
  const server = http.createServer()
  let calls = 0
  const cancel = new AbortController()
  server.on('connect', (_, socket) => {
    if (++calls === 1) socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
    else {
      cancel.abort()
      socket.destroy()
    }
  })
  proxy.https_proxy = await listen(t, server)
  const url = new URL('https://api.example.org')
  await assert.rejects(post(url, {}, '{}', AbortSignal.timeout(3000)), { message: 'unavailable' })
  await assert.rejects(post(url, {}, '{}', AbortSignal.any([cancel.signal, AbortSignal.timeout(3000)])), {
    name: 'AbortError',
  })
  assert.equal(calls, 2)
})
