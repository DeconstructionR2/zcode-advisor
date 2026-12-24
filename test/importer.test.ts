import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { config, deleteProvider, saveProvider, secrets, select } from '../src/core/config.ts'
import { importProviders } from '../src/core/importer.ts'
import { capabilities, reasoning } from '../src/core/reasoning.ts'
import { Store } from '../src/core/state-ledger.ts'

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'advisor-import-'))
  const store = new Store(join(root, 'data'), join(root, 'host'))
  t.after(() => {
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  const host = join(store.home, 'v2')
  function put(file: string, value: unknown) {
    const path = join(host, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value))
    return path
  }
  function modern(providerRules: unknown[], modelConfigRules: unknown = {}, providerOrder: string[] = []) {
    return put('provider_config.json', {
      schemaVersion: 1,
      config: { providerOrder, providerConfigRules: { providerRules }, modelConfigRules },
    })
  }
  function legacy(provider: unknown) {
    return put('config.json', { provider })
  }
  return { store, put, modern, legacy, run: () => importProviders(store) }
}

const baseUrl = 'https://gateway.invalid/v1'
const api = { type: 'openai-chat-completions', baseUrl }
function rule(providerId: string, extra: Record<string, unknown> = {}) {
  return { providerId, config: { personalModelIds: ['first'], api, ...extra } }
}
const auth = (apiKey: string) => ({ type: 'api-key', apiKey })
const old = (apiKey: string, baseURL = baseUrl) => ({
  kind: 'openai-compatible',
  options: { baseURL, apiKey },
  models: { first: {} },
})

test('v2: ordered, enabled model membership, manual and partial rules; no raw fields escape', (t) => {
  const { store, modern, run } = fixture(t)
  const source = modern(
    [
      { ...rule('second', { access: auth('synthetic-second') }), providerName: 'Provider two' },
      rule('first', {
        api: { ...api, type: 'openai-responses', headers: { Authorization: 'synthetic-header' } },
        access: auth('synthetic-first'),
        personalModelIds: ['a', 'b', 'c', 'a'],
        modelOrder: ['b', 'missing', 'b', 'c'],
      }),
      { ...rule('disabled'), enabled: false },
      rule('hidden', { visibility: 'hidden' }),
    ],
    {
      providerModelRules: [
        { providerId: 'first', modelId: 'c', config: { enabled: false } },
        { providerId: 'first', modelId: 'a', config: { properties: { contextWindow: 64000 } } },
        { providerId: 'second', modelId: 'a', config: { enabled: false } },
      ],
      manualProviderModelRules: [
        {
          providerId: 'first',
          modelId: 'b',
          config: {
            properties: { contextWindow: 32000, inputFormat: { supportsImage: true } },
            optionSpecs: {
              reasoningLevel: {
                values: ['off', 'high', 'low', 'high', 'x-high', 'max'],
                map: 'synthetic-map',
              },
            },
          },
        },
      ],
    },
    ['first', 'second'],
  )
  const before = readFileSync(source)
  const summary = run()
  assert.equal(summary, '新增 2 个供应商、3 个模型；跳过 3 项；0 个供应商缺少凭据。')
  const c = config(store)
  assert.deepEqual(
    c.providers.map((p) => p.id),
    ['first', 'second'],
  )
  assert.equal(c.providers[1].name, 'Provider two')
  assert.equal(c.providers[0].protocol, 'responses')
  assert.deepEqual(c.providers[0].models, [
    { id: 'b', contextWindow: 32000, supportsImages: true, efforts: ['low', 'high', 'xhigh', 'max'] },
    { id: 'a', contextWindow: 64000, supportsImages: false, efforts: [] },
  ])
  assert.equal(secrets(store).first === 'synthetic-first', true)
  assert.equal(readFileSync(store.file('config.json'), 'utf8').includes('synthetic-'), false)
  assert.ok(readFileSync(source).equals(before))
})

