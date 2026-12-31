import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID, X509Certificate } from 'node:crypto'
import { Resolver } from 'node:dns/promises'
import { EventEmitter, once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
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

// Listens on [::1] only and makes sure the same port is refused on 127.0.0.1,
// so a `localhost` fallback is really exercised. Skips without an IPv6 loopback.
async function listen6(t: TestContext, server: http.Server | https.Server) {
  const refused = (port: number) =>
    new Promise<boolean>((resolve) => {
      const probe = net.connect({ host: '127.0.0.1', port })
      probe.once('connect', () => {
        probe.destroy()
        resolve(false)
      })
      probe.once('error', (err: NodeJS.ErrnoException) => resolve(err.code === 'ECONNREFUSED'))
    })
  for (let i = 0; i < 5; i++) {
    server.listen(0, '::1')
    try {
      await once(server, 'listening')
    } catch (err) {
      t.skip(`no IPv6 loopback in this environment: ${err instanceof Error ? err.message : String(err)}`)
    }
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    if (await refused(address.port)) {
      t.after(() => {
        server.closeAllConnections()
        server.close()
      })
      return address.port
    }
    server.close()
    await once(server, 'close')
  }
  t.skip('no port is free on 127.0.0.1 while listening on [::1]')
  return 0
}

const greeting = JSON.stringify({ choices: [{ message: { content: 'ipv6 loopback' } }] })

// A one-day self-signed TLS certificate generated via `-config` (instead of
// `-addext`) so OpenSSL 1.1/3/4, Apple LibreSSL and Windows Git OpenSSL all
// accept the SAN extension.
function selfSignedCert(t: TestContext, prefix: string, host: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const config = [
    '[req]',
    'distinguished_name = dn',
    'x509_extensions = ext',
    'prompt = no',
    '',
    '[dn]',
    `CN = ${host}`,
    '',
    '[ext]',
    'basicConstraints = critical, CA:TRUE',
    'keyUsage = critical, digitalSignature, keyEncipherment, keyCertSign',
    'extendedKeyUsage = serverAuth',
    `subjectAltName = DNS:${host}`,
    '',
  ].join('\n')
  writeFileSync(join(dir, 'openssl.cnf'), config)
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
      '-config',
      'openssl.cnf',
      '-extensions',
      'ext',
      '-keyout',
      'server.key',
      '-out',
      'server.crt',
    ],
    { cwd: dir, stdio: 'ignore', windowsHide: true },
  )
  const cert = readFileSync(join(dir, 'server.crt'), 'utf8')
  const parsed = new X509Certificate(cert)
  assert.equal(parsed.subjectAltName, `DNS:${host}`)
  assert.equal(parsed.ca, true)
  return { cert, key: readFileSync(join(dir, 'server.key')) }
}

// A port that was free a moment ago: even a test that failed to intercept its
// sockets could not reach a real service on it.
async function closedPort() {
  const probe = http.createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const address = probe.address()
  assert.ok(address && typeof address !== 'string')
  probe.close()
  await once(probe, 'close')
  return address.port
}

