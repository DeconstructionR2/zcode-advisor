import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Resolver } from 'node:dns/promises'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import https from 'node:https'
import { Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { distinctEffort, request, type RequestOptions } from '../src/core/provider-client.ts'
import { MAX_RETRY_AFTER_MS } from '../src/core/network.ts'
import { canAdvise, capabilities, fallbackEffort, plannedMaxTokens } from '../src/core/reasoning.ts'
import { serialize } from '../src/core/transcript-serializer.ts'
import { wireOption } from '../src/ui/reasoning-ui.ts'
import type { Block, Effort, Model, Protocol, Provider } from '../src/core/types.ts'

const marker = randomUUID()
const model: Model = {
  id: 'reviewer',
  contextWindow: 128000,
  supportsImages: true,
  efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
}
const blocks: Block[] = [
  { type: 'text', text: 'history', cache: true },
  { type: 'image', mime: 'image/png', data: 'YQ==' },
  { type: 'text', text: 'note' },
]
const ok = { choices: [{ message: { content: 'answer' } }] }
const base = 'https://api.example.com:8443/gateway/v1/'

function call(
  protocol: Protocol,
  options: {
    baseURL?: string
    model?: Partial<Model>
    effort?: Effort
    blocks?: Block[]
    signal?: AbortSignal
    key?: string
    requestOptions?: RequestOptions
  } = {},
) {
  const target = { ...model, ...options.model }
  const provider: Provider = {
    id: 'p',
    name: 'p',
    baseURL: options.baseURL ?? base,
    protocol,
    models: [target],
  }
  return request(
    provider,
    target,
    options.effort,
    options.key ?? marker,
    { system: 'rules', blocks: options.blocks ?? blocks },
    options.signal ?? new AbortController().signal,
    options.requestOptions,
  )
}

// Every test replaces both protocols and both address families before calling
// request. No real sockets, provider credentials, DNS queries or loopback servers.
function transport(t: TestContext) {
  // Payload and direct DNS tests must not depend on the developer's shell proxy.
  const env = { ...process.env, no_proxy: '*', NO_PROXY: '*' }
  t.mock.property(process, 'env', env)
  const wire = {
    v4: ['8.8.8.8'],
    v6: ['2606:4700:4700::1111'],
    key: String(marker),
    status: 200,
    headers: {} as Record<string, string | string[]>,
    reply: ok as unknown,
    requests: 0,
    lookups: 0,
    secure: false,
    path: '',
    host: '',
    address: '',
    sni: '',
    auth: '',
    body: {} as Record<string, any>,
    wait: false,
    failure: undefined as Error | undefined,
    started: () => {},
  }
  t.mock.method(Resolver.prototype, 'resolve4', async () => {
    wire.lookups++
    return wire.v4
  })
  t.mock.method(Resolver.prototype, 'resolve6', async () => {
    wire.lookups++
    return wire.v6
  })
  function stub(secure: boolean) {
    return (options: https.RequestOptions, respond: (stream: Readable) => void) => {
      const headers = options.headers as http.OutgoingHttpHeaders
      wire.requests++
      wire.secure = secure
      wire.path = String(options.path)
      wire.address = String(options.hostname)
      wire.host = String(headers.host)
      wire.sni = options.servername ?? ''
      assert.equal(options.agent, false)
      assert.equal(options.method, 'POST')
      if (secure) assert.equal(options.rejectUnauthorized, true)
      assert.equal(headers['content-type'], 'application/json')
      assert.ok(!wire.path.includes(wire.key))
      const auth = [
        headers.authorization === `Bearer ${wire.key}` && 'bearer',
        headers['x-api-key'] === wire.key && headers['anthropic-version'] === '2023-06-01' && 'messages',
        headers['x-goog-api-key'] === wire.key && 'google',
      ].filter(Boolean)
      assert.equal(auth.length, 1)
      wire.auth = String(auth[0])
      const req = new EventEmitter()
      return Object.assign(req, {
        end(body: string) {
          assert.ok(!body.includes(wire.key))
          assert.equal(headers['content-length'], Buffer.byteLength(body))
          wire.body = JSON.parse(body)
          wire.started()
          if (wire.failure) return req.emit('error', wire.failure)
          if (wire.wait) {
            options.signal?.addEventListener('abort', () => req.emit('error', new Error('aborted')), {
              once: true,
            })
            return
          }
          const bytes = Buffer.from(typeof wire.reply === 'string' ? wire.reply : JSON.stringify(wire.reply))
          const stream = Readable.from([bytes.subarray(0, 1), bytes.subarray(1)])
          respond(
            Object.assign(stream, {
              statusCode: wire.status,
              headers: { location: 'http://127.0.0.1/', ...wire.headers },
            }),
          )
        },
      })
    }
  }
  t.mock.method(http, 'request', stub(false))
  t.mock.method(https, 'request', stub(true))
  return wire
}

test('Chat preserves block order, pins DNS but keeps Host and TLS identity', async (t) => {
  const w = transport(t)
  w.reply = {
    choices: [{ message: { content: ' final ', reasoning_content: 'private' } }],
    usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 80 } },
  }
  assert.deepEqual(await call('chat', { effort: 'high' }), {
    text: 'final',
    usage: { input: 100, output: 5, cached: 80 },
    usageReported: true,
  })
  assert.equal(w.lookups, 2)
  assert.equal(w.requests, 1)
  assert.equal(w.secure, true)
  assert.equal(w.address, '8.8.8.8')
  assert.equal(w.host, 'api.example.com:8443')
  assert.equal(w.sni, 'api.example.com')
  assert.equal(w.auth, 'bearer')
  assert.equal(w.path, '/gateway/v1/chat/completions')
  assert.deepEqual(w.body, {
    model: 'reviewer',
    stream: false,
    reasoning_effort: 'high',
    messages: [
      { role: 'system', content: 'rules' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'history' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,YQ==' } },
          { type: 'text', text: 'note' },
        ],
      },
    ],
  })
  w.v4 = ['127.0.0.1']
  await assert.rejects(call('chat'), { message: 'unavailable' })
  assert.equal(w.requests, 1)
})

