import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { artifactLoader } from './artifact-loader.ts'
import type { Hook, Message, Transcript } from './types.ts'

type Main = { provider: string; model: string; effort?: string }
type ReadResult = Transcript & { source: 'sqlite' | 'sidecar'; main?: Main }
type ObjectData = Record<string, unknown>
type Blocks = Message['blocks']
const MAX_REASON = 32_768
const MAX_INPUT = 32_768
const MAX_OUTPUT = 65_536
const MAX_FILE_TEXT = 32_768
const MAX_ROW = 8 * 1024 * 1024
const MAX_SIDECAR = 16 * 1024 * 1024

function object(value: unknown): ObjectData {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as ObjectData) : {}
}
function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}
function clip(text: string, limit: number): string {
  const note = '\n[truncated]'
  return text.length <= limit ? text : text.slice(0, limit - note.length) + note
}
function serialized(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value ?? '') ?? ''
  } catch {
    return '[unavailable]'
  }
}
function toolInput(value: unknown): unknown {
  const raw = serialized(value)
  return raw.length > MAX_INPUT ? clip(raw, MAX_INPUT) : (value ?? {})
}
function result(name: string, callID: string, output: unknown, error: boolean): Blocks[number] {
  return {
    type: 'result',
    name,
    callID,
    output: clip(serialized(output), MAX_OUTPUT),
    ...(error ? { error } : {}),
  }
}

function snapshot<T>(home: string, read: (db: DatabaseSync) => T): T | undefined {
  const url = pathToFileURL(join(home, 'cli', 'db', 'db.sqlite'))
  url.searchParams.set('mode', 'ro')
  try {
    const db = new DatabaseSync(url.href, { readOnly: true })
    try {
      // Deferred read transaction: all SELECTs see the same committed WAL snapshot.
      db.exec('BEGIN')
      return read(db)
    } finally {
      db.close()
    }
  } catch {
    // Never log SQLite errors, row contents, or paths from the host.
    return undefined
  }
}

// The host stores completed compactions as compact_summary messages. A timeline
// alone may still be running or failed. Do not scan tool payloads on each Post.
export function probe(
  home: string,
  id: string,
): { first: string; count: number; marker: string } | undefined {
  return snapshot(home, (db) => probeSession(db, id))
}

function probeSession(db: DatabaseSync, id: string) {
  const row = db
    .prepare(
      `SELECT count(*) AS n,
        (SELECT id FROM message WHERE session_id = ?
         ORDER BY sequence IS NULL, sequence, time_created, rowid LIMIT 1) AS first,
        (SELECT m.id FROM message m WHERE m.session_id = ? AND CASE
          WHEN json_extract(m.data, '$.semantics.kind') = 'compact_summary'
            OR json_type(m.data, '$.summary') = 'true'
            OR json_extract(m.data, '$.summary.title') = 'Compact summary' THEN 1
          WHEN coalesce(json_extract(m.data, '$.semantics.kind'), '') IN ('', 'timeline_event') THEN EXISTS (
            SELECT 1 FROM part p WHERE p.session_id = m.session_id AND p.message_id = m.id
              AND CASE WHEN json_valid(p.data) THEN json_extract(p.data, '$.type') = 'compaction'
                AND coalesce(json_extract(p.data, '$.timelineStatus'), 'completed') = 'completed' END)
          ELSE 0 END
         ORDER BY m.sequence IS NULL DESC, m.sequence DESC, m.time_created DESC, m.rowid DESC LIMIT 1) AS marker
      FROM message WHERE session_id = ?`,
    )
    .all(id, id, id)[0]
  if (!row?.n) return
  return { first: str(row.first), count: Number(row.n), marker: str(row.marker) }
}

// The resident hook server reuses a read-only handle. Each .all() exhausts its
// single SELECT, ending the implicit transaction before the dispatcher returns.
export class CompactionReader {
  private db?: DatabaseSync
  private ino?: bigint
  sample(home: string, id: string) {
    try {
      const file = join(home, 'cli', 'db', 'db.sqlite')
      const stat = statSync(file, { bigint: true, throwIfNoEntry: false })
      if (!stat || stat.ino !== this.ino) this.close()
      if (!stat) return
      if (!this.db) {
        const url = pathToFileURL(file)
        url.searchParams.set('mode', 'ro')
        this.db = new DatabaseSync(url.href, { readOnly: true })
        this.ino = stat.ino
      }
      return probeSession(this.db, id)
    } catch {
      this.close()
      return
    }
  }
  close() {
    this.db?.close()
    this.db = undefined
  }
}