test('legacy runtime kinds, provider/model aliases, reasoning variants, image inputs and tombstones', (t) => {
  const { store, legacy, run } = fixture(t)
  const path = legacy({
    alias: {
      ...old('{env:ADVISOR_SYNTHETIC_UNSET_581}'),
      id: 'actual',
      kind: 'openai',
      name: 'Display',
      apiFormat: 'anthropic-messages',
      models: {
        nickname: {
          id: 'wire',
          limit: { context: 128000 },
          modalities: { input: ['text', 'image'] },
          reasoning: { variants: ['soft', 'high', 'off'], aliases: { soft: 'low' } },
        },
        removed: { zcode: { deleted: true } },
        disabled: { disabledReason: 'unavailable' },
      },
    },
    another: {
      npm: '@ai-sdk/anthropic',
      api: 'https://messages.invalid',
      models: { a: { name: 'A', reasoning: false } },
    },
    skipped: { ...old('synthetic-old'), enabled: false },
    older: {
      endpoints: { baseURL: 'https://other.invalid', paths: { 'openai-compatible': '/v1/chat/completions' } },
      models: {
        b: {
          reasoningSpec: { levels: { medium: {}, max: {} } },
          modelIdByKind: { 'openai-compatible': 'mapped' },
        },
      },
    },
  })
  const before = readFileSync(path)
  const summary = run()
  const providers = config(store).providers
  assert.deepEqual(
    providers.map((p) => [p.id, p.protocol]),
    [
      ['actual', 'chat'],
      ['another', 'anthropic'],
      ['older', 'chat'],
    ],
  )
  assert.deepEqual(providers[0].models, [
    { id: 'wire', name: 'nickname', contextWindow: 128000, supportsImages: true, efforts: ['low', 'high'] },
  ])
  assert.equal(providers[1].models[0].name, 'A')
  assert.deepEqual(providers[2].models[0].efforts, ['medium', 'max'])
  assert.equal(providers[2].models[0].id, 'mapped')
  assert.equal(secrets(store).actual === '${ADVISOR_SYNTHETIC_UNSET_581}', true)
  assert.match(summary, /3 个供应商缺少凭据，请手动填写/)
  assert.doesNotMatch(summary, /actual|synthetic|ADVISOR|invalid|Display/i)
  assert.ok(readFileSync(path).equals(before))
})

test('legacy openai defaults to chat outside the official host; explicit Responses kinds win', (t) => {
  const { store, legacy, run } = fixture(t)
  legacy({
    deepseek: {
      kind: 'openai',
      endpoints: { baseURL: 'https://api.deepseek.com', paths: { openai: '/v1' } },
      models: { alias: { modelIdByKind: { openai: 'deepseek-chat' } } },
    },
    official: { ...old('synthetic-official', 'https://api.openai.com/v1'), kind: 'openai' },
    proxy: { ...old('synthetic-proxy', 'https://proxy.api.openai.com/v1'), kind: 'openai' },
    explicit: { ...old('synthetic-explicit'), kind: 'openai-responses' },
    short: { ...old('synthetic-short'), kind: 'responses' },
  })
  assert.match(run(), /新增 5 个供应商/)
  const { providers } = config(store)
  assert.deepEqual(
    providers.map((p) => [p.id, p.protocol]),
    [
      ['deepseek', 'chat'],
      ['official', 'responses'],
      ['proxy', 'chat'],
      ['explicit', 'responses'],
      ['short', 'responses'],
    ],
  )
  assert.equal(providers[0].baseURL, 'https://api.deepseek.com/v1')
  assert.equal(providers[0].models[0].id, 'deepseek-chat')
})

test('MiniMax China hosts select the adapter without a family hint; explicit adapters survive', (t) => {
  const { store, modern, legacy, run } = fixture(t)
  const china = 'https://api.minimaxi.com/anthropic'
  legacy({
    custom: { kind: 'anthropic', options: { baseURL: china }, models: { 'MiniMax-M2': {} } },
  })
  modern([
    rule('messages', { api: { type: 'anthropic-messages', baseUrl: china } }),
    rule('compatible', { api: { ...api, baseUrl: 'https://api.minimaxi.com/v1' } }),
    rule('global', { api: { ...api, baseUrl: 'https://api.minimax.io/v1' } }),
    rule('explicit-chat', { api: { type: 'minimax', baseUrl } }),
    rule('explicit-messages', { api: { type: 'minimax-anthropic', baseUrl } }),
  ])
  assert.match(run(), /新增 6 个供应商/)
  assert.deepEqual(
    config(store).providers.map((p) => [p.id, p.protocol]),
    [
      ['messages', 'minimax-anthropic'],
      ['compatible', 'minimax'],
      ['global', 'minimax'],
      ['explicit-chat', 'minimax'],
      ['explicit-messages', 'minimax-anthropic'],
      ['custom', 'minimax-anthropic'],
    ],
  )
})

