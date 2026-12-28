import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { Resolver } from 'node:dns/promises'
import { EventEmitter, once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import { saveProvider, select } from '../src/core/config.ts'
import { debug } from '../src/core/debug.ts'
import { importProviders } from '../src/core/importer.ts'
import { post } from '../src/core/network.ts'
import { request } from '../src/core/provider-client.ts'
import { Store } from '../src/core/state-ledger.ts'
import { readMain } from '../src/core/transcript-reader.ts'
import type { Model, Provider } from '../src/core/types.ts'
import { bridge } from '../src/mcp/bridge.ts'
import { built } from './built.ts'

const secret = 'secret-token-should-never-appear'
const remove = (root: string) => rmSync(root, { recursive: true, force: true, maxRetries: 6 })
// Every diagnostic without its timestamp, in the order it was written.
const events = (lines: string[]) => lines.map((line) => line.replace(/^(\[zcode-advisor\] )\S+ /, '$1').trimEnd())

// No ambient proxy or switch: each test sets its own. stderr is captured in
// place, so nothing a test triggers reaches the real stream.
function capture(t: TestContext) {
  const env = { ...process.env }
  for (const key of Object.keys(env))
    if (/^(https?|all|no)_proxy$|^zcode_advisor_debug$/i.test(key)) delete env[key]
  t.mock.property(process, 'env', env)
  const lines: string[] = []
  t.mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => {
    lines.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
    return true
  })
  return { env, lines }
}

// Each failure is produced twice: nothing is written while the switch is off,
// one diagnostic while it is on, and the error itself is the same.
async function fails(
  state: { env: Record<string, string | undefined>; lines: string[] },
  call: () => Promise<unknown>,
  expected: Record<string, unknown>,
  event: string,
) {
  for (const on of [false, true]) {
    state.env.ZCODE_ADVISOR_DEBUG = on ? '1' : ''
    await assert.rejects(call(), expected)
    const written = events(state.lines)
    assert.deepEqual(written, on ? [`[zcode-advisor] ${event}`] : [])
    assert.ok(!state.lines.some((line) => line.includes(secret)))
    state.lines.length = 0
  }
}

async function listen(t: TestContext, server: http.Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return `http://127.0.0.1:${address.port}`
}

// A port that was free a moment ago: nothing of the test can reach a real service.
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

// The packaged entry points, run as the host runs them: plain `node` with the
// host's warning flag, stdin closed after the input, and an isolated home.
function run(args: string[], env: Record<string, string | undefined>, input: string) {
  return new Promise<{ stdout: string; stderr: string; status: number | null }>((done, reject) => {
    const child = spawn('node', ['--disable-warning=ExperimentalWarning', ...args], {
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const out: string[] = []
    const err: string[] = []
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => out.push(chunk))
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => err.push(chunk))
    const timer = setTimeout(() => child.kill(), 30000)
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', (status) => {
      clearTimeout(timer)
      done({ stdout: out.join(''), stderr: err.join(''), status })
    })
    child.stdin.end(input)
  })
}

function isolated(root: string): Record<string, string | undefined> {
  return {
    PATH: process.env.PATH ?? process.env.Path ?? '',
    SystemRoot: process.env.SystemRoot ?? '',
    USERPROFILE: root,
    HOME: root,
    ZCODE_PLUGIN_DATA: join(root, 'data'),
  }
}

test('debug writes nothing unless ZCODE_ADVISOR_DEBUG is exactly "1"', (t) => {
  const { env, lines } = capture(t)
  let touched = false
  const hostile = new Proxy(
    {},
    {
      get() {
        touched = true
        throw Error(secret)
      },
    },
  )
  for (const value of [undefined, '', '0', 'true', 'yes', '01', ' 1', '1 ']) {
    if (value === undefined) delete env.ZCODE_ADVISOR_DEBUG
    else env.ZCODE_ADVISOR_DEBUG = value
    debug('network', 'dns_failed', Object.assign(new Error(secret), { code: 'ETIMEOUT' }))
    debug('network', 'dns_failed', hostile)
  }
  assert.equal(lines.length, 0)
  // The error is not even looked at while the switch is off.
  assert.equal(touched, false)
  env.ZCODE_ADVISOR_DEBUG = '1'
  // An error that cannot be read yields no line, never an exception.
  assert.doesNotThrow(() => debug('network', 'dns_failed', hostile))
  assert.equal(touched, true)
  assert.equal(lines.length, 0)
})

