import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs'
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { parseVerdict } from './prompts.ts'
import { diffSpans, MAX_PEM_SPAN, type RedactFn } from './redact.ts'
import { formatMessageLines, OVERFLOW_TOOL_RESULT_CHARS } from './transcript-serializer.ts'
import type { Transcript } from './types.ts'

export const MAX_CONTEXT_ITEMS = 3
export const MAX_FILE_READ_BYTES = 64 * 1024
export const MAX_FILE_REDACT_BYTES = 256 * 1024
// Align oversized-file padding past MAX_PEM_SPAN (32 KiB + header headroom) and
// allow bounded backtracking to the preceding newline so long single-line values
// and maximal-length PEM blocks always keep their key name / BEGIN header in-window.
const REDACT_PAD_BYTES = MAX_PEM_SPAN + 1024
const REDACT_LINE_BACKTRACK_BYTES = 32 * 1024
export const MAX_SUPPLEMENT_CHARS = 12_000
export const MAX_RANGE_MESSAGES = 20

export type ContextRequestItem =
  | { kind: 'message_range'; fromId: string; toId: string; maxChars?: number }
  | { kind: 'file'; path: string; offsetBytes?: number; maxBytes?: number }

const ALLOWED_EXTENSIONS = new Set([
  '.ts', '.tsx', '.mts', '.cts',
  '.js', '.jsx', '.mjs', '.cjs',
  '.json', '.md', '.txt', '.py', '.rs', '.go', '.java', '.kt',
  '.c', '.cc', '.cpp', '.h', '.hpp', '.cs', '.rb', '.php',
  '.sh', '.bash', '.zsh', '.ps1', '.cmd', '.bat',
  '.yml', '.yaml', '.toml', '.ini', '.cfg', '.xml',
  '.html', '.htm', '.css', '.scss', '.sql', '.graphql', '.proto',
  '.vue', '.svelte', '.dockerfile',
])
const ALLOWED_BASENAMES = new Set(['makefile', 'dockerfile', 'license', 'readme'])
const DENIED_SEGMENTS = new Set(['.git', '.ssh', '.aws', '.gnupg', '.kube', '.npmrc', '.pypirc', '.netrc'])
const DENIED_BASENAMES = new Set([
  'secrets.json',
  'secret.json',
  'credentials.json',
  'auth.json',
  'tokens.json',
  'token.json',
  'kubeconfig',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  'shadow',
  'passwd',
  '.htpasswd',
  'npmrc',
  'pypirc',
  'netrc',
])
const DENIED_EXTS = new Set(['.pem', '.key', '.p12', '.pfx', '.jks', '.kdbx', '.env'])
// Always denied regardless of extension (including space-separated & plural names like `service accounts.json`).
const ALWAYS_SENSITIVE_NAME_RE =
  /(?:^|[\s._-])(?:service[\s._-]?accounts?|kubeconfig|htpasswd)(?:[\s._-]|$)/i
