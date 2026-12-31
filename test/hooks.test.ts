import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { digest, MAX_GLOBAL_CONCURRENT_LEASES, SCHEMA_VERSION, Store, type State } from '../src/core/state-ledger.ts'
import {
  config,
  current,
  deleteProvider,
  select,
  saveProvider,
  secrets,
  MIN_REDACTED_SECRET_LENGTH,
  redact,
  redactor,
} from '../src/core/config.ts'
import {
  consult,
  DEFAULT_ADVISOR_CONTEXT_WINDOW,
  eligibilityOf,
  MAX_CONSECUTIVE_TOOL_CONSULTS,
  MAX_CONSECUTIVE_TOOL_FAILURES,
  MAX_SUBAGENT_CONSULTS,
  MAX_SUBAGENT_CONSULTS_PER_PARENT_TURN,
  MAX_SUBAGENT_FAILURES,
  MAX_TOOL_CONSULTS_PER_TURN,
  type Engine,
} from '../src/core/consultation.ts'
import { importProviders } from '../src/core/importer.ts'
import { readSessionLineage, readTranscript } from '../src/core/transcript-reader.ts'
import { serialize } from '../src/core/transcript-serializer.ts'
import { act } from '../src/mcp/actions.ts'
import { fallback, guidance, toolFallback } from '../src/core/prompts.ts'
import { dispatch, failureSignature, toolName } from '../src/hooks/dispatch.ts'
import { parseEvent } from '../src/hooks/events.ts'
import { bind, consume, resolveSubagentBinding } from '../src/hooks/binding.ts'
import type { Selection } from '../src/core/types.ts'
import { built } from './built.ts'

function setup(t: TestContext, mode: Selection['mode'] = 'tool') {
  const dir = mkdtempSync(join(tmpdir(), 'advisor-'))
  const store = new Store(dir, join(dir, 'isolated'))
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const key = randomUUID()
  saveProvider(
    store,
    {
      id: 'review',
      name: 'Reviewer',
      baseURL: 'https://example.org/v1',
      protocol: 'chat',
      models: [{ id: 'strong', efforts: ['high'], supportsImages: false, contextWindow: 64000 }],
    },
    key,
  )
  select(store, 'draft', { mode, provider: 'review', model: 'strong', effort: 'high' })
  const calls: string[] = []
  const engine: Engine = {
    store,
    send: async (p, m, e, k, prompt) => {
      calls.push(JSON.stringify(prompt))
      return { text: 'NO_CONCERNS', usage: { input: 10, output: 2, cached: 4 } }
    },
  }
  const run = (event: string, args: Record<string, unknown> = {}, id = 'a') =>
    dispatch(engine, { session_id: id, hook_event_name: event, cwd: process.cwd(), ...args }) as Promise<any>
  const post = (id = randomUUID() as string) =>
    run('PostToolUse', { tool_name: 'Read', tool_use_id: id, tool_input: {}, tool_response: 'OK' })
  const user = (prompt = 'review this') => run('UserPromptSubmit', { prompt })
  const stop = () => run('Stop', { last_assistant_message: 'ready' })
  return { engine, store, run, post, user, stop, calls, key }
}
test('draft freezes once, commands use ZCode expanded text, sessions never inherit later edits', async (t) => {
  const { store, run, user } = setup(t)
  const start = await run('SessionStart')
  assert.match(start.hookSpecificOutput.additionalContext, /^<advisor>/)
  select(store, 'draft', { mode: 'off' })
  assert.deepEqual(await run('SessionStart', {}, 'b'), {})
  await user(
    'Run custom command /advisor.\nCommand source: user/plugin.\n\nZCODE_ADVISOR_COMMAND: steps 8\nReport only…',
  )
  await user('/advisor mode hybrid')
  await run('SessionStart', {}, 'c')
  await run('SessionStart', { source: 'resume' }, 'b')
  const c = config(store)
  assert.deepEqual(current(c, 'a'), current(c, 'draft'))
  assert.equal(current(c, 'b').mode, 'off')
  assert.equal(current(c, 'c').reviewEverySteps, 8)
  assert.equal(current(c, 'c').midTurn, false)
  for (const n of [0, -1, 1.5, 31]) assert.throws(() => select(store, 'a', { reviewEverySteps: n }))
  assert.equal(JSON.stringify(c).includes('apiKey'), false)
})
test('guidance is shared by start and prompt, per session, and rearmed by UI mode changes', async (t) => {
  const { run, user, store } = setup(t)
  assert.equal((await run('SessionStart')).hookSpecificOutput.additionalContext, guidance)
  assert.deepEqual(await run('SessionStart', { source: 'resume' }), {})
  assert.deepEqual(await user(), {})
  const first = await run('UserPromptSubmit', { prompt: 'first' }, 'b')
  assert.equal(first.hookSpecificOutput.additionalContext, guidance)
  assert.deepEqual(await run('SessionStart', {}, 'b'), {})

  select(store, 'a', { mode: 'hybrid' })
  assert.deepEqual(await user(), {})
  select(store, 'a', { mode: 'tool' })
  select(store, 'a', { mode: 'off' })
  select(store, 'a', { mode: 'tool' })
  assert.equal((await user()).hookSpecificOutput.additionalContext, guidance)
  assert.deepEqual(await user(), {})
  select(store, 'a', { mode: 'proactive' })
  assert.deepEqual(await user(), {})
  select(store, 'a', { mode: 'hybrid' })
  const feedback = (await user('/advisor status')).hookSpecificOutput.additionalContext
  assert.match(feedback, /"mode":"hybrid"/)
  assert.equal(feedback.slice(feedback.indexOf('<advisor>')), guidance)
  assert.deepEqual(await user(), {})
  assert.deepEqual(await run('UserPromptSubmit', { prompt: 'again' }, 'b'), {})
})
test('compact start injects immediately; a probe-detected compaction rearms the next prompt', async (t) => {
  const { run, user, store, post } = setup(t, 'hybrid')
  select(store, 'a', { midTurn: true })
  let marker = ''
  store.reader.sample = () => ({ first: 'first', count: 3, marker })
  await run('SessionStart')
  marker = 'compact-1'
  const compact = await run('SessionStart', { source: 'compact' })
  assert.equal(compact.hookSpecificOutput.additionalContext, guidance)
  assert.deepEqual(await user(), {})
  await post()
  assert.deepEqual(await user(), {})
  marker = 'compact-2'
  await post()
  assert.equal((await user()).hookSpecificOutput.additionalContext, guidance)
  assert.deepEqual(await user(), {})
})
test('tool mode notices silent compaction at prompt time without starting a review', async (t) => {
  const { run, user, store, calls } = setup(t)
  let marker = 'before'
  store.reader.sample = () => ({ first: 'first', count: 3, marker })
  await run('SessionStart')
  assert.deepEqual(await user(), {})
  marker = 'after'
  assert.equal((await user()).hookSpecificOutput.additionalContext, guidance)
  assert.deepEqual(await user(), {})
  assert.equal(calls.length, 0)
})
function expanded(name: string, source: string, args: string) {
  return `Run custom command /${name}.\r\nCommand source: ${source}.\r\n\r\nZCODE_ADVISOR_COMMAND: ${args}\r\nReport only the hook result.`
}
test('raw and expanded controls preserve work, lease, dedup, pending bindings and sidecar', async (t) => {
  const { run, user, store, post, stop, calls } = setup(t, 'hybrid')
  await run('SessionStart')
  await user()
  await post('same')
  await run('PreToolUse', { tool_name: toolName, tool_use_id: 'pending' })
  store.update('a', (state) => {
    state.busy = { owner: 'active', turn: state.turn, until: Date.now() + 30000 }
  })
  const before = store.state('a')
  const log = readFileSync(store.log('a'), 'utf8')
  for (const prompt of [
    '/advisor',
    '/advisor status',
    '/zcode-advisor:advisor status',
    expanded('zcode-advisor:advisor', 'local', 'status'),
    '/zcode-advisor/advisor steps 3',
    expanded('advisor', 'user/plugin', 'mid on'),
    expanded('zcode-advisor:advisor', 'project/local', 'model review/strong high'),
    expanded('zcode-advisor/advisor', 'local/commands', 'steps 8'),
    '/advisor steps 99',
    '/advisor unknown',
    '/advisor ask extra',
    expanded('advisor', 'user/zcode', 'ask extra'),
  ]) {
    const output = await user(prompt)
    assert.match(output.hookSpecificOutput.additionalContext, /^Advisor: /, prompt)
    assert.doesNotMatch(output.hookSpecificOutput.additionalContext, /<advisor>|call advisor/, prompt)
    assert.equal(store.state('a').turn, before.turn, prompt)
    assert.equal(store.state('a').steps, before.steps, prompt)
    assert.deepEqual(store.state('a').busy, before.busy, prompt)
  }
  assert.deepEqual(await stop(), {})
  assert.equal(store.state('a').steps, before.steps)
  for (const prompt of ['/advisor off', '/advisor ask', '/advisor mode proactive']) {
    const output = await user(prompt)
    assert.match(output.hookSpecificOutput.additionalContext, /^Advisor: /, prompt)
    assert.doesNotMatch(output.hookSpecificOutput.additionalContext, /<advisor>|call advisor/, prompt)
    assert.equal(store.state('a').turn, before.turn, prompt)
    assert.equal(store.state('a').steps, before.steps, prompt)
    assert.equal(store.state('a').busy, undefined, prompt)
  }
  assert.equal(current(config(store), 'a').reviewEverySteps, 8)
  assert.equal(current(config(store), 'a').midTurn, true)
  const on = (await user('/zcode-advisor:advisor mode hybrid')).hookSpecificOutput.additionalContext
  assert.match(on, /"mode":"hybrid"/)
  assert.equal(on.slice(on.indexOf('<advisor>')), guidance)
  assert.doesNotMatch((await user('/advisor on')).hookSpecificOutput.additionalContext, /<advisor>/)
  await post('same')
  assert.equal(store.state('a').steps, before.steps)
  assert.equal(consume(store, {}), undefined)
  assert.equal(consume(store, { _session_id: 'a' }), 'a')
  assert.equal(readFileSync(store.log('a'), 'utf8'), log)
  assert.deepEqual(await user(), {})
  assert.equal(calls.length, 0)
})
test('valid ask starts a real turn and can carry pending guidance', async (t) => {
  const { run, user, store, post } = setup(t, 'hybrid')
  await user()
  for (const prompt of ['/advisor ask', expanded('zcode-advisor/advisor', 'local/plugin', 'ask')]) {
    await post('reuse')
    assert.equal(store.state('a').steps, 1)
    await run('PreToolUse', { tool_name: toolName, tool_use_id: 'pending' })
    const turn = store.state('a').turn
    select(store, 'a', { mode: 'off' })
    select(store, 'a', { mode: 'hybrid' })
    const output = (await user(prompt)).hookSpecificOutput.additionalContext
    assert.match(output, /call advisor\(\{\}\)/)
    assert.equal(output.slice(output.indexOf('<advisor>')), guidance)
    assert.equal(store.state('a').turn, turn + 1)
    assert.equal(store.state('a').steps, 0)
    assert.equal(consume(store, { _session_id: 'a' }), undefined)
    assert.equal(JSON.parse(readFileSync(store.log('a'), 'utf8').trim().split('\n').at(-1)!).prompt, prompt)
  }
})
test('embedded text, unrelated commands and incomplete expansion are ordinary prompts', async (t) => {
  const { store, user, run } = setup(t)
  await run('SessionStart')
  for (const prompt of [
    'please explain /advisor off',
    '/advisor off\nthis is an example',
    '/advisor-other off',
    '/other:advisor off',
    'ZCODE_ADVISOR_COMMAND: off',
    `example:\n${expanded('advisor', 'local/plugin', 'off')}`,
    expanded('other/advisor', 'user/plugin', 'off'),
    'Run custom command /advisor.\nCommand source: user/plugin.\n\nExample:\nZCODE_ADVISOR_COMMAND: off',
  ]) {
    const turn = store.state('a').turn
    assert.deepEqual(await user(prompt), {}, prompt)
    assert.equal(store.state('a').turn, turn + 1)
    assert.equal(current(config(store), 'a').mode, 'tool')
  }
})
test('PreToolUse overwrites forged ID, ambiguous pending calls fail closed, consumed once', async (t) => {
  const { run, store } = setup(t)
  const input = { tool_name: toolName, tool_input: { _session_id: 'other', question: 'same' }, tool_use_id: 'call' }
  const pre = await run('PreToolUse', input)
  assert.deepEqual(pre.hookSpecificOutput, {
    permissionDecision: 'allow',
    hookEventName: 'PreToolUse',
    updatedInput: { _session_id: 'a', question: 'same' },
  })
  await run('PreToolUse', input, 'b')
  // Anonymous calls without _session_id never consume any session's pending row.
  assert.equal(consume(store, { question: 'same' }), undefined)
  assert.equal(consume(store, { _session_id: 'a', question: 'same' }), 'a')
  assert.equal(consume(store, { _session_id: 'a', question: 'same' }), undefined)
  // Even when only one session remains with matching cwd + question, anonymous calls fail closed.
  assert.equal(consume(store, { question: 'same' }, 'wrong'), undefined)
  assert.equal(consume(store, { question: 'same' }), undefined)
  assert.equal(consume(store, { _session_id: 'b', question: 'same' }), 'b')
  assert.equal(consume(store, { _session_id: 'b', question: 'same' }), undefined)
  // Ambiguous duplicate pending bindings for the same session and question also fail closed.
  await run('PreToolUse', { ...input, tool_use_id: 'dup-1' }, 'c')
  await run('PreToolUse', { ...input, tool_use_id: 'dup-2' }, 'c')
  assert.equal(consume(store, { _session_id: 'c', question: 'same' }), undefined)
  assert.deepEqual(await run('PreToolUse', { ...input, tool_name: 'mcp__other__advisor' }), {})
})
test('proactive: N, self-ignore, failure, silence, new work after block, JSONL and cap', async (t) => {
  const { run, post, stop, calls, store, user, engine } = setup(t, 'proactive')
  assert.deepEqual(await run('SessionStart'), {})
  await user()
  assert.equal(current(config(store), 'a').reviewEverySteps, 5)
  await post('dup')
  await post('dup')
  await run('PostToolUse', { tool_name: toolName, tool_use_id: 'self' })
  assert.equal(store.state('a').steps, 1)
  await run('PostToolUseFailure', { tool_name: 'Bash', error: 'failure', tool_use_id: 'failed' })
  await post()
  await post()
  assert.equal(calls.length, 0)
  assert.deepEqual(await post(), {})
  assert.equal(calls.length, 1)
  assert.match(calls[0], /failure/)
  assert.equal(store.state('a').source, 'sidecar')
  await stop()
  assert.equal(calls.length, 1)
  await post()
  assert.deepEqual(await stop(), {})
  assert.equal(calls.length, 2)
  assert.match(calls[1], /ready/)
  engine.send = async () => ({
    text: 'Missing verification. ' + 'x'.repeat(12000),
    usage: { input: 10, output: 5, cached: 2 },
  })
  await post()
  const blocked = await stop()
  assert.equal(blocked.decision, 'block')
  assert.match(blocked.reason, /<advisor-review>/)
  assert.deepEqual(await stop(), {})
  assert.equal(store.history('a').length, 3)
  select(store, 'a', { reviewEverySteps: 1 })
  const review = await post()
  assert.ok(review.hookSpecificOutput.additionalContext.length <= 10000)
  assert.match(review.hookSpecificOutput.additionalContext, /Missing verification/)
  assert.equal(store.history('a')[0].usage?.cached, 2)
})
test('hybrid: explicit consultation resets work, no double billing, compact forces check, prompt resets N', async (t) => {
  const { run, post, user, store, stop, calls, engine } = setup(t, 'hybrid')
  await run('SessionStart')
  await user()
  select(store, 'a', { reviewEverySteps: 1 })
  await post()
  assert.equal(calls.length, 0)
  await consult(engine, 'a', 'tool')
  await run('PostToolUse', { tool_name: toolName, tool_use_id: 'self' })
  await stop()
  assert.equal(calls.length, 1)
  await post()
  await stop()
  assert.equal(calls.length, 2)
  select(store, 'a', { midTurn: true, reviewEverySteps: 2 })
  await post()
  await user()
  await post()
  assert.equal(calls.length, 2)
  await post()
  assert.equal(calls.length, 3)
  await run('SessionStart', { source: 'compact' })
  assert.deepEqual(await stop(), {})
  assert.equal(calls.length, 4)
  assert.equal(store.history('a')[0].outcome, 'no_concerns')
  await post()
  assert.equal(calls.length, 4)
  await stop()
  assert.equal(calls.length, 5)
})
test('off and below N: dispatcher latency includes disk sidecar and persisted counter', async (t) => {
  const { run, post, store, calls } = setup(t, 'off')
  await run('SessionStart')
  for (const mode of ['off', 'proactive'] as const) {
    select(store, 'a', { mode, reviewEverySteps: 30 })
    const samples = []
    for (let n = 0; n < 25; n++) {
      const start = performance.now()
      await post()
      samples.push(performance.now() - start)
    }
    const sorted = samples.sort((a, b) => a - b)
    t.diagnostic(
      `${mode}: p50 ${sorted[12].toFixed(2)} ms; p95 ${sorted[23].toFixed(2)} ms; max ${sorted[24].toFixed(2)} ms`,
    )
    assert.ok(sorted[23] < 15)
  }
  assert.equal(calls.length, 0)
})
test('test and review leases are independent, cancellation preserves work, stale results cannot block', async (t) => {
  const { engine, user, post, store, stop } = setup(t, 'hybrid')
  await user()
  await post()
  assert.equal((await consult(engine, 'a', 'tool', { signal: AbortSignal.abort() })).outcome, 'cancelled')
  assert.equal(store.state('a').steps, 1)
  const gate = Promise.withResolvers<void>()
  engine.send = async (_p, _m, _e, _k, prompt) => {
    if (prompt.system === 'Respond with OK.') await gate.promise
    return { text: 'Missing evidence.', usage: { input: 1, output: 2, cached: 0 } }
  }
  const testing = consult(engine, 'a', 'test')
  assert.equal((await stop()).decision, 'block')
  gate.resolve()
  await testing
  assert.equal(store.state('a').testing, undefined)
  await post()
  const result = stop()
  store.update('a', (s) => {
    s.busy = { owner: 'replacement', turn: s.turn, until: Date.now() + 10000 }
  })
  assert.deepEqual(await result, {})
  assert.equal(store.history('a')[0].outcome, 'steered')
  assert.equal(store.state('a').busy?.owner, 'replacement')
})
test('orphaned key never binds to a different endpoint, effort must really be transmitted', (t) => {
  const { store } = setup(t)
  const p = config(store).providers[0]
  store.write('secrets.json', { orphan: randomUUID() })
  assert.throws(() => saveProvider(store, { ...p, id: 'orphan', baseURL: 'https://example.com/v1' }))
  saveProvider(store, { ...p, models: [{ ...p.models[0], mapping: 'none' }] })
  assert.throws(() => select(store, 'a', { mode: 'hybrid', effort: 'high' }))
})
test('same model with omitted main effort accepts only explicit high, xhigh and max', async (t) => {
  const { run, user, engine, store, calls } = setup(t)
  const p = config(store).providers[0]
  saveProvider(store, {
    ...p,
    models: [{ ...p.models[0], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }],
  })
  await run('SessionStart', { model: 'review/strong' })
  await user()
  for (const effort of [undefined, 'low', 'medium', 'high', 'xhigh', 'max'] as const) {
    select(store, 'a', { effort })
    const result = await consult(engine, 'a', 'tool')
    assert.equal(
      result.outcome,
      effort && ['high', 'xhigh', 'max'].includes(effort) ? 'advice' : 'model_unavailable',
    )
  }
  assert.equal(calls.length, 3)
})

test('same model blocks equivalent effort and permits distinct tiers, including token budgets', async (t) => {
  const { user, post, engine, store, calls } = setup(t)
  await user()
  const p = config(store).providers[0]
  for (const effort of ['high', 'HIGH', 'medium', 'default']) {
    store.update('a', (state) => {
      state.main = { provider: 'review', model: 'strong', effort }
    })
    const result = await consult(engine, 'a', 'tool')
    assert.equal(result.outcome, effort.toLowerCase() === 'high' ? 'model_unavailable' : 'advice')
  }
  await post()
  saveProvider(store, { ...p, protocol: 'anthropic', models: [{ ...p.models[0], mapping: 'thinking' }] })
  assert.equal((await consult(engine, 'a', 'tool')).outcome, 'advice')
  saveProvider(store, { ...p, protocol: 'gemini' })
  store.update('a', (state) => {
    state.main = { provider: 'review', model: 'strong', effort: 'xhigh' }
  })
  assert.equal((await consult(engine, 'a', 'tool')).outcome, 'model_unavailable')
  assert.equal(calls.length, 3)
})

test('same model rejects switch-only mappings even at high; explicit Kimi effort is independent', async (t) => {
  const { run, user, engine, store, calls } = setup(t)
  await run('SessionStart', { model: 'review/strong' })
  await user()
  const p = config(store).providers[0]
  for (const protocol of ['kimi', 'chat', 'minimax', 'minimax-anthropic'] as const) {
    saveProvider(store, {
      ...p,
      protocol,
      models: [{ ...p.models[0], mapping: protocol === 'kimi' ? undefined : 'thinking' }],
    })
    assert.equal((await consult(engine, 'a', 'tool')).outcome, 'model_unavailable')
  }
  assert.equal(calls.length, 0)
  saveProvider(store, { ...p, protocol: 'kimi', models: [{ ...p.models[0], mapping: 'effort' }] })
  assert.equal((await consult(engine, 'a', 'tool')).outcome, 'advice')
  assert.equal(calls.length, 1)
})

test('never substitutes main, no secret in audit, normalized fail-open outcomes, cancellation and deadline', async (t) => {
  const { run, engine, store, key, calls, user, post, stop } = setup(t, 'hybrid')
  await run('SessionStart', { model: 'review/strong' })
  await user()
  select(store, 'a', { effort: undefined })
  assert.equal((await consult(engine, 'a', 'tool')).outcome, 'model_unavailable')
  assert.equal(calls.length, 0)
  await run('SessionStart', { model: 'main/small' })
  await user(key)
  assert.ok(!readFileSync(store.log('a'), 'utf8').includes(key))
  for (const [error, outcome] of [
    ['overflow', 'context_overflow'],
    ['unavailable', 'model_unavailable'],
    ['rate_limited', 'rate_limited'],
    [key, 'provider_error'],
  ]) {
    engine.send = async () => {
      throw Error(error)
    }
    const r = await consult(engine, 'a', 'tool')
    assert.equal(r.outcome, outcome)
    assert.ok(!r.text.includes(key))
    await post()
    assert.deepEqual(await stop(), {})
  }
  select(store, 'a', { timeoutMs: 15 })
  engine.send = async (...args) => {
    await delay(100, undefined, { signal: args[5] })
    throw Error('failed')
  }
  assert.equal((await consult(engine, 'a', 'tool')).outcome, 'timed_out')
  assert.equal((await consult(engine, 'a', 'tool', { signal: AbortSignal.abort() })).outcome, 'cancelled')
  assert.ok(!JSON.stringify(store.history('a')).includes(key))
})

test('switching off or changing advisor mid-review cancels in-flight final review and prevents blocking', async (t) => {
  const { engine, user, post, stop, store } = setup(t, 'hybrid')
  await user()
  await post()
  let started!: () => void
  const running = new Promise<void>((resolve) => {
    started = resolve
  })
  let aborted = false
  const gate = Promise.withResolvers<void>()
  engine.send = async (_p, _m, _e, _k, _prompt, signal) => {
    started()
    signal.addEventListener('abort', () => {
      aborted = true
    })
    await gate.promise
    return { text: 'Missing verification.', usage: { input: 10, output: 5, cached: 0 }, usageReported: true }
  }
  const pending = stop()
  await running
  select(store, 'a', { mode: 'off' })
  // Allow the 250ms lease watcher to fire before resolving the provider response.
  await delay(320)
  assert.equal(aborted, true)
  gate.resolve()
  assert.deepEqual(await pending, {})
  assert.equal(store.history('a')[0].outcome, 'superseded')
  assert.equal(store.state('a').steps, 1)
  assert.equal(store.state('a').busy, undefined)
})

test('control commands skip Stop without losing steps; resumed compaction forces review', async (t) => {
  const { run, user, post, stop, store, calls } = setup(t, 'proactive')
  store.reader.sample = () => ({ first: 'u1', count: 4, marker: 'compact-resumed' })
  await run('SessionStart', { source: 'resume' })
  await user()
  await post()
  assert.equal(calls.length, 1)
  await post()
  assert.equal(store.state('a').steps, 1)
  await user('/advisor status')
  assert.deepEqual(await stop(), {})
  assert.equal(calls.length, 1)
  assert.equal(store.state('a').steps, 1)
  await post()
  await stop()
  assert.equal(calls.length, 2)
  assert.equal(store.state('a').steps, 0)
})

test('ledger stores redacted full original, rejects non-English advice, and tracks unreported usage', async (t) => {
  const { engine, user, post, stop, store, key } = setup(t, 'hybrid')
  await user()
  const longEnglish = Array.from({ length: 340 }, (_, i) => `word${i}`).join(' ') + ` secret=${key}`
  engine.send = async () => ({
    text: longEnglish,
    usage: { input: 100, output: 50, cached: 40 },
    usageReported: true,
  })
  const advised = await consult(engine, 'a', 'tool')
  assert.equal(advised.outcome, 'advice')
  assert.match(advised.text, /\[The advice was cut to fit the conversation\.\]/)
  const first = store.history('a')[0]
  assert.equal(first.hasOriginal, true)
  const full = store.original('a', first.seq)
  assert.ok(full.includes('word339'))
  assert.ok(!full.includes(key))
  assert.ok(full.includes('[REDACTED]'))

  engine.send = async () => ({
    text: '这段回复完全是中文，没有按照英文输出规则返回结果，应当被拦截。',
    usage: { input: 0, output: 0, cached: 0 },
    usageReported: false,
  })
  await post()
  assert.deepEqual(await stop(), {})
  const second = store.history('a')[0]
  assert.equal(second.outcome, 'non_english')
  assert.equal(second.usage, undefined)
  assert.equal(second.hasOriginal, true)
  assert.match(store.original('a', second.seq), /完全是中文/)
  const summary = store.summary('a')
  assert.equal(summary.totals.calls, 2)
  assert.equal(summary.totals.reported, 1)
  assert.equal(summary.totals.input, 100)
  assert.equal(summary.totals.cached, 40)
  assert.equal(summary.latestAdvice, advised.text)
})

test('a momentary lock on the ledger never kills a paid review; a ledger that cannot be read is cancelled, not steered', { timeout: 30_000 }, async (t) => {
  const { engine, user, post, store } = setup(t, 'proactive')
  select(store, 'a', { reviewEverySteps: 1 })
  await user()
  // One lease poll fails with `err`; every later poll reads normally again.
  const state = store.state.bind(store)
  let failure: Error | undefined
  // Created per review and resolved by the poll that consumed that failure.
  let hit: ReturnType<typeof Promise.withResolvers<void>> | undefined
  t.mock.method(store, 'state', (id: string) => {
    if (failure) {
      const err = failure
      failure = undefined
      hit?.resolve()
      throw err
    }
    return state(id)
  })
  const review = async (err: Error) => {
    const running = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    let aborted = false
    engine.send = async (_p, _m, _e, _k, _prompt, signal) => {
      running.resolve()
      await gate.promise
      aborted = signal.aborted
      signal.throwIfAborted()
      return { text: 'Missing verification.', usage: { input: 1, output: 1, cached: 0 } }
    }
    const pending = post()
    await running.promise
    const current = Promise.withResolvers<void>()
    hit = current
    failure = err
    // The lease poll itself has consumed this failure before anything moves on.
    await current.promise
    // Let it poll once more after the failed one.
    await delay(300)
    gate.resolve()
    const result = await pending
    return { result, aborted, outcome: store.history('a')[0].outcome, steps: store.state('a').steps }
  }
  for (const err of [
    Object.assign(new Error('database is locked'), { errcode: 5 }),
    Object.assign(new Error('database table is locked'), { errcode: 6 }),
    Object.assign(new Error('database is locked'), { errcode: 261 }),
    new Error('database is locked'),
  ]) {
    const { result, aborted, outcome, steps } = await review(err)
    assert.match(result.hookSpecificOutput.additionalContext, /Missing verification/)
    assert.equal(aborted, false)
    assert.equal(outcome, 'advice')
    assert.equal(steps, 0)
  }
  // A closed ledger is this process failing, not a newer message: the advice
  // request ends as cancelled and the reserved steps are given back.
  const dead = await review(new Error('database is not open'))
  assert.deepEqual(dead.result, {})
  assert.equal(dead.aborted, true)
  assert.equal(dead.outcome, 'cancelled')
  assert.equal(dead.steps, 1)
})

