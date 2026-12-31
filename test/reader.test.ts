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
import { diffSpans, redactCredentials, redactMedia, redactMediaDataUrls, redactParts, secretKey } from '../src/core/redact.ts'
import { CompactionReader, probe, readTranscript } from '../src/core/transcript-reader.ts'
import { serialize } from '../src/core/transcript-serializer.ts'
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

test('media data URLs are replaced in one linear pass, even behind a long parameter chain', () => {
  const mib = 'data:x;' + 'a=data:x;'.repeat(1024 * 1024 / 10)
  const nested = 'data:'.repeat(1024 * 1024 / 5)
  const quotedAdversarial = 'data:x' + ';a=";k=data:x;b=";c=";d="'.repeat(40_000)
  for (const [text, expected] of [
    [mib, mib],
    [mib + 'data:image/png;base64,SGVsbG8=', mib + '[media omitted]'],
    [mib.slice(0, -1) + ';base64,SGVsbG8=', '[media omitted]'],
    ['data:' + nested + 'x;base64,SGVsbG8=', nested + '[media omitted]'],
    [quotedAdversarial, quotedAdversarial],
  ] as const) {
    const started = performance.now()
    const out = redactMediaDataUrls(text)
    assert.ok(performance.now() - started < 500, `${text.length} characters took too long`)
    assert.equal(out, expected)
  }
  for (const text of [
    'x data:image/png;base64,iVBORw0KGgo= y',
    'x data:text/plain;charset=utf-8;base64,SGVs bG8= y',
    '![x](data:image/svg+xml;version=1.1;charset=utf-8;base64,PHN2Zz4=)',
    'DATA:IMAGE/PNG;BASE64,SGVsbG8=',
    'data:x;foo=a:b;base64,QUJD',
  ]) {
    const expected = text.replace(
      /data:[\w.+/-]+(?:;[\w.+-]+=[^;\s,"'<>)]+)*;base64,[^\s"'<>)]*/gi,
      '[media omitted]',
    )
    assert.equal(redactMediaDataUrls(text), expected)
  }
  // RFC 2397 allows omitted media types and quoted MIME parameter values.
  for (const [text, expected] of [
    ['data:;base64,SGVsbG8=', '[media omitted]'],
    ['data:;charset=utf-8;base64,SGVsbG8=', '[media omitted]'],
    ['data:;charset="utf-8";base64,SGVsbG8=', '[media omitted]'],
    ['data:image/png;charset="utf-8";base64,SGVsbG8=', '[media omitted]'],
    ['{"url":"data:image/png;charset=\\"utf-8\\";base64,SGVsbG8="}', '{"url":"[media omitted]"}'],
    ['data:x;a="data:image/png;charset="utf-8";base64,SGVsbG8=', 'data:x;a="[media omitted]'],
    ['["data:text/plain;foo=",";base64,SGVsbG8="]', '["data:text/plain;foo=",";base64,SGVsbG8="]'],
  ] as const) {
    assert.equal(redactMediaDataUrls(text), expected, text)
  }
  assert.deepEqual(
    JSON.parse(redactMediaDataUrls('{"url":"data:image/png;charset=\\"utf-8\\";base64,SGVsbG8=","keep":1}')),
    { url: '[media omitted]', keep: 1 },
  )
  // Double-encoded JSON and escaped inner quotes in MIME parameters stay valid and redacted.
  const doubleMedia = JSON.stringify({ payload: JSON.stringify({ url: 'data:image/png;base64,SGVsbG8=', keep: 1 }), ok: true })
  const redactedDoubleMedia = redactMediaDataUrls(doubleMedia)
  assert.equal(redactedDoubleMedia.includes('SGVsbG8='), false)
  const parsedOuterMedia = JSON.parse(redactedDoubleMedia) as { payload: string; ok: boolean }
  assert.equal(parsedOuterMedia.ok, true)
  assert.deepEqual(JSON.parse(parsedOuterMedia.payload), { url: '[media omitted]', keep: 1 })
  const escapedInnerParam = JSON.stringify({ url: 'data:image/png;a="x\\"y";base64,SGVsbG8=', keep: 1 })
  assert.deepEqual(JSON.parse(redactMediaDataUrls(escapedInnerParam)), { url: '[media omitted]', keep: 1 })
})

test('credential redaction covers JSON-escaped quotes, URL user info and listed schemes', () => {
  const slash = String.fromCharCode(92)
  // A value as it appears inside a JSON string or source code.
  const escaped = (value: string) => slash + '"' + value + slash + '"'
  const escapedSingle = (value: string) => slash + "'" + value + slash + "'"
  const redacted = '[REDACTED]'
  const passKey = 'pass' + 'word'
  const lowerKey = 'api' + '_key'
  const auth = 'Author' + 'ization'
  const proxyAuth = 'Proxy-' + 'Author' + 'ization'
  const basicToken = ['dXNl', 'cjpw', 'YXNz'].join('')
  const token = ['Zq7-', 'PLACE', '-HOLDER-x9'].join('')
  const multi = 'hunter two words'
  const secret = ['sk-', '12345'].join('')
  for (const [text, expected] of [
    [`{${escaped(passKey)}:${escaped(multi)}}`, `{${escaped(passKey)}:${escaped(redacted)}}`],
    [`{${escaped(auth)}:${escaped('Basic ' + basicToken)}}`, `{${escaped(auth)}:${escaped(redacted)}}`],
    [`{${escaped(lowerKey)}:${escaped(secret)}}`, `{${escaped(lowerKey)}:${escaped(redacted)}}`],
    [`{${escapedSingle(passKey)}:${escapedSingle('two words')}}`, `{${escapedSingle(passKey)}:${escapedSingle(redacted)}}`],
    // The next escaped quote closes the value: later pairs stay intact.
    [
      `{${escaped(passKey)}:${escaped(multi)},${escaped(lowerKey)}:${escaped(secret)}}`,
      `{${escaped(passKey)}:${escaped(redacted)},${escaped(lowerKey)}:${escaped(redacted)}}`,
    ],
    [
      `{"log":"request ${escaped(passKey)}: ${escaped(multi)} accepted"},"n":1}`,
      `{"log":"request ${escaped(passKey)}: ${escaped(redacted)} accepted"},"n":1}`,
    ],
    [`clone https://${'u' + 'ser'}:${'p' + 'ass'}@example.com/v1 now`, 'clone https://[REDACTED]@example.com/v1 now'],
    ['http://user:pass@host:8080/x', 'http://[REDACTED]@host:8080/x'],
    ['wss://user:pass@socket.example.org/s', 'wss://[REDACTED]@socket.example.org/s'],
    ['socks5://user:pass@127.0.0.1:1080', 'socks5://[REDACTED]@127.0.0.1:1080'],
    [`{${escaped('url')}:${escaped('https://user:pass@example.com/v1')}}`, `{${escaped('url')}:${escaped('https://[REDACTED]@example.com/v1')}}`],
    [`https://user:p${'@'}ss@example.com/v1`, 'https://[REDACTED]@example.com/v1'],
    // A listed scheme names the credential after it: one token, or for a
    // parameterized scheme the rest of the line.
    [`${auth}: ApiKey ${basicToken}`, `${auth}: ApiKey ${redacted}`],
    [`${auth}: ApiKey secret`, `${auth}: ApiKey ${redacted}`],
    [`${proxyAuth}: Negotiate a87421000492aa874209af8bc028`, `${proxyAuth}: Negotiate ${redacted}`],
    [`${auth}: SharedKey account:${basicToken}==`, `${auth}: SharedKey ${redacted}`],
    [`${auth}: AWS4-HMAC-SHA256 Credential=${basicToken}/1, Signature=${basicToken}`, `${auth}: AWS4-HMAC-SHA256 ${redacted}`],
    [`${auth}: OAuth oauth_token="x1", oauth_signature="${basicToken}"`, `${auth}: OAuth ${redacted}`],
    // Any other first word is the credential itself. Only that word goes: the
    // words after it, the line's quotes and the next line stay exactly as they were.
    [`${auth}: ${token} # set by ci`, `${auth}: ${redacted} # set by ci`],
    [`My ${auth}: ${token} is rejected, why?`, `My ${auth}: ${redacted} is rejected, why?`],
    [`${proxyAuth}: ${token} (expires soon)`, `${proxyAuth}: ${redacted} (expires soon)`],
    [`${auth}: ${basicToken} # set by ci`, `${auth}: ${redacted} # set by ci`],
    [`${auth}: ghp_abc with 401`, `${auth}: ${redacted} with 401`],
    [`${auth}: ${token}  \r\nX-Next: v`, `${auth}: ${redacted}  \r\nX-Next: v`],
    [`${auth}=${token} # prod`, `${auth}=${redacted} # prod`],
    // Two backslashes are part of a bare value, not an escape pair.
    [`${auth}: Bearer abc${slash}${slash}${token}`, `${auth}: Bearer ${redacted}`],
    [`${auth}: ${slash}${slash}t${token}`, `${auth}: ${redacted}`],
    [`${lowerKey}=abc${slash}${slash}def`, `${lowerKey}=${redacted}`],
    // A folded header value is still reached.
    [`${auth}: Bearer\n ${basicToken}\r\nX-Next: v`, `${auth}: Bearer\n ${redacted}\r\nX-Next: v`],
    [`${auth}: Basic\r\n\t${token}\r\nX-Next: v`, `${auth}: Basic\r\n\t${redacted}\r\nX-Next: v`],
    // Inside a JSON string the rest of the line is the line's own structure.
    [`{"a":1,"log":"${auth}: Bearer ${token}","b":{"c":[1,2]}}`, `{"a":1,"log":"${auth}: Bearer ${redacted}","b":{"c":[1,2]}}`],
    [`["${auth}: Bearer ${token}"]`, `["${auth}: Bearer ${redacted}"]`],
    [`{"msg":"${auth}: ApiKey ${basicToken}","next":"kept"}`, `{"msg":"${auth}: ApiKey ${redacted}","next":"kept"}`],
    [`{"msg":"${auth}: ${token} with 401","n":1}`, `{"msg":"${auth}: ${redacted} with 401","n":1}`],
    [`{"a":1,"log":"${auth}: ${token} ","b":{"c":[1,2]}}`, `{"a":1,"log":"${auth}: ${redacted} ","b":{"c":[1,2]}}`],
    [`["${auth}: ${token}  "]`, `["${auth}: ${redacted}  "]`],
    [`{"msg":"${auth}: ${basicToken} ","n":1}`, `{"msg":"${auth}: ${redacted} ","n":1}`],
    [`curl -H '${auth}: ${token} ' https://api.example.com/v1`, `curl -H '${auth}: ${redacted} ' https://api.example.com/v1`],
    // An escaped quote inside another value's text is not the start of a value:
    // the outer value closes where it did, and the JSON around it stays valid.
    [
      `{"tool":"Bash","output":"${passKey}='${token} # dev, bob@corp.example, ${proxyAuth}: ${escaped(token)}'","status":0}`,
      `{"tool":"Bash","output":"${passKey}='${redacted}'","status":0}`,
    ],
    // Ordinary addresses and words are not credentials.
    ['reply to alice@example.com about it', 'reply to alice@example.com about it'],
    ['ssh git@github.com works, bob@corp too', 'ssh git@github.com works, bob@corp too'],
    ['site https://example.com/a?to=bob@example.io mail bob@example.io', 'site https://example.com/a?to=bob@example.io mail bob@example.io'],
    ['visit https://example.com,or mail bob@example.io', 'visit https://example.com,or mail bob@example.io'],
    ['http://[::1]:8080/x and http://host:8080/p', 'http://[::1]:8080/x and http://host:8080/p'],
    ['the password field and passwords table', 'the password field and passwords table'],
    ['{"a":1,"password":"x y","b":[1,2]}', '{"a":1,"password":"[REDACTED]","b":[1,2]}'],
    [`${auth}: none\r\nX-Next: v`, `${auth}: [REDACTED]\r\nX-Next: v`],
    ['{"url":"data:image/png;base64,iVBORw0KGgo="}', '{"url":"data:image/png;base64,iVBORw0KGgo="}'],
  ] as const) {
    assert.equal(redactCredentials(text), expected, text)
  }
  // JSON that carried a single-token scheme or a bare value still parses, with
  // every other field in place.
  for (const [text, parsed] of [
    [`{"msg":"${auth}: ApiKey ${basicToken}","next":"kept"}`, { msg: `${auth}: ApiKey [REDACTED]`, next: 'kept' }],
    [`{"a":1,"log":"${auth}: Bearer ${token}","b":{"c":[1,2]}}`, { a: 1, log: `${auth}: Bearer [REDACTED]`, b: { c: [1, 2] } }],
    [`{"a":1,"log":"${auth}: ${token} ","b":{"c":[1,2]}}`, { a: 1, log: `${auth}: [REDACTED] `, b: { c: [1, 2] } }],
    [`{"clone":"https://user:pass@example.com","x":1}`, { clone: 'https://[REDACTED]@example.com', x: 1 }],
  ] as const) {
    assert.deepEqual(JSON.parse(redactCredentials(text)), parsed)
  }
  // Parameterized schemes and non-string credential values inside JSON preserve
  // valid JSON syntax and keep sibling fields intact.
  assert.equal(
    redactCredentials(`${auth}: AWS4-HMAC-SHA256 Credential=${basicToken}/1, Signature=${basicToken}`),
    `${auth}: AWS4-HMAC-SHA256 [REDACTED]`,
  )
  assert.equal(
    redactCredentials(`curl -H '${auth}: OAuth oauth_token="x1", oauth_signature="${basicToken}"' https://api.example.com`),
    `curl -H '${auth}: OAuth [REDACTED]' https://api.example.com`,
  )
  for (const [text, parsed] of [
    [
      `{"h":"${auth}: AWS4-HMAC-SHA256 Credential=${basicToken}/1, Signature=${basicToken}","x":1}`,
      { h: `${auth}: AWS4-HMAC-SHA256 [REDACTED]`, x: 1 },
    ],
    [
      `{"h":"${auth}: OAuth oauth_token=${escaped('x1')}, oauth_signature=${escaped(basicToken)}","tail":"KEEP"}`,
      { h: `${auth}: OAuth [REDACTED]`, tail: 'KEEP' },
    ],
    [
      `{"log":"sent ${auth}: OAuth oauth_token=${escaped('x1')}, oauth_signature=${escaped(basicToken)}","tail":"KEEP"}`,
      { log: `sent ${auth}: OAuth [REDACTED]`, tail: 'KEEP' },
    ],
    [
      `{"h":"${auth}: Bearer ","tail":"KEEP"}`,
      { h: `${auth}: Bearer `, tail: 'KEEP' },
    ],
    [
      `{"h":"${auth}: OAuth ","tail":"KEEP"}`,
      { h: `${auth}: OAuth `, tail: 'KEEP' },
    ],
    [
      `{"h":"log: ${auth}: ","tail":"KEEP"}`,
      { h: `log: ${auth}: `, tail: 'KEEP' },
    ],
    [
      `{"h":"log: ${auth}: Bearer ","tail":"KEEP"}`,
      { h: `log: ${auth}: Bearer `, tail: 'KEEP' },
    ],
    [
      `{"h":"log: ${auth}: OAuth ","tail":"KEEP"}`,
      { h: `log: ${auth}: OAuth `, tail: 'KEEP' },
    ],
    [
      `{"h":"log: ${passKey}=","tail":"KEEP"}`,
      { h: `log: ${passKey}=`, tail: 'KEEP' },
    ],
    [
      `{\n  "h": "sent ${proxyAuth}: Digest ",\n  "tail": "KEEP"\n}`,
      { h: `sent ${proxyAuth}: Digest `, tail: 'KEEP' },
    ],
    [
      `{"${passKey}":null,"tail":"KEEP"}`,
      { [passKey]: '[REDACTED]', tail: 'KEEP' },
    ],
    [
      `{"${passKey}":false,"${lowerKey}":12345,"tail":"KEEP"}`,
      { [passKey]: '[REDACTED]', [lowerKey]: '[REDACTED]', tail: 'KEEP' },
    ],
    [
      `{"${passKey}":{"x":"${basicToken}"},"tail":"KEEP"}`,
      { [passKey]: '[REDACTED]', tail: 'KEEP' },
    ],
    [
      `{"${passKey}":["${basicToken}",{"nested":"}"}],"tail":"KEEP"}`,
      { [passKey]: '[REDACTED]', tail: 'KEEP' },
    ],
    [
      `{\n  "${passKey}": {\n    "x": "${basicToken}"\n  },\n  "tail": "KEEP"\n}`,
      { [passKey]: '[REDACTED]', tail: 'KEEP' },
    ],
  ] as const) {
    const out = redactCredentials(text)
    assert.equal(out.includes(basicToken), false, text)
    assert.deepEqual(JSON.parse(out), parsed, out)
  }
  // Double-encoded JSON payloads preserve both outer and inner JSON syntax.
  for (const inner of [
    { h: `${auth}: Basic ${basicToken}`, tail: 1 },
    { h: `${auth}: OAuth oauth_token="x1", oauth_signature="${basicToken}"`, tail: 1 },
    { h: `${auth}: AWS4-HMAC-SHA256 Credential=${basicToken}/1, Signature=${basicToken}`, tail: 1 },
    { [auth.toLowerCase()]: `OAuth oauth_token="x1", oauth_signature="${basicToken}"`, tail: 1 },
    { [passKey]: `pre"${basicToken}"post`, tail: 1 },
    { [lowerKey]: `sk-"quoted"-${basicToken}`, tail: 1 },
    { h: `hdr: ${proxyAuth}: Basic `, tail: 1 },
    { [passKey]: null, tail: 1 },
    { [passKey]: { x: basicToken }, tail: 1 },
  ]) {
    const outer = JSON.stringify({ payload: JSON.stringify(inner), keep: true })
    const out = redactCredentials(outer)
    assert.equal(out.includes(basicToken), false, outer)
    const parsedOuter = JSON.parse(out) as { payload: string; keep: boolean }
    assert.equal(parsedOuter.keep, true)
    const parsedInner = JSON.parse(parsedOuter.payload) as Record<string, unknown>
    assert.equal(parsedInner.tail, 1)
  }
  // Parameterized schemes inside malformed or unescaped-quote logs fail closed
  // rather than stopping early and leaking trailing parameters.
  for (const text of [
    `"${auth}: Digest realm="api", response="${basicToken}""`,
    `"${auth}: Digest realm=" x", response="${basicToken}""`,
    `msg="sent ${auth}: OAuth token=":foo", oauth_signature="${basicToken}"`,
    `msg="sent ${auth}: Digest realm=",", response="${basicToken}"`,
    `msg="sent ${auth}: OAuth token="}a", oauth_signature="${basicToken}"`,
    `msg="sent ${auth}: OAuth token=",true_secret="${basicToken}"`,
  ]) {
    const out = redactCredentials(text)
    assert.equal(out.includes(basicToken), false, text)
  }
  assert.equal(
    redactCredentials(`curl -H "${auth}: OAuth oauth_token=${escaped('x1')}, oauth_signature=${escaped(basicToken)}" https://api.example.com`),
    `curl -H "${auth}: OAuth [REDACTED]" https://api.example.com`,
  )
  // JSON-escaped newlines and tabs before credentials still count as boundaries,
  // while an escaped backslash followed by 'n' (e.g. a Windows path) does not.
  for (const log of [
    `line1\n${passKey}=${basicToken}`,
    `line1\t${lowerKey}=${basicToken}`,
    `line1\n${auth}: OAuth oauth_token="x1", oauth_signature="${basicToken}"`,
    `line1\r\nBearer ${basicToken}`,
  ]) {
    const single = JSON.stringify({ log, tail: 'KEEP' })
    const singleOut = redactCredentials(single)
    assert.equal(singleOut.includes(basicToken), false, single)
    assert.equal((JSON.parse(singleOut) as { tail: string }).tail, 'KEEP')
    const dbl = JSON.stringify({ payload: single, keep: true })
    const dblOut = redactCredentials(dbl)
    assert.equal(dblOut.includes(basicToken), false, dbl)
    assert.equal((JSON.parse((JSON.parse(dblOut) as { payload: string }).payload) as { tail: string }).tail, 'KEEP')
  }
  const winPath = JSON.stringify({ path: `C:\\n${passKey}=keep_word`, tail: 'KEEP' })
  assert.equal(redactCredentials(winPath), winPath)
  for (const text of [
    escaped(passKey) + ':' + escaped(multi),
    `${passKey}="${multi}`,
    `${passKey}="${'x'.repeat(50_000)}`,
    escaped(passKey) + ':' + escaped('x'.repeat(500_000)),
  ]) {
    const started = performance.now()
    const out = redactCredentials(text)
    assert.ok(performance.now() - started < 500)
    assert.equal(out.includes(multi) || out.includes('x'.repeat(100)), false)
  }
  // Container scanning stays linear on minified JSON arrays and repeated escaped containers.
  for (const text of [
    '[' + Array.from({ length: 20_000 }, () => `{"${passKey}":{}}`).join(',') + ']',
    `"{${escaped(passKey)}:{`.repeat(20_000),
  ]) {
    const started = performance.now()
    redactCredentials(text)
    assert.ok(performance.now() - started < 500, `linear scan exceeded budget (${text.length} chars)`)
  }
})

test('escaped and URL credentials in tool input and output never reach the transcript', (t) => {
  const f = paths(t)
  const slash = String.fromCharCode(92)
  // A quote as JSON.stringify writes it inside a string value.
  const escaped = (value: string) => slash + '"' + value + slash + '"'
  const passKey = 'pass' + 'word'
  const lowerKey = 'api' + '_key'
  const multi = 'hunter two words'
  const secret = ['sk-', '12345'].join('')
  const url = `https://${'u' + 'ser'}:${'p' + 'ass'}@example.com/v1`
  // The shape of `gh api …/hooks/deliveries/ID`: request.payload is JSON in a string.
  const delivery = JSON.stringify({
    event: 'push',
    request: { payload: JSON.stringify({ [passKey]: multi, [lowerKey]: secret, url }) },
  })
  const source = 'const body = "{' + escaped(passKey) + ': ' + escaped(multi) + '}";'
  const events = [
    hook('UserPromptSubmit', { prompt: 'why was the webhook rejected?' }),
    hook('PostToolUse', {
      tool_use_id: 'call-delivery',
      tool_name: 'Bash',
      tool_input: { command: 'gh api repos/o/r/hooks/deliveries/1' },
      tool_response: delivery,
    }),
    hook('PostToolUse', {
      tool_use_id: 'call-edit',
      tool_name: 'Edit',
      tool_input: { new_string: source },
      tool_response: 'ok',
    }),
  ]
  writeFileSync(f.sidecar, events.map((e) => JSON.stringify(e)).join('\n') + '\n')
  const blocks = readTranscript(f.home, session, f.sidecar).messages.flatMap((m) => m.blocks)
  const result = blocks.find((b) => b.type === 'result' && b.callID === 'call-delivery')
  const call = blocks.find((b) => b.type === 'call' && b.callID === 'call-edit')
  assert.ok(result && result.type === 'result' && call && call.type === 'call')
  assert.equal((call.input as { new_string: string }).new_string.includes(multi), false)
  assert.equal(result.output.includes(multi) || result.output.includes(secret), false)
  assert.equal(result.output.includes('user:pass'), false)
  // The escaping of the surrounding JSON is preserved; so is the mail address.
  assert.ok(result.output.includes(escaped(passKey) + ':' + escaped('[REDACTED]')))
  assert.ok(result.output.includes('https://[REDACTED]@example.com/v1'))
  assert.deepEqual(JSON.parse(result.output), {
    event: 'push',
    request: {
      payload: JSON.stringify({
        [passKey]: '[REDACTED]',
        [lowerKey]: '[REDACTED]',
        url: 'https://[REDACTED]@example.com/v1',
      }),
    },
  })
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

test('artifact loading supports both regular binary files and JSON image wrappers', (t) => {
  const f = paths(t)
  const file = join(f.artifacts, filename)
  for (const value of [Buffer.from(png, 'base64'), JSON.stringify({ type: 'mcp-image-artifact', dataUrl: url })]) {
    writeFileSync(file, value)
    assert.deepEqual(artifactLoader(f.home, session)('image/png', ref), { type: 'image', mime: 'image/png', data: png })
  }
})

test('SQLite checks the 8 MiB byte limit on both session entries and individual parts', (t) => {
  const f = fixture(t)
  // The UTF-8 byte count crosses the limit while the JS string length does not.
  const padding = 'é'.repeat(4 * 1024 * 1024)
  f.entry('runtime/model_selection', { providerId: 'p', modelId: 'oversized', padding })
  f.entry('runtime/prompt_snapshot', { model: { providerId: 'p', modelId: 'fallback' } })
  f.message('u', 1, user)
  f.part('u', 1, { type: 'text', text: 'oversized', padding })
  f.part('u', 2, { type: 'text', text: 'visible' })
  const data = f.read()
  assert.equal(data.source, 'sqlite')
  assert.equal(data.main?.model, 'fallback')
  assert.deepEqual(data.messages[0]!.blocks, [
    { type: 'text', text: '[Oversized part omitted]' },
    { type: 'text', text: 'visible' },
  ])
})

test('SQLite keeps recent parts when the history character budget fills', (t) => {
  const f = fixture(t)
  f.message('old', 1, user)
  f.part('old', 1, { type: 'text', text: 'old' })
  f.message('new', 2, user)
  const part = { type: 'text', text: 'kept', padding: '' }
  part.padding = 'x'.repeat(8 * 1024 * 1024 - JSON.stringify(part).length)
  for (let i = 0; i < 6; i++) f.part('new', i, part)
  const data = f.read()
  assert.deepEqual(data.messages.map((m) => m.id), ['old', 'new'])
  assert.deepEqual(data.messages[0]!.blocks, [{ type: 'text', text: '[Oversized part omitted]' }])
  assert.deepEqual(data.messages[1]!.blocks, Array(6).fill({ type: 'text', text: 'kept' }))
})

test('sidecar replay keeps the last 16 MiB and skips complete lines over 8 MiB inside it', (t) => {
  const f = paths(t)
  const line = (prompt: string) => JSON.stringify(hook('UserPromptSubmit', { prompt }))
  const limit = 8 * 1024 * 1024
  // The tail starts inside the padding line, before the entire oversized event.
  writeFileSync(f.sidecar, [line('old'), ' '.repeat(limit), line('large').padEnd(limit + 1), line('new')].join('\n'))
  const data = readTranscript(f.home, session, f.sidecar)
  assert.deepEqual(data.messages.flatMap((m) => m.blocks), [{ type: 'text', text: 'new' }])
})

test('tool output traversal stops beyond 16 levels or 4096 visited nodes', (t) => {
  const f = paths(t)
  const output = (value: unknown) => {
    const live = hook('PostToolUse', { ...tool, tool_response: value })
    const block = readTranscript(f.home, session, f.sidecar, live).messages.at(-1)?.blocks[0]
    assert.ok(block?.type === 'result')
    return block.output
  }
  let nested: unknown = 'visible'
  for (let i = 0; i < 16; i++) nested = [nested]
  assert.equal(output(nested), 'visible')
  assert.equal(output([nested]), '[Content omitted]')
  assert.equal(output([...Array(4095).fill(''), 'excess']), '[Content omitted]')
})

test('attachment lookup budgets include missing files', (t) => {
  const load = artifactLoader(paths(t).home, session)
  for (let i = 0; i < 255; i++) assert.equal(load('image/png', ref), undefined)
  assert.equal(load('image/png', url)?.type, 'image')
  assert.equal(load('image/png', url)?.type, undefined)
})

test('attachment inspection charges the wrapper size separately from decoded image bytes', (t) => {
  const f = paths(t)
  const wrapper = JSON.stringify({ type: 'mcp-image-artifact', dataUrl: url })
  writeFileSync(join(f.artifacts, filename), wrapper.padEnd(4 * 1024 * 1024))
  const load = artifactLoader(f.home, session)
  for (let i = 0; i < 8; i++) assert.equal(load('image/png', ref)?.type, 'image')
  assert.equal(load('image/png', url), undefined)
})

test('images must fit both the 5 MiB individual limit and 16 MiB decoded total', (t) => {
  const f = paths(t)
  const file = join(f.artifacts, filename)
  const mib = 1024 * 1024
  const load = artifactLoader(f.home, session)
  writeFileSync(file, Buffer.from(png, 'base64'))
  truncateSync(file, 5 * mib + 1)
  assert.equal(load('image/png', ref)?.type, undefined)
  truncateSync(file, 5 * mib)
  for (let i = 0; i < 3; i++) assert.equal(load('image/png', ref)?.type, 'image')
  assert.equal(load('image/png', ref)?.type, undefined)
  truncateSync(file, mib)
  assert.equal(load('image/png', ref)?.type, 'image')
  assert.equal(load('image/png', url)?.type, undefined)
})

test('SQLite omits browser turn-end markers but keeps ordinary browser calls and results', (t) => {
  const f = fixture(t)
  f.message('a', 0, assistant)
  for (const [index, source] of ['browser_action', 'browser_turn_end'].entries()) {
    f.part('a', index, {
      type: 'tool',
      tool: 'Browser',
      callID: source,
      state: { status: 'completed', input: { source }, output: source },
    })
  }
  const data = f.read()
  assert.equal(data.source, 'sqlite')
  assert.deepEqual(data.messages.flatMap((m) => m.blocks), [
    { type: 'call', name: 'Browser', callID: 'browser_action', input: { source: 'browser_action' } },
    { type: 'result', name: 'Browser', callID: 'browser_action', output: 'browser_action' },
  ])
})

test('an unknown visible message role rejects the snapshot and recovers the sidecar', (t) => {
  const f = fixture(t)
  f.message('new', 0, { ...user, role: 'unrecognized' })
  f.part('new', 0, { type: 'text', text: 'unknown role text' })
  writeFileSync(f.sidecar, JSON.stringify(hook('UserPromptSubmit', { prompt: 'recover me' })) + '\n')
  const data = f.read()
  assert.equal(data.source, 'sidecar')
  assert.deepEqual(data.messages.map((m) => m.blocks), [[{ type: 'text', text: 'recover me' }]])
})

test('nested tool inputs drop transport metadata and redact private fields before serialization', (t) => {
  const f = fixture(t)
  f.message('a', 0, assistant)
  f.part('a', 0, {
    type: 'tool',
    tool: 'Read',
    callID: 'read',
    state: {
      status: 'running',
      input: { nested: { path: 'fixture', _meta: { trace: 'omit' }, frame_id: 'opaque', password: 'sample' } },
    },
  })
  assert.deepEqual(f.read().messages[0]?.blocks, [
    {
      type: 'call',
      name: 'Read',
      callID: 'read',
      input: { nested: { path: 'fixture', frame_id: '[REDACTED]', password: '[REDACTED]' } },
    },
  ])
})

test('artifact IDs and session names must be valid even for matching files on disk', (t) => {
  const { home, artifacts } = paths(t)
  const hidden = '.hidden'
  const other = join(home, 'cli', 'artifacts', hidden)
  mkdirSync(other)
  writeFileSync(join(artifacts, 'tool-result-ok.txt'), url)
  writeFileSync(join(artifacts, 'tool-result-bad.id.txt'), url)
  writeFileSync(join(other, 'tool-result-ok.txt'), url)
  const load = artifactLoader(home, session)
  assert.equal(load('image/png', `zcode-artifact://${session}/tool-result-ok`)?.type, 'image')
  assert.equal(load('image/png', `zcode-artifact://${session}/tool-result-bad.id`), undefined)
  assert.equal(artifactLoader(home, hidden)('image/png', `zcode-artifact://${hidden}/tool-result-ok`), undefined)
})

test('artifact references longer than 1024 characters are rejected before URI decoding', (t) => {
  const load = artifactLoader(paths(t).home, session)
  // Both IDs fail the later shape check. Observe the early work bound separately.
  const decode = t.mock.method(globalThis, 'decodeURIComponent')
  assert.equal(load('image/png', ref.padEnd(1025, 'a')), undefined)
  assert.equal(decode.mock.callCount(), 0)
  assert.equal(load('image/png', ref.padEnd(1024, 'a')), undefined)
  assert.ok(decode.mock.callCount() > 0)
})


test('compound credential keys redact simple, array and object values in JSON and escaped forms', () => {
  const secret = 'synthetic-credential-placeholder'
  const apiKey = ['x', 'api', 'key'].join('-')
  const googKey = ['x', 'goog', 'api', 'key'].join('-')
  const openaiKey = ['openai', 'api', 'key'].join('_')
  const keys = [apiKey, googKey, openaiKey, ['X', 'Api', 'Key'].join('-'), ['service', 'password'].join('.')]
  for (const key of keys) {
    for (const value of [secret, [secret, { nested: secret }], { value: secret, keep: 'kept' }]) {
      const text = JSON.stringify({ headers: { [key]: value }, tail: 'KEEP' })
      const out = redactCredentials(text)
      assert.equal(out.includes(secret), false, text)
      assert.deepEqual(JSON.parse(out), { headers: { [key]: '[REDACTED]' }, tail: 'KEEP' }, text)
      // The same structured payload inside an escaped JSON string stays usable.
      const inner = JSON.stringify({ [key]: value, tail: 'KEEP' })
      const outer = JSON.stringify({ payload: inner, keep: true })
      const redactedOuter = redactCredentials(outer)
      assert.equal(redactedOuter.includes(secret), false, outer)
      const parsedOuter = JSON.parse(redactedOuter) as { payload: string; keep: boolean }
      assert.equal(parsedOuter.keep, true)
      assert.deepEqual(JSON.parse(parsedOuter.payload), { [key]: '[REDACTED]', tail: 'KEEP' }, outer)
    }
  }
  // Unquoted object/array forms and bare key-value text are redacted as containers.
  for (const text of [
    `${googKey}:{value:"${secret}"}`,
    `${googKey}: ["${secret}"]`,
    `${apiKey}: ${secret}`,
    `{${apiKey}:[{value:"${secret}"}]}`,
    `"${apiKey}": "${secret}"`,
  ]) {
    const out = redactCredentials(text)
    assert.equal(out.includes(secret), false, text)
    assert.ok(out.includes('[REDACTED]'), text)
  }
  assert.equal(
    redactCredentials(`the ${apiKey}word and passwords table`),
    `the ${apiKey}word and passwords table`,
  )
  for (const key of [
    apiKey,
    googKey,
    openaiKey,
    ['Proxy', 'Authorization'].join('-'),
    'password',
    'image_ref',
  ])
    assert.equal(secretKey.test(key), true, key)
  for (const key of ['api', `${apiKey}word`, 'mykey', ['not', 'api', 'key', 'like'].join('-')])
    assert.equal(secretKey.test(key), false, key)
})

test('structured tool input and output redact prefixed credential keys in objects and arrays', (t) => {
  const f = fixture(t)
  const apiKey = ['x', 'api', 'key'].join('-')
  const googKey = ['x', 'goog', 'api', 'key'].join('-')
  const openaiKey = ['openai', 'api', 'key'].join('_')
  const secrets = [
    'synthetic-input-secret-1',
    'synthetic-input-secret-2',
    'synthetic-output-secret-1',
    'synthetic-output-secret-2',
  ]
  f.message('a', 0, assistant)
  f.part('a', 0, {
    type: 'tool',
    tool: 'Read',
    callID: 'read-prefixed',
    state: {
      status: 'completed',
      input: {
        headers: { [apiKey]: [secrets[0]], [openaiKey]: { value: secrets[1] } },
        keep: 'input-kept',
      },
      output: JSON.stringify({
        headers: { [googKey]: [secrets[2]], [apiKey]: { value: secrets[3] } },
        keep: 'output-kept',
      }),
    },
  })
  const blocks = f.read().messages.flatMap((m) => m.blocks)
  const call = blocks.find((b) => b.type === 'call')
  const result = blocks.find((b) => b.type === 'result')
  assert.ok(call && call.type === 'call' && result && result.type === 'result')
  assert.deepEqual(call.input, {
    headers: { [apiKey]: '[REDACTED]', [openaiKey]: '[REDACTED]' },
    keep: 'input-kept',
  })
  assert.deepEqual(JSON.parse(result.output), {
    headers: { [googKey]: '[REDACTED]', [apiKey]: '[REDACTED]' },
    keep: 'output-kept',
  })
  for (const secret of secrets) assert.equal(result.output.includes(secret), false, secret)
  // Live hook objects use the same recursive field redaction.
  const live = f.read(
    hook('PostToolUse', {
      tool_use_id: 'live-prefixed',
      tool_name: 'Read',
      tool_input: { headers: { [apiKey]: [secrets[0]] }, keep: 'input-kept' },
      tool_response: { headers: { [googKey]: { value: secrets[2] } }, keep: 'output-kept' },
    }),
  )
  const liveBlocks = live.messages.flatMap((m) => m.blocks)
  const liveResult = liveBlocks.find((b) => b.type === 'result' && b.callID === 'live-prefixed')
  assert.ok(liveResult && liveResult.type === 'result')
  for (const secret of [secrets[0], secrets[2]]) assert.equal(liveResult.output.includes(secret), false)
  assert.ok(liveResult.output.includes('output-kept'))
})

test('appending screenshots keeps a stable prefix while showing the newest and live image', (t) => {
  const f = paths(t)
  const shot = (id: string) =>
    hook('PostToolUse', {
      tool_use_id: id,
      tool_name: 'Browser',
      tool_input: {},
      tool_response: { content: [{ type: 'image', mimeType: 'image/png', data: png }] },
    })
  const events: Hook[] = [hook('UserPromptSubmit', { prompt: 'Review the screenshots.' })]
  for (let i = 0; i < 12; i++) events.push(shot(`shot-${i}`))
  const write = (list: Hook[]) =>
    writeFileSync(f.sidecar, list.map((event) => JSON.stringify(event)).join('\n') + '\n')
  write(events)
  const first = readTranscript(f.home, session, f.sidecar)
  const firstImages = first.messages.flatMap((m) => m.blocks).filter((b) => b.type === 'image')
  assert.equal(firstImages.length, 12)
  assert.equal(
    first.messages.some((m) => m.blocks.some((b) => b.type === 'text' && b.text === '[Attachment omitted]')),
    false,
  )
  const opts = { kind: 'tool' as const, supportsImages: true, contextWindow: 200_000, boundaries: [] }
  const firstPrompt = serialize(first, opts)
  const firstText = firstPrompt.blocks.map((b) => (b.type === 'text' ? b.text : '')).join('')

  // A live 13th screenshot is visible, the oldest prefix stays loaded, and one
  // near-tail historical screenshot becomes the omitted slot.
  const live = readTranscript(f.home, session, f.sidecar, shot('shot-live'))
  const liveBlocks = live.messages.flatMap((m) => m.blocks)
  assert.equal(liveBlocks.filter((b) => b.type === 'image').length, 12)
  assert.equal(
    liveBlocks.filter((b) => b.type === 'text' && b.text === '[Attachment omitted]').length,
    1,
  )
  assert.ok(live.messages.at(-1)!.blocks.some((b) => b.type === 'image'))
  for (let i = 0; i < 11; i++)
    assert.ok(live.messages[2 + 2 * i]!.blocks.some((b) => b.type === 'image'), `shot-${i}`)
  assert.equal(live.messages[24]!.blocks.some((b) => b.type === 'image'), false)
  const livePrompt = serialize(live, opts)
  const liveText = livePrompt.blocks.map((b) => (b.type === 'text' ? b.text : '')).join('')
  let liveCommon = 0
  while (liveCommon < firstText.length && liveCommon < liveText.length && firstText[liveCommon] === liveText[liveCommon])
    liveCommon++
  assert.ok(liveCommon / firstText.length > 0.8, `live common prefix ${liveCommon}/${firstText.length}`)
  assert.equal(livePrompt.blocks.filter((b) => b.type === 'image').length, 12)

  // The same stable-prefix plus newest-image result holds for sidecar replay.
  write([...events, shot('shot-12')])
  const second = readTranscript(f.home, session, f.sidecar)
  const secondBlocks = second.messages.flatMap((m) => m.blocks)
  assert.equal(secondBlocks.filter((b) => b.type === 'image').length, 12)
  assert.equal(
    secondBlocks.filter((b) => b.type === 'text' && b.text === '[Attachment omitted]').length,
    1,
  )
  assert.ok(second.messages.at(-1)!.blocks.some((b) => b.type === 'image'))
  for (let i = 0; i < 11; i++)
    assert.ok(second.messages[2 + 2 * i]!.blocks.some((b) => b.type === 'image'), `shot-${i}`)
  const secondPrompt = serialize(second, opts)
  const secondText = secondPrompt.blocks.map((b) => (b.type === 'text' ? b.text : '')).join('')
  let common = 0
  while (common < firstText.length && common < secondText.length && firstText[common] === secondText[common])
    common++
  assert.ok(common / firstText.length > 0.8, `common prefix ${common}/${firstText.length}`)
  assert.equal(secondPrompt.blocks.filter((b) => b.type === 'image').length, 12)
})

test('media data URLs with comma-bearing quoted parameters and JSON escaping are redacted', () => {
  const media = 'SGVsbG8='
  assert.equal(
    redactMediaDataUrls(`x data:text/plain;charset=utf-8;name="a,b";base64,${media} y`),
    'x [media omitted] y',
  )
  assert.equal(
    redactMedia(`data:text/plain;charset=utf-8;name="a,b";base64,${media}`),
    '[media omitted]',
  )
  assert.equal(redactMediaDataUrls(`data:text/plain;name="a, b";base64,${media}`), '[media omitted]')
  // A comma between separate JSON strings is not a quoted MIME parameter.
  assert.equal(
    redactMediaDataUrls('["data:text/plain;foo=",";base64,SGVsbG8="]'),
    '["data:text/plain;foo=",";base64,SGVsbG8="]',
  )
  const single = JSON.stringify({ url: `data:image/png;name="a,b";base64,${media}`, keep: 1 })
  const singleOut = redactMediaDataUrls(single)
  assert.equal(singleOut.includes(media), false)
  assert.deepEqual(JSON.parse(singleOut), { url: '[media omitted]', keep: 1 })
  assert.equal(redactMedia(`caption ${single}`).includes(media), false)
})

test('compound credential keys and auth headers redact beyond bounded prefix segments', () => {
  const secret = 'synthetic-long-key-value'
  const longDot = ['seg1', 'seg2', 'seg3', 'seg4', 'seg5', 'seg6', 'seg7', 'seg8', 'seg9', ['api', 'key'].join('_')].join('.')
  const longDash = ['a'.repeat(40), ['api', 'key'].join('-')].join('-')
  for (const key of [longDot, longDash]) {
    assert.equal(secretKey.test(key), true, key)
    for (const value of [secret, [secret], { value: secret }]) {
      const out = redactCredentials(JSON.stringify({ [key]: value }))
      assert.equal(out.includes(secret), false, key)
      assert.deepEqual(JSON.parse(out), { [key]: '[REDACTED]' }, key)
    }
  }
  const proxyAuth = ['X', 'Proxy', 'Authorization'].join('-')
  const digest = ['6629', 'fae4'].join('')
  assert.equal(
    redactCredentials(`${proxyAuth}: Digest username="a", response="${digest}"`),
    `${proxyAuth}: Digest [REDACTED]`,
  )
})

test('escaped long compound credential containers stay valid and keep the surrounding payload', () => {
  const secret = 'synthetic-escaped-long-secret'
  const key = [
    'seg1', 'seg2', 'seg3', 'seg4', 'seg5', 'seg6', 'seg7', 'seg8', 'seg9', ['api', 'key'].join('_'),
  ].join('.')
  for (const value of [secret, [secret], { value: secret, keep: 'kept' }]) {
    const inner = JSON.stringify({ [key]: value, tail: 'KEEP' })
    const outer = JSON.stringify({ payload: inner, keep: true })
    const out = redactCredentials(outer)
    assert.equal(out.includes(secret), false)
    const parsed = JSON.parse(out) as { payload: string; keep: boolean }
    assert.equal(parsed.keep, true)
    assert.deepEqual(JSON.parse(parsed.payload), { [key]: '[REDACTED]', tail: 'KEEP' })
  }
})

test('escaped JSON binary fields are redacted without breaking nested JSON', () => {
  const inner = JSON.stringify({ base64: 'Q'.repeat(80), keep: 1 })
  const outer = JSON.stringify({ payload: inner, keep: true })
  const out = redactMedia(outer)
  assert.equal(out.includes('Q'.repeat(80)), false)
  const parsed = JSON.parse(out) as { payload: string; keep: boolean }
  assert.equal(parsed.keep, true)
  assert.deepEqual(JSON.parse(parsed.payload), { base64: '[media omitted]', keep: 1 })
})

test('quoted MIME parameters ending in commas and wrapped base64 payloads stay redacted', () => {
  const media = 'SGVsbG8='
  assert.equal(
    redactMediaDataUrls(`x data:text/plain;foo="a,";base64,${media} y`),
    'x [media omitted] y',
  )
  assert.equal(
    redactMedia(`x data:text/plain;foo="a,b,";base64,${media} y`),
    'x [media omitted] y',
  )
  const escaped = JSON.stringify({ url: `data:image/png;name="a,";base64,${media}`, keep: 1 })
  assert.deepEqual(JSON.parse(redactMediaDataUrls(escaped)), { url: '[media omitted]', keep: 1 })
  // A comma between separate JSON strings is still not a quoted MIME parameter.
  assert.equal(
    redactMediaDataUrls('["data:text/plain;foo=",";base64,SGVsbG8="]'),
    '["data:text/plain;foo=",";base64,SGVsbG8="]',
  )
  assert.equal(redactMediaDataUrls('data:image/png;base64,AAAA\nBBBB'), '[media omitted]')
  assert.equal(
    redactMediaDataUrls(`data:image/png;base64,${'A'.repeat(76)}\r\n${'B'.repeat(24)}`),
    '[media omitted]',
  )
  for (const next of ['done', 'true', 'code', '2024']) {
    assert.equal(
      redactMediaDataUrls(`data:image/png;base64,${png}\n${next}`),
      `[media omitted]\n${next}`,
    )
  }
  for (const next of [
    'internationalization',
    'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
    'Done2026',
    'ABCDEFGHIJKLMNOP',
    'ThisIsALongSentenceWithoutSpaces',
  ]) {
    assert.equal(
      redactMediaDataUrls(`data:image/png;base64,${png}\n${next}`),
      `[media omitted]\n${next}`,
    )
  }
  assert.equal(
    redactMediaDataUrls(`data:image/png;base64,${'A'.repeat(76)}\nYQ==`),
    '[media omitted]',
  )
  assert.equal(
    redactMediaDataUrls(`data:image/png;base64,${'A'.repeat(76)}\nEEEE=`),
    '[media omitted]',
  )
  assert.equal(
    redactMediaDataUrls(`data:image/png;base64,${'A'.repeat(76)}\nabcd==`),
    '[media omitted]',
  )
  assert.equal(
    redactMediaDataUrls(`data:image/png;base64,${'A'.repeat(76)}\nabcdefghijkl`),
    '[media omitted]\nabcdefghijkl',
  )
  assert.equal(
    redactMediaDataUrls(`data:image/png;base64,${'A'.repeat(76)}\nresponsibilities`),
    '[media omitted]\nresponsibilities',
  )
  assert.equal(
    redactMediaDataUrls(`data:image/png;base64,${'A'.repeat(76)}\nabcdEF12`),
    '[media omitted]',
  )
  assert.equal(
    redactMediaDataUrls(`data:image/png;base64,${'A'.repeat(76)}\nabcdEF12ghi`),
    '[media omitted]',
  )
  assert.equal(
    redactMediaDataUrls(`data:image/png;base64,${'A'.repeat(40)}\n${'B'.repeat(40)}`),
    `[media omitted]\n${'B'.repeat(40)}`,
  )
  assert.equal(
    redactMediaDataUrls(`data:image/png;base64,${'A'.repeat(60)}\n${'B'.repeat(20)}=`),
    '[media omitted]',
  )
  const pem = Array(4).fill('A'.repeat(64)).join('\n')
  assert.equal(
    redactMediaDataUrls(`data:image/png;base64,${'A'.repeat(92)}\n${pem}`),
    `[media omitted]\n${pem}`,
  )
  // A credential line after a wrapped URL is not mistaken for a base64 tail.
  assert.equal(
    redactMediaDataUrls(`data:image/png;base64,${'A'.repeat(76)}\npassword="value"`),
    '[media omitted]\npassword="value"',
  )
  for (const width of [40, 50, 58, 60, 100]) {
    const lines = ['A', 'B', 'C', 'D'].map((ch) => ch.repeat(width)).join('\n')
    assert.equal(
      redactMediaDataUrls(`data:image/png;base64,${lines}\nNEXT=line`),
      '[media omitted]\nNEXT=line',
      `width ${width}`,
    )
  }
  for (const next of ['done', 'true', 'code', 'done2026']) {
    assert.equal(
      redactMediaDataUrls(`data:image/png;base64,${'A'.repeat(76)}\n${next}`),
      `[media omitted]\n${next}`,
    )
  }
  assert.equal(
    redactMediaDataUrls(`data:image/png;base64,${'A'.repeat(76)}\ncode\ntrue`),
    '[media omitted]\ncode\ntrue',
  )
  const hash = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
  assert.equal(
    redactMediaDataUrls(`data:image/png;base64,${Array(3).fill('A'.repeat(76)).join('\n')}\n${hash}`),
    `[media omitted]\n${hash}`,
  )
  // Prose and key=value lines after a wrapped payload are not swallowed.
  assert.equal(
    redactMediaDataUrls(`data:image/png;base64,${media}\nNext line prose`),
    '[media omitted]\nNext line prose',
  )
  assert.equal(
    redactMediaDataUrls(`data:image/png;base64,${media}\npassword="value"`),
    '[media omitted]\npassword="value"',
  )
})

test('image payloads under unconsumed JSON keys are redacted from text fallback', (t) => {
  const f = paths(t)
  const output =
    `{"files":[{"path":"src/a.ts","text":"keep"}],"big":12345678901234567890,` +
    `"_meta":{"keep":true},"shot":{"type":"image","mimeType":"image/png","data":"${png}"}}`
  writeFileSync(
    f.sidecar,
    [
      JSON.stringify(hook('UserPromptSubmit', { prompt: 'inspect' })),
      JSON.stringify(
        hook('PostToolUse', { tool_use_id: 'call-shot', tool_name: 'Browser', tool_input: {}, tool_response: output }),
      ),
    ].join('\n') + '\n',
  )
  const blocks = readTranscript(f.home, session, f.sidecar).messages.flatMap((message) => message.blocks)
  const result = blocks.find((block) => block.type === 'result' && block.callID === 'call-shot')
  assert.ok(result && result.type === 'result')
  assert.equal(result.output.includes(png), false)
  assert.ok(result.output.includes('"data":"[media omitted]"'))
  assert.ok(result.output.includes('src/a.ts'))
  assert.ok(result.output.includes('12345678901234567890'))
  assert.ok(result.output.includes('"_meta":{"keep":true}'))
  assert.equal(blocks.filter((block) => block.type === 'image').length, 0)
})

test('hidden image fallback keeps ordinary data on other holders and redacts credentials', (t) => {
  const f = paths(t)
  const token = ['Zq7-', 'PLACE', '-HOLDER-x9'].join('')
  const auth = 'Author' + 'ization'
  const long = 'x'.repeat(5000)
  const output =
    `{"shot":{"type":"image","mimeType":"image/png","data":"${png}"},` +
    `"payload":{"data":"${long}","note":"keep"},` +
    `"log":"${auth}: Bearer ${token}","link":"data:text/plain;base64,SGVsbG8="}`
  const hookEvent = hook('PostToolUse', {
    tool_use_id: 'call-hidden',
    tool_name: 'Browser',
    tool_input: {},
    tool_response: output,
  })
  writeFileSync(f.sidecar, JSON.stringify(hookEvent) + '\n')
  const live = readTranscript(f.home, session, join(f.home, 'missing.jsonl'), hookEvent)
    .messages.flatMap((message) => message.blocks)
    .find((block) => block.type === 'result' && block.callID === 'call-hidden')
  assert.ok(live && live.type === 'result')
  assert.equal(live.output.includes(png), false)
  assert.ok(live.output.includes(long))
  assert.ok(live.output.includes('"note":"keep"'))
  assert.equal(live.output.includes(token), false)
  assert.equal(live.output.includes('data:text/plain;base64'), false)
  assert.ok(live.output.includes('"Authorization: Bearer [REDACTED]"'))

  for (const variant of [
    `{"files":[{"path":"src/a.ts"}],"thumb":{"mimeType":"image/png","data":"${png}"}}`,
    `{"thumb":{"mediaType":"image/png","data":"${png}"}}`,
    `{"shot":{"type":"image","\\u0064ata":"${png}"}}`,
  ]) {
    const event = hook('PostToolUse', {
      tool_use_id: 'call-variant',
      tool_name: 'Browser',
      tool_input: {},
      tool_response: variant,
    })
    const out = readTranscript(f.home, session, join(f.home, 'missing.jsonl'), event)
      .messages.flatMap((message) => message.blocks)
      .find((block) => block.type === 'result' && block.callID === 'call-variant')
    assert.ok(out && out.type === 'result', variant)
    assert.equal(out.output.includes(png), false, variant)
    assert.ok(out.output.includes('[media omitted]'), variant)
  }
})

test('failed image slots are backfilled from the newest omitted screenshot', (t) => {
  const f = paths(t)
  const shot = (id: string, data: string) =>
    hook('PostToolUse', {
      tool_use_id: id,
      tool_name: 'Browser',
      tool_input: {},
      tool_response: { content: [{ type: 'image', mimeType: 'image/png', data }] },
    })
  const events: Hook[] = [hook('UserPromptSubmit', { prompt: 'Review all screenshots.' })]
  events.push(shot('bad', 'data:image/png;base64,AAAA'))
  for (let i = 1; i <= 12; i++) events.push(shot(`shot-${i}`, png))
  writeFileSync(f.sidecar, events.map((event) => JSON.stringify(event)).join('\n') + '\n')
  const data = readTranscript(f.home, session, f.sidecar)
  const blocks = data.messages.flatMap((message) => message.blocks)
  const images = blocks.filter((block) => block.type === 'image')
  assert.equal(images.length, 12)
  assert.ok(images.every((image) => image.type === 'image' && image.mime === 'image/png' && image.data === png))
  const omitted = blocks.filter((block) => block.type === 'text' && block.text === '[Attachment omitted]')
  assert.equal(omitted.length, 1)
  const oldest = data.messages.find((message) =>
    message.blocks.some((block) => block.type === 'result' && block.callID === 'bad'),
  )
  assert.ok(oldest?.blocks.some((block) => block.type === 'text' && block.text === '[Attachment omitted]'))
  const backfilled = data.messages.find((message) =>
    message.blocks.some((block) => block.type === 'result' && block.callID === 'shot-11'),
  )
  assert.ok(backfilled?.blocks.some((block) => block.type === 'image' && block.data === png))
  assert.ok(data.messages.at(-1)?.blocks.some((block) => block.type === 'image' && block.data === png))
})

test('quoted comma params, escaped commas, wrapped payload edges, wrapped JSON binaries and hidden mime keys stay redacted', (t) => {
  const media = 'SGVsbG8='
  // Pure-comma and escaped-comma quoted MIME parameters are redacted in plain text and JSON objects.
  assert.equal(redactMediaDataUrls(`data:text/plain;name=",";base64,${media}`), '[media omitted]')
  assert.equal(redactMediaDataUrls(`data:text/plain;name="a\\,b";base64,${media}`), '[media omitted]')
  assert.deepEqual(
    JSON.parse(redactMediaDataUrls(JSON.stringify({ url: `data:text/plain;name=",";base64,${media}`, keep: 1 }))),
    { url: '[media omitted]', keep: 1 },
  )
  // JSON array string boundaries must not be bridged by a comma-only quoted parameter.
  assert.equal(
    redactMediaDataUrls('["data:text/plain;foo=",";base64,SGVsbG8="]'),
    '["data:text/plain;foo=",";base64,SGVsbG8="]',
  )
  const doubleArr = JSON.stringify({ payload: '["data:text/plain;foo=",";base64,SGVsbG8="]', keep: 1 })
  assert.equal(redactMediaDataUrls(doubleArr), doubleArr)

  // Non-multiple-of-4 uppercase constants and mismatched short words must not be swallowed after a wrapped data URL.
  for (const next of ['AUTHORIZATIONREQUIRED', 'AUTHENTICATIONREQUIRED']) {
    assert.equal(
      redactMediaDataUrls(`data:image/png;base64,${'A'.repeat(64)}\n${next}\nnext`),
      `[media omitted]\n${next}\nnext`,
      next,
    )
  }
  assert.equal(
    redactMediaDataUrls('data:text/plain;base64,QUFBAA\nDONE\nnext'),
    '[media omitted]\nDONE\nnext',
  )

  // Wrapped base64 inside a JSON binary field shorter than 4096 chars is redacted.
  const wrappedJson = JSON.stringify({ base64: `${'A'.repeat(76)}\n${'B'.repeat(76)}`, keep: 1 })
  const wrappedOut = redactMedia(wrappedJson)
  assert.equal(wrappedOut.includes('A'.repeat(20)), false)
  assert.equal(wrappedOut.includes('B'.repeat(20)), false)
  assert.deepEqual(JSON.parse(wrappedOut), { base64: '[media omitted]', keep: 1 })

  // Triple-encoded 4096-char payload ending with a backslash leaves a clean placeholder with no trailing backslash.
  const tri = JSON.stringify(JSON.stringify(JSON.stringify({ base64: 'x'.repeat(4096) + '\\' })))
  const triOut = redactMedia(tri)
  assert.equal(triOut.includes('x'.repeat(100)), false)
  assert.deepEqual(JSON.parse(JSON.parse(JSON.parse(triOut))), { base64: '[media omitted]' })

  // Hidden image JSON using `mime` (not just `mimeType`/`mediaType`) redacts `data` in the live reader.
  const f = paths(t)
  const secretData = 'E'.repeat(120)
  for (const [callID, tool_response] of [
    ['mime-str', JSON.stringify({ hidden: { mime: 'image/png', data: secretData } })],
    ['mime-obj', { hidden: { mime: 'image/png', data: secretData } }],
  ] as const) {
    const event = hook('PostToolUse', {
      tool_use_id: callID,
      tool_name: 'Browser',
      tool_input: {},
      tool_response,
    })
    const out = readTranscript(f.home, session, join(f.home, 'missing.jsonl'), event)
      .messages.flatMap((message) => message.blocks)
      .find((block) => block.type === 'result' && block.callID === callID)
    assert.ok(out && out.type === 'result', callID)
    assert.equal(out.output.includes('E'.repeat(100)), false, callID)
    assert.ok(out.output.includes('[media omitted]'), callID)
  }
})

test('P0-1: redactMedia stays linear on bare backslash runs and matches reference escaped-JSON binary semantics', () => {
  // Main timing case: bare backslash run (no trailing key) must stay linear (< 250 ms at 200k).
  const bare200k = '\\'.repeat(200_000)
  const tBare = performance.now()
  assert.equal(redactMedia(bare200k), bare200k)
  const bareMs = performance.now() - tBare
  assert.ok(bareMs < 250, `200k bare backslashes took ${bareMs.toFixed(1)}ms (budget < 250ms)`)

  // Secondary timing case: long run followed by a fake head.
  const fakeHead = '\\'.repeat(100_000) + '\\"base64\\":\\"AAAA\\"'
  const tFake = performance.now()
  assert.equal(redactMedia(fakeHead), fakeHead)
  assert.ok(performance.now() - tFake < 250)

  const b64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/ABCDEFGH'
  // Maximal-run semantics: k=4 immediately before `"base64\"` is rejected outright (not retried as k=3).
  for (const rejected of [
    `\\\\\\\\"base64\\\\\\":\\\\\\"${b64}\\\\\\"`,
    `\\\\\\\\"base64\\\\":\\\\"${b64}\\\\"`,
    `\\\\\\"base64\\":\\"${b64}\\"`,
    `\\\\"base64\\\\":\\\\"${b64}\\\\"`,
    `\\\\\\\\\\"base64\\\\\\\\\\":\\\\\\\\\\"${b64}\\\\\\\\\\"`,
    'C:\\\\Users\\\\dev\\\\base64\\\\file.txt',
    '\\"base64\\":\\"hello world\\"',
    '\\"blob\\":\\"short\\"',
  ]) {
    assert.equal(redactMedia(rejected), rejected, rejected)
  }

  // Case-insensitive keys and valid 2^L - 1 depths (k = 1, 3, 7) are redacted cleanly.
  for (const valid of [
    `\\"BASE64\\":\\"${b64}\\"`,
    `\\"Blob\\":\\"${b64}\\"`,
    `\\"DaTaUrL\\" \t:\n \\"${b64}\\"`,
    JSON.stringify(JSON.stringify(JSON.stringify({ DataUrl: b64, keep: 'ok' }))),
    JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify({ base64: b64, keep: 'ok' })))),
  ]) {
    const out = redactMedia(valid)
    assert.equal(out.includes(b64), false, valid)
    assert.ok(out.includes('[media omitted]'), valid)
  }

  // Differential equivalence against the original regex-based reference implementation
  // on curated tricky shapes plus a fixed-seed corpus (seed 0x20261228).
  const refBase64Body = /^[A-Za-z0-9+/]{64,}={0,2}$/
  const refHead = /(\\+)"(?:base64|blob|dataUrl)(\\+)"\s*:\s*(\\+)"/gi
  const refIsBinary = (raw: string, k: number) => {
    if (raw.length >= 4096) return true
    const nlSlashes = k + 1
    const compact = raw.replace(/(\\+)([rn])|\s+/g, (m, sl: string | undefined) =>
      !sl || sl.length === nlSlashes ? '' : m,
    )
    return refBase64Body.test(compact)
  }
  const refEscaped = (text: string): string => {
    refHead.lastIndex = 0
    const spans: Array<{ start: number; end: number }> = []
    for (let match = refHead.exec(text); match; match = refHead.exec(text)) {
      const k = match[1]!.length
      if (match[2]!.length !== k || match[3]!.length !== k || k < 1 || ((k + 1) & k) !== 0) continue
      const unit = 2 * (k + 1)
      const valStart = match.index + match[0].length
      let i = valStart
      let valEnd = -1
      let after = -1
      while (i < text.length) {
        const ch = text[i]
        if (ch === '\r' || ch === '\n' || ch === '"') break
        if (ch !== '\\') {
          i++
          continue
        }
        let slashes = 0
        while (i + slashes < text.length && text[i + slashes] === '\\') slashes++
        if (text[i + slashes] === '"') {
          const mod = slashes % unit
          if (mod === k) {
            valEnd = i + slashes - k
            after = i + slashes + 1
            break
          }
          if (mod === 2 * k + 1) {
            i += slashes + 1
            continue
          }
          break
        }
        i += slashes
      }
      if (valEnd < 0) continue
      if (!refIsBinary(text.slice(valStart, valEnd), k)) {
        refHead.lastIndex = after
        continue
      }
      spans.push({ start: valStart, end: valEnd })
      refHead.lastIndex = after
    }
    if (!spans.length) return text
    let out = ''
    let copied = 0
    for (const s of spans) {
      out += text.slice(copied, s.start) + '[media omitted]'
      copied = s.end
    }
    return out + text.slice(copied)
  }

  let seed = 0x20261228
  const nextRand = () => {
    seed = (seed + 0x6d2b79f5) >>> 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(nextRand() * arr.length)]!
  const keys = ['base64', 'BASE64', 'blob', 'Blob', 'dataUrl', 'DataUrl'] as const
  const ws = ['', ' ', '\t', '\n', '\r\n', '\u00A0'] as const
  const ks = [1, 1, 2, 3, 3, 4, 5, 7] as const
  const bodies = [b64, b64 + '\\\\n' + b64, 'short', '', 'unclosed\nnext', 'x'.repeat(4096) + '\\\\'] as const
  const corpus: string[] = [
    `\\\\\\\\"base64\\\\":\\\\"base64\\":\\"${b64}\\"`,
    `\\\\\\"base64\\":\\"base64\\":\\"${b64}\\"`,
    `\\"base64\\":\\"short\\",\\"blob\\":\\"${b64}\\"`,
    `\\"base64\\":\\"unclosed \\"blob\\":\\"${b64}\\"`,
    `\\"base64\\":\\"unclosed\n\\"dataUrl\\":\\"${b64}\\"`,
    JSON.stringify(JSON.stringify({ base64: `${b64}\n${b64}` })),
    JSON.stringify(JSON.stringify(JSON.stringify({ base64: 'x'.repeat(4096) + '\\' }))),
  ]
  for (let i = 0; i < 800; i++) {
    const segs = 1 + Math.floor(nextRand() * 3)
    let sample = ''
    for (let j = 0; j < segs; j++) {
      const k1 = pick(ks)
      const k2 = nextRand() < 0.75 ? k1 : pick(ks)
      const k3 = nextRand() < 0.75 ? k1 : pick(ks)
      const k4 = nextRand() < 0.8 ? k1 : pick(ks)
      sample +=
        '\\'.repeat(k1) +
        '"' +
        pick(keys) +
        '\\'.repeat(k2) +
        '"' +
        pick(ws) +
        ':' +
        pick(ws) +
        '\\'.repeat(k3) +
        '"' +
        pick(bodies) +
        '\\'.repeat(k4) +
        '"' +
        pick([',', '}', '\n', ' '])
    }
    corpus.push(sample)
  }
  let redactedHits = 0
  for (const sample of corpus) {
    const expected = refEscaped(sample)
    assert.equal(redactMedia(sample), expected, sample)
    if (expected !== sample) redactedHits++
  }
  assert.ok(redactedHits >= 100, `expected >= 100 differential hits, got ${redactedHits}`)
})

test('P0-6: multi-depth JSON escaped credentials redact cleanly across depths 1 to 4 while preserving depth-1, even-backslash, and lone-backslash baselines', () => {
  const secret = 'SuperSecretDepthVal987'
  const seeds: ReadonlyArray<[string, Record<string, unknown>]> = [
    ['json api_key', { api_key: secret, keep: 'ok' }],
    ['json password', { password: secret, keep: 'ok' }],
    ['json Auth Basic', { headers: { Authorization: `Basic ${secret}` }, keep: 'ok' }],
    ['json Auth OAuth', { headers: { Authorization: `OAuth oauth_signature="${secret}"` }, keep: 'ok' }],
    ['json Auth Digest', { headers: { Authorization: `Digest username="u", response="${secret}"` }, keep: 'ok' }],
    ['json Auth Bearer', { headers: { Authorization: `Bearer ${secret}` }, keep: 'ok' }],
    ['json container object', { api_key: { nested: secret }, keep: 'ok' }],
    ['json container array', { api_key: [secret, 'tail'], keep: 'ok' }],
    ['json standalone Bearer', { note: `Bearer ${secret}`, keep: 'ok' }],
    ['shell export api_key', { command: `export api_key="${secret}"`, keep: 'ok' }],
    ['shell export PASSWORD', { command: `export PASSWORD="${secret}"`, keep: 'ok' }],
    ['shell export Auth Basic', { command: `export Authorization="Basic ${secret}"`, keep: 'ok' }],
    ['shell export Auth OAuth', { command: `export Authorization="OAuth sig=\\"${secret}\\""`, keep: 'ok' }],
    [
      'shell export Auth Digest',
      { command: `export Authorization="Digest username=\\"u\\", response=\\"${secret}\\""`, keep: 'ok' },
    ],
    ['shell export Auth Bearer', { command: `export Authorization="Bearer ${secret}"`, keep: 'ok' }],
    ['shell unquoted Auth Basic', { command: `curl -H Authorization: Basic ${secret} https://x`, keep: 'ok' }],
    ['shell unquoted Auth OAuth', { command: `curl -H Authorization: OAuth sig="${secret}" https://x`, keep: 'ok' }],
    [
      'shell unquoted Auth Digest',
      { command: `curl -H Authorization: Digest username="u", response="${secret}" https://x`, keep: 'ok' },
    ],
    ['shell unquoted Auth Bearer', { command: `curl -H Authorization: Bearer ${secret} https://x`, keep: 'ok' }],
    ['escaped newline password', { log: `line1\npassword=${secret}`, keep: 'ok' }],
    ['escaped newline api_key', { log: `line1\napi_key=${secret}`, keep: 'ok' }],
    ['escaped newline Bearer', { log: `line1\nBearer ${secret}`, keep: 'ok' }],
  ]

  for (const [label, seed] of seeds) {
    let encoded = JSON.stringify(seed)
    for (let depth = 1; depth <= 4; depth++) {
      const out = redactCredentials(encoded)
      assert.equal(out.includes(secret), false, `${label} depth=${depth}: ${out}`)
      assert.ok(out.includes('[REDACTED]'), `${label} depth=${depth}: ${out}`)
      // Idempotency across a second pass and valid multi-level JSON preservation.
      assert.equal(redactCredentials(out), out, `${label} depth=${depth} not idempotent`)
      let decoded: unknown = out
      for (let d = 0; d < depth; d++) decoded = JSON.parse(decoded as string)
      assert.equal((decoded as { keep: string }).keep, 'ok', `${label} depth=${depth}`)
      encoded = JSON.stringify(encoded)
    }
  }

  // Depth-4 (15-backslash) unquoted parameterized header with prefix text and escaped newline
  // exercise createQuoteTracker's `nextK <= 15` stack push directly (4 stringification layers
  // around the JSON string so its inner quotes carry 2^4 - 1 = 15 backslashes).
  let depth4Prefixed = JSON.stringify({ command: `echo x && Authorization: OAuth sig=${secret}`, keep: 'ok' })
  let depth4EscNl = JSON.stringify({ log: `line1\npassword=${secret}`, keep: 'ok' })
  for (let d = 1; d <= 5; d++) {
    const out = redactCredentials(depth4Prefixed)
    assert.equal(out.includes(secret), false, `prefixed OAuth layer=${d}: ${out}`)
    assert.ok(out.includes('[REDACTED]'), `prefixed OAuth layer=${d}: ${out}`)
    let decoded: unknown = out
    for (let k = 0; k < d; k++) decoded = JSON.parse(decoded as string)
    assert.equal((decoded as { keep: string }).keep, 'ok', `prefixed OAuth layer=${d}`)
    depth4Prefixed = JSON.stringify(depth4Prefixed)

    const nlOut = redactCredentials(depth4EscNl)
    assert.equal(nlOut.includes(secret), false, `escaped newline layer=${d}: ${nlOut}`)
    let nlDecoded: unknown = nlOut
    for (let k = 0; k < d; k++) nlDecoded = JSON.parse(nlDecoded as string)
    assert.equal((nlDecoded as { keep: string }).keep, 'ok', `escaped newline layer=${d}`)
    depth4EscNl = JSON.stringify(depth4EscNl)
  }

  // Hand-shaped depth-2 (3), depth-3 (7), and depth-4 (15) forms
  // leave zero residual plaintext immediately after [REDACTED].
  for (const [input, expected] of [
    [String.raw`api_key=\\\"KEYSECRET\\\"`, String.raw`api_key=\\\"[REDACTED]\\\"`],
    [String.raw`password=\\\"PWSECRET\\\"`, String.raw`password=\\\"[REDACTED]\\\"`],
    [String.raw`Authorization=\\\"Basic dXNlcjpwYXNzSECRET\\\"`, String.raw`Authorization=\\\"[REDACTED]\\\"`],
    [String.raw`Authorization=\\\"OAuth sig=SIGSECRET\\\"`, String.raw`Authorization=\\\"[REDACTED]\\\"`],
    [String.raw`Authorization=\\\"Bearer TOKSECRET\\\"`, String.raw`Authorization=\\\"[REDACTED]\\\"`],
    [
      String.raw`Authorization=\\\"Digest username=\"x\", response=\"RESPSECRET\"\\\"`,
      String.raw`Authorization=\\\"[REDACTED]\\\"`,
    ],
    [
      String.raw`{\\\"api_key\\\":\\\"KEYSECRET\\\",\\\"region\\\":\\\"us\\\"}`,
      String.raw`{\\\"api_key\\\":\\\"[REDACTED]\\\",\\\"region\\\":\\\"us\\\"}`,
    ],
    [String.raw`api_key=\\\\\\\"DEPTH3SECRET\\\\\\\"`, String.raw`api_key=\\\\\\\"[REDACTED]\\\\\\\"`],
    [String.raw`Authorization=\\\\\\\"Basic DEPTH3BASIC\\\\\\\"`, String.raw`Authorization=\\\\\\\"[REDACTED]\\\\\\\"`],
    [
      `api_key=${'\\'.repeat(15)}"DEPTH4SECRET${'\\'.repeat(15)}"`,
      `api_key=${'\\'.repeat(15)}"[REDACTED]${'\\'.repeat(15)}"`,
    ],
  ] as const) {
    assert.equal(redactCredentials(input), expected, input)
  }

  // Pin every `isOuterQuoteAt` call site across depths 1 and 2: direct outer quote,
  // `}` + outer quote, `, <number>` / `, true` / `, "<str>"` + outer quote, and unclosed
  // escaped JSON containers in `scanJsonContainer` before an outer closing quote.
  for (const depth of [1, 2]) {
    let direct = JSON.stringify(`Authorization: OAuth sig=${secret}`)
    let braced = JSON.stringify({ h: `Authorization: OAuth sig=${secret}` })
    let afterNum = JSON.stringify(`{"a":"Authorization: OAuth sig=${secret}", 42`)
    let afterBool = JSON.stringify(`{"a":"Authorization: OAuth sig=${secret}", true`)
    let afterStr = JSON.stringify(`{"a":"Authorization: OAuth sig=${secret}", "next"`)
    let unclosedObj = JSON.stringify({ outer: `{"api_key": {"k": "${secret}"`, keep: 'ok' })
    for (let d = 1; d < depth; d++) {
      direct = JSON.stringify(direct)
      braced = JSON.stringify(braced)
      afterNum = JSON.stringify(afterNum)
      afterBool = JSON.stringify(afterBool)
      afterStr = JSON.stringify(afterStr)
      unclosedObj = JSON.stringify(unclosedObj)
    }
    const directOut = redactCredentials(direct)
    assert.equal(directOut.includes(secret), false)
    let dv: unknown = directOut
    for (let d = 0; d < depth; d++) dv = JSON.parse(dv as string)
    assert.equal(dv, 'Authorization: OAuth [REDACTED]', `direct outer quote d=${depth}`)

    const bracedOut = redactCredentials(braced)
    assert.equal(bracedOut.includes(secret), false)
    let bv: unknown = bracedOut
    for (let d = 0; d < depth; d++) bv = JSON.parse(bv as string)
    assert.deepEqual(bv, { h: 'Authorization: OAuth [REDACTED]' }, `braced outer quote d=${depth}`)

    for (const [tag, raw, keepTail] of [
      ['afterNum', afterNum, ', 42'],
      ['afterBool', afterBool, ', true'],
      ['afterStr', afterStr, ', "next"'],
    ] as const) {
      const out = redactCredentials(raw)
      assert.equal(out.includes(secret), false, `${tag} d=${depth}`)
      let v: unknown = out
      for (let d = 0; d < depth; d++) v = JSON.parse(v as string)
      assert.equal(v, `{"a":"Authorization: OAuth [REDACTED]"${keepTail}`, `${tag} d=${depth}`)
    }

    const unclosedOut = redactCredentials(unclosedObj)
    assert.equal(unclosedOut.includes(secret), false, `unclosed container d=${depth}`)
    let uv: unknown = unclosedOut
    for (let d = 0; d < depth; d++) uv = JSON.parse(uv as string)
    assert.equal((uv as { keep: string }).keep, 'ok', `unclosed container kept sibling d=${depth}`)
  }

  // Reverse: depth-1 `\"` forms keep exact existing behavior.
  assert.equal(
    redactCredentials(String.raw`Authorization=\"OAuth sig=SIGSECRET\"`),
    String.raw`Authorization=\"[REDACTED]\"`,
  )
  assert.equal(redactCredentials(String.raw`api_key=\"KEYSECRET\"`), String.raw`api_key=\"[REDACTED]\"`)

  // Reverse: even-backslash runs (`\\"`, `\\\\"`) preserve recorded HEAD baseline outputs verbatim.
  for (const [input, expected] of [
    [String.raw`api_key=\\"KEYSECRET\\"`, String.raw`api_key=[REDACTED]"KEYSECRET\\"`],
    [String.raw`{"api_key":\\"KEYSECRET\\"}`, String.raw`{"api_key":"[REDACTED]""KEYSECRET\\"}`],
    [String.raw`api_key=\\\\"KEYSECRET\\\\"`, String.raw`api_key=[REDACTED]"KEYSECRET\\\\"`],
    [String.raw`password=\\"PWSECRET\\"`, String.raw`password=[REDACTED]"PWSECRET\\"`],
    [String.raw`Authorization=\\"Basic dXNlcjpwYXNz\\"`, String.raw`Authorization=[REDACTED]"Basic dXNlcjpwYXNz\\"`],
    [String.raw`{"path":"C:\\","api_key":"KEYSECRET"}`, String.raw`{"path":"C:\\","api_key":"[REDACTED]"}`],
  ] as const) {
    assert.equal(redactCredentials(input), expected, input)
  }

  // Exhaustive 0..8 backslash-run sweep before key quote across Authorization, api_key, password:
  // r=0 closes an empty quoted string (`"KEY="`), while r=1..8 (both odd and even) must redact cleanly.
  const sweepSecret = 'SWEEP_SECRET_42'
  for (const key of ['Authorization', 'api_key', 'password']) {
    for (let r = 0; r <= 8; r++) {
      const prefix = '\\'.repeat(r)
      for (const closed of [false, true]) {
        const input = `${prefix}"${key}="${sweepSecret}${closed ? '"' : ''}`
        const out = redactCredentials(input)
        if (r === 0) {
          assert.equal(out, input, `r=0 empty string baseline key=${key} closed=${closed}`)
        } else {
          assert.equal(out, `${prefix}"${key}="[REDACTED]"`, `key=${key} run=${r} closed=${closed}`)
          if ((r & 1) === 0) {
            const splitAt = r + 5
            const chunkOut = redactParts([input.slice(0, splitAt), input.slice(splitAt)])
              .map((p) => p.text)
              .join('')
            assert.equal(chunkOut.includes(sweepSecret), false, `chunk key=${key} run=${r} closed=${closed}`)
            const escValInput = `${prefix}"${key}=\\"${sweepSecret}\\"`
            assert.equal(
              redactCredentials(escValInput),
              `${prefix}"${key}=\\"[REDACTED]\\"`,
              `escVal key=${key} run=${r}`,
            )
          }
        }
      }
    }
  }

  // Alphanumeric token immediately before `\\\"key="` must not downgrade `\\\"` into an unescaped enclosing `"`.
  const alphaBeforeTriple = `x-api-key=\tC:\\\\CANARY1\\\\\\"client_secret=",CANARY1=${sweepSecret}`
  assert.equal(redactCredentials(alphaBeforeTriple).includes(sweepSecret), false, alphaBeforeTriple)

  // Lone backslash before separator and trailing lone backslash in BARE keep exact HEAD behavior.
  assert.equal(redactCredentials(String.raw`api_key\=${sweepSecret}`), String.raw`api_key\=[REDACTED]`)
  assert.equal(redactCredentials(String.raw`password\: ${sweepSecret}`), String.raw`password\: [REDACTED]`)
  assert.equal(
    redactCredentials(String.raw`C:\Users\dev && password\=${sweepSecret}`),
    String.raw`C:\Users\dev && password\=[REDACTED]`,
  )
  assert.equal(redactCredentials(`Bearer ${sweepSecret}\\`), 'Bearer [REDACTED]')
  assert.equal(redactCredentials(`Bearer ${sweepSecret}\\ next`), 'Bearer [REDACTED] next')

  // Cross-chunk depth-2/3 escaped values and custom-callback diffSpans on depth-2/3 quoted replacements.
  for (const parts of [
    [String.raw`export api_key=\\\"SEC`, String.raw`RET999\\\"`],
    [String.raw`export api_key=\\\\\\\"SEC`, String.raw`RET999\\\\\\\"`],
    [String.raw`"{\"api_key\": \"SEC`, String.raw`RET999\"}"`],
  ]) {
    const out = redactParts(parts).map((p) => p.text).join('')
    assert.equal(out.includes('SECRET999'), false, JSON.stringify(parts))
  }
  const d2Container = JSON.stringify(JSON.stringify({ api_key: { nested: secret }, keep: 'ok' }))
  const d3Container = JSON.stringify(JSON.stringify(JSON.stringify({ api_key: { nested: secret }, keep: 'ok' })))
  assert.ok(diffSpans(d2Container, redactCredentials(d2Container)) !== null)
  assert.ok(diffSpans(d3Container, redactCredentials(d3Container)) !== null)
})

test('P0-6: depth 2-4 nested credential keys, same/shallower-depth containers, and split backslash runs redact without regression', () => {
  const s = 'NESTED_SECRET_77'

  // Bare nested credential key names (including schemes, containers, spaces around `=`/`:`, and depth-3/chains).
  for (const [input, expected] of [
    [`"{\\\\\\"api_key\\\\\\": x-api-key: ${s}}"`, `"{\\\\\\"api_key\\\\\\": x-api-key: [REDACTED]}"`],
    [`"{\\\\\\"password\\\\\\": Authorization: ${s}}"`, `"{\\\\\\"password\\\\\\": Authorization: [REDACTED]}"`],
    [`"{\\\\\\"api_key\\\\\\": api_key = ${s}}"`, `"{\\\\\\"api_key\\\\\\": api_key = [REDACTED]}"`],
    [`"{\\\\\\"api_key\\\\\\": x-api-key:Bearer ${s}}"`, `"{\\\\\\"api_key\\\\\\": x-api-key:Bearer [REDACTED]}"`],
    [`"{\\\\\\"api_key\\\\\\": x-api-key:Basic ${s}}"`, `"{\\\\\\"api_key\\\\\\": x-api-key:Basic [REDACTED]}"`],
    [
      `"{\\\\\\"api_key\\\\\\": x-api-key:OAuth sig=${s}}"`,
      `"{\\\\\\"api_key\\\\\\": x-api-key:OAuth [REDACTED]}"`,
    ],
    [
      `"{\\\\\\"api_key\\\\\\": x-api-key:{"inner":"${s}"}}"`,
      `"{\\\\\\"api_key\\\\\\": x-api-key:[REDACTED]}"`,
    ],
    [
      `"{\\\\\\"api_key\\\\\\": Authorization: Digest a=1, response=${s}}"`,
      `"{\\\\\\"api_key\\\\\\": Authorization: Digest [REDACTED]"`,
    ],
    [
      `"{\\\\\\"api_key\\\\\\": password: x-api-key: ${s}}"`,
      `"{\\\\\\"api_key\\\\\\": password: x-api-key: [REDACTED]}"`,
    ],
    [
      `"{\\\\\\\\\\\\\\"api_key\\\\\\\\\\\\\\": x-api-key: ${s}}"`,
      `"{\\\\\\\\\\\\\\"api_key\\\\\\\\\\\\\\": x-api-key: [REDACTED]}"`,
    ],
  ] as const) {
    const out = redactCredentials(input)
    assert.equal(out, expected, input)
    assert.equal(redactCredentials(out), out, `idempotent: ${input}`)
  }

  // Quoted nested credential keys after depth-2 outer keys (both collectNamedSpans & collectParameterizedSpans).
  for (const input of [
    `"{\\\\\\"api_key\\\\\\": \\"x-api-key\\": \\"${s}\\"}"`,
    `"{\\\\\\"api_key\\\\\\": "x-api-key": "${s}"}"`,
    `"{\\\\\\"Authorization\\\\\\": \\"x-api-key\\": \\"${s}\\"}"`,
    `"{\\\\\\"api_key\\\\\\": \\\\\\"x-api-key\\\\\\": \\\\\\"${s}\\\\\\"}"`,
  ]) {
    const out = redactCredentials(input)
    assert.equal(out.includes(s), false, `${input} -> ${out}`)
    assert.ok(out.includes('x-api-key'), `${input} -> ${out}`)
  }

  // Chunked splits across nested key name, separator, and value.
  for (const parts of [
    [`"{\\\\\\"api_key\\\\\\": x`, `-api-key: ${s}}"`],
    [`"{\\\\\\"api_key\\\\\\": x-api-key: `, `${s}}"`],
    [`"{\\\\\\"api_key\\\\\\": \\"x-api-key\\"`, `: \\"${s}\\"}"`],
    [`"{\\\\\\"Authorization\\\\\\": \\"x-api-key\\": `, `\\"${s}\\"}"`],
  ]) {
    const joined = redactParts(parts).map((p) => p.text).join('')
    assert.equal(joined.includes(s), false, `${JSON.stringify(parts)} -> ${joined}`)
  }

  // Contrast / reverse: real auth schemes (`Basic`, `Api_Key`) and values that merely look like a key name without a following value still redact.
  assert.equal(
    redactCredentials(`"{\\\\\\"authorization\\\\\\": Basic ${s}}"`),
    `"{\\\\\\"authorization\\\\\\": \\\\\\"Basic [REDACTED]\\\\\\"}"`,
  )
  assert.equal(
    redactCredentials(`"{\\\\\\"authorization\\\\\\": Api_Key ${s}}"`),
    `"{\\\\\\"authorization\\\\\\": \\\\\\"Api_Key [REDACTED]\\\\\\"}"`,
  )
  assert.equal(
    redactCredentials('{"api_key": "password", "keep": "ok"}'),
    '{"api_key": "[REDACTED]", "keep": "ok"}',
  )
  assert.equal(redactCredentials('api_key: password'), 'api_key: [REDACTED]')
  assert.equal(redactCredentials('api_key: password:'), 'api_key: [REDACTED]')

  // Finding #1 (rework): quoted value whose body begins with `credential-key + sep + {` or `[`
  // with inner quotes at the SAME depth or SHALLOWER depth must not swallow the inner key name
  // and leave the inner container/secret exposed. Covers api_key / password / Authorization x : / = x depths 2..4.
  const bs = (n: number) => '\\'.repeat(n)
  for (const outerKey of ['api_key', 'password', 'Authorization']) {
    for (const outerSep of [': ', ' = ']) {
      for (const depth of [2, 3, 4]) {
        const k = (1 << depth) - 1
        const q = `${bs(k)}"`
        const shallowerQ = `${bs((1 << (depth - 1)) - 1)}"`
        for (const variant of [
          `"{${q}${outerKey}${q}${outerSep}${q}x-api-key:{${q}inner${q}:${q}${s}${q}}}"`,
          `"{${outerKey}${outerSep}${q}x-api-key:{${q}inner${q}:${q}${s}${q}}${shallowerQ}}"`,
          `"{${outerKey}${outerSep}${q}x-api-key:[${q}${s}${q}]}"`,
          `"{${outerKey}${outerSep}${q}x-api-key:{${shallowerQ}inner${shallowerQ}:${shallowerQ}${s}${shallowerQ}}}"`,
          `"{${outerKey}${outerSep}${q}x-api-key:[${shallowerQ}${s}${shallowerQ}]}"`,
          `"{${outerKey}${outerSep}${q}x-api-key:${q}${s}${q}${q}}"`,
        ]) {
          const out = redactCredentials(variant)
          assert.equal(out.includes(s), false, `${outerKey}${outerSep}d=${depth}: ${out}`)
          assert.equal(redactCredentials(out), out, `idempotent ${outerKey}${outerSep}d=${depth}`)
        }
      }
    }
  }
  // Exact probe22b shapes (pre-escaped inner quotes stringified twice & raw same-depth depth-2).
  for (const probe22bShape of [
    JSON.stringify(JSON.stringify(`{api_key: \\"x-api-key:{\\"inner\\":\\"${s}\\"}"}`)),
    `"{\\\\\\\"api_key\\\\\\\": \\\\\\\"x-api-key:{\\\\\\\"inner\\\\\\\":\\\\\\\"${s}\\\\\\\"}"`,
  ]) {
    const out = redactCredentials(probe22bShape)
    assert.equal(out.includes(s), false, `${probe22bShape} -> ${out}`)
  }
  // False-positive contrast: ordinary quoted values that end cleanly before whitespace or `}` stay intact.
  assert.equal(redactCredentials('api_key="x-api-key:" next_word'), 'api_key="[REDACTED]" next_word')
  assert.equal(redactCredentials('api_key="x-api-key:{" next_word'), 'api_key="[REDACTED]" next_word')
  assert.equal(redactCredentials('{"api_key": "x-api-key:{"}'), '{"api_key": "[REDACTED]"}')
  assert.equal(redactCredentials(`{"api_key": "x-api-key: ${s}"}`), '{"api_key": "[REDACTED]"}')

  // Finding #2 (rework): splitting a 3-backslash run (`\\\`) inside a depth-1 OAuth/Digest
  // value as 1+2, 2+1, or 3+0 must yield identical redaction across all three `afterBreak` modes,
  // `custom` callbacks, and `keys`.
  const splitOAuth = JSON.stringify(
    JSON.stringify({ headers: { Authorization: `OAuth oauth_signature="${s}"` }, keep: 'ok' }),
  )
  const splitDigest = JSON.stringify(
    JSON.stringify({ headers: { Authorization: `Digest realm="r", response="${s}"` }, keep: 'ok' }),
  )
  const oauthCut = splitOAuth.indexOf('\\\\"', splitOAuth.indexOf('oauth_signature'))
  const digestCut = splitDigest.indexOf('\\\\"', splitDigest.indexOf('response'))
  for (const [label, src, cut] of [
    ['OAuth', splitOAuth, oauthCut],
    ['Digest', splitDigest, digestCut],
  ] as const) {
    const expected = redactCredentials(src)
    for (const [splitName, idx] of [
      ['1+2', cut + 1],
      ['2+1', cut + 2],
      ['3+0', cut + 3],
    ] as const) {
      const parts = [src.slice(0, idx), src.slice(idx)]
      for (const afterBreak of [undefined, [false], [true]] as const) {
        const joined = redactParts(parts, { afterBreak }).map((p) => p.text).join('')
        assert.equal(joined, expected, `${label} ${splitName} ab=${JSON.stringify(afterBreak)}`)
        assert.equal(joined.includes(s), false, `${label} ${splitName} leaked`)
      }
      // Non-tautological `custom` and `keys` checks: target a separate token (`extra`)
      // embedded in `keep` so built-in backslash-split redaction of `s` is independently
      // verified alongside `custom` and `keys`.
      const extra = `CUSTOM_SPLIT_TOKEN_${label}`
      const srcWithExtra = JSON.stringify(
        JSON.stringify({
          headers: {
            Authorization:
              label === 'OAuth' ? `OAuth oauth_signature="${s}"` : `Digest realm="r", response="${s}"`,
          },
          keep: extra,
        }),
      )
      const extraCut = srcWithExtra.indexOf(
        '\\\\"',
        srcWithExtra.indexOf(label === 'OAuth' ? 'oauth_signature' : 'response'),
      )
      const extraParts = [srcWithExtra.slice(0, extraCut + (idx - cut)), srcWithExtra.slice(extraCut + (idx - cut))]
      const expectedExtra = redactCredentials(srcWithExtra)
      const customOut = redactParts(extraParts, {
        custom: (t) => t.replaceAll(extra, '[R]'),
        afterBreak: [false],
      })
        .map((p) => p.text)
        .join('')
      assert.equal(customOut, expectedExtra.replaceAll(extra, '[R]'), `${label} ${splitName} custom`)
      assert.equal(customOut.includes(s), false, `${label} ${splitName} custom leaked built-in secret`)
      assert.equal(customOut.includes(extra), false, `${label} ${splitName} custom leaked extra token`)
      const keysOut = redactParts(extraParts, { keys: [extra], afterBreak: [false] })
        .map((p) => p.text)
        .join('')
      assert.equal(keysOut, expectedExtra.replaceAll(extra, '[REDACTED]'), `${label} ${splitName} keys`)
      assert.equal(keysOut.includes(s), false, `${label} ${splitName} keys leaked built-in secret`)
      assert.equal(keysOut.includes(extra), false, `${label} ${splitName} keys leaked extra token`)
    }
  }
})

test('P0-2: secretKey and structured transcript ingestion scrub Cookie / Set-Cookie leaves while preserving non-secret cookie identifiers', (t) => {
  // Channel 1: exact cookie / set-cookie spellings and prefixed variants match; non-secret names & camelCase methods do not.
  for (const pos of [
    'cookie',
    'Cookie',
    'COOKIE',
    'set-cookie',
    'Set-Cookie',
    'SET-COOKIE',
    'set_cookie',
    'Set_Cookie',
    'SET_COOKIE',
    'x-cookie',
    'x-set-cookie',
    'X_Set_Cookie',
    'req.cookie',
    'headers.set-cookie',
    'http_set_cookie',
    'session_cookie',
  ]) {
    assert.equal(secretKey.test(pos), true, `expected secretKey true: ${pos}`)
  }
  for (const neg of [
    'cookie_banner',
    'cookieConsent',
    'cookie_policy',
    'max_cookie_size',
    'enable_cookies',
    'cookies.txt',
    'cookies',
    'setCookie',
    'SetCookie',
    'getCookie',
    'readCookie',
    'cookieJar',
    'setcookie',
    'mycookie',
  ]) {
    assert.equal(secretKey.test(neg), false, `expected secretKey false: ${neg}`)
  }

  // Live structured transcript ingestion (`tool_input` and object `tool_response`) scrubs Channel 1 leaves.
  const f = paths(t)
  const s1 = 'LEAF_COOKIE_111'
  const s2 = 'LEAF_COOKIE_222'
  const s3 = 'LEAF_COOKIE_333'
  const s4 = 'LEAF_COOKIE_444'
  const event = hook('PostToolUse', {
    tool_use_id: 'call-cookie-leaf',
    tool_name: 'HttpClient',
    tool_input: {
      headers: {
        Cookie: `sid=${s1}`,
        'x-cookie': s2,
      },
      cookie_banner: true,
      setCookie: 'keep-method-name',
    },
    tool_response: {
      headers: {
        'Set-Cookie': [`sid=${s3}; Path=/; HttpOnly`, `csrf=${s4}; Secure`],
        Set_Cookie: `raw=${s4}`,
      },
      cookieConsent: false,
      max_cookie_size: 4096,
      enable_cookies: true,
    },
  })
  const blocks = readTranscript(f.home, session, join(f.home, 'missing.jsonl'), event).messages.flatMap(
    (message) => message.blocks,
  )
  const callBlock = blocks.find((b) => b.type === 'call' && b.callID === 'call-cookie-leaf')
  const resBlock = blocks.find((b) => b.type === 'result' && b.callID === 'call-cookie-leaf')
  assert.ok(callBlock && callBlock.type === 'call')
  assert.ok(resBlock && resBlock.type === 'result')
  const callJson = JSON.stringify(callBlock.input)
  for (const sec of [s1, s2, s3, s4]) {
    assert.equal(callJson.includes(sec), false, `tool_input leaked ${sec}`)
    assert.equal(resBlock.output.includes(sec), false, `tool_response leaked ${sec}`)
  }
  assert.deepEqual(callBlock.input, {
    headers: { Cookie: '[REDACTED]', 'x-cookie': '[REDACTED]' },
    cookie_banner: true,
    setCookie: 'keep-method-name',
  })
  assert.deepEqual(JSON.parse(resBlock.output), {
    headers: { 'Set-Cookie': '[REDACTED]', Set_Cookie: '[REDACTED]' },
    cookieConsent: false,
    max_cookie_size: 4096,
    enable_cookies: true,
  })
})

test('P0-2: Channel 2 quoted values and JSON arrays redact Cookie / Set-Cookie across depths 0 to 4 without false positives', () => {
  const s1 = 'CH2_SECRET_111'
  const s2 = 'CH2_SECRET_222'

  // Direct quoted strings, JS/TS objects, document.cookie, YAML quoted scalar, JSON/JS arrays, nested quoted key.
  for (const [input, expected] of [
    [`{"cookie": "sid=${s1}; csrftoken=${s2}"}`, '{"cookie": "[REDACTED]"}'],
    [`{"Set-Cookie": "sid=${s1}; Path=/; HttpOnly"}`, '{"Set-Cookie": "[REDACTED]"}'],
    [`{"set_cookie": "${s1}"}`, '{"set_cookie": "[REDACTED]"}'],
    [`{"x-cookie": "${s1}"}`, '{"x-cookie": "[REDACTED]"}'],
    [`{"Set-Cookie": ["sid=${s1}; Path=/", "csrf=${s2}; HttpOnly"]}`, '{"Set-Cookie": "[REDACTED]"}'],
    [`headers: { Cookie: "sid=${s1}" }`, 'headers: { Cookie: "[REDACTED]" }'],
    [`headers: { 'Set-Cookie': ['sid=${s1}', 'csrf=${s2}'] }`, "headers: { 'Set-Cookie': '[REDACTED]' }"],
    [`document.cookie = "sid=${s1}; path=/"`, 'document.cookie = "[REDACTED]"'],
    [`headers.cookie = '${s1}'`, "headers.cookie = '[REDACTED]'"],
    [`Cookie: "sid=${s1}; Path=/"`, 'Cookie: "[REDACTED]"'],
    [`Set-Cookie: [\n  "sid=${s1}",\n  "csrf=${s2}"\n]`, 'Set-Cookie: [REDACTED]'],
    [`{"api_key": "cookie": "${s1}"}`, '{"api_key": "cookie": "[REDACTED]"}'],
  ] as const) {
    const out = redactCredentials(input)
    assert.equal(out, expected, input)
    assert.equal(redactCredentials(out), out, `idempotent: ${input}`)
    assert.ok(diffSpans(input, out) !== null, `diffSpans null: ${input}`)
  }

  // Depth 1..4 JSON.stringify ladder preserves valid JSON & sibling fields at every nesting level.
  const seeds: ReadonlyArray<Record<string, unknown>> = [
    { cookie: `sid=${s1}; csrf=${s2}`, keep: 'ok' },
    { 'Set-Cookie': [`sid=${s1}; Path=/`, `csrf=${s2}; HttpOnly`], keep: 'ok' },
    { Set_Cookie: `sid=${s1}`, keep: 'ok' },
    { headers: { Cookie: `sid=${s1}` }, keep: 'ok' },
    { js: `document.cookie = "sid=${s1}; path=/"`, keep: 'ok' },
    { yaml: `Cookie: "sid=${s1}; Path=/"`, keep: 'ok' },
    { nested: `{"api_key": "cookie": "${s1}"}`, keep: 'ok' },
  ]
  for (const seed of seeds) {
    let encoded = JSON.stringify(seed)
    for (let depth = 1; depth <= 4; depth++) {
      const out = redactCredentials(encoded)
      assert.equal(out.includes(s1), false, `depth=${depth} leaked s1: ${out}`)
      assert.equal(out.includes(s2), false, `depth=${depth} leaked s2: ${out}`)
      assert.equal(redactCredentials(out), out, `depth=${depth} idempotent: ${out}`)
      let decoded: unknown = out
      for (let d = 0; d < depth; d++) decoded = JSON.parse(decoded as string)
      assert.equal((decoded as { keep: string }).keep, 'ok', `depth=${depth} lost keep`)
      assert.ok(diffSpans(encoded, out) !== null, `depth=${depth} diffSpans null`)
      encoded = JSON.stringify(encoded)
    }
  }

  // 0..8 backslash sweep before quoted cookie keys matches P0-6 baseline rules.
  for (const key of ['cookie', 'Set-Cookie', 'set_cookie', 'x-cookie']) {
    for (let r = 0; r <= 8; r++) {
      const prefix = '\\'.repeat(r)
      const input = `${prefix}"${key}="${s1}"`
      const out = redactCredentials(input)
      if (r === 0) assert.equal(out, input, `r=0 empty string baseline: ${input}`)
      else assert.equal(out.includes(s1), false, `key=${key} r=${r} leaked: ${out}`)
    }
  }

  // Channel 2 reverse cases: unquoted expressions, types, object literals, YAML blocks, camelCase methods, plural keys.
  for (const keep of [
    'interface Req { cookie: Cookie }',
    'interface Session { cookie: Cookie | undefined; id: string }',
    'const cookie = await jar.get(url);',
    'headers.cookie = readCookie(req);',
    'const opts = { cookie: cookieValue, accept: acceptValue };',
    'const cfg = {\n  cookie: {\n    secure: true,\n    httpOnly: true,\n  },\n}',
    'session:\n  cookie:\n    secure: true\n  rolling: true',
    'session:\n  cookie:\n    "secure": true\n  rolling: true',
    '{"cookie": true, "keep": 1}',
    '{"label": "Set-Cookie:"}',
    'const x = { setCookie: "not-a-header", getCookie: "also-kept" };',
    'cookies: "chocolate chip"',
    'cookie_banner: "shown"',
    'enable_cookies: "true"',
  ]) {
    assert.equal(redactCredentials(keep), keep, `false positive on: ${keep}`)
  }
})

test('Step 2: KNOWN_SECRET_CORE covers real vendor secret prefixes across bare text, JSON depths 1-4, and redactParts without code identifier false positives', () => {
  // Assemble synthetic vendor-shaped test fixtures at runtime so static secret
  // scanners (e.g. GitHub Push Protection) do not flag test literals.
  const vendorSecrets: ReadonlyArray<readonly [string, string]> = [
    ['stripe-live', ['sk', 'live', '51AbCdEfGhIjKlMnOpQrStUvWx'].join('_')],
    ['stripe-test', ['sk', 'test', '51ZyXwVuTsRqPoNmLkJiHgFeDc'].join('_')],
    ['stripe-hyphen-compat', ['sk', 'live', 'AbCdEf1234567890'].join('-')],
    ['huggingface', ['hf', 'AbCdEfGhIjKlMnOpQrStUvWxYz123456'].join('_')],
    ['tavily-plain', ['tvly', 'AbCdEfGhIjKlMnOpQrStUvWx1234'].join('-')],
    ['tavily-dev', ['tvly', 'dev', 'AbCdEfGhIjKlMnOpQrStUvWx1234'].join('-')],
    ['tavily-prod', ['tvly', 'prod', 'AbCdEfGhIjKlMnOpQrStUvWx1234'].join('-')],
    ['groq', ['gsk', 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'].join('_')],
    ['perplexity', ['pplx', '0123456789abcdef0123456789abcdef'].join('-')],
    ['webhook-secret', ['whsec', 'AbCdEfGhIjKlMnOpQrStUvWx01234567'].join('_')],
    ['notion-legacy-43', ['secret', 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789aBcDeFg'].join('_')],
    ['notion-legacy-32', ['secret', '0123456789abcdefABCDEF0123456789'].join('_')],
    ['notion-ntn', ['ntn', '1234567890AbCdEfGhIjKlMnOpQrStUv'].join('_')],
    ['vercel', ['vercel', 'AbCdEfGhIjKlMnOpQrStUvWx0123'].join('_')],
    ['firecrawl', ['fc', '0123456789abcdef0123456789abcdef'].join('-')],
    ['replicate', ['r8', 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'].join('_')],
  ]

  for (const [label, sec] of vendorSecrets) {
    // Bare text and neutral variable assignment
    assert.equal(redactCredentials(`value ${sec} end`), 'value [REDACTED] end', `${label} bare`)
    assert.equal(redactCredentials(`NEUTRAL_VAR=${sec}`), 'NEUTRAL_VAR=[REDACTED]', `${label} env`)
    assert.equal(redactCredentials(redactCredentials(sec)), '[REDACTED]', `${label} idempotent`)

    // Depth 1..4 JSON.stringify ladder
    let encoded = JSON.stringify({ neutral: sec, keep: 'ok' })
    for (let depth = 1; depth <= 4; depth++) {
      const out = redactCredentials(encoded)
      assert.equal(out.includes(sec), false, `${label} depth=${depth} leaked`)
      let decoded: unknown = out
      for (let d = 0; d < depth; d++) decoded = JSON.parse(decoded as string)
      assert.deepEqual(decoded, { neutral: '[REDACTED]', keep: 'ok' }, `${label} depth=${depth} json`)
      encoded = JSON.stringify(encoded)
    }

    // Cross-chunk split inside redactParts
    const cut = Math.floor(sec.length / 2)
    const parts = redactParts(['prefix ', sec.slice(0, cut), sec.slice(cut), ' tail'])
    const joined = parts.map((p) => p.text).join('')
    assert.equal(joined.includes(sec), false, `${label} redactParts leaked`)
    assert.ok(joined.includes('[REDACTED]'), `${label} redactParts missing marker`)
    assert.ok(joined.includes('tail'), `${label} redactParts ate tail`)
  }

  // Anti-false-positive: snake_case / kebab-case identifiers, CSS classes, short bodies, glued left boundary.
  for (const keep of [
    'secret_key_value_configuration_name',
    'secret_databaseConnectionString',
    'secret_short12345',
    'fc-daygrid-event-harness-wrapper',
    'fc-toolbar-chunk',
    'fc-scrollgrid',
    'fc-short1234567890',
    'r8_proguard_mapping_output_file',
    'r8_minifierConfig',
    'r8_short12345',
    'hf_model_cache_directory_path',
    'hf_getTokenizerConfig',
    'hf_short12345',
    'vercel_deployment_preview_url',
    'vercel_short123',
    'whsec_placeholder_value_name',
    'whsec_short123',
    'gsk_init_context_handler',
    'pplx-client-config-loader',
    'sk_live_short',
    'sk_live_foo_bar_baz_qux_quux',
    'sk_test_short',
    'ntn_short123',
    'tvly-short',
    ['myhf', 'AbCdEfGhIjKlMnOpQrStUvWxYz123456'].join('_'),
    ['afc', '0123456789abcdef0123456789abcdef'].join('-'),
    ['xr8', 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'].join('_'),
  ]) {
    assert.equal(redactCredentials(keep), keep, `false positive on vendor prefix: ${keep}`)
  }
})

test('Step 2: generic *_SECRET / *_TOKEN / *_KEY suffixes stay aligned across secretKey and free text while excluding non-credential fields and preserving Option B bare token', (t) => {
  const sec = 'GENERIC_SUFFIX_VAL_9876'

  const positives = [
    'JWT_SECRET',
    'APP_TOKEN',
    'SOMETHING_KEY',
    'OPENAI_KEY',
    'STRIPE_WEBHOOK_SECRET',
    'MY_SERVICE_TOKEN',
    'x-app-token',
    'x-webhook-secret',
    'service-key',
    'config.jwt_secret',
    'aws_access_key',
    'ssh_key',
    'csrf_token',
    'VERCEL_TOKEN',
    'HF_TOKEN',
    'NOTION_SECRET',
    'REPLICATE_TOKEN',
  ]
  for (const key of positives) {
    assert.equal(secretKey.test(key), true, `secretKey should match ${key}`)
    for (const sample of [
      `${key}=${sec}`,
      `${key}: "${sec}"`,
      JSON.stringify({ [key]: sec, keep: 'ok' }),
    ]) {
      const out = redactCredentials(sample)
      assert.equal(out.includes(sec), false, `text path leaked ${key}: ${sample}`)
      assert.ok(out.includes('[REDACTED]'), `text path missing marker ${key}: ${sample}`)
    }
    // Depth 1..4 JSON ladder for representative keys
    if (key === 'JWT_SECRET' || key === 'APP_TOKEN' || key === 'SOMETHING_KEY') {
      let encoded = JSON.stringify({ [key]: sec, keep: 'ok' })
      for (let depth = 1; depth <= 4; depth++) {
        const out = redactCredentials(encoded)
        assert.equal(out.includes(sec), false, `${key} depth=${depth} leaked`)
        let decoded: unknown = out
        for (let d = 0; d < depth; d++) decoded = JSON.parse(decoded as string)
        assert.deepEqual(decoded, { [key]: '[REDACTED]', keep: 'ok' }, `${key} depth=${depth}`)
        encoded = JSON.stringify(encoded)
      }
    }
  }
  // Long property name stays matched and linear on structured secretKey.
  assert.equal(secretKey.test(`${'a'.repeat(40)}_secret`), true)
  assert.equal(secretKey.test(`${'a'.repeat(40)}_token`), true)
  assert.equal(secretKey.test(`${'a'.repeat(40)}_key`), true)

  // Non-credential exclusions (both bare and prefixed, underscore and hyphen) + Option B bare token.
  const negatives = [
    'sort_key',
    'sort-key',
    'public_key',
    'public-key',
    'user_public_key',
    'ssh_public_key',
    'primary_key',
    'db.primary_key',
    'foreign_key',
    'partition_key',
    'cache_key',
    'x-cache-key',
    'idempotency_key',
    'x-idempotency-key',
    'routing_key',
    'storage_key',
    'object_key',
    'file_key',
    'bucket_key',
    'aws_s3_key',
    'react_key',
    'hash_key',
    'range_key',
    'sec-websocket-key',
    'next_token',
    'api_next_token',
    'page_token',
    'continuation_token',
    'cursor_token',
    'sync_token',
    'cancel_token',
    'cancellation_token',
    'abort_token',
    'max_tokens',
    'input_tokens',
    'output_tokens',
    'cached_tokens',
    'prompt_tokens',
    'total_tokens',
    'stop_token',
    'mask_token',
    'design_token',
    '10-token',
    '3100-token',
    'non_secret',
    'non-secret',
    'no_secret',
    'is_secret',
    'has_secret',
    'is_key',
    'has_key',
    // Option B: bare token and dot-accessed properties stay untouched in transcript path
    'token',
    'TOKEN',
    'config.token',
    'entry.key',
    'key',
    'secret',
  ]
  for (const key of negatives) {
    assert.equal(secretKey.test(key), false, `secretKey false positive on ${key}`)
    for (const sample of [
      `${key}=plain_public_val`,
      `${key}: "plain_public_val"`,
      JSON.stringify({ [key]: 'plain_public_val' }),
    ]) {
      assert.equal(redactCredentials(sample), sample, `text path false positive on ${key}: ${sample}`)
    }
  }

  // Multi-chunk redactParts preserves exclusions even when split right at `_key` / `_token`.
  assert.deepEqual(
    redactParts(['sort', '_key = "asc"']).map((p) => p.text),
    ['sort', '_key = "asc"'],
  )
  assert.deepEqual(
    redactParts(['user_public', '_key = "ssh-ed25519"']).map((p) => p.text),
    ['user_public', '_key = "ssh-ed25519"'],
  )
  assert.deepEqual(
    redactParts(['next', '_token = "cursor_123"']).map((p) => p.text),
    ['next', '_token = "cursor_123"'],
  )
  const splitSecret = redactParts(['JWT', `_SECRET=${sec}`]).map((p) => p.text).join('')
  assert.equal(splitSecret.includes(sec), false)
  assert.ok(splitSecret.includes('[REDACTED]'))

  // Structured transcript ingestion honors the same secretKey positive/negative matrix.
  const f = fixture(t)
  f.message('s2', 0, assistant)
  f.part('s2', 0, {
    type: 'tool',
    tool: 'Read',
    callID: 'step2-structured',
    state: {
      status: 'completed',
      input: {
        JWT_SECRET: sec,
        APP_TOKEN: sec,
        OPENAI_KEY: sec,
        sort_key: 'asc',
        public_key: 'ssh-ed25519-pub',
        next_token: 'cursor_xyz',
        max_tokens: 4096,
        token: 'opaque_bare_kept_12345',
      },
      output: 'ok',
    },
  })
  const blocks = readTranscript(f.home, session, join(f.home, 'missing.jsonl')).messages.flatMap(
    (message) => message.blocks,
  )
  const callBlock = blocks.find((b) => b.type === 'call' && b.callID === 'step2-structured')
  assert.ok(callBlock && callBlock.type === 'call')
  assert.deepEqual(callBlock.input, {
    JWT_SECRET: '[REDACTED]',
    APP_TOKEN: '[REDACTED]',
    OPENAI_KEY: '[REDACTED]',
    sort_key: 'asc',
    public_key: 'ssh-ed25519-pub',
    next_token: 'cursor_xyz',
    max_tokens: 4096,
    token: 'opaque_bare_kept_12345',
  })
})

test('Step 3 (anchors): validCloseQuote, nestedQuotedCredentialDeferPos closed-value guard, and hasNlBeforeVal gating are pinned by behavior assertions', () => {
  // 1. `validCloseQuote`: even backslash runs before `"` (`\\"`, `\\\\"`) represent escaped
  // literal backslashes followed by a real quote, NOT an escaped close quote on a key name.
  for (const keep of [
    'path="C:\\\\api_key\\\\": "keep_value"',
    'path="C:\\\\api_key\\\\\\\\": "keep_value"',
    'path="C:\\\\Authorization\\\\": Digest realm="keep"',
    'path="C:\\\\Authorization\\\\\\\\": OAuth realm="keep"',
  ]) {
    assert.equal(redactCredentials(keep), keep, `validCloseQuote false positive on: ${keep}`)
  }
  // Positive contrast: odd 2^L - 1 backslash counts (`\"` k=1, `\\\"` k=3) still redact.
  assert.equal(
    redactCredentials('{\\"api_key\\": \\"VALID_ODD_K1\\"}'),
    '{\\"api_key\\": \\"[REDACTED]\\"}',
  )
  assert.equal(
    redactCredentials('{\\\\\\"api_key\\\\\\": \\\\\\"VALID_ODD_K3\\\\\\"}'),
    '{\\\\\\"api_key\\\\\\": \\\\\\"[REDACTED]\\\\\\"}',
  )

  // 2. `nestedQuotedCredentialDeferPos` Case 2 (`isTruncatedValue`): when a nested key head
  // inside an outer quoted value already has a complete closed value (even if followed by
  // non-delimiter text), do NOT defer—the outer key redacts the entire quoted body cleanly.
  assert.equal(
    redactCredentials('api_key: "x-api-key:SECRET1"trailing_text'),
    'api_key: "[REDACTED]"trailing_text',
  )
  assert.equal(
    redactCredentials('api_key: "x-api-key:{\\"a\\":1}"trailing_text'),
    'api_key: "[REDACTED]"trailing_text',
  )
  // Positive contrast: an unclosed container inside an escaped outer quote DOES defer so
  // the nested key redacts the full container instead of stopping at the inner quote.
  assert.equal(
    redactCredentials('api_key: \\"x-api-key:{\\"inner\\":\\"SECRET2\\"}\\"'),
    'api_key: \\"x-api-key:[REDACTED]\\"',
  )

  // 3. `collectNamedSpans` `hasNlBeforeVal` gating: an unclosed quote on a later line under
  // a YAML `cookie:` mapping key must NOT trigger `unclosedAt` across the newline, in either
  // single-string or multi-chunk `redactParts` mode.
  const yamlUnclosed = 'session:\n  cookie:\n    "unclosed_yaml_line\n  keep: true'
  assert.equal(redactCredentials(yamlUnclosed), yamlUnclosed)
  assert.deepEqual(
    redactParts(['session:', '  cookie:', '    "unclosed_yaml_line', '  keep: true']).map((p) => p.text),
    ['session:', '  cookie:', '    "unclosed_yaml_line', '  keep: true'],
  )
  // Positive same-line contrast: unclosed quote on the same line as `cookie:` DOES redact.
  assert.equal(
    redactCredentials('cookie: "unclosed_secret_val\nkeep: true'),
    'cookie: "[REDACTED]"\nkeep: true',
  )
})

test('Step 3 (union): mergeSpans rank tie-breaking, balanced quote preservation, two-pass idempotency, and diffSpans invariants', () => {
  const sk = ['sk', 'live', '51Step3MergeRank1234567890'].join('_')
  const hf = ['hf', 'Step3MergeRankToken1234567890abcd'].join('_')

  // 1. Same-range collision (`a.start === b.start && a.end === b.end`): quoted & scheme-prefixed
  // replacements take precedence over bare `[REDACTED]`, preserving valid JSON & idempotency.
  const jsonBareVendor = `{"api_key": ${sk}}`
  const jsonBareVendorOut = redactCredentials(jsonBareVendor)
  assert.equal(jsonBareVendorOut, '{"api_key": "[REDACTED]"}')
  assert.equal(redactCredentials(jsonBareVendorOut), jsonBareVendorOut, 'same-range JSON prop must be 2-pass idempotent')
  assert.notEqual(diffSpans(jsonBareVendor, jsonBareVendorOut), null, 'diffSpans must accept same-range JSON prop')

  const depth1BareVendor = JSON.stringify(jsonBareVendor)
  const depth1BareVendorOut = redactCredentials(depth1BareVendor)
  assert.equal(depth1BareVendorOut, JSON.stringify('{"api_key": "[REDACTED]"}'))
  assert.equal(redactCredentials(depth1BareVendorOut), depth1BareVendorOut)
  assert.notEqual(diffSpans(depth1BareVendor, depth1BareVendorOut), null)

  const jsonBareBearer = `{"Authorization": Bearer ${sk}}`
  const jsonBareBearerOut = redactCredentials(jsonBareBearer)
  assert.equal(jsonBareBearerOut, '{"Authorization": "Bearer [REDACTED]"}')
  assert.notEqual(diffSpans(jsonBareBearer, jsonBareBearerOut), null)

  const unclosedVendor = `{"api_key": "${sk}`
  const unclosedVendorOut = redactCredentials(unclosedVendor)
  assert.equal(unclosedVendorOut, '{"api_key": "[REDACTED]"')
  assert.equal(redactCredentials(unclosedVendorOut), unclosedVendorOut, 'same-range unclosed trailing quote must be 2-pass idempotent')
  assert.notEqual(diffSpans(unclosedVendor, unclosedVendorOut), null)

  // 2. Partial overlap (`next.start < cur.end && next.end > cur.end`):
  // (a) Trailing-quote (`unclosedAt`) overlapping a bare span extending past `cur.end` without a
  // closing quote at `next.end` keeps the trailing quote so pass 2 stays idempotent and diffSpans parses.
  const trailingNoClose = 'api_key="Authorization: Digest a=1,\n  b=SECRET_PARTIAL_1\nnext'
  const trailingNoCloseOut = redactCredentials(trailingNoClose)
  assert.equal(trailingNoCloseOut, 'api_key="[REDACTED]"\nnext')
  assert.equal(redactCredentials(trailingNoCloseOut), trailingNoCloseOut)
  assert.notEqual(diffSpans(trailingNoClose, trailingNoCloseOut), null)

  // (b) Trailing-quote overlapping a bare span that reaches an existing closing quote at `next.end`
  // must NOT emit a duplicate `""` quote.
  const trailingWithClose = 'password="Authorization: Digest a=1,\n  b=SECRET_PARTIAL_2" tail'
  const trailingWithCloseOut = redactCredentials(trailingWithClose)
  assert.equal(trailingWithCloseOut, 'password="[REDACTED]" tail')
  assert.equal(redactCredentials(trailingWithCloseOut), trailingWithCloseOut)
  assert.notEqual(diffSpans(trailingWithClose, trailingWithCloseOut), null)

  // (c) `isBalancedLaterChunkQuote` trailing quote in `redactParts` overlapping a bare span across chunks.
  const laterChunkParts = redactParts(['api_key="Authorization: Digest a=1,\n  b=SECRET_PARTIAL_3', 'keep="quoted"'])
  const laterChunkJoined = laterChunkParts.map((p) => p.text).join('\n')
  assert.equal(laterChunkJoined.includes('SECRET_PARTIAL_3'), false)
  assert.ok(laterChunkJoined.includes('keep="quoted"'))
  assert.equal(redactCredentials(laterChunkJoined), laterChunkJoined)

  // (d) Quoted left + bare right partial overlap (`next.end > cur.end`): must NEVER splice an
  // unbalanced leading quote like `"[REDACTED]`; falls back to bare `[REDACTED]` so `diffSpans` works.
  const quotedBareOverlap = '{"Authorization": Digest a=1,\n  b=SECRET_PARTIAL_4}'
  const quotedBareOverlapOut = redactCredentials(quotedBareOverlap)
  assert.equal(quotedBareOverlapOut, '{"Authorization": [REDACTED]')
  assert.equal(quotedBareOverlapOut.includes('"[REDACTED]') && !quotedBareOverlapOut.includes('"[REDACTED]"'), false)
  assert.notEqual(diffSpans(quotedBareOverlap, quotedBareOverlapOut), null)

  // 3. Single-chunk `redactParts([text])` matches single-string `redactCredentials(text)` exactly.
  for (const text of [
    jsonBareVendor,
    depth1BareVendor,
    trailingNoClose,
    trailingWithClose,
    `NEUTRAL=${hf}\nJWT_SECRET=S3_JWT_VAL\nSORT_KEY=asc`,
    'Authorization: OAuth a=1\n  api_key =\nS3_NEXTLINE_SECRET',
  ]) {
    assert.deepEqual(redactParts([text]), [{ text: redactCredentials(text), absorbed: false }])
  }
})