function selection(value: unknown): Main | undefined {
  const data = object(value)
  const provider = str(data.providerId)
  const model = str(data.modelId)
  const effort =
    str(object(data.options).reasoningLevel) || str(data.reasoningLevel) || str(data.thoughtLevel)
  if (provider && model) return { provider, model, ...(effort ? { effort } : {}) }
}

function systemTexts(snapshot: ObjectData): string[] {
  if (snapshot.cleared || !Array.isArray(snapshot.system)) return []
  return snapshot.system
    .flatMap((item) => {
      if (typeof item === 'string') return [item]
      const { role, content } = object(item)
      if (role !== 'system') return []
      if (typeof content === 'string') return [content]
      if (!Array.isArray(content)) return []
      return content.flatMap((block) => (object(block).type === 'text' ? [str(object(block).text)] : []))
    })
    .filter(Boolean)
}

function orderParts(parts: ObjectData[]): ObjectData[] {
  // Retried tools can have several part ids for one call. Only the last survives.
  const latest = new Map(parts.filter((p) => p.type === 'tool').map((p) => [p.callID, p]))
  const active = parts.filter((p) => p.type !== 'tool' || latest.get(p.callID) === p)
  const isBlock = (p: ObjectData) => p.type === 'text' || p.type === 'reasoning' || p.type === 'tool'
  const blocks = active.filter(isBlock)
  const indexed = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
  if (blocks.every((p) => indexed(p.blockIndex))) {
    blocks.sort((a, b) => Number(a.blockIndex) - Number(b.blockIndex))
    let i = 0
    return active.map((p) => (isBlock(p) ? blocks[i++]! : p))
  }
  const tools = active.filter((p) => p.type === 'tool')
  if (!tools.every((p) => indexed(p.declarationIndex))) return active
  tools.sort((a, b) => Number(a.declarationIndex) - Number(b.declarationIndex))
  let i = 0
  return active.map((p) => (p.type === 'tool' ? tools[i++]! : p))
}

// Retain only bounded references while reading the WAL. Resolve them after close().
function imageQueue() {
  const pending: { blocks: Blocks; index: number; mime: string; url: string }[] = []
  let remaining = 32 * 1024 * 1024
  function file(blocks: Blocks, part: ObjectData) {
    const metadata = object(part.metadata)
    const mime = str(part.mime)
    const reference = metadata.storageKind === 'local_ref' && str(metadata.pathReferenceText)
    const preview = reference || (mime.startsWith('text/') && str(object(metadata.preview).text))
    const label = clip(str(part.filename) || mime || 'file', 256)
    const index = blocks.length
    blocks.push({
      type: 'text',
      text: preview ? clip(preview, MAX_FILE_TEXT) : `[Attachment omitted: ${label}]`,
    })
    if (preview || !mime.startsWith('image/')) return
    const original = str(part.url)
    const url = original.startsWith('data:') ? original : str(metadata.artifactUri) || original
    if (!url || url.length > remaining || (!url.startsWith('data:') && !url.startsWith('zcode-artifact://')))
      return
    remaining -= url.length
    pending.push({ blocks, index, mime, url })
  }
  function resolve(home: string, id: string) {
    const load = artifactLoader(home, id)
    for (const { blocks, index, mime, url } of pending) {
      const image = load(mime, url)
      if (image) blocks[index] = image
    }
  }
  return { file, resolve }
}

