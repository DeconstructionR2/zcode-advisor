import assert from 'node:assert/strict'
import { once } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { Worker } from 'node:worker_threads'
import { artifactLoader } from '../src/core/artifact-loader.ts'
import { redactCredentials, redactMediaDataUrls } from '../src/core/redact.ts'
import { CompactionReader, probe, readTranscript } from '../src/core/transcript-reader.ts'
import type { Hook } from '../src/core/types.ts'

const session = 'ses_Test'
const visible = { providerVisibility: 'visible', transcriptVisibility: 'visible' }
const user = { role: 'user', semantics: { ...visible, origin: 'real_user', kind: 'user_prompt' } }
const assistant = {
  role: 'assistant',
  semantics: { ...visible, origin: 'agent_runtime', kind: 'assistant_response' },
}
const hook = (hook_event_name: string, fields: Record<string, unknown> = {}): Hook => ({
  hook_event_name,
  session_id: session,
  ...fields,
})
const tool = { tool_use_id: 'call-1', tool_name: 'Read', tool_input: { file_path: 'fixture' } }
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const url = `data:image/png;base64,${png}`
const ref = `zcode-artifact://${session}/tool-result-c80fbb23-7c40-4f93-a794-503707154b76`
const filename = `attachment-1-${ref.split('/').at(-1)}.txt`

function paths(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'advisor # % 测试 '))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const dir = join(home, 'cli', 'db')
  const artifacts = join(home, 'cli', 'artifacts', session)
  mkdirSync(dir, { recursive: true })
  mkdirSync(artifacts, { recursive: true })
  return { home, artifacts, path: join(dir, 'db.sqlite'), sidecar: join(home, 'hooks.jsonl') }
}