test('resync skips a previously imported protocol mismatch even at the same URL', (t) => {
  const { store, legacy, run } = fixture(t)
  const baseURL = 'https://api.deepseek.com/v1'
  legacy({ deepseek: { ...old('synthetic-original', baseURL), kind: 'responses' } })
  assert.match(run(), /新增 1 个供应商/)
  const before = config(store)
  legacy({
    deepseek: { ...old('synthetic-replacement', baseURL), kind: 'openai', models: { second: {} } },
  })
  assert.match(run(), /新增 0 个供应商、0 个模型；跳过 1 项/)
  assert.deepEqual(config(store), before)
  assert.equal(secrets(store).deepseek, 'synthetic-original')
})

test('template cache and account overlay: order, model/API/site/template rules and manual overrides', (t) => {
  const { store, put, modern, run } = fixture(t)
  const cache = {
    schemaVersion: 1,
    revision: 2,
    config: {
      providerConfigRules: {
        templateRules: [
          {
            templateId: 'tpl',
            templateNameMap: { 'zh-CN': '目录' },
            config: { api, builtinModelIds: ['a', 'b'] },
          },
        ],
        providerRules: [
          {
            providerId: 'account:demo',
            config: { api, access: { type: 'zhipu-account' }, builtinModelIds: ['acct'] },
          },
        ],
      },
      modelConfigRules: {
        modelRules: [{ modelMatch: '.*', config: { properties: { contextWindow: 48000 } } }],
        modelApiRules: [
          {
            modelMatch: 'A',
            apiTypeMatch: 'openai-.*',
            config: { properties: { inputFormat: { supportsImage: true } } },
          },
        ],
        providerSiteRules: [
          { modelMatch: 'b', baseUrlMatch: 'https://gateway\\.invalid/v1', config: { enabled: false } },
        ],
        templateModelRules: [
          {
            templateId: 'tpl',
            modelId: 'a',
            config: {
              optionSpecs: { reasoningLevel: { values: ['low', 'medium'], map: 'thinking.budget_tokens' } },
            },
          },
        ],
        builtinProviderModelRules: [
          { providerId: 'account:demo', modelId: 'acct', config: { properties: { contextWindow: 80000 } } },
        ],
      },
    },
  }
  put('runtime/provider/bundled/zcode-builtin.json', { schemaVersion: 1, revision: 1, config: {} })
  put('runtime/provider/platform/version/endpoint-example/zcode-builtin.json', cache)
  modern(
    [
      {
        providerId: 'custom',
        templateId: 'tpl',
        config: { access: auth('synthetic-template'), personalModelIds: ['c'], modelOrder: ['c', 'a'] },
      },
      { providerId: 'account:demo', config: { access: auth('synthetic-managed') } },
    ],
    {
      providerModelRules: [
        { providerId: 'custom', modelId: 'a', config: { properties: { contextWindow: 96000 } } },
      ],
    },
  )
  assert.match(run(), /1 个供应商缺少凭据/)
  const [custom, account] = config(store).providers
  assert.equal(custom.name, '目录')
  assert.deepEqual(custom.models, [
    { id: 'c', contextWindow: 48000, supportsImages: false, efforts: [] },
    { id: 'a', contextWindow: 96000, supportsImages: true, efforts: ['low', 'medium'], mapping: 'thinking' },
  ])
  assert.equal(account.models[0].contextWindow, 80000)
  assert.deepEqual(Object.keys(secrets(store)), ['custom'])
})