type Images = ReturnType<typeof imageQueue>
function project(id: string, info: ObjectData, parts: ObjectData[], images: Images): Message[] {
  const role = info.role
  if (role !== 'assistant' && role !== 'user') throw new Error('Unknown message schema')
  const blocks: Blocks = []
  const results: Blocks = []
  const semantics = object(info.semantics)
  const synthetic =
    role === 'user' &&
    (semantics.kind === 'compact_summary' ||
      semantics.kind === 'system_reminder' ||
      (semantics.origin !== 'real_user' &&
        (semantics.origin != null ||
          info.synthetic === true ||
          info.visibility === 'model-only' ||
          parts.every((p) => p.synthetic === true))))
  for (const part of role === 'assistant' ? orderParts(parts) : parts) {
    if (part.type === 'text' && str(part.text)) blocks.push({ type: 'text', text: str(part.text) })
    if (part.type === 'file') images.file(blocks, part)
    if (role !== 'assistant') continue
    if (part.type === 'reasoning' && str(part.text))
      blocks.push({ type: 'reasoning', text: clip(str(part.text), MAX_REASON) })
    if (part.type !== 'tool') continue
    const state = object(part.state)
    const name = str(part.tool)
    const callID = str(part.callID)
    if (
      !name ||
      !callID ||
      !['pending', 'running', 'completed', 'error'].includes(str(state.status)) ||
      (state.status === 'completed' && typeof state.output !== 'string') ||
      (state.status === 'error' && typeof state.error !== 'string')
    )
      throw new Error('Unknown tool schema')
    blocks.push({ type: 'call', name, callID, input: toolInput(state.input) })
    if (state.status === 'error') results.push(result(name, callID, state.error, true))
    if (state.status === 'completed') {
      results.push(result(name, callID, state.output, false))
      if (Array.isArray(state.attachments)) {
        for (const attachment of state.attachments) images.file(results, object(attachment))
      }
    }
  }
  if (!blocks.length) return []
  const messages: Message[] = [{ id, role, blocks, ...(synthetic ? { synthetic } : {}) }]
  if (results.length) messages.push({ id: `${id}:results`, role: 'tool', blocks: results })
  return messages
}

function metadata(db: DatabaseSync, id: string) {
  const entry = db.prepare(`SELECT data FROM session_entry WHERE session_id = ? AND type = ?
    ORDER BY time_created DESC, rowid DESC LIMIT 1`)
  function latest(type: string): ObjectData {
    const raw = entry.get(id, type)?.data
    return typeof raw === 'string' ? object(JSON.parse(raw)) : {}
  }
  const prompt = latest('runtime/prompt_snapshot')
  const selected = latest('runtime/model_selection')
  const current = selection('modelSelection' in selected ? selected.modelSelection : selected)
  return { prompt, current }
}

function fromSqlite(db: DatabaseSync, id: string, images: Images, { prompt, current }: ReturnType<typeof metadata>): ReadResult | undefined {
  let main = current
  let latestUser: Main | undefined
  let askUser: boolean | undefined
  const groups: Message[][] = []
  const messages = db.prepare(`SELECT id, data FROM message WHERE session_id = ?
    ORDER BY sequence IS NULL DESC, sequence DESC, time_created DESC, rowid DESC`)
  const parts = db.prepare(`SELECT CASE WHEN length(CAST(data AS BLOB)) <= ? THEN data END AS data
    FROM part WHERE session_id = ? AND message_id = ?
    ORDER BY sequence IS NULL, sequence, time_created, id`)
  // Visit recent messages first so screenshots in older history cannot exhaust the budget.
  for (const row of messages.iterate(id)) {
    const info = object(JSON.parse(str(row.data)))
    if (object(info.semantics).providerVisibility !== 'visible') continue
    if (info.role === 'user') latestUser ??= selection(info.modelSelection)
    main ??= latestUser ?? selection(info)
    if (info.tools && typeof info.tools === 'object') askUser ??= object(info.tools).AskUserQuestion === true
    const items: ObjectData[] = []
    for (const partRow of parts.iterate(MAX_ROW, id, str(row.id))) {
      const part =
        partRow.data === null
          ? { type: 'text', text: '[Oversized part omitted]', synthetic: true }
          : object(JSON.parse(str(partRow.data)))
      if (part.ignored || object(part.semantics).providerVisibility === 'hidden') continue
      if (
        !str(part.type) ||
        ((part.type === 'text' || part.type === 'reasoning') && typeof part.text !== 'string') ||
        (part.type === 'file' && !str(part.mime))
      )
        throw new Error('Unknown part schema')
      if (part.type === 'tool' && object(object(part.state).input).source === 'browser_turn_end') continue
      items.push(part)
    }
    const group = project(str(row.id), info, items, images)
    if (group.length) groups.push(group)
  }
  if (!groups.length) return
  // Assistant records often omit effort. Only borrow it from the matching turn,
  // never from a different model or across an explicit session selection.
  if (
    !current &&
    main &&
    !main.effort &&
    latestUser?.provider === main.provider &&
    latestUser.model === main.model
  ) {
    main = latestUser
  }
  main ??= selection(prompt.model)
  return {
    source: 'sqlite',
    system: systemTexts(prompt),
    messages: groups.reverse().flat(),
    askUser: askUser ?? false,
    ...(main ? { main } : {}),
  }
}