function fixture(t: TestContext) {
  // node:test runs teardown hooks in registration order. Release the Windows file lock first.
  let db: DatabaseSync
  t.after(() => db?.close())
  const files = paths(t)
  db = new DatabaseSync(files.path)
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE session(id TEXT PRIMARY KEY);
    CREATE TABLE session_entry(id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES session(id),
      type TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES session(id),
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL, sequence INTEGER);
    CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT NOT NULL REFERENCES message(id), session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL, sequence INTEGER);
    CREATE INDEX message_session_sequence_idx ON message(session_id, sequence, time_created, id);
    CREATE INDEX part_session_message_sequence_idx ON part(session_id, message_id, sequence);
    CREATE INDEX session_entry_session_type_idx ON session_entry(session_id, type);`)
  db.prepare('INSERT INTO session VALUES (?), (?)').run(session, 'other')
  let serial = 0
  function entry(type: string, data: unknown, owner = session) {
    db.prepare('INSERT INTO session_entry VALUES (?,?,?,?,?,?)').run(
      `e${++serial}`,
      owner,
      type,
      serial,
      serial,
      JSON.stringify(data),
    )
  }
  function message(id: string, seq: number | null, data: unknown, owner = session) {
    db.prepare('INSERT INTO message VALUES (?,?,100,100,?,?)').run(id, owner, JSON.stringify(data), seq)
  }
  function part(id: string, seq: number, data: unknown, owner = session) {
    db.prepare('INSERT INTO part VALUES (?,?,?,100,100,?,?)').run(
      `p${++serial}`,
      id,
      owner,
      JSON.stringify(data),
      seq,
    )
  }
  return {
    ...files,
    db,
    entry,
    message,
    part,
    read: (live?: Hook) => readTranscript(files.home, session, files.sidecar, live),
  }
}

test('WAL: committed snapshot, upstream selection, provider visibility and block order', (t) => {
  const f = fixture(t)
  f.entry('runtime/prompt_snapshot', { system: ['old'] })
  f.entry('runtime/prompt_snapshot', {
    model: { providerId: 'p', modelId: 'm' },
    system: [
      { role: 'system', content: 'one' },
      { role: 'system', content: [{ type: 'text', text: 'two' }] },
      'three',
    ],
  })
  f.entry('runtime/model_selection', {
    providerId: 'legacy',
    modelId: 'old',
    modelSelection: {
      providerId: 'p',
      modelId: 'm',
      options: { reasoningLevel: 'xhigh' },
    },
  })
  f.entry('runtime/prompt_snapshot', { system: ['other'] }, 'other')
  f.message('a', 3, { ...assistant, providerId: 'historical', modelId: 'm' })
  f.message('h', 1, { ...assistant, semantics: { providerVisibility: 'hidden' } })
  f.message('r', 2, {
    role: 'user',
    semantics: {
      ...visible,
      origin: 'agent_runtime',
      kind: 'system_reminder',
      transcriptVisibility: 'hidden',
    },
  })
  f.message('u', 0, { ...user, tools: { AskUserQuestion: true } })
  f.message('x', 0, user, 'other')
  f.part('x', 0, { type: 'text', text: 'different session' }, 'other')
  f.part('u', 0, { type: 'text', text: 'wrong owner' }, 'other')
  f.part('u', 1, { type: 'text', text: 'ignored', ignored: true })
  f.part('u', 2, { type: 'text', text: 'prompt' })
  f.part('h', 0, { type: 'text', text: 'timeline' })
  f.part('r', 0, { type: 'text', text: 'reminder', synthetic: true })
  f.part('a', 0, {
    type: 'tool',
    blockIndex: 2,
    tool: 'Read',
    callID: 'call-1',
    state: { status: 'running', input: {} },
  })
  f.part('a', 1, {
    type: 'tool',
    blockIndex: 2,
    tool: 'Read',
    callID: 'call-1',
    state: { status: 'completed', input: { x: 1 }, output: 'ok' },
  })
  f.part('a', 2, {
    type: 'tool',
    blockIndex: 3,
    tool: 'Edit',
    callID: 'call-2',
    state: { status: 'error', input: {}, error: 'failed' },
  })
  f.part('a', 4, { type: 'text', blockIndex: 1, text: 'answer' })
  f.part('a', 3, { type: 'reasoning', blockIndex: 0, text: 'reason' })
  f.db.exec('BEGIN IMMEDIATE')
  f.message('pending', 4, user)
  f.part('pending', 0, { type: 'text', text: 'not committed' })
  const wal = statSync(`${f.path}-wal`).size
  assert.ok(wal > 0)
  const data = f.read(hook('PostToolUse', { ...tool, tool_response: 'duplicate' }))
  assert.equal(data.source, 'sqlite')
  assert.deepEqual(data.main, { provider: 'p', model: 'm', effort: 'xhigh' })
  assert.deepEqual(data.system, ['one', 'two', 'three'])
  assert.equal(data.askUser, true)
  assert.deepEqual(
    data.messages.map((m) => m.role),
    ['user', 'user', 'assistant', 'tool'],
  )
  assert.deepEqual(data.messages[0]!.blocks, [{ type: 'text', text: 'prompt' }])
  assert.equal(data.messages[1]!.synthetic, true)
  assert.deepEqual(
    data.messages[2]!.blocks.map((b) => b.type),
    ['reasoning', 'text', 'call', 'call'],
  )
  assert.deepEqual(data.messages[3]!.blocks, [
    { type: 'result', name: 'Read', callID: 'call-1', output: 'ok' },
    { type: 'result', name: 'Edit', callID: 'call-2', output: 'failed', error: true },
  ])
  assert.deepEqual(probe(f.home, session), { first: 'u', count: 4, marker: '' })
  assert.equal(statSync(`${f.path}-wal`).size, wal)
  f.db.exec('COMMIT')
  assert.equal(f.read().messages.at(-1)?.id, 'pending')
})

test('probe distinguishes summary, failed timeline and truncation without parsing tool data', (t) => {
  const f = fixture(t)
  assert.equal(probe(f.home, session), undefined)
  f.message('first', 0, user)
  f.message('failed', 1, {
    ...assistant,
    semantics: { kind: 'timeline_event', providerVisibility: 'hidden' },
  })
  f.part('failed', 0, { type: 'compaction', timelineStatus: 'failed' })
  assert.equal(probe(f.home, session)?.marker, '')
  f.message('summary', 2, {
    ...user,
    semantics: { ...visible, kind: 'compact_summary' },
    summary: { title: 'Compact summary' },
  })
  f.part('summary', 0, { type: 'text', text: 'summary', synthetic: true })
  f.part('summary', 1, { type: 'compaction', compactBoundary: { boundaryId: 'boundary' } })
  assert.equal(f.read().messages[0]?.synthetic, true)
  f.message('last', 3, assistant)
  f.part('last', 0, { type: 'tool' })
  f.db.exec(`UPDATE part SET data='{' WHERE message_id='last'`)
  assert.deepEqual(probe(f.home, session), { first: 'first', count: 4, marker: 'summary' })
  f.db.exec(`DELETE FROM message WHERE id='first'`)
  f.message('second', 4, { ...assistant, summary: true })
  assert.deepEqual(probe(f.home, session), { first: 'failed', count: 4, marker: 'second' })
  f.message('legacy', 5, { role: 'user' })
  f.part('legacy', 0, { type: 'compaction', auto: true })
  assert.equal(probe(f.home, session)?.marker, 'legacy')
})

test('live hooks fill pending calls, handle failures and deduplicate Stop against current response', (t) => {
  const f = fixture(t)
  f.message('u', 0, {
    ...user,
    modelSelection: { providerId: 'p', modelId: 'm', options: { reasoningLevel: 'high' } },
  })
  f.part('u', 0, { type: 'text', text: 'prompt' })
  f.message('a', 1, { ...assistant, providerId: 'p', modelId: 'm' })
  f.part('a', 0, { type: 'tool', callID: 'call-1', tool: 'Read', state: { status: 'running', input: {} } })
  const data = f.read(hook('PostToolUse', { ...tool, tool_response: { status: 'ok' } }))
  assert.deepEqual(data.main, { provider: 'p', model: 'm', effort: 'high' })
  assert.deepEqual(
    data.messages.flatMap((m) => m.blocks.map((b) => b.type)),
    ['text', 'call', 'result'],
  )
  assert.deepEqual(data.messages.at(-1)?.blocks[0], {
    type: 'result',
    name: 'Read',
    callID: 'call-1',
    output: '{"status":"ok"}',
  })
  const failure = f.read(hook('PostToolUseFailure', { ...tool, error: 'unreadable' }))
  assert.deepEqual(failure.messages.at(-1)?.blocks[0], {
    type: 'result',
    name: 'Read',
    callID: 'call-1',
    output: 'unreadable',
    error: true,
  })
  assert.equal(
    f.read(hook('Stop', { session_id: 'other', last_assistant_message: 'other' })).messages.length,
    2,
  )
  const stop = hook('Stop', { last_assistant_message: 'final answer' })
  assert.equal(f.read(stop).messages.length, 3)
  f.message('final', 2, { ...assistant, providerId: 'p2', modelId: 'm2', reasoningLevel: 'low' })
  f.part('final', 0, { type: 'text', text: 'final ' })
  assert.deepEqual(f.read(stop).messages.at(-1)?.blocks, [{ type: 'text', text: 'final answer' }])
  f.part('final', 1, { type: 'text', text: 'answer' })
  assert.equal(f.read(stop).messages.length, 3)
  assert.deepEqual(f.read().main, { provider: 'p2', model: 'm2', effort: 'low' })
})

test('bounded projections: text previews, reasoning, tool IO and both durable and inline media', (t) => {
  const f = fixture(t)
  const large = 'a'.repeat(100_000)
  writeFileSync(join(f.artifacts, filename), url)
  f.message('u', 0, user)
  f.part('u', 1, { type: 'file', mime: 'image/png', url: ref })
  f.part('u', 0, { type: 'file', mime: 'text/plain', metadata: { preview: { text: large } } })
  f.message('a', 1, assistant)
  f.part('a', 0, { type: 'reasoning', text: large })
  f.part('a', 1, {
    type: 'tool',
    tool: 'Read',
    callID: 'c',
    state: {
      status: 'completed',
      input: { text: large },
      output: large,
      attachments: [
        { type: 'file', mime: 'image/*', url },
        { type: 'file', mime: 'image/png', metadata: { artifactUri: ref } },
      ],
    },
  })
  const blocks = f.read().messages.flatMap((m) => m.blocks)
  assert.deepEqual(
    blocks.map((b) => b.type),
    ['text', 'image', 'reasoning', 'call', 'result', 'image', 'image'],
  )
  for (const b of blocks) {
    if (b.type === 'image') assert.ok(b.data === png && b.mime === 'image/png')
    else if (b.type === 'call') assert.equal((b.input as { text: string }).text, large)
    else {
      const text = b.type === 'result' ? b.output : b.text
      assert.equal(text, large)
    }
  }
})

test('live hooks and sidecar replay preserve screenshots without mangling JSON url fields', (t) => {
  const f = paths(t)
  writeFileSync(join(f.artifacts, filename), url)
  const events = [
    hook('UserPromptSubmit', { prompt: 'Check the screenshot and URL.' }),
    hook('PostToolUse', {
      tool_use_id: 'call-json',
      tool_name: 'WebFetch',
      tool_input: { url: 'https://example.org/docs' },
      tool_response: { url: 'https://example.org/docs', title: 'Keep this title' },
    }),
    hook('PostToolUse', {
      tool_use_id: 'call-mcp-img',
      tool_name: 'Browser',
      tool_input: {},
      tool_response: {
        content: [
          { type: 'text', text: 'Captured page' },
          { type: 'image', mimeType: 'image/png', data: png },
        ],
      },
    }),
    hook('PostToolUse', {
      tool_use_id: 'call-artifact-text',
      tool_name: 'Browser',
      tool_input: {},
      tool_response: `MCP image content saved instead of being inlined: image/png, 68 bytes\nArtifact: ${filename}\nArtifact URI: ${ref}`,
    }),
  ]
  writeFileSync(f.sidecar, events.map((e) => JSON.stringify(e)).join('\n') + '\n')
  const live = hook('PostToolUse', {
    tool_use_id: 'call-live-img',
    tool_name: 'Screenshot',
    tool_input: {},
    tool_response: { isImage: true, stdout: url },
  })
  const data = readTranscript(f.home, session, f.sidecar, live)
  assert.equal(data.source, 'sidecar')
  const blocks = data.messages.flatMap((m) => m.blocks)
  const jsonResult = blocks.find((b) => b.type === 'result' && b.callID === 'call-json')
  assert.ok(jsonResult && jsonResult.type === 'result')
  assert.match(jsonResult.output, /Keep this title/)
  const images = blocks.filter((b) => b.type === 'image')
  assert.equal(images.length, 3)
  assert.ok(images.every((img) => img.type === 'image' && img.mime === 'image/png' && img.data === png))
})

test('artifact store rejects foreign sessions, escapes, oversized files and non-images', (t) => {
  const f = paths(t)
  const file = join(f.artifacts, filename)
  writeFileSync(file, Buffer.from(png, 'base64'))
  const load = artifactLoader(f.home, session)
  assert.equal(load('image/png', ref)?.type, 'image')
  for (const value of [
    ref.replace(session, 'other'),
    ref.replace(session, '%2e%2e'),
    `${ref}%2f..`,
    `${ref}?x`,
    `file://${file}`,
    file,
    'data:image/png;base64,YQ==',
    'https://example.invalid/image.png',
  ]) {
    assert.equal(load('image/png', value), undefined)
  }
  assert.equal(load('image/gif', ref), undefined)
  truncateSync(file, 8 * 1024 * 1024)
  assert.equal(load('image/png', ref), undefined)
  const other = join(f.home, 'elsewhere')
  mkdirSync(other)
  writeFileSync(join(other, filename), url)
  const link = join(f.home, 'cli', 'artifacts', 'linked')
  symlinkSync(other, link, 'junction')
  assert.equal(artifactLoader(f.home, 'linked')('image/png', ref.replace(session, 'linked')), undefined)
  const budget = artifactLoader(f.home, session)
  for (let i = 0; i < 12; i++) assert.equal(budget('image/png', url)?.type, 'image')
  assert.equal(budget('image/png', url), undefined)
})