test('native protocol separation and service-specific adapters, without protocol guessing', (t) => {
  const { store, modern, run } = fixture(t)
  modern([
    rule('minimax'),
    rule('minimax-cn', { api: { ...api, type: 'anthropic-messages' } }),
    rule('custom', { api: { ...api, baseUrl: 'https://api.moonshot.ai/v1/' } }),
    rule('google', { api: { ...api, type: 'google-generative-ai' } }),
    rule('interactions', { api: { ...api, type: 'google-interactions' } }),
    rule('unsupported', { api: { ...api, type: 'other' } }),
  ])
  assert.match(run(), /跳过 2 项/)
  assert.deepEqual(
    config(store).providers.map((p) => p.protocol),
    ['minimax', 'minimax-anthropic', 'kimi', 'gemini'],
  )
})

test('resync is additive; selections, original models, manual credentials and unrelated providers survive', (t) => {
  const { store, modern, run } = fixture(t)
  modern([rule('one'), rule('two')])
  run()
  const original = config(store).providers[0]
  original.name = 'Edited'
  original.models[0].contextWindow = 12345
  saveProvider(store, original, 'synthetic-manual')
  select(store, 'session', { mode: 'tool', provider: 'one', model: 'first' })
  const before = config(store)
  modern([
    rule('one', {
      api: { ...api, baseUrl: baseUrl + '/' },
      access: auth('synthetic-replacement'),
      personalModelIds: ['first', 'new'],
    }),
  ])
  assert.match(run(), /新增 0 个供应商、1 个模型/)
  const after = config(store)
  assert.equal(after.providers[0].models.pop()?.id, 'new')
  assert.deepEqual(after, before)
  assert.equal(secrets(store).one === 'synthetic-manual', true)
  store.write = () => {
    throw Error('unexpected write')
  }
  assert.match(run(), /新增 0 个供应商、0 个模型/)
})

test('effort-only sync adds supported levels without resetting manual capabilities or active effort', (t) => {
  const { store, modern, run } = fixture(t)
  saveProvider(
    store,
    {
      id: 'edited',
      name: 'Local',
      baseURL: baseUrl,
      protocol: 'chat',
      models: [
        {
          id: 'first',
          name: 'Local model',
          efforts: ['medium', 'max'],
          mapping: 'thinking',
          contextWindow: 8192,
          supportsImages: true,
        },
      ],
    },
    'synthetic-manual',
  )
  select(store, 'session', { mode: 'hybrid', provider: 'edited', model: 'first', effort: 'max' })
  const expected = config(store)
  expected.providers[0].models[0].efforts = ['low', 'medium', 'high', 'max']
  modern([rule('edited')], {
    providerModelRules: [
      {
        providerId: 'edited',
        modelId: 'first',
        config: {
          properties: { contextWindow: 51200, inputFormat: { supportsImage: false } },
          optionSpecs: { reasoningLevel: { values: ['low', 'medium', 'high', 'low'] } },
        },
      },
    ],
  })
  assert.match(run(), /0 个模型、2 个推理档位/)
  assert.deepEqual(config(store), expected)
  assert.doesNotMatch(run(), /推理档位|失败/)
  assert.deepEqual(config(store), expected)
})

test('never move a key to another endpoint, reuse it across origins, or attach an orphaned key', (t) => {
  const { store, modern, run } = fixture(t)
  modern([rule('one', { access: auth('synthetic-fixed') }), rule('empty')])
  run()
  store.write('secrets.json', { ...secrets(store), orphan: 'synthetic-orphan' })
  const moved = { ...api, baseUrl: 'https://other.invalid/v1' }
  modern([
    rule('one', { api: moved, personalModelIds: ['wrong'] }),
    rule('empty', { api: moved, access: auth('synthetic-wrong') }),
    rule('orphan'),
    rule('copy', { api: moved, access: auth('synthetic-fixed') }),
  ])
  assert.match(run(), /跳过 3 项；1 个供应商缺少凭据/)
  assert.deepEqual(
    config(store).providers.map((p) => [p.id, p.baseURL, p.models[0].id]),
    [
      ['one', baseUrl, 'first'],
      ['empty', baseUrl, 'first'],
      ['copy', moved.baseUrl, 'first'],
    ],
  )
  assert.deepEqual(Object.keys(secrets(store)), ['one', 'orphan'])
})