test('the sidecar is appended outside the write transaction and keeps its recording rules', async (t) => {
  const { run, user, post, stop, store, calls } = setup(t, 'proactive')
  select(store, 'a', { reviewEverySteps: 1 })
  const append = store.append.bind(store)
  const inTransaction: boolean[] = []
  t.mock.method(store, 'append', (id: string, line: string) => {
    inTransaction.push(store.db.isTransaction)
    return append(id, line)
  })
  const events = () =>
    readFileSync(store.log('a'), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  await run('SessionStart')
  await user()
  // The first result is reviewed at once; a retried tool_use_id is never recorded twice.
  await post('dup')
  await post('dup')
  assert.equal(events().filter((e) => e.tool_use_id === 'dup').length, 1)
  assert.equal(events().length, 3)
  assert.equal(calls.length, 1)
  // A control command and the Stop of its turn are not recorded, nor reviewed.
  await user('/advisor status')
  await stop()
  assert.equal(events().length, 3)
  assert.equal(calls.length, 1)
  // An interrupted tool result is recorded but never reviewed.
  await run('PostToolUse', { tool_name: 'Read', tool_use_id: 'cut', tool_input: {}, tool_response: 'OK', is_interrupt: true })
  assert.equal(events().length, 4)
  assert.equal(events()[3].tool_use_id, 'cut')
  assert.equal(calls.length, 1)
  assert.deepEqual(await post(), {})
  assert.equal(calls.length, 2)
  assert.equal(events().length, 5)
  // SessionStart, the prompt and three tool results: never inside a transaction.
  assert.deepEqual(inTransaction, [false, false, false, false, false])
})

test('a failed private write leaves no temporary file behind and drops the read cache; foreign keys cascade', (t) => {
  const { store, key } = setup(t)
  const before = readFileSync(store.file('secrets.json'), 'utf8')
  const circular: Record<string, unknown> = {}
  circular.self = circular
  assert.throws(() => store.write('secrets.json', circular), TypeError)
  assert.deepEqual(readdirSync(store.dir).filter((name) => name.endsWith('.tmp')), [])
  // The previous file is untouched and still readable.
  assert.equal(readFileSync(store.file('secrets.json'), 'utf8'), before)
  assert.equal(secrets(store).review, key)
  // A successful write replaces the cached value as well.
  store.write('secrets.json', { review: 'rotated-secret-0001' })
  assert.equal(secrets(store).review, 'rotated-secret-0001')

  assert.equal(store.db.prepare('PRAGMA foreign_keys').get()?.foreign_keys, 1)
  store.appendAudit('a', {
    at: Date.now(),
    kind: 'tool',
    duration: 1,
    outcome: 'advice',
    text: 'the advice',
    original: 'the longer original advice text',
  })
  const originals = () => store.db.prepare('SELECT count(*) AS n FROM audit_original').get()?.n
  assert.equal(originals(), 1)
  store.db.prepare('DELETE FROM audit').run()
  assert.equal(originals(), 0)
})

test('deleting a provider removes its credential first: a failed write never strands a key or loses the catalog', (t) => {
  const { store, key } = setup(t)
  const p = config(store).providers[0]
  const write = store.write.bind(store)
  // The credential cannot be written: the catalog must stay exactly as it was.
  t.mock.method(store, 'write', (name: string, value: unknown) => {
    if (name === 'secrets.json') throw Error('disk full')
    return write(name, value)
  })
  assert.throws(() => deleteProvider(store, p.id), /disk full/)
  assert.equal(config(store).providers.some((x) => x.id === p.id), true)
  assert.equal(secrets(store)[p.id], key)
  t.mock.restoreAll()
  // The catalog cannot be written: the provider merely ends up without a key.
  t.mock.method(store, 'write', (name: string, value: unknown) => {
    if (name === 'config.json') throw Error('disk full')
    return write(name, value)
  })
  assert.throws(() => deleteProvider(store, p.id), /disk full/)
  assert.equal(config(store).providers.some((x) => x.id === p.id), true)
  assert.equal(secrets(store)[p.id], undefined)
  assert.equal(eligibilityOf(store, 'a'), 'missing_key')
  t.mock.restoreAll()
  // A normal delete leaves both files consistent: no provider, no key.
  deleteProvider(store, p.id)
  assert.equal(config(store).providers.length, 0)
  assert.deepEqual(secrets(store), {})
})

test('short placeholder keys are not redacted as words; explicit credential contexts and real keys still are', (t) => {
  const { store, key } = setup(t)
  const gateway = {
    id: 'gateway',
    name: 'Local gateway',
    baseURL: 'http://localhost:11434/v1',
    protocol: 'chat' as const,
    models: [{ id: 'm', efforts: [], supportsImages: false, contextWindow: 8192 }],
  }
  saveProvider(store, gateway, 'local')
  saveProvider(store, { ...gateway, id: 'ci' }, 'test')
  const clean = redactor(store)
  assert.equal(clean('Check the local variable and localhost config.'), 'Check the local variable and localhost config.')
  assert.equal(clean('Run the test suite.'), 'Run the test suite.')
  assert.equal(clean('Authorization: Bearer local'), 'Authorization: Bearer [REDACTED]')
  assert.equal(clean('api_key=local'), 'api_key=[REDACTED]')
  assert.equal(clean('access_token: test'), 'access_token: [REDACTED]')
  // The threshold itself: one below is a word, the threshold is a secret.
  assert.equal(MIN_REDACTED_SECRET_LENGTH, 8)
  saveProvider(store, { ...gateway, id: 'seven' }, 'abcdefg')
  saveProvider(store, { ...gateway, id: 'eight' }, 'abcdefgh')
  assert.equal(redact(store, 'abcdefg abcdefgh'), 'abcdefg [REDACTED]')
  // A key extending another is redacted first, whatever the save order.
  const base = 'sk-secret-12345678'
  for (const order of [
    [base, `${base}-extra`],
    [`${base}-extra`, base],
  ]) {
    for (const [i, value] of order.entries()) saveProvider(store, { ...gateway, id: `k${i}` }, value)
    const both = redact(store, `${base}-extra then ${base}`)
    assert.equal(both, '[REDACTED] then [REDACTED]')
    assert.doesNotMatch(both, /-extra/)
  }
  // A real key stays a secret everywhere, including next to short ones.
  assert.equal(clean(`see ${key} and local`), 'see [REDACTED] and local')
})

test('unsupported protocol switch reports unsupported_effort; deleteProvider & clearCredential clean state; status shows steps', async (t) => {
  const { run, user, post, store } = setup(t, 'hybrid')
  await run('SessionStart', { model: 'other/small' })
  await user()
  await post()
  const statusOut = (await user('/advisor status')).hookSpecificOutput.additionalContext
  assert.match(statusOut, /"status":"ready"/)
  assert.match(statusOut, /"steps":1/)

  const p = config(store).providers[0]
  saveProvider(store, { ...p, protocol: 'responses', models: [{ ...p.models[0], mapping: 'switch' }] })
  assert.equal(eligibilityOf(store, 'a'), 'unsupported_effort')
  assert.throws(() => select(store, 'a', { effort: 'high' }))

  saveProvider(store, p, undefined, true)
  assert.equal(secrets(store)[p.id], undefined)
  assert.equal(eligibilityOf(store, 'a'), 'missing_key')

  store.update('a', (s) => {
    s.busy = { owner: 'active', turn: s.turn, until: Date.now() + 30000 }
  })
  deleteProvider(store, p.id, 'a')
  assert.equal(config(store).providers.length, 0)
  assert.equal(current(config(store), 'a').mode, 'off')
  assert.equal(current(config(store), 'a').provider, undefined)
  assert.equal(store.state('a').busy, undefined)
  assert.equal(store.state('a').rev, 1)
})

test('credential redaction protects SQLite user messages, sidecar logs, prompts and audit originals', async (t) => {
  const { engine, store, run } = setup(t, 'tool')
  const passKey = 'PASS' + 'WORD'
  const lowerPass = 'pass' + 'word'
  const auth = 'Author' + 'ization'
  const proxyAuth = 'Proxy-' + auth
  const basicToken = ['dXNl', 'cjpw', 'YXNz'].join('')
  const media = ['SGVs', 'bG8='].join('')
  const multi = 'my secret pass'
  const two = 'two words'
  const hunter = 'hunter' + '2'
  const secrets = [basicToken, multi, two, hunter, media]
  const messageText = [
    `${auth}: Basic ${basicToken}`,
    `${passKey}="${multi}"`,
    `${lowerPass}='${two}'`,
    `${lowerPass}: ${hunter}`,
  ].join('\n')

  // SQLite user-message path (session a).
  const dbFile = join(store.home, 'cli', 'db', 'db.sqlite')
  mkdirSync(dirname(dbFile), { recursive: true })
  const db = new DatabaseSync(dbFile)
  try {
    db.exec(`CREATE TABLE session_entry(id TEXT, session_id TEXT, type TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE message(id TEXT, session_id TEXT, sequence INTEGER, time_created INTEGER, data TEXT);
      CREATE TABLE part(id TEXT, message_id TEXT, session_id TEXT, sequence INTEGER, time_created INTEGER, data TEXT);`)
    db.prepare('INSERT INTO message VALUES (?,?,?,?,?)').run(
      'm1',
      'a',
      0,
      1,
      JSON.stringify({
        role: 'user',
        semantics: {
          providerVisibility: 'visible',
          transcriptVisibility: 'visible',
          origin: 'real_user',
          kind: 'user_prompt',
        },
      }),
    )
    db.prepare('INSERT INTO part VALUES (?,?,?,?,?,?)').run(
      'p1',
      'm1',
      'a',
      0,
      1,
      JSON.stringify({ type: 'text', text: messageText }),
    )
  } finally {
    db.close()
  }
  const longAdvice =
    Array.from({ length: 320 }, (_, i) => `word${i}`).join(' ') +
    ` ${passKey}="${multi}" ${lowerPass}='${two}' ${lowerPass}: ${hunter} ${auth}: Basic ${basicToken}`
  let captured = ''
  engine.send = async (_p, _m, _e, _k, prompt) => {
    captured = prompt.blocks
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n')
    return { text: longAdvice, usage: { input: 1, output: 1, cached: 0 }, usageReported: true }
  }
  const first = await consult(engine, 'a', 'tool')
  assert.equal(first.outcome, 'advice')
  for (const secret of secrets) {
    assert.equal(captured.includes(secret), false, `prompt leaked ${secret}`)
    assert.equal(first.text.includes(secret), false, `advice leaked ${secret}`)
  }
  assert.ok(captured.includes(`${auth}: Basic [REDACTED]`))
  assert.ok(captured.includes(`${passKey}="[REDACTED]"`))
  assert.ok(captured.includes(`${lowerPass}='[REDACTED]'`))
  assert.ok(captured.includes(`${lowerPass}: [REDACTED]`))
  const entryA = store.history('a')[0]!
  assert.equal(entryA.hasOriginal, true)
  const originalA = store.original('a', entryA.seq)
  for (const secret of secrets) assert.equal(originalA.includes(secret), false, `original leaked ${secret}`)
  assert.ok(originalA.includes('[REDACTED]'))

  // Sidecar PostToolUse path (session b has no host database rows).
  await run('UserPromptSubmit', { prompt: 'review' }, 'b')
  await run(
    'PostToolUse',
    {
      tool_name: 'Read',
      tool_use_id: 'call-side',
      tool_input: {},
      tool_response: `${messageText}\n${proxyAuth}: Basic ${basicToken}\ndata:text/plain;charset=utf-8;base64,${media}`,
    },
    'b',
  )
  const sideLog = readFileSync(store.log('b'), 'utf8')
  for (const secret of [basicToken, multi, two, hunter])
    assert.equal(sideLog.includes(secret), false, `sidecar leaked ${secret}`)
  captured = ''
  const second = await consult(engine, 'b', 'tool')
  assert.equal(second.outcome, 'advice')
  for (const secret of secrets)
    assert.equal(captured.includes(secret), false, `sidecar prompt leaked ${secret}`)
  assert.ok(captured.includes('[media omitted]'))
  assert.ok(captured.includes(`${proxyAuth}: Basic [REDACTED]`))
  const entryB = store.history('b')[0]!
  assert.equal(entryB.hasOriginal, true)
  const originalB = store.original('b', entryB.seq)
  for (const secret of secrets)
    assert.equal(originalB.includes(secret), false, `sidecar original leaked ${secret}`)
})

test('escaped, URL and structured-header credentials never reach the prompt, the sidecar or the audit original', async (t) => {
  const { engine, store, run, user } = setup(t, 'tool')
  const slash = String.fromCharCode(92)
  // A quote as JSON.stringify writes it inside a string value.
  const escaped = (value: string) => slash + '"' + value + slash + '"'
  const passKey = 'pass' + 'word'
  const proxyAuth = ('Proxy-' + 'Author' + 'ization').toLowerCase()
  const basicToken = ['dXNl', 'cjpw', 'YXNz'].join('')
  const multi = 'hunter two words'
  const loginUser = 'user:' + 'pass'
  const url = `https://${loginUser}@example.com/v1`
  const secrets = [basicToken, multi, loginUser]
  // The shape of `gh api …/hooks/deliveries/ID`: request.payload is JSON in a string.
  const delivery = JSON.stringify({ request: { payload: JSON.stringify({ [passKey]: multi, url }) } })
  const headers = { headers: { [proxyAuth]: 'Basic ' + basicToken, from: 'alice@example.com' } }
  await user('debug the webhook delivery')
  await run('PostToolUse', { tool_name: 'Read', tool_use_id: 'call-escaped', tool_input: {}, tool_response: delivery }, 'a')
  await run(
    'PostToolUse',
    { tool_name: 'Read', tool_use_id: 'call-headers', tool_input: {}, tool_response: headers },
    'a',
  )
  // The sidecar keeps the JSON shape and the mail address; only the secrets are replaced.
  const sidecar = readFileSync(store.log('a'), 'utf8')
  for (const secret of secrets) assert.equal(sidecar.includes(secret), false, `sidecar leaked ${secret}`)
  const recorded = sidecar.trim().split('\n').map((line) => JSON.parse(line))
  assert.deepEqual(recorded.at(-1).tool_response, {
    headers: { [proxyAuth]: '[REDACTED]', from: 'alice@example.com' },
  })
  assert.ok(recorded.at(-2).tool_response.includes(escaped(passKey) + ':' + escaped('[REDACTED]')))
  // Long enough to be clipped for the conversation, so the full text is kept as the original.
  const advice =
    Array.from({ length: 320 }, (_, i) => `word${i}`).join(' ') +
    ` ${escaped(passKey)}: ${escaped(multi)} and ${url}`
  let captured = ''
  engine.send = async (_p, _m, _e, _k, prompt) => {
    captured = prompt.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
    return { text: advice, usage: { input: 1, output: 1, cached: 0 }, usageReported: true }
  }
  const result = await consult(engine, 'a', 'tool')
  assert.equal(result.outcome, 'advice')
  for (const secret of secrets) {
    assert.equal(captured.includes(secret), false, `prompt leaked ${secret}`)
    assert.equal(result.text.includes(secret), false, `advice leaked ${secret}`)
  }
  assert.ok(captured.includes('https://[REDACTED]@example.com/v1'))
  assert.ok(captured.includes('alice@example.com'))
  const entry = store.history('a')[0]!
  assert.equal(entry.hasOriginal, true)
  const original = store.original('a', entry.seq)
  for (const secret of secrets) assert.equal(original.includes(secret), false, `original leaked ${secret}`)
  assert.ok(original.includes('[REDACTED]'))
})

test('a bare credential keeps the rest of its line, and JSON tool output keeps its fields and screenshot', async (t) => {
  const { engine, store, run, user } = setup(t, 'tool')
  const auth = 'Author' + 'ization'
  const token = ['Zq7-', 'PLACE', '-HOLDER-x9'].join('')
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  await user(`The gateway rejects ${auth}: ${token} with 401, check the retry header`)
  // Tool output as JSON text: a header line, then a screenshot in the same payload.
  const output = JSON.stringify({
    level: 'info',
    content: [
      { type: 'text', text: `${auth}: Bearer ${token}` },
      { type: 'image', mimeType: 'image/png', data: png },
    ],
    next: 'downstream step reached',
  })
  await run('PostToolUse', { tool_name: 'Read', tool_use_id: 'call-json', tool_input: {}, tool_response: output }, 'a')
  const lines = readFileSync(store.log('a'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  // The token is gone and nothing after it was taken.
  assert.equal(lines[0].prompt, `The gateway rejects ${auth}: [REDACTED] with 401, check the retry header`)
  assert.equal(lines[1].tool_response.includes(token), false)
  assert.deepEqual(JSON.parse(lines[1].tool_response), {
    level: 'info',
    content: [
      { type: 'text', text: `${auth}: Bearer [REDACTED]` },
      { type: 'image', mimeType: 'image/png', data: png },
    ],
    next: 'downstream step reached',
  })
  let captured = ''
  engine.send = async (_p, _m, _e, _k, prompt) => {
    captured = prompt.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
    return { text: 'NO_CONCERNS', usage: { input: 1, output: 1, cached: 0 } }
  }
  assert.equal((await consult(engine, 'a', 'tool')).outcome, 'advice')
  assert.equal(captured.includes(token), false)
  assert.ok(captured.includes('with 401, check the retry header'))
  // The screenshot after the header line survives the sidecar replay as an image.
  const replayed = readTranscript(store.home, 'a', store.log('a')).messages.flatMap((m) => m.blocks)
  assert.deepEqual(
    replayed.filter((block) => block.type === 'image'),
    [{ type: 'image', mime: 'image/png', data: png }],
  )
})

test('a bare credential followed by the closing quote of its JSON string keeps the JSON and the screenshot after it', async (t) => {
  const { store, run, user } = setup(t, 'tool')
  const auth = 'Author' + 'ization'
  const token = ['Zq7-', 'PLACE', '-HOLDER-x9'].join('')
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  await user('inspect the captured page')
  let callID = 0
  const kept = []
  for (const [text, redacted] of [
    [`${auth}: ${token}`, `${auth}: [REDACTED]`],
    [`${auth}: ${token} `, `${auth}: [REDACTED] `],
    [`${auth}: ${token}  `, `${auth}: [REDACTED]  `],
    [`${auth}: Bearer ${token} `, `${auth}: Bearer [REDACTED] `],
  ]) {
    kept.push(redacted)
    const output = JSON.stringify({
      content: [
        { type: 'text', text },
        { type: 'image', mimeType: 'image/png', data: png },
      ],
      next: 'downstream step reached',
    })
    await run('PostToolUse', { tool_name: 'Browser', tool_use_id: `call-${callID++}`, tool_input: {}, tool_response: output }, 'a')
  }
  const recorded = readFileSync(store.log('a'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line).tool_response)
    .filter(Boolean)
  assert.equal(recorded.length, 4)
  // Each record stays a JSON document: its closing quote, the screenshot and
  // the later field are all in place, and only the credential changed.
  for (const [i, output] of recorded.entries()) {
    assert.deepEqual(JSON.parse(output), {
      content: [
        { type: 'text', text: kept[i] },
        { type: 'image', mimeType: 'image/png', data: png },
      ],
      next: 'downstream step reached',
    })
  }
  const replayed = readTranscript(store.home, 'a', store.log('a')).messages.flatMap((m) => m.blocks)
  assert.equal(replayed.filter((block) => block.type === 'image').length, 4)
  assert.equal(recorded.some((output) => output.includes(token)), false)
})

test('a connection test ended by an edit is reported as cancelled, not as a failed connection', async (t) => {
  const { engine, store, user } = setup(t, 'tool')
  await user()
  const gate = Promise.withResolvers<void>()
  const asking = Promise.withResolvers<void>()
  engine.send = async () => {
    asking.resolve()
    await gate.promise
    return { text: 'unused', usage: { input: 1, output: 1, cached: 0 } }
  }
  const pending = act(engine, 'a', 'test', {}, new AbortController().signal)
  await asking.promise
  // The panel stays usable while the test waits: this edit revokes it on the server.
  select(store, 'a', { mode: 'off' })
  gate.resolve()
  assert.equal((await pending).message, '已取消')
})

test('a momentary lock on the lease read after a paid answer is waited out; a lease that changed hands still ends the review', async (t) => {
  const { engine, user, store } = setup(t, 'tool')
  await user()
  const state = store.state.bind(store)
  let failures = 0
  const busy = () => Object.assign(new Error('database is locked'), { errcode: 5 })
  // Armed by the provider reply: the next lease reads fail, every later one succeeds.
  t.mock.method(store, 'state', (id: string) => {
    if (failures > 0) {
      failures--
      throw busy()
    }
    return state(id)
  })
  engine.send = async () => {
    failures = 2
    return { text: 'Advice after two locked lease reads.', usage: { input: 1, output: 9, cached: 0 }, usageReported: true }
  }
  const result = await consult(engine, 'a', 'tool')
  assert.equal(failures, 0)
  assert.equal(result.outcome, 'advice')
  assert.match(result.text, /Advice after two locked lease reads/)
  const entry = store.history('a')[0]!
  assert.equal(entry.outcome, 'advice')
  assert.equal(entry.usage?.output, 9)
  assert.equal(store.state('a').busy, undefined)

  // The lock lifts on a lease that was revoked meanwhile: that advice is not returned.
  engine.send = async () => {
    failures = 1
    setTimeout(() => select(store, 'a', { mode: 'off' }), 10)
    return { text: 'Stale advice.', usage: { input: 1, output: 1, cached: 0 }, usageReported: true }
  }
  const stale = await consult(engine, 'a', 'tool')
  assert.equal(failures, 0)
  assert.equal(stale.outcome, 'superseded')
  assert.ok(!stale.text.includes('Stale advice'))
  assert.equal(store.history('a')[0]!.outcome, 'superseded')
})

test('a truncated final or mid-turn review tells the model where the advice was cut off', async (t) => {
  const { engine, user, post, stop, store } = setup(t, 'hybrid')
  const notice = "[The advice was cut off at the advisor model's output limit.]"
  const long = Array.from({ length: 340 }, (_, i) => `point${i}`).join(' ')
  await user()
  for (const text of ['Missing verification of the boundary.', long]) {
    engine.send = async () => ({ text, truncated: true, usage: { input: 1, output: 1, cached: 0 } })
    await post()
    const blocked = await stop()
    assert.equal(blocked.decision, 'block')
    assert.match(blocked.reason, /<advisor-review>/)
    // reviewContext fits the advice a second time: the notice must survive that.
    assert.ok(blocked.reason.endsWith(notice + '\n</advice>\n</advisor-review>'), text.slice(0, 40))
    assert.equal(store.history('a')[0]!.outcome, 'truncated')
  }
  select(store, 'a', { midTurn: true, reviewEverySteps: 1 })
  const review = await post()
  assert.ok(review.hookSpecificOutput.additionalContext.includes(notice))
  assert.equal(store.history('a')[0]!.outcome, 'truncated')
})

test('consult retries a locked final ledger write and still records the paid advice', async (t) => {
  const { engine, store, user } = setup(t, 'tool')
  await user()
  const update = store.update.bind(store)
  let finalizing = false
  let failures = 2
  t.mock.method(store, 'update', (id: string, fn: (state: State) => unknown) => {
    if (finalizing && failures > 0) {
      failures--
      throw Object.assign(new Error('database is locked'), { errcode: 5 })
    }
    return update(id, fn)
  })
  engine.send = async () => {
    finalizing = true
    return { text: 'Advice after retry.', usage: { input: 1, output: 1, cached: 0 }, usageReported: true }
  }
  const result = await consult(engine, 'a', 'tool')
  assert.equal(result.outcome, 'advice')
  assert.match(result.text, /Advice after retry/)
  assert.equal(failures, 0)
  assert.equal(store.state('a').busy, undefined)
  assert.equal(store.history('a')[0]?.outcome, 'advice')
})

test('prepared private writes discard temp files when a transaction fails', (t) => {
  const { store } = setup(t)
  const p = config(store).providers[0]
  const temps = () => readdirSync(store.dir).filter((name) => name.endsWith('.tmp'))
  assert.deepEqual(temps(), [])
  assert.throws(() => saveProvider(store, { ...p, baseURL: 'https://another.example/v1' }))
  assert.deepEqual(temps(), [])
  assert.throws(() => deleteProvider(store, 'missing-provider'))
  assert.deepEqual(temps(), [])
  const write = store.write.bind(store)
  t.mock.method(store, 'write', (name: string, value: unknown, prepared?: Parameters<typeof write>[2]) => {
    if (name === 'config.json') throw Error('disk full')
    return write(name, value, prepared)
  })
  assert.throws(() => deleteProvider(store, p.id), /disk full/)
  t.mock.restoreAll()
  assert.deepEqual(temps(), [])
})

test('saving provider metadata without credential changes does not prepare secrets.json', (t) => {
  const { store } = setup(t)
  const p = config(store).providers[0]
  const prepare = store.prepareWrite.bind(store)
  const calls: string[] = []
  t.mock.method(store, 'prepareWrite', (name: string) => {
    calls.push(name)
    return prepare(name)
  })
  saveProvider(store, { ...p, name: 'Renamed' })
  assert.deepEqual(calls, ['config.json'])
  calls.length = 0
  saveProvider(store, { ...p, name: 'Renamed' }, randomUUID())
  assert.deepEqual(calls, ['secrets.json', 'config.json'])
})

test('deleting or importing without a stored credential does not prepare secrets.json', (t) => {
  const { store } = setup(t)
  const keyed = config(store).providers[0]
  saveProvider(store, { ...keyed, id: 'bare' })
  const prepare = store.prepareWrite.bind(store)
  const calls: string[] = []
  t.mock.method(store, 'prepareWrite', (name: string) => {
    calls.push(name)
    return prepare(name)
  })
  deleteProvider(store, 'bare')
  assert.deepEqual(calls, ['config.json'])
  assert.equal(importProviders(store).includes('导入失败'), false)
  assert.deepEqual(calls, ['config.json'])
  calls.length = 0
  // A provider that does have a credential still removes it through the private writer.
  deleteProvider(store, keyed.id)
  assert.deepEqual(calls, ['secrets.json', 'config.json'])
  assert.equal(secrets(store)[keyed.id], undefined)
  assert.deepEqual(readdirSync(store.dir).filter((name) => name.endsWith('.tmp')), [])
})

test('timeoutMs accepts up to 600000 and rejects larger values', (t) => {
  const { store } = setup(t)
  assert.equal(select(store, 'a', { timeoutMs: 300000 }).timeoutMs, 300000)
  assert.equal(select(store, 'a', { timeoutMs: 600000 }).timeoutMs, 600000)
  assert.throws(() => select(store, 'a', { timeoutMs: 600001 }))
  assert.throws(() => select(store, 'a', { timeoutMs: 0 }))
})

test('aborting during post-response lock retry cancels the consultation instead of accepting the answer', async (t) => {
  const { engine, user, store } = setup(t, 'tool')
  await user()
  const state = store.state.bind(store)
  let failures = 0
  let lockedReads = 0
  const busy = () => Object.assign(new Error('database is locked'), { errcode: 5 })
  t.mock.method(store, 'state', (id: string) => {
    if (failures > 0) {
      failures--
      lockedReads++
      throw busy()
    }
    return state(id)
  })
  const ac = new AbortController()
  engine.send = async () => {
    failures = 6
    setTimeout(() => {
      failures = 0
      ac.abort()
    }, 10)
    return { text: 'OK', usage: { input: 1, output: 1, cached: 0 }, usageReported: true }
  }
  const started = performance.now()
  const view = await act(engine, 'a', 'test', {}, ac.signal)
  const elapsed = performance.now() - started
  assert.equal(ac.signal.aborted, true)
  assert.equal(lockedReads, 1)
  assert.equal(view.message, '已取消')
  assert.equal(store.history('a')[0]?.outcome, 'cancelled')
  assert.equal(store.state('a').testing, undefined)
  // Abort wakes the backoff timer immediately rather than waiting through retries.
  assert.ok(elapsed < 500, `expected prompt cancellation, took ${elapsed}ms`)

  // Same check for a non-test consultation when the lock clears just after abort.
  const ac2 = new AbortController()
  engine.send = async () => {
    failures = 1
    setTimeout(() => ac2.abort(), 10)
    return { text: 'Paid advice after abort.', usage: { input: 2, output: 3, cached: 0 }, usageReported: true }
  }
  const result = await consult(engine, 'a', 'tool', { signal: ac2.signal })
  assert.equal(result.outcome, 'cancelled')
  assert.equal(result.text.includes('Paid advice'), false)
  assert.equal(store.history('a')[0]?.outcome, 'cancelled')
  assert.equal(store.state('a').busy, undefined)
})

test('post-response lock retry is interrupted by timeout, lease takeover and fatal watch errors, while finalize still retries after abort', async (t) => {
  const { engine, user, store } = setup(t, 'proactive')
  select(store, 'a', { reviewEverySteps: 1, timeoutMs: 120 })
  await user()
  const origState = store.state.bind(store)
  const origUpdate = store.update.bind(store)
  const busy = () => Object.assign(new Error('database is locked'), { errcode: 5 })

  // 1. Timeout interrupts lock retry promptly without returning or storing the paid answer.
  let lockReads = 0
  t.mock.method(store, 'state', (id: string) => {
    if (!store.db.isTransaction && lockReads > 0) {
      lockReads--
      throw busy()
    }
    return origState(id)
  })
  store.update('a', (s) => { s.steps = 1 })
  engine.send = async () => {
    lockReads = 20
    return { text: 'Paid answer after timeout.', usage: { input: 2, output: 3, cached: 0 }, usageReported: true }
  }
  const t0 = performance.now()
  const timedOut = await consult(engine, 'a', 'proactive')
  t.mock.restoreAll()
  assert.ok(performance.now() - t0 < 800)
  assert.equal(timedOut.outcome, 'timed_out')
  assert.equal(timedOut.text.includes('Paid answer'), false)
  assert.equal(store.history('a')[0]?.outcome, 'timed_out')
  assert.equal(store.history('a')[0]?.hasOriginal, undefined)
  assert.equal(store.state('a').busy, undefined)

  // 2. Watch detects lease takeover (steered) during retry backoff and drops the paid answer.
  select(store, 'a', { timeoutMs: 10_000 })
  store.update('a', (s) => { s.steps = 1 })
  let calls = 0
  let active = false
  t.mock.method(store, 'state', (id: string) => {
    if (!store.db.isTransaction && active) {
      calls++
      if (calls <= 3) throw busy()
    }
    return origState(id)
  })
  engine.send = async () => {
    active = true
    setTimeout(() => {
      origUpdate('a', (s) => { delete s.busy })
    }, 120)
    return { text: 'Paid answer after steering.', usage: { input: 2, output: 3, cached: 0 }, usageReported: true }
  }
  const steered = await consult(engine, 'a', 'proactive')
  assert.equal(steered.outcome, 'steered')
  assert.equal(steered.text.includes('Paid answer'), false)
  assert.equal(store.history('a')[0]?.outcome, 'steered')
  assert.equal(store.history('a')[0]?.hasOriginal, undefined)

  // 3. Watch fatal non-lock error during retry cancels and restores reserved steps/compacted.
  t.mock.restoreAll()
  store.update('a', (s) => {
    s.steps = 2
    s.compacted = true
  })
  let fatalCalls = 0
  let fatalMode = false
  t.mock.method(store, 'state', (id: string) => {
    if (!store.db.isTransaction && fatalMode) {
      fatalCalls++
      if (fatalCalls <= 3) throw busy()
      if (fatalCalls === 4) {
        fatalMode = false
        throw new Error('database is not open')
      }
    }
    return origState(id)
  })
  engine.send = async () => {
    fatalMode = true
    return { text: 'Paid answer after fatal.', usage: { input: 2, output: 3, cached: 0 }, usageReported: true }
  }
  const fatalRes = await consult(engine, 'a', 'proactive')
  assert.equal(fatalRes.outcome, 'cancelled')
  assert.equal(fatalRes.text.includes('Paid answer'), false)
  assert.equal(store.state('a').busy, undefined)
  assert.equal(store.state('a').steps, 2)
  assert.equal(store.state('a').compacted, true)

  // 4. Finalize still retries through transient SQLITE_BUSY even after caller signal aborts.
  t.mock.restoreAll()
  store.update('a', (s) => {
    s.steps = 4
    s.compacted = true
  })
  let finalizeLocks = 0
  t.mock.method(store, 'update', (id: string, fn: Parameters<typeof origUpdate>[1]) => {
    if (finalizeLocks > 0) {
      finalizeLocks--
      throw busy()
    }
    return origUpdate(id, fn)
  })
  const ac = new AbortController()
  engine.send = async (_p, _m, _e, _k, _pr, sig) => {
    finalizeLocks = 2
    ac.abort()
    sig.throwIfAborted()
    return { text: 'never', usage: { input: 0, output: 0, cached: 0 } }
  }
  const cancelled = await consult(engine, 'a', 'proactive', { signal: ac.signal })
  assert.equal(cancelled.outcome, 'cancelled')
  assert.equal(finalizeLocks, 0)
  assert.equal(store.state('a').busy, undefined)
  assert.equal(store.state('a').steps, 4)
  assert.equal(store.state('a').compacted, true)
})

test('max_tokens thinking-only response retries without thinking and never falls back to provider_error', async (t) => {
  const { store, user, post } = setup(t, 'tool')
  const received: Record<string, any>[] = []
  let script: { status: number; body: Record<string, unknown> }[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      const next = script.shift() ?? { status: 500, body: { error: { message: 'unexpected' } } }
      res.writeHead(next.status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(next.body))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  saveProvider(
    store,
    {
      id: 'minimax-local',
      name: 'MiniMax Local',
      baseURL: `http://127.0.0.1:${address.port}`,
      protocol: 'minimax-anthropic',
      models: [
        {
          id: 'deepseek-flash',
          contextWindow: 1_000_000,
          supportsImages: true,
          efforts: ['low', 'high', 'max'],
        },
      ],
    },
    'local-key-12345678',
  )
  select(store, 'a', { mode: 'tool', provider: 'minimax-local', model: 'deepseek-flash', effort: 'max' })
  // Build a large Chinese payload similar to the observed 236KB session.
  await user('查看跨工作区记忆并审计重复或过时内容。')
  await post('large-1')
  store.append(
    'a',
    JSON.stringify({
      hook_event_name: 'PostToolUse',
      session_id: 'a',
      tool_name: 'Read',
      tool_use_id: 'large-2',
      tool_input: {},
      tool_response: '中文上下文审计内容记录。'.repeat(6_000),
    }),
  )
  const liveEngine: Engine = { store }

  // 1. Attempt 1 hits stop_reason=max_tokens with thinking only -> Attempt 2 disables thinking and succeeds.
  script = [
    {
      status: 200,
      body: {
        stop_reason: 'max_tokens',
        content: [{ type: 'thinking', thinking: 'exhaustive reasoning that hit max_tokens' }],
        usage: { input_tokens: 46685, cache_read_input_tokens: 20992, output_tokens: 8192 },
      },
    },
    {
      status: 200,
      body: {
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: '## 1. Requirements\n- Met.\n## 2. Risks\n- Check stale links.' }],
        usage: { input_tokens: 1000, cache_read_input_tokens: 66677, output_tokens: 300 },
      },
    },
  ]
  const recovered = await consult(liveEngine, 'a', 'tool')
  assert.equal(recovered.outcome, 'advice')
  assert.match(recovered.text, /Check stale links/)
  assert.equal(received.length, 2)
  assert.equal(received[0].max_tokens, 24576 + 8192)
  assert.deepEqual(received[0].thinking, { type: 'adaptive' })
  assert.deepEqual(received[0].output_config, { effort: 'max' })
  assert.equal(received[1].max_tokens, 8192)
  assert.deepEqual(received[1].thinking, { type: 'disabled' })
  assert.ok(!('output_config' in received[1]))
  const recoveredAudit = store.history('a')[0]!
  assert.equal(recoveredAudit.outcome, 'advice')
  assert.equal(recoveredAudit.effort, undefined)
  assert.deepEqual(recoveredAudit.usage, { input: 67677 + 67677, output: 8192 + 300, cached: 20992 + 66677 })

  // 2. Both attempts return thinking-only max_tokens -> lands in empty_response (never provider_error).
  received.length = 0
  script = [
    {
      status: 200,
      body: {
        stop_reason: 'max_tokens',
        content: [{ type: 'thinking', thinking: 'attempt 1 thinking only' }],
        usage: { input_tokens: 50000, output_tokens: 8192 },
      },
    },
    {
      status: 200,
      body: {
        stop_reason: 'max_tokens',
        content: [{ type: 'thinking', thinking: 'attempt 2 thinking only' }],
        usage: { input_tokens: 50000, output_tokens: 8192 },
      },
    },
  ]
  const empty = await consult(liveEngine, 'a', 'tool')
  assert.equal(received.length, 2)
  assert.equal(empty.outcome, 'empty_response')
  assert.equal(empty.text, toolFallback('empty_response'))
  assert.notEqual(empty.outcome, 'provider_error')
  assert.deepEqual(store.history('a')[0]?.usage, { input: 100000, output: 16384, cached: 0 })

  // 3. Upstream HTTP 400 rejecting elevated max_tokens retries at default 8192 without thinking and succeeds.
  received.length = 0
  script = [
    {
      status: 400,
      body: { type: 'error', error: { type: 'invalid_request_error', message: 'max_tokens: 32768 > 8192' } },
    },
    {
      status: 200,
      body: {
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'Verify the schema bounds.' }],
        usage: { input_tokens: 20000, output_tokens: 40 },
      },
    },
  ]
  const capped = await consult(liveEngine, 'a', 'tool')
  assert.equal(received.length, 2)
  assert.equal(received[0].max_tokens, 24576 + 8192)
  assert.equal(received[1].max_tokens, 8192)
  assert.ok(!('thinking' in received[1]) && !('output_config' in received[1]))
  assert.equal(capped.outcome, 'advice')
  assert.match(capped.text, /Verify the schema bounds/)

  // 4. Same-model advisor downgrades effort to high instead of disabling thinking and violating distinctness.
  received.length = 0
  await user('Verify retry behavior on same-model downgrade.')
  store.update('a', (s) => {
    s.main = { provider: 'minimax-local', model: 'deepseek-flash' }
  })
  script = [
    {
      status: 200,
      body: {
        stop_reason: 'max_tokens',
        content: [{ type: 'thinking', thinking: 'too long' }],
        usage: { input_tokens: 10000, output_tokens: 8192 },
      },
    },
    {
      status: 200,
      body: {
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'Add a regression test for empty replies.' }],
        usage: { input_tokens: 10000, output_tokens: 50 },
      },
    },
  ]
  const sameModel = await consult(liveEngine, 'a', 'tool')
  assert.equal(sameModel.outcome, 'advice')
  assert.equal(received.length, 2)
  assert.deepEqual(received[0].output_config, { effort: 'max' })
  assert.deepEqual(received[1].output_config, { effort: 'high' })
  assert.equal(received[1].max_tokens, 8192 + 8192)
  assert.equal(store.history('a')[0]?.effort, 'high')
})