test('missing database: session-scoped JSONL replay, partial writes, live deduplication, no creation', (t) => {
  const f = paths(t)
  const post = hook('PostToolUse', { ...tool, tool_response: 'ok' })
  const events = [
    hook('SessionStart', { model: 'provider/group/model' }),
    hook('UserPromptSubmit', { prompt: 'task' }),
    hook('UserPromptSubmit', { session_id: 'other', prompt: 'other' }),
    hook('PreToolUse', tool),
    post,
    post,
    hook('PostToolUseFailure', { ...tool, tool_use_id: 'call-2', error: 'missing' }),
    hook('Stop', { last_assistant_message: 'done' }),
  ]
  writeFileSync(f.sidecar, events.map((h) => JSON.stringify(h)).join('\r\n{malformed}\r\n') + '\n{')
  const data = readTranscript(f.home, session, f.sidecar, events.at(-1))
  assert.equal(data.source, 'sidecar')
  assert.deepEqual(data.main, { provider: 'provider', model: 'group/model' })
  assert.deepEqual(
    data.messages.flatMap((m) => m.blocks.map((b) => b.type)),
    ['text', 'call', 'result', 'call', 'result', 'text'],
  )
  assert.equal(probe(f.home, session), undefined)
  assert.equal(existsSync(f.path), false)
})