test('debug reports the scope, the event and the error codes on stderr only', (t) => {
  const { env, lines } = capture(t)
  const quiet = (['log', 'debug', 'info', 'warn', 'error'] as const).map((method) =>
    t.mock.method(console, method, () => {}),
  )
  env.ZCODE_ADVISOR_DEBUG = '1'
  debug('network', 'dns_failed', Object.assign(new Error(secret), { code: 'ETIMEOUT' }))
  assert.equal(lines.length, 1)
  assert.match(
    lines[0]!,
    /^\[zcode-advisor\] \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z network dns_failed Error ETIMEOUT\n$/,
  )
  assert.ok(!lines[0]!.includes(secret))
  assert.deepEqual(quiet.map((spy) => spy.mock.callCount()), [0, 0, 0, 0, 0])
})

test('debug keeps identifiers only: a key, header, URL, path or value is dropped', (t) => {
  const { env, lines } = capture(t)
  env.ZCODE_ADVISOR_DEBUG = '1'
  debug(`${secret} provider`, `failed ${secret}`, {
    name: `Bearer ${secret}`,
    code: `https://user:${secret}@example.org/v1?token=${secret}`,
    errcode: secret,
    message: secret,
    stack: secret,
    host: secret,
  })
  assert.deepEqual(events(lines), ['[zcode-advisor] invalid invalid'])
  lines.length = 0
  debug('provider.chat', 'http_error', { name: 'A'.repeat(33), code: 'B'.repeat(49) })
  debug('provider.chat', 'http_error', { code: 429, errcode: 5 })
  debug('provider.chat', 'http_error', { name: 'SqliteError', code: 'ERR_SQLITE_ERROR', errcode: 5 })
  debug('provider.chat', 'http_error', { code: '429' })
  debug('provider.minimax-anthropic', 'rate_limited', secret)
  debug('provider.chat', 'failed', null)
  assert.deepEqual(events(lines), [
    // Over-long values are dropped as well: a key-shaped string never passes as a code.
    '[zcode-advisor] provider.chat http_error',
    '[zcode-advisor] provider.chat http_error 429 errcode=5',
    '[zcode-advisor] provider.chat http_error SqliteError ERR_SQLITE_ERROR errcode=5',
    '[zcode-advisor] provider.chat http_error',
    '[zcode-advisor] provider.minimax-anthropic rate_limited',
    '[zcode-advisor] provider.chat failed',
  ])
})

test('debug never throws into the code it describes', (t) => {
  t.mock.property(process, 'env', { ZCODE_ADVISOR_DEBUG: '1' })
  const write = t.mock.method(process.stderr, 'write', () => {
    throw Error('write EPIPE')
  })
  assert.doesNotThrow(() => debug('network', 'dns_failed', new Error(secret)))
  assert.equal(write.mock.callCount(), 1)
  assert.doesNotThrow(() =>
    debug(
      'network',
      'dns_failed',
      Object.defineProperty({}, 'name', {
        get() {
          throw Error(secret)
        },
      }),
    ),
  )
})

test('a failed read of the host database is explained without a path and still falls back', (t) => {
  const { env, lines } = capture(t)
  const home = join(tmpdir(), `advisor-debug-${randomUUID()}`, '.zcode')
  assert.equal(readMain(home, 'session'), undefined)
  assert.equal(lines.length, 0)
  env.ZCODE_ADVISOR_DEBUG = '1'
  assert.equal(readMain(home, 'session'), undefined)
  assert.deepEqual(events(lines), [
    '[zcode-advisor] transcript snapshot_failed Error ERR_SQLITE_ERROR errcode=14',
  ])
  assert.ok(!lines[0]!.includes(home))
})

test('a failed import names the step and the error class, never the file or its content', (t) => {
  const { env, lines } = capture(t)
  const root = mkdtempSync(join(tmpdir(), 'advisor-debug-'))
  const store = new Store(join(root, 'data'), join(root, '.zcode'))
  // One hook, in this order: a throwing hook stops every hook after it.
  t.after(() => {
    store.close()
    remove(root)
  })
  mkdirSync(join(store.home, 'v2'), { recursive: true })
  writeFileSync(join(store.home, 'v2', 'provider_config.json'), `{"apiKey": "${secret}`)
  const failed = '导入失败，请检查配置文件和读写权限。'
  assert.equal(importProviders(store), failed)
  assert.equal(lines.length, 0)
  env.ZCODE_ADVISOR_DEBUG = '1'
  assert.equal(importProviders(store), failed)
  assert.deepEqual(events(lines), [
    '[zcode-advisor] importer config_read_failed SyntaxError',
    '[zcode-advisor] importer import_failed SyntaxError',
  ])
  assert.ok(!lines.some((line) => line.includes(secret) || line.includes(root)))
})

