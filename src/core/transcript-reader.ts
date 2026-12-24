import { closeSync, existsSync, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { artifactLoader, MAX_ENCODED, MAX_IMAGES } from './artifact-loader.ts'
import { debug } from './debug.ts'
import { redactCredentials, redactMedia, secretKey } from './redact.ts'
import type { Hook, Message, Transcript } from './types.ts'

type Main = { provider: string; model: string; effort?: string }
type ReadResult = Transcript & { source: 'sqlite' | 'sidecar'; main?: Main }
type ObjectData = Record<string, unknown>
type Blocks = Message['blocks']
// Safety ceilings for ingestion, not a second context-window estimator.
const MAX_ROW = 8 * 1024 * 1024
const MAX_HISTORY = 48 * 1024 * 1024
const MAX_SIDECAR = 16 * 1024 * 1024

function object(value: unknown): ObjectData {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as ObjectData) : {}
}
function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}
// A binary field is an encoded payload, not any value under a transport key:
// a URL or a flag named dataUrl/base64/blob is ordinary tool data. Anything
// this long under such a key is a payload whatever its characters.
const MAX_OPAQUE = 4096
const encoded = /^[\s]*[A-Za-z0-9+/]{64,}={0,2}[\s]*$/
function binaryValue(value: string): boolean {
  return /^data:/i.test(value) || value.length >= MAX_OPAQUE || encoded.test(value.replace(/\s+/g, ''))
}
function cleanText(text: string): string {
  return redactCredentials(redactMedia(text))
}

// Preserve arbitrary JSON tool results, but not private transport metadata,
// binary fields or credentials. Do not stringify an image as a fallback.
function serialized(value: unknown): string {
  if (typeof value === 'string') return cleanText(value)
  try {
    return JSON.stringify(value ?? '', function (key, v) {
      if (secretKey.test(key)) return '[REDACTED]'
      if (key === '_meta') return undefined
      if (
        (key === 'base64' || key === 'blob' || key === 'dataUrl' ||
          (key === 'data' && (this.type === 'image' || this.mime || this.mimeType || this.mediaType || this.media_type))) &&
        typeof v === 'string' && binaryValue(v)
      )
        return '[media omitted]'
      return typeof v === 'string' ? cleanText(v) : v
    }) ?? ''
  } catch {
    return '[unavailable]'
  }
}
function toolInput(value: unknown): unknown {
  if (typeof value === 'string') return cleanText(value)
  const raw = serialized(value ?? {})
  return raw === '[unavailable]' ? raw : JSON.parse(raw)
}