test('only explicit provider visibility passes; missing JSON fields trigger fallback', (t) => {
  const f = fixture(t)
  writeFileSync(f.sidecar, JSON.stringify(hook('UserPromptSubmit', { prompt: 'fallback' })))
  f.message('legacy', 0, { role: 'user', tools: { AskUserQuestion: true } })
  f.part('legacy', 0, { type: 'text', text: 'not visible' })
  assert.equal(f.read().source, 'sidecar')
  f.message('valid', 1, user)
  f.part('valid', 0, { type: 'text', text: 'visible' })
  const data = f.read()
  assert.equal(data.source, 'sqlite')
  assert.equal(data.askUser, false)
  assert.deepEqual(
    data.messages.map((m) => m.id),
    ['valid'],
  )
  f.part('valid', 1, { type: 'text', renamed: 'content' })
  assert.equal(f.read().source, 'sidecar')
  f.db.exec(`UPDATE part SET data='{}' WHERE message_id='valid'`)
  assert.equal(f.read().source, 'sidecar')
})

test('schema drift falls back without mixing SQLite and JSONL history', (t) => {
  const f = fixture(t)
  f.message('u', 0, user)
  f.part('u', 0, { type: 'text', text: 'stored' })
  writeFileSync(f.sidecar, JSON.stringify(hook('UserPromptSubmit', { prompt: 'fallback' })))
  assert.equal(f.read().source, 'sqlite')
  assert.equal(f.read().messages.length, 1)
  f.entry('runtime/model_selection', { modelSelection: { providerId: 'p', modelId: 'pinned' } })
  f.db.exec('ALTER TABLE part RENAME COLUMN data TO payload')
  assert.deepEqual(f.read().main, { provider: 'p', model: 'pinned' })
  const data = f.read(hook('PostToolUse', { ...tool, tool_response: 'ok' }))
  assert.equal(data.source, 'sidecar')
  assert.deepEqual(
    data.messages.map((m) => m.role),
    ['user', 'assistant', 'tool'],
  )
})