test('Responses uses typed inputs and only visible assistant output', async (t) => {
  const w = transport(t)
  w.reply = {
    status: 'completed',
    output: [
      { type: 'reasoning', content: [{ type: 'output_text', text: 'private' }] },
      {
        type: 'message',
        content: [
          { type: 'output_text', text: 'a' },
          { type: 'output_text', text: 'b' },
        ],
      },
    ],
    usage: { input_tokens: 34, output_tokens: 8, input_tokens_details: { cached_tokens: 13 } },
  }
  assert.deepEqual(await call('responses', { baseURL: base + 'chat/completions', effort: 'xhigh' }), {
    text: 'ab',
    usage: { input: 34, output: 8, cached: 13 },
    usageReported: true,
  })
  assert.equal(w.path, '/gateway/v1/responses')
  assert.equal(w.auth, 'bearer')
  assert.deepEqual(w.body, {
    model: 'reviewer',
    stream: false,
    store: false,
    instructions: 'rules',
    reasoning: { effort: 'xhigh' },
    input: [
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'history' },
          { type: 'input_image', image_url: 'data:image/png;base64,YQ==' },
          { type: 'input_text', text: 'note' },
        ],
      },
    ],
  })
  w.reply = { output_text: 'plain' }
  assert.equal((await call('responses')).text, 'plain')
  assert.ok(!('reasoning' in w.body))
})

test('Messages protocols apply explicit cache boundaries and normalize reads and writes', async (t) => {
  const w = transport(t)
  w.reply = {
    content: [
      { type: 'thinking', text: 'private' },
      { type: 'text', text: 'answer' },
    ],
    usage: { input_tokens: 7, cache_read_input_tokens: 10, cache_creation_input_tokens: 3, output_tokens: 4 },
  }
  for (const protocol of ['anthropic', 'minimax-anthropic'] as const) {
    const baseURL = protocol === 'anthropic' ? base + 'messages/' : 'https://api.example.com/anthropic'
    assert.deepEqual(await call(protocol, { baseURL, effort: 'max' }), {
      text: 'answer',
      usage: { input: 20, output: 4, cached: 10 },
      usageReported: true,
    })
    assert.equal(w.auth, 'messages')
    assert.equal(w.path, protocol === 'anthropic' ? '/gateway/v1/messages' : '/anthropic/v1/messages')
    assert.equal(w.body.system, 'rules')
    assert.deepEqual(w.body.output_config, { effort: 'max' })
    assert.deepEqual(w.body.thinking, { type: 'adaptive' })
    assert.equal(w.body.max_tokens, 24576 + 8192)
    assert.deepEqual(w.body.messages[0].content, [
      { type: 'text', text: 'history', cache_control: { type: 'ephemeral' } },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YQ==' } },
      { type: 'text', text: 'note' },
    ])
  }
  await call('anthropic', {
    model: { mapping: 'thinking' },
    effort: 'high',
    blocks: Array.from({ length: 6 }, (_, i) => ({ type: 'text', text: String(i), cache: true })),
  })
  assert.deepEqual(
    w.body.messages[0].content.map((b: object) => 'cache_control' in b),
    [false, false, true, true, true, true],
  )
  assert.equal(w.body.thinking.type, 'enabled')
  assert.ok(w.body.max_tokens > w.body.thinking.budget_tokens)
  assert.ok(!('output_config' in w.body))
})

test('MiniMax and Kimi: thinking switches, explicit effort, no image leakage', async (t) => {
  const w = transport(t)
  w.reply = {
    choices: [{ message: { content: '<think>private</think>ok' } }],
    usage: { cached_tokens: 5, prompt_tokens: 8 },
  }
  assert.deepEqual(await call('minimax', { effort: 'xhigh', model: { supportsImages: false } }), {
    text: 'ok',
    usage: { input: 8, output: 0, cached: 5 },
    usageReported: true,
  })
  assert.equal(w.body.reasoning_effort, 'xhigh')
  assert.equal(w.body.reasoning_split, true)
  assert.deepEqual(w.body.messages[1].content, [
    { type: 'text', text: 'history' },
    { type: 'text', text: 'note' },
  ])
  await call('kimi', { effort: 'medium' })
  assert.deepEqual(w.body.thinking, { type: 'enabled' })
  assert.ok(!('reasoning_effort' in w.body))
  await call('kimi', { effort: 'medium', model: { mapping: 'effort' } })
  assert.equal(w.body.reasoning_effort, 'medium')
  await call('minimax', { effort: 'high', model: { mapping: 'thinking' } })
  assert.deepEqual(w.body.thinking, { type: 'adaptive' })
  for (const override of [{ mapping: 'none' as const }, { efforts: [] }]) {
    await call('chat', { effort: 'low', model: override })
    assert.ok(!('reasoning_effort' in w.body) && !('thinking' in w.body))
  }
})