test('a failed DNS resolution is explained by its code, never by the name that was looked up', async (t) => {
  const state = capture(t)
  // No socket leaves this process: both transports throw if a request is ever attempted.
  const deny = () => {
    throw Error('unexpected request')
  }
  t.mock.method(http, 'request', deny)
  t.mock.method(https, 'request', deny)
  const dns = { code: 'ENOTFOUND', v4: null as string[] | null, v6: null as string[] | null }
  const lookup = (family: 'v4' | 'v6') => () => {
    const answer = dns[family]
    return answer
      ? Promise.resolve(answer)
      : Promise.reject(Object.assign(new Error(`${secret} api.example.org`), { code: dns.code }))
  }
  t.mock.method(Resolver.prototype, 'resolve4', lookup('v4'))
  t.mock.method(Resolver.prototype, 'resolve6', lookup('v6'))
  const call = () => post(new URL('https://api.example.org/v1'), {}, '{}', AbortSignal.timeout(5000))
  await fails(state, call, { message: 'unavailable' }, 'network dns_failed Error ENOTFOUND')
  dns.code = 'ETIMEOUT'
  await fails(state, call, { message: 'timeout' }, 'network dns_failed Error ETIMEOUT')
  // An answer that the public-address guard refuses carries no resolver code.
  dns.v4 = ['127.0.0.1']
  dns.v6 = []
  await fails(state, call, { message: 'unavailable' }, 'network dns_failed Error')
  // An empty answer for one family is normal and is never reported as the cause.
  dns.code = 'ENODATA'
  dns.v4 = null
  await fails(state, call, { message: 'unavailable' }, 'network dns_failed Error')
})

test('a transport failure reports its system code, never a message', async (t) => {
  const state = capture(t)
  let failure = Object.assign(new Error(`${secret} 93.184.216.34`), { code: 'ECONNRESET' })
  const stub = () => {
    const req = new EventEmitter()
    return Object.assign(req, {
      end: () => queueMicrotask(() => req.emit('error', failure)),
    })
  }
  t.mock.method(http, 'request', stub)
  t.mock.method(https, 'request', stub)
  const call = () => post(new URL('http://93.184.216.34/v1'), {}, '{}', AbortSignal.timeout(5000))
  await fails(state, call, { code: 'ECONNRESET' }, 'network transport_failed Error ECONNRESET')
  failure = Object.assign(new Error(secret), { code: 'CERT_HAS_EXPIRED' })
  await fails(state, call, { code: 'CERT_HAS_EXPIRED' }, 'network transport_failed Error CERT_HAS_EXPIRED')
})