test('current rules dominate stale legacy aliases; only compatible credentials fill a gap', (t) => {
  const { store, modern, legacy, run } = fixture(t)
  legacy({
    'builtin:zai': old('synthetic-legacy'),
    disabled: old('synthetic-stale'),
    moved: old('synthetic-other', 'https://other.invalid'),
    oauth: old('synthetic-oauth'),
    keychain: old('synthetic-managed'),
    account: old('synthetic-managed'),
    stored: old('keychain://synthetic'),
    unsafe: { ...old('synthetic-old'), authType: 'oauth' },
  })
  modern([
    rule('zai-api'),
    { ...rule('disabled'), enabled: false },
    rule('moved'),
    ...['oauth', 'keychain', 'account'].map((id) =>
      rule(id, { access: { type: id, apiKey: 'synthetic-hidden', accessToken: 'synthetic-private' } }),
    ),
    rule('ref', { access: { type: 'zhipu-coding-plan-api-key', apiKey: '${ADVISOR_SYNTHETIC_UNSET_581}' } }),
  ])
  const result = run()
  assert.match(result, /7 个供应商缺少凭据/)
  assert.doesNotMatch(result + JSON.stringify(config(store)), /synthetic/i)
  assert.deepEqual(Object.keys(secrets(store)), ['zai-api', 'ref'])
  assert.equal(secrets(store)['zai-api'] === 'synthetic-legacy', true)
  assert.equal(
    config(store).providers.some((p) => p.id === 'disabled'),
    false,
  )
})

test('reject unsafe URLs, inherited property names and malformed members without disclosing input', (t) => {
  const { store, modern, run } = fixture(t)
  modern([
    ...[
      'ftp://host.invalid',
      'https://user:synthetic@host.invalid',
      'https://host.invalid/?key=synthetic',
      'https://host.invalid/#synthetic',
      'not a url',
    ].map((baseUrl, i) => rule(String(i), { api: { ...api, baseUrl } })),
    rule('__proto__'),
    rule('constructor'),
    null,
    rule('valid', { personalModelIds: ['constructor', 'safe', null], access: auth('bad\nvalue') }),
  ])
  const result = run()
  assert.doesNotMatch(result, /synthetic|host|invalid|valid|value|constructor/i)
  assert.deepEqual(
    config(store).providers.map((p) => p.models.map((m) => m.id)),
    [['safe']],
  )
  assert.ok(!existsSync(store.file('secrets.json')))
})

test('do not publish credential copies in URLs or labels; preserve explicit environment references', (t) => {
  const { store, modern, legacy, run } = fixture(t)
  modern([
    rule('path', {
      api: { ...api, baseUrl: baseUrl + '/synthetic-private' },
      access: auth('synthetic-private'),
    }),
    { ...rule('label'), providerName: 'label synthetic-private' },
    rule('nested', { access: { type: 'api-key', apiKey: { type: 'keychain' } } }),
  ])
  legacy({
    managed: {
      ...old('synthetic-managed'),
      options: { ...old('synthetic-managed').options, authType: 'oauth' },
    },
    environment: {
      kind: 'openai-compatible',
      api: baseUrl,
      env: ['ADVISOR_SYNTHETIC_UNSET_581'],
      models: { a: {} },
    },
  })
  const summary = run()
  assert.match(summary, /跳过 2 项；3 个供应商缺少凭据/)
  assert.equal(/synthetic/i.test(summary + JSON.stringify(config(store))), false)
  assert.deepEqual(Object.keys(secrets(store)), ['environment'])
  assert.ok(secrets(store).environment === '${ADVISOR_SYNTHETIC_UNSET_581}')
})

test('refuse an overlapping output directory even when it contains a valid legacy catalog', (t) => {
  const { store, legacy, run } = fixture(t)
  const input = legacy({ demo: old('synthetic-demo') })
  const before = readFileSync(input)
  store.dir = dirname(input)
  assert.match(run(), /^导入失败/)
  assert.ok(readFileSync(input).equals(before))
  assert.ok(!existsSync(store.file('secrets.json')))
})