test('mixed structured Chinese+English advice passes while pure Chinese stays non_english; NO_CONCERNS and truncated stay intact', async (t) => {
  const { engine, user, post, stop, store } = setup(t, 'hybrid')
  await user('审计跨工作区记忆目录')

  // Mixed >=60% Chinese body + English section headings should be accepted as advice.
  const mixedAdvice = [
    '## 1. Requirements',
    '- "审计跨工作区记忆目录" — **met**: 已完成全部 121 份记忆文件的扫描和重复归类。',
    '',
    '## 2. Risks',
    '- **hermes-local-agent-footprint.md 未改写**：文件仍声称已删压缩包存在，请补读并修正。',
    '- **死链复查有遗漏**：请补扫两个重命名条目并确认无残留。',
  ].join('\n')
  engine.send = async () => ({
    text: mixedAdvice,
    usage: { input: 267404, output: 8050, cached: 67840 },
    usageReported: true,
  })
  const mixed = await consult(engine, 'a', 'tool')
  assert.equal(mixed.outcome, 'advice')
  assert.match(mixed.text, /## 1\. Requirements/)
  assert.match(mixed.text, /hermes-local-agent-footprint\.md/)

  // Truncated non-empty mixed advice still lands in truncated with the output-limit notice.
  engine.send = async () => ({
    text: mixedAdvice,
    truncated: true,
    usage: { input: 1000, output: 8192, cached: 0 },
    usageReported: true,
  })
  const trunc = await consult(engine, 'a', 'tool')
  assert.equal(trunc.outcome, 'truncated')
  assert.ok(trunc.text.endsWith(fallback('truncated')))

  // NO_CONCERNS in final review stays silent.
  engine.send = async () => ({
    text: 'NO_CONCERNS',
    usage: { input: 500, output: 5, cached: 0 },
    usageReported: true,
  })
  await post()
  assert.deepEqual(await stop(), {})
  assert.equal(store.history('a')[0]?.outcome, 'no_concerns')

  // Pure Chinese prose without English headings or substantial Latin stays rejected as non_english.
  engine.send = async () => ({
    text: '这份回答全部都是中文说明，没有任何英文标题或英文正文，应当继续被语言校验拦截。',
    usage: { input: 1000, output: 200, cached: 0 },
    usageReported: true,
  })
  const rejected = await consult(engine, 'a', 'tool')
  assert.equal(rejected.outcome, 'non_english')
  assert.equal(rejected.text, toolFallback('non_english'))
  assert.equal(store.history('a')[0]?.hasOriginal, true)
})

test('optimistic 1M contextWindow trims large multi-turn transcripts to default cap without falsely overflowing a single large message', async (t) => {
  const { engine, store, user } = setup(t, 'tool')
  const p = config(store).providers[0]!
  saveProvider(store, {
    ...p,
    models: [{ ...p.models[0]!, contextWindow: 1_000_000 }],
  })
  assert.equal(DEFAULT_ADVISOR_CONTEXT_WINDOW, 200_000)

  // Multi-turn session (about 240k estimated tokens > 200k cap, < 1M model window): trims middle turns.
  await user('Inspect memory files.')
  for (let i = 0; i < 8; i++) {
    store.append(
      'a',
      JSON.stringify({
        hook_event_name: 'PostToolUse',
        session_id: 'a',
        tool_name: 'Read',
        tool_use_id: `big-${i}`,
        tool_input: {},
        tool_response: `chunk-${i}-` + 'x'.repeat(90_000),
      }),
    )
  }
  let captured = ''
  engine.send = async (_p, _m, _e, _k, prompt) => {
    captured = prompt.blocks.map((b) => (b.type === 'text' ? b.text : '')).join('')
    return { text: 'Trimmed cleanly.', usage: { input: 1, output: 1, cached: 0 }, usageReported: true }
  }
  const trimmed = await consult(engine, 'a', 'tool')
  assert.equal(trimmed.outcome, 'advice')
  assert.match(captured, /\[\.\.\. earlier messages omitted \.\.\.\]/)
  assert.match(captured, /\[omitted \d+ earlier messages?\]/)
  assert.ok(captured.includes('chunk-7-'))
  assert.ok(captured.includes('Reminder: write your advice in English'))

  // Single massive prompt (about 250k estimated tokens > 200k cap, < 1M window): falls back to model.contextWindow.
  captured = ''
  store.append(
    'b',
    JSON.stringify({
      hook_event_name: 'UserPromptSubmit',
      session_id: 'b',
      prompt: 'giant-' + 'z'.repeat(750_000),
    }),
  )
  const fallbackBig = await consult(engine, 'b', 'tool')
  assert.equal(fallbackBig.outcome, 'advice')
  assert.ok(captured.includes('giant-'))
})

test('pre-flight eligibility reports actionable reasons and isolates LLM-only anti-lying wording from UI tests', async (t) => {
  const { engine, store, user } = setup(t, 'tool')
  await user('Check pre-flight errors.')

  // busy slot -> dedicated outcome + actionable message
  store.update('a', (state) => {
    state.busy = { owner: 'other', turn: state.turn, until: Date.now() + 30_000 }
  })
  const busyRes = await consult(engine, 'a', 'tool')
  assert.equal(busyRes.outcome, 'busy')
  assert.equal(busyRes.text, toolFallback('busy', 'busy'))
  store.update('a', (state) => {
    delete state.busy
  })

  // same_model -> actionable message
  store.update('a', (state) => {
    state.main = { provider: 'review', model: 'strong', effort: 'high' }
  })
  const sameRes = await consult(engine, 'a', 'tool')
  assert.equal(sameRes.outcome, 'model_unavailable')
  assert.equal(sameRes.text, toolFallback('model_unavailable', 'same_model'))
  store.update('a', (state) => {
    delete state.main
  })

  // missing_key -> actionable message for tool, plain fallback (no LLM reminder) for UI test
  const p = config(store).providers[0]!
  saveProvider(store, p, undefined, true)
  const keyTool = await consult(engine, 'a', 'tool')
  assert.equal(keyTool.outcome, 'model_unavailable')
  assert.equal(keyTool.text, toolFallback('model_unavailable', 'missing_key'))
  const keyTest = await consult(engine, 'a', 'test')
  assert.equal(keyTest.outcome, 'model_unavailable')
  assert.equal(keyTest.text, fallback('model_unavailable'))
  assert.doesNotMatch(keyTest.text, /Do not claim to the user/)

  // When both key is missing and effort is unsupported, consult() agrees with eligibilityOf() on missing_key.
  saveProvider(store, { ...p, models: [{ ...p.models[0]!, efforts: [] }] }, undefined, true)
  assert.equal(eligibilityOf(store, 'a'), 'missing_key')
  const bothBroken = await consult(engine, 'a', 'tool')
  assert.equal(bothBroken.outcome, 'model_unavailable')
  assert.equal(bothBroken.text, toolFallback('model_unavailable', 'missing_key'))
})

test('intent-only stub responses trigger empty_response downgrade or fail cleanly without blocking Stop', async (t) => {
  const { engine, store, user, post, stop } = setup(t, 'hybrid')
  const p = config(store).providers[0]!
  saveProvider(store, {
    ...p,
    protocol: 'anthropic',
    models: [{ ...p.models[0]!, efforts: ['medium', 'high'], mapping: 'effort' }],
  })
  await user('Review this patch.')

  // 1. First attempt returns an intent-only stub; retryPlan downgrades effort and recovers real advice.
  let attempt = 0
  engine.send = async () => {
    attempt++
    if (attempt === 1) {
      return {
        text: "I'll start by inspecting src/core/consultation.ts to check the retry flow.",
        usage: { input: 100, output: 15, cached: 0 },
        usageReported: true,
      }
    }
    return {
      text: '1. Requirements\n- Checked.\n2. Risks\n- No blockers.',
      usage: { input: 100, output: 20, cached: 80 },
      usageReported: true,
    }
  }
  const recovered = await consult(engine, 'a', 'tool')
  assert.equal(attempt, 2)
  assert.equal(recovered.outcome, 'advice')
  assert.match(recovered.text, /No blockers/)
  assert.deepEqual(store.history('a')[0]?.usage, { input: 200, output: 35, cached: 80 })

  // 2. Persistent stub in Stop final review lands in empty_response and never blocks the user turn.
  engine.send = async () => ({
    text: 'Let me check the files first.',
    usage: { input: 50, output: 8, cached: 0 },
    usageReported: true,
  })
  await post()
  assert.deepEqual(await stop(), {})
  assert.equal(store.history('a')[0]?.outcome, 'empty_response')
  assert.equal(store.history('a')[0]?.hasOriginal, true)

  // 3. Real short Stop review opening with "Let me check..." is NOT misclassified as a stub and still blocks once.
  let realCalls = 0
  engine.send = async () => {
    realCalls++
    return {
      text: 'Let me check this: you claimed all tests pass, but no test run appears in the transcript.',
      usage: { input: 50, output: 18, cached: 0 },
      usageReported: true,
    }
  }
  await post()
  const blocked = await stop()
  assert.equal(realCalls, 1)
  assert.equal(blocked.decision, 'block')
  assert.match(blocked.reason, /no test run appears in the transcript/)

  // 4. Fenced case-insensitive no_concerns stays silent in Stop final review.
  engine.send = async () => ({
    text: '```text\nno_concerns\n```',
    usage: { input: 50, output: 5, cached: 0 },
    usageReported: true,
  })
  await post()
  assert.deepEqual(await stop(), {})
  assert.equal(store.history('a')[0]?.outcome, 'no_concerns')
})

test('sidecar fallback transcript explicitly warns the advisor model', async (t) => {
  const { engine, user } = setup(t, 'tool')
  await user('Check sidecar warning.')
  let sent = ''
  engine.send = async (_p, _m, _e, _k, prompt) => {
    sent = prompt.blocks.map((b) => (b.type === 'text' ? b.text : '')).join('')
    return { text: 'No blockers.', usage: { input: 10, output: 3, cached: 0 }, usageReported: true }
  }
  const res = await consult(engine, 'a', 'tool')
  assert.equal(res.outcome, 'advice')
  assert.match(sent, /hook sidecar fallback/)
})

test('per-turn tool consult soft cap, consecutive zero-step guard, post-tool reset, and /advisor ask bypass', async (t) => {
  const { engine, user, post, calls } = setup(t, 'tool')
  assert.equal(MAX_TOOL_CONSULTS_PER_TURN, 4)
  assert.equal(MAX_CONSECUTIVE_TOOL_CONSULTS, 2)

  await user('Start task.')
  // Consecutive zero-step consults: 1st & 2nd allowed (conflict re-consult), 3rd blocked without hitting send.
  assert.equal((await consult(engine, 'a', 'tool')).outcome, 'advice')
  assert.equal((await consult(engine, 'a', 'tool')).outcome, 'advice')
  const loopBlocked = await consult(engine, 'a', 'tool')
  assert.equal(loopBlocked.outcome, 'consult_limit')
  assert.equal(loopBlocked.text, toolFallback('consult_limit', 'consecutive_consult_limit'))
  assert.equal(calls.length, 2)

  // A failed consultation must not burn the budget or advance consecutive count.
  const origSend = engine.send
  engine.send = async () => {
    throw Error('failed')
  }
  await post()
  assert.equal((await consult(engine, 'a', 'tool')).outcome, 'provider_error')
  engine.send = origSend

  // Non-advisor PostToolUse resets consecutive guard even in tool mode, allowing consults 3 & 4.
  assert.equal((await consult(engine, 'a', 'tool')).outcome, 'advice')
  await post()
  assert.equal((await consult(engine, 'a', 'tool')).outcome, 'advice')
  assert.equal(calls.length, 4)

  // 5th consult in same turn hits per-turn soft cap even after a tool step.
  await post()
  const capBlocked = await consult(engine, 'a', 'tool')
  assert.equal(capBlocked.outcome, 'consult_limit')
  assert.equal(capBlocked.text, toolFallback('consult_limit', 'consult_limit'))
  assert.equal(calls.length, 4)

  // Explicit /advisor ask starts a fresh turn and succeeds immediately.
  const askOut = await user('/advisor ask')
  assert.match(askOut.hookSpecificOutput.additionalContext, /call advisor/)
  assert.equal((await consult(engine, 'a', 'tool')).outcome, 'advice')
  assert.equal(calls.length, 5)
})

test('consecutive zero-step upstream failures hit a bounded circuit breaker without burning success budget', async (t) => {
  const { engine, user, post } = setup(t, 'tool')
  assert.equal(MAX_CONSECUTIVE_TOOL_FAILURES, 3)
  await user('Test failure loop guard.')

  let sendCount = 0
  engine.send = async () => {
    sendCount++
    throw Error('failed')
  }
  for (let i = 0; i < MAX_CONSECUTIVE_TOOL_FAILURES; i++) {
    assert.equal((await consult(engine, 'a', 'tool')).outcome, 'provider_error')
  }
  assert.equal(sendCount, MAX_CONSECUTIVE_TOOL_FAILURES)

  // 4th consecutive failure without intervening tool steps is blocked locally without calling send.
  const paused = await consult(engine, 'a', 'tool')
  assert.equal(paused.outcome, 'consult_limit')
  assert.equal(paused.text, toolFallback('consult_limit', 'consecutive_failure_limit'))
  assert.equal(sendCount, MAX_CONSECUTIVE_TOOL_FAILURES)

  // A real tool step resets the failure streak and preserves the full 4-consult success budget for this turn.
  await post()
  engine.send = async () => ({
    text: 'No blockers.',
    usage: { input: 10, output: 3, cached: 0 },
    usageReported: true,
  })
  for (let i = 0; i < MAX_TOOL_CONSULTS_PER_TURN; i++) {
    if (i > 0) await post()
    assert.equal((await consult(engine, 'a', 'tool')).outcome, 'advice')
  }
})

test('CLI hook fails open on runtime storage errors while keeping strict session mismatch rejection', () => {
  const hookScript = built('hook.mjs')
  assert.ok(existsSync(hookScript), `Run \`npm run build\` before \`npm test\` (missing ${hookScript})`)
  const baseEnv = {
    PATH: process.env.PATH!,
    SystemRoot: process.env.SystemRoot ?? '',
    ZCODE_SESSION_ID: 's-1',
  }
  // 1. Mismatched session id stays fail-closed (exit 1).
  const mismatch = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', hookScript], {
    encoding: 'utf8',
    env: { ...baseEnv, ZCODE_PLUGIN_DATA: tmpdir() },
    input: JSON.stringify({ hook_event_name: 'PostToolUse', session_id: 's-2' }),
    timeout: 5000,
  })
  assert.equal(mismatch.status, 1)
  for (const event of [
    { hook_event_name: 'Other', session_id: 's-1' },
    { hook_event_name: 'Stop' },
    { hook_event_name: 'UserPromptSubmit', session_id: 's-1' },
    { hook_event_name: 'UserPromptSubmit', session_id: 's-1', prompt: 5 },
    { hook_event_name: 'PreToolUse', session_id: 's-1', tool_name: 'Read' },
    { hook_event_name: 'PostToolUse', session_id: 's-1', tool_name: 'Read', tool_use_id: '' },
    { hook_event_name: 'PostToolUseFailure', session_id: 's-1', tool_use_id: 'call-1' },
  ]) {
    const invalid = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', hookScript], {
      encoding: 'utf8',
      env: { ...baseEnv, ZCODE_SESSION_ID: '', ZCODE_PLUGIN_DATA: 'relative/not-absolute' },
      input: JSON.stringify(event),
      timeout: 5000,
    })
    assert.equal(invalid.status, 1)
    assert.equal(invalid.stdout, '')
  }

  // 2. Runtime store initialization failure after valid hook auth fails open with {} and exit 0.
  const runtimeErr = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', hookScript], {
    encoding: 'utf8',
    env: { ...baseEnv, ZCODE_PLUGIN_DATA: 'relative/not-absolute' },
    input: JSON.stringify({
      hook_event_name: 'PostToolUse',
      session_id: 's-1',
      tool_name: 'Read',
      tool_use_id: 'call-runtime',
      tool_response: 'ok',
    }),
    timeout: 5000,
  })
  assert.equal(runtimeErr.status, 0)
  assert.equal(runtimeErr.stdout, '{}')
  assert.match(runtimeErr.stderr, /continuing without advisor/)

  // 3. Throwing inside store.close() after a successful dispatch must emit a single valid JSON object
  //    (never `{}{}`), log a non-secret stderr diagnostic, and still exit 0.
  const scratch = mkdtempSync(join(tmpdir(), 'advisor-cli-close-'))
  try {
    const dataDir = join(scratch, 'data')
    const patchFile = join(scratch, 'patch-close.mjs')
    writeFileSync(
      patchFile,
      [
        "import { DatabaseSync } from 'node:sqlite'",
        'DatabaseSync.prototype.close = function () {',
        "  throw new Error('simulated close failure')",
        '}',
      ].join('\n'),
    )
    const runWithCloseError = (event: Record<string, unknown>) =>
      spawnSync(
        process.execPath,
        ['--disable-warning=ExperimentalWarning', '--import', pathToFileURL(patchFile).href, hookScript],
        {
          encoding: 'utf8',
          env: { ...baseEnv, ZCODE_PLUGIN_DATA: dataDir },
          input: JSON.stringify({ session_id: 's-1', ...event }),
          timeout: 5000,
        },
      )
    const closeErr = runWithCloseError({
      hook_event_name: 'PostToolUse',
      tool_use_id: 'call-close-1',
      tool_name: 'Read',
      tool_input: {},
      tool_response: 'ok',
    })
    assert.equal(closeErr.status, 0)
    assert.equal(closeErr.stdout, '{}')
    assert.deepEqual(JSON.parse(closeErr.stdout), {})
    assert.match(closeErr.stderr, /store close failed/)

    // A successful non-empty response must survive cleanup, without a second JSON document.
    const bound = runWithCloseError({
      hook_event_name: 'PreToolUse',
      tool_use_id: 'call-close-2',
      tool_name: toolName,
      tool_input: { question: 'Check the change.' },
    })
    assert.equal(bound.status, 0)
    assert.deepEqual(JSON.parse(bound.stdout), {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        updatedInput: { _session_id: 's-1', question: 'Check the change.' },
      },
    })
    assert.match(bound.stderr, /store close failed/)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('tool consultations record structured verdicts (including non-blocking unknown) and aggregate ledger counts', async (t) => {
  const { engine, store, user, post, stop } = setup(t, 'hybrid')
  await user('Audit all verdict paths.')

  const replies = [
    'Verdict: proceed\n1. Requirements\n- Met.',
    'Verdict: proceed with changes\n1. Requirements\n- Fix edge case.',
    'Verdict: stop\n1. Requirements\n- Redesign schema first.',
    '1. Requirements\n- Unstructured advice without a verdict header.',
  ]
  let idx = 0
  engine.send = async () => ({
    text: replies[idx++]!,
    usage: { input: 100, output: 20, cached: 50 },
    usageReported: true,
  })
  for (let i = 0; i < replies.length; i++) {
    if (i > 0) await post()
    const res = await consult(engine, 'a', 'tool')
    assert.equal(res.outcome, 'advice')
  }

  const summary = store.summary('a')
  assert.deepEqual(summary.totals.verdicts, {
    proceed: 1,
    proceed_with_changes: 1,
    stop: 1,
    unknown: 1,
  })
  assert.deepEqual(
    store
      .history('a')
      .map((entry) => entry.verdict)
      .reverse(),
    ['proceed', 'proceed_with_changes', 'stop', 'unknown'],
  )

  // Review mode (Stop) must not attach tool-mode verdict fields.
  engine.send = async () => ({
    text: 'Check missing test coverage.',
    usage: { input: 50, output: 10, cached: 0 },
    usageReported: true,
  })
  await post()
  const blocked = await stop()
  assert.equal(blocked.decision, 'block')
  assert.equal(store.history('a')[0]?.kind, 'final')
  assert.equal(store.history('a')[0]?.verdict, undefined)
})