function hookMerger(transcript: ReadResult, id: string) {
  const calls = new Set<string>()
  const results = new Set<string>()
  const { messages } = transcript
  // Providers may reuse call ids in a later turn.
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    if (message.role === 'user' && !message.synthetic) break
    for (const block of message.blocks) {
      if (block.type === 'call') calls.add(block.callID)
      if (block.type === 'result') results.add(block.callID)
    }
  }
  function append(role: Message['role'], block: Blocks[number]) {
    messages.push({ id: `hook:${messages.length}`, role, blocks: [block] })
  }
  return (hook: Hook, live = false) => {
    if (hook?.session_id !== id) return
    const event = hook.hook_event_name
    if (event === 'SessionStart') {
      const model = str(hook.model)
      const split = model.indexOf('/')
      if (split > 0 && split < model.length - 1)
        transcript.main = { provider: model.slice(0, split), model: model.slice(split + 1) }
      return
    }
    if (event === 'UserPromptSubmit' || event === 'Stop') {
      const role = event === 'Stop' ? 'assistant' : 'user'
      const text = str(
        role === 'user'
          ? hook.prompt
          : (hook.last_assistant_message ?? hook.responseText ?? hook.responsePreview),
      )
      if (!text) return
      const last = messages.at(-1)
      if (last?.role === role && (live || role === 'assistant')) {
        const chunks = last.blocks.flatMap((b) => (b.type === 'text' ? [b.text] : []))
        if (chunks.join('').trim() === text.trim() || chunks.join('\n').trim() === text.trim()) return
        const final = last.blocks.at(-1)
        if (role === 'assistant' && final?.type === 'text' && text.startsWith(chunks.join(''))) {
          final.text += text.slice(chunks.join('').length)
          return
        }
      }
      if (role === 'user') {
        calls.clear()
        results.clear()
      }
      append(role, { type: 'text', text })
      return
    }
    const error = event === 'PostToolUseFailure'
    if (!error && event !== 'PreToolUse' && event !== 'PostToolUse') return
    const callID = str(hook.tool_use_id ?? hook.toolCallId)
    const name = str(hook.tool_name ?? hook.toolName)
    if (!callID || !name || results.has(callID)) return
    if (!calls.has(callID)) {
      append('assistant', { type: 'call', callID, name, input: toolInput(hook.tool_input ?? hook.toolInput) })
      calls.add(callID)
    }
    if (event === 'PreToolUse') return
    const output = error
      ? (object(hook.error).message ?? hook.error ?? hook.error_details?.message)
      : (hook.tool_response ?? hook.toolResponse ?? hook.toolResultPreview)
    append('tool', result(name, callID, output, error))
    results.add(callID)
  }
}

function replay(path: string, merge: ReturnType<typeof hookMerger>) {
  const fd = openSync(path, 'r')
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) return
    const offset = Math.max(0, stat.size - MAX_SIDECAR)
    const bytes = Buffer.alloc(stat.size - offset)
    const n = readSync(fd, bytes, 0, bytes.length, offset)
    let start = offset ? bytes.indexOf(10) + 1 : 0
    if (offset && !start) return
    while (start < n) {
      const newline = bytes.indexOf(10, start)
      const end = newline < 0 ? n : newline
      if (end > start && end - start <= MAX_ROW) {
        try {
          merge(JSON.parse(bytes.toString('utf8', start, end)))
        } catch {
          /* partial or malformed line */
        }
      }
      start = end + 1
    }
  } finally {
    closeSync(fd)
  }
}

export function readTranscript(home: string, id: string, sidecar: string, live?: Hook): ReadResult {
  const images = imageQueue()
  // A changed part schema must not erase an otherwise readable model pin.
  let pinned: Main | undefined
  const transcript: ReadResult = snapshot(home, (db) => {
    const meta = metadata(db, id)
    pinned = meta.current ?? selection(meta.prompt.model)
    return fromSqlite(db, id, images, meta)
  }) ?? {
    source: 'sidecar',
    system: [],
    messages: [],
    askUser: false,
  }
  if (transcript.source === 'sqlite') {
    images.resolve(home, id)
    if (!live) return transcript
  }
  const merge = hookMerger(transcript, id)
  if (transcript.source === 'sidecar') {
    try {
      replay(sidecar, merge)
    } catch {
      /* A first hook may precede sidecar creation. */
    }
  }
  if (live) merge(live, true)
  if (transcript.source === 'sidecar' && pinned) transcript.main = pinned
  return transcript
}