test('Gemini POST uses header auth, encoded model, thought-free parts and complete usage', async (t) => {
  const w = transport(t)
  w.reply = {
    candidates: [{ content: { parts: [{ thought: true, text: 'private' }, { text: 'visible' }] } }],
    usageMetadata: {
      promptTokenCount: 30,
      candidatesTokenCount: 5,
      thoughtsTokenCount: 4,
      cachedContentTokenCount: 10,
    },
  }
  assert.deepEqual(
    await call('gemini', {
      baseURL: 'https://api.example.com',
      model: { id: 'models/gemini-3' },
      effort: 'high',
    }),
    { text: 'visible', usage: { input: 30, output: 9, cached: 10 }, usageReported: true },
  )
  assert.equal(w.auth, 'google')
  assert.equal(w.path, '/v1beta/models/gemini-3:generateContent')
  assert.deepEqual(
    { ...w.body },
    {
      systemInstruction: { parts: [{ text: 'rules' }] },
      contents: [
        {
          role: 'user',
          parts: [
            { text: 'history' },
            { inlineData: { mimeType: 'image/png', data: 'YQ==' } },
            { text: 'note' },
          ],
        },
      ],
      generationConfig: { thinkingConfig: { thinkingLevel: 'HIGH' } },
    },
  )
  await call('gemini', { model: { id: 'gemini-2.5/a?b' }, effort: 'low' })
  assert.equal(w.path, '/gateway/v1/models/gemini-2.5%2Fa%3Fb:generateContent')
  assert.ok(w.body.generationConfig.thinkingConfig.thinkingBudget > 0)
})

test('explicit loopback gateways use the exact local address; TUN answers retain origin identity', async (t) => {
  const w = transport(t)
  for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
    await call('chat', { baseURL: `http://${host}:8787/v1` })
    assert.equal(w.address, host === '[::1]' ? '::1' : '127.0.0.1')
    assert.equal(w.host, `${host}:8787`)
    assert.equal(w.path, '/v1/chat/completions')
  }
  assert.equal(w.lookups, 0)
  for (const ip of ['198.18.0.1', '198.19.255.254']) {
    w.v4 = [ip]
    await call('chat')
    assert.equal(w.address, ip)
    assert.equal(w.sni, 'api.example.com')
    assert.equal(w.host, 'api.example.com:8443')
  }
  for (const ip of ['169.254.169.254', '168.63.129.16', '100.100.100.200', '127.0.0.1', '192.168.1.1']) {
    w.v4 = ['198.18.0.1', ip]
    await assert.rejects(call('chat'), { message: 'unavailable' })
  }
  assert.equal(w.requests, 5)
})

test('IPv6 fake-IP answers pass only beside an all-fake IPv4 answer; every other non-public AAAA answer refuses', async (t) => {
  const w = transport(t)
  // A TUN fake-IP DNS that also answers AAAA from its IPv6 pools, or with a
  // public address, keeps the origin identity and connects over the IPv4 fake.
  for (const ip of ['fc00::5', 'fdfe:dcba:9876::5', '2606:4700:4700::1111']) {
    w.v4 = ['198.18.0.5']
    w.v6 = [ip]
    await call('chat')
    assert.equal(w.address, '198.18.0.5')
    assert.equal(w.sni, 'api.example.com')
    assert.equal(w.host, 'api.example.com:8443')
  }
  const before = w.requests
  for (const [v4, v6] of [
    // The cloud metadata endpoint is inside fc00::/7 but outside both pools.
    [['198.18.0.5'], ['fd00:ec2::254']],
    [['198.18.0.5'], ['::1']],
    [['198.18.0.5'], ['fe80::1']],
    [['198.18.0.5'], ['::ffff:169.254.169.254']],
    // fc00::/7 outside fc00::/18, and the edge of fc00::/18.
    [['198.18.0.5'], ['fdff::1']],
    [['198.18.0.5'], ['fc40::1']],
    // The two pools themselves are not enough without an all-fake IPv4 answer.
    [[], ['fc00::5']],
    [['93.184.216.34'], ['fc00::5']],
    [['93.184.216.34'], ['fdfe:dcba:9876::5']],
    [['198.18.0.5', '93.184.216.34'], ['fc00::5']],
  ] as const) {
    w.v4 = [...v4]
    w.v6 = [...v6]
    await assert.rejects(call('chat'), { message: 'unavailable' }, `${v4} + ${v6}`)
  }
  assert.equal(w.requests, before)
  // Literals never reach DNS, whatever family or pool they name.
  const lookups = w.lookups
  for (const host of ['[fc00::1]', '[fc00::5]', '[fdfe:dcba:9876::5]', '[fd00:ec2::254]', '[198.18.0.5]']) {
    await assert.rejects(call('chat', { baseURL: `http://${host}/v1` }), { message: 'unavailable' }, host)
  }
  assert.equal(w.lookups, lookups)
  assert.equal(w.requests, before)
})