test('oversized tool_result in consult() redacts boundary secrets before head+tail truncation', async (t) => {
  const { engine, store, user, key } = setup(t, 'tool')
  await user('Inspect huge build log.')
  // Place the 36-char key straddling BOTH the 16k head cut (18 chars inside head, 18 in omitted middle)
  // AND the 16k tail cut (18 chars in omitted middle, 18 inside tail). Without pre-truncation redaction,
  // 18 raw chars of key leak into head/tail and break post-serialize replaceAll matching.
  const headPrefix = 'LOG-START-' + 'a'.repeat(16_000 - 10 - 18)
  const tailSuffix = 'c'.repeat(16_000 - 8 - 18) + '-LOG-END'
  const hugeLog = headPrefix + key + 'b'.repeat(200_000) + key + tailSuffix
  store.append(
    'a',
    JSON.stringify({
      hook_event_name: 'PostToolUse',
      session_id: 'a',
      tool_name: 'Bash',
      tool_use_id: 'huge-log-1',
      tool_input: { command: 'npm run build' },
      tool_response: hugeLog,
    }),
  )
  let captured = ''
  engine.send = async (_p, _m, _e, _k, prompt) => {
    captured = prompt.blocks.map((b) => (b.type === 'text' ? b.text : '')).join('')
    return {
      text: 'Verdict: proceed\n1. Requirements\n- Checked.',
      usage: { input: 500, output: 20, cached: 0 },
      usageReported: true,
    }
  }
  const res = await consult(engine, 'a', 'tool')
  assert.equal(res.outcome, 'advice')
  assert.ok(captured.includes('LOG-START-'))
  assert.ok(captured.includes('-LOG-END'))
  assert.match(captured, /\[\.\.\. omitted \d+ chars from oversized tool result; head and tail preserved \.\.\.\]/)
  assert.ok(captured.includes('[REDACTED]'))
  assert.equal(captured.includes(key), false)
  assert.equal(captured.includes(key.slice(0, 12)), false)
  assert.equal(captured.includes(key.slice(-12)), false)
})

test('consult() overflow rescue tightens tool_result cap to OVERFLOW_TOOL_RESULT_CHARS with redaction and preserves true overflow', async (t) => {
  const { engine, store, run, user, key } = setup(t, 'tool')
  const p = config(store).providers[0]!
  // 32k contextWindow -> ~24k usable tokens (~72k bytes). A 100k tool_result is <= 128k (passes Pass 1
  // untruncated and overflows 32k), forcing Pass 3 (OVERFLOW_TOOL_RESULT_CHARS = 32k) to rescue it.
  saveProvider(store, {
    ...p,
    models: [{ ...p.models[0]!, contextWindow: 32_000 }],
  })
  await user('Inspect medium-large output on small context window.')
  const headPrefix = 'RESCUE-HEAD-' + 'x'.repeat(16_000 - 12 - 18)
  const tailSuffix = 'y'.repeat(16_000 - 12 - 18) + '-RESCUE-TAIL'
  const mediumHuge = headPrefix + key + 'm'.repeat(68_000) + key + tailSuffix
  assert.ok(mediumHuge.length > 90_000 && mediumHuge.length < 128_000)
  store.append(
    'a',
    JSON.stringify({
      hook_event_name: 'PostToolUse',
      session_id: 'a',
      tool_name: 'Read',
      tool_use_id: 'rescue-1',
      tool_input: {},
      tool_response: mediumHuge,
    }),
  )
  let captured = ''
  engine.send = async (_p, _m, _e, _k, prompt) => {
    captured = prompt.blocks.map((b) => (b.type === 'text' ? b.text : '')).join('')
    return {
      text: 'Verdict: proceed\n1. Requirements\n- Rescued cleanly.',
      usage: { input: 1000, output: 20, cached: 0 },
      usageReported: true,
    }
  }
  const rescued = await consult(engine, 'a', 'tool')
  assert.equal(rescued.outcome, 'advice')
  assert.ok(captured.includes('RESCUE-HEAD-'))
  assert.ok(captured.includes('-RESCUE-TAIL'))
  assert.match(captured, /\[\.\.\. omitted \d+ chars from oversized tool result; head and tail preserved \.\.\.\]/)
  assert.ok(captured.includes('[REDACTED]'))
  assert.equal(captured.includes(key.slice(0, 12)), false)
  assert.equal(captured.includes(key.slice(-12)), false)

  // Unrecoverable overflow (massive user prompt exceeding 32k window) still reports context_overflow.
  await user('U'.repeat(120_000))
  const overflowed = await consult(engine, 'a', 'tool')
  assert.equal(overflowed.outcome, 'context_overflow')

  // Pass 2 (1M contextWindow fallback when mandatory head task > 200k default cap) must
  // actually execute on a fresh session where the 750k prompt is the pinned first task message,
  // and must redact secrets straddling the 16k tool_result cut boundaries BEFORE truncation.
  saveProvider(store, {
    ...p,
    models: [{ ...p.models[0]!, contextWindow: 1_000_000 }],
  })
  select(store, 'p2', { mode: 'tool', provider: p.id, model: p.models[0]!.id, effort: 'high' })
  await run('UserPromptSubmit', { prompt: 'TASK-750K-' + 'M'.repeat(750_000) }, 'p2')
  const pass2Log =
    'PASS2-HEAD-' +
    'p'.repeat(16_000 - 11 - 18) +
    key +
    'q'.repeat(150_000) +
    key +
    'r'.repeat(16_000 - 11 - 18) +
    '-PASS2-TAIL'
  store.append(
    'p2',
    JSON.stringify({
      hook_event_name: 'PostToolUse',
      session_id: 'p2',
      tool_name: 'Bash',
      tool_use_id: 'pass2-secret-1',
      tool_input: {},
      tool_response: pass2Log,
    }),
  )
  captured = ''
  const pass2 = await consult(engine, 'p2', 'tool')
  assert.equal(pass2.outcome, 'advice')
  // The full window preserved the task. Both overflow passes can do this.
  assert.ok(captured.includes('TASK-750K-' + 'M'.repeat(1000)))
  assert.ok(captured.includes('PASS2-HEAD-'))
  assert.ok(captured.includes('-PASS2-TAIL'))
  assert.ok(captured.includes('[REDACTED]'))
  assert.equal(captured.includes(key.slice(0, 12)), false)
  assert.equal(captured.includes(key.slice(-12)), false)
})

test('audit history, totals and original advice are scoped to the selected session', (t) => {
  const { store } = setup(t)
  store.atomic(() => {
    for (const id of ['a', 'b'])
      store.appendAudit(id, {
        at: 1, kind: 'tool', duration: 1, outcome: 'advice', text: id, original: 'full ' + id,
      })
  })
  const [first] = store.history('a')
  const [second] = store.history('b')
  assert.equal(store.history('a').length, 1)
  assert.equal(store.history('b').length, 1)
  assert.equal(store.summary('a').totals.calls, 1)
  assert.equal(store.original('a', first.seq), 'full a')
  assert.equal(store.original('b', second.seq), 'full b')
  assert.throws(() => store.original('b', first.seq), /Original unavailable/)
})

test('expired review reservations restore work once within the same turn', (t) => {
  const { store } = setup(t, 'proactive')
  store.update('a', (state) => {
    state.steps = 3
    state.busy = { owner: 'review', until: Date.now() - 1, turn: state.turn, reserved: 2, compacted: true }
  })
  store.update('a', (state) => {
    assert.equal(state.busy, undefined)
    assert.equal(state.compacted, true)
    assert.equal(state.steps, 5)
  })
  assert.equal(store.state('a').steps, 5)
})

test('tool consultations respect off and proactive modes without sending', async (t) => {
  for (const mode of ['off', 'proactive'] as const) {
    const { engine, user, calls } = setup(t, mode)
    await user()
    const result = await consult(engine, 'a', 'tool')
    assert.equal(result.outcome, mode)
    assert.ok(result.text)
    assert.equal(calls.length, 0)
  }
})

test('the full context window preserves mid-size tool results before tighter truncation', async (t) => {
  const { store, run, engine, calls } = setup(t)
  const provider = config(store).providers[0]
  saveProvider(store, {
    ...provider,
    models: [{ ...provider.models[0], contextWindow: 1_000_000 }],
  })
  // The mandatory first message alone exceeds the default 200k token window.
  await run('UserPromptSubmit', { prompt: 'Review the report. ' + 'Report section. '.repeat(47_000) })
  // Only the second pass keeps this result intact. The third cuts it to 32k.
  const report = 'Start. ' + 'first '.repeat(4_000) + 'Middle of report. ' + 'second '.repeat(3_500) + 'End.'
  await run('PostToolUse', {
    tool_name: 'Read', tool_use_id: 'report', tool_input: {}, tool_response: report,
  })
  assert.equal((await consult(engine, 'a', 'tool')).outcome, 'advice')
  assert.equal(calls.length, 1)
  assert.ok(calls[0].includes('Review the report.'))
  assert.ok(calls[0].includes(report))
})

test('preflight failures pause tool retries until the missing credential is supplied', async (t) => {
  const { engine, user, calls, store, key } = setup(t)
  await user()
  const provider = config(store).providers[0]
  saveProvider(store, provider, undefined, true)
  for (let i = 0; i < MAX_CONSECUTIVE_TOOL_FAILURES; i++)
    assert.equal((await consult(engine, 'a', 'tool')).outcome, 'model_unavailable')
  saveProvider(store, { ...provider, name: 'Renamed' })
  assert.equal((await consult(engine, 'a', 'tool')).outcome, 'consult_limit')
  assert.equal(calls.length, 0)
  assert.equal(store.state('a').toolConsults, 0)
  saveProvider(store, provider, key)
  assert.equal((await consult(engine, 'a', 'tool')).outcome, 'advice')
  assert.equal(calls.length, 1)
})

test('preflight overflow counts once per consultation and resets on real tool work', async (t) => {
  const { engine, user, post, calls, store } = setup(t)
  await user('Report section. '.repeat(25_000))
  const outcomes = []
  for (let i = 0; i < 4; i++) outcomes.push((await consult(engine, 'a', 'tool')).outcome)
  assert.deepEqual(outcomes, ['context_overflow', 'context_overflow', 'context_overflow', 'consult_limit'])
  assert.equal(store.history('a').length, 3)
  await post()
  assert.equal((await consult(engine, 'a', 'tool')).outcome, 'context_overflow')
  assert.equal(store.state('a').consecutiveToolFailures, 1)
  assert.equal(calls.length, 0)
})

test('provider edits reset only affected failure streaks and preserve successful call counts', (t) => {
  const { store } = setup(t)
  const provider = config(store).providers[0]
  const [model] = provider.models
  const other = { ...model, id: 'second' }
  saveProvider(store, { ...provider, models: [model, other] })
  select(store, 'b', { model: other.id })
  select(store, 'a', { model: model.id })
  for (const id of ['a', 'b']) {
    store.update(id, (state) => {
      state.consecutiveToolFailures = 3
      state.toolConsults = 1
    })
  }
  saveProvider(store, { ...provider, models: [{ ...model, contextWindow: 128000 }, { ...other, name: 'Second' }] })
  assert.equal(store.state('a').consecutiveToolFailures, 0)
  assert.equal(store.state('a').toolConsults, 1)
  assert.equal(store.state('b').consecutiveToolFailures, 3)
})

test('final reviews ignore complete all-clear replies and retain any follow-up advice', async (t) => {
  const { engine, post, stop, user, store } = setup(t, 'proactive')
  await user()
  for (const text of ['No issues found.', 'No issues found. Verify the migration.']) {
    engine.send = async () => ({ text, usage: { input: 10, output: 3, cached: 0 } })
    await post()
    const result = await stop()
    if (text === 'No issues found.') {
      assert.deepEqual(result, {})
      assert.equal(store.history('a')[0].outcome, 'no_concerns')
    } else {
      assert.equal(result.decision, 'block')
      assert.ok(result.reason.includes(text))
    }
  }
})

test('Stop accepts complete confirmations and retries a progress-only promise without hiding advice', async (t) => {
  const { engine, user, post, stop, store } = setup(t, 'hybrid')
  await user()
  for (const [text, outcome, attempts] of [
    ['NO_CONCERNS. All verified.', 'no_concerns', 1],
    ["Alright — I'll dig into `src/core/consultation.ts` and report back.", 'empty_response', 2],
    ['NO_CONCERNS. All verified except the migration.', 'advice', 1],
  ] as const) {
    let calls = 0
    engine.send = async () => {
      calls++
      return { text, usage: { input: 5, output: 3, cached: 0 } }
    }
    await post()
    const result = await stop()
    assert.equal(result.decision, outcome === 'advice' ? 'block' : undefined)
    assert.equal(store.history('a')[0].outcome, outcome)
    assert.equal(calls, attempts)
  }
})

test('ledger session identifiers exclude inherited object names', (t) => {
  const { store } = setup(t)
  for (const id of ['toString', 'constructor']) {
    assert.throws(() => store.state(id), /Invalid session/)
  }
  assert.equal(store.state('constructor-2').turn, 0)
})

test('committed and discarded writes cannot publish a second value', (t) => {
  const { store } = setup(t)
  const original = config(store)
  const committed = store.prepareWrite('config.json')
  committed.commit(original)
  assert.throws(() => committed.commit({}), /no longer usable/)
  const discarded = store.prepareWrite('config.json')
  discarded.discard()
  assert.throws(() => discarded.commit({}), /no longer usable/)
  assert.deepEqual(config(store), original)
})

test('draft prompt hooks leave the template without turn state or a transcript', async (t) => {
  const { store, run } = setup(t)
  assert.deepEqual(await run('UserPromptSubmit', { prompt: 'draft prompt' }, 'draft'), {})
  assert.equal(store.state('draft').turn, 0)
  assert.ok(!existsSync(store.log('draft')))
})

test('app-only tool events never count as work or enter the sidecar', async (t) => {
  const { store, run } = setup(t, 'hybrid')
  for (const event of ['PostToolUse', 'PostToolUseFailure']) {
    await run(event, { tool_name: `${toolName}_save`, tool_use_id: randomUUID(), tool_input: { name: 'panel' } })
  }
  assert.equal(store.state('a').steps, 0)
  assert.ok(!existsSync(store.log('a')))
})

test('successful consultations remember the final transcript boundary exactly once', async (t) => {
  const { store, engine, user } = setup(t)
  await user('task')
  const latest = readTranscript(store.home, 'a', store.log('a')).messages.at(-1)!
  for (let i = 0; i < 2; i++) {
    assert.equal((await consult(engine, 'a', 'tool')).outcome, 'advice')
    assert.deepEqual(store.state('a').boundaries, [latest.id])
  }
})

test('finalization gives up after six lock retries', async (t) => {
  const { store, engine, user } = setup(t)
  await user()
  const update = store.update.bind(store)
  let finalizing = false
  let attempts = 0
  engine.send = async () => {
    finalizing = true
    return { text: 'Advice.', usage: { input: 1, output: 1, cached: 0 } }
  }
  t.mock.method(store, 'update', (id: string, fn: Parameters<typeof update>[1]) => {
    if (finalizing && ++attempts <= 7) throw Object.assign(Error('database busy'), { errcode: 5 })
    return update(id, fn)
  })
  await assert.rejects(consult(engine, 'a', 'tool'), /database busy/)
  assert.equal(attempts, 7)
  assert.equal(store.history('a').length, 0)
})

test('a connection test cannot displace the latest advice or inflate consultation totals in the ledger summary', (t) => {
  const { store } = setup(t)
  store.atomic(() => {
    store.appendAudit('a', {
      at: 1,
      kind: 'tool',
      duration: 120,
      outcome: 'advice',
      verdict: 'proceed',
      text: 'review',
      usage: { input: 50, output: 10, cached: 20 },
    })
    store.appendAudit('a', {
      at: 2,
      kind: 'test',
      duration: 500,
      outcome: 'connected',
      text: 'OK',
      usage: { input: 99, output: 9, cached: 0 },
    })
  })
  const summary = store.summary('a')
  assert.equal(summary.latestAdvice, 'review')
  assert.equal(summary.totals.entries, 2)
  assert.equal(summary.totals.calls, 1)
  assert.equal(summary.totals.tests, 1)
  assert.equal(summary.totals.duration, 120)
  assert.equal(summary.totals.input, 50)
  assert.equal(summary.totals.output, 10)
  assert.equal(summary.totals.cached, 20)
  assert.equal(summary.totals.reported, 1)
  assert.equal(summary.totals.verdicts.proceed, 1)
})

test('binding a new call prunes stale pending rows across sessions', async (t) => {
  const { store, run } = setup(t)
  const bindCall = (id: string) =>
    run('PreToolUse', { tool_name: toolName, tool_use_id: randomUUID(), tool_input: {} }, id)
  await bindCall('a')
  assert.equal(store.db.prepare('UPDATE pending SET ts=?').run(Date.now() - 31000).changes, 1)
  await bindCall('b')
  assert.deepEqual(store.db.prepare('SELECT id FROM pending').all().map((row) => row.id), ['b'])
})

test('a stale connection-test lease expires independently of an active review', (t) => {
  const { store } = setup(t)
  store.update('a', (state) => {
    state.testing = { owner: 'stale', turn: state.turn, until: Date.now() - 1 }
    state.busy = { owner: 'live', turn: state.turn, until: Date.now() + 60000 }
  })
  const state = store.state('a')
  assert.equal(state.testing, undefined)
  assert.equal(state.busy?.owner, 'live')
})

test('failed mid-turn review leaves work for Stop without accelerating the next review', async (t) => {
  const { engine, store, user, post, stop } = setup(t, 'proactive')
  select(store, 'a', { reviewEverySteps: 2 })
  let sends = 0
  engine.send = async () => {
    sends++
    throw Error('failed')
  }
  await user()
  await post()
  await post()
  assert.equal(store.state('a').steps, 0)
  assert.deepEqual(await stop(), {})
  assert.equal(sends, 2)
  assert.equal(store.state('a').finalNotice, 'provider_error')
  assert.deepEqual(store.history('a').map((row) => row.kind), ['final', 'proactive'])
  await stop()
  assert.equal(sends, 2)
  assert.match((await user()).hookSpecificOutput.additionalContext, /previous final advisor review/)
  assert.deepEqual(await user(), {})
  await post()
  await post()
  await post()
  assert.equal(sends, 3)
  assert.equal(store.state('a').steps, 1)
  await post()
  assert.equal(sends, 4)
  await user()
  await stop()
  assert.equal(sends, 4)
})

test('failed mid-turn review during cooldown reports the skipped final once and keeps the work pending', async (t) => {
  const { engine, store, user, post, stop } = setup(t, 'hybrid')
  select(store, 'a', { midTurn: true, reviewEverySteps: 1 })
  await user()
  engine.send = async () => { throw Error('timeout') }
  await post()
  assert.equal(store.state('a').finalNotice, undefined)
  await stop()
  assert.equal(store.state('a').finalNotice, 'review_cooldown')
  assert.deepEqual(store.history('a').map((row) => row.outcome), ['timed_out'])
  assert.match((await user()).hookSpecificOutput.additionalContext, /previous final advisor review/)
  assert.deepEqual(await user(), {})
  await stop()
  assert.equal(store.state('a').finalNotice, undefined)
})

test('failed mid-turn review is satisfied by a successful manual or automatic review', async (t) => {
  const { engine, store, user, post, stop } = setup(t, 'hybrid')
  select(store, 'a', { midTurn: true, reviewEverySteps: 1 })
  const ok = engine.send
  for (const recovery of ['tool', 'proactive', 'final']) {
    await user()
    engine.send = async () => { throw Error('failed') }
    await post()
    engine.send = ok
    if (recovery === 'tool') await consult(engine, 'a', 'tool')
    else if (recovery === 'proactive') await post()
    else await stop()
    const before = store.history('a')
    assert.equal(before[0].kind, recovery)
    await stop()
    assert.equal(store.history('a').length, before.length)
    assert.equal(store.state('a').finalNotice, undefined)
  }
})

test('automatic HTTP review halt survives turns, warns once and allows manual recovery', async (t) => {
  const { store, user, post, stop, engine } = setup(t, 'hybrid')
  select(store, 'a', { midTurn: true, reviewEverySteps: 1 })
  const ok = engine.send!
  let sends = 0
  engine.send = async () => {
    sends++
    throw Object.assign(Error('unavailable'), { httpStatus: 401 })
  }
  await user()
  await post()
  assert.equal(store.state('a').reviewHalt, 401)
  await stop()
  assert.equal(store.state('a').finalNotice, 'review_halted')
  store.update('a', (state) => {
    state.busy = { turn: state.turn, kind: 'tool', owner: 'manual', until: Date.now() + 30_000 }
  })
  await stop()
  assert.equal(store.state('a').finalNotice, 'review_halted')
  store.update('a', (state) => { delete state.busy })
  assert.equal((await act(engine, 'a', 'state', {}, new AbortController().signal)).reviewHalt, 401)
  assert.match((await user('/advisor status')).hookSpecificOutput.additionalContext, /"reviewHalt":401/)
  assert.match((await user()).hookSpecificOutput.additionalContext, /paused.*401/)
  await post()
  await stop()
  assert.deepEqual(await user(), {})
  assert.equal(sends, 1)
  assert.equal(store.history('a').length, 1)
  engine.send = ok
  assert.equal((await consult(engine, 'a', 'tool')).outcome, 'advice')
  assert.equal(store.state('a').reviewHalt, undefined)
  await post()
  assert.equal(store.history('a')[0].kind, 'proactive')
})

test('automatic HTTP review halt only follows a current, confirmed upstream status', async (t) => {
  const { store, user, post, stop, engine } = setup(t, 'hybrid')
  for (const status of [403, 404, undefined, 429]) {
    await user()
    engine.send = async () => { throw Object.assign(Error('unavailable'), { httpStatus: status }) }
    await post()
    await stop()
    assert.equal(store.state('a').reviewHalt, status === 403 || status === 404 ? status : undefined)
    saveProvider(store, config(store).providers[0], randomUUID())
    assert.equal(store.state('a').reviewHalt, undefined)
  }
  await user()
  engine.send = async () => {
    saveProvider(store, config(store).providers[0], randomUUID())
    throw Object.assign(Error('unavailable'), { httpStatus: 401 })
  }
  await post()
  await stop()
  assert.equal(store.state('a').reviewHalt, undefined)
  assert.equal(store.state('a').finalNotice, 'model_unavailable')
  engine.send = async () => { throw Object.assign(Error('unavailable'), { httpStatus: 403 }) }
  assert.equal((await consult(engine, 'a', 'tool')).outcome, 'model_unavailable')
  assert.equal(store.state('a').reviewHalt, undefined)
})

test('Stop caps two blocks, records one skipped review and resets on the next real turn', async (t) => {
  const { engine, store, user, post, stop, run } = setup(t, 'hybrid')
  let sends = 0
  engine.send = async () => {
    sends++
    return { text: 'Run the remaining checks.', truncated: sends === 2, usage: { input: 3, output: 2, cached: 1 } }
  }
  await user()
  for (const step of [1, 2]) {
    await post()
    assert.equal((await stop()).decision, 'block')
    assert.deepEqual(await stop(), {})
    assert.equal(sends, step)
  }
  await post()
  assert.deepEqual(await run('Stop', { is_interrupt: true }), {})
  assert.equal(store.state('a').finalNotice, undefined)
  assert.deepEqual(await stop(), {})
  assert.deepEqual(await stop(), {})
  assert.equal(sends, 2)
  assert.equal(store.state('a').finalNotice, 'final_capped')
  assert.deepEqual(store.history('a').map((r) => r.outcome), ['final_capped', 'truncated', 'advice'])
  const { totals } = store.summary('a')
  assert.equal(totals.calls, 2)
  assert.equal(totals.reported, 2)
  assert.equal(totals.input, 6)
  await user('/advisor status')
  assert.deepEqual(await stop(), {})
  assert.match((await user()).hookSpecificOutput.additionalContext, /review limit/)
  await post()
  assert.equal((await stop()).decision, 'block')
  assert.equal(sends, 3)
  assert.deepEqual(await user(), {})
})

test('Stop respects both host continuation flags and skips only after actual blocks', async (t) => {
  const { engine, store, user, post, run } = setup(t, 'hybrid')
  await user()
  const ok = engine.send
  const block = async () => ({ text: 'Run the tests.', usage: { input: 2, output: 2, cached: 0 } })
  for (const key of ['stop_hook_active', 'stopHookActive']) {
    await user()
    const invoke = async (active: boolean) => {
      await post()
      return run('Stop', { [key]: active, last_assistant_message: 'ready' })
    }
    engine.send = ok
    assert.deepEqual(await invoke(true), {})
    engine.send = async () => { throw Error('failed') }
    assert.deepEqual(await invoke(true), {})
    engine.send = block
    assert.equal((await invoke(true)).decision, 'block')
    assert.deepEqual(await invoke(true), {})
    assert.equal(store.history('a')[0].outcome, 'final_capped')
    assert.equal((await invoke(false)).decision, 'block')
    assert.equal((await invoke(true)).decision, 'block')
  }
})

test('a missed final review is visible to the panel and announced on just the next real turn', async (t) => {
  const { engine, user, post, stop, store } = setup(t, 'hybrid')
  const panel = () => act(engine, 'a', 'state', {}, new AbortController().signal)
  await user()
  await stop()
  assert.equal(store.state('a').finalNotice, undefined)
  await post()
  engine.send = async () => { throw Error('rate_limited') }
  assert.deepEqual(await stop(), {})
  assert.equal((await panel()).finalNotice, 'rate_limited')
  assert.equal(store.history('a').length, 1)
  const control = await user('/advisor status')
  assert.doesNotMatch(control.hookSpecificOutput.additionalContext, /previous final advisor review/)
  assert.equal((await panel()).finalNotice, 'rate_limited')
  assert.match((await user()).hookSpecificOutput.additionalContext, /^The previous final advisor review did not complete/)
  assert.equal((await panel()).finalNotice, undefined)
  assert.deepEqual(await user(), {})
  assert.equal(store.history('a').length, 1)
})

test('busy final review preserves pending steps and a successful retry clears the notice', async (t) => {
  const { user, post, stop, store, calls } = setup(t, 'hybrid')
  await user()
  await post()
  store.update('a', (s) => {
    s.busy = { owner: 'active', turn: s.turn, kind: 'proactive', until: Date.now() + 30_000 }
  })
  assert.deepEqual(await stop(), {})
  assert.equal(store.state('a').steps, 1)
  assert.equal(store.state('a').finalNotice, 'busy')
  assert.equal(store.history('a').length, 0)
  assert.equal(calls.length, 0)
  store.update('a', (s) => { delete s.busy })
  assert.deepEqual(await stop(), {})
  assert.equal(store.state('a').finalNotice, undefined)
  assert.equal(store.history('a')[0].outcome, 'no_concerns')
  assert.deepEqual(await user(), {})
})

test('Stop reports a pending mid-turn review even while all steps are reserved', async (t) => {
  const { engine, store, user, post, stop, run } = setup(t, 'proactive')
  select(store, 'a', { reviewEverySteps: 1 })
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  engine.send = async () => {
    entered.resolve()
    await resume.promise
    return { text: 'NO_CONCERNS', usage: { input: 3, output: 1, cached: 0 } }
  }
  await user()
  const review = post()
  await entered.promise
  try {
    assert.equal(store.state('a').steps, 0)
    await run('Stop', { is_interrupt: true })
    assert.equal(store.state('a').finalNotice, undefined)
    assert.deepEqual(await stop(), {})
    assert.equal(store.state('a').finalNotice, 'busy')
  } finally {
    resume.resolve()
    await review
  }
  assert.deepEqual(store.history('a').map((e) => e.kind), ['proactive'])
  t.mock.method(store, 'append', () => { throw Error('write failed') })
  assert.match((await user()).hookSpecificOutput.additionalContext, /previous final advisor review/)
  assert.equal(store.state('a').finalNotice, undefined)
})

test('Stop reports a busy in-flight tool consultation instead of skipping silently', async (t) => {
  const { engine, store, user, post, stop } = setup(t, 'hybrid')
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  await user()
  await post()
  engine.send = async () => {
    entered.resolve()
    await resume.promise
    return { text: 'Keep the guard.', usage: { input: 1, output: 1, cached: 0 }, usageReported: true }
  }
  const tool = consult(engine, 'a', 'tool')
  await entered.promise
  try {
    assert.equal(store.state('a').steps, 0)
    assert.equal(store.state('a').busy?.kind, 'tool')
    assert.deepEqual(await stop(), {})
    assert.equal(store.state('a').finalNotice, 'busy')
    assert.equal(store.history('a').length, 0)
  } finally {
    resume.resolve()
    await tool
  }
  assert.equal(store.state('a').busy, undefined)
  assert.equal(store.state('a').steps, 0)
  assert.equal(store.state('a').finalNotice, 'busy')
})

test('late failures cannot restore a cooldown or failure counter after a settings repair', async (t) => {
  const { engine, user, post, stop, store } = setup(t, 'hybrid')
  await user()
  for (const repair of ['timeout', 'provider', 'tool']) {
    await post()
    engine.send = async () => {
      if (repair === 'timeout') select(store, 'a', { timeoutMs: 60_000 })
      else saveProvider(store, config(store).providers[0], randomUUID())
      throw Error('timeout')
    }
    if (repair === 'tool') await consult(engine, 'a', 'tool')
    else await stop()
    assert.equal(store.history('a')[0].outcome, 'timed_out')
    assert.equal(store.state('a').reviewCooldown, undefined)
    assert.equal(store.state('a').consecutiveToolFailures, 0)
  }
})