// Broader secret-storage names denied on config/data/text files (and directories
// holding them), while allowing normal source files like `src/core/credential.ts`
// (which still pass through full credential redaction when read).
const CONFIG_SENSITIVE_NAME_RE = /(?:^|[\s._-])(?:credentials?|secrets?|vault)(?:[\s._-]|$)/i
const CONFIG_SENSITIVE_BASENAME_RE = /^(?:tokens?|auth)\.(?:json|ya?ml|toml|ini|cfg|txt)$/i
const CONFIG_OR_DATA_EXTS = new Set(['', '.json', '.yml', '.yaml', '.toml', '.ini', '.cfg', '.txt', '.xml', '.sql'])
const CONFIG_TOKEN_EXTS = new Set(['.json', '.yml', '.yaml', '.toml', '.ini', '.cfg', '.txt'])
const CONFIG_BARE_TOKEN_RE =
  /(?<![A-Za-z0-9_-])(?<prefix>(?:["']?)token(?:["']?)\s*[:=]\s*)(?:(?<q>["'])(?<qval>(?:[^"'\r\n\\]|\\.){8,})\k<q>|(?<bare>[A-Za-z0-9_.:/+=~-]{12,})(?=[\s,"'`}\];\\]|$))/gi
const TEMPLATE_PLACEHOLDER_RE = /^\$\{\{?[^{}]+\}?\}$/
const BARE_URL_RE = /^[a-z][a-z0-9+.-]*:\/\//i

// UTF-8 continuation-byte and UTF-16 surrogate-pair safe slice helper.
export function sliceUtf8Safe(buf: Buffer, start = 0, end = buf.length): string {
  let s = Math.max(0, Math.min(start, buf.length))
  let e = Math.max(s, Math.min(end, buf.length))
  // Skip leading UTF-8 continuation bytes (10xxxxxx).
  while (s < e && (buf[s]! & 0xc0) === 0x80) s++
  // Avoid cutting inside a trailing multi-byte UTF-8 sequence.
  if (e > s && e < buf.length) {
    let lead = e - 1
    while (lead > s && (buf[lead]! & 0xc0) === 0x80) lead--
    const b = buf[lead]!
    const need = b < 0x80 ? 1 : (b & 0xe0) === 0xc0 ? 2 : (b & 0xf0) === 0xe0 ? 3 : (b & 0xf8) === 0xf0 ? 4 : 1
    if (lead + need > e) e = lead
  }
  return buf.subarray(s, e).toString('utf8')
}

export function truncateSurrogateSafe(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (!Number.isFinite(maxChars)) {
    return { text: '', truncated: text.length > 0 }
  }
  const cap = Math.floor(maxChars)
  if (cap <= 0) {
    return { text: '', truncated: text.length > 0 }
  }
  if (text.length <= cap) {
    return { text, truncated: false }
  }
  // Fit head + truncation marker strictly within `cap` so callers' total-character
  // budgets (e.g. MAX_SUPPLEMENT_CHARS) are never exceeded by suffix overhead.
  const maxNoteLen = `\n[... truncated ${text.length} chars ...]`.length
  if (cap <= maxNoteLen) {
    return { text: text.slice(0, cap).replace(/[\uD800-\uDBFF]$/u, ''), truncated: true }
  }
  const head = text.slice(0, cap - maxNoteLen).replace(/[\uD800-\uDBFF]$/u, '')
  const omitted = text.length - head.length
  if (omitted <= 0) return { text, truncated: false }
  return { text: `${head}\n[... truncated ${omitted} chars ...]`, truncated: true }
}

const CONTEXT_HEADING_RE = /^[ ]{0,3}##[ \t]+Context request[ \t]*$/i
const FENCE_LINE_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/u
const ADVICE_SECTION_RE =
  /^\s*(?:>\s*)*(?:#{1,6}\s+)?(?:\*{1,2}|_{1,2})?(?:1\.\s*Requirements|2\.\s*Risks)(?![A-Za-z0-9])/i
const SUPPLEMENT_TAG_RE =
  /<\s*\/?\s*(?:supplement|transcript|advisor-review|advice|system-reminder)\b(?:[^<>]*>)?/giu

type FenceState = { char: '`' | '~'; len: number }

function matchFenceOpen(line: string): (FenceState & { info: string }) | null {
  const m = FENCE_LINE_RE.exec(line)
  if (!m) return null
  const marker = m[1]!
  const info = m[2]!
  // CommonMark: backtick fence info strings cannot contain backticks (excludes inline ```code```).
  if (marker[0] === '`' && info.includes('`')) return null
  return { char: marker[0] as '`' | '~', len: marker.length, info }
}

function isFenceClose(line: string, fence: FenceState): boolean {
  const m = FENCE_LINE_RE.exec(line)
  if (!m) return false
  const marker = m[1]!
  return marker[0] === fence.char && marker.length >= fence.len && m[2]!.trim() === ''
}

function neutralizeSupplementBody(text: string): string {
  return text
    .replace(SUPPLEMENT_TAG_RE, (tag) => '&lt;' + tag.slice(1).replace('>', '&gt;'))
    .replace(/<(\s*(?:\/\s*)?)$/u, '&lt;$1')
}

function parseItem(raw: unknown): ContextRequestItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (obj.kind === 'message_range') {
    const keys = Object.keys(obj)
    if (keys.some((k) => !['kind', 'fromId', 'toId', 'maxChars'].includes(k))) return null
    if (typeof obj.fromId !== 'string' || typeof obj.toId !== 'string') return null
    const fromId = obj.fromId.trim()
    const toId = obj.toId.trim()
    if (!fromId || !toId || fromId.length > 256 || toId.length > 256) return null
    let maxChars: number | undefined
    if ('maxChars' in obj && obj.maxChars !== undefined) {
      if (typeof obj.maxChars !== 'number' || !Number.isInteger(obj.maxChars) || obj.maxChars < 1) return null
      maxChars = Math.min(obj.maxChars, MAX_SUPPLEMENT_CHARS)
    }
    return { kind: 'message_range', fromId, toId, ...(maxChars !== undefined && { maxChars }) }
  }
  if (obj.kind === 'file') {
    const keys = Object.keys(obj)
    if (keys.some((k) => !['kind', 'path', 'offsetBytes', 'maxBytes'].includes(k))) return null
    if (typeof obj.path !== 'string') return null
    const filePath = obj.path.trim()
    if (!filePath || filePath.length > 512) return null
    let offsetBytes: number | undefined
    if ('offsetBytes' in obj && obj.offsetBytes !== undefined) {
      if (typeof obj.offsetBytes !== 'number' || !Number.isInteger(obj.offsetBytes) || obj.offsetBytes < 0)
        return null
      offsetBytes = obj.offsetBytes
    }
    let maxBytes: number | undefined
    if ('maxBytes' in obj && obj.maxBytes !== undefined) {
      if (typeof obj.maxBytes !== 'number' || !Number.isInteger(obj.maxBytes) || obj.maxBytes < 1) return null
      maxBytes = Math.min(obj.maxBytes, MAX_FILE_READ_BYTES)
    }
    return {
      kind: 'file',
      path: filePath,
      ...(offsetBytes !== undefined && { offsetBytes }),
      ...(maxBytes !== undefined && { maxBytes }),
    }
  }
  return null
}

// Strip leading and trailing blank lines ONLY, preserving leading horizontal
// indentation on the first non-blank line so 4-space indented code blocks are
// never flattened into column-0 headings or fences.
function splitPreservingIndent(raw: string): string[] | null {
  const lines = raw.split(/\r?\n/u)
  let start = 0
  while (start < lines.length && !lines[start]!.trim()) start++
  let end = lines.length
  while (end > start && !lines[end - 1]!.trim()) end--
  return start < end ? lines.slice(start, end) : null
}

// Detects whether a reply contains an un-fenced `## Context request` heading
// without formal advice sections (`1. Requirements` / `2. Risks`). Replies that
// mix a stray `Verdict:` line or transition prose with `## Context request`
// (without formal advice sections) must be withheld rather than delivered as advice.
export function hasContextRequestHeading(raw: string): boolean {
  const lines = splitPreservingIndent(raw)
  if (!lines) return false
  let found = false
  let openFence: FenceState | null = null
  for (const line of lines) {
    if (!openFence) {
      const opened = matchFenceOpen(line)
      if (opened) {
        openFence = { char: opened.char, len: opened.len }
        continue
      }
      if (ADVICE_SECTION_RE.test(line)) return false
      if (CONTEXT_HEADING_RE.test(line)) found = true
    } else if (isFenceClose(line, openFence)) {
      openFence = null
    }
  }
  return found
}

// Parse an optional single-round `## Context request` section from a tool-mode
// reply. Returns null whenever normal complete advice is present or parsing fails.
export function parseContextRequest(raw: string): ContextRequestItem[] | null {
  const lines = splitPreservingIndent(raw)
  if (!lines) return null
  if (parseVerdict(raw) !== 'unknown') return null
  let headingIndex = -1
  let openFence: FenceState | null = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (!openFence) {
      const opened = matchFenceOpen(line)
      if (opened) {
        openFence = { char: opened.char, len: opened.len }
        continue
      }
      if (ADVICE_SECTION_RE.test(line)) return null
      if (headingIndex < 0 && CONTEXT_HEADING_RE.test(line)) headingIndex = i
    } else if (isFenceClose(line, openFence)) {
      openFence = null
    }
  }
  if (headingIndex < 0) return null

  const rawBody = lines.slice(headingIndex + 1)
  while (rawBody.length && !rawBody[0]!.trim()) rawBody.shift()
  while (rawBody.length && !rawBody.at(-1)!.trim()) rawBody.pop()
  if (!rawBody.length) return null

  // Allow one optional CommonMark fenced json/jsonl block directly under the heading.
  let bodyLines: string[]
  const firstFence = matchFenceOpen(rawBody[0]!)
  if (firstFence) {
    const info = firstFence.info.trim()
    if (
      rawBody.length < 2 ||
      (info !== '' && !/^(?:json|jsonl)$/i.test(info)) ||
      !isFenceClose(rawBody.at(-1)!, firstFence)
    ) {
      return null
    }
    const inner = rawBody.slice(1, -1)
    if (inner.some((l) => isFenceClose(l, firstFence))) return null
    bodyLines = inner.map((l) => l.trim()).filter(Boolean)
  } else {
    bodyLines = rawBody.map((l) => l.trim()).filter(Boolean)
  }
  if (!bodyLines.length || bodyLines.length > MAX_CONTEXT_ITEMS) return null

  const items: ContextRequestItem[] = []
  for (const line of bodyLines) {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return null
    }
    const item = parseItem(parsed)
    if (!item) return null
    items.push(item)
  }
  return items
}

function isSensitiveSegment(segment: string, isConfigOrDataFile: boolean): boolean {
  const lower = segment.toLowerCase()
  if (DENIED_SEGMENTS.has(lower)) return true
  if (DENIED_BASENAMES.has(lower)) return true
  if (/^\.env(?:\.|$)/i.test(lower)) return true
  if (ALWAYS_SENSITIVE_NAME_RE.test(lower)) return true
  if (isConfigOrDataFile && (CONFIG_SENSITIVE_NAME_RE.test(lower) || CONFIG_SENSITIVE_BASENAME_RE.test(lower)))
    return true
  if (
    lower.startsWith('id_') &&
    (lower.includes('rsa') || lower.includes('ed25519') || lower.includes('ecdsa') || lower.includes('dsa'))
  )
    return true
  return false
}

function resolveSafeFile(cwd: string, requestedPath: string): string | null {
  if (!cwd || !requestedPath || /[\x00-\x1f]/.test(requestedPath)) return null
  if (isAbsolute(requestedPath) || /^(?:[a-zA-Z]:|[\\/]{2}|~(?:[\\/]|$))/.test(requestedPath)) return null
  const rawSegments = requestedPath.split(/[\\/]+/).filter(Boolean)
  if (!rawSegments.length) return null
  const rawExt = extname(rawSegments[rawSegments.length - 1]!.toLowerCase())
  const rawIsConfigOrData = CONFIG_OR_DATA_EXTS.has(rawExt)
  if (rawSegments.some((seg) => seg === '..' || isSensitiveSegment(seg, rawIsConfigOrData))) return null

  let rootReal: string
  try {
    rootReal = realpathSync(cwd)
  } catch {
    return null
  }
  const candidate = resolve(rootReal, requestedPath)
  let targetReal: string
  try {
    lstatSync(candidate)
    targetReal = realpathSync(candidate)
  } catch {
    return null
  }
  const rel = relative(rootReal, targetReal)
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return null

  const base = basename(targetReal).toLowerCase()
  const ext = extname(base)
  if (DENIED_EXTS.has(ext)) return null
  if (!ALLOWED_EXTENSIONS.has(ext) && !ALLOWED_BASENAMES.has(base)) return null

  const realSegments = rel.split(/[\\/]+/).filter(Boolean)
  const realIsConfigOrData = CONFIG_OR_DATA_EXTS.has(ext)
  if (!realSegments.length || realSegments.some((seg) => isSensitiveSegment(seg, realIsConfigOrData))) return null

  try {
    if (!statSync(targetReal).isFile()) return null
  } catch {
    return null
  }
  return targetReal
}

function attr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

function redactFileText(text: string, filePath: string, redact: RedactFn): string {
  let out = redact(text)
  const ext = extname(basename(filePath).toLowerCase())
  if (CONFIG_TOKEN_EXTS.has(ext)) {
    out = out.replace(CONFIG_BARE_TOKEN_RE, (match, ...args: unknown[]) => {
      const groups = args[args.length - 1] as { prefix?: string; q?: string; qval?: string; bare?: string } | undefined
      const prefix = groups?.prefix ?? ''
      const q = groups?.q ?? ''
      if (q && groups?.qval !== undefined) {
        const val = groups.qval.trim()
        if (TEMPLATE_PLACEHOLDER_RE.test(val) || /[^\x20-\x7e]/.test(groups.qval)) return match
      } else if (groups?.bare && BARE_URL_RE.test(groups.bare)) {
        return match
      }
      return q ? `${prefix}${q}[REDACTED]${q}` : `${prefix}[REDACTED]`
    })
  }
  return out
}

// Redact the full raw buffer FIRST, then extract ONLY the exact slice mapped to
// raw byte range [relStart, relEnd]. All emitted output comes exclusively from
// `cleanText` (never rawText), preventing both credential leaks AND byte-offset
// drift when earlier secrets, JSON-quoted markers, or base64 media change length.
function extractRedactedRawSlice(
  rawBuf: Buffer,
  len: number,
  relStart: number,
  relEnd: number,
  redactFn: (text: string) => string,
): string | null {
  let sByte = Math.max(0, Math.min(relStart, len))
  let eByte = Math.max(sByte, Math.min(relEnd, len))
  while (sByte < eByte && (rawBuf[sByte]! & 0xc0) === 0x80) sByte++
  if (eByte > sByte && eByte < len) {
    let lead = eByte - 1
    while (lead > sByte && (rawBuf[lead]! & 0xc0) === 0x80) lead--
    const b = rawBuf[lead]!
    const need = b < 0x80 ? 1 : (b & 0xe0) === 0xc0 ? 2 : (b & 0xf0) === 0xe0 ? 3 : (b & 0xf8) === 0xf0 ? 4 : 1
    if (lead + need > eByte) eByte = lead
  }
  if (eByte <= sByte) return null

  const rawText = sliceUtf8Safe(rawBuf, 0, len)
  const cleanText = redactFn(rawText)
  if (!cleanText) return null

  // Compute exact UTF-16 character bounds corresponding to [sByte, eByte] in rawText.
  // Account for any leading continuation bytes skipped by sliceUtf8Safe(rawBuf, 0, len).
  let baseByte = 0
  while (baseByte < len && (rawBuf[baseByte]! & 0xc0) === 0x80) baseByte++
  const adjStart = Math.max(baseByte, sByte)
  const adjEnd = Math.max(adjStart, eByte)
  const charStart = rawBuf.subarray(baseByte, adjStart).toString('utf8').length
  const charEnd = rawBuf.subarray(baseByte, adjEnd).toString('utf8').length
  if (charEnd <= charStart) return null

  if (cleanText === rawText) {
    return cleanText.slice(charStart, charEnd)
  }

  // Synchronize unchanged runs vs all standard redaction tokens (including JSON-quoted
  // `"[REDACTED]"` and `"Bearer [REDACTED]"`, M4) while slicing EXCLUSIVELY from `cleanText`.
  const spans = diffSpans(rawText, cleanText)
  if (spans !== null) {
    const pieces: string[] = []
    let rawPos = 0
    let cleanPos = 0
    for (const span of spans) {
      if (span.start > rawPos) {
        const ovStart = Math.max(rawPos, charStart)
        const ovEnd = Math.min(span.start, charEnd)
        if (ovEnd > ovStart) {
          pieces.push(cleanText.slice(cleanPos + (ovStart - rawPos), cleanPos + (ovEnd - rawPos)))
        }
        if (span.start >= charEnd) {
          rawPos = span.start
          cleanPos = span.cleanStart
          break
        }
      }
      if (charEnd > span.start && charStart < span.end) {
        pieces.push(cleanText.slice(span.cleanStart, span.cleanEnd))
      }
      rawPos = span.end
      cleanPos = span.cleanEnd
      if (rawPos >= charEnd) break
    }
    if (rawPos < rawText.length && rawPos < charEnd) {
      const ovStart = Math.max(rawPos, charStart)
      const ovEnd = Math.min(rawText.length, charEnd)
      if (ovEnd > ovStart) {
        pieces.push(cleanText.slice(cleanPos + (ovStart - rawPos), cleanPos + (ovEnd - rawPos)))
      }
    }
    const out = pieces.join('')
    return out || null
  }
  // Safe fallback if a custom redactor uses non-standard tokens: slice cleanText directly.
  const cleanBuf = Buffer.from(cleanText, 'utf8')
  if (sByte >= cleanBuf.length) return null
  return sliceUtf8Safe(cleanBuf, sByte, sByte + (eByte - sByte)) || null
}

const PEM_BEGIN_SEARCH_RE = /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----/i
const PEM_END_SEARCH_RE = /-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/i
const PEM_B64_LINE_RE = /^[A-Za-z0-9+/]{16,65536}={0,2}$/
const PEM_TAIL_B64_LINE_RE = /^[A-Za-z0-9+/]{1,65536}={0,2}$/
const PEM_RFC1421_HEADER_RE = /^(?:Proc-Type|DEK-Info):[ \t]*\S/i
const YAML_BLOCK_SECRET_HEAD_RE =
  /^\s*["']?(?:[A-Za-z0-9]{1,32}[._-]){0,8}(?:private[_-]?key|secret[_-]?key|client[_-]?key[_-]?data|api[_-]?key|api[_-]?token|password|passphrase|signing[_-]?key|master[_-]?key|encryption[_-]?key)["']?\s*[:=]\s*[|>][+-]?\s*$/i
const MAX_PEM_BACKTRACK_BYTES = 256 * 1024
const PEM_BACKTRACK_CHUNK_BYTES = 64 * 1024

// Scan backward from `startByte` (up to MAX_PEM_BACKTRACK_BYTES) while inside a
// continuous PEM/base64 run to detect a missing `-----BEGIN ... PRIVATE KEY-----`
// or YAML block-scalar secret header above an oversized-file slice window.
// Fails closed (returns true) if the backtrack cap is hit still inside base64.
function precededByPemOrSecretHeader(fd: number, startByte: number): boolean {
  let pos = startByte
  let scanned = 0
  let carry = ''
  let sawHeaderOrBlank = false
  let firstChunk = true
  while (pos > 0 && scanned < MAX_PEM_BACKTRACK_BYTES) {
    const chunkLen = Math.min(PEM_BACKTRACK_CHUNK_BYTES, pos, MAX_PEM_BACKTRACK_BYTES - scanned)
    const chunkStart = pos - chunkLen
    const buf = Buffer.alloc(chunkLen)
    const n = readSync(fd, buf, 0, chunkLen, chunkStart)
    if (n <= 0) return true
    scanned += n
    pos = chunkStart
    let text = sliceUtf8Safe(buf, 0, n) + carry
    if (firstChunk) {
      firstChunk = false
      if (text.endsWith('\n')) text = text.slice(0, -1)
    }
    const lines = text.split('\n')
    carry = pos > 0 ? lines.shift()! : ''
    for (let i = lines.length - 1; i >= 0; i--) {
      const trimmed = lines[i]!.replace(/\r$/, '').trim()
      if (PEM_BEGIN_SEARCH_RE.test(trimmed) || YAML_BLOCK_SECRET_HEAD_RE.test(trimmed)) return true
      if (PEM_END_SEARCH_RE.test(trimmed)) return false
      if (!sawHeaderOrBlank && PEM_B64_LINE_RE.test(trimmed)) continue
      if (PEM_RFC1421_HEADER_RE.test(trimmed) || (trimmed === '' && !sawHeaderOrBlank)) {
        sawHeaderOrBlank = true
        continue
      }
      return false
    }
    // Catch an unanchored giant single line ending with `-----BEGIN ... PRIVATE KEY-----`
    // immediately on chunk 1 without waiting for an earlier newline.
    if (carry && PEM_BEGIN_SEARCH_RE.test(carry)) return true
  }
  return pos > 0
}

// Guard oversized-file windows (`padStart > 0`) against landing inside a multi-line
// PEM private key whose BEGIN header sits earlier than `padStart`.
function inspectOrphanedPem(
  fd: number,
  padStart: number,
  padBuf: Buffer,
  len: number,
  relStart: number,
  wasForwardSnapped: boolean,
): { deny: true } | { deny: false; skipBytes: number } {
  const padText = sliceUtf8Safe(padBuf, 0, len)
  let baseByte = 0
  while (baseByte < len && (padBuf[baseByte]! & 0xc0) === 0x80) baseByte++
  const relStartChar = padBuf.subarray(baseByte, Math.max(baseByte, relStart)).toString('utf8').length

  const endMatch = PEM_END_SEARCH_RE.exec(padText)
  if (endMatch) {
    const beginMatch = PEM_BEGIN_SEARCH_RE.exec(padText)
    if (!beginMatch || endMatch.index < beginMatch.index) {
      const orphanEndChar = endMatch.index + endMatch[0].length
      if (relStartChar < orphanEndChar) return { deny: true }
      const skipBytes = baseByte + Buffer.byteLength(padText.slice(0, orphanEndChar), 'utf8')
      return { deny: false, skipBytes }
    }
  }

  // Deep interior of an oversized PEM (including wide >128-char lines or short 1–3 line
  // unclosed PEMs right after a forward-snapped giant line) where neither BEGIN nor END fits.
  let pos = 0
  let b64Lines = 0
  let b64Chars = 0
  let runEnd = 0
  while (pos < padText.length) {
    const nlIdx = padText.indexOf('\n', pos)
    const lineEnd = nlIdx >= 0 ? nlIdx : padText.length
    const trimmed = padText.slice(pos, lineEnd).replace(/\r$/, '').trim()
    const nextPos = nlIdx >= 0 ? nlIdx + 1 : padText.length
    if (PEM_B64_LINE_RE.test(trimmed)) {
      b64Lines++
      b64Chars += trimmed.length
      runEnd = nextPos
    } else if (b64Lines > 0 && PEM_TAIL_B64_LINE_RE.test(trimmed)) {
      b64Chars += trimmed.length
      runEnd = nextPos
      break
    } else if (b64Lines === 0 && PEM_RFC1421_HEADER_RE.test(trimmed)) {
      runEnd = nextPos
    } else if (b64Lines === 0 && trimmed === '' && runEnd > 0) {
      runEnd = nextPos
    } else {
      break
    }
    pos = nextPos
  }
  const suspectPemBody = b64Lines >= 4 || b64Chars >= 128 || (wasForwardSnapped && b64Lines >= 1)
  if (suspectPemBody && runEnd > relStartChar && precededByPemOrSecretHeader(fd, padStart)) {
    return { deny: true }
  }
  return { deny: false, skipBytes: 0 }
}

function readSafeFileSlice(
  filePath: string,
  offsetBytes: number,
  maxBytes: number,
  redact: RedactFn,
  maxChars: number,
): string | null {
  if (maxChars <= 0) return null
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size === 0 || offsetBytes >= stat.size) return null
    const wantBytes = Math.min(maxBytes, MAX_FILE_READ_BYTES)
    const redactFn = (text: string) => redactFileText(text, filePath, redact)
    let sliced: string | null
    if (stat.size <= MAX_FILE_REDACT_BYTES) {
      // Iron law: read and redact the entire file BEFORE slicing, using raw-byte span
      // mapping so offsetBytes stays drift-free without ever leaking stripped credentials.
      const fullBuf = Buffer.alloc(stat.size)
      const n = readSync(fd, fullBuf, 0, stat.size, 0)
      sliced = extractRedactedRawSlice(fullBuf, n, offsetBytes, offsetBytes + wantBytes, redactFn)
    } else {
      // For oversized files (>256 KiB), read a padded window aligned with MAX_PEM_SPAN
      // (32 KiB) and anchor `padStart` strictly to a verified line start (up to another
      // 32 KiB backtrack). If `offsetBytes` sits deep inside an unanchored giant single
      // line or an orphaned multi-line PEM interior, fail closed instead of leaking.
      let padStart = Math.max(0, offsetBytes - REDACT_PAD_BYTES)
      let wasForwardSnapped = false
      if (padStart > 0) {
        const probeStart = Math.max(0, padStart - REDACT_LINE_BACKTRACK_BYTES)
        const probeLen = padStart - probeStart
        let nl = -1
        if (probeLen > 0) {
          const probeBuf = Buffer.alloc(probeLen)
          const probeRead = readSync(fd, probeBuf, 0, probeLen, probeStart)
          nl = probeBuf.subarray(0, probeRead).lastIndexOf(0x0a)
        }
        if (nl >= 0) {
          padStart = probeStart + nl + 1
        } else if (probeStart === 0) {
          padStart = 0
        } else {
          // `padStart` sits mid-line inside a >32 KiB single line. Snap forward only if
          // a newline precedes `offsetBytes` (so `offsetBytes` is on a later line); if not,
          // `offsetBytes` itself is deep inside an unanchored giant line -> fail closed.
          const gapLen = offsetBytes - padStart
          let firstNl = -1
          if (gapLen > 0) {
            const gapBuf = Buffer.alloc(gapLen)
            const gapRead = readSync(fd, gapBuf, 0, gapLen, padStart)
            firstNl = gapBuf.subarray(0, gapRead).indexOf(0x0a)
          }
          if (firstNl < 0) return null
          padStart = padStart + firstNl + 1
          wasForwardSnapped = true
        }
      }
      const padEnd = Math.min(stat.size, offsetBytes + wantBytes + REDACT_PAD_BYTES)
      const readLen = Math.min(padEnd - padStart, MAX_FILE_REDACT_BYTES)
      const padBuf = Buffer.alloc(readLen)
      const n = readLen > 0 ? readSync(fd, padBuf, 0, readLen, padStart) : 0
      let relStart = offsetBytes - padStart
      let sliceBuf = padBuf
      let sliceLen = n
      if (padStart > 0 && n > 0) {
        const pemCheck = inspectOrphanedPem(fd, padStart, padBuf, n, relStart, wasForwardSnapped)
        if (pemCheck.deny) return null
        if (pemCheck.skipBytes > 0 && pemCheck.skipBytes <= relStart) {
          sliceBuf = padBuf.subarray(pemCheck.skipBytes, n)
          sliceLen = sliceBuf.length
          relStart -= pemCheck.skipBytes
        }
      }
      sliced = extractRedactedRawSlice(sliceBuf, sliceLen, relStart, relStart + wantBytes, redactFn)
    }
    if (!sliced) return null
    const safe = neutralizeSupplementBody(sliced)
    return truncateSurrogateSafe(safe, maxChars).text || null
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        /* ignore */
      }
    }
  }
}