test('ordinary JSON with media-like keys or type=file is preserved while real media JSON still extracts images', (t) => {
  const dataUrlJson = '{"app":"demo","dataUrl":"https://api.example.com/v1/data","criticalBug":true}'
  const fileJson = '{"type":"file","path":"src/a.ts","summary":"keep"}'
  const fileContentJson = '{"type":"file","path":"src/a.ts","content":"hello"}'
  const base64FlagJson = '{"base64":false,"count":3}'
  const mcpImageJson = JSON.stringify({ type: 'mcp-image-artifact', dataUrl: url })
  const artifactJson = JSON.stringify({ type: 'file', mime: 'image/png', artifactUri: ref })

  // SQLite path
  const f = fixture(t)
  writeFileSync(join(f.artifacts, filename), url)
  f.message('u', 0, user)
  f.part('u', 0, { type: 'text', text: 'inspect JSON outputs' })
  f.message('a', 1, assistant)
  const outputs: [string, string][] = [
    ['call-dataurl', dataUrlJson],
    ['call-file', fileJson],
    ['call-file-content', fileContentJson],
    ['call-flag', base64FlagJson],
    ['call-mcp-image', mcpImageJson],
    ['call-artifact-json', artifactJson],
  ]
  outputs.forEach(([callID, output], i) => {
    f.part('a', i, {
      type: 'tool',
      tool: 'Read',
      callID,
      state: { status: 'completed', input: {}, output },
    })
  })
  const sqlite = f.read()
  assert.equal(sqlite.source, 'sqlite')
  const sqliteBlocks = sqlite.messages.flatMap((m) => m.blocks)
  const findResult = (blocks: typeof sqliteBlocks, callID: string) => {
    const block = blocks.find((b) => b.type === 'result' && b.callID === callID)
    assert.ok(block && block.type === 'result', `missing result block for ${callID}`)
    return block.output
  }
  for (const [callID, expected] of [
    ['call-dataurl', dataUrlJson],
    ['call-file', fileJson],
    ['call-file-content', fileContentJson],
    ['call-flag', base64FlagJson],
  ] as const) {
    const out = findResult(sqliteBlocks, callID)
    assert.doesNotMatch(out, /\[Attachment omitted\]|\[media omitted\]/)
    assert.deepEqual(JSON.parse(out), JSON.parse(expected))
  }
  assert.equal(
    sqliteBlocks.some((b) => b.type === 'text' && b.text.includes('[Attachment omitted]')),
    false,
  )
  const sqliteImages = sqliteBlocks.filter((b) => b.type === 'image')
  assert.equal(sqliteImages.length, 2)
  assert.ok(sqliteImages.every((img) => img.type === 'image' && img.mime === 'image/png' && img.data === png))

  // Sidecar / Hook path (both JSON string and structured object payloads)
  const s = paths(t)
  writeFileSync(join(s.artifacts, filename), url)
  const events = [
    hook('UserPromptSubmit', { prompt: 'inspect hook payloads' }),
    hook('PostToolUse', { tool_use_id: 'h-dataurl-str', tool_name: 'Read', tool_input: {}, tool_response: dataUrlJson }),
    hook('PostToolUse', {
      tool_use_id: 'h-dataurl-obj',
      tool_name: 'Read',
      tool_input: {},
      tool_response: JSON.parse(dataUrlJson),
    }),
    hook('PostToolUse', { tool_use_id: 'h-file-str', tool_name: 'Read', tool_input: {}, tool_response: fileJson }),
    hook('PostToolUse', {
      tool_use_id: 'h-file-obj',
      tool_name: 'Read',
      tool_input: {},
      tool_response: JSON.parse(fileJson),
    }),
    hook('PostToolUse', { tool_use_id: 'h-flag-str', tool_name: 'Read', tool_input: {}, tool_response: base64FlagJson }),
    hook('PostToolUse', {
      tool_use_id: 'h-flag-obj',
      tool_name: 'Read',
      tool_input: {},
      tool_response: JSON.parse(base64FlagJson),
    }),
    hook('PostToolUse', { tool_use_id: 'h-mcp-img', tool_name: 'MCP', tool_input: {}, tool_response: mcpImageJson }),
  ]
  writeFileSync(s.sidecar, events.map((e) => JSON.stringify(e)).join('\n') + '\n')
  const sidecar = readTranscript(
    s.home,
    session,
    s.sidecar,
    hook('PostToolUse', { tool_use_id: 'h-artifact-live', tool_name: 'MCP', tool_input: {}, tool_response: artifactJson }),
  )
  assert.equal(sidecar.source, 'sidecar')
  const sidecarBlocks = sidecar.messages.flatMap((m) => m.blocks)
  for (const [callID, expected] of [
    ['h-dataurl-str', dataUrlJson],
    ['h-dataurl-obj', dataUrlJson],
    ['h-file-str', fileJson],
    ['h-file-obj', fileJson],
    ['h-flag-str', base64FlagJson],
    ['h-flag-obj', base64FlagJson],
  ] as const) {
    const out = findResult(sidecarBlocks, callID)
    assert.doesNotMatch(out, /\[Attachment omitted\]|\[media omitted\]/)
    assert.deepEqual(JSON.parse(out), JSON.parse(expected))
  }
  assert.equal(
    sidecarBlocks.some((b) => b.type === 'text' && b.text.includes('[Attachment omitted]')),
    false,
  )
  const sidecarImages = sidecarBlocks.filter((b) => b.type === 'image')
  assert.equal(sidecarImages.length, 2)
  assert.ok(sidecarImages.every((img) => img.type === 'image' && img.mime === 'image/png' && img.data === png))
})

