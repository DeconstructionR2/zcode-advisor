import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { spawnSync } from 'node:child_process'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { built, market } from './built.ts'
import { toolName } from '../src/hooks/dispatch.ts'
import { toolFallback } from '../src/core/prompts.ts'
import { act, tools } from '../src/mcp/actions.ts'
import { actions } from '../src/ui/contract.ts'
import { secrets } from '../src/core/config.ts'
import { Store } from '../src/core/state-ledger.ts'
import { version } from '../src/core/version.ts'

test('app tools mark only delete as destructive; the sealing key is made on demand, published and stable', async (t) => {
  assert.deepEqual(
    tools.map((tool) => [tool.name, tool.annotations.destructiveHint, tool.annotations.readOnlyHint]),
    actions.map((action) => [
      `advisor_${action}`,
      action === 'delete',
      ['history', 'state', 'original'].includes(action),
    ]),
  )
  const dir = mkdtempSync(join(tmpdir(), 'advisor-actions-'))
  const store = new Store(dir, join(dir, 'isolated'))
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const engine = { store }
  const signal = () => new AbortController().signal
  const first = await act(engine, 'session', 'state', {}, signal())
  // One pair per process: every later view republishes the same public key.
  assert.deepEqual((await act(engine, 'session', 'state', {}, signal())).publicKey, first.publicKey)
  assert.equal(first.publicKey?.kty, 'RSA')
  // What the panel seals with the published key is what this process decrypts.
  const subtle = globalThis.crypto.subtle
  const rsa = await subtle.importKey('jwk', first.publicKey!, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt'])
  const secret = globalThis.crypto.randomUUID()
  const sealed = Buffer.from(
    await subtle.encrypt({ name: 'RSA-OAEP' }, rsa, new TextEncoder().encode(secret)),
  ).toString('base64')
  await act(
    engine,
    'session',
    'save',
    {
      provider: {
        id: 'local',
        name: 'Local gateway',
        protocol: 'chat',
        baseURL: 'http://localhost:11434/v1',
        models: [{ id: 'm', contextWindow: 8192, supportsImages: false, efforts: [] }],
      },
      sealed,
    },
    signal(),
  )
  assert.equal(secrets(store).local, secret)
  assert.equal(JSON.stringify(first).includes(secret), false)
})

test(
  'production stdio + CLI: ZCode resource, app-only tools, scoped session, progress, fallback and one-shot binding',
  { timeout: 30000 },
  async (t) => {
    // Exercise the packaged entry point against a disposable discovery endpoint,
    // never the developer's live Desktop or a real debugger.
    const discovery = createServer((req, res) => {
      assert.equal(req.url, '/json/list')
      assert.equal(req.headers.authorization, undefined)
      res.end('[]')
    })
    discovery.listen(0, '127.0.0.1')
    await once(discovery, 'listening')
    t.after(() => {
      discovery.closeAllConnections()
      discovery.close()
    })
    const address = discovery.address()
    assert.ok(address && typeof address !== 'string')
    const probe = once(discovery, 'request')
    const root = mkdtempSync(join(tmpdir(), 'advisor mcp-'))
    const env = {
      USERPROFILE: root,
      HOME: root,
      PATH: process.env.PATH!,
      SystemRoot: process.env.SystemRoot ?? '',
      ZCODE_PLUGIN_DATA: join(root, 'data'),
      ZCODE_PLUGIN_ROOT: market,
      ZCODEPRO_CDP_PORT: String(address.port),
      // Diagnostics stay on for the whole production test: both protocol
      // channels below must remain parseable while they are being written.
      ZCODE_ADVISOR_DEBUG: '1',
    }
    assert.ok(
      existsSync(join(market, '.zcode-plugin/plugin.json')),
      `Run \`npm run build\` before \`npm test\` (missing ${market})`,
    )
    const manifest = JSON.parse(readFileSync(join(market, '.zcode-plugin/plugin.json'), 'utf8'))
    assert.deepEqual(manifest.mcpServers.advisor.args, [
      '--disable-warning=ExperimentalWarning',
      '${ZCODE_PLUGIN_ROOT}/dist/server.mjs',
      '--composer',
    ])
    const client = new Client({ name: 'fixture', version: '1' })
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        '--disable-warning=ExperimentalWarning',
        built('marketplace', 'dist', 'server.mjs'),
        '--composer',
      ],
      env,
      stderr: 'pipe',
    })
    t.after(async () => {
      await client.close()
      rmSync(root, { recursive: true, force: true, maxRetries: 6 })
    })
    await client.connect(transport)
    // The staged bundle is what ships; a version typed into a source file only shows up here.
    assert.deepEqual(
      client.getServerVersion(),
      { name: 'zcode-advisor', version },
      'the shipped server must announce the package.json version',
    )
    let diagnostics = ''
    transport.stderr?.on('data', (chunk: Buffer) => {
      diagnostics += chunk.toString('utf8')
    })
    const { tools } = await client.listTools()
    assert.deepEqual(
      tools.filter((t) => (t._meta?.ui as any)?.visibility?.[0] !== 'app').map((t) => t.name),
      ['advisor'],
    )
    assert.ok(tools.length >= 7)
    assert.deepEqual(tools[0].inputSchema.required ?? [], [])
    const { resources } = await client.listResources()
    const uri = resources[0].uri
    const { contents } = await client.readResource({ uri })
    assert.equal(contents[0].mimeType, 'text/html;profile=mcp-app')
    assert.ok('text' in contents[0])
    assert.match(contents[0].text, /id="app"/)
    assert.ok(!String(contents[0].text).includes('console.debug('))
    const meta = { session_id: 's-a' }
    const app = async (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name: `advisor_${name}`, arguments: args, _meta: meta })
    const state = await app('state')
    assert.equal((state.structuredContent as any).selection.mode, 'off')
    const snapshot = (state.structuredContent as any).snapshot
    assert.ok(snapshot.startsWith('advisor://snapshot/'))
    const read = await client.readResource({ uri: snapshot })
    assert.ok('text' in read.contents[0] && JSON.parse(read.contents[0].text).selection.mode === 'off')
    await assert.rejects(client.readResource({ uri: 'advisor://snapshot/s-a' }))
    const bad = await client.callTool({ name: 'advisor_state', arguments: { session_id: 's-a' } })
    assert.equal(bad.isError, true)
    const provider = {
      id: 'test',
      name: 'Test',
      protocol: 'chat',
      baseURL: 'https://example.org/v1',
      models: [{ id: 'advisor-model', contextWindow: 32000, efforts: [], supportsImages: false }],
    }
    assert.ok(!(await app('save', { provider })).isError)
    function hook(event: string, fields: Record<string, unknown> = {}) {
      const result = spawnSync(
        process.execPath,
        ['--disable-warning=ExperimentalWarning', built('hook.mjs')],
        {
          encoding: 'utf8',
          env: { ...env, ZCODE_SESSION_ID: 's-a' },
          input:
            JSON.stringify({ hook_event_name: event, session_id: 's-a', cwd: process.cwd(), ...fields }) +
            '\n',
          timeout: 5000,
        },
      )
      assert.equal(result.status, 0)
      return JSON.parse(result.stdout)
    }
    assert.deepEqual(hook('SessionStart'), {})
    assert.ok(!(await app('select', { provider: 'test', model: 'advisor-model', mode: 'hybrid' })).isError)
    const submitted = hook('UserPromptSubmit', { prompt: 'Review the change.' })
    assert.match(submitted.hookSpecificOutput.additionalContext, /^<advisor>/)
    assert.deepEqual(hook('UserPromptSubmit', { prompt: 'Continue.' }), {})
    const body = readFileSync('commands/advisor.md', 'utf8')
      .split('---')[2]
      .trim()
      .replace('$ARGUMENTS', 'steps 3')
    assert.match(
      hook('UserPromptSubmit', {
        prompt: `Run custom command /advisor.\nCommand source: user/plugin.\n\n${body}`,
      }).hookSpecificOutput.additionalContext,
      /"reviewEverySteps":3/,
    )
    const args = hook('PreToolUse', { tool_name: toolName, tool_use_id: 'unique', tool_input: {} })
      .hookSpecificOutput.updatedInput
    assert.deepEqual(args, { _session_id: 's-a' })
    let progress = 0
    const call = async (id: string) =>
      client.callTool(
        { name: 'advisor', arguments: args, _meta: { 'com.zcode/request-context': { session_id: id } } },
        undefined,
        { onprogress: () => progress++ },
      )
    const wrongHost = await call('s-b')
    assert.equal((wrongHost.content as any)[0].text, toolFallback('session_unbound'))
    assert.equal(progress, 0)
    const result = await call('s-a')
    assert.equal((result.content as any)[0].text, toolFallback('model_unavailable', 'missing_key'))
    assert.equal(progress, 1)
    const replay = await call('s-a')
    assert.equal((replay.content as any)[0].text, toolFallback('session_unbound'))
    assert.equal(progress, 1)
    const anonymous = await client.callTool({ name: 'advisor', arguments: {} })
    assert.equal((anonymous.content as any)[0].text, toolFallback('session_unbound'))
    // D1: subagent calls without PreToolUse bind via host runtime_scope + root_session_id,
    // inherit parent selection, deduplicate span_id, and still reject main-scope without pending.
    const mainNoPending = await client.callTool({
      name: 'advisor',
      arguments: {},
      _meta: { 'com.zcode/request-context': { session_id: 's-a', runtime_scope: 'main', span_id: 'sp-main' } },
    })
    assert.equal((mainNoPending.content as any)[0].text, toolFallback('session_unbound'))
    const subCall = await client.callTool({
      name: 'advisor',
      arguments: { question: 'check subagent result' },
      _meta: {
        'com.zcode/request-context': {
          session_id: 's-sub',
          runtime_scope: 'subagent',
          root_session_id: 's-a',
          span_id: 'sp-sub-1',
        },
      },
    })
    assert.equal((subCall.content as any)[0].text, toolFallback('model_unavailable', 'missing_key'))
    const subReplay = await client.callTool({
      name: 'advisor',
      arguments: { question: 'check subagent result' },
      _meta: {
        'com.zcode/request-context': {
          session_id: 's-sub',
          runtime_scope: 'subagent',
          root_session_id: 's-a',
          span_id: 'sp-sub-1',
        },
      },
    })
    assert.equal((subReplay.content as any)[0].text, toolFallback('session_unbound'))
    const view = (await app('state')).structuredContent
    assert.ok(view && typeof view === 'object' && 'history' in view && Array.isArray(view.history))
    assert.equal(view.history.length, 2)
    assert.equal(view.history[0].subagent, true)
    await probe
    // A missing renderer must not interrupt the MCP channel.
    assert.ok(!(await app('state')).isError)
    // The diagnostics written along the way reached stderr only: every call
    // above still crossed a stdout that carries nothing but protocol messages.
    assert.match(diagnostics, /\[zcode-advisor\] \S+ transcript snapshot_failed Error ERR_SQLITE_ERROR/)
    for (const line of diagnostics.split('\n').filter((line) => line && !line.startsWith('(')))
      assert.ok(line.startsWith('[zcode-advisor] ') || /^Advisor (relay|widget bridge) unavailable; /.test(line), line)
    assert.ok(!diagnostics.includes(root))
  },
)