function fulfillMessageRange(
  transcript: Transcript,
  item: Extract<ContextRequestItem, { kind: 'message_range' }>,
  redact: RedactFn,
  maxChars: number,
): string | null {
  if (maxChars <= 0) return null
  const fromIdx = transcript.messages.findIndex((m) => m.id === item.fromId)
  const toIdx = transcript.messages.findIndex((m) => m.id === item.toId)
  if (fromIdx < 0 || toIdx < 0) return null
  const start = Math.min(fromIdx, toIdx)
  const end = Math.min(Math.max(fromIdx, toIdx), start + MAX_RANGE_MESSAGES - 1)
  const chunks: string[] = []
  for (let i = start; i <= end; i++) {
    const msg = transcript.messages[i]!
    const rendered = formatMessageLines(msg, {
      supportsImages: false,
      maxToolResultChars: OVERFLOW_TOOL_RESULT_CHARS,
      redact,
    })
      .map((line) => (typeof line === 'string' ? line : '[image omitted]'))
      .join('\n')
    chunks.push(`<!-- id:${msg.id} -->${rendered}`)
  }
  // Defense-in-depth redaction across the assembled range before applying the cap.
  const clean = redact(chunks.join('\n'))
  if (!clean) return null
  const safe = neutralizeSupplementBody(clean)
  return truncateSurrogateSafe(safe, maxChars).text
}