test('localhost retries [::1] once after a refused handshake only, for a target or a proxy, never otherwise', async (t) => {
  const isolated = env(t)
  const port = await closedPort()
  const sent: string[] = []
  let code = 'ECONNREFUSED'
  let onSend = () => {}
  // No socket leaves this process: every request, CONNECT included, is recorded
  // where it would go and then fails with `code`.
  const stub = (options: https.RequestOptions) => {
    const req = new EventEmitter()
    return Object.assign(req, {
      end: () => {
        sent.push(String(options.hostname))
        onSend()
        queueMicrotask(() => req.emit('error', Object.assign(new Error(code), { code })))
      },
    })
  }
  t.mock.method(http, 'request', stub)
  t.mock.method(https, 'request', stub)
  const baseURL = `http://localhost:${port}/v1`
  const call = (signal: AbortSignal) => post(new URL(baseURL), {}, '{}', signal, baseURL)
  await assert.rejects(call(AbortSignal.timeout(3000)), { code: 'ECONNREFUSED' })
  assert.deepEqual(sent, ['127.0.0.1', '::1'])
  // Any error other than a refused handshake is final.
  sent.length = 0
  code = 'EHOSTUNREACH'
  await assert.rejects(call(AbortSignal.timeout(3000)), { code: 'EHOSTUNREACH' })
  assert.deepEqual(sent, ['127.0.0.1'])
  // An aborted caller never gets a second attempt.
  sent.length = 0
  code = 'ECONNREFUSED'
  const controller = new AbortController()
  onSend = () => controller.abort()
  await assert.rejects(call(controller.signal), { code: 'ECONNREFUSED' })
  assert.deepEqual(sent, ['127.0.0.1'])

  // Only the name `localhost` carries the retry: loopback literals and
  // ordinary public addresses are attempted once, whatever happens.
  for (const [base, address] of [
    [`http://127.0.0.1:${port}/v1`, '127.0.0.1'],
    [`http://[::1]:${port}/v1`, '::1'],
  ] as const) {
    sent.length = 0
    await assert.rejects(post(new URL(base), {}, '{}', AbortSignal.timeout(3000), base), { code: 'ECONNREFUSED' })
    assert.deepEqual(sent, [address])
  }
  t.mock.method(Resolver.prototype, 'resolve4', async () => ['93.184.216.34'])
  t.mock.method(Resolver.prototype, 'resolve6', async () => [])
  sent.length = 0
  await assert.rejects(post(new URL('http://api.example.org/v1'), {}, '{}', AbortSignal.timeout(3000)), {
    code: 'ECONNREFUSED',
  })
  assert.deepEqual(sent, ['93.184.216.34'])
  // A local proxy is retried the same way. For HTTPS only the CONNECT to the
  // proxy is ever attempted: the POST behind it is not sent, let alone replayed.
  isolated.http_proxy = baseURL.slice(0, -'/v1'.length)
  sent.length = 0
  await assert.rejects(post(new URL('http://api.example.org/v1'), {}, '{}', AbortSignal.timeout(3000)), {
    code: 'ECONNREFUSED',
  })
  assert.deepEqual(sent, ['127.0.0.1', '::1'])
  isolated.https_proxy = isolated.http_proxy
  sent.length = 0
  await assert.rejects(post(new URL('https://api.example.org'), {}, '{}', AbortSignal.timeout(3000)), {
    code: 'ECONNREFUSED',
  })
  assert.deepEqual(sent, ['127.0.0.1', '::1'])
})

test('a gateway listening on [::1] only still answers for localhost over HTTP and verified TLS', async (t) => {
  env(t)
  let hits = 0
  const echo: http.RequestListener = (req, res) => {
    hits++
    assert.equal(req.url, '/v1/chat/completions')
    assert.equal(req.headers['proxy-authorization'], undefined)
    res.end(greeting)
  }
  const plain = await listen6(t, http.createServer(echo))
  if (!plain) return
  const baseURL = `http://localhost:${plain}/v1`
  const reply = await post(new URL(`${baseURL}/chat/completions`), {}, '{}', AbortSignal.timeout(3000), baseURL)
  assert.equal(reply.body, greeting)
  assert.equal(hits, 1)

  // A one-day certificate for localhost, issued for this test only.
  const { cert, key } = selfSignedCert(t, 'advisor-ipv6-', 'localhost')
  let served = 0
  const secure = await listen6(
    t,
    https.createServer(
      { cert, key },
      (_req, res) => {
        served++
        res.end(greeting)
      },
    ),
  )
  if (!secure) return
  const local = `https://localhost:${secure}/v1`
  // The fallback never relaxes certificate verification: an untrusted issuer is refused.
  await assert.rejects(post(new URL(`${local}/messages`), {}, '{}', AbortSignal.timeout(3000), local))
  assert.equal(served, 0)
  const roots = tls.getCACertificates()
  tls.setDefaultCACertificates([cert])
  t.after(() => tls.setDefaultCACertificates(roots))
  const trusted = await post(new URL(`${local}/messages`), {}, '{}', AbortSignal.timeout(3000), local)
  assert.equal(trusted.body, greeting)
  assert.equal(served, 1)
})