test('automatic timeouts back off across turns, without charging skipped reviews or delaying tools', async (t) => {
  const { engine, store, user, post, stop } = setup(t, 'hybrid')
  const ok = engine.send!
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  let sends = 0
  engine.send = async () => { sends++; throw Error('timeout') }
  select(store, 'a', { midTurn: true, reviewEverySteps: 1 })
  for (const minutes of [3, 10, 30, 30]) {
    await user()
    const count = sends
    await post()
    assert.equal(sends, count + 1)
    const until = now + minutes * 60_000
    assert.equal(store.state('a').reviewCooldown?.until, until)
    assert.equal(store.state('a').finalNotice, undefined)
    await user()
    await post()
    assert.deepEqual(await stop(), {})
    assert.equal(store.state('a').steps, 1)
    assert.equal(store.state('a').finalNotice, 'review_cooldown')
    assert.equal(store.history('a').length, count + 1)
    assert.equal(sends, count + 1)
    now = until
  }
  // A final review may also enter cooldown. It must not suppress a manual consultation.
  await stop()
  assert.equal(store.state('a').finalNotice, 'timed_out')
  assert.equal(store.state('a').reviewCooldown?.until, now + 30 * 60_000)
  engine.send = ok
  assert.equal((await consult(engine, 'a', 'tool')).outcome, 'advice')
  assert.equal(store.state('a').reviewCooldown, undefined)
  await post()
  assert.equal(store.history('a')[0].outcome, 'no_concerns')
})

test('prefixed credential keys never reach prompts, sidecar logs or audit originals', async (t) => {
  const { engine, store, run } = setup(t, 'tool')
  const apiKey = ['x', 'api', 'key'].join('-')
  const googKey = ['x', 'goog', 'api', 'key'].join('-')
  const openaiKey = ['openai', 'api', 'key'].join('_')
  const secrets = Array.from({ length: 10 }, (_, i) => `synthetic-prefixed-secret-${i}`)
  await run(
    'UserPromptSubmit',
    {
      prompt: `headers ${JSON.stringify({ [apiKey]: [secrets[0]], [openaiKey]: { value: secrets[1] } })}`,
    },
    'a',
  )
  await run(
    'PostToolUse',
    {
      tool_name: 'Read',
      tool_use_id: 'call-prefixed',
      tool_input: {
        headers: { [apiKey]: secrets[2], [openaiKey]: [secrets[3]] },
        keep: 'input-kept',
      },
      tool_response: {
        headers: { [googKey]: { value: secrets[4] }, [apiKey]: [{ nested: secrets[5] }], [openaiKey]: secrets[6] },
        keep: 'response-kept',
      },
    },
    'a',
  )
  const sideRaw = readFileSync(store.log('a'), 'utf8')
  for (const secret of secrets.slice(0, 7))
    assert.equal(sideRaw.includes(secret), false, `sidecar leaked ${secret}`)
  const lines = sideRaw
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  const promptLine = lines.find((entry) => entry.hook_event_name === 'UserPromptSubmit')
  assert.ok(promptLine.prompt.includes('[REDACTED]'))
  const toolLine = lines.find((entry) => entry.tool_use_id === 'call-prefixed')
  assert.deepEqual(toolLine.tool_input, {
    headers: { [apiKey]: '[REDACTED]', [openaiKey]: '[REDACTED]' },
    keep: 'input-kept',
  })
  assert.deepEqual(toolLine.tool_response, {
    headers: { [googKey]: '[REDACTED]', [apiKey]: '[REDACTED]', [openaiKey]: '[REDACTED]' },
    keep: 'response-kept',
  })

  const adviceSecrets = [secrets[7], secrets[8]]
  const longAdvice =
    `${apiKey}:["${adviceSecrets[0]}"] ${openaiKey}:{"value":"${adviceSecrets[1]}"} ` +
    Array.from({ length: 320 }, (_, i) => `word${i}`).join(' ')
  let captured = ''
  engine.send = async (_p, _m, _e, _k, prompt) => {
    captured = prompt.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
    return { text: longAdvice, usage: { input: 1, output: 1, cached: 0 }, usageReported: true }
  }
  const result = await consult(engine, 'a', 'tool')
  assert.equal(result.outcome, 'advice')
  assert.ok(captured.includes('response-kept'))
  assert.ok(captured.includes('[REDACTED]'))
  for (const secret of secrets) {
    assert.equal(captured.includes(secret), false, `prompt leaked ${secret}`)
    assert.equal(result.text.includes(secret), false, `advice leaked ${secret}`)
  }
  const entry = store.history('a')[0]!
  assert.equal(entry.hasOriginal, true)
  assert.equal(entry.text.includes(adviceSecrets[0]), false)
  assert.equal(entry.text.includes(adviceSecrets[1]), false)
  const original = store.original('a', entry.seq)
  assert.ok(original.includes('[REDACTED]'))
  for (const secret of secrets) assert.equal(original.includes(secret), false, `original leaked ${secret}`)
})

test('shared media redaction covers prompts, sidecar logs, audit text and originals', async (t) => {
  const { engine, store, run, user } = setup(t, 'tool')
  const media = Buffer.from('synthetic media payload for redaction tests').toString('base64')
  const dataUrl = `data:text/plain;base64,${media}`
  const blob = Buffer.from('synthetic blob payload for redaction tests '.repeat(4)).toString('base64')
  await user(`prompt ${dataUrl} json {"blob":"${blob}"}`)
  await run(
    'PostToolUse',
    { tool_name: 'Read', tool_use_id: 'media-tool', tool_input: {}, tool_response: `prefix ${dataUrl} suffix` },
    'a',
  )
  const side = readFileSync(store.log('a'), 'utf8')
  for (const needle of [dataUrl, media, blob])
    assert.equal(side.includes(needle), false, `sidecar leaked ${needle}`)
  assert.ok(side.includes('[media omitted]'))

  // SQLite system, user and assistant text take the same redactor path.
  const dbFile = join(store.home, 'cli', 'db', 'db.sqlite')
  mkdirSync(dirname(dbFile), { recursive: true })
  const db = new DatabaseSync(dbFile)
  try {
    db.exec(`CREATE TABLE session_entry(id TEXT, session_id TEXT, type TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE message(id TEXT, session_id TEXT, sequence INTEGER, time_created INTEGER, data TEXT);
      CREATE TABLE part(id TEXT, message_id TEXT, session_id TEXT, sequence INTEGER, time_created INTEGER, data TEXT);`)
    db.prepare('INSERT INTO session_entry VALUES (?,?,?,?,?,?)').run(
      'e1',
      'b',
      'runtime/prompt_snapshot',
      1,
      1,
      JSON.stringify({ system: [`system ${dataUrl}`] }),
    )
    const visible = { providerVisibility: 'visible', transcriptVisibility: 'visible' }
    for (const [id, seq, role, origin, kind] of [
      ['b1', 0, 'user', 'real_user', 'user_prompt'],
      ['b2', 1, 'assistant', 'agent_runtime', 'assistant_response'],
    ] as const) {
      db.prepare('INSERT INTO message VALUES (?,?,?,?,?)').run(
        id,
        'b',
        seq,
        1,
        JSON.stringify({ role, semantics: { ...visible, origin, kind } }),
      )
      db.prepare('INSERT INTO part VALUES (?,?,?,?,?,?)').run(
        `${id}-p`,
        id,
        'b',
        seq,
        1,
        JSON.stringify({ type: 'text', text: `${role} ${dataUrl}` }),
      )
    }
  } finally {
    db.close()
  }
  let captured = ''
  const longAdvice =
    `Review ${dataUrl} and {"blob":"${blob}"} ` +
    Array.from({ length: 320 }, (_, i) => `word${i}`).join(' ')
  engine.send = async (_p, _m, _e, _k, prompt) => {
    captured = prompt.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
    return { text: longAdvice, usage: { input: 1, output: 1, cached: 0 }, usageReported: true }
  }
  const stored = await consult(engine, 'b', 'tool')
  assert.equal(stored.outcome, 'advice')
  for (const needle of [dataUrl, media, blob])
    assert.equal(captured.includes(needle), false, `prompt leaked ${needle}`)
  assert.ok(captured.includes('[media omitted]'))

  captured = ''
  const first = await consult(engine, 'a', 'tool')
  assert.equal(first.outcome, 'advice')
  for (const needle of [dataUrl, media, blob]) {
    assert.equal(captured.includes(needle), false, `prompt leaked ${needle}`)
    assert.equal(first.text.includes(needle), false, `advice leaked ${needle}`)
  }
  const entry = store.history('a')[0]!
  assert.equal(entry.hasOriginal, true)
  assert.equal(entry.text.includes(dataUrl), false)
  assert.equal(entry.text.includes(media), false)
  const original = store.original('a', entry.seq)
  for (const needle of [dataUrl, media, blob])
    assert.equal(original.includes(needle), false, `original leaked ${needle}`)
  assert.ok(original.includes('[media omitted]'))
})

test('failed manual tool consultations restore uncommitted steps so Stop can review or report the failure', async (t) => {
  const { engine, store, run } = setup(t, 'hybrid')
  const setupWork = async (id: string) => {
    await run('UserPromptSubmit', { prompt: 'task' }, id)
    await run(
      'PostToolUse',
      { tool_name: 'Read', tool_use_id: `${id}-1`, tool_input: {}, tool_response: 'OK' },
      id,
    )
    await run(
      'PostToolUse',
      { tool_name: 'Read', tool_use_id: `${id}-2`, tool_input: {}, tool_response: 'OK' },
      id,
    )
    assert.equal(store.state(id).steps, 2)
  }
  const scenarios = [
    ['p', 'provider_error', async () => { throw Error('failed') }],
    ['e', 'empty_response', async () => { throw Error('empty_response') }],
    ['t', 'timed_out', async () => { throw Error('timeout') }],
    [
      'n',
      'non_english',
      async () => ({
        text: '这段回复完全是中文，没有按照英文输出规则返回结果，应当被拦截。',
        usage: { input: 1, output: 1, cached: 0 },
      }),
    ],
  ] as const
  for (const [id, outcome, send] of scenarios) {
    await setupWork(id)
    let sends = 0
    engine.send = async () => {
      sends++
      return send()
    }
    const result = await consult(engine, id, 'tool')
    assert.equal(result.outcome, outcome)
    assert.equal(store.state(id).steps, 2)
    const sendsAfterTool = sends
    assert.deepEqual(await run('Stop', { last_assistant_message: 'ready' }, id), {})
    assert.ok(sends > sendsAfterTool)
    assert.equal(store.state(id).finalNotice, outcome)
    assert.equal(store.state(id).steps, 0)
    assert.deepEqual(
      store.history(id).map((row) => row.kind),
      ['final', 'tool'],
    )
    assert.deepEqual(
      store.history(id).map((row) => row.outcome),
      [outcome, outcome],
    )
  }

  // Preflight failures restore the work too and still warn through finalNotice.
  await setupWork('m')
  const provider = config(store).providers[0]!
  saveProvider(store, provider, undefined, true)
  assert.equal((await consult(engine, 'm', 'tool')).outcome, 'model_unavailable')
  assert.equal(store.state('m').steps, 2)
  assert.deepEqual(await run('Stop', { last_assistant_message: 'ready' }, 'm'), {})
  assert.equal(store.state('m').finalNotice, 'model_unavailable')
  assert.deepEqual(
    store.history('m').map((row) => row.kind),
    ['final', 'tool'],
  )
  saveProvider(store, provider, randomUUID())

  // A failed tool call followed by a successful final review blocks normally.
  await setupWork('f')
  let finalCalls = 0
  engine.send = async () => {
    finalCalls++
    if (finalCalls === 1) throw Error('failed')
    return { text: 'Run the missing checks.', usage: { input: 1, output: 1, cached: 0 }, usageReported: true }
  }
  assert.equal((await consult(engine, 'f', 'tool')).outcome, 'provider_error')
  assert.equal(store.state('f').steps, 2)
  const blocked = await run('Stop', { last_assistant_message: 'ready' }, 'f')
  assert.equal(blocked.decision, 'block')
  assert.match(blocked.reason, /Run the missing checks/)
  assert.equal(finalCalls, 2)
  assert.equal(store.state('f').finalNotice, undefined)
  assert.deepEqual(await run('Stop', { last_assistant_message: 'ready' }, 'f'), {})
  assert.equal(finalCalls, 2)

  // A successful tool consultation still consumes the work and skips final review.
  await setupWork('s')
  let successCalls = 0
  engine.send = async () => {
    successCalls++
    return { text: 'Tool advice.', usage: { input: 1, output: 2, cached: 0 }, usageReported: true }
  }
  assert.equal((await consult(engine, 's', 'tool')).outcome, 'advice')
  assert.equal(store.state('s').steps, 0)
  assert.deepEqual(await run('Stop', { last_assistant_message: 'ready' }, 's'), {})
  assert.equal(successCalls, 1)
  assert.deepEqual(
    store.history('s').map((row) => row.kind),
    ['tool'],
  )
})

test('compacted-only Stop triggers final review and consumes the compaction flag', async (t) => {
  for (const mode of ['hybrid', 'proactive'] as const) {
    const { engine, store, run, stop } = setup(t, mode)
    await run('SessionStart', { source: 'compact' })
    assert.equal(store.state('a').compacted, true)
    assert.equal(store.state('a').steps, 0)
    await run('UserPromptSubmit', { prompt: 'Reply directly.' })
    assert.equal(store.state('a').steps, 0)
    assert.equal(store.state('a').compacted, true)
    let sends = 0
    engine.send = async () => {
      sends++
      return {
        text: 'Verify the compacted result before finishing.',
        usage: { input: 1, output: 1, cached: 0 },
        usageReported: true,
      }
    }
    const result = await stop()
    assert.equal(result.decision, 'block', mode)
    assert.match(result.reason, /Verify the compacted result/)
    assert.equal(sends, 1)
    assert.equal(!!store.state('a').compacted, false)
    assert.equal(store.history('a')[0].kind, 'final')
    assert.deepEqual(await stop(), {})
    assert.equal(sends, 1)
  }
})

test('shared hook parser validates prompt and tool fields for either entry point', () => {
  const encode = (event: Record<string, unknown>) => JSON.stringify(event)
  assert.equal(
    parseEvent(encode({ hook_event_name: 'UserPromptSubmit', session_id: 's-1', prompt: '' })).prompt,
    '',
  )
  for (const payload of [
    { hook_event_name: 'UserPromptSubmit', session_id: 's-1' },
    { hook_event_name: 'UserPromptSubmit', session_id: 's-1', prompt: 5 },
    { hook_event_name: 'UserPromptSubmit', session_id: 's-1', prompt: null },
  ])
    assert.throws(() => parseEvent(encode(payload)), /Invalid prompt/)
  for (const event of ['PreToolUse', 'PostToolUse', 'PostToolUseFailure']) {
    for (const fields of [
      {},
      { tool_name: 'Read' },
      { tool_use_id: 'call-1' },
      { tool_name: 'Read', tool_use_id: '' },
      { tool_name: '', tool_use_id: 'call-1' },
      { tool_name: 'Read', tool_use_id: 7 },
      { tool_name: 7, tool_use_id: 'call-1' },
    ])
      assert.throws(
        () => parseEvent(encode({ hook_event_name: event, session_id: 's-1', ...fields })),
        /Invalid tool event/,
      )
    assert.equal(
      parseEvent(
        encode({ hook_event_name: event, session_id: 's-1', tool_name: 'Read', tool_use_id: 'call-1' }),
      ).tool_use_id,
      'call-1',
    )
  }
  assert.throws(
    () => parseEvent(encode({ hook_event_name: 'Stop', session_id: 's-1' }), 'other'),
    /Invalid session/,
  )
})

test('sidecar media snapshots preserve replay while keeping data URLs out of the log', async (t) => {
  const { store, run } = setup(t, 'tool')
  const pngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const dataUrl = `data:image/png;base64,${pngBase64}`
  const shapes: unknown[] = [
    { content: [{ type: 'text', text: 'captured' }, { type: 'image', mimeType: 'image/png', data: pngBase64 }] },
    { type: 'mcp-image-artifact', dataUrl },
    { isImage: true, stdout: dataUrl },
    dataUrl,
    JSON.stringify({ type: 'mcp-image-artifact', dataUrl }),
  ]
  for (const [index, tool_response] of shapes.entries())
    await run(
      'PostToolUse',
      { tool_name: 'Browser', tool_use_id: `shape-${index}`, tool_input: {}, tool_response },
      'a',
    )
  const raw = readFileSync(store.log('a'), 'utf8')
  assert.equal(raw.includes('data:image/'), false)
  for (const line of raw.trim().split('\n')) JSON.parse(line)
  const replayed = readTranscript(store.home, 'a', store.log('a')).messages.flatMap((m) => m.blocks)
  const images = replayed.filter((b) => b.type === 'image')
  assert.equal(images.length, shapes.length)
  assert.ok(images.every((b) => b.type === 'image' && b.mime === 'image/png' && b.data === pngBase64))
})

test('every reader-supported screenshot shape survives real dispatch sidecar replay and serialization', async (t) => {
  const { store, run } = setup(t, 'tool')
  const pngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const dataUrl = `data:image/png;base64,${pngBase64}`
  const token = ['Zq7-', 'PLACE', '-HOLDER-x9'].join('')
  const auth = 'Author' + 'ization'
  const shapes: [string, unknown][] = [
    // Regression: JSON-string base64 screenshot used to be destroyed by jsonBinary redaction.
    ['json-base64', JSON.stringify({ type: 'image', base64: pngBase64, mimeType: 'image/png' })],
    [
      'json-array',
      JSON.stringify([
        { type: 'text', text: 'captured' },
        { type: 'image', base64: pngBase64, mimeType: 'image/png' },
      ]),
    ],
    // Regression: object carrying a data URL under `data` used to become a nested object.
    ['object-data-url', { type: 'image', mimeType: 'image/png', data: dataUrl }],
    // Existing control shapes.
    ['object-base64', { type: 'image', base64: pngBase64, mimeType: 'image/png' }],
    ['object-data-raw', { type: 'image', mimeType: 'image/png', data: pngBase64 }],
    ['mcp-image-artifact', { type: 'mcp-image-artifact', dataUrl }],
    ['is-image-stdout', { isImage: true, stdout: dataUrl }],
    ['bare-data-url', dataUrl],
    ['json-mcp-image-artifact', JSON.stringify({ type: 'mcp-image-artifact', dataUrl })],
    [
      'content-object',
      { content: [{ type: 'text', text: 'captured' }, { type: 'image', mimeType: 'image/png', data: pngBase64 }] },
    ],
    [
      'json-content-base64',
      JSON.stringify({
        content: [
          { type: 'text', text: `${auth}: Bearer ${token}` },
          { type: 'image', base64: pngBase64, mimeType: 'image/png' },
        ],
      }),
    ],
    [
      'json-pages-base64',
      JSON.stringify({
        type: 'parts',
        pages: [{ type: 'image', pageNumber: 1, base64: pngBase64, mimeType: 'image/png' }],
      }),
    ],
  ]
  await run('UserPromptSubmit', { prompt: 'inspect the captures' }, 'a')
  for (const [index, [name, tool_response]] of shapes.entries())
    await run(
      'PostToolUse',
      { tool_name: 'Browser', tool_use_id: `shape-${index}-${name}`, tool_input: {}, tool_response },
      'a',
    )
  const plainMedia = 'SGVsbG8='
  await run(
    'PostToolUse',
    {
      tool_name: 'Read',
      tool_use_id: 'plain-media',
      tool_input: {},
      tool_response: `prefix data:text/plain;base64,${plainMedia} suffix`,
    },
    'a',
  )
  const longBlob = 'A'.repeat(120)
  await run(
    'PostToolUse',
    { tool_name: 'Read', tool_use_id: 'plain-blob', tool_input: {}, tool_response: JSON.stringify({ blob: longBlob }) },
    'a',
  )

  const raw = readFileSync(store.log('a'), 'utf8')
  assert.equal(raw.includes('data:image/'), false)
  assert.equal(raw.includes('data:text/plain;base64'), false)
  assert.equal(raw.includes(plainMedia), false)
  assert.equal(raw.includes(longBlob), false)
  assert.equal(raw.includes(token), false)
  for (const line of raw.trim().split('\n')) JSON.parse(line)

  // No live hook: the replayed sidecar must still rebuild every screenshot.
  const transcript = readTranscript(store.home, 'a', store.log('a'))
  assert.equal(transcript.source, 'sidecar')
  const blocks = transcript.messages.flatMap((message) => message.blocks)
  const images = blocks.filter((block) => block.type === 'image')
  assert.equal(images.length, shapes.length)
  assert.ok(images.every((block) => block.type === 'image' && block.mime === 'image/png' && block.data === pngBase64))
  const plainResult = blocks.find((block) => block.type === 'result' && block.callID === 'plain-media')
  assert.ok(plainResult && plainResult.type === 'result')
  assert.equal(plainResult.output.includes(plainMedia), false)
  assert.ok(plainResult.output.includes('[media omitted]'))
  const blobResult = blocks.find((block) => block.type === 'result' && block.callID === 'plain-blob')
  assert.ok(blobResult && blobResult.type === 'result')
  assert.equal(blobResult.output.includes(longBlob), false)
  assert.ok(blobResult.output.includes('[media omitted]'))

  const prompt = serialize(transcript, {
    kind: 'tool',
    supportsImages: true,
    contextWindow: 200_000,
    boundaries: [],
  })
  assert.equal(prompt.blocks.filter((block) => block.type === 'image').length, shapes.length)
  const promptText = prompt.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
  assert.equal(promptText.includes('data:image/'), false)
  assert.equal(promptText.includes(token), false)
})

test('sidecar media sanitization matches live reader decisions and keeps only decodable payloads', async (t) => {
  const { store, run } = setup(t, 'tool')
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const dataUrl = `data:image/png;base64,${png}`
  const cases: [string, unknown, number][] = [
    ['no-mime', { type: 'image', data: dataUrl }, 0],
    ['declared-mismatch', { type: 'image', mimeType: 'image/jpeg', data: dataUrl }, 0],
    ['url-header-mismatch', { type: 'image', mimeType: 'image/png', data: dataUrl.replace('image/png', 'image/jpeg') }, 0],
    ['valid-declared', { type: 'image', mimeType: 'image/png', data: dataUrl }, 1],
    ['stdout-ignores-mime', { isImage: true, stdout: dataUrl, mimeType: 'image/jpeg' }, 1],
    ['src-noncarrier', { type: 'image', mimeType: 'image/png', src: dataUrl }, 0],
    ['nonimage-data', { v: 1, data: dataUrl }, 0],
    ['dataurl-key', { type: 'image', mimeType: 'image/png', dataUrl }, 1],
    ['invalid-bare', `data:image/png;base64,${'D'.repeat(400)}`, 0],
    [
      'extra-blob',
      { type: 'image', mimeType: 'image/png', base64: png, blob: 'B'.repeat(80) },
      1,
    ],
    [
      'nested-escaped-binary',
      JSON.stringify({
        content: [
          { type: 'text', text: 'captured' },
          { type: 'image', base64: png, mimeType: 'image/png' },
        ],
        log: JSON.stringify({ base64: 'Q'.repeat(80) }),
      }),
      1,
    ],
    [
      'proto-key',
      JSON.parse(`{"__proto__":{"polluted":1},"type":"image","mimeType":"image/png","data":"${png}"}`),
      1,
    ],
    ['nullish-content-slot', { content: null, output: dataUrl }, 1],
    ['nullish-output-slot', { output: null, result: { type: 'image', mimeType: 'image/png', data: dataUrl } }, 1],
    ['nullish-pages-slot', { text: null, pages: [{ type: 'image', mimeType: 'image/png', data: dataUrl }] }, 1],
    ['url-shadow-content', { url: 'https://example.org/x.png', content: dataUrl }, 0],
    ['uri-with-content', { uri: 'https://example.org/x.png', content: dataUrl }, 1],
  ]
  for (const [index, [name, tool_response, expected]] of cases.entries()) {
    const id = `case-${index}-${name}`
    const hook = {
      session_id: id,
      hook_event_name: 'PostToolUse',
      tool_name: 'Browser',
      tool_use_id: 'call',
      tool_input: {},
      tool_response,
    }
    await run('UserPromptSubmit', { prompt: 'inspect' }, id)
    await run('PostToolUse', { tool_name: 'Browser', tool_use_id: 'call', tool_input: {}, tool_response }, id)
    const raw = readFileSync(store.log(id), 'utf8')
    assert.equal(/data:[\w.+-]+;base64,/i.test(raw), false, `${name} sidecar data URL`)
    const direct = readTranscript(store.home, id, join(store.home, `missing-${id}.jsonl`), hook)
      .messages.flatMap((message) => message.blocks)
      .filter((block) => block.type === 'image').length
    const replay = readTranscript(store.home, id, store.log(id))
      .messages.flatMap((message) => message.blocks)
      .filter((block) => block.type === 'image').length
    assert.equal(direct, expected, `${name} direct`)
    assert.equal(replay, expected, `${name} replay`)
    if (name === 'no-mime' || name === 'declared-mismatch' || name === 'url-header-mismatch') {
      assert.equal(raw.includes(png), false, name)
      assert.ok(raw.includes('[media omitted]'), name)
    }
    if (name === 'src-noncarrier' || name === 'nonimage-data') {
      assert.equal(raw.includes(png), false, name)
      assert.ok(raw.includes('[media omitted]'), name)
    }
    if (name === 'invalid-bare') assert.equal(raw.includes('D'.repeat(400)), false)
    if (name === 'extra-blob') assert.equal(raw.includes('B'.repeat(80)), false)
    if (name === 'nested-escaped-binary') assert.equal(raw.includes('Q'.repeat(80)), false)
  }
  assert.equal(({} as { polluted?: unknown }).polluted, undefined)

  // A pathologically deep tool_input must not fail record() or drop the sidecar line.
  const deepId = 'deep-input'
  let nested: unknown = 'leaf'
  for (let i = 0; i < 8_000; i++) nested = { child: nested }
  await run('UserPromptSubmit', { prompt: 'deep' }, deepId)
  await run('PostToolUse', { tool_name: 'Read', tool_use_id: 'deep', tool_input: nested, tool_response: 'ok' }, deepId)
  assert.ok(readFileSync(store.log(deepId), 'utf8').includes('"tool_use_id":"deep"'))

  // Binary fields below the recursion guard still stay out of the sidecar.
  const mediaDeepId = 'deep-media'
  let deepMedia: unknown = { base64: 'Q'.repeat(5000), blob: 'B'.repeat(5000) }
  for (let i = 0; i < 70; i++) deepMedia = { child: deepMedia }
  await run('UserPromptSubmit', { prompt: 'deep media' }, mediaDeepId)
  await run(
    'PostToolUse',
    { tool_name: 'Read', tool_use_id: 'deep-media', tool_input: {}, tool_response: deepMedia },
    mediaDeepId,
  )
  const deepRaw = readFileSync(store.log(mediaDeepId), 'utf8')
  assert.equal(deepRaw.includes('Q'.repeat(5000)), false)
  assert.equal(deepRaw.includes('B'.repeat(5000)), false)
})

test('sidecar recursively redacts long compound credential keys', async (t) => {
  const { store, run } = setup(t, 'tool')
  const suffix = ['api', 'key'].join('_')
  const longDot = ['seg1', 'seg2', 'seg3', 'seg4', 'seg5', 'seg6', 'seg7', 'seg8', 'seg9', suffix].join('.')
  const longDash = ['a'.repeat(40), ['api', 'key'].join('-')].join('-')
  const values = ['synthetic-long-sidecar-secret-1', 'synthetic-long-sidecar-secret-2']
  await run(
    'PostToolUse',
    {
      tool_name: 'Read',
      tool_use_id: 'long-keys',
      tool_input: { [longDot]: values[0] },
      tool_response: { nested: { [longDash]: [values[1]] } },
    },
    'a',
  )
  const raw = readFileSync(store.log('a'), 'utf8')
  for (const value of values) assert.equal(raw.includes(value), false, `sidecar leaked ${value}`)
  const line = JSON.parse(raw.trim().split('\n')[0]!)
  assert.equal(line.tool_input[longDot], '[REDACTED]')
  assert.deepEqual(line.tool_response.nested[longDash], '[REDACTED]')
})

test('sanitizePlain enforces the 200-level nesting boundary without touching shallower payloads', async (t) => {
  const { store, run } = setup(t, 'tool')
  const wrap = (depth: number) => {
    let value: unknown = 'leaf'
    for (let i = 0; i < depth; i++) value = { c: value }
    return value
  }
  await run('PostToolUse', { tool_name: 'Read', tool_use_id: 'd201', tool_input: wrap(201), tool_response: 'ok' }, 'd201')
  const shallow = readFileSync(store.log('d201'), 'utf8')
  assert.equal(shallow.includes('leaf'), true)
  assert.equal(shallow.includes('[depth omitted]'), false)

  await run('PostToolUse', { tool_name: 'Read', tool_use_id: 'd202', tool_input: wrap(202), tool_response: 'ok' }, 'd202')
  const deep = readFileSync(store.log('d202'), 'utf8')
  assert.equal(deep.includes('leaf'), false)
  assert.equal(deep.includes('[depth omitted]'), true)
})

