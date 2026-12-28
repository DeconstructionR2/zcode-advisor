import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'win32') throw Error('The hook relay benchmark requires Windows')
// It measures the checkout's dist/; a private output root would leave that stale.
if (process.env.ZCODE_ADVISOR_DIST) throw Error('Unset ZCODE_ADVISOR_DIST: the benchmark measures dist/ in the checkout')
const root = fileURLToPath(new URL('../', import.meta.url))
const exe = join(root, 'dist', 'relay.exe')
const mcp = join(root, 'dist', 'server.mjs')
for (const file of [exe, mcp, join(root, 'dist', 'hook.mjs')])
  assert(existsSync(file), 'Run npm run build first')
const home = mkdtempSync(join(tmpdir(), 'advisor-bench-'))
const data = join(home, 'plugin data')
const env = {
  SystemRoot: process.env.SystemRoot,
  PATH: join(process.env.SystemRoot, 'System32'),
  HOME: home,
  USERPROFILE: home,
  APPDATA: home,
  LOCALAPPDATA: home,
  TMP: home,
  TEMP: home,
  ZCODE_PLUGIN_DATA: data,
  ZCODE_PLUGIN_ROOT: root,
}
const warmup = 8,
  samples = 100,
  every = 30
const modes = ['off', 'proactive']
const session = (mode, i) => `bench-${mode}-${Math.floor(i / (every - 1))}`

function fixture() {
  mkdirSync(data)
  const folder = join(home, '.zcode', 'cli', 'db')
  mkdirSync(folder, { recursive: true })
  const db = new DatabaseSync(join(folder, 'db.sqlite'))
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE message(id TEXT, session_id TEXT, sequence INTEGER, time_created INTEGER, data TEXT);
      CREATE TABLE part(session_id TEXT, message_id TEXT, data TEXT);`)
    const add = db.prepare('INSERT INTO message VALUES (?,?,0,1,?)')
    for (const mode of modes)
      for (let i = 0; i < warmup + samples; i += every - 1) {
        add.run('first', session(mode, i), '{"role":"user","semantics":{"kind":"message"}}')
      }
  } finally {
    db.close()
  }
}

async function post(mode, i, fallback = false) {
  const id = session(mode, i)
  const input = JSON.stringify({
    hook_event_name: 'PostToolUse',
    session_id: id,
    tool_name: 'Read',
    tool_use_id: `call-${i}`,
    tool_input: { file_path: 'sample.txt' },
    tool_response: 'OK',
  })
  // No Node on the timed child's PATH: a failed handshake must fail the benchmark,
  // not silently measure a fallback (or a fast but nonfunctional subprocess).
  const options = {
    cwd: home,
    windowsHide: true,
    timeout: 5000,
    env: { ...env, ZCODE_SESSION_ID: id, PATH: fallback ? dirname(process.execPath) : env.PATH },
  }
  const start = performance.now()
  const child = spawn(exe, [], options)
  const closed = once(child, 'close')
  let out = ''
  child.stdout.on('data', (chunk) => {
    out += chunk
  })
  child.stderr.resume()
  child.stdin.on('error', () => {})
  child.stdin.end(input)
  const [code] = await closed
  const ms = performance.now() - start
  assert.equal(code, 0, 'Hook process failed')
  assert.deepEqual(JSON.parse(out), {})
  return ms
}

function verify() {
  const db = new DatabaseSync(join(data, 'state.sqlite'), { readOnly: true })
  try {
    const state = db.prepare('SELECT state FROM sessions WHERE id=?')
    for (let i = 0; i < warmup + samples; i += every - 1) {
      const entry = JSON.parse(state.get(session('proactive', i)).state)
      assert.equal(entry.steps, Math.min(every - 1, warmup + samples - i))
      assert.equal(entry.probe?.first, 'first', 'The mock ZCode database was not sampled')
    }
    assert.equal(db.prepare('SELECT count(*) AS n FROM audit').get().n, 0, 'Unexpected consultation')
  } finally {
    db.close()
  }
}

let server, closed
try {
  fixture()
  console.log(`PostToolUse, spawn to close, ${samples} fresh processes per case, ${warmup} warmups, ms`)
  console.log('MCP unavailable, Node fallback (one call):', (await post('fallback', 0, true)).toFixed(2))
  server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', mcp], {
    env,
    cwd: home,
    windowsHide: true,
  })
  closed = once(server, 'close')
  server.stdout.resume()
  server.stderr.resume()
  const dir = join(data, 'relay')
  const until = Date.now() + 10000
  while (!existsSync(dir) || !readdirSync(dir).some((f) => f.endsWith('.ipc'))) {
    if (server.exitCode !== null || Date.now() > until)
      throw Error('Production relay did not start. Check dist/server.mjs and dist/relay.exe.')
    await delay(20)
  }
  for (const mode of modes) {
    writeFileSync(
      join(data, 'config.json'),
      JSON.stringify({
        providers: [],
        sessionOverrides: {},
        defaultAdvisor: { mode, reviewEverySteps: every, midTurn: false, timeoutMs: 180000 },
      }),
    )
    const times = []
    for (let i = 0; i < warmup + samples; ++i) {
      const ms = await post(mode, i)
      if (i >= warmup) times.push(ms)
    }
    times.sort((a, b) => a - b)
    const percentile = (p) => times[Math.ceil(p * samples) - 1].toFixed(2)
    console.log(
      mode === 'off' ? 'off' : `proactive below N=${every}`,
      `p50=${percentile(0.5)} p95=${percentile(0.95)} max=${percentile(1)} <15ms=${times.filter((t) => t < 15).length}/${samples}`,
    )
  }
  verify()
} finally {
  if (server) {
    server.stdin.end()
    const kill = setTimeout(() => server.kill(), 2000)
    await closed
    clearTimeout(kill)
  }
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
}