test('a proxy on localhost is reached on [::1] too; a rejected CONNECT stays final and never goes direct', async (t) => {
  const isolated = env(t)
  let connects = 0
  const forwards: string[] = []
  const server = http.createServer((req, res) => {
    forwards.push(req.url ?? '')
    res.end('forwarded')
  })
  server.on('connect', (_, socket) => {
    connects++
    socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
  })
  const port = await listen6(t, server)
  if (!port) return
  const proxy = `http://localhost:${port}`
  isolated.http_proxy = proxy
  assert.equal((await post(new URL('http://api.example.org/v1'), {}, '{}', AbortSignal.timeout(3000))).body, 'forwarded')
  assert.deepEqual(forwards, ['http://api.example.org/v1'])
  // A direct route would resolve the target. Answer with metadata so that no
  // packet can leave the fixture, and prove the target name is never resolved.
  const lookup = t.mock.method(Resolver.prototype, 'resolve4', async () => ['169.254.169.254'])
  t.mock.method(Resolver.prototype, 'resolve6', async () => [])
  isolated.https_proxy = proxy
  isolated.http_proxy = 'http://127.0.0.1:1'
  await assert.rejects(post(new URL('https://api.example.org'), {}, '{}', AbortSignal.timeout(3000)), {
    message: 'unavailable',
  })
  assert.equal(connects, 1)
  assert.equal(lookup.mock.callCount(), 0)
})

test('a DNS answer that is not a plain address is refused like a private one, before any socket', async (t) => {
  env(t)
  const deny = () => {
    throw Error('unexpected transport')
  }
  const plain = t.mock.method(http, 'request', deny)
  const secure = t.mock.method(https, 'request', deny)
  let answer = 'not-an-ip'
  let v6: string[] = []
  t.mock.method(Resolver.prototype, 'resolve4', async () => [answer])
  t.mock.method(Resolver.prototype, 'resolve6', async () => v6)
  const refused = async (label: string) =>
    assert.rejects(
      post(new URL('https://api.example.org/v1'), {}, '{}', AbortSignal.timeout(3000)),
      { message: 'unavailable' },
      label,
    )
  // Garbage, an empty string and a zone-marked address are never parsed as
  // fake-IP pool members: they fail closed instead of surfacing a parser error.
  for (answer of ['not-an-ip', '', 'fe80::1%eth0', '198.18.0.5%1']) await refused(JSON.stringify([answer]))
  // An address of the other family inside an answer list is judged on its own:
  // it is simply not a pool member, never a parser error either.
  answer = '198.18.0.5' // All-fake A answers are what opens the IPv6 pools.
  for (v6 of [['10.0.0.1'], ['fd00:ec2::254']]) await refused(JSON.stringify([answer, v6]))
  answer = 'fc00::5' // An IPv6 pool address among the A answers proves nothing.
  v6 = []
  await refused(JSON.stringify([answer]))
  assert.equal(plain.mock.callCount() + secure.mock.callCount(), 0)
})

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
  const { cert, key } = selfSignedCert(t, 'advisor-tls-', 'api.example.org')
  const roots = tls.getCACertificates()
  tls.setDefaultCACertificates([cert])
  t.after(() => tls.setDefaultCACertificates(roots))
  const credential = randomUUID()
  let received = 0
  const origin = https.createServer({ cert, key }, (req, res) => {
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

test('provider responses accept 4 MiB and reject the first byte beyond it', async (t) => {
  env(t)
  const limit = 4 * 1024 * 1024
  const body = Buffer.alloc(limit, 65)
  const base = await listen(t, http.createServer((req, res) => {
    res.write(body)
    res.end(req.url === '/over' ? 'x' : '')
  }))
  const read = async (path: string) =>
    (await post(new URL(path, base), {}, '{}', AbortSignal.timeout(5000), base)).body.length
  assert.equal(await read('/exact'), limit)
  await assert.rejects(read('/over'), { message: 'failed' })
})

test('even a configured loopback gateway rejects queries, fragments and port zero before transport', async (t) => {
  env(t)
  const attempt = t.mock.method(http, 'request', () => {
    throw Error('unexpected transport request')
  })
  for (const base of ['http://127.0.0.1/v1?q=1', 'http://127.0.0.1/v1#section', 'http://127.0.0.1:0/v1']) {
    await assert.rejects(post(new URL(base), {}, '{}', AbortSignal.timeout(1000), base), /unavailable/)
  }
  assert.equal(attempt.mock.callCount(), 0)
})
