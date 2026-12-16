import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection, Server, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { saveProvider, select } from '../src/core/config.ts'
import type { Engine } from '../src/core/consultation.ts'
import { Store } from '../src/core/state-ledger.ts'
import { MAX_RELAY_TIMEOUT_MS } from '../src/core/types.ts'
import { startRelay } from '../src/hooks/relay.ts'

const exe = fileURLToPath(new URL('../dist/relay.exe', import.meta.url))
const skip =
  process.platform !== 'win32' || !existsSync(exe) || !existsSync(join(dirname(exe), 'hook.mjs'))
    ? 'Requires a Windows production build'
    : false

async function setup(t: TestContext, send?: Engine['send'], before?: (home: string) => void) {
  const home = mkdtempSync(join(tmpdir(), 'advisor relay-'))
  const previous = process.env.ZCODE_PLUGIN_DATA
  process.env.ZCODE_PLUGIN_DATA = home
  const store = new Store(home, join(home, '.zcode'))
  const shutdown = new AbortController()
  t.after(() => {
    shutdown.abort()
    store.close()
    if (previous === undefined) delete process.env.ZCODE_PLUGIN_DATA
    else process.env.ZCODE_PLUGIN_DATA = previous
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  if (send) {
    saveProvider(
      store,
      {
        id: 'test',
        name: 'Test',
        protocol: 'chat',
        baseURL: 'https://provider.invalid',
        models: [{ id: 'mock', efforts: [], contextWindow: 64000, supportsImages: false }],
      },
      randomUUID(),
    )
    select(store, 'draft', { mode: 'proactive', provider: 'test', model: 'mock', reviewEverySteps: 1 })
  }
  before?.(home)
  await startRelay({ store, send }, shutdown.signal)
  function post(event = 'PostToolUse', session = 'test', timeout = 5000) {
    const child = spawn(exe, [], {
      cwd: home,
      windowsHide: true,
      timeout,
      env: {
        SystemRoot: process.env.SystemRoot,
        PATH: dirname(process.execPath),
        HOME: home,
        USERPROFILE: home,
        ZCODE_PLUGIN_DATA: home,
        ZCODE_SESSION_ID: session,
      },
    })
    const closed = once(child, 'close')
    let text = ''
    child.stdout.on('data', (chunk) => {
      text += chunk
    })
    child.stderr.resume()
    child.stdin.on('error', () => {})
    child.stdin.end(
      JSON.stringify({
        hook_event_name: event,
        session_id: 'test',
        tool_use_id: randomUUID(),
        tool_name: 'Read',
        tool_input: {},
        tool_response: 'OK',
      }),
    )
    return { child, done: closed.then(([code]) => ({ code, text })) }
  }
  return { store, post, shutdown, dir: join(home, 'relay') }
}

test(
  'private relay rejects invalid credentials, unknown events and mismatched host sessions',
  { skip, timeout: 10000 },
  async (t) => {
    const { dir, post, shutdown } = await setup(t)
    const id = readdirSync(dir)[0].slice(0, -4)
    const socket = createConnection(`\\\\.\\pipe\\zcode-advisor-v1-${id}`)
    const closed = once(socket, 'close')
    let received = 0
    socket.on('data', (chunk) => {
      received += chunk.length
    })
    socket.write(Buffer.alloc(32))
    await closed
    assert.equal(received, 0)
    assert.deepEqual(await post('getSettings').done, { code: 1, text: '' })
    assert.deepEqual(await post('PostToolUse', 'other').done, { code: 1, text: '' })
    assert.deepEqual(await post().done, { code: 0, text: '{}' })
    shutdown.abort()
    assert.deepEqual(readdirSync(dir), [])
    assert.deepEqual(await post().done, { code: 0, text: '{}' }) // no MCP: sibling CLI
  },
)

test(
  'killing the native hook cancels consultation; a lost reply never runs the CLI again',
  { skip, timeout: 10000 },
  async (t) => {
    let started!: () => void
    const { store, post, shutdown } = await setup(t, async (_p, _m, _e, _k, _prompt, signal) => {
      started()
      return new Promise<never>((_, reject) =>
        signal.addEventListener('abort', () => reject(Error('cancelled')), { once: true }),
      )
    })
    for (const side of ['client', 'server']) {
      const active = new Promise<void>((resolve) => {
        started = resolve
      })
      const { child, done } = post()
      await Promise.race([active, done.then(() => assert.fail('Hook exited before dispatch'))])
      if (side === 'client') child.kill()
      else shutdown.abort()
      const result = await done
      // A retry via hook.mjs would have returned success for the already-seen tool id.
      if (side === 'server') assert.deepEqual(result, { code: 1, text: '' })
      for (let i = 0; i < 100 && store.state('test').busy; ++i) await delay(10)
      assert.equal(store.state('test').busy, undefined)
      assert.equal(store.history('test')[0].outcome, 'cancelled')
    }
    assert.equal(store.history('test').length, 2)
  },
)

const icacls = (target: string) =>
  execFileSync('C:\\Windows\\System32\\icacls.exe', [target], { encoding: 'utf8', windowsHide: true })
const aclEntries = (output: string) =>
  output
    .split(/\r?\n/)
    .filter((line) => /:\(/.test(line))
    .map((line) => line.trim())

test(
  'a relay directory that already exists is made private before the credentials file is created',
  { skip, timeout: 10000 },
  async (t) => {
    // Created by an ordinary process, the directory inherits the ordinary ACL of
    // its parent instead of the relay's protected current-user-only one.
    const { dir } = await setup(t, undefined, (home) => mkdirSync(join(home, 'relay')))
    assert.equal(readdirSync(dir).length, 1)
    const acl = icacls(dir)
    const entries = aclEntries(acl)
    // The current user with full control and network logons with none: nothing
    // inherited from the parent survives, exactly as for a directory made fresh.
    assert.equal(entries.length, 2)
    assert.ok(entries.some((entry) => /:\(N\)$/.test(entry)), acl)
    assert.ok(entries.some((entry) => /:\(F\)$/.test(entry)), acl)
    assert.ok(entries.every((entry) => !entry.includes('(I)')), acl)
  },
)

test(
  'a plain file in the way of the relay directory is never opened or changed',
  { skip, timeout: 10000 },
  async (t) => {
    let blocker = ''
    let before = ''
    // Publishing fails, and the blocker comes out exactly as it went in: the
    // relay must not have touched the permissions of something it did not create.
    await assert.rejects(
      setup(t, undefined, (home) => {
        blocker = join(home, 'relay')
        writeFileSync(blocker, 'not a directory')
        before = icacls(blocker)
      }),
      /Cannot secure or publish hook relay/,
    )
    // A temp directory may carry explicit rather than inherited ACEs (such as
    // on CI runners), so verify the file starts without the relay's deny-network
    // ACE rather than assuming `(I)` is present.
    const initial = aclEntries(before)
    assert.ok(initial.length > 0, before)
    assert.ok(initial.every((entry) => !/:\(N\)$/.test(entry)), before)
    assert.equal(readFileSync(blocker, 'utf8'), 'not a directory')
    assert.equal(icacls(blocker), before)
  },
)

test(
  'relay fails open with {} and exit 0 on unexpected dispatch errors and stays healthy afterwards',
  { skip, timeout: 10000 },
  async (t) => {
    const { store, post } = await setup(t)
    const origUpdate = store.update.bind(store)
    let inProcessCalls = 0
    store.update = ((id: string, fn: any) => {
      inProcessCalls++
      if (inProcessCalls === 1) {
        throw Error('transient storage failure')
      }
      return origUpdate(id, fn)
    }) as typeof store.update
    assert.deepEqual(await post().done, { code: 0, text: '{}' })
    assert.equal(inProcessCalls, 1)
    // Verify the second hook is still served by this live in-process relay, not sibling CLI fallback.
    assert.deepEqual(await post().done, { code: 0, text: '{}' })
    assert.equal(inProcessCalls, 2)
  },
)

test('post-tool relay gives the review its full time budget', { skip, timeout: 10000 }, async (t) => {
  const { store, post } = await setup(t, async () => ({
    text: 'Check the result.',
    usage: { input: 1, output: 1, cached: 0 },
  }))
  // Observe the real timers without sleeping through a review deadline.
  const timer = t.mock.method(globalThis, 'setTimeout')
  const result = await post().done
  assert.equal(result.code, 0)
  assert.match(result.text, /<advisor-review>/)
  assert.equal(store.history('test')[0].outcome, 'advice')
  assert.ok(timer.mock.calls.some(({ arguments: args }) => args[1] === MAX_RELAY_TIMEOUT_MS))
})

test('a local review that takes longer than five seconds is delivered exactly once', { skip, timeout: 20000 }, async (t) => {
  let sends = 0
  const { store, post } = await setup(t, async () => {
    sends++
    await delay(5500)
    return { text: 'Check the report.', usage: { input: 1, output: 3, cached: 0 } }
  })
  const result = await post('PostToolUse', 'test', 14000).done
  assert.equal(result.code, 0)
  assert.match(JSON.parse(result.text).hookSpecificOutput.additionalContext, /Check the report\./)
  assert.equal(sends, 1)
  assert.deepEqual(store.history('test').map((row) => row.outcome), ['advice'])
})

test('relay assigns connection and initial wait limits before accepting work', { skip }, async (t) => {
  const listen = t.mock.method(Server.prototype, 'listen')
  await setup(t)
  const server = listen.mock.calls[0].this as Server
  assert.equal(server.maxConnections, 64)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const socket = new Socket()
  server.emit('connection', socket)
  t.mock.timers.tick(4999)
  assert.equal(socket.destroyed, false)
  t.mock.timers.tick(1)
  assert.equal(socket.destroyed, true)
})