test('absent, malformed, unsupported and private storage errors are safe and non-destructive', (t) => {
  const { store, put, modern, run } = fixture(t)
  assert.match(run(), /新增 0 个供应商/)
  put('provider_config.json', '{"secret":"synthetic-broken"')
  assert.match(run(), /^导入失败，请检查配置文件和读写权限。$/)
  put('provider_config.json', { schemaVersion: 12, config: {} })
  assert.match(run(), /^导入失败/)
  assert.ok(!existsSync(store.file('config.json')))
  modern([rule('one', { access: auth('synthetic-valid') })])
  store.write = () => {
    throw Error('synthetic-sensitive')
  }
  assert.match(run(), /^导入失败，请检查配置文件和读写权限。$/)
  assert.ok(!existsSync(store.file('secrets.json')))
})

test('importing a missing provider credential restores retries without spending success budget', (t) => {
  const { store, modern, run } = fixture(t)
  modern([rule('review')])
  run()
  const provider = config(store).providers[0]
  select(store, 'a', { mode: 'tool', provider: provider.id, model: provider.models[0].id })
  store.update('a', (state) => {
    state.consecutiveToolFailures = 3
    state.toolConsults = 1
  })
  run()
  assert.equal(store.state('a').consecutiveToolFailures, 3)
  modern([rule('review', { access: auth('synthetic-import') })])
  run()
  assert.equal(store.state('a').consecutiveToolFailures, 0)
  assert.equal(store.state('a').toolConsults, 1)
})

test('batch resync scans failed sessions once and resets only affected selections', (t) => {
  const { store, modern, run } = fixture(t)
  const models = { personalModelIds: ['first', 'second'] }
  const cooldown = { streak: 2, until: Date.now() + 60_000 }
  modern([rule('one', models), rule('two', models), rule('other')])
  assert.match(run(), /新增 3 个供应商/)
  const sessions = [
    ['a', 'one', 'first', 0],
    ['b', 'one', 'second', 0],
    ['c', 'two', 'first', 0],
    ['d', 'two', 'second', 3],
    ['e', 'other', 'first', 3],
  ] as const
  for (const [id, provider, model] of sessions) {
    select(store, id, { mode: 'tool', provider, model })
    store.update(id, (state) => {
      if (id !== 'b') state.consecutiveToolFailures = 3
      state.reviewCooldown = cooldown
      if (id !== 'b') state.reviewHalt = 401
      state.finalNotice = 'Previous review'
      state.toolConsults = 2
      state.consecutiveToolConsults = 1
    })
  }
  // This session has no cooldown, in-flight request or tool failures.
  select(store, 'halted', { mode: 'hybrid', provider: 'one', model: 'second' })
  store.update('halted', (state) => {
    state.reviewHalt = 403
  })
  modern([rule('one', { ...models, access: auth('synthetic-import') }), rule('two', models), rule('other')], {
    providerModelRules: [
      { providerId: 'two', modelId: 'first', config: { optionSpecs: { reasoningLevel: { values: ['high'] } } } },
    ],
  })
  const prepare = t.mock.method(store.db, 'prepare')
  const scans = () =>
    prepare.mock.calls.filter(({ arguments: [sql] }) => /SELECT.*FROM sessions/is.test(sql)).length
  assert.match(run(), /1 个推理档位/)
  assert.equal(scans(), 1)
  prepare.mock.resetCalls()
  assert.doesNotMatch(run(), /推理档位|失败/)
  assert.equal(scans(), 0)
  assert.equal(store.state('halted').reviewHalt, undefined)
  for (const [id, , , failures] of sessions) {
    const state = store.state(id)
    assert.equal(state.consecutiveToolFailures ?? 0, failures, id)
    assert.deepEqual(state.reviewCooldown, failures ? cooldown : undefined, id)
    assert.equal(state.reviewHalt, failures ? 401 : undefined, id)
    assert.equal(state.finalNotice, 'Previous review', id)
    assert.equal(state.toolConsults, 2, id)
    assert.equal(state.consecutiveToolConsults, 1, id)
  }
})