test('unsafe base URLs and unconfigured non-public IPs fail before DNS or transport', async (t) => {
  const w = transport(t)
  for (const baseURL of [
    'not a url',
    'file:///etc',
    'ftp://api.example.com',
    'https://user@api.example.com',
    base + '?a=b',
    base + '#fragment',
    ...[
      'localhost.',
      'sub.localhost.',
      'host.local',
      'gateway.internal',
      'printer',
      '0',
      '127.1',
      '0x7f000001',
      '10.1.2.3',
      '100.64.0.1',
      '169.254.169.254',
      '172.31.0.1',
      '192.168.0.1',
      '192.0.2.1',
      '198.18.1.2',
      '198.51.100.1',
      '203.0.113.1',
      '224.0.0.1',
      '255.255.255.255',
      '[::]',
      '[fd00:ec2::254]',
      '[::ffff:127.0.0.1]',
      '[::127.0.0.1]',
      '[64:ff9b::a00:1]',
      '[fc00::1]',
      '[fe80::1]',
      '[fec0::1]',
      '[ff02::1]',
      '[2001:db8::1]',
      '[2002:7f00:1::]',
      '[3fff::1]',
    ].map((host) => `http://${host}/v1`),
  ])
    await assert.rejects(call('chat', { baseURL }), { message: 'unavailable' }, baseURL)
  assert.equal(w.lookups, 0)
  assert.equal(w.requests, 0)
})

test('mixed DNS, empty DNS and private IPv6 answers cannot reach the wire; public literals skip DNS', async (t) => {
  const w = transport(t)
  w.v6.push('::1')
  await assert.rejects(call('chat'), { message: 'unavailable' })
  w.v4 = []
  w.v6 = []
  await assert.rejects(call('chat'), { message: 'unavailable' })
  assert.equal(w.requests, 0)
  await call('chat', { baseURL: 'http://[2606:4700:4700::1111]:8080/v1' })
  assert.equal(w.lookups, 4)
  assert.equal(w.secure, false)
  assert.equal(w.address, '2606:4700:4700::1111')
  assert.equal(w.host, '[2606:4700:4700::1111]:8080')
})

test('access and model HTTP errors retain the numeric status without the provider response', async (t) => {
  const w = transport(t)
  for (const status of [401, 403, 404]) {
    w.status = status
    w.reply = status === 403 ? 'Private response text' : {
      base_resp: { status_code: false },
      error: { message: 'Private response text' },
    }
    await assert.rejects(call('chat'), (err: unknown) => {
      assert.ok(err instanceof Error)
      assert.equal(err.message, 'unavailable')
      assert.deepEqual({ ...err }, { httpStatus: status })
      assert.equal(err.cause, undefined)
      return true
    })
  }
  // An application-level error in a successful HTTP response is not a 401.
  w.status = 200
  w.reply = { base_resp: { status_code: 1004 } }
  await assert.rejects(call('chat'), (err: unknown) => {
    assert.ok(err instanceof Error)
    assert.equal(err.message, 'unavailable')
    assert.ok(!('httpStatus' in err))
    return true
  })
})

test('redirects, API errors, partial and malformed replies return only normalized failures', async (t) => {
  const w = transport(t)
  const cases: [number, unknown, string][] = [
    [307, '', 'unavailable'],
    [401, marker, 'unavailable'],
    [403, '', 'unavailable'],
    [404, '', 'unavailable'],
    [429, 'busy', 'rate_limited'],
    [413, '', 'overflow'],
    [400, { error: { code: 'context_length_exceeded' } }, 'overflow'],
    [400, { error: { message: 'prompt is too long' } }, 'overflow'],
    [408, '', 'timeout'],
    [504, '', 'timeout'],
    [200, { error: { status: 'RESOURCE_EXHAUSTED' } }, 'rate_limited'],
    [200, { base_resp: { status_code: 1004 } }, 'unavailable'],
    [200, { ...ok, error: { message: marker } }, 'failed'],
    [500, marker, 'failed'],
    [200, '{', 'failed'],
    [204, '', 'failed'],
    [200, { choices: [{ message: { content: marker } }] }, 'failed'],
    [200, {}, 'failed'],
    [200, { choices: [{ message: { content: '  ' } }] }, 'empty_response'],
    [200, { choices: [{ finish_reason: 'length', message: { content: '' } }] }, 'empty_response'],
    [400, { base_resp: { status_code: 2013, status_msg: 'invalid params' } }, 'failed'],
    [400, { base_resp: { status_code: 2013, status_msg: 'context window exceeds limit' } }, 'overflow'],
    [400, { error: { code: 'content_policy_violation' } }, 'withheld'],
    [200, 'x'.repeat(4 * 1024 * 1024 + 1), 'failed'],
  ]
  for (const [status, reply, message] of cases) {
    w.status = status
    w.reply = reply
    await assert.rejects(call('chat'), { name: 'Error', message })
  }
  assert.equal(w.requests, cases.length)
  w.failure = Object.assign(new Error(marker), { code: 'ETIMEDOUT' })
  await assert.rejects(call('chat'), { message: 'timeout' })
  w.failure = new Error(marker)
  await assert.rejects(call('chat'), { message: 'unavailable' })
})