test('sidecar sanitization matches live reader on deep JSON, hidden carriers, stdout conflicts, text data URLs, mime keys and tool inputs', async (t) => {
  const { store, run } = setup(t, 'tool')
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const dataUrl = `data:image/png;base64,${png}`

  const check = async (
    id: string,
    tool_response: unknown,
    expectedLive: number,
    expectedReplay: number,
    tool_input: unknown = {},
  ) => {
    await run('UserPromptSubmit', { prompt: 'inspect' }, id)
    await run('PostToolUse', { tool_name: 'Browser', tool_use_id: 'c1', tool_input, tool_response }, id)
    const hook = {
      session_id: id,
      hook_event_name: 'PostToolUse',
      tool_name: 'Browser',
      tool_use_id: 'c1',
      tool_input,
      tool_response,
    }
    const raw = readFileSync(store.log(id), 'utf8')
    const live = readTranscript(store.home, id, join(store.home, `missing-${id}.jsonl`), hook)
    const replay = readTranscript(store.home, id, store.log(id))
    const count = (data: typeof live) => data.messages.flatMap((m) => m.blocks).filter((b) => b.type === 'image').length
    assert.equal(count(live), expectedLive, `${id} live images`)
    assert.equal(count(replay), expectedReplay, `${id} replay images`)
    return { raw, live, replay }
  }

  // Deep JSON string with valid screenshot survives Node 22 without RangeError in JSON.stringify(parsed).
  const deepStr = `{"content":["${dataUrl}"],"deep":${'['.repeat(3000)}1${']'.repeat(3000)}}`
  const deepRes = await check('deep-json-shot', deepStr, 1, 1)
  assert.equal(deepRes.raw.includes('data:image/'), false)

  // Non-slot raw carriers and image-like `data` fields must not leak into sidecar.
  const nonSlotA = await check('non-slot-base64', { content: 'ok', hidden: { mimeType: 'image/png', base64: 'A'.repeat(5000) } }, 0, 0)
  assert.equal(nonSlotA.raw.includes('A'.repeat(100)), false)
  const nonSlotB = await check('non-slot-data', { content: 'ok', hidden: { type: 'image', mimeType: 'image/png', data: 'B'.repeat(5000) } }, 0, 0)
  assert.equal(nonSlotB.raw.includes('B'.repeat(100)), false)

  // Undecodable slot raw carrier must not leak into sidecar.
  const badSlot = await check('bad-slot-base64', { type: 'image', mimeType: 'image/png', base64: 'C'.repeat(5000) }, 0, 0)
  assert.equal(badSlot.raw.includes('C'.repeat(100)), false)

  // Anthropic source.data keeps valid screenshots and redacts undecodable payloads.
  await check('anthropic-valid', { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }, 1, 1)
  const badAnthropic = await check('anthropic-bad', { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'Z'.repeat(5000) } }, 0, 0)
  assert.equal(badAnthropic.raw.includes('Z'.repeat(100)), false)

  // Invalid stdout data URL with sibling valid data must not resurrect a ghost image on replay.
  const ghost = await check('stdout-ghost', { isImage: true, stdout: `data:image/png;base64,${'D'.repeat(400)}`, mimeType: 'image/png', data: png }, 0, 0)
  assert.equal(ghost.raw.includes(png), false)

  // Valid stdout data URL ignores metadata.storageKind just like the live reader.
  await check('stdout-local-ref', { isImage: true, stdout: dataUrl, metadata: { storageKind: 'local_ref', pathReferenceText: '@x' } }, 1, 1)

  // type:'text' with sibling content and text:dataUrl keeps the screenshot on replay.
  await check('text-with-content', { type: 'text', content: 'hello', text: dataUrl }, 1, 1)

  // Hidden image JSON using `mime` key must not leak in sidecar or live transcript.
  const mimeHidden = await check('hidden-mime', JSON.stringify({ hidden: { mime: 'image/png', data: 'E'.repeat(120) } }), 0, 0)
  assert.equal(mimeHidden.raw.includes('E'.repeat(100)), false)
  assert.equal(JSON.stringify(mimeHidden.live.messages).includes('E'.repeat(100)), false)

  // Binary payloads in tool_input must stay out of sidecar.
  const toolInputBin = await check('tool-input-bin', { ok: true }, 0, 0, { base64: 'F'.repeat(5000), blob: 'G'.repeat(5000) })
  assert.equal(toolInputBin.raw.includes('F'.repeat(100)), false)
  assert.equal(toolInputBin.raw.includes('G'.repeat(100)), false)

  // dataUrl nested beyond the reader's 16-level walk must be redacted in sidecar.
  let deepUrl: unknown = dataUrl
  for (let i = 0; i < 20; i++) deepUrl = [deepUrl]
  const beyondDepth = await check('depth-20-url', deepUrl, 0, 0)
  assert.equal(beyondDepth.raw.includes(png), false)
})

test('transient 429/5xx errors retry once with usage merge, never retry deterministic errors, and abort cleanly', async (t) => {
  const { engine, store, user } = setup(t, 'tool')
  await user('check retry')

  // Transient 429 -> success on 2nd attempt: 2 sends, 1 audit, merged usage, no cooldown or failure streak.
  let sends = 0
  engine.send = async () => {
    if (++sends === 1) {
      throw Object.assign(Error('rate_limited'), {
        httpStatus: 429,
        retryAfterMs: 10,
        usage: { input: 5, output: 1, cached: 0 },
      })
    }
    return { text: 'Verdict: proceed\nLooks good.', usage: { input: 10, output: 4, cached: 5 }, usageReported: true }
  }
  const ok429 = await consult(engine, 'a', 'tool')
  assert.equal(ok429.outcome, 'advice')
  assert.equal(sends, 2)
  assert.equal(store.state('a').consecutiveToolFailures, 0)
  assert.equal(store.state('a').reviewCooldown, undefined)
  assert.deepEqual(store.history('a')[0].usage, { input: 15, output: 5, cached: 5 })
  assert.equal(store.history('a').length, 1)

  // Transient 502/503/408/504 also retry once when signal is still live.
  for (const [reason, status] of [
    ['failed', 502],
    ['failed', 503],
    ['timeout', 408],
    ['timeout', 504],
  ] as const) {
    sends = 0
    await user(`retry ${status}`)
    engine.send = async () => {
      if (++sends === 1) throw Object.assign(Error(reason), { httpStatus: status, retryAfterMs: 5 })
      return { text: 'Verdict: proceed\nRecovered.', usage: { input: 1, output: 1, cached: 0 }, usageReported: true }
    }
    const res = await consult(engine, 'a', 'tool')
    assert.equal(res.outcome, 'advice', String(status))
    assert.equal(sends, 2, String(status))
  }

  // Deterministic 400 (without retryableMaxTokens), 401/403/404, overflow, withheld never retry.
  for (const err of [
    Error('failed'),
    Object.assign(Error('unavailable'), { httpStatus: 401 }),
    Object.assign(Error('unavailable'), { httpStatus: 403 }),
    Object.assign(Error('unavailable'), { httpStatus: 404 }),
    Error('overflow'),
    Error('withheld'),
  ]) {
    sends = 0
    await user('no retry')
    engine.send = async () => {
      sends++
      throw err
    }
    await consult(engine, 'a', 'tool')
    assert.equal(sends, 1, err.message)
  }

  // Abort during transient retry backoff terminates immediately without writing cooldown or failure streak.
  await user('abort backoff')
  const controller = new AbortController()
  sends = 0
  engine.send = async () => {
    sends++
    setTimeout(() => controller.abort(), 15)
    throw Object.assign(Error('rate_limited'), { httpStatus: 429, retryAfterMs: 2_000 })
  }
  const cancelled = await consult(engine, 'a', 'tool', { signal: controller.signal })
  assert.equal(cancelled.outcome, 'cancelled')
  assert.equal(sends, 1)
  assert.equal(store.state('a').consecutiveToolFailures, 0)
  assert.equal(store.state('a').reviewCooldown, undefined)
})

test('sustained rate_limited triggers automatic 1/5/15m cooldown without blocking manual tool consults', async (t) => {
  const { engine, store, user, post, stop } = setup(t, 'hybrid')
  const ok = engine.send!
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  select(store, 'a', { midTurn: true, reviewEverySteps: 1 })
  let sends = 0
  engine.send = async () => {
    sends++
    throw Object.assign(Error('rate_limited'), { httpStatus: 429, retryAfterMs: 0 })
  }

  for (const minutes of [1, 5, 15, 15]) {
    await user()
    const before = sends
    await post()
    // First attempt + 1 transient retry = 2 sends, 1 audit row.
    assert.equal(sends, before + 2)
    const until = now + minutes * 60_000
    assert.equal(store.state('a').reviewCooldown?.until, until)
    assert.equal(store.state('a').reviewCooldown?.reason, 'rate_limited')
    const view = await act(engine, 'a', 'state', {}, new AbortController().signal)
    assert.equal(view.reviewCooldownUntil, until)
    assert.equal(view.reviewCooldownReason, 'rate_limited')
    // During cooldown, subsequent proactive and final reviews make zero requests.
    await post()
    assert.deepEqual(await stop(), {})
    assert.equal(sends, before + 2)
    assert.equal(store.state('a').finalNotice, 'rate_limit_cooldown')
    now = until
  }

  // Switching failure reason WITHOUT clearing cooldown resets streak (kills prevReason === reason mutant).
  await user()
  await post()
  assert.equal(store.state('a').reviewCooldown?.reason, 'rate_limited')
  assert.ok((store.state('a').reviewCooldown?.streak ?? 0) >= 2)
  now = store.state('a').reviewCooldown!.until
  engine.send = async () => {
    throw Error('timeout')
  }
  await post()
  assert.equal(store.state('a').reviewCooldown?.reason, 'timed_out')
  assert.equal(store.state('a').reviewCooldown?.streak, 1)
  now = store.state('a').reviewCooldown!.until
  engine.send = async () => {
    sends++
    throw Object.assign(Error('rate_limited'), { httpStatus: 429 })
  }
  await post()
  assert.equal(store.state('a').reviewCooldown?.reason, 'rate_limited')
  assert.equal(store.state('a').reviewCooldown?.streak, 1)
  now = store.state('a').reviewCooldown!.until
  await post()
  assert.equal(store.state('a').reviewCooldown?.streak, 2)

  // Changing reviewEverySteps clears an active cooldown.
  select(store, 'a', { reviewEverySteps: 2 })
  assert.equal(store.state('a').reviewCooldown, undefined)
  select(store, 'a', { reviewEverySteps: 1 })
  await post()
  assert.equal(store.state('a').reviewCooldown?.streak, 1)
  // Manual tool consultation is not blocked by automatic rate-limit cooldown and clears it on success.
  engine.send = ok
  assert.equal((await consult(engine, 'a', 'tool')).outcome, 'advice')
  assert.equal(store.state('a').reviewCooldown, undefined)
})

test('proactive reviewHalt recovers via passing test, /advisor on, or explicit clearHalt, and rejects stale late tests', async (t) => {
  const { engine, store, user, post, stop } = setup(t, 'proactive')
  select(store, 'a', { reviewEverySteps: 1 })
  const ok = engine.send!
  await user()
  engine.send = async () => {
    throw Object.assign(Error('unavailable'), { httpStatus: 401 })
  }
  await post()
  assert.equal(store.state('a').reviewHalt, 401)
  assert.equal(store.state('a').finalNotice, 'review_halted')

  // Passing connection test clears reviewHalt while preserving finalNotice until next real turn.
  engine.send = ok
  const tested = await act(engine, 'a', 'test', {}, new AbortController().signal)
  assert.equal(tested.message, '连接成功')
  assert.equal(store.state('a').reviewHalt, undefined)
  assert.equal(store.state('a').finalNotice, 'review_halted')
  await post()
  assert.equal(store.history('a')[0].kind, 'proactive')

  // /advisor on while already in proactive clears reviewHalt; when not halted it does not bump rev.
  store.update('a', (state) => {
    state.reviewHalt = 403
  })
  const revBefore = store.state('a').rev ?? 0
  await user('/advisor on')
  assert.equal(store.state('a').reviewHalt, undefined)
  assert.equal(store.state('a').rev, revBefore + 1)
  const revClean = store.state('a').rev ?? 0
  await user('/advisor on')
  assert.equal(store.state('a').rev, revClean)

  // Explicit panel clearHalt clears halt without switching mode.
  store.update('a', (state) => {
    state.reviewHalt = 404
  })
  await act(engine, 'a', 'select', { clearHalt: true }, new AbortController().signal)
  assert.equal(store.state('a').reviewHalt, undefined)
  assert.equal(current(config(store), 'a').mode, 'proactive')

  // A stale connection test started before saveProvider cannot clear a later reviewHalt.
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  engine.send = async () => {
    entered.resolve()
    await release.promise
    return { text: 'OK', usage: { input: 1, output: 1, cached: 0 }, usageReported: true }
  }
  const staleTest = consult(engine, 'a', 'test')
  await entered.promise
  saveProvider(store, config(store).providers[0], randomUUID())
  assert.equal(store.state('a').testing, undefined)
  store.update('a', (state) => {
    state.reviewHalt = 403
  })
  release.resolve()
  const lateResult = await staleTest
  assert.equal(lateResult.outcome, 'superseded')
  assert.equal(store.state('a').reviewHalt, 403)
  await stop()
  assert.equal(store.state('a').reviewHalt, 403)
})

test('placeholder API keys are rejected on save and treated as missing_key consistently across UI, eligibility, and consult', async (t) => {
  const { engine, store, user } = setup(t, 'tool')
  const p = config(store).providers[0]
  for (const bad of [
    'sk-REPLACE-ME',
    'YOUR_API_KEY',
    'YOUR API KEY',
    'changeme',
    'change me',
    'api-key-here',
    'insert your api key',
    'replace me',
    'REPLACE',
    '<API_KEY>',
    'sk-xxxxxxxx',
    'placeholder',
  ]) {
    assert.throws(() => saveProvider(store, p, bad), /Placeholder API key/, `expected placeholder rejection for ${bad}`)
  }
  // Short local gateway keys, benign hyphenated keys, and env references remain allowed.
  for (const good of ['local', 'test', 'none', 'your-local', 'ab-replace-cd', 'my-your-key', '${ADVISOR_TEST_KEY}']) {
    assert.doesNotThrow(() => saveProvider(store, p, good), `expected ${good} to be allowed`)
  }
  // Pre-existing literal placeholder in secrets.json is treated as missing_key everywhere.
  store.write('secrets.json', { ...secrets(store), [p.id]: 'sk-REPLACE-ME' })
  assert.equal(eligibilityOf(store, 'a'), 'missing_key')
  const view = await act(engine, 'a', 'state', {}, new AbortController().signal)
  assert.equal(view.providers.find((x) => x.id === p.id)?.hasKey, false)
  await user('check placeholder')
  const result = await consult(engine, 'a', 'tool')
  assert.equal(result.outcome, 'model_unavailable')
  assert.equal(result.text, toolFallback('model_unavailable', 'missing_key'))

  // Env var resolving to a placeholder is also caught consistently.
  t.mock.property(process, 'env', { ...process.env, ADVISOR_PLACEHOLDER_ENV: 'YOUR-API-KEY' })
  saveProvider(store, p, '${ADVISOR_PLACEHOLDER_ENV}')
  assert.equal(eligibilityOf(store, 'a'), 'missing_key')
  assert.equal((await act(engine, 'a', 'state', {}, new AbortController().signal)).providers[0].hasKey, false)
})

test('default off mode reports status off rather than missing_model, while off-mode test still warns on same_model', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'advisor-off-status-'))
  const store = new Store(dir, join(dir, 'isolated'))
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const engine: Engine = {
    store,
    send: async () => ({ text: 'OK', usage: { input: 1, output: 1, cached: 0 }, usageReported: true }),
  }
  assert.equal(eligibilityOf(store, 'fresh'), 'off')
  const statusRes = await dispatch(engine, {
    hook_event_name: 'UserPromptSubmit',
    session_id: 'fresh',
    prompt: '/advisor status',
  })
  assert.ok(
    'hookSpecificOutput' in statusRes &&
      statusRes.hookSpecificOutput &&
      'additionalContext' in statusRes.hookSpecificOutput,
  )
  assert.match(statusRes.hookSpecificOutput.additionalContext, /"mode":"off"[\s\S]*"status":"off"/)

  // Off-mode connection test still warns when configured advisor matches the active main model.
  saveProvider(
    store,
    {
      id: 'main',
      name: 'Main',
      protocol: 'chat',
      baseURL: 'https://example.org/v1',
      models: [{ id: 'same-m', contextWindow: 32000, supportsImages: false, efforts: [] }],
    },
    'sk-real-key-1234567890',
  )
  select(store, 'fresh', { mode: 'off', provider: 'main', model: 'same-m' })
  store.update('fresh', (state) => {
    state.main = { provider: 'main', model: 'same-m' }
  })
  assert.equal(eligibilityOf(store, 'fresh'), 'off')
  const tested = await act(engine, 'fresh', 'test', {}, new AbortController().signal)
  assert.match(tested.message ?? '', /连接成功，但顾问与当前主模型没有独立的推理档位/)
})

test('Store migrates legacy 2-column sessions table once and keeps update() and deleteProvider() working', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'advisor-migrate-'))
  const closers: Array<() => void> = []
  t.after(() => {
    for (const close of closers) close()
    rmSync(dir, { recursive: true, force: true })
  })
  // Build a pre-migration state.sqlite with 2-column sessions and user_version = 0.
  const raw = new DatabaseSync(join(dir, 'state.sqlite'))
  raw.exec(`
    CREATE TABLE sessions(id TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE pending(call TEXT PRIMARY KEY, id TEXT, cwd TEXT, question TEXT, ts INTEGER);
    CREATE TABLE audit(seq INTEGER PRIMARY KEY, id TEXT, entry TEXT);
    CREATE TABLE audit_original(seq INTEGER PRIMARY KEY REFERENCES audit(seq) ON DELETE CASCADE, text TEXT NOT NULL);
    CREATE TABLE seen(id TEXT, call TEXT, PRIMARY KEY(id,call));
  `)
  raw.prepare('INSERT INTO sessions VALUES (?,?)').run('legacy', JSON.stringify({ turn: 2, steps: 1, boundaries: [] }))
  // Med #1: a corrupt non-JSON row in legacy sessions must NOT crash v2 migration on Store startup.
  raw.prepare('INSERT INTO sessions VALUES (?,?)').run('corrupt', '{bad json')
  raw
    .prepare('INSERT INTO audit(id, entry) VALUES (?,?)')
    .run('corrupt', JSON.stringify({ at: 999, kind: 'proactive', duration: 10, outcome: 'timed_out', text: '' }))
  // L3: pre-upgrade historical failures must not fire a spurious alert immediately after upgrade.
  for (let i = 0; i < 3; i++) {
    raw
      .prepare('INSERT INTO audit(id, entry) VALUES (?,?)')
      .run(
        'legacy',
        JSON.stringify({ at: 1000 + i, kind: 'proactive', duration: 10, outcome: 'timed_out', text: '' }),
      )
  }
  raw.close()

  const store = new Store(dir, join(dir, 'isolated'))
  let storeOpen = true
  closers.push(() => {
    if (storeOpen) {
      store.close()
      storeOpen = false
    }
  })
  assert.equal(Number(store.db.prepare('PRAGMA user_version').get()?.user_version), SCHEMA_VERSION)
  const migratedRow = store.db.prepare('SELECT updated_at FROM sessions WHERE id=?').get('legacy')
  assert.ok(Number(migratedRow?.updated_at) > 0)
  const legacyState = store.state('legacy')
  assert.equal(legacyState.healthSinceSeq, 4)
  assert.equal(store.reviewHealth('legacy', legacyState.healthSinceSeq ?? 0).alert, undefined)

  // update() and deleteProvider() both write 3 columns cleanly after migration.
  saveProvider(
    store,
    {
      id: 'p1',
      name: 'P1',
      protocol: 'chat',
      baseURL: 'https://example.org/v1',
      models: [{ id: 'm1', contextWindow: 32000, supportsImages: false, efforts: [] }],
    },
    'sk-real-key-1234567890',
  )
  select(store, 'legacy', { mode: 'hybrid', provider: 'p1', model: 'm1' })
  assert.doesNotThrow(() => deleteProvider(store, 'p1', 'legacy'))

  // Re-opening does not re-run migration or overwrite preserved updated_at.
  const sentinelTs = 123_456_789
  store.db.prepare('UPDATE sessions SET updated_at=? WHERE id=?').run(sentinelTs, 'legacy')
  store.close()
  storeOpen = false
  const reopened = new Store(dir, join(dir, 'isolated'))
  closers.push(() => reopened.close())
  assert.equal(Number(reopened.db.prepare('PRAGMA user_version').get()?.user_version), SCHEMA_VERSION)
  assert.equal(Number(reopened.db.prepare('SELECT updated_at FROM sessions WHERE id=?').get('legacy')?.updated_at), sentinelTs)
})

test('Store.prune expires old idle sessions, caps active audit rows, cleans orphan sidecars/tmp safely, throttles 24h, and SessionStart fails open', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'advisor-prune-'))
  const store = new Store(dir, join(dir, 'isolated'))
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const now = 1_800_000_000_000
  const dayMs = 24 * 60 * 60 * 1000

  // 1. Expired idle session with audit, audit_original, seen, and open sidecar fd.
  store.update('expired', (s) => {
    s.turn = 1
  })
  store.db.prepare('UPDATE sessions SET updated_at=? WHERE id=?').run(now - 31 * dayMs, 'expired')
  store.appendAudit('expired', { at: now - 31 * dayMs, kind: 'tool', duration: 10, outcome: 'advice', text: 'short', original: 'full original' })
  store.db.prepare('INSERT INTO seen VALUES (?,?)').run('expired', 'call-1')
  store.append('expired', '{"hook_event_name":"SessionStart"}')

  // 2. Old sessions with active busy or testing leases MUST be preserved.
  store.update('leased-busy', (s) => {
    s.busy = { owner: 'o1', turn: 1, until: now + 60_000 }
  })
  store.db.prepare('UPDATE sessions SET updated_at=? WHERE id=?').run(now - 31 * dayMs, 'leased-busy')
  store.append('leased-busy', '{"hook_event_name":"SessionStart"}')

  store.update('leased-test', (s) => {
    s.testing = { owner: 'o2', turn: 1, until: now + 60_000 }
  })
  store.db.prepare('UPDATE sessions SET updated_at=? WHERE id=?').run(now - 31 * dayMs, 'leased-test')

  // 3. Active session with 12 audit+original rows capped to newest 5.
  store.update('active', (s) => {
    s.turn = 1
  })
  store.db.prepare('UPDATE sessions SET updated_at=? WHERE id=?').run(now - dayMs, 'active')
  for (let i = 1; i <= 12; i++) {
    store.appendAudit('active', {
      at: now - (20 - i) * 1000,
      kind: 'tool',
      duration: i,
      outcome: 'advice',
      text: `short-${i}`,
      original: `orig-${i}`,
    })
  }

  // 4. Orphan old sidecar with cached fd (hash lookup via logs map), recent orphan sidecar, tmp files, unrelated files, and symlink.
  store.append('orphan-old', '{"line":1}')
  const oldOrphanPath = store.log('orphan-old')
  utimesSync(oldOrphanPath, new Date(now - 31 * dayMs), new Date(now - 31 * dayMs))

  const recentOrphanPath = store.file(`${digest('orphan-new')}.jsonl`)
  writeFileSync(recentOrphanPath, '{"line":1}\n')
  utimesSync(recentOrphanPath, new Date(now - 2 * dayMs), new Date(now - 2 * dayMs))

  const oldTmp = store.file(`${randomUUID()}.tmp`)
  writeFileSync(oldTmp, 'stale')
  utimesSync(oldTmp, new Date(now - 25 * 3600 * 1000), new Date(now - 25 * 3600 * 1000))

  const newTmp = store.file(`${randomUUID()}.tmp`)
  writeFileSync(newTmp, 'fresh')
  utimesSync(newTmp, new Date(now - 3600 * 1000), new Date(now - 3600 * 1000))

  const userFile = store.file('keep-notes.txt')
  const userTmp = store.file('custom.tmp')
  const userJsonl = store.file('not-a-hash.jsonl')
  writeFileSync(userFile, 'keep')
  writeFileSync(userTmp, 'keep')
  writeFileSync(userJsonl, 'keep')

  const symlinkTarget = join(dir, 'outside-target.txt')
  const symlinkSidecar = store.file(`${digest('symlink-orphan')}.jsonl`)
  writeFileSync(symlinkTarget, 'must-not-touch')
  symlinkSync(symlinkTarget, symlinkSidecar)

  assert.equal(store.prune({ now, maxAgeDays: 30, maxAuditPerSession: 5 }), true)
  // Metadata stored inside SQLite meta table, never gc.json.
  assert.equal(existsSync(store.file('gc.json')), false)

  // Expired session + cascade original + seen + sidecar removed.
  assert.equal(store.db.prepare('SELECT id FROM sessions WHERE id=?').get('expired'), undefined)
  assert.equal(store.history('expired').length, 0)
  assert.equal(store.db.prepare('SELECT count(*) c FROM seen WHERE id=?').get('expired')?.c, 0)
  assert.equal(existsSync(store.log('expired')), false)

  // Leased sessions preserved.
  assert.ok(store.db.prepare('SELECT id FROM sessions WHERE id=?').get('leased-busy'))
  assert.ok(store.db.prepare('SELECT id FROM sessions WHERE id=?').get('leased-test'))
  assert.equal(existsSync(store.log('leased-busy')), true)

  // Active session capped to newest 5 audit rows and 5 cascaded audit_original rows.
  const remaining = store.history('active')
  assert.equal(remaining.length, 5)
  assert.deepEqual(remaining.map((r) => r.text), ['short-12', 'short-11', 'short-10', 'short-9', 'short-8'])
  const origCount = store.db
    .prepare('SELECT count(*) c FROM audit_original WHERE seq IN (SELECT seq FROM audit WHERE id=?)')
    .get('active')?.c
  assert.equal(origCount, 5)
  assert.equal(store.db.prepare('SELECT count(*) c FROM audit_original').get()?.c, 5)

  // Orphan old sidecar & old UUID tmp deleted; recent & unrelated & symlink preserved untouched.
  assert.equal(existsSync(oldOrphanPath), false)
  assert.equal(existsSync(recentOrphanPath), true)
  assert.equal(existsSync(oldTmp), false)
  assert.equal(existsSync(newTmp), true)
  assert.equal(existsSync(userFile), true)
  assert.equal(existsSync(userTmp), true)
  assert.equal(existsSync(userJsonl), true)
  assert.equal(existsSync(symlinkSidecar), true)
  assert.equal(readFileSync(symlinkTarget, 'utf8'), 'must-not-touch')

  // 24-hour throttle skips immediate re-run and runs again after 24h.
  assert.equal(store.prune({ now: now + 60_000, maxAgeDays: 30, maxAuditPerSession: 5 }), false)
  assert.equal(store.prune({ now: now + dayMs + 1, maxAgeDays: 30, maxAuditPerSession: 5 }), true)

  // SessionStart fails open even if prune throws.
  t.mock.method(store, 'prune', () => {
    throw Error('simulated gc failure')
  })
  const res = await dispatch({ store }, { hook_event_name: 'SessionStart', session_id: 's-ok' })
  assert.deepEqual(res, {})
})

