import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { saveProvider, select } from '../src/core/config.ts'
import type { Engine } from '../src/core/consultation.ts'
import { Store } from '../src/core/state-ledger.ts'
import { startRelay } from '../src/hooks/relay.ts'

const exe = fileURLToPath(new URL('../dist/relay.exe', import.meta.url))
const skip =
  process.platform !== 'win32' || !existsSync(exe) || !existsSync(join(dirname(exe), 'hook.mjs'))
    ? 'Requires a Windows production build'
    : false

async function setup(t: TestContext, send?: Engine['send']) {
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
  await startRelay({ store, send }, shutdown.signal)
  function post(event = 'PostToolUse', session = 'test') {
    const child = spawn(exe, [], {
      cwd: home,
      windowsHide: true,
      timeout: 5000,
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