test('panel snapshots expire after ten minutes without a read', { timeout: 30_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'advisor-scoped-'))
  const client = new Client({ name: 'scoped-fixture', version: '1' })
  t.after(async () => {
    await client.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 6 })
  })

  // Advance the disposable server's clock only, without waiting ten minutes or issuing another snapshot.
  const advanced = join(root, 'advanced')
  const clock = `
    import { existsSync } from 'node:fs'
    const now = Date.now
    Date.now = () => now() + (existsSync(process.env.TEST_ADVANCED) ? 600_001 : 0)
  `
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [
      '--disable-warning=ExperimentalWarning',
      '--import', 'data:text/javascript,' + encodeURIComponent(clock),
      built('server.mjs'),
    ],
    env: {
      USERPROFILE: root,
      HOME: root,
      PATH: process.env.PATH!,
      SystemRoot: process.env.SystemRoot ?? '',
      ZCODE_PLUGIN_DATA: join(root, 'data'),
      TEST_ADVANCED: advanced,
    },
    stderr: 'pipe',
  }))

  const meta = { session_id: 'host' }
  const panel = await client.callTool({ name: 'advisor_state', arguments: {}, _meta: meta })
  const uri = (panel.structuredContent as { snapshot: string }).snapshot
  assert.equal((await client.readResource({ uri })).contents.length, 1)
  writeFileSync(advanced, '')
  await assert.rejects(client.readResource({ uri }), /Unknown resource/)
})