test('host tool envelopes keep their content and images: Read/Write content, PDF pages, WebFetch raw-page artifact', (t) => {
  const f = fixture(t)
  f.message('u', 0, user)
  f.part('u', 0, { type: 'text', text: 'review these results' })
  f.message('a', 1, assistant)
  const article = '# Page\n\nThe article body that the advisor must still see.'
  const fetched = {
    url: 'https://example.org/a',
    finalUrl: 'https://example.org/a',
    status: 200,
    contentType: 'text/markdown',
    result: article,
    artifactUri: ref,
    artifactPath: `C:\\data\\${filename}`,
    truncated: true,
  }
  const outputs: [string, string, string][] = [
    // ZCode Read of a PDF: { type: "parts", pages: [{ type: "image", base64, mimeType }] } yields page images.
    [
      'call-pdf',
      'Read',
      JSON.stringify({
        type: 'parts',
        filePath: 'C:\\repo\\c.pdf',
        numParts: 2,
        pages: [
          { type: 'image', pageNumber: 1, base64: png, mimeType: 'image/png' },
          { type: 'image', pageNumber: 2, base64: png, mimeType: 'image/png' },
        ],
      }),
    ],
    // ZCode WebFetch of a large page links the stored raw page next to its own text.
    ['call-fetch', 'WebFetch', JSON.stringify(fetched)],
    // A bare artifact reference is still an attachment slot.
    ['call-slot', 'MCP', JSON.stringify({ type: 'file', mime: 'image/png', metadata: { artifactUri: ref } })],
  ]
  outputs.forEach(([callID, name, output], i) => {
    f.part('a', i, { type: 'tool', tool: name, callID, state: { status: 'completed', input: {}, output } })
  })
  const result = (callID: string) => {
    const block = f.read().messages.flatMap((m) => m.blocks).find((b) => b.type === 'result' && b.callID === callID)
    assert.ok(block && block.type === 'result', `missing result for ${callID}`)
    return block.output
  }
  assert.equal(result('call-fetch'), JSON.stringify(fetched))
  // Hook stdin carries tool output as objects. ZCode Read is { type: "text",
  // filePath, content, ... } and Write is { type: "create" | "update", ... }:
  // both keep projecting their content, as does the WebFetch envelope.
  const live = (callID: string, name: string, response: unknown) => {
    const block = f.read(hook('PostToolUse', { tool_use_id: callID, tool_name: name, tool_input: {}, tool_response: response }))
      .messages.flatMap((m) => m.blocks)
      .find((b) => b.type === 'result' && b.callID === callID)
    assert.ok(block && block.type === 'result', `missing live result for ${callID}`)
    return block.output
  }
  assert.equal(live('live-read', 'Read', { type: 'text', filePath: 'C:\\repo\\a.ts', content: article, numLines: 3 }), article)
  assert.equal(
    live('live-write', 'Write', { type: 'create', filePath: 'C:\\repo\\b.ts', content: article, structuredPatch: [] }),
    article,
  )
  assert.equal(live('live-fetch', 'WebFetch', fetched), article)

  writeFileSync(join(f.artifacts, filename), url)
  const blocks = f.read().messages.flatMap((m) => m.blocks)
  const images = blocks.filter((b) => b.type === 'image')
  assert.equal(images.length, 3)
  assert.ok(images.every((img) => img.type === 'image' && img.mime === 'image/png' && img.data === png))
  assert.equal(blocks.some((b) => b.type === 'text' && b.text === '[Attachment omitted]'), false)
})