test('a review halt survives unrelated edits and clears when the target or credential is repaired', (t) => {
  const { store, modern, run } = fixture(t)
  modern([rule('one', { personalModelIds: ['first', 'second'] }), rule('two')])
  assert.match(run(), /新增 2 个供应商/)
  const [one] = config(store).providers
  select(store, 'a', { mode: 'hybrid', provider: 'one', model: 'first' })
  select(store, 'b', { mode: 'hybrid', provider: 'one', model: 'second' })
  select(store, 'c', { mode: 'hybrid', provider: 'two', model: 'first' })
  for (const id of ['a', 'b', 'c']) {
    store.update(id, (state) => {
      state.reviewHalt = 404
      state.finalNotice = 'review_halted'
    })
  }
  saveProvider(store, { ...one, name: 'Display only' })
  select(store, 'a', { timeoutMs: 45000 })
  assert.equal(store.state('a').reviewHalt, 404)
  one.models[0].efforts = ['high']
  saveProvider(store, one)
  assert.equal(store.state('a').reviewHalt, undefined)
  assert.equal(store.state('b').reviewHalt, 404)
  store.update('a', (state) => {
    state.busy = { owner: 'old', turn: state.turn, until: Date.now() + 60000, kind: 'tool' }
  })
  saveProvider(store, one, 'synthetic-repaired')
  assert.equal(store.state('a').busy?.settingsChanged, true)
  assert.equal(store.state('b').reviewHalt, undefined)
  assert.equal(store.state('b').finalNotice, 'review_halted')
  assert.equal(store.state('c').reviewHalt, 404)
  deleteProvider(store, 'two')
  assert.equal(store.state('c').reviewHalt, undefined)
})

test('changing the selected target or explicitly re-enabling reviews clears a review halt', (t) => {
  const { store, modern, run } = fixture(t)
  modern([rule('one', { personalModelIds: ['first', 'second'] }), rule('two')])
  assert.match(run(), /新增 2 个供应商/)
  const [one] = config(store).providers
  one.models[0].efforts = ['high']
  saveProvider(store, one)
  select(store, 'a', { mode: 'hybrid', provider: 'one', model: 'first' })
  for (const patch of [
    { effort: 'high' },
    { model: 'second' },
    { model: 'first' },
    { provider: 'two' },
  ] as const) {
    store.update('a', (state) => {
      state.reviewHalt = 403
    })
    select(store, 'a', patch)
    assert.equal(store.state('a').reviewHalt, undefined)
  }
  store.update('a', (state) => {
    state.reviewHalt = 401
  })
  select(store, 'a', { mode: 'off' })
  const previous = store.state('a')
  assert.equal(previous.reviewHalt, 401)
  select(store, 'a', { mode: 'hybrid' })
  assert.equal(store.state('a').reviewHalt, undefined)
  assert.equal(store.state('a').rev, (previous.rev ?? 0) + 1)
})

test('manual edits clear review cooldown only for changed targets or review settings', (t) => {
  const { store, modern, run } = fixture(t)
  modern([rule('one', { personalModelIds: ['first', 'second'] }), rule('two')])
  assert.match(run(), /新增 2 个供应商/)
  const [one] = config(store).providers
  const cooldown = { streak: 2, until: Date.now() + 60_000 }
  function pause(id: string) {
    store.update(id, (state) => {
      state.reviewCooldown = cooldown
      state.toolConsults = 2
      state.finalNotice = 'Previous review'
    })
  }
  for (const [id, provider, model] of [['a', 'one', 'first'], ['b', 'one', 'second'], ['c', 'two', 'first']]) {
    select(store, id, { mode: 'hybrid', provider, model })
    pause(id)
  }
  saveProvider(store, { ...one, name: 'New display name' })
  assert.deepEqual(store.state('a').reviewCooldown, cooldown)
  one.models[0].efforts = ['high']
  saveProvider(store, one)
  assert.equal(store.state('a').reviewCooldown, undefined)
  assert.deepEqual(store.state('b').reviewCooldown, cooldown)
  for (const patch of [
    { mode: 'tool' },
    { timeoutMs: 45000 },
    { effort: 'high' },
    { model: 'second' },
    { model: 'first' },
    { provider: 'two' },
  ] as const) {
    pause('a')
    select(store, 'a', patch)
    assert.equal(store.state('a').reviewCooldown, undefined)
    assert.equal(store.state('a').toolConsults, 2)
  }
  deleteProvider(store, 'one')
  assert.equal(store.state('b').reviewCooldown, undefined)
  assert.equal(store.state('b').finalNotice, 'Previous review')
  assert.deepEqual(store.state('c').reviewCooldown, cooldown)
})