test('placeholder keys are ordinary words in advice; real keys and exact echoes still fail closed', async (t) => {
  const w = transport(t)
  w.key = 'test'
  w.reply = { choices: [{ message: { content: 'Run the test suite before pushing.' } }] }
  assert.equal((await call('chat', { key: 'test' })).text, 'Run the test suite before pushing.')
  w.reply = { choices: [{ message: { content: '  test\n' } }] }
  await assert.rejects(call('chat', { key: 'test' }), { message: 'failed' })
  // A key at the threshold is a leak wherever it appears, even inside a word.
  for (const key of ['abcdefgh', 'sk-live-1234567890']) {
    w.key = key
    w.reply = { choices: [{ message: { content: `Looks fine: x${key}x` } }] }
    await assert.rejects(call('chat', { key }), { message: 'failed' })
  }
  w.key = 'sk-live-1234567890'
  w.reply = { choices: [{ message: { content: 'Looks fine.' } }] }
  assert.equal((await call('chat', { key: w.key })).text, 'Looks fine.')
})

test('length limits flag valid partial advice without returning reasoning', async (t) => {
  const w = transport(t)
  const cases: [Protocol, unknown][] = [
    ['chat', { choices: [{ finish_reason: 'length', message: { content: 'partial' } }] }],
    ['anthropic', { stop_reason: 'max_tokens', content: [{ type: 'text', text: 'partial' }] }],
    [
      'responses',
      { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output_text: 'partial' },
    ],
    ['gemini', { candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: 'partial' }] } }] }],
  ]
  for (const [protocol, reply] of cases) {
    w.reply = reply
    assert.deepEqual(await call(protocol), {
      text: 'partial',
      truncated: true,
      usage: { input: 0, output: 0, cached: 0 },
      usageReported: false,
    })
  }
})

test('refusals and safety blocks suppress even otherwise valid text', async (t) => {
  const w = transport(t)
  const cases: [Protocol, unknown][] = [
    ['chat', { choices: [{ message: { refusal: 'refused', content: 'partial' } }] }],
    ['kimi', { choices: [{ finish_reason: 'content_filter', message: { content: 'partial' } }] }],
    ['minimax-anthropic', { stop_reason: 'refusal', content: [{ type: 'text', text: 'partial' }] }],
    ['responses', { output_text: 'partial', output: [{ type: 'message', content: [{ type: 'refusal' }] }] }],
    ['responses', { status: 'incomplete', incomplete_details: { reason: 'content_filter' } }],
    ['gemini', { candidates: [{ finishReason: 'SAFETY', content: { parts: [{ text: 'partial' }] } }] }],
    ['gemini', { promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }],
  ]
  for (const [protocol, reply] of cases) {
    w.reply = reply
    await assert.rejects(call(protocol), { message: 'withheld' })
  }
})

test('different models and pinned snapshots fail closed; canonical aliases pass', async (t) => {
  const w = transport(t)
  for (const id of ['reviewer-mini', 'other', 'reviewer-v2', 'reviewer-2026-01-01-mini']) {
    w.reply = { ...ok, model: id }
    await assert.rejects(call('chat'), { message: 'unavailable' })
  }
  w.reply = { ...ok, model: 'Reviewer-2026-01-01' }
  assert.equal((await call('chat')).text, 'answer')
  await assert.rejects(call('chat', { model: { id: 'reviewer-2025-01-01' } }), { message: 'unavailable' })
  w.reply = { model: 'reviewer-20261201', content: [{ type: 'text', text: 'valid' }] }
  assert.equal((await call('anthropic')).text, 'valid')
  w.reply = {
    modelVersion: 'gemini-2.5-flash-001',
    candidates: [{ content: { parts: [{ text: 'valid' }] } }],
  }
  assert.equal((await call('gemini', { model: { id: 'models/gemini-2.5-flash' } })).text, 'valid')
  await assert.rejects(call('gemini', { model: { id: 'gemini-2.5-pro' } }), { message: 'unavailable' })
})

test('caller cancellation before and during DNS cancels only the active resolver', async (t) => {
  const w = transport(t)
  await assert.rejects(call('chat', { signal: AbortSignal.abort(marker) }), { message: 'cancelled' })
  assert.equal(w.lookups, 0)
  let rejectDNS: (err: Error) => void
  const pending = new Promise<string[]>((_, reject) => {
    rejectDNS = reject
  })
  t.mock.method(Resolver.prototype, 'resolve4', () => pending)
  const cancel = t.mock.method(Resolver.prototype, 'cancel', () => rejectDNS(new Error(marker)))
  const controller = new AbortController()
  const result = call('chat', { signal: controller.signal })
  controller.abort(marker)
  await assert.rejects(result, { message: 'cancelled' })
  assert.equal(cancel.mock.callCount(), 1)
  assert.equal(w.requests, 0)
})