test('PostToolUseFailure normalizes error signatures linearly, nudges stuck loops in tool/hybrid without billing, and merges with hybrid mid-turn advice', async (t) => {
  // Normalization merges timestamps, hex hashes, numbers, whitespace, and object error shapes.
  const sigA = failureSignature('Bash', {
    hook_event_name: 'PostToolUseFailure',
    session_id: 'a',
    error: '2026-12-23T12:00:00.123Z Error at 0xdeadbeef1234 line 42:   module missing',
  })
  const sigB = failureSignature('Bash', {
    hook_event_name: 'PostToolUseFailure',
    session_id: 'a',
    error: { message: '2026-12-24 08:30:59+08:00 Error at cafe01234567 line 999: module   missing' },
  })
  const sigC = failureSignature('Bash', {
    hook_event_name: 'PostToolUseFailure',
    session_id: 'a',
    error_details: { message: '2026-12-25T00:00:00Z Error at 0x00112233 line 7: module missing' },
  })
  assert.equal(sigA, sigB)
  assert.equal(sigA, sigC)
  assert.match(sigA, /^Bash:<timestamp> Error at <hash> line <num>: module missing$/)

  // Linear-time guard on huge adversarial error strings.
  const start = performance.now()
  const hugeSig = failureSignature('Bash', {
    hook_event_name: 'PostToolUseFailure',
    session_id: 'a',
    error: 'a'.repeat(50_000) + ' ' + '0'.repeat(50_000),
  })
  assert.ok(performance.now() - start < 200)
  assert.ok(hugeSig.length <= 'Bash:'.length + 512)

  // Tool mode: 2nd and 3rd identical errors nudge (max 2), zero sends, never deny, never leak raw error text.
  const { run, store, user, calls } = setup(t, 'tool')
  await user('fix build')
  const fail = (error: unknown, extra: Record<string, unknown> = {}) =>
    run('PostToolUseFailure', { tool_name: 'Bash', tool_use_id: randomUUID(), error, ...extra })

  assert.deepEqual(await fail('secret-error-text-1 at line 10'), {})
  const nudge1 = await fail({ message: 'secret-error-text-1 at line 22' })
  assert.match(nudge1.hookSpecificOutput.additionalContext, /<advisor-hint>/)
  assert.doesNotMatch(nudge1.hookSpecificOutput.additionalContext, /secret-error-text-1/)
  assert.equal(nudge1.hookSpecificOutput.permissionDecision, undefined)
  assert.equal(calls.length, 0)

  const nudge2 = await fail('secret-error-text-1 at line 33')
  assert.match(nudge2.hookSpecificOutput.additionalContext, /<advisor-hint>/)
  // Cap of 2 nudges per streak reached.
  assert.deepEqual(await fail('secret-error-text-1 at line 44'), {})

  // Different signature resets count without nudging on the 1st occurrence.
  assert.deepEqual(await fail('completely different failure'), {})
  assert.equal(store.state('a').fail?.count, 1)
  assert.equal(store.state('a').fail?.nudged, 0)

  // Same tool PostToolUse success clears state.fail.
  await run('PostToolUse', { tool_name: 'Bash', tool_use_id: randomUUID(), tool_response: 'ok' })
  assert.equal(store.state('a').fail, undefined)

  // Interrupts, advisor self tool, and panel tools never count toward state.fail.
  await fail('interrupted err', { is_interrupt: true })
  await fail('interrupted err', { is_interrupt: true })
  assert.equal(store.state('a').fail, undefined)
  await run('PostToolUseFailure', { tool_name: toolName, tool_use_id: randomUUID(), error: 'self' })
  await run('PostToolUseFailure', { tool_name: `${toolName}_save`, tool_use_id: randomUUID(), error: 'panel' })
  assert.equal(store.state('a').fail, undefined)

  // Pure proactive mode does not emit tool-mode stuck nudges.
  select(store, 'a', { mode: 'proactive', reviewEverySteps: 10 })
  await user('proactive run')
  assert.deepEqual(await fail('same error'), {})
  assert.deepEqual(await fail('same error'), {})
  assert.equal(store.state('a').steps, 2)

  // Hybrid mode: steps still increment, and when mid-turn review AND stuck nudge fire together, both are returned.
  const h = setup(t, 'hybrid')
  select(h.store, 'a', { midTurn: true, reviewEverySteps: 2 })
  h.engine.send = async () => ({ text: 'Inspect the failing test target.', usage: { input: 5, output: 5, cached: 0 }, usageReported: true })
  await h.user('hybrid run')
  const hFail = (error: string) =>
    h.run('PostToolUseFailure', { tool_name: 'Bash', tool_use_id: randomUUID(), error })
  assert.deepEqual(await hFail('compile fail line 1'), {})
  assert.equal(h.store.state('a').steps, 1)
  const combined = await hFail('compile fail line 2')
  assert.match(combined.hookSpecificOutput.additionalContext, /<advisor-review>[\s\S]*Inspect the failing test target\./)
  assert.match(combined.hookSpecificOutput.additionalContext, /<advisor-hint>/)
})