test('a declared image type with an external link is ordinary JSON; only an inline or data: payload attaches', (t) => {
  const f = fixture(t)
  const linked =
    '{"type":"image","mimeType":"image/png","url":"https://cdn.example.com/hero.png","alt":"Company Logo"}'
  const outputs: [string, string][] = [
    ['call-link', linked],
    // A data: URL that is not an image is still an inline payload, not a link.
    ['call-opaque', JSON.stringify({ type: 'image', mime: 'image/png', dataUrl: 'data:application/octet-stream;base64,AAAA' })],
    ['call-inline', JSON.stringify({ type: 'image', base64: png, mimeType: 'image/png' })],
  ]
  f.message('u', 0, user)
  f.part('u', 0, { type: 'text', text: 'review these' })
  f.message('a', 1, assistant)
  outputs.forEach(([callID, output], i) => {
    f.part('a', i, { type: 'tool', tool: 'Read', callID, state: { status: 'completed', input: {}, output } })
  })
  const blocks = () => f.read().messages.flatMap((m) => m.blocks)
  const result = (callID: string) => {
    const block = blocks().find((b) => b.type === 'result' && b.callID === callID)
    assert.ok(block && block.type === 'result', callID)
    return block.output
  }
  // The external link is ordinary data: kept whole, as a JSON string and as an object.
  assert.equal(result('call-link'), linked)
  const live = f.read(hook('PostToolUse', { tool_use_id: 'live-link', tool_name: 'Read', tool_input: {}, tool_response: JSON.parse(linked) }))
  const object = live.messages.flatMap((m) => m.blocks).find((b) => b.type === 'result' && b.callID === 'live-link')
  assert.ok(object && object.type === 'result')
  assert.match(object.output, /https:\/\/cdn\.example\.com\/hero\.png/)
  assert.match(object.output, /Company Logo/)
  // Only the two inline payloads are attachments: one decodes, one cannot.
  const all = blocks()
  assert.equal(all.filter((b) => b.type === 'image').length, 1)
  assert.deepEqual(all.filter((b) => b.type === 'text' && b.text === '[Attachment omitted]').length, 1)
})

test('credential redaction covers Basic/Digest, quoted multi-word values and parameterized data URLs', (t) => {
  const f = paths(t)
  const passKey = 'PASS' + 'WORD'
  const lowerPass = 'pass' + 'word'
  const auth = 'Author' + 'ization'
  const proxyAuth = 'Proxy-' + auth
  const basicToken = ['dXNl', 'cjpw', 'YXNz'].join('')
  const digestToken = ['6629', 'fae4'].join('')
  const token = ['abc', '123'].join('')
  const media = ['SGVs', 'bG8='].join('')
  const multi = 'my secret pass'
  const two = 'two words'
  const hunter = 'hunter' + '2'
  const long = `${passKey}="` + 'x'.repeat(50_000)
  const response = [
    `${auth}: Basic ${basicToken}`,
    `${proxyAuth}: Basic ${basicToken}`,
    `${auth}: Digest username="Mufasa", response="${digestToken}"`,
    `${auth}: Token ${token}`,
    `${passKey}="${multi}"`,
    `${lowerPass}='${two}'`,
    `${lowerPass}: ${hunter}`,
    `data:text/plain;charset=utf-8;base64,${media}`,
    long,
  ].join('\n')
  const events = [
    hook('UserPromptSubmit', { prompt: 'check' }),
    hook('PostToolUse', {
      tool_use_id: 'call-redact',
      tool_name: 'Read',
      tool_input: {},
      tool_response: response,
    }),
  ]
  writeFileSync(f.sidecar, events.map((e) => JSON.stringify(e)).join('\n') + '\n')
  const started = performance.now()
  const data = readTranscript(f.home, session, f.sidecar)
  const elapsed = performance.now() - started
  const block = data.messages
    .flatMap((m) => m.blocks)
    .find((b) => b.type === 'result' && b.callID === 'call-redact')
  assert.ok(block && block.type === 'result')
  for (const secret of [basicToken, digestToken, token, multi, two, hunter, media])
    assert.equal(block.output.includes(secret), false, secret)
  assert.ok(block.output.includes(`${auth}: Basic [REDACTED]`))
  assert.ok(block.output.includes(`${proxyAuth}: Basic [REDACTED]`))
  assert.ok(block.output.includes(`${auth}: Digest [REDACTED]`))
  assert.ok(block.output.includes(`${auth}: Token [REDACTED]`))
  assert.ok(block.output.includes(`${passKey}="[REDACTED]"`))
  assert.ok(block.output.includes(`${lowerPass}='[REDACTED]'`))
  assert.ok(block.output.includes(`${lowerPass}: [REDACTED]`))
  assert.ok(block.output.includes('[media omitted]'))
  assert.equal(block.output.includes('x'.repeat(100)), false)
  assert.ok(elapsed < 2000, `redaction took ${elapsed}ms`)
  assert.equal(redactCredentials(`${passKey}="${multi}`), `${passKey}="[REDACTED]"`)
  assert.equal(redactCredentials(`${lowerPass}='${two}`), `${lowerPass}='[REDACTED]'`)
  assert.equal(redactMediaDataUrls(`x data:text/plain;charset=utf-8;base64,${media} y`), 'x [media omitted] y')
  assert.equal(redactCredentials(`the ${lowerPass} field`), `the ${lowerPass} field`)
})