test('a refused proxy CONNECT and a redirect are reported with their status and never followed', async (t) => {
  const state = capture(t)
  const proxy = http.createServer()
  proxy.on('connect', (_req, socket) => socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n'))
  state.env.https_proxy = await listen(t, proxy)
  const through = () => post(new URL('https://api.example.org/v1'), {}, '{}', AbortSignal.timeout(5000))
  await fails(state, through, { message: 'unavailable' }, 'network proxy_connect_failed 407')
  state.env.https_proxy = `http://127.0.0.1:${await closedPort()}`
  await fails(state, through, { code: 'ECONNREFUSED' }, 'network proxy_connect_failed Error ECONNREFUSED')
  delete state.env.https_proxy
  const redirect = http.createServer((_req, res) => {
    res.writeHead(302, { location: 'http://127.0.0.1:1/' })
    res.end()
  })
  const base = await listen(t, redirect)
  await fails(
    state,
    () => post(new URL(`${base}/v1/chat/completions`), {}, '{}', AbortSignal.timeout(5000), base),
    { message: 'unavailable' },
    'network redirect_refused 302',
  )
})

test('provider replies are explained by protocol, outcome and status, never by the key or the body', async (t) => {
  const { env, lines } = capture(t)
  let reply = { status: 200, body: '' }
  const base = await listen(
    t,
    http.createServer((_req, res) => {
      res.statusCode = reply.status
      res.end(reply.body)
    }),
  )
  const model: Model = { id: 'advisor-model', contextWindow: 32000, supportsImages: false, efforts: [] }
  const local = (protocol: Provider['protocol']): Provider => ({
    id: protocol,
    name: protocol,
    protocol,
    baseURL: `${base}/v1`,
    models: [model],
  })
  const prompt = { system: 'rules', blocks: [{ type: 'text' as const, text: 'note' }] }
  const call = (protocol: Provider['protocol']) =>
    request(local(protocol), model, undefined, secret, prompt, AbortSignal.timeout(5000))
  const cases: [string, Provider['protocol'], number, string, string][] = [
    ['unavailable', 'chat', 401, JSON.stringify({ error: { message: `Incorrect API key: ${secret}` } }), 'unavailable 401'],
    ['rate_limited', 'chat', 429, JSON.stringify({ error: { message: secret } }), 'rate_limited 429'],
    [
      'unavailable',
      'chat',
      200,
      JSON.stringify({ model: 'another-model', choices: [{ message: { content: 'answer' } }] }),
      'model_mismatch',
    ],
    // A body that is not JSON: the status is a success, the reply is not.
    ['failed', 'chat', 200, secret, 'parse_failed'],
    // A status that is neither complete nor a failure the provider reported.
    ['failed', 'responses', 200, JSON.stringify({ status: 'in_progress', output: [] }), 'parse_failed'],
    // A valid protocol reply with zero visible text (e.g. thinking consumed max_tokens).
    [
      'empty_response',
      'minimax-anthropic',
      200,
      JSON.stringify({
        stop_reason: 'max_tokens',
        content: [{ type: 'thinking', thinking: secret }],
        usage: { input_tokens: 100, output_tokens: 8192 },
      }),
      'empty_response',
    ],
  ]
  for (const on of [false, true]) {
    env.ZCODE_ADVISOR_DEBUG = on ? '1' : ''
    for (const [outcome, protocol, status, body, event] of cases) {
      reply = { status, body }
      await assert.rejects(call(protocol), { message: outcome })
      const written = events(lines)
      assert.deepEqual(written, on ? [`[zcode-advisor] provider.${protocol} ${event}`] : [])
      assert.ok(!lines.some((line) => line.includes(secret)))
      lines.length = 0
    }
  }
  // An ordinary reply is not a failure and leaves no line.
  reply = { status: 200, body: JSON.stringify({ choices: [{ message: { content: 'looks fine' } }] }) }
  assert.deepEqual(await call('chat'), {
    text: 'looks fine',
    usage: { input: 0, output: 0, cached: 0 },
    usageReported: false,
  })
  assert.equal(lines.length, 0)
})

test('a failed bridge heartbeat is diagnosed and the bridge keeps serving', { timeout: 20000 }, async (t) => {
  const { env, lines } = capture(t)
  env.ZCODE_ADVISOR_DEBUG = '1'
  const root = mkdtempSync(join(tmpdir(), 'advisor-debug-'))
  const store = new Store(join(root, 'data'), join(root, '.zcode'))
  const shutdown = new AbortController()
  // The heartbeat timer outlives a failed assertion unless it is stopped here.
  t.after(() => {
    shutdown.abort()
    store.close()
    remove(root)
  })
  // The widget owner's refresh is the step that fails, as it does without a renderer.
  const port = await bridge(
    { store },
    shutdown.signal,
    () => {
      throw Object.assign(new Error(secret), { code: 'EOWNER' })
    },
  )
  for (const end = Date.now() + 8000; !lines.length && Date.now() < end; ) await wait(100)
  assert.deepEqual(events(lines), ['[zcode-advisor] bridge renew_failed Error EOWNER'])
  assert.equal((await fetch(`http://127.0.0.1:${port}/events`)).status, 401)
})

test(
  'hook CLI: diagnostics reach stderr only; stdout and the exit code are the same with them off',
  { timeout: 90000 },
  async (t) => {
    assert.ok(existsSync(built('hook.mjs')), `Run \`npm run build\` before \`npm test\` (missing ${built('hook.mjs')})`)
    // The advisor is the session's own model, so the final review ends as
    // "model_unavailable" before any provider is contacted.
    const model: Model = { id: 'advisor-model', contextWindow: 32000, supportsImages: false, efforts: [] }
    const provider: Provider = {
      id: 'debug',
      name: 'Debug',
      protocol: 'chat',
      baseURL: 'https://example.invalid/v1',
      models: [model],
    }
    // Two identical ledgers: the same hooks run once per switch position.
    const roots = [0, 1].map(() => mkdtempSync(join(tmpdir(), 'advisor-debug-')))
    t.after(() => {
      for (const root of roots) remove(root)
    })
    for (const root of roots) {
      const store = new Store(join(root, 'data'), join(root, '.zcode'))
      saveProvider(store, provider, randomUUID())
      select(store, 'session-debug', { mode: 'hybrid', provider: 'debug', model: 'advisor-model' })
      store.close()
    }
    const sequence = async (env: Record<string, string | undefined>) => {
      const results = []
      for (const event of [
        { hook_event_name: 'SessionStart', model: 'debug/advisor-model' },
        { hook_event_name: 'UserPromptSubmit', prompt: 'Review the change.' },
        { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'call-1', tool_response: 'ok' },
        { hook_event_name: 'Stop', last_assistant_message: 'Done.' },
      ])
        results.push(
          await run(
            [built('hook.mjs')],
            env,
            JSON.stringify({ session_id: 'session-debug', cwd: tmpdir(), ...event }) + '\n',
          ),
        )
      return results
    }
    const off = await sequence(isolated(roots[0]!))
    const on = await sequence({ ...isolated(roots[1]!), ZCODE_ADVISOR_DEBUG: '1' })
    assert.deepEqual(
      on.map((result) => [result.status, result.stdout]),
      off.map((result) => [result.status, result.stdout]),
    )
    for (const result of off) {
      assert.equal(result.status, 0)
      assert.equal(result.stderr, '')
      // One JSON document for the host, and nothing else.
      assert.equal(result.stdout, JSON.stringify(JSON.parse(result.stdout)))
    }
    // The three ordinary hooks are not failures. The final review reads the
    // host database, which this profile does not have.
    assert.deepEqual(
      on.slice(0, 3).map((result) => result.stderr),
      ['', '', ''],
    )
    assert.deepEqual(events([on[3]!.stderr]), [
      '[zcode-advisor] transcript snapshot_failed Error ERR_SQLITE_ERROR errcode=14',
    ])
    assert.ok(!on.some((result) => result.stderr.includes(roots[1]!)))
  },
)

test(
  'MCP server: a failed relay or widget bridge is diagnosed on stderr while stdout stays a protocol channel',
  { timeout: 90000 },
  async (t) => {
    assert.ok(
      existsSync(built('marketplace', 'dist', 'server.mjs')),
      `Run \`npm run build\` before \`npm test\` (missing ${built('marketplace', 'dist', 'server.mjs')})`,
    )
    const root = mkdtempSync(join(tmpdir(), 'advisor-debug-'))
    t.after(() => remove(root))
    // The bundle is copied out of its package, so no relay executable sits
    // beside it, and a directory blocks the bridge descriptor.
    const bundle = join(root, 'package')
    mkdirSync(bundle)
    mkdirSync(join(root, 'data', 'bridge.json'), { recursive: true })
    copyFileSync(built('marketplace', 'dist', 'server.mjs'), join(bundle, 'server.mjs'))
    const input = [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'debug', version: '1' } },
      },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
    ]
      .map((message) => JSON.stringify(message))
      .join('\n') + '\n'
    // Linux ships no native relay: its hooks always run the standalone dispatcher.
    const relay = process.platform === 'win32'
    const notices = [
      ...(relay ? ['Advisor relay unavailable; hooks will use the standalone dispatcher.'] : []),
      'Advisor widget bridge unavailable; use the Advisor panel.',
    ]
    for (const on of [false, true]) {
      const result = await run(
        [join(bundle, 'server.mjs')],
        { ...isolated(root), ZCODE_ADVISOR_DEBUG: on ? '1' : undefined },
        input,
      )
      assert.equal(result.status, 0, result.stderr)
      const messages = result.stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line))
      assert.deepEqual(
        messages.map((message) => [message.jsonrpc, message.id, message.error]),
        [['2.0', 1, undefined]],
      )
      assert.equal(messages[0].result.serverInfo.name, 'zcode-advisor')
      assert.ok(!result.stderr.includes(root))
      const lines = result.stderr.split('\n').filter(Boolean)
      assert.deepEqual(
        lines.filter((line) => !line.startsWith('[zcode-advisor] ')),
        notices,
      )
      assert.deepEqual(
        events(lines.filter((line) => line.startsWith('[zcode-advisor] '))),
        on
          ? [
              ...(relay ? ['[zcode-advisor] relay start_failed Error'] : []),
              // A file cannot replace a directory: each platform reports its own code.
              `[zcode-advisor] bridge start_failed Error ${relay ? 'EPERM' : 'EISDIR'}`,
            ]
          : [],
      )
    }
  },
)

test(
  'standalone entry: the Linux platform gate is passed and the launcher reaches its composer switch',
  { skip: process.platform !== 'linux' },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'advisor-gate-'))
    t.after(() => remove(root))
    // The opt-out is read inside the launcher, after the gate and the extension script.
    const result = await run(
      [built('marketplace', 'dist', 'standalone.mjs')],
      { ...isolated(root), ZCODE_ADVISOR_COMPOSER: '0' },
      '',
    )
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /Composer is disabled/)
  },
)