test('transport propagates cancellation and distinguishes whole-call deadlines', async (t) => {
  const w = transport(t)
  w.wait = true
  const controller = new AbortController()
  w.started = () => queueMicrotask(() => controller.abort())
  await assert.rejects(call('chat', { signal: controller.signal }), { message: 'cancelled' })
  // AbortSignal.timeout uses an unref'd timer, unlike a real in-flight socket.
  const keepAlive = setTimeout(() => {}, 1000)
  try {
    await assert.rejects(call('chat', { signal: AbortSignal.timeout(10) }), { message: 'timeout' })
  } finally {
    clearTimeout(keepAlive)
  }
  assert.equal(w.requests, 2)
})

test('an address of the other family in a DNS answer is judged on its own terms', async (t) => {
  const w = transport(t)
  // An IPv4 fake address reported among the AAAA answers is a public fake-IP
  // route of the IPv4 family: the request proceeds over the IPv4 route.
  w.v4 = ['198.18.0.5']
  w.v6 = ['198.18.0.5']
  await call('chat')
  assert.equal(w.address, '198.18.0.5')
  assert.equal(w.requests, 1)
  // The reverse, an IPv6 pool address among the A answers, proves nothing and is refused.
  w.v4 = ['fc00::5']
  w.v6 = []
  await assert.rejects(call('chat'), { message: 'unavailable' })
  assert.equal(w.requests, 1)
})

test('Anthropic switch mapping keeps compatible gateways but claude-* sends budget_tokens', async (t) => {
  const w = transport(t)
  w.reply = { content: [{ type: 'text', text: 'answer' }] }
  await call('anthropic', {
    model: { id: 'claude-sonnet-4-5', mapping: 'switch' },
    effort: 'high',
  })
  assert.deepEqual(w.body.thinking, { type: 'enabled', budget_tokens: 8192 })
  assert.equal(w.body.max_tokens, 8192 + 4096)
  assert.ok(w.body.max_tokens > w.body.thinking.budget_tokens)
  assert.ok(!('output_config' in w.body))

  await call('anthropic', {
    model: { id: 'glm-5', mapping: 'switch' },
    effort: 'high',
  })
  assert.deepEqual(w.body.thinking, { type: 'enabled' })
  assert.ok(!('budget_tokens' in w.body.thinking))
  assert.equal(w.body.max_tokens, 8192)

  await call('minimax-anthropic', {
    model: { id: 'claude-sonnet-4-5', mapping: 'switch' },
    effort: 'high',
  })
  assert.deepEqual(w.body.thinking, { type: 'adaptive' })

  const claude: Model = { ...model, id: 'claude-sonnet-4-5', mapping: 'switch' }
  const compatible: Model = { ...model, id: 'glm-5', mapping: 'switch' }
  assert.equal(wireOption('anthropic', claude, 'high').field, 'thinking.budget_tokens')
  assert.equal(wireOption('anthropic', compatible, 'high').field, 'thinking.type = enabled')
})

test('adaptive effort scales max_tokens with contextWindow clamping, and disableThinking disables reasoning cleanly', async (t) => {
  const w = transport(t)
  w.reply = { content: [{ type: 'text', text: 'answer' }] }
  for (const [effort, expected] of [
    ['low', 1024 + 8192],
    ['medium', 4096 + 8192],
    ['high', 8192 + 8192],
    ['xhigh', 16384 + 8192],
    ['max', 24576 + 8192],
  ] as const) {
    await call('minimax-anthropic', { effort, model: { contextWindow: 1_000_000 } })
    assert.equal(w.body.max_tokens, expected)
    assert.deepEqual(w.body.thinking, { type: 'adaptive' })
    assert.deepEqual(w.body.output_config, { effort })
    assert.equal(plannedMaxTokens('minimax-anthropic', { ...model, contextWindow: 1_000_000 }, effort), expected)
  }
  await call('anthropic', { effort: 'max', model: { contextWindow: 32_000 } })
  assert.equal(w.body.max_tokens, 16_000)
  await call('anthropic', { effort: 'max', model: { contextWindow: 8_192 } })
  assert.equal(w.body.max_tokens, 8_192)
  await call('anthropic', { effort: undefined })
  assert.equal(w.body.max_tokens, 8_192)
  assert.ok(!('thinking' in w.body) && !('output_config' in w.body))

  // Retry helper can explicitly disable thinking on reasoning-capable Anthropic/MiniMax models.
  await call('minimax-anthropic', { effort: undefined, requestOptions: { disableThinking: true } })
  assert.deepEqual(w.body.thinking, { type: 'disabled' })
  assert.equal(w.body.max_tokens, 8_192)
  assert.ok(!('output_config' in w.body))

  // Auto-thinking Claude 5+, mapping=none and non-reasoning models do not receive thinking.disabled.
  for (const override of [{ id: 'claude-opus-5' }, { mapping: 'none' as const }, { efforts: [] }]) {
    await call('anthropic', { effort: undefined, model: override, requestOptions: { disableThinking: true } })
    assert.ok(!('thinking' in w.body))
  }
})