function snapshot<T>(home: string, read: (db: DatabaseSync) => T): T | undefined {
  const url = pathToFileURL(join(home, 'cli', 'db', 'db.sqlite'))
  url.searchParams.set('mode', 'ro')
  try {
    // Wait out a short host lock instead of dropping to an incomplete sidecar.
    const db = new DatabaseSync(url.href, { readOnly: true, timeout: 500 })
    try {
      // Deferred read transaction: all SELECTs see the same committed WAL snapshot.
      db.exec('BEGIN')
      return read(db)
    } finally {
      db.close()
    }
  } catch (err) {
    // Only the error class and its SQLite codes are logged: never a message,
    // row contents or a path from the host.
    debug('transcript', 'snapshot_failed', err)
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
        this.db = new DatabaseSync(url.href, { readOnly: true, timeout: 500 })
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

// Resolve only surviving blocks after the read transaction and hook merge.
// A failed snapshot, duplicate Post or discarded message cannot spend a slot.
function imageQueue() {
  const pending = new WeakMap<Blocks[number], { mime: string; url: string }>()
  function file(blocks: Blocks, part: ObjectData) {
    const metadata = object(part.metadata)
    const source = object(part.source)
    const declared = str(part.mime) || str(part.mimeType) || str(part.mediaType) || str(source.mimeType) || str(source.media_type)
    const reference = metadata.storageKind === 'local_ref' && str(metadata.pathReferenceText)
    const preview = reference || (declared.startsWith('text/') && str(object(metadata.preview).text))
    const placeholder = { type: 'text' as const, text: preview ? cleanText(preview) : '[Attachment omitted]' }
    blocks.push(placeholder)
    if (preview || metadata.storageKind === 'local_ref') return
    const raw = str(part.base64) || str(part.data) || str(source.data) || str(part.blob)
    const direct = str(part.dataUrl) || str(part.url) || str(part.content) || raw
    const mime = declared || 'image/*'
    if (mime.length > 64 || !/^image\//i.test(mime) || direct.length > MAX_ENCODED) return
    let url = str(metadata.artifactUri) || str(part.artifactUri) || str(source.uri) || str(part.uri) || direct
    if (/^data:/i.test(direct)) url = direct
    else if (raw && url === raw && !raw.startsWith('zcode-artifact://')) url = `data:${mime};base64,${raw}`
    if (url.length <= MAX_ENCODED && (/^data:/i.test(url) || url.startsWith('zcode-artifact://')))
      pending.set(placeholder, { mime, url })
  }
  function resolve(home: string, id: string, messages: Message[]) {
    const load = artifactLoader(home, id)
    const refs: { blocks: Blocks; index: number; ref: { mime: string; url: string } }[] = []
    for (const { blocks } of messages) {
      for (let j = 0; j < blocks.length; j++) {
        const ref = pending.get(blocks[j]!)
        if (ref) refs.push({ blocks, index: j, ref })
      }
    }
    if (!refs.length) return
    // Keep the newest screenshot (including the live hook) visible and preserve
    // the oldest stable prefix up to the remaining budget slots.
    const order: number[] = [refs.length - 1]
    const prefix = refs.length <= MAX_IMAGES ? refs.length - 1 : MAX_IMAGES - 1
    for (let i = 0; i < prefix; i++) order.push(i)
    let loaded = 0
    for (const i of order) {
      const { blocks, index, ref } = refs[i]!
      const image = load(ref.mime, ref.url)
      if (!image) continue
      blocks[index] = image
      loaded++
    }
    // A failed slot must not stay wasted in an overflow window; fill it from
    // the newest omitted screenshot while leaving the stable prefix untouched.
    for (let i = refs.length - 2; i >= prefix && loaded < MAX_IMAGES; i--) {
      const { blocks, index, ref } = refs[i]!
      const image = load(ref.mime, ref.url)
      if (!image) continue
      blocks[index] = image
      loaded++
    }
  }
  return { file, resolve }
}

type Images = ReturnType<typeof imageQueue>

// A state.attachments entry routed through modelContentLayout is an explicit
// file slot. JSON parsed from tool output can never forge this marker.
class AttachmentSlot {
  part: ObjectData
  constructor(part: ObjectData) {
    this.part = part
  }
}

const mcpArtifactText =
  /^MCP image content saved instead of being inlined: (image\/[\w.+-]+),[^\n]*\nArtifact: [^\n]*\nArtifact URI: (zcode-artifact:\/\/\S+)$/

function imageStdout(part: ObjectData): string {
  if (part.isImage !== true || typeof part.stdout !== 'string') return ''
  const compact = part.stdout.replace(/\s/g, '')
  return /^data:image\//i.test(compact) || compact.startsWith('zcode-artifact://') ? compact : ''
}

// Only a recognizable media payload turns tool JSON into an attachment. A field
// name such as `base64` or `dataUrl`, or `type: "file"`, is ordinary tool data.
export function isMedia(part: ObjectData): boolean {
  if (part.type === 'mcp-image-artifact') return typeof part.dataUrl === 'string'
  const source = object(part.source)
  const metadata = object(part.metadata)
  const strings = (values: unknown[]) => values.filter((v): v is string => typeof v === 'string')
  if (strings([part.dataUrl, part.url, part.uri, part.content]).some((v) => /^data:image\//i.test(v)))
    return true
  // A stored artifact marks an attachment only when the object has no readable
  // content of its own: a WebFetch result merely links its raw page.
  const content = Array.isArray(part.content) && !part.content.length ? part.structuredContent : part.content
  const reference = strings([part.artifactUri, metadata.artifactUri, source.uri, part.uri, part.url])
    .some((v) => v.startsWith('zcode-artifact://'))
  if (reference && (content ?? part.output ?? part.result ?? part.text ?? part.pages) === undefined) return true
  const declared =
    str(part.mime) || str(part.mimeType) || str(part.mediaType) || str(source.mimeType) || str(source.media_type)
  // A declared image type still needs an inline payload. A link to an external
  // image is ordinary data: it is never fetched, so it is never an attachment.
  if (
    /^image\//i.test(declared) &&
    (strings([part.base64, part.data, source.data, part.blob]).some(Boolean) ||
      strings([part.dataUrl, part.url, part.uri, part.content]).some((v) => /^data:/i.test(v)))
  )
    return true
  return (
    part.type === 'file' &&
    (metadata.storageKind === 'local_ref' ||
      (declared.startsWith('text/') && Boolean(str(object(metadata.preview).text))))
  )
}

// Tool output arrives as text that may embed media blocks as JSON. It is only
// parsed when a payload is really inside, mirroring the walk below; otherwise
// the original text is kept instead of being projected or omitted.
export function hasMedia(value: unknown): boolean {
  let remaining = 4096
  function walk(node: unknown, depth: number): boolean {
    if (--remaining < 0 || depth > 16 || node == null) return false
    if (typeof node === 'string') {
      const trimmed = node.trim()
      return /^data:image\//i.test(trimmed) || trimmed.startsWith('zcode-artifact://') || mcpArtifactText.test(trimmed)
    }
    if (Array.isArray(node)) return node.some((item) => walk(item, depth + 1))
    if (typeof node !== 'object') return false
    const part = object(node)
    if (imageStdout(part) || isMedia(part)) return true
    if (part.type === 'text' && typeof part.text === 'string') return walk(part.text, depth + 1)
    if (part.type === 'resource') return walk(part.resource, depth + 1)
    if (Array.isArray(part.images)) return walk(part.images, depth + 1)
    const content = Array.isArray(part.content) && !part.content.length ? part.structuredContent : part.content
    const primary = content ?? part.output ?? part.result ?? part.text ?? part.pages
    return (
      (primary !== undefined && walk(primary, depth + 1)) ||
      (part.attachments !== undefined && walk(part.attachments, depth + 1)) ||
      (part.artifacts !== undefined && walk(part.artifacts, depth + 1))
    )
  }
  return walk(value, 0)
}

export const mediaJsonHint =
  /"(?:base64|dataUrl|image|artifactUri)"|"(?:mime|mimeType|mediaType|media_type)"\s*:\s*"image\/|data:image\/|MCP image content saved/i
export const hiddenImageObject =
  /"type"\s*:\s*"image"|"(?:mime|mimeType|mediaType|media_type)"\s*:\s*"image\//i
// Redact image binary payloads in place while preserving the raw JSON text
// (large integers, escapes, whitespace and sibling keys). Like serialized(),
// a `data` field is only omitted when its enclosing object is image-like.
export function redactHiddenImageJson(text: string): string {
  type Frame = { kind: 'object' | 'array'; id: number; state: number; key?: string; imageLike?: boolean }
  const replacements: { start: number; end: number; holder: number; isData: boolean }[] = []
  const imageHolders = new Set<number>()
  const stack: Frame[] = []
  let nextId = 0
  let i = 0
  const n = text.length
  const skipWs = () => {
    while (i < n) {
      const c = text.charCodeAt(i)
      if (c === 32 || c === 9 || c === 10 || c === 13) i++
      else break
    }
  }
  const scanString = () => {
    i++
    while (i < n) {
      const c = text.charCodeAt(i)
      if (c === 92) i += 2
      else if (c === 34) {
        i++
        return
      } else i++
    }
  }
  const stringAt = (start: number, end: number) => {
    const raw = text.slice(start, end)
    if (!raw.includes('\\')) return raw.slice(1, -1)
    try {
      return JSON.parse(raw) as string
    } catch {
      return raw.slice(1, -1)
    }
  }
  const setProperty = (frame: Frame, key: string, start: number, end: number) => {
    const value = stringAt(start, end)
    if (key === 'type' && value === 'image') frame.imageLike = true
    else if (
      (key === 'mime' || key === 'mimeType' || key === 'mediaType' || key === 'media_type') &&
      value
    )
      frame.imageLike = true
    else if (key === 'base64' || key === 'blob' || key === 'dataUrl') {
      if (binaryValue(value)) replacements.push({ start, end, holder: frame.id, isData: false })
    } else if (key === 'data' && binaryValue(value)) {
      replacements.push({ start, end, holder: frame.id, isData: true })
    }
  }
  const skipScalar = () => {
    while (i < n) {
      const c = text[i]!
      if (c === ',' || c === '}' || c === ']' || c === ' ' || c === '\t' || c === '\r' || c === '\n')
        break
      i++
    }
  }
  skipWs()
  if (i >= n) return text
  const root = text[i]
  if (root !== '{' && root !== '[') return text
  stack.push(
    root === '{'
      ? { kind: 'object', id: nextId++, state: 0, imageLike: false }
      : { kind: 'array', id: nextId++, state: 0 },
  )
  i++
  while (stack.length) {
    const frame = stack[stack.length - 1]!
    skipWs()
    if (frame.kind === 'object') {
      if (frame.state === 0) {
        if (text[i] === '}') {
          i++
          if (frame.imageLike) imageHolders.add(frame.id)
          stack.pop()
          continue
        }
        if (text[i] !== '"') break
        const start = i
        scanString()
        frame.key = stringAt(start, i)
        frame.state = 1
        continue
      }
      if (frame.state === 1) {
        if (text[i] !== ':') break
        i++
        frame.state = 2
        continue
      }
      if (frame.state === 2) {
        const ch = text[i]
        frame.state = 3
        if (ch === '{' || ch === '[') {
          stack.push(
            ch === '{'
              ? { kind: 'object', id: nextId++, state: 0, imageLike: false }
              : { kind: 'array', id: nextId++, state: 0 },
          )
          i++
        } else if (ch === '"') {
          const start = i
          scanString()
          setProperty(frame, frame.key ?? '', start, i)
        } else {
          skipScalar()
        }
        continue
      }
      if (text[i] === ',') {
        i++
        frame.state = 0
        continue
      }
      if (text[i] === '}') {
        i++
        if (frame.imageLike) imageHolders.add(frame.id)
        stack.pop()
        continue
      }
      break
    }
    if (frame.state === 0) {
      if (text[i] === ']') {
        i++
        stack.pop()
        continue
      }
      const ch = text[i]
      frame.state = 1
      if (ch === '{' || ch === '[') {
        stack.push(
          ch === '{'
            ? { kind: 'object', id: nextId++, state: 0, imageLike: false }
            : { kind: 'array', id: nextId++, state: 0 },
        )
        i++
      } else if (ch === '"') {
        scanString()
      } else {
        skipScalar()
      }
      continue
    }
    if (text[i] === ',') {
      i++
      frame.state = 0
      continue
    }
    if (text[i] === ']') {
      i++
      stack.pop()
      continue
    }
    break
  }
  const selected = replacements
    .filter((item) => !item.isData || imageHolders.has(item.holder))
    .sort((a, b) => a.start - b.start)
  if (!selected.length) return text
  let out = ''
  let pos = 0
  for (const item of selected) {
    if (item.start < pos) continue
    out += text.slice(pos, item.start) + '"[media omitted]"'
    pos = item.end
  }
  return out + text.slice(pos)
}

// Hook stdin contains raw handler output, not the formatted model content.
// Reconstruct the same text/media order as state.metadata.modelContentLayout.
function toolResult(name: string, callID: string, output: unknown, error: boolean, images: Images): Blocks {
  const result = { type: 'result' as const, name, callID, output: '', ...(error ? { error } : {}) }
  const blocks: Blocks = [result]
  let remaining = 4096
  function text(value: string) {
    if (!value) return
    if (blocks.length === 1 && !result.output) result.output = value
    else blocks.push({ type: 'text', text: value })
  }
  function visit(value: unknown, depth = 0) {
    if (--remaining < 0 || depth > 16) {
      if (remaining >= -1) text('[Content omitted]')
      return
    }
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (/^data:image\//i.test(trimmed) || trimmed.startsWith('zcode-artifact://')) {
        images.file(blocks, { url: trimmed })
        return
      }
      if (/^[\[{]/.test(trimmed) && mediaJsonHint.test(trimmed)) {
        try {
          const parsed = JSON.parse(trimmed)
          if (hasMedia(parsed)) {
            visit(parsed, depth + 1)
            return
          }
          // Image-like payloads under keys the layout walk does not consume (or
          // beyond its node budget) must still be redacted from text output.
          if (hiddenImageObject.test(trimmed)) {
            text(cleanText(redactHiddenImageJson(value)))
            return
          }
        } catch { /* Not structured media. */ }
      }
      text(cleanText(value))
      // ZCode replaces oversized MCP images with this specific text block.
      const artifact = trimmed.match(mcpArtifactText)
      if (artifact) images.file(blocks, { mime: artifact[1], url: artifact[2] })
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        if (remaining < 0) break
        visit(item, depth + 1)
      }
      return
    }
    if (value instanceof AttachmentSlot) {
      images.file(blocks, value.part)
      return
    }
    const part = object(value)
    const stdout = imageStdout(part)
    if (stdout) {
      images.file(blocks, { dataUrl: stdout })
      return
    }
    if (isMedia(part)) {
      images.file(blocks, part)
      return
    }
    if (part.type === 'text' && typeof part.text === 'string') {
      visit(part.text, depth + 1)
      return
    }
    if (part.type === 'resource') {
      visit(part.resource, depth + 1)
      return
    }
    if (Array.isArray(part.images)) {
      visit(part.images, depth + 1)
      const summary = [str(part.logs), part.result !== undefined ? `=> ${str(part.result)}` : '']
        .filter(Boolean).join('\n')
      text(cleanText(summary || '(no output)'))
      return
    }
    const content = Array.isArray(part.content) && !part.content.length ? part.structuredContent : part.content
    const primary = content ?? part.output ?? part.result ?? part.text ?? part.pages
    if (primary !== undefined || part.attachments || part.artifacts) {
      if (primary !== undefined) visit(primary, depth + 1)
      if (part.attachments) visit(part.attachments, depth + 1)
      if (part.artifacts) visit(part.artifacts, depth + 1)
      return
    }
    text(serialized(value))
  }
  if (error) text(serialized(output))
  else visit(output)
  return blocks
}

function completedResult(name: string, callID: string, state: ObjectData, images: Images) {
  const attachments = Array.isArray(state.attachments) ? state.attachments : []
  const layout = object(state.metadata).modelContentLayout
  if (Array.isArray(layout) && attachments.length) {
    let next = 0
    const valid = layout.every((entry) => {
      const item = object(entry)
      return item.type === 'text' ? typeof item.text === 'string'
        : item.type === 'attachment' && item.attachmentIndex === next++
    })
    if (valid && next === attachments.length)
      return toolResult(name, callID, layout.map((entry) =>
        entry.type === 'text' ? entry
          : new AttachmentSlot(object(attachments[entry.attachmentIndex]))), false, images)
  }
  const blocks = toolResult(name, callID, state.output, false, images)
  for (const attachment of attachments) images.file(blocks, object(attachment))
  return blocks
}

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
      blocks.push({ type: 'reasoning', text: str(part.text) })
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
    if (state.status === 'error') results.push(...toolResult(name, callID, state.error, true, images))
    if (state.status === 'completed') results.push(...completedResult(name, callID, state, images))
  }
  if (!blocks.length) return []
  const messages: Message[] = [{ id, role, blocks, ...(synthetic ? { synthetic } : {}) }]
  if (results.length) messages.push({ id: `${id}:results`, role: 'tool', blocks: results })
  return messages
}

function latestEntry(db: DatabaseSync, id: string, type: string, modelOnly = false): ObjectData {
  const row = db.prepare(`SELECT CASE WHEN length(CAST(data AS BLOB)) <= ? THEN
      CASE WHEN ? THEN json_extract(data, '$.model') ELSE data END END AS data
    FROM (SELECT data FROM session_entry WHERE session_id = ? AND type = ?
      ORDER BY time_created DESC, rowid DESC LIMIT 1)`).get(MAX_ROW, Number(modelOnly), id, type)
  return typeof row?.data === 'string' ? object(JSON.parse(row.data)) : {}
}

function selectedModel(db: DatabaseSync, id: string) {
  const selected = latestEntry(db, id, 'runtime/model_selection')
  return selection('modelSelection' in selected ? selected.modelSelection : selected)
}

// Eligibility probes must not hydrate the transcript or return the system prompt.
export function readMain(home: string, id: string): Main | undefined {
  return snapshot(home, (db) =>
    selectedModel(db, id) ?? selection(latestEntry(db, id, 'runtime/prompt_snapshot', true)),
  )
}

export type SessionLineage =
  | { status: 'ok'; rootId: string; parentId: string; cwd?: string }
  | { status: 'root'; cwd?: string }
  | { status: 'invalid' }
  | { status: 'missing'; rootExists?: boolean }
  | { status: 'db_unavailable' }
  | { status: 'error' }

export function readSessionLineage(
  home: string,
  id: string,
  expectedRootId?: string,
): SessionLineage {
  const file = join(home, 'cli', 'db', 'db.sqlite')
  if (!existsSync(file)) return { status: 'db_unavailable' }
  const url = pathToFileURL(file)
  url.searchParams.set('mode', 'ro')
  try {
    const db = new DatabaseSync(url.href, { readOnly: true, timeout: 500 })
    try {
      db.exec('BEGIN')
      const cols = db.prepare('PRAGMA table_info(session)').all() as Array<{ name?: unknown }>
      const colNames = new Set(cols.map((c) => str(c.name)))
      if (!colNames.has('parent_id')) return { status: 'error' }
      const hasDir = colNames.has('directory')
      const stmt = db.prepare(
        hasDir
          ? 'SELECT parent_id, directory FROM session WHERE id = ?'
          : 'SELECT parent_id FROM session WHERE id = ?',
      )
      const readRow = (targetId: string): { parentId?: string; cwd?: string } | null => {
        const row = stmt.get(targetId) as Record<string, unknown> | undefined
        if (!row) return null
        return {
          parentId: str(row.parent_id).trim() || undefined,
          cwd: hasDir ? str(row.directory).trim() || undefined : undefined,
        }
      }

      const first = readRow(id)
      if (!first) {
        const rootRow = expectedRootId ? readRow(expectedRootId) : null
        return {
          status: 'missing',
          ...(expectedRootId !== undefined && { rootExists: rootRow !== null && !rootRow.parentId }),
        }
      }
      const { parentId: directParent, cwd } = first
      if (!directParent) return { status: 'root', ...(cwd && { cwd }) }

      // Walk parent_id upward with cycle protection and depth cap to find the owning root session.
      // A dangling parent_id whose target session row does not exist fails closed as 'invalid'.
      const visited = new Set<string>([id])
      let currentId = directParent
      for (let depth = 0; depth < 8; depth++) {
        if (visited.has(currentId)) return { status: 'invalid' }
        visited.add(currentId)
        const ancestor = readRow(currentId)
        if (!ancestor) return { status: 'invalid' }
        if (!ancestor.parentId) {
          return { status: 'ok', rootId: currentId, parentId: directParent, ...(cwd && { cwd }) }
        }
        currentId = ancestor.parentId
      }
      return { status: 'invalid' }
    } finally {
      db.close()
    }
  } catch (err) {
    debug('transcript', 'lineage_failed', err)
    return { status: 'error' }
  }
}

function metadata(db: DatabaseSync, id: string) {
  const current = selectedModel(db, id)
  const prompt = latestEntry(db, id, 'runtime/prompt_snapshot')
  return { prompt, current }
}

function fromSqlite(db: DatabaseSync, id: string, images: Images, { prompt, current }: ReturnType<typeof metadata>): ReadResult | undefined {
  let main = current
  let latestUser: Main | undefined
  let askUser: boolean | undefined
  const groups: Message[][] = []
  let historyBytes = 0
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
      const raw = partRow.data === null ? undefined : str(partRow.data)
      if (raw && historyBytes + raw.length > MAX_HISTORY) {
        items.push({ type: 'text', text: '[Oversized part omitted]', synthetic: true })
        continue
      }
      if (raw) historyBytes += raw.length
      const part =
        raw === undefined
          ? { type: 'text', text: '[Oversized part omitted]', synthetic: true }
          : object(JSON.parse(raw))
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

function hookMerger(transcript: ReadResult, id: string, images: Images) {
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
    messages.push({ id: `hook:${messages.length}`, role: 'tool', blocks: toolResult(name, callID, output, error, images) })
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
  if (transcript.source === 'sidecar' || live) {
    const merge = hookMerger(transcript, id, images)
    if (transcript.source === 'sidecar') {
      try {
        replay(sidecar, merge)
      } catch {
        /* A first hook may precede sidecar creation. */
      }
    }
    if (live) merge(live, true)
    if (transcript.source === 'sidecar' && pinned) transcript.main = pinned
  }
  images.resolve(home, id, transcript.messages)
  return transcript
}