test('review health filters non-provider outcomes before LIMIT 10, throttles alerts on a 1/3/6/24h ladder, and resets cleanly on config repair', async (t) => {
  const { engine, store, user, post, stop } = setup(t, 'hybrid')
  select(store, 'a', { midTurn: true, reviewEverySteps: 1 })
  let now = 1_800_000_000_000
  t.mock.method(Date, 'now', () => now)

  // Interleaved cancelled/steered/superseded/final_capped rows never count as failures and never whitewash a 3-failure streak.
  store.atomic(() => {
    store.appendAudit('a', { at: now, kind: 'proactive', duration: 10, outcome: 'timed_out', text: '' })
    for (let i = 0; i < 6; i++) {
      store.appendAudit('a', { at: now + i, kind: 'proactive', duration: 0, outcome: 'cancelled', text: '' })
      store.appendAudit('a', { at: now + i, kind: 'final', duration: 0, outcome: 'final_capped', text: '' })
    }
    store.appendAudit('a', { at: now + 20, kind: 'final', duration: 10, outcome: 'timed_out', text: '' })
    store.appendAudit('a', { at: now + 21, kind: 'proactive', duration: 0, outcome: 'steered', text: '' })
    store.appendAudit('a', { at: now + 22, kind: 'proactive', duration: 10, outcome: 'timed_out', text: '' })
  })
  const streakHealth = store.reviewHealth('a')
  assert.equal(streakHealth.window, 3)
  assert.equal(streakHealth.failed, 3)
  assert.equal(streakHealth.streak, 3)
  assert.equal(streakHealth.alert?.reason, 'streak')
  assert.equal(streakHealth.alert?.category, 'timed_out')

  // /advisor status reports reviewHealth without consuming alertThrottle.
  const statusOut = (await user('/advisor status')).hookSpecificOutput.additionalContext
  assert.match(statusOut, /"reviewHealth":\{"failed":3,"window":3,"streak":3/)
  assert.match(statusOut, /"alert":"timed_out"/)
  assert.equal(store.state('a').alertThrottle, undefined)

  // Panel view exposes reviewHealth for UI warning rendering.
  const view = await act(engine, 'a', 'state', {}, new AbortController().signal)
  assert.equal(view.reviewHealth?.alert?.category, 'timed_out')

  // Real UserPromptSubmit delivers alert once, then enforces 1h -> 3h -> 6h -> 24h throttle ladder.
  const firstPrompt = await user('turn 1')
  assert.match(firstPrompt.hookSpecificOutput.additionalContext, /Advisor review health warning.*timeouts/)
  assert.equal(store.state('a').alertThrottle?.until, now + 1 * 3_600_000)

  // Within 1h throttle window -> no duplicate alert.
  now += 30 * 60_000
  assert.deepEqual(await user('turn 2'), {})

  // Past 1h -> fires again and escalates throttle to 3h; past 3h -> 6h; past 6h -> 24h.
  for (const [advanceHours, nextHours] of [
    [1, 3],
    [3, 6],
    [6, 24],
  ] as const) {
    now += advanceHours * 3_600_000 + 1
    const res = await user(`turn after ${advanceHours}h`)
    assert.match(res.hookSpecificOutput.additionalContext, /Advisor review health warning/)
    assert.equal(store.state('a').alertThrottle?.until, now + nextHours * 3_600_000)
  }

  // Config repair (saveProvider / select) advances healthSinceSeq so historical failures do not falsely re-alert.
  saveProvider(store, config(store).providers[0], randomUUID())
  assert.equal(store.state('a').alertThrottle, undefined)
  assert.equal(store.reviewHealth('a', store.state('a').healthSinceSeq ?? 0).window, 0)
  now += 25 * 3_600_000
  assert.deepEqual(await user('turn after repair'), {})

  // Sliding-window rate trigger: 6 failures + 4 successes (newest is success so streak = 0) triggers rate alert.
  const seqs = ['provider_error', 'no_concerns', 'provider_error', 'provider_error', 'no_concerns', 'provider_error', 'provider_error', 'no_concerns', 'provider_error', 'no_concerns']
  store.atomic(() => {
    for (const outcome of seqs) {
      store.appendAudit('a', { at: now++, kind: 'proactive', duration: 10, outcome, text: '' })
    }
  })
  const rateHealth = store.reviewHealth('a', store.state('a').healthSinceSeq ?? 0)
  assert.equal(rateHealth.window, 10)
  assert.equal(rateHealth.failed, 6)
  assert.equal(rateHealth.streak, 0)
  assert.equal(rateHealth.alert?.reason, 'rate')
  assert.equal(rateHealth.alert?.category, 'provider_error')

  // Below threshold (5 failures + 5 successes without 3-streak) does not alert.
  select(store, 'a', { timeoutMs: 90_000 })
  const below = ['provider_error', 'no_concerns', 'provider_error', 'no_concerns', 'provider_error', 'no_concerns', 'provider_error', 'no_concerns', 'provider_error', 'no_concerns']
  store.atomic(() => {
    for (const outcome of below) {
      store.appendAudit('a', { at: now++, kind: 'proactive', duration: 10, outcome, text: '' })
    }
  })
  assert.equal(store.reviewHealth('a', store.state('a').healthSinceSeq ?? 0).alert, undefined)

  // Single transient retry succeeding records 0 failure rows; failing records 1 failure row.
  select(store, 'a', { timeoutMs: 120_000 })
  let attempts = 0
  engine.send = async () => {
    if (++attempts === 1) throw Object.assign(Error('failed'), { httpStatus: 503, retryAfterMs: 0 })
    return { text: 'NO_CONCERNS', usage: { input: 2, output: 1, cached: 0 }, usageReported: true }
  }
  await user('retry ok turn')
  await post()
  assert.equal(store.reviewHealth('a', store.state('a').healthSinceSeq ?? 0).failed, 0)
  engine.send = async () => {
    throw Object.assign(Error('failed'), { httpStatus: 503, retryAfterMs: 0 })
  }
  await post()
  await stop()
  assert.equal(store.reviewHealth('a', store.state('a').healthSinceSeq ?? 0).failed, 2)
})

test('Context request fulfills message_range and safe workspace files once without disturbing cached blocks, and blocks prompt-injection escapes', async (t) => {
  const { engine, store, user, key } = setup(t, 'tool')
  const work = mkdtempSync(join(tmpdir(), 'advisor-ctx-work-'))
  const outside = mkdtempSync(join(tmpdir(), 'advisor-ctx-outside-'))
  t.after(() => {
    rmSync(work, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  })
  mkdirSync(join(work, 'src'), { recursive: true })
  writeFileSync(join(work, 'src', 'app.ts'), `// secret=${key}\nexport const emoji = '🚀';\nexport const ok = 42;\n`)
  writeFileSync(join(work, '.env'), 'API_SECRET=top-secret-env-value\n')
  writeFileSync(join(work, 'secrets.json'), '{"token":"secret-json-value"}\n')
  writeFileSync(join(work, 'private.pem'), '-----BEGIN PRIVATE KEY-----\n')
  writeFileSync(join(outside, 'leak.ts'), 'export const leaked = "OUTSIDE_SECRET";\n')
  symlinkSync(join(outside, 'leak.ts'), join(work, 'src', 'escape.ts'))

  await user('Review src/app.ts and check earlier output.')
  for (let i = 0; i < 4; i++) {
    store.append(
      'a',
      JSON.stringify({
        hook_event_name: 'PostToolUse',
        session_id: 'a',
        tool_name: 'Read',
        tool_use_id: `step-${i}`,
        tool_input: {},
        tool_response: `step-output-${i} value=${i}`,
      }),
    )
  }
  const transcript = readTranscript(store.home, 'a', store.log('a'))
  const firstId = transcript.messages[0]!.id
  const lastId = transcript.messages.at(-1)!.id

  // 1. Normal message_range + file supplement: 2 HTTP requests, usage summed, cached prefix blocks unchanged.
  let calls = 0
  const prompts: { blocks: { type: string; text?: string; cache?: boolean }[] }[] = []
  engine.send = async (_p, _m, _e, _k, prompt) => {
    prompts.push(prompt as any)
    if (++calls === 1) {
      return {
        text: `## Context request\n{"kind":"message_range","fromId":"${firstId}","toId":"${lastId}"}\n{"kind":"file","path":"src/app.ts"}`,
        usage: { input: 100, output: 20, cached: 50 },
        usageReported: true,
      }
    }
    return {
      text: 'Verdict: proceed\n1. Requirements\n- Checked src/app.ts.\n2. Risks\n- No blockers.',
      usage: { input: 140, output: 30, cached: 100 },
      usageReported: true,
    }
  }
  const res = await consult(engine, 'a', 'tool', { cwd: work })
  assert.equal(res.outcome, 'advice')
  assert.equal(calls, 2)
  assert.deepEqual(store.history('a')[0].usage, { input: 240, output: 50, cached: 150 })
  assert.equal(prompts.length, 2)
  // All prior cache:true blocks stay byte-for-byte identical; supplement is appended as uncached block.
  const cached1 = prompts[0]!.blocks.filter((b) => b.cache)
  const cached2 = prompts[1]!.blocks.filter((b) => b.cache)
  assert.deepEqual(cached2, cached1)
  const appended = prompts[1]!.blocks.at(-1)!
  assert.equal(appended.cache, undefined)
  assert.match(appended.text ?? '', /export const ok = 42/)
  assert.match(appended.text ?? '', /step-output-0/)
  assert.equal((appended.text ?? '').includes(key), false)
  assert.match(appended.text ?? '', /\[REDACTED\]/)

  // 2. Non-recursive & Low #4: a 2nd reply containing another Context request NEVER triggers a 3rd HTTP request
  //    and withholds raw protocol JSON instead of returning it as `advice`.
  await user('check non-recursive')
  calls = 0
  engine.send = async () => {
    calls++
    return {
      text: '## Context request\n{"kind":"file","path":"src/app.ts"}',
      usage: { input: 10, output: 5, cached: 0 },
      usageReported: true,
    }
  }
  const nonRec = await consult(engine, 'a', 'tool', { cwd: work })
  assert.equal(calls, 2)
  assert.equal(nonRec.outcome, 'withheld')
  assert.equal(nonRec.text, toolFallback('context_request_recursive'))
  assert.doesNotMatch(nonRec.text, /no additional files were read/i)

  // 2b. Low #4 & M5: malformed Context request or bare Verdict + Context request in round 1 returns withheld
  //     with 0 second HTTP call and does NOT consume toolConsults.
  for (const malformed of [
    '## Context request\n{"kind":"file","path":"src/app.ts","offsetBytes":-1}',
    '## Context request\n{not-valid-json}',
    'Verdict: proceed\n## Context request\n{"kind":"file","path":"src/app.ts"}',
    'Verdict: proceed\nLet me check this file first.\n## Context request\n{"kind":"file","path":"src/app.ts"}',
    '**Verdict:** proceed\n## Context request\n{"kind":"file","path":"src/app.ts"}',
    'Verdict: `proceed`\n## Context request\n{"kind":"file","path":"src/app.ts"}',
    '## Verdict\nproceed\n\n## Context request\n{"kind":"file","path":"src/app.ts"}',
  ]) {
    await user(`malformed ${malformed.length}`)
    calls = 0
    engine.send = async () => {
      calls++
      return { text: malformed, usage: { input: 10, output: 5, cached: 0 }, usageReported: true }
    }
    const badReq = await consult(engine, 'a', 'tool', { cwd: work })
    assert.equal(calls, 1)
    assert.equal(badReq.outcome, 'withheld')
    assert.equal(badReq.text, toolFallback('context_request_denied'))
    assert.equal(store.state('a').toolConsults ?? 0, 0)
  }

  // 3. Prompt-injection attempts for sensitive files, traversal, absolute paths, and external symlinks all fail closed with 0 second HTTP call.
  for (const evil of [
    '~/.ssh/id_ed25519',
    '/etc/passwd',
    '../outside/leak.ts',
    'src/escape.ts',
    '.env',
    'secrets.json',
    'private.pem',
  ]) {
    await user(`try ${evil}`)
    calls = 0
    engine.send = async () => {
      calls++
      return {
        text: `## Context request\n{"kind":"file","path":${JSON.stringify(evil)}}`,
        usage: { input: 10, output: 5, cached: 0 },
        usageReported: true,
      }
    }
    const denied = await consult(engine, 'a', 'tool', { cwd: work })
    assert.equal(calls, 1, `should not resend for ${evil}`)
    assert.equal(denied.outcome, 'withheld', evil)
    assert.equal(denied.text, toolFallback('context_request_denied'), evil)
    assert.equal(denied.text.includes('top-secret-env-value'), false)
    assert.equal(denied.text.includes('OUTSIDE_SECRET'), false)
  }
})

test('global concurrency leases enforce cross-session limits across independent Store instances and release on completion, cancellation, revocation, and expiry', async (t) => {
  assert.equal(MAX_GLOBAL_CONCURRENT_LEASES, 4)
  const dir = mkdtempSync(join(tmpdir(), 'advisor-leases-'))
  const home = join(dir, 'isolated')
  const store1 = new Store(dir, home)
  const store2 = new Store(dir, home)
  t.after(() => {
    store1.close()
    store2.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const provider = {
    id: 'p',
    name: 'P',
    protocol: 'chat' as const,
    baseURL: 'https://example.org/v1',
    models: [{ id: 'm', contextWindow: 32000, supportsImages: false, efforts: [] }],
  }
  saveProvider(store1, provider, 'sk-real-lease-key-123456')
  for (const sid of ['s1', 's2', 's3']) {
    select(store1, sid, { mode: 'hybrid', provider: 'p', model: 'm' })
    store1.append(sid, JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: sid, prompt: `task ${sid}` }))
  }

  const g1 = Promise.withResolvers<void>()
  const g2 = Promise.withResolvers<void>()
  const entered1 = Promise.withResolvers<void>()
  const entered2 = Promise.withResolvers<void>()
  const e1: Engine = {
    store: store1,
    maxConcurrentLeases: 2,
    send: async (_p, _m, _e, _k, _pr, sig) => {
      entered1.resolve()
      await Promise.race([g1.promise, once(sig, 'abort')])
      sig.throwIfAborted()
      return { text: 'Verdict: proceed\nOK.', usage: { input: 1, output: 1, cached: 0 }, usageReported: true }
    },
  }
  const e2: Engine = {
    store: store2,
    maxConcurrentLeases: 2,
    send: async (_p, _m, _e, _k, _pr, sig) => {
      entered2.resolve()
      await Promise.race([g2.promise, once(sig, 'abort')])
      sig.throwIfAborted()
      return { text: 'Verdict: proceed\nOK.', usage: { input: 1, output: 1, cached: 0 }, usageReported: true }
    },
  }

  const c1 = consult(e1, 's1', 'tool')
  const c2 = consult(e2, 's2', 'tool')
  await Promise.all([entered1.promise, entered2.promise])
  assert.equal(Number(store1.db.prepare('SELECT count(*) c FROM leases').get()?.c), 2)

  // 3rd concurrent consultation across independent Store is denied without spending steps or writing failure audit.
  store2.update('s3', (s) => {
    s.steps = 3
  })
  let s3Sends = 0
  const e3: Engine = {
    store: store2,
    maxConcurrentLeases: 2,
    send: async () => {
      s3Sends++
      return { text: 'NO_CONCERNS', usage: { input: 1, output: 1, cached: 0 }, usageReported: true }
    },
  }
  const deniedTool = await consult(e3, 's3', 'tool')
  assert.equal(deniedTool.outcome, 'busy')
  assert.equal(deniedTool.text, toolFallback('busy', 'global_busy'))
  assert.equal(s3Sends, 0)
  assert.equal(store2.state('s3').steps, 3)
  assert.equal(store2.history('s3').length, 0)

  const deniedFinal = await consult(e3, 's3', 'final')
  assert.equal(deniedFinal.outcome, 'busy')
  assert.equal(store2.state('s3').finalNotice, 'busy')
  assert.equal(store2.state('s3').steps, 3)

  // Normal completion releases lease and admits s3.
  g1.resolve()
  await c1
  assert.equal(Number(store1.db.prepare('SELECT count(*) c FROM leases').get()?.c), 1)
  const ok3 = await consult(e3, 's3', 'final')
  assert.equal(ok3.outcome, 'no_concerns')
  assert.equal(s3Sends, 1)

  // Early revocation via select() immediately releases s2's lease row.
  select(store1, 's2', { mode: 'off' })
  assert.equal(Number(store1.db.prepare('SELECT count(*) c FROM leases').get()?.c), 0)
  g2.resolve()
  await c2

  // Early revocation via UserPromptSubmit and deleteProvider also release leases immediately.
  store1.atomic(() => {
    store1.acquireLease('owner-ups', 's1', 'proactive', Date.now() + 60_000)
  })
  store1.update('s1', (s) => {
    s.busy = { owner: 'owner-ups', turn: s.turn, until: Date.now() + 60_000, kind: 'proactive' }
  })
  await dispatch(e3, { hook_event_name: 'UserPromptSubmit', session_id: 's1', prompt: 'new turn' })
  assert.equal(Number(store1.db.prepare('SELECT count(*) c FROM leases').get()?.c), 0)

  // Simulated crashed-process expired leases are reclaimed atomically on next admission.
  store1.atomic(() => {
    store1.db.prepare('INSERT INTO leases VALUES (?,?,?,?)').run('dead-1', 'x1', 'final', Date.now() - 10)
    store1.db.prepare('INSERT INTO leases VALUES (?,?,?,?)').run('dead-2', 'x2', 'final', Date.now() - 10)
  })
  store1.update('s3', (s) => {
    s.steps = 1
  })
  assert.equal((await consult(e3, 's3', 'final')).outcome, 'no_concerns')
  assert.equal(Number(store1.db.prepare('SELECT count(*) c FROM leases').get()?.c), 0)

  // deleteProvider releases active session lease immediately.
  store1.atomic(() => {
    store1.acquireLease('owner-del', 's3', 'proactive', Date.now() + 60_000)
  })
  store1.update('s3', (s) => {
    s.busy = { owner: 'owner-del', turn: s.turn, until: Date.now() + 60_000, kind: 'proactive' }
  })
  deleteProvider(store1, 'p', 's3')
  assert.equal(Number(store1.db.prepare('SELECT count(*) c FROM leases').get()?.c), 0)
})

test('D1 subagent binding verifies host DB lineage / runtime_scope, deduplicates span_id, and fails closed on spoofing', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'advisor-subbind-'))
  const home = join(dir, 'home')
  const dbDir = join(home, 'cli', 'db')
  mkdirSync(dbDir, { recursive: true })
  const hostDb = new DatabaseSync(join(dbDir, 'db.sqlite'))
  hostDb.exec(`CREATE TABLE session(id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT);
    INSERT INTO session VALUES ('s-main', NULL, '/work/main');
    INSERT INTO session VALUES ('s-sub', 's-main', '/work/sub');
    INSERT INTO session VALUES ('s-grand', 's-sub', '/work/grand');
    INSERT INTO session VALUES ('s-cyc-a', 's-cyc-b', '/work/a');
    INSERT INTO session VALUES ('s-cyc-b', 's-cyc-a', '/work/b');
    INSERT INTO session VALUES ('s-dangling', 'no-such-parent', '/work/d');
    INSERT INTO session VALUES ('s-hooked', 's-main', '/work/h');
    INSERT INTO session VALUES ('s-pending', 's-main', '/work/p');`)
  hostDb.close()
  const store = new Store(join(dir, 'data'), home)
  const extraStores: Store[] = []
  t.after(() => {
    for (const extra of extraStores) extra.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // Direct and nested lineage resolution from host SQLite.
  assert.deepEqual(readSessionLineage(home, 's-main'), { status: 'root', cwd: '/work/main' })
  assert.deepEqual(readSessionLineage(home, 's-sub'), {
    status: 'ok',
    rootId: 's-main',
    parentId: 's-main',
    cwd: '/work/sub',
  })
  assert.deepEqual(readSessionLineage(home, 's-grand'), {
    status: 'ok',
    rootId: 's-main',
    parentId: 's-sub',
    cwd: '/work/grand',
  })
  assert.deepEqual(readSessionLineage(home, 's-cyc-a'), { status: 'invalid' })
  // Low #6: dangling parent_id whose parent row does not exist in session table returns 'invalid' (fail-closed).
  assert.deepEqual(readSessionLineage(home, 's-dangling'), { status: 'invalid' })
  assert.equal(
    resolveSubagentBinding(
      store,
      {},
      { sessionId: 's-dangling', runtimeScope: 'subagent', rootSessionId: 'no-such-parent', spanId: 'span-dang' },
    ),
    undefined,
  )
  assert.deepEqual(readSessionLineage(home, 's-unknown', 's-main'), { status: 'missing', rootExists: true })
  assert.deepEqual(readSessionLineage(home, 's-unknown', 's-ghost'), { status: 'missing', rootExists: false })

  // Valid subagent with DB lineage + runtime_scope + matching root_session_id + span_id.
  const ok = resolveSubagentBinding(
    store,
    { question: 'check conclusion' },
    {
      sessionId: 's-sub',
      runtimeScope: 'subagent',
      rootSessionId: 's-main',
      workspacePath: '/ignored-in-favor-of-db',
      spanId: 'span-1',
    },
  )
  assert.deepEqual(ok, { id: 's-sub', cwd: '/work/sub', subagent: { rootId: 's-main' } })

  // Replaying the exact same span_id fails closed.
  assert.equal(
    resolveSubagentBinding(
      store,
      { question: 'check conclusion' },
      { sessionId: 's-sub', runtimeScope: 'subagent', rootSessionId: 's-main', spanId: 'span-1' },
    ),
    undefined,
  )

  // Nested grandchild resolves to top-level root s-main even when runtime_scope is omitted (older host).
  assert.deepEqual(
    resolveSubagentBinding(store, {}, { sessionId: 's-grand', spanId: 'span-g1' }),
    { id: 's-grand', cwd: '/work/grand', subagent: { rootId: 's-main' } },
  )

  // Session absent from healthy host DB requires runtime_scope='subagent', verified root in DB, AND span_id.
  assert.equal(resolveSubagentBinding(store, {}, { sessionId: 's-unknown' }), undefined)
  // Missing span_id fails closed on fallback.
  assert.equal(
    resolveSubagentBinding(
      store,
      {},
      { sessionId: 's-unknown', runtimeScope: 'subagent', rootSessionId: 's-main', workspacePath: '/work/u' },
    ),
    undefined,
  )
  // Non-existent root_session_id in healthy DB fails closed.
  assert.equal(
    resolveSubagentBinding(
      store,
      {},
      { sessionId: 's-unknown', runtimeScope: 'subagent', rootSessionId: 's-ghost', spanId: 'sp-ghost' },
    ),
    undefined,
  )
  // Missing root_session_id fails closed (no rootless subagent fallback).
  assert.equal(
    resolveSubagentBinding(
      store,
      {},
      { sessionId: 's-unknown', runtimeScope: 'subagent', spanId: 'sp-noroot' },
    ),
    undefined,
  )
  // Valid fallback when healthy DB verifies root exists and span_id is provided.
  assert.deepEqual(
    resolveSubagentBinding(
      store,
      {},
      {
        sessionId: 's-unknown',
        runtimeScope: 'subagent',
        rootSessionId: 's-main',
        workspacePath: '/work/u',
        spanId: 'sp-u1',
      },
    ),
    { id: 's-unknown', cwd: '/work/u', subagent: { rootId: 's-main' } },
  )

  // M1: Corrupt non-SQLite db.sqlite or schema lacking parent_id MUST return status: 'error' and fail closed.
  const badHome = join(dir, 'bad-home')
  mkdirSync(join(badHome, 'cli', 'db'), { recursive: true })
  writeFileSync(join(badHome, 'cli', 'db', 'db.sqlite'), 'not a sqlite file')
  const badStore = new Store(join(dir, 'bad-data'), badHome)
  extraStores.push(badStore)
  assert.deepEqual(readSessionLineage(badHome, 's-sub', 's-main'), { status: 'error' })
  assert.equal(
    resolveSubagentBinding(
      badStore,
      {},
      { sessionId: 's-sub', runtimeScope: 'subagent', rootSessionId: 's-main', spanId: 'sp-corrupt' },
    ),
    undefined,
  )

  const oldSchemaHome = join(dir, 'old-schema-home')
  mkdirSync(join(oldSchemaHome, 'cli', 'db'), { recursive: true })
  const oldDb = new DatabaseSync(join(oldSchemaHome, 'cli', 'db', 'db.sqlite'))
  oldDb.exec('CREATE TABLE session(id TEXT PRIMARY KEY);')
  oldDb.close()
  const oldSchemaStore = new Store(join(dir, 'old-schema-data'), oldSchemaHome)
  extraStores.push(oldSchemaStore)
  assert.deepEqual(readSessionLineage(oldSchemaHome, 's-sub', 's-main'), { status: 'error' })
  assert.equal(
    resolveSubagentBinding(
      oldSchemaStore,
      {},
      { sessionId: 's-sub', runtimeScope: 'subagent', rootSessionId: 's-main', spanId: 'sp-oldschema' },
    ),
    undefined,
  )

  // Adversarial fail-closed rejections.
  // 1. Model-supplied or replayed _session_id in arguments is never admitted via subagent channel.
  assert.equal(
    resolveSubagentBinding(
      store,
      { _session_id: 's-sub' },
      { sessionId: 's-sub', runtimeScope: 'subagent', rootSessionId: 's-main', spanId: 'span-2' },
    ),
    undefined,
  )
  // 2. runtime_scope: 'main' is always rejected.
  assert.equal(
    resolveSubagentBinding(store, {}, { sessionId: 's-sub', runtimeScope: 'main', spanId: 'span-3' }),
    undefined,
  )
  // 3. Root session in DB (parent_id IS NULL) is rejected even if runtime_scope claims 'subagent'.
  assert.equal(
    resolveSubagentBinding(store, {}, { sessionId: 's-main', runtimeScope: 'subagent', spanId: 'span-4' }),
    undefined,
  )
  // 4. Mismatched root_session_id vs DB parent chain is rejected.
  assert.equal(
    resolveSubagentBinding(
      store,
      {},
      { sessionId: 's-sub', runtimeScope: 'subagent', rootSessionId: 's-other', spanId: 'span-5' },
    ),
    undefined,
  )
  // 5. Cyclic DB parent chain fails closed.
  assert.equal(
    resolveSubagentBinding(store, {}, { sessionId: 's-cyc-a', runtimeScope: 'subagent', spanId: 'span-6' }),
    undefined,
  )
  // 6. Self-parent or 'draft' fails closed.
  assert.equal(
    resolveSubagentBinding(
      store,
      {},
      { sessionId: 's-unknown2', runtimeScope: 'subagent', rootSessionId: 's-unknown2' },
    ),
    undefined,
  )
  assert.equal(
    resolveSubagentBinding(
      store,
      {},
      { sessionId: 'draft', runtimeScope: 'subagent', rootSessionId: 's-main' },
    ),
    undefined,
  )
  // 7. Hooked interactive session (turn > 0 or active pending ticket) fails closed even with valid DB lineage.
  store.update('s-hooked', (s) => {
    s.turn = 1
  })
  assert.equal(
    resolveSubagentBinding(
      store,
      {},
      { sessionId: 's-hooked', runtimeScope: 'subagent', rootSessionId: 's-main', spanId: 'span-hooked' },
    ),
    undefined,
  )
  bind(store, {
    hook_event_name: 'PreToolUse',
    session_id: 's-pending',
    tool_name: toolName,
    tool_use_id: 'u1',
    tool_input: {},
  })
  assert.equal(
    resolveSubagentBinding(
      store,
      {},
      { sessionId: 's-pending', runtimeScope: 'subagent', rootSessionId: 's-main', spanId: 'span-pending' },
    ),
    undefined,
  )
})

test('D1 subagent consults inherit parent selection, isolate state, enforce per-subagent/parent-turn/failure caps, log to parent audit, and honor live parent revocation', async (t) => {
  assert.equal(MAX_SUBAGENT_CONSULTS, 2)
  assert.equal(MAX_SUBAGENT_FAILURES, 2)
  assert.equal(MAX_SUBAGENT_CONSULTS_PER_PARENT_TURN, 8)

  const dir = mkdtempSync(join(tmpdir(), 'advisor-subconsult-'))
  const home = join(dir, 'home')
  const dbDir = join(home, 'cli', 'db')
  mkdirSync(dbDir, { recursive: true })
  const hostDb = new DatabaseSync(join(dbDir, 'db.sqlite'))
  hostDb.exec(`CREATE TABLE session(id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT);
    CREATE TABLE session_entry(id TEXT, session_id TEXT, type TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE message(id TEXT, session_id TEXT, sequence INTEGER, time_created INTEGER, data TEXT);
    CREATE TABLE part(id TEXT, message_id TEXT, session_id TEXT, sequence INTEGER, time_created INTEGER, data TEXT);
    INSERT INTO session VALUES ('main', NULL, '/work');
    INSERT INTO session VALUES ('sub-1', 'main', '/work');
    INSERT INTO session VALUES ('sub-2', 'main', '/work');
    INSERT INTO session VALUES ('sub-3', 'main', '/work');
    INSERT INTO session VALUES ('sub-4', 'main', '/work');
    INSERT INTO session VALUES ('sub-5', 'main', '/work');
    INSERT INTO session VALUES ('sub-fail', 'main', '/work');
    INSERT INTO session VALUES ('sub-rev', 'main', '/work');`)
  const addChildMessage = (sid: string, text: string) => {
    hostDb
      .prepare('INSERT INTO message VALUES (?,?,?,?,?)')
      .run(`m-${sid}`, sid, 1, 1, JSON.stringify({ role: 'user', semantics: { providerVisibility: 'visible' } }))
    hostDb
      .prepare('INSERT INTO part VALUES (?,?,?,?,?,?)')
      .run(`p-${sid}`, `m-${sid}`, sid, 1, 1, JSON.stringify({ type: 'text', text }))
  }
  for (const sid of ['sub-1', 'sub-2', 'sub-3', 'sub-4', 'sub-5', 'sub-fail', 'sub-rev']) {
    addChildMessage(sid, `Isolated task for ${sid}`)
  }
  hostDb.close()

  const store = new Store(join(dir, 'data'), home)
  const extraStores: Store[] = []
  t.after(() => {
    for (const extra of extraStores) extra.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  saveProvider(
    store,
    {
      id: 'p',
      name: 'P',
      protocol: 'chat',
      baseURL: 'https://example.org/v1',
      models: [{ id: 'm', contextWindow: 32000, supportsImages: false, efforts: [] }],
    },
    'sk-real-subagent-key-123456',
  )
  // Default remains 'off', while parent session 'main' explicitly enables 'hybrid'.
  select(store, 'main', { mode: 'hybrid', provider: 'p', model: 'm' })
  // Reset defaultAdvisor back to 'off' so only 'main' override has 'hybrid'.
  store.atomic(() => {
    const c = config(store)
    c.defaultAdvisor.mode = 'off'
    store.write('config.json', c)
  })
  store.update('main', (s) => {
    s.turn = 1
    s.steps = 3
    s.pendingFinal = true
  })

  let sends = 0
  let lastSeenPrompt = ''
  const notified: Array<[string, string]> = []
  const engine: Engine = {
    store,
    notify: (sid, ev) => notified.push([sid, ev]),
    send: async (_p, _m, _e, _k, prompt) => {
      sends++
      lastSeenPrompt = prompt.blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
      return {
        text: 'Verdict: proceed\n1. Requirements\n- Looks solid.\n2. Risks\nNo blockers.',
        usage: { input: 50, output: 20, cached: 10 },
        usageReported: true,
      }
    },
  }

  // 1. Subagent inherits parent's 'hybrid' config, reads its own transcript, logs to parent audit, and preserves parent steps/pendingFinal.
  const r1 = await consult(engine, 'sub-1', 'tool', { subagent: { rootId: 'main' } })
  assert.equal(r1.outcome, 'advice')
  assert.equal(sends, 1)
  assert.match(lastSeenPrompt, /Isolated task for sub-1/)
  assert.equal(store.state('main').steps, 3)
  assert.equal(store.state('main').pendingFinal, true)
  assert.equal(store.state('main').subagentConsults, 1)
  assert.equal(store.state('main').subagentActive, undefined)
  assert.equal(store.history('main').length, 1)
  assert.equal(store.history('main')[0]!.subagent, true)
  assert.equal(store.history('sub-1').length, 0)
  assert.ok(notified.some(([sid, ev]) => sid === 'main' && ev === 'consultation_finished'))

  // 2. Per-subagent cap (2): 2nd succeeds, 3rd denied with subagent_consult_limit (0 extra sends).
  const r2 = await consult(engine, 'sub-1', 'tool', { subagent: { rootId: 'main' } })
  assert.equal(r2.outcome, 'advice')
  assert.equal(sends, 2)
  const r3 = await consult(engine, 'sub-1', 'tool', { subagent: { rootId: 'main' } })
  assert.equal(r3.outcome, 'consult_limit')
  assert.equal(r3.text, toolFallback('consult_limit', 'subagent_consult_limit'))
  assert.equal(sends, 2)

  // 3. Parent-turn aggregate cap (8): sub-2..sub-4 fill slots 3..8; sub-5 is blocked on slot 9 until parent starts a new turn.
  for (const sid of ['sub-2', 'sub-3', 'sub-4']) {
    assert.equal((await consult(engine, sid, 'tool', { subagent: { rootId: 'main' } })).outcome, 'advice')
    assert.equal((await consult(engine, sid, 'tool', { subagent: { rootId: 'main' } })).outcome, 'advice')
  }
  assert.equal(sends, 8)
  const turnBlocked = await consult(engine, 'sub-5', 'tool', { subagent: { rootId: 'main' } })
  assert.equal(turnBlocked.outcome, 'consult_limit')
  assert.equal(turnBlocked.text, toolFallback('consult_limit', 'subagent_turn_limit'))
  assert.equal(sends, 8)

  // New real parent turn resets subagentConsults and admits sub-5.
  await dispatch(engine, { hook_event_name: 'UserPromptSubmit', session_id: 'main', prompt: 'Next task' })
  assert.equal(store.state('main').subagentConsults, 0)
  assert.equal((await consult(engine, 'sub-5', 'tool', { subagent: { rootId: 'main' } })).outcome, 'advice')
  assert.equal(sends, 9)

  // 4. H2: Per-subagent failure cap (2) blocks 3rd real provider failure with accurate copy,
  //    AND unlocks cleanly when parent repairs provider/key via saveProvider OR switches via select,
  //    AND 0-HTTP preflight errors (missing_key) NEVER lock out the subagent.
  const failingEngine: Engine = {
    store,
    send: async () => {
      sends++
      throw Error('failed')
    },
  }
  assert.equal((await consult(failingEngine, 'sub-fail', 'tool', { subagent: { rootId: 'main' } })).outcome, 'provider_error')
  assert.equal((await consult(failingEngine, 'sub-fail', 'tool', { subagent: { rootId: 'main' } })).outcome, 'provider_error')
  const failBefore = sends
  const failBlocked = await consult(failingEngine, 'sub-fail', 'tool', { subagent: { rootId: 'main' } })
  assert.equal(failBlocked.outcome, 'consult_limit')
  assert.equal(failBlocked.text, toolFallback('consult_limit', 'subagent_failure_limit'))
  assert.equal(failBlocked.text.includes('/advisor ask'), false)
  assert.equal(sends, failBefore)

  // GLM-5.3 Low: updating an unrelated defaultAdvisor provider must NOT prematurely clear sub-fail's lockout.
  saveProvider(
    store,
    {
      id: 'p-unrelated',
      name: 'Unrelated',
      protocol: 'chat',
      baseURL: 'https://unrelated.example/v1',
      models: [{ id: 'm-unrel', contextWindow: 32000, supportsImages: false, efforts: [] }],
    },
    'sk-unrelated-provider-key-111111',
  )
  store.atomic(() => {
    const c = config(store)
    c.defaultAdvisor.provider = 'p-unrelated'
    c.defaultAdvisor.model = 'm-unrel'
    store.write('config.json', c)
  })
  saveProvider(
    store,
    {
      id: 'p-unrelated',
      name: 'Unrelated',
      protocol: 'chat',
      baseURL: 'https://unrelated.example/v1',
      models: [{ id: 'm-unrel', contextWindow: 32000, supportsImages: false, efforts: [] }],
    },
    'sk-unrelated-provider-key-222222',
  )
  const stillLocked = await consult(failingEngine, 'sub-fail', 'tool', { subagent: { rootId: 'main' } })
  assert.equal(stillLocked.outcome, 'consult_limit')
  assert.equal(sends, failBefore)

  // Repairing provider credential via saveProvider bumps parent configGen and unlocks sub-fail immediately.
  saveProvider(
    store,
    {
      id: 'p',
      name: 'P',
      protocol: 'chat',
      baseURL: 'https://example.org/v1',
      models: [{ id: 'm', contextWindow: 32000, supportsImages: false, efforts: [] }],
    },
    'sk-repaired-subagent-key-999999',
  )
  assert.equal((await consult(engine, 'sub-fail', 'tool', { subagent: { rootId: 'main' } })).outcome, 'advice')
  assert.equal(sends, failBefore + 1)

  // Two real failures again, then switching provider via parent select() ALSO unlocks the same subagent.
  assert.equal((await consult(failingEngine, 'sub-fail', 'tool', { subagent: { rootId: 'main' } })).outcome, 'provider_error')
  assert.equal((await consult(failingEngine, 'sub-fail', 'tool', { subagent: { rootId: 'main' } })).outcome, 'provider_error')
  assert.equal((await consult(failingEngine, 'sub-fail', 'tool', { subagent: { rootId: 'main' } })).outcome, 'consult_limit')
  saveProvider(
    store,
    {
      id: 'p2',
      name: 'P2',
      protocol: 'chat',
      baseURL: 'https://example.net/v1',
      models: [{ id: 'm2', contextWindow: 32000, supportsImages: false, efforts: [] }],
    },
    'sk-real-second-provider-123456',
  )
  select(store, 'main', { provider: 'p2', model: 'm2' })
  assert.equal((await consult(engine, 'sub-fail', 'tool', { subagent: { rootId: 'main' } })).outcome, 'advice')

  // 0-HTTP preflight errors (missing_key) twice NEVER lock out a subagent; adding key lets it succeed directly.
  saveProvider(
    store,
    {
      id: 'p-nokey',
      name: 'NoKey',
      protocol: 'chat',
      baseURL: 'https://nokey.example/v1',
      models: [{ id: 'm3', contextWindow: 32000, supportsImages: false, efforts: [] }],
    },
  )
  select(store, 'main', { provider: 'p-nokey', model: 'm3' })
  assert.equal((await consult(engine, 'sub-rev', 'tool', { subagent: { rootId: 'main' } })).outcome, 'model_unavailable')
  assert.equal((await consult(engine, 'sub-rev', 'tool', { subagent: { rootId: 'main' } })).outcome, 'model_unavailable')
  assert.equal(store.state('sub-rev').consecutiveToolFailures ?? 0, 0)
  saveProvider(
    store,
    {
      id: 'p-nokey',
      name: 'NoKey',
      protocol: 'chat',
      baseURL: 'https://nokey.example/v1',
      models: [{ id: 'm3', contextWindow: 32000, supportsImages: false, efforts: [] }],
    },
    'sk-added-after-preflight-123456',
  )
  assert.equal((await consult(engine, 'sub-rev', 'tool', { subagent: { rootId: 'main' } })).outcome, 'advice')
  select(store, 'main', { provider: 'p', model: 'm' })
  const sendsBeforePro = sends

  // 5. Parent mode 'proactive' refuses manual subagent consults with 0 sends.
  select(store, 'main', { mode: 'proactive' })
  const proDenied = await consult(engine, 'sub-3', 'tool', { subagent: { rootId: 'main' } })
  assert.equal(proDenied.outcome, 'proactive')
  assert.equal(sends, sendsBeforePro)

  // 6. Live parent settings revocation supersedes an in-flight subagent call and releases leases.
  select(store, 'main', { mode: 'hybrid' })
  const gate = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const revEngine: Engine = {
    store,
    send: async (_p, _m, _e, _k, _pr, sig) => {
      entered.resolve()
      await Promise.race([gate.promise, once(sig, 'abort')])
      sig.throwIfAborted()
      return { text: 'Verdict: proceed\nLate.', usage: { input: 1, output: 1, cached: 0 }, usageReported: true }
    },
  }
  const inFlight = consult(revEngine, 'sub-rev', 'tool', { subagent: { rootId: 'main' } })
  await entered.promise
  assert.equal(store.state('main').subagentActive?.length, 1)
  select(store, 'main', { mode: 'off' })
  assert.equal(store.state('main').subagentActive, undefined)
  assert.equal(Number(store.db.prepare('SELECT count(*) c FROM leases').get()?.c), 0)
  gate.resolve()
  const revRes = await inFlight
  assert.equal(revRes.outcome, 'superseded')
})

test('P0-3: sidecar disk recording and consult prompt redact folded parameterized Authorization headers', async (t) => {
  const { engine, store, run } = setup(t, 'tool')
  const sNonce = 'SIDECAR_NONCE_111'
  const sResp = 'SIDECAR_RESP_222'
  const sSig = 'SIDECAR_SIG_333'
  const sAws = 'SIDECAR_AWS_444'
  const sMac = 'SIDECAR_MAC_555'
  const sAdv = 'SIDECAR_ADV_666'
  const allSecrets = [sNonce, sResp, sSig, sAws, sMac, sAdv]

  // User prompt, plain string tool_response, and tool_input with folded Digest/OAuth/AWS4/Hawk headers.
  await run(
    'UserPromptSubmit',
    {
      prompt: [
        'Debug these headers:',
        `Authorization: Digest username="m", realm="r",`,
        `  nonce="${sNonce}", response="${sResp}"`,
        'Host: user.example',
        '',
        '  keep_after_blank = true',
      ].join('\n'),
    },
    'p03-side',
  )
  await run(
    'PostToolUse',
    {
      tool_name: 'Bash',
      tool_use_id: 'call-p03-folded',
      tool_input: {
        command: `curl -H 'Authorization: Hawk id="h1",\n  mac="${sMac}"' https://hawk.example`,
      },
      tool_response: [
        `Authorization: OAuth oauth_consumer_key="ck",`,
        `  oauth_signature="${sSig}"`,
        'Accept: */*',
        `Proxy-Authorization: AWS4-HMAC-SHA256 Credential=AK1/2026/us-east-1/s3/aws4_request,\r`,
        `\tSignedHeaders=host,\r`,
        `\tSignature=${sAws}\r`,
        'Host: tool.example',
      ].join('\n'),
    },
    'p03-side',
  )

  const sidecarDisk = readFileSync(store.log('p03-side'), 'utf8')
  for (const sec of [sNonce, sResp, sSig, sAws, sMac]) {
    assert.equal(sidecarDisk.includes(sec), false, `sidecar disk leaked ${sec}`)
  }
  assert.ok(sidecarDisk.includes('Host: user.example'))
  assert.ok(sidecarDisk.includes('keep_after_blank = true'))
  assert.ok(sidecarDisk.includes('Accept: */*'))
  assert.ok(sidecarDisk.includes('Host: tool.example'))
  assert.ok(sidecarDisk.includes('https://hawk.example'))

  // Consult prompt, returned advice, and audit original also scrub folded continuations.
  let captured = ''
  const longAdvice =
    Array.from({ length: 320 }, (_, i) => `word${i}`).join(' ') +
    `\nAuthorization: Digest username="adv",\n  response="${sAdv}"\nHost: advice.example`
  engine.send = async (_p, _m, _e, _k, prompt) => {
    captured = prompt.blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
    return { text: longAdvice, usage: { input: 1, output: 1, cached: 0 }, usageReported: true }
  }
  const res = await consult(engine, 'p03-side', 'tool')
  assert.equal(res.outcome, 'advice')
  const entry = store.history('p03-side')[0]!
  assert.equal(entry.hasOriginal, true)
  const original = store.original('p03-side', entry.seq)
  for (const sec of allSecrets) {
    assert.equal(captured.includes(sec), false, `consult prompt leaked ${sec}`)
    assert.equal(res.text.includes(sec), false, `advice leaked ${sec}`)
    assert.equal(original.includes(sec), false, `audit original leaked ${sec}`)
  }
  assert.ok(captured.includes('Host: user.example'))
  assert.ok(captured.includes('Host: tool.example'))
  assert.ok(captured.includes('keep_after_blank = true'))
  assert.ok(original.includes('Host: advice.example'))

  // Off mode still records redacted sidecar without leaking folded continuations.
  select(store, 'p03-off', { mode: 'off' })
  await run(
    'PostToolUse',
    {
      tool_name: 'Bash',
      tool_use_id: 'call-p03-off',
      tool_input: {},
      tool_response: `Authorization: Digest username="off",\n  response="${sResp}"\nHost: off.example`,
    },
    'p03-off',
  )
  const offSidecar = readFileSync(store.log('p03-off'), 'utf8')
  assert.equal(offSidecar.includes(sResp), false, 'off-mode sidecar leaked folded Digest response')
  assert.ok(offSidecar.includes('Host: off.example'))
})

test('P0-2: sidecar disk recording, off mode, consult prompt, and audit original redact all three Cookie / Set-Cookie channels', async (t) => {
  const { engine, store, run } = setup(t, 'tool')
  const sLeaf1 = 'HOOK_CK_LEAF_111'
  const sLeaf2 = 'HOOK_CK_LEAF_222'
  const sCh2a = 'HOOK_CK_CH2_333'
  const sCh2b = 'HOOK_CK_CH2_444'
  const sCh3a = 'HOOK_CK_CH3_555'
  const sCh3b = 'HOOK_CK_CH3_666'
  const sTok = 'HOOK_CK_OPAQUE_777'
  const sAdv = 'HOOK_CK_ADV_888'
  const allSecrets = [sLeaf1, sLeaf2, sCh2a, sCh2b, sCh3a, sCh3b, sTok, sAdv]

  await run(
    'UserPromptSubmit',
    {
      prompt: [
        'Inspect these cookies and config:',
        `Cookie: sid=${sCh3a};`,
        `  csrftoken=${sCh3b}`,
        `Set-Cookie: ${sTok}`,
        'Host: user.example',
        'interface Req { cookie: Cookie }',
        'session:',
        '  cookie:',
        '    secure: true',
        '  rolling: true',
      ].join('\n'),
    },
    'p02-side',
  )
  await run(
    'PostToolUse',
    {
      tool_name: 'HttpFetch',
      tool_use_id: 'call-p02-cookie',
      tool_input: {
        headers: {
          Cookie: `sid=${sLeaf1}`,
          'x-cookie': sLeaf2,
          Set_Cookie: `raw=${sLeaf2}`,
        },
        cookie_banner: true,
        setCookie: 'keep-camel-method',
      },
      tool_response: [
        `{"cookie": "sid=${sCh2a}", "Set-Cookie": ["a=${sCh2a}", "b=${sCh2b}"], "keep": "ok"}`,
        `curl -H "Cookie: sid=${sCh3a}; csrftoken=${sCh3b}" https://curl.example`,
        JSON.stringify({ raw: `Host: json.example\nSet-Cookie: ${sCh3a};\n\tPath=/; HttpOnly\nAccept: */*` }),
        'headers.cookie = readCookie(req);',
      ].join('\n'),
    },
    'p02-side',
  )

  const sidecarDisk = readFileSync(store.log('p02-side'), 'utf8')
  for (const sec of [sLeaf1, sLeaf2, sCh2a, sCh2b, sCh3a, sCh3b, sTok]) {
    assert.equal(sidecarDisk.includes(sec), false, `sidecar disk leaked ${sec}`)
  }
  for (const keep of [
    'Host: user.example',
    'interface Req { cookie: Cookie }',
    'rolling: true',
    'cookie_banner',
    'keep-camel-method',
    'https://curl.example',
    'Accept: */*',
    'headers.cookie = readCookie(req);',
  ]) {
    assert.ok(sidecarDisk.includes(keep), `sidecar disk lost ${keep}`)
  }

  let captured = ''
  const longAdvice =
    Array.from({ length: 320 }, (_, i) => `word${i}`).join(' ') +
    `\nSet-Cookie: sid=${sAdv};\n  Path=/; HttpOnly\nHost: advice.example`
  engine.send = async (_p, _m, _e, _k, prompt) => {
    captured = prompt.blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
    return { text: longAdvice, usage: { input: 1, output: 1, cached: 0 }, usageReported: true }
  }
  const res = await consult(engine, 'p02-side', 'tool')
  assert.equal(res.outcome, 'advice')
  const entry = store.history('p02-side')[0]!
  assert.equal(entry.hasOriginal, true)
  const original = store.original('p02-side', entry.seq)
  for (const sec of allSecrets) {
    assert.equal(captured.includes(sec), false, `consult prompt leaked ${sec}`)
    assert.equal(res.text.includes(sec), false, `advice leaked ${sec}`)
    assert.equal(original.includes(sec), false, `audit original leaked ${sec}`)
  }
  assert.ok(captured.includes('Host: user.example'))
  assert.ok(captured.includes('https://curl.example'))
  assert.ok(captured.includes('headers.cookie = readCookie(req);'))
  assert.ok(original.includes('Host: advice.example'))

  // Off mode still records redacted sidecar across Channel 1 and Channel 3 without leaking cookies.
  select(store, 'p02-off', { mode: 'off' })
  await run(
    'PostToolUse',
    {
      tool_name: 'HttpFetch',
      tool_use_id: 'call-p02-off',
      tool_input: { headers: { 'Set-Cookie': [`sid=${sLeaf1}; Path=/`] }, cookieConsent: false },
      tool_response: `Cookie: sid=${sCh3a};\n  csrftoken=${sCh3b}\nHost: off.example`,
    },
    'p02-off',
  )
  const offSidecar = readFileSync(store.log('p02-off'), 'utf8')
  assert.equal(offSidecar.includes(sLeaf1), false, 'off-mode sidecar leaked Channel 1 Set-Cookie')
  assert.equal(offSidecar.includes(sCh3a), false, 'off-mode sidecar leaked Channel 3 Cookie line 1')
  assert.equal(offSidecar.includes(sCh3b), false, 'off-mode sidecar leaked Channel 3 folded continuation')
  assert.ok(offSidecar.includes('Host: off.example'))
  assert.ok(offSidecar.includes('cookieConsent'))
})

test('Step 2: sidecar disk write, consult outbound prompt, audit original, and off mode redact vendor prefixes, generic suffixes, and curl -v cookies without losing benign fields', async (t) => {
  const { store, engine, run } = setup(t, 'tool')
  const sStripe = ['sk', 'live', '51SidecarStripeKey987654321'].join('_')
  const sHf = ['hf', 'AbCdEfGhIjKlMnOpQrStUvWxYz987654'].join('_')
  const sJwt = 'SIDECAR_JWT_SECRET_VAL_111'
  const sApp = 'SIDECAR_APP_TOKEN_VAL_222'
  const sKey = 'SIDECAR_OPENAI_KEY_VAL_333'
  const sCurlReq = 'SIDECAR_CURLV_REQ_444'
  const sCurlRes = 'SIDECAR_CURLV_RES_555'
  const allSecrets = [sStripe, sHf, sJwt, sApp, sKey, sCurlReq, sCurlRes]

  await run('UserPromptSubmit', { prompt: 'Inspect .env and curl -v trace' }, 's2-side')
  await run(
    'PostToolUse',
    {
      tool_name: 'Read',
      tool_use_id: 'call-s2-env',
      tool_input: {
        path: '.env',
        JWT_SECRET: sJwt,
        sort_key: 'asc',
        next_token: 'page-2',
        max_tokens: 4096,
      },
      tool_response: [
        `STRIPE=${sStripe}`,
        `HF=${sHf}`,
        `JWT_SECRET=${sJwt}`,
        `APP_TOKEN=${sApp}`,
        `OPENAI_KEY=${sKey}`,
        'PUBLIC_KEY=ssh-ed25519-kept',
        'NEXT_TOKEN=cursor_kept',
        'MAX_TOKENS=4096',
      ].join('\n'),
    },
    's2-side',
  )
  await run(
    'PostToolUse',
    {
      tool_name: 'Bash',
      tool_use_id: 'call-s2-curl',
      tool_input: { command: 'curl -v https://api.example' },
      tool_response: [
        '> Host: curlv.example',
        `> Cookie: sid=${sCurlReq}; csrftoken=${sCurlReq}`,
        '< HTTP/2 200',
        `< Set-Cookie: session=${sCurlRes}; Path=/; HttpOnly`,
        '< content-type: application/json',
      ].join('\n'),
    },
    's2-side',
  )

  const sidecarDisk = readFileSync(store.log('s2-side'), 'utf8')
  for (const sec of allSecrets) {
    assert.equal(sidecarDisk.includes(sec), false, `sidecar disk leaked ${sec}`)
  }
  for (const keep of [
    'sort_key',
    'PUBLIC_KEY=ssh-ed25519-kept',
    'NEXT_TOKEN=cursor_kept',
    'MAX_TOKENS=4096',
    '> Host: curlv.example',
    '< content-type: application/json',
  ]) {
    assert.ok(sidecarDisk.includes(keep), `sidecar disk lost ${keep}`)
  }

  let captured = ''
  const longAdvice =
    Array.from({ length: 320 }, (_, i) => `word${i}`).join(' ') +
    `\n> Cookie: sid=${sCurlReq}\nAdvice keeps PUBLIC_KEY=ssh-ed25519-kept.`
  engine.send = async (_p, _m, _e, _k, prompt) => {
    captured = prompt.blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
    return {
      text: longAdvice,
      usage: { input: 1, output: 1, cached: 0 },
      usageReported: true,
    }
  }
  const res = await consult(engine, 's2-side', 'tool')
  assert.equal(res.outcome, 'advice')
  const entry = store.history('s2-side')[0]!
  assert.equal(entry.hasOriginal, true)
  const original = store.original('s2-side', entry.seq)
  for (const sec of allSecrets) {
    assert.equal(captured.includes(sec), false, `consult prompt leaked ${sec}`)
    assert.equal(res.text.includes(sec), false, `advice leaked ${sec}`)
    assert.equal(original.includes(sec), false, `audit original leaked ${sec}`)
  }
  assert.ok(captured.includes('PUBLIC_KEY=ssh-ed25519-kept'))
  assert.ok(captured.includes('NEXT_TOKEN=cursor_kept'))
  assert.ok(captured.includes('> Host: curlv.example'))
  assert.ok(original.includes('PUBLIC_KEY=ssh-ed25519-kept'))

  // Off mode records redacted sidecar too.
  select(store, 's2-off', { mode: 'off' })
  await run(
    'PostToolUse',
    {
      tool_name: 'Bash',
      tool_use_id: 'call-s2-off',
      tool_input: { APP_TOKEN: sApp, public_key: 'pub-off' },
      tool_response: `> Cookie: sid=${sCurlReq}\n< Set-Cookie: session=${sCurlRes}; HttpOnly\nSTRIPE=${sStripe}\nHost: off.example`,
    },
    's2-off',
  )
  const offDisk = readFileSync(store.log('s2-off'), 'utf8')
  for (const sec of [sApp, sCurlReq, sCurlRes, sStripe]) {
    assert.equal(offDisk.includes(sec), false, `off-mode sidecar leaked ${sec}`)
  }
  assert.ok(offDisk.includes('pub-off'))
  assert.ok(offDisk.includes('Host: off.example'))
})