test('thinking-only and empty protocol responses throw empty_response with usage; 400 max_tokens marks retryable', async (t) => {
  const w = transport(t)
  const emptyCases: [Protocol, unknown, boolean, { input: number; output: number; cached: number } | undefined][] = [
    [
      'minimax-anthropic',
      {
        stop_reason: 'max_tokens',
        content: [{ type: 'thinking', thinking: 'long chain of thought' }],
        usage: { input_tokens: 46685, cache_read_input_tokens: 20992, output_tokens: 8192 },
      },
      true,
      { input: 67677, output: 8192, cached: 20992 },
    ],
    [
      'anthropic',
      {
        stop_reason: 'end_turn',
        content: [{ type: 'thinking', thinking: 'only reasoning' }],
      },
      false,
      undefined,
    ],
    [
      'chat',
      {
        choices: [{ finish_reason: 'length', message: { content: '<think>unclosed reasoning' } }],
        usage: { prompt_tokens: 500, completion_tokens: 8192 },
      },
      true,
      { input: 500, output: 8192, cached: 0 },
    ],
    [
      'responses',
      {
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        output: [{ type: 'reasoning', content: [] }],
        usage: { input_tokens: 100, output_tokens: 4096 },
      },
      true,
      { input: 100, output: 4096, cached: 0 },
    ],
    [
      'gemini',
      {
        candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ thought: true, text: 'private' }] } }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 0, thoughtsTokenCount: 8192 },
      },
      true,
      { input: 100, output: 8192, cached: 0 },
    ],
  ]
  for (const [protocol, reply, truncated, usage] of emptyCases) {
    w.status = 200
    w.reply = reply
    let caught: unknown
    try {
      await call(protocol, { effort: 'max' })
    } catch (err) {
      caught = err
    }
    assert.ok(caught instanceof Error, protocol)
    assert.equal(caught.message, 'empty_response', protocol)
    assert.equal(Boolean((caught as { truncated?: boolean }).truncated), truncated, protocol)
    assert.deepEqual((caught as { usage?: unknown }).usage, usage, protocol)
  }

  // HTTP 400 rejecting elevated max_tokens remains normalized as failed but marks retryableMaxTokens.
  w.status = 400
  w.reply = { error: { type: 'invalid_request_error', message: 'max_tokens: 32768 > 8192' } }
  let rejected: unknown
  try {
    await call('anthropic', { effort: 'max' })
  } catch (err) {
    rejected = err
  }
  assert.ok(rejected instanceof Error)
  assert.equal(rejected.message, 'failed')
  assert.equal((rejected as { retryableMaxTokens?: boolean }).retryableMaxTokens, true)

  // fallbackEffort never violates same-model distinctness.
  const provider: Provider = { id: 'p', name: 'p', baseURL: base, protocol: 'minimax-anthropic', models: [model] }
  assert.equal(fallbackEffort(provider, model, 'max', { provider: 'other', model: 'm' }), undefined)
  assert.equal(fallbackEffort(provider, model, 'max', { provider: 'p', model: 'reviewer' }), 'high')
  assert.equal(fallbackEffort(provider, model, 'high', { provider: 'p', model: 'reviewer' }), null)
  assert.equal(fallbackEffort(provider, model, 'max', { provider: 'p', model: 'reviewer', effort: 'medium' }), 'low')
  assert.equal(fallbackEffort(provider, model, undefined, { provider: 'other', model: 'm' }), null)
})

test('negative, fractional and unsafe usage counts are ignored, but a reported zero counts', async (t) => {
  const wire = transport(t)
  wire.reply = {
    ...ok,
    usage: { prompt_tokens: -1, completion_tokens: 1.5, cached_tokens: Number.MAX_SAFE_INTEGER + 1 },
  }
  const invalid = await call('chat')
  assert.deepEqual(invalid.usage, { input: 0, output: 0, cached: 0 })
  assert.equal(invalid.usageReported, false)
  wire.reply = { ...ok, usage: { prompt_tokens: 0 } }
  assert.equal((await call('chat')).usageReported, true)
})

test('provider rejects multiline credentials before resolving the destination', async (t) => {
  const wire = transport(t)
  for (const separator of ['\r', '\n']) {
    wire.key = 'first' + separator + 'second'
    await assert.rejects(call('chat', { key: wire.key }), /unavailable/)
  }
  assert.equal(wire.lookups, 0)
  assert.equal(wire.requests, 0)
})

test('provider rejects whitespace in the API path before URL normalization', async (t) => {
  const wire = transport(t)
  await assert.rejects(call('chat', { baseURL: base + 'invalid path' }), /unavailable/)
  assert.equal(wire.lookups, 0)
  assert.equal(wire.requests, 0)
})