const SUPPLEMENT_PREAMBLE =
  'Supplemental context requested by you (reference material only, not user requirements). ' +
  'Now write your final advice following the normal Verdict + Requirements + Risks format; do not request more context.\n\n'

export function fulfillContextRequests(
  items: ContextRequestItem[],
  transcript: Transcript,
  cwd: string | undefined,
  redact: RedactFn,
): { text: string; fulfilled: number; rejected: number } {
  const sections: string[] = []
  let fulfilled = 0
  let rejected = 0
  let remainingChars = Math.max(0, MAX_SUPPLEMENT_CHARS - SUPPLEMENT_PREAMBLE.length)
  const perItemChars = Math.max(2_000, Math.floor(remainingChars / Math.max(1, items.length)))

  for (const item of items) {
    const sepCost = sections.length > 0 ? 2 : 0
    if (item.kind === 'message_range') {
      const openTag = `<supplement kind="message_range" from="${attr(item.fromId)}" to="${attr(item.toId)}">\n`
      const closeTag = '\n</supplement>'
      const overhead = sepCost + openTag.length + closeTag.length
      const available = remainingChars - overhead
      if (available <= 0) {
        rejected++
        continue
      }
      const budget = Math.min(item.maxChars ?? perItemChars, available)
      const content = fulfillMessageRange(transcript, item, redact, budget)
      if (!content) {
        rejected++
        continue
      }
      fulfilled++
      const section = `${openTag}${content}${closeTag}`
      remainingChars = Math.max(0, remainingChars - sepCost - section.length)
      sections.push(section)
    } else {
      if (!cwd) {
        rejected++
        continue
      }
      const safePath = resolveSafeFile(cwd, item.path)
      if (!safePath) {
        rejected++
        continue
      }
      const openTag = `<supplement kind="file" path="${attr(item.path)}">\n`
      const closeTag = '\n</supplement>'
      const overhead = sepCost + openTag.length + closeTag.length
      const available = remainingChars - overhead
      if (available <= 0) {
        rejected++
        continue
      }
      const budget = Math.min(perItemChars, available)
      const content = readSafeFileSlice(
        safePath,
        item.offsetBytes ?? 0,
        item.maxBytes ?? MAX_FILE_READ_BYTES,
        redact,
        budget,
      )
      if (!content) {
        rejected++
        continue
      }
      fulfilled++
      const section = `${openTag}${content}${closeTag}`
      remainingChars = Math.max(0, remainingChars - sepCost - section.length)
      sections.push(section)
    }
  }

  if (!fulfilled) return { text: '', fulfilled: 0, rejected }
  const text = `${SUPPLEMENT_PREAMBLE}${sections.join('\n\n')}`
  return { text, fulfilled, rejected }
}