test('binary fields under transport keys stay omitted while short ordinary values are kept', (t) => {
  const f = paths(t)
  const garbage = '\u00ff\u0001'.repeat(3000)
  const last = (live: Hook) =>
    readTranscript(f.home, session, f.sidecar, live).messages.at(-1)?.blocks[0]
  const output = (callID: string, response: unknown) => {
    const block = last(hook('PostToolUse', { tool_use_id: callID, tool_name: 'Read', tool_input: {}, tool_response: response }))
    assert.ok(block?.type === 'result')
    return block.output
  }
  // Not base64, but this long under such a key: still a payload.
  assert.equal(output('c1', `{"blob":"${garbage}"}`), '{"blob":"[media omitted]"}')
  assert.equal(output('c2', { blob: garbage }), '{"blob":"[media omitted]"}')
  assert.equal(output('c3', { base64: 'a'.repeat(100) }), '{"base64":"[media omitted]"}')
  // Short ordinary values under the same keys are tool data.
  assert.equal(output('c4', { base64: 'aGVsbG8=', blob: 'rev-1', dataUrl: '/v1/data' }), '{"base64":"aGVsbG8=","blob":"rev-1","dataUrl":"/v1/data"}')
  assert.equal(output('c5', 'see data:image/png;base64,YQ== here'), 'see [media omitted] here')
  const call = last(hook('PreToolUse', { ...tool, tool_input: { dataUrl: 'data:image/png;base64,YQ==' } }))
  assert.ok(call?.type === 'call')
  assert.deepEqual(call.input, { dataUrl: '[media omitted]' })
})

test(
  'read-only host reads wait out a short lock instead of dropping to the sidecar',
  { timeout: 30_000 },
  async (t) => {
    const reader = new CompactionReader()
    t.after(() => reader.close())
    const f = fixture(t)
    // WAL readers never block on a writer. A rollback-journal writer holding
    // EXCLUSIVE does, which is what a brief host lock looks like from here.
    f.db.exec('PRAGMA journal_mode=DELETE')
    f.message('u', 0, user)
    f.part('u', 0, { type: 'text', text: 'prompt' })
    // Hold the lock in another thread: this thread blocks inside the read.
    const worker = new Worker(
      `const { DatabaseSync } = require('node:sqlite')
       const { parentPort, workerData } = require('node:worker_threads')
       const db = new DatabaseSync(workerData)
       const lock = () => { db.exec('BEGIN EXCLUSIVE'); parentPort.postMessage('locked') }
       lock()
       parentPort.on('message', (message) => {
         if (message === 'go')
           setTimeout(() => { db.exec('ROLLBACK'); parentPort.postMessage('released') }, 25)
         if (message === 'lock') lock()
       })`,
      { eval: true, execArgv: [], workerData: f.path },
    )
    const next = async (type: string) => assert.equal((await once(worker, 'message'))[0], type)
    const expected = { first: 'u', count: 1, marker: '' }
    try {
      await next('locked')
      worker.postMessage('go')
      assert.deepEqual(probe(f.home, session), expected)
      await next('released')
      worker.postMessage('lock')
      await next('locked')
      worker.postMessage('go')
      assert.deepEqual(reader.sample(f.home, session), expected)
      await next('released')
    } finally {
      await worker.terminate()
    }
  },
)