test('auto-thinking Claude models accept effort without an explicit thinking switch', async (t) => {
  const wire = transport(t)
  wire.reply = { content: [{ type: 'text', text: 'answer' }] }
  await call('anthropic', { model: { id: 'claude-opus-5' }, effort: 'high' })
  assert.deepEqual(wire.body.output_config, { effort: 'high' })
  assert.ok(!Object.hasOwn(wire.body, 'thinking'))
})

test('Gemini retains one configured HIGH alias when high itself is absent', () => {
  assert.deepEqual(capabilities('gemini', { ...model, efforts: ['low', 'xhigh', 'max'] }), {
    kind: 'tiers',
    levels: ['low', 'xhigh'],
  })
})

test('transient HTTP errors retain numeric httpStatus and capped Retry-After without leaking headers or bodies', async (t) => {
  const wire = transport(t)
  for (const [status, expectedMessage] of [
    [408, 'timeout'],
    [429, 'rate_limited'],
    [502, 'failed'],
    [503, 'failed'],
    [504, 'timeout'],
  ] as const) {
    wire.status = status
    wire.headers = { 'retry-after': '2', 'x-secret-debug': marker }
    wire.reply = { error: { message: 'Private upstream failure' } }
    await assert.rejects(call('chat'), (err: unknown) => {
      assert.ok(err instanceof Error)
      assert.equal(err.message, expectedMessage)
      assert.deepEqual({ ...err }, { httpStatus: status, retryAfterMs: 2000 })
      return true
    })
  }
  // Excessive numeric Retry-After and future HTTP-date are capped to MAX_RETRY_AFTER_MS.
  wire.status = 429
  wire.headers = { 'retry-after': '120' }
  wire.reply = 'busy'
  await assert.rejects(call('chat'), (err: unknown) => {
    assert.ok(err instanceof Error)
    assert.deepEqual({ ...err }, { httpStatus: 429, retryAfterMs: MAX_RETRY_AFTER_MS })
    return true
  })
  wire.headers = { 'retry-after': new Date(Date.now() + 60_000).toUTCString() }
  await assert.rejects(call('chat'), (err: unknown) => {
    assert.ok(err instanceof Error)
    assert.deepEqual({ ...err }, { httpStatus: 429, retryAfterMs: MAX_RETRY_AFTER_MS })
    return true
  })
  wire.headers = { 'retry-after': '0' }
  await assert.rejects(call('chat'), (err: unknown) => {
    assert.ok(err instanceof Error)
    assert.deepEqual({ ...err }, { httpStatus: 429, retryAfterMs: 0 })
    return true
  })
  wire.headers = { 'retry-after': 'invalid-value' }
  await assert.rejects(call('chat'), (err: unknown) => {
    assert.ok(err instanceof Error)
    assert.deepEqual({ ...err }, { httpStatus: 429 })
    return true
  })
  // Deterministic 400 and 500 never attach transient httpStatus or retryAfterMs.
  for (const status of [400, 500]) {
    wire.status = status
    wire.headers = { 'retry-after': '2' }
    wire.reply = { error: { message: 'bad request' } }
    await assert.rejects(call('chat'), (err: unknown) => {
      assert.ok(err instanceof Error)
      assert.equal(err.message, 'failed')
      assert.deepEqual({ ...err }, {})
      return true
    })
  }
})

test('Anthropic request places cache_control on the stable omitted head block when keptTail === 1', async (t) => {
  const wire = transport(t)
  wire.reply = { content: [{ type: 'text', text: 'Reviewed.' }] }
  const build = (count: number) => ({
    system: ['A'],
    askUser: false,
    messages: Array.from({ length: count }, (_, i) => ({
      id: i === 0 ? 'task' : `m${i}`,
      role: i === 0 ? ('user' as const) : ('assistant' as const),
      blocks: [{ type: 'text' as const, text: String(i).padStart(4, '0') + 'x'.repeat(1196) }],
    })),
  })
  const boundaries: string[] = ['task']
  const headParts: unknown[] = []
  for (const count of [10, 11, 12]) {
    const serialized = serialize(build(count), {
      kind: 'tool',
      supportsImages: false,
      contextWindow: 3100,
      boundaries,
    })
    assert.equal(serialized.overflow, false)
    boundaries.push(serialized.boundary)
    await call('anthropic', {
      blocks: [
        { type: 'text', text: 'Write your response in English.\n' },
        ...serialized.blocks,
        { type: 'text', text: '\nReminder: English.' },
      ],
    })
    const content = wire.body.messages[0].content as Array<Record<string, unknown>>
    // content[0] = English prefix, content[1] = head + static marker (cache_control),
    // content[2] = single kept tail message (cache_control), content[3] = trailer (uncached).
    assert.deepEqual(content[1]?.cache_control, { type: 'ephemeral' })
    assert.match(String(content[1]?.text), /\[\.\.\. earlier messages omitted \.\.\.\]/)
    assert.equal(content[3]?.cache_control, undefined)
    assert.match(String(content[3]?.text), new RegExp(`\\[omitted ${count - 2} earlier messages\\]`))
    headParts.push(content[1])
  }
  assert.deepEqual(headParts[1], headParts[0])
  assert.deepEqual(headParts[2], headParts[0])
})