test('manual providers reject username-only endpoints', (t) => {
  const { store } = fixture(t)
  assert.throws(() =>
    saveProvider(store, {
      id: 'bad',
      name: 'Bad',
      protocol: 'chat',
      baseURL: 'https://user@gateway.invalid/v1',
      models: [{ id: 'first', contextWindow: 32000, supportsImages: false, efforts: [] }],
    }),
  )
  assert.deepEqual(config(store).providers, [])
})

test('an imported URL with userinfo is excluded before preparing any credential writer', (t) => {
  const { store, modern, run } = fixture(t)
  modern([rule('invalid', {
    api: { ...api, baseUrl: 'https://user@gateway.invalid/v1' },
    access: auth('synthetic-invalid'),
  })])
  const prepare = t.mock.method(store, 'prepareWrite')
  assert.match(run(), /跳过 1 项/)
  assert.equal(prepare.mock.callCount(), 0)
  assert.deepEqual(config(store).providers, [])
})

test('import rejects a private store inside the host configuration tree', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'advisor-overlap-'))
  const store = new Store(join(home, 'v2', 'data'), home)
  t.after(() => {
    store.close()
    rmSync(home, { recursive: true, force: true })
  })
  assert.match(importProviders(store), /^导入失败/)
  assert.ok(!existsSync(store.file('config.json')))
})

test('multiple control-plane caches leave the bundled provider catalog authoritative', (t) => {
  const { store, put, modern, run } = fixture(t)
  function release(revision: number, host: string) {
    const entry = { providerId: 'demo', config: { api: { ...api, baseUrl: `https://${host}.invalid` } } }
    return { schemaVersion: 1, revision, config: { providerConfigRules: { providerRules: [entry] } } }
  }
  put('runtime/provider/bundled/zcode-builtin.json', release(1, 'bundled'))
  put('runtime/provider/platform/version/endpoint-a/zcode-builtin.json', release(2, 'first'))
  put('runtime/provider/platform/version/endpoint-b/zcode-builtin.json', release(3, 'second'))
  modern([{ providerId: 'demo', config: { personalModelIds: ['first'] } }])
  assert.match(run(), /新增 1 个供应商/)
  assert.equal(config(store).providers[0].baseURL, 'https://bundled.invalid')
})

test('import rejects placeholder API keys, preserves local short keys, and repairs existing placeholders', (t) => {
  const { store, modern, run } = fixture(t)
  modern([
    rule('p1', { access: auth('sk-REPLACE-ME') }),
    rule('p2', { access: auth('YOUR_API_KEY') }),
    rule('p3', { access: auth('changeme') }),
    rule('p4', { access: auth('<your-api-key>') }),
    rule('localgw', {
      api: { ...api, baseUrl: 'http://localhost:11434/v1' },
      access: auth('local'),
    }),
  ])
  const first = run()
  assert.match(first, /新增 5 个供应商/)
  assert.match(first, /4 个供应商缺少凭据（已忽略 4 个占位符凭据）/)
  assert.deepEqual(secrets(store), { localgw: 'local' })

  // A provider with only placeholder keys must not create secrets.json when no real keys exist.
  const onlyPlaceholders = fixture(t)
  onlyPlaceholders.modern([rule('bad', { access: auth('sk-xxxxxxxx') })])
  assert.match(onlyPlaceholders.run(), /1 个供应商缺少凭据（已忽略 1 个占位符凭据）/)
  assert.ok(!existsSync(onlyPlaceholders.store.file('secrets.json')))

  // Re-importing with a real credential repairs a previously stored placeholder in secrets.json.
  store.write('secrets.json', { ...secrets(store), p1: 'YOUR-API-KEY' })
  modern([
    rule('p1', { access: auth('sk-real-repaired-9876543210') }),
    rule('localgw', {
      api: { ...api, baseUrl: 'http://localhost:11434/v1' },
      access: auth('local'),
    }),
  ])
  assert.match(run(), /0 个供应商缺少凭据。$/)
  assert.equal(secrets(store).p1, 'sk-real-repaired-9876543210')
})
