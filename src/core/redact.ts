// Shared credential and media redaction. This module must stay a zero-dependency
// leaf so both configuration and transcript projection can import it without
// adding cycles.

// Key names may carry a bounded prefix/compound segment such as x-api-key,
// x-goog-api-key or openai_api_key. The bounded prefix keeps text matching
// linear while binding the whole key name instead of starting mid-key.
const KEY_PREFIX = String.raw`(?:[A-Za-z0-9]{1,32}[._-]){0,8}`
const CREDENTIAL_KEYS =
  String.raw`api[_-]?key|api[_-]?token|access[_-]?token|refresh[_-]?token|auth[_-]?token|oauth[_-]?token|id[_-]?token|session[_-]?token|bearer[_-]?token|github[_-]?token|gitlab[_-]?token|bot[_-]?token|private[_-]?key|client[_-]?secret|client[_-]?key[_-]?data|secret[_-]?access[_-]?key|secret[_-]?key|signing[_-]?key|signing[_-]?secret|encryption[_-]?key|master[_-]?key|proxy[_-]?authorization|authorization|password|passwd|passphrase|smtp[_-]?pass(?:word)?|db[_-]?pass(?:word)?|frame_id|image_ref`
const KEYS = String.raw`${KEY_PREFIX}(?:${CREDENTIAL_KEYS})`
const AUTH_KEY_CORE = String.raw`proxy[_-]?authorization|authorization`
const AUTH_KEYS = String.raw`${KEY_PREFIX}(?:${AUTH_KEY_CORE})`
// Structured field names are matched in full without an arbitrary prefix
// segment cap; the anchored pattern stays linear on long property names.
export const secretKey = new RegExp(String.raw`^(?:[A-Za-z0-9._-]*[._-])?(?:${CREDENTIAL_KEYS})$`, 'i')
// Only a listed name is a scheme: Bearer and the like carry one token after
// them, a parameterized scheme carries the rest of its line or enclosing
// quoted string. Any other word after an Authorization key may be the
// credential itself, so just that word is redacted, exactly as far as the
// line's own delimiters go.
const TOKEN_SCHEMES = String.raw`(?:Bearer|Basic|Token|Api[_-]?Key|Negotiate|NTLM|SharedKey|DPoP)`
const PARAMETERIZED = String.raw`(?:Digest|OAuth|Hawk|AWS4-HMAC-SHA256)`
const AUTH = String.raw`(?:${TOKEN_SCHEMES}|${PARAMETERIZED})`
// Inside a JSON string or source code a quote is still escaped (\" or \'). Both
// single-escaped and double-encoded JSON strings (\\\" and \\\\) are recognized:
// the backslash stays with its quote, and the closing quote of a complete value
// is left in place.
function quoted(consume = false) {
  const close = (quote: string) => (consume ? quote : `(?=${quote})`)
  const escaped = String.raw`\\"`
  const escapedSingle = String.raw`\\'`
  const escapedDoubleBody = String.raw`(?:[^"\\\r\n]|\\\\\\\\|\\\\\\"|\\\\(?![\\"])|\\[^"\\\r\n])*`
  const escapedSingleBody = String.raw`(?:[^'\\\r\n]|\\\\\\\\|\\\\\\'|\\\\(?![\\'])|\\[^'\\\r\n])*`
  return String.raw`(?:"(?:[^"\\\r\n]|\\.)*${close('"')}|'(?:[^'\\\r\n]|\\.)*${close("'")})|(?:\\(?:"${escapedDoubleBody}${close(escaped)}|'${escapedSingleBody}${close(escapedSingle)}))`
}
// Only a complete escaped value is recognized. An escaped quote that nothing
// closes may belong to the text of another value, so it is never taken for the
// start of one.
const UNCLOSED = String.raw`"[^"\r\n]+|'[^'\r\n]+`
// One bare value: everything up to the next whitespace, delimiter, or an
// escaped closing quote (\" or \') at the end of a JSON-escaped string.
const BARE = String.raw`(?:[^\s,"'\`}\\]|\\\\|\\(?![\"'\\]))+`
// Allow credential keys and Bearer right after JSON-escaped whitespace (\n, \r,
// \t); the caller verifies backslash parity so \\n in a path is not treated as
// a newline escape.
const BOUNDARY = String.raw`(?:(?<![A-Za-z0-9])|(?<=\\[nrt]))`

const digestHead = new RegExp(
  String.raw`${BOUNDARY}(?<prefix>(?<open>\\?["']?)(?:${AUTH_KEYS})(?<close>\\?["']?)\s*[:=]\s*)(?:(?<quoted>${quoted()})|(?<unclosed>${UNCLOSED})|(?<scheme>${PARAMETERIZED}\s+))`,
  'gi',
)
const digestCoreHead = new RegExp(
  String.raw`(?:${AUTH_KEY_CORE})(?<close>\\?["']?)\s*[:=]\s*(?:(?<quoted>${quoted()})|(?<unclosed>${UNCLOSED})|(?<scheme>${PARAMETERIZED})(?<schemeWs>\s*))`,
  'gi',
)
const namedHead = new RegExp(
  String.raw`${BOUNDARY}(?<prefix>(?<open>\\?["']?)(?:${KEYS})(?<close>\\?["']?)\s*(?<sep>[:=])\s*)`,
  'gi',
)
const namedCoreHead = new RegExp(
  String.raw`(?:${CREDENTIAL_KEYS})(?<close>\\?["']?)\s*(?<sep>[:=])\s*`,
  'gi',
)
const quotedAt = new RegExp(quoted(), 'y')
const quotedConsumeAt = new RegExp(quoted(true), 'y')
const unclosedAt = new RegExp(UNCLOSED, 'y')
const authSchemeAt = new RegExp(String.raw`${AUTH}\s+`, 'iy')
const authSchemeBoundaryAt = new RegExp(String.raw`(?<scheme>${AUTH})(?<ws>\s*)`, 'iy')
const bareAt = new RegExp(BARE, 'y')
const bearer = new RegExp(String.raw`${BOUNDARY}(?<scheme>Bearer\s+)(?<token>${BARE})`, 'gi')
const bearerUnanchored = new RegExp(String.raw`(?<scheme>Bearer)(?<ws>\s*)`, 'gi')
const diffQuotedSchemeAt = new RegExp(String.raw`(?:${AUTH})\s+\[REDACTED\]`, 'iy')
const diffTrailingSchemeRe = new RegExp(String.raw`^(?:${AUTH})\s+$`, 'i')
// Only a URL with an explicit scheme carries credentials in front of its host.
// Everything up to the last `@` of the run belongs to them, as a URL parser sees it.
const userinfo =
  /(?<![A-Za-z0-9+.-])(?<scheme>[a-z][a-z0-9+.-]*:\/\/)[^\s/'"<>#?,;()]+@/gi

export type RedactSpan = { start: number; end: number; replacement: string }
export type DiffSpan = RedactSpan & { cleanStart: number; cleanEnd: number }
export type RedactedPart = { text: string; absorbed: boolean }
export type RedactFn = ((text: string) => string) & {
  redactParts?: (parts: string[], afterBreak?: readonly boolean[]) => RedactedPart[]
}

function lineEnd(text: string, from: number, limit = text.length): number {
  let i = from
  const max = Math.min(limit, text.length)
  while (i < max && text[i] !== '\r' && text[i] !== '\n') i++
  return i
}

function validBoundary(text: string, index: number, inEscapedDouble: boolean): boolean {
  if (index === 0) return true
  const prev = text[index - 1]
  if (!/[A-Za-z0-9]/.test(prev)) return true
  if (prev !== 'n' && prev !== 'r' && prev !== 't') return false
  let slashes = 0
  for (let i = index - 2; i >= 0 && text[i] === '\\'; i--) slashes++
  return (slashes & 1) === 1 || (inEscapedDouble && (slashes & 3) === 2)
}

function createQuoteTracker(text: string, boundaries?: ReadonlySet<number>) {
  let cursor = 0
  let inDouble = false
  let inEscapedDouble = false
  return {
    advance(to: number) {
      while (cursor < to) {
        if (boundaries?.has(cursor)) {
          // Chunk boundaries represent line separations in the original message,
          // so an unclosed quote in an earlier chunk must never bleed into later chunks.
          inDouble = false
          inEscapedDouble = false
        }
        const ch = text[cursor]
        if (ch === '\r' || ch === '\n') {
          inDouble = false
          inEscapedDouble = false
          cursor++
        } else if (ch === '"') {
          inDouble = !inDouble
          if (!inDouble) inEscapedDouble = false
          cursor++
        } else if (inDouble && ch === '\\') {
          if (cursor + 1 < to && !boundaries?.has(cursor + 1) && text[cursor + 1] === '"') {
            inEscapedDouble = !inEscapedDouble
            cursor += 2
          } else if (
            cursor + 3 < to &&
            !boundaries?.has(cursor + 1) &&
            !boundaries?.has(cursor + 2) &&
            !boundaries?.has(cursor + 3) &&
            text[cursor + 1] === '\\' &&
            text[cursor + 2] === '\\' &&
            (text[cursor + 3] === '"' || text[cursor + 3] === '\\')
          ) {
            cursor += 4
          } else if (
            cursor + 1 < to &&
            !boundaries?.has(cursor + 1) &&
            text[cursor + 1] !== '\r' &&
            text[cursor + 1] !== '\n'
          ) {
            cursor += 2
          } else {
            cursor++
          }
        } else {
          cursor++
        }
      }
      if (boundaries?.has(cursor)) {
        inDouble = false
        inEscapedDouble = false
      }
    },
    get inDouble() {
      return inDouble
    },
    get inEscapedDouble() {
      return inEscapedDouble
    },
  }
}

// Scan to the end of an enclosing quoted string on the same line, leaving its
// closing quote intact. In escaped mode (\" or \') also honor double-escaped
// inner quotes (\\\" and \\\\) and stop before an unescaped outer double quote.
function scanQuotedEnd(
  text: string,
  from: number,
  quote: '"' | "'",
  escaped: boolean,
  limit = text.length,
): number {
  let i = from
  const max = Math.min(limit, text.length)
  if (!escaped) {
    while (i < max) {
      const ch = text[i]
      if (ch === '\r' || ch === '\n' || ch === quote) return i
      if (ch === '\\' && i + 1 < max && text[i + 1] !== '\r' && text[i + 1] !== '\n') i += 2
      else i++
    }
    return i
  }
  while (i < max) {
    const ch = text[i]
    if (ch === '\r' || ch === '\n' || (quote === '"' && ch === '"')) return i
    if (ch === '\\') {
      if (i + 1 < max && text[i + 1] === quote) return i
      if (i + 3 < max && text[i + 1] === '\\' && text[i + 2] === '\\' && (text[i + 3] === quote || text[i + 3] === '\\')) i += 4
      else if (i + 1 < max && text[i + 1] !== '\r' && text[i + 1] !== '\n') i += 2
      else i++
    } else i++
  }
  return i
}

function skipHorizontal(text: string, at: number): number {
  let j = at
  while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j++
  return j
}

// Verify that `afterQuote` sits at a legal continuation of a JSON string value
// (not an unescaped quote inside a plain log line such as token=":x" or realm=",").
function isJsonValueBoundaryAfter(text: string, afterQuote: number, escaped: boolean): boolean {
  const j = skipHorizontal(text, afterQuote)
  if (j >= text.length) return true
  const ch = text[j]
  if (ch === '\r' || ch === '\n') return true
  if (escaped && ch === '"') return true
  if (ch === '}' || ch === ']') {
    const next = skipHorizontal(text, j + 1)
    if (next >= text.length) return true
    const c = text[next]
    return c === ',' || c === '}' || c === ']' || c === '\r' || c === '\n' || (escaped && c === '"')
  }
  if (ch !== ',') return false
  const next = skipHorizontal(text, j + 1)
  if (next >= text.length) return true
  const c = text[next]
  if (c === '\r' || c === '\n' || c === '{' || c === '[') return true
  if (c === '-' || (c >= '0' && c <= '9')) {
    const num = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(next, next + 64))
    if (num) {
      const after = text[next + num[0].length]
      if (!after || /[\s,}\]\r\n]/.test(after) || (escaped && after === '"')) return true
    }
    return false
  }
  for (const lit of ['true', 'false', 'null']) {
    if (text.startsWith(lit, next)) {
      const after = text[next + lit.length]
      if (!after || /[\s,}\]\r\n]/.test(after) || (escaped && after === '"')) return true
    }
  }
  if (!escaped && c === '"') {
    const close = scanQuotedEnd(text, next + 1, '"', false)
    if (text[close] !== '"') return false
    const after = skipHorizontal(text, close + 1)
    if (after >= text.length) return true
    const tail = text[after]
    return tail === ':' || tail === ',' || tail === ']' || tail === '\r' || tail === '\n'
  }
  if (escaped && c === '\\' && text[next + 1] === '"') {
    const close = scanQuotedEnd(text, next + 2, '"', true)
    if (text[close] !== '\\' || text[close + 1] !== '"') return false
    const after = skipHorizontal(text, close + 2)
    if (after >= text.length) return true
    const tail = text[after]
    return tail === ':' || tail === ',' || tail === ']' || tail === '"' || tail === '\r' || tail === '\n'
  }
  return false
}

function isClosingStringQuote(
  text: string,
  at: number,
  tracker: ReturnType<typeof createQuoteTracker>,
): boolean {
  if (tracker.inEscapedDouble) {
    return text[at] === '\\' && text[at + 1] === '"' && isJsonValueBoundaryAfter(text, at + 2, true)
  }
  if (tracker.inDouble) {
    return text[at] === '"' && isJsonValueBoundaryAfter(text, at + 1, false)
  }
  return false
}

function isClosedEnclosingDouble(text: string, valStart: number, end: number): boolean {
  if (text[end] !== '"') return false
  if (isJsonValueBoundaryAfter(text, end + 1, false)) return true
  // An unescaped quote immediately after `key=` inside a non-JSON line opens a
  // parameter value (e.g. `realm=" x", response="..."`), not the outer string.
  if (/(?:^|[\s,])[\w.-]+=$/.test(text.slice(valStart, end))) return false
  const next = text[end + 1]
  if (next === undefined || next === '\r' || next === '\n' || next === ')') return true
  if (next === ' ' || next === '\t') {
    const after = skipHorizontal(text, end + 1)
    const c = text[after]
    return c === undefined || c === '\r' || c === '\n' || (c !== '"' && c !== ',' && c !== ':')
  }
  return false
}

function scanJsonContainer(
  text: string,
  from: number,
  escaped: boolean,
  multiLineBudget: number,
  boundaries?: ReadonlySet<number>,
): { end: number; spent: number } {
  const stack: string[] = [text[from] === '{' ? '}' : ']']
  let i = from + 1
  let crossed = false
  let spent = 0
  const max = text.length
  while (i < max) {
    if (boundaries?.has(i)) {
      if (multiLineBudget <= 0) return { end: -1, spent }
      crossed = true
      spent++
      if (spent >= multiLineBudget) return { end: -1, spent }
    }
    const ch = text[i]
    if (ch === '\r' || ch === '\n') {
      if (escaped || multiLineBudget <= 0) return { end: -1, spent }
      crossed = true
      spent++
      if (spent >= multiLineBudget) return { end: -1, spent }
      i++
      continue
    }
    if (crossed) {
      spent++
      if (spent >= multiLineBudget) return { end: -1, spent }
    }
    if (!escaped) {
      if (ch === '"') {
        i++
        while (i < max) {
          const inner = text[i]
          if (inner === '"') {
            i++
            if (crossed) spent++
            break
          }
          if (inner === '\r' || inner === '\n') return { end: -1, spent }
          if (inner === '\\' && i + 1 < max && text[i + 1] !== '\r' && text[i + 1] !== '\n') {
            i += 2
            if (crossed) spent += 2
          } else {
            i++
            if (crossed) spent++
          }
          if (crossed && spent >= multiLineBudget) return { end: -1, spent }
        }
        continue
      }
    } else {
      if (ch === '"') return { end: -1, spent }
      if (ch === '\\' && text[i + 1] === '"') {
        i = scanQuotedEnd(text, i + 2, '"', true)
        if (text[i] === '\\' && text[i + 1] === '"') {
          i += 2
          continue
        }
        return { end: -1, spent }
      }
    }
    if (ch === '{') stack.push('}')
    else if (ch === '[') stack.push(']')
    else if (ch === '}' || ch === ']') {
      if (stack[stack.length - 1] !== ch) return { end: -1, spent }
      stack.pop()
      i++
      if (stack.length === 0) return { end: i, spent: 0 }
      continue
    }
    i++
  }
  return { end: -1, spent }
}

function resolveCoreKeyHead(
  text: string,
  keywordStart: number,
  close: string,
  inEscapedDouble: boolean,
  boundaries: ReadonlySet<number>,
  sortedBoundaries?: readonly number[],
): { headStart: number; open: string } | null {
  const isBoundary = (pos: number) => validBoundary(text, pos, inEscapedDouble) || boundaries.has(pos)
  let keyStart = keywordStart
  for (let seg = 0; seg < 8; seg++) {
    if (keyStart === 0) break
    const sep = text[keyStart - 1]
    if (sep !== '.' && sep !== '_' && sep !== '-') break
    const segEnd = keyStart - 1
    let pos = segEnd
    let boundaryInSeg = -1
    while (pos > 0 && /[A-Za-z0-9]/.test(text[pos - 1]!) && segEnd - pos < 32) {
      pos--
      if (boundaries.has(pos)) boundaryInSeg = pos
    }
    if (pos === segEnd) break
    if (pos > 0 && /[A-Za-z0-9]/.test(text[pos - 1]!)) {
      if (boundaryInSeg >= 0) keyStart = boundaryInSeg
      break
    }
    keyStart = pos
  }
  let candOpen = ''
  let candStart = keyStart
  if (keyStart >= 2 && text[keyStart - 2] === '\\' && (text[keyStart - 1] === '"' || text[keyStart - 1] === "'")) {
    candOpen = text.slice(keyStart - 2, keyStart)
    candStart = keyStart - 2
  } else if (keyStart >= 1 && (text[keyStart - 1] === '"' || text[keyStart - 1] === "'")) {
    candOpen = text[keyStart - 1]!
    candStart = keyStart - 1
  }
  // Never steal an opening/closing quote from an earlier chunk as an enclosing quote
  // (`!close`) if ANY chunk boundary sits between `candStart` and `keywordStart` (H1 / NH1).
  const nextBAfterCand = sortedBoundaries ? nextBoundaryAfter(sortedBoundaries, candStart) : -1
  const crossedChunkForOpen =
    boundaries.has(keyStart) || (nextBAfterCand > candStart && nextBAfterCand <= keywordStart)
  const canAttachOpen = !!candOpen && (!crossedChunkForOpen || (!!close && close === candOpen))
  if (canAttachOpen && isBoundary(candStart)) return { headStart: candStart, open: candOpen }
  if (isBoundary(keyStart)) return { headStart: keyStart, open: '' }
  return null
}

function upperBound(sorted: readonly number[], value: number): number {
  let lo = 0
  let hi = sorted.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (sorted[mid]! <= value) lo = mid + 1
    else hi = mid
  }
  return lo
}

function lowerBound(sorted: readonly number[], value: number): number {
  let lo = 0
  let hi = sorted.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (sorted[mid]! < value) lo = mid + 1
    else hi = mid
  }
  return lo
}

function nextBoundaryAfter(sortedBoundaries: readonly number[], pos: number): number {
  const idx = upperBound(sortedBoundaries, pos)
  return idx < sortedBoundaries.length ? sortedBoundaries[idx]! : -1
}

function chunkEndAt(sortedBoundaries: readonly number[], pos: number, textLen: number): number {
  const next = nextBoundaryAfter(sortedBoundaries, pos)
  return next >= 0 ? next : textLen
}

// Returns true when the next chunk starting at `pos` clearly opens a distinct
// non-secret unit (XML/runtime tag, bracketed log prefix, whitespace, non-ASCII/CJK
// prose, capitalized English sentence phrase, known HTTP/log verb, file path, or a
// new key=val / key: val assignment) without blocking split Base64 `=`/`==`,
// colon-delimited `id:secret`, or lowercase token tails (NH3 / NM1).
function stopsCrossChunkExtension(text: string, pos: number, chunkEnd: number): boolean {
  if (pos >= chunkEnd) return true
  const ch = text[pos]!
  if (ch === '<' || ch === '[' || ch === '\r' || ch === '\n' || ch === ' ' || ch === '\t') return true
  if (ch.charCodeAt(0) > 0x7f) return true
  const head = text.slice(pos, Math.min(chunkEnd, pos + 64))
  if (/^[A-Z][a-z]{1,15}[ \t]+\S/.test(head)) return true
  if (/^(?:HTTP|GET|POST|PUT|DELETE|PATCH|NOTE|TODO|WARN|ERROR|INFO|DEBUG|TRACE|FATAL|FAIL|PASS|OK)[ \t]+\S/.test(head))
    return true
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]*\.[A-Za-z]{1,6}(?:[\s,;:)\]]|$)/.test(head)) return true
  if (/^[A-Za-z_][A-Za-z0-9_.-]{0,31}(?:[ \t]*=[ \t]*[^=\s]|[ \t]*:[ \t]+\S)/.test(head)) return true
  return false
}

// Linear O(N) chunk-bounded BARE scanner matching the exact character rules of
// `BARE` (`(?:[^\s,"'`}\\]|\\\\|\\(?![\"'\\]))+`) while stopping immediately at
// chunk boundaries that open distinct prose, XML tags, file paths, or assignments.
function scanBareEnd(text: string, from: number, sortedBoundaries?: readonly number[]): number {
  if (!sortedBoundaries) {
    const b = matchSticky(bareAt, text, from)
    return b ? from + b[0].length : from
  }
  let i = from
  let bIdx = upperBound(sortedBoundaries, from)
  let nextB = bIdx < sortedBoundaries.length ? sortedBoundaries[bIdx]! : text.length
  while (i < text.length) {
    if (i === nextB) {
      const chunkEnd = bIdx + 1 < sortedBoundaries.length ? sortedBoundaries[bIdx + 1]! : text.length
      if (i > from && stopsCrossChunkExtension(text, i, chunkEnd)) break
      bIdx++
      nextB = bIdx < sortedBoundaries.length ? sortedBoundaries[bIdx]! : text.length
    }
    const ch = text[i]!
    if (
      ch === ' ' ||
      ch === '\t' ||
      ch === '\r' ||
      ch === '\n' ||
      ch === '\v' ||
      ch === '\f' ||
      ch === ',' ||
      ch === '"' ||
      ch === "'" ||
      ch === '`' ||
      ch === '}' ||
      /\s/.test(ch)
    ) {
      break
    }
    if (ch === '\\') {
      if (i + 1 >= text.length) break
      const next = text[i + 1]!
      if (next === '\\') {
        i += 2
        continue
      }
      if (next === '"' || next === "'") break
      i++
      continue
    }
    i++
  }
  return i
}

// Check if a closing quote found in a later chunk actually belongs to a
// self-balanced quoted string inside that chunk (e.g. `Please keep "quoted" text`)
// rather than closing an unclosed quote from an earlier chunk.
function isBalancedLaterChunkQuote(
  text: string,
  valStart: number,
  closeAt: number,
  quoteChar: '"' | "'",
  escaped: boolean,
  sortedBoundaries: readonly number[],
): boolean {
  const firstB = nextBoundaryAfter(sortedBoundaries, valStart)
  if (firstB < 0 || firstB > closeAt) return false
  const closeChunkIdx = upperBound(sortedBoundaries, closeAt) - 1
  const chunkStart = closeChunkIdx >= 0 ? sortedBoundaries[closeChunkIdx]! : 0
  const chunkEnd =
    closeChunkIdx + 1 < sortedBoundaries.length ? sortedBoundaries[closeChunkIdx + 1]! : text.length
  let count = 0
  for (let i = chunkStart; i < chunkEnd; i++) {
    const ch = text[i]!
    if (ch === '\r' || ch === '\n') break
    if (!escaped) {
      if (ch === '\\') {
        i++
        continue
      }
      if (ch === quoteChar) count++
    } else {
      if (ch === '\\' && text[i + 1] === quoteChar) {
        count++
        i++
      } else if (ch === '\\') {
        i++
      }
    }
  }
  return count > 0 && count % 2 === 0
}

const MAX_ADVANCE_REWIND_CHARS = 512

function advancePattern(
  pattern: RegExp,
  matchStart: number,
  consumedEnd: number,
  textLen: number,
  sortedBoundaries: readonly number[] | undefined,
  state: { maxConsumedEnd: number },
): void {
  if (sortedBoundaries && consumedEnd < textLen) {
    const prevMax = state.maxConsumedEnd
    if (consumedEnd > state.maxConsumedEnd) state.maxConsumedEnd = consumedEnd
    const firstIdx = upperBound(sortedBoundaries, matchStart)
    const lastIdx = lowerBound(sortedBoundaries, consumedEnd) - 1
    if (firstIdx <= lastIdx) {
      if (consumedEnd > prevMax) {
        // Rewind by a bounded character window (512 chars) before the new `consumedEnd`
        // frontier so arbitrarily many small chunks (e.g. 6-chunk JWT headers or
        // 7-chunk field names) are never skipped while worst-case time stays O(N) (NH4).
        const minPos = Math.max(matchStart + 1, consumedEnd - MAX_ADVANCE_REWIND_CHARS)
        const targetIdx = Math.max(firstIdx, lowerBound(sortedBoundaries, minPos))
        if (targetIdx <= lastIdx) {
          pattern.lastIndex = sortedBoundaries[targetIdx]!
          return
        }
      } else {
        // Already scanning inside the bounded tail of an existing frontier: step
        // strictly forward by one chunk boundary so we never re-rewind (O(N)).
        pattern.lastIndex = sortedBoundaries[firstIdx]!
        return
      }
    }
  }
  pattern.lastIndex = consumedEnd
}

function collectParameterizedSpans(
  text: string,
  boundaries?: ReadonlySet<number>,
  sortedBoundaries?: readonly number[],
): RedactSpan[] {
  const pattern = boundaries ? digestCoreHead : digestHead
  pattern.lastIndex = 0
  const spans: RedactSpan[] = []
  const tracker = createQuoteTracker(text, boundaries)
  const advState = { maxConsumedEnd: 0 }
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    let headStart = match.index
    let open = ''
    const groups = match.groups!
    const close = groups.close ?? ''
    if (boundaries) {
      tracker.advance(match.index)
      const resolved = resolveCoreKeyHead(
        text,
        match.index,
        close,
        tracker.inEscapedDouble,
        boundaries,
        sortedBoundaries,
      )
      if (!resolved) {
        pattern.lastIndex = match.index + 1
        continue
      }
      headStart = resolved.headStart
      open = resolved.open
    } else {
      tracker.advance(match.index)
      if (!validBoundary(text, match.index, tracker.inEscapedDouble)) {
        pattern.lastIndex = match.index + 1
        continue
      }
      open = groups.open ?? ''
    }
    const enclosing = open && !close ? open : ''
    if (groups.quoted || groups.unclosed) {
      const value = groups.quoted ?? groups.unclosed!
      const valAt = pattern.lastIndex - value.length
      if ((enclosing && value.startsWith(enclosing)) || (!enclosing && isClosingStringQuote(text, valAt, tracker))) {
        pattern.lastIndex = valAt
        continue
      }
      const openLen = value.startsWith('\\') ? 2 : 1
      const qOpen = value.slice(0, openLen)
      let consumedEnd = pattern.lastIndex
      let unclosed = !!groups.unclosed
      if (sortedBoundaries && !unclosed) {
        const qChar = (openLen === 2 ? qOpen[1] : qOpen) as '"' | "'"
        if (isBalancedLaterChunkQuote(text, valAt + openLen, consumedEnd, qChar, openLen === 2, sortedBoundaries)) {
          consumedEnd = chunkEndAt(sortedBoundaries, valAt + openLen, text.length)
          unclosed = true
        }
      } else if (sortedBoundaries && unclosed) {
        consumedEnd = Math.min(consumedEnd, chunkEndAt(sortedBoundaries, valAt + openLen, text.length))
      }
      spans.push({
        start: valAt + openLen,
        end: consumedEnd,
        replacement: unclosed ? `[REDACTED]${qOpen}` : '[REDACTED]',
      })
      advancePattern(pattern, match.index, consumedEnd, text.length, sortedBoundaries, advState)
      continue
    }
    // In compact mode, accept scheme followed either by explicit whitespace OR
    // directly by a chunk boundary (where `\n` separated scheme and params, M1).
    if (boundaries && !(groups.schemeWs && groups.schemeWs.length > 0) && !boundaries.has(pattern.lastIndex)) {
      pattern.lastIndex = match.index + 1
      continue
    }
    const valStart = pattern.lastIndex
    const maxLineEnd = sortedBoundaries ? chunkEndAt(sortedBoundaries, valStart, text.length) : text.length
    let valEnd = -1
    if (enclosing) {
      const escaped = open.startsWith('\\')
      const quote = (escaped ? open[1] : open) as '"' | "'"
      const end = scanQuotedEnd(text, valStart, quote, escaped, maxLineEnd)
      if (quote === "'") valEnd = end
      else if (escaped) {
        if (text[end] === '\\' && text[end + 1] === '"' && isJsonValueBoundaryAfter(text, end + 2, true)) valEnd = end
      } else if (isClosedEnclosingDouble(text, valStart, end)) {
        valEnd = end
      }
      if (valEnd < 0 || valEnd > maxLineEnd) valEnd = lineEnd(text, valStart, maxLineEnd)
    } else {
      if (tracker.inEscapedDouble) {
        const end = scanQuotedEnd(text, valStart, '"', true, maxLineEnd)
        if (text[end] === '\\' && text[end + 1] === '"' && isJsonValueBoundaryAfter(text, end + 2, true)) valEnd = end
      }
      if (valEnd < 0 && tracker.inDouble) {
        const end = scanQuotedEnd(text, valStart, '"', false, maxLineEnd)
        if (text[end] === '"' && isJsonValueBoundaryAfter(text, end + 1, false)) valEnd = end
      }
      if (valEnd < 0 || valEnd > maxLineEnd) valEnd = lineEnd(text, valStart, maxLineEnd)
    }
    if (valEnd <= valStart) continue
    void headStart
    spans.push({ start: valStart, end: valEnd, replacement: '[REDACTED]' })
    advancePattern(pattern, match.index, valEnd, text.length, sortedBoundaries, advState)
  }
  return spans
}

function redactParameterized(text: string): string {
  return applySpans(text, collectParameterizedSpans(text))
}

function matchSticky(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at
  return pattern.exec(text)
}

function collectYamlListItemSpan(
  text: string,
  itemValStart: number,
  spans: RedactSpan[],
  sortedBoundaries?: readonly number[],
): number {
  if (itemValStart >= text.length || text[itemValStart] === '\r' || text[itemValStart] === '\n') {
    return itemValStart
  }
  const iq = matchSticky(quotedAt, text, itemValStart)
  const iu = !iq ? matchSticky(unclosedAt, text, itemValStart) : null
  if (iq) {
    const openLen = iq[0].startsWith('\\') ? 2 : 1
    const qOpen = iq[0].slice(0, openLen)
    const qChar = (openLen === 2 ? qOpen[1] : qOpen) as '"' | "'"
    const consumedEnd = itemValStart + iq[0].length
    if (
      sortedBoundaries &&
      isBalancedLaterChunkQuote(text, itemValStart + openLen, consumedEnd, qChar, openLen === 2, sortedBoundaries)
    ) {
      const clampedEnd = chunkEndAt(sortedBoundaries, itemValStart + openLen, text.length)
      spans.push({ start: itemValStart + openLen, end: clampedEnd, replacement: `[REDACTED]${qOpen}` })
      return clampedEnd
    }
    spans.push({ start: itemValStart + openLen, end: consumedEnd, replacement: '[REDACTED]' })
    return consumedEnd
  }
  if (iu) {
    const openLen = iu[0].startsWith('\\') ? 2 : 1
    const qOpen = iu[0].slice(0, openLen)
    const rawEnd = itemValStart + iu[0].length
    const consumedEnd = sortedBoundaries
      ? Math.min(rawEnd, chunkEndAt(sortedBoundaries, itemValStart + openLen, text.length))
      : rawEnd
    spans.push({ start: itemValStart + openLen, end: consumedEnd, replacement: `[REDACTED]${qOpen}` })
    return consumedEnd
  }
  const ischeme = matchSticky(authSchemeAt, text, itemValStart)
  if (ischeme) {
    const afterScheme = itemValStart + ischeme[0].length
    const afterQuoted = matchSticky(quotedConsumeAt, text, afterScheme)
    const afterUnclosed = !afterQuoted ? matchSticky(unclosedAt, text, afterScheme) : null
    let consumedEnd = afterScheme
    if (afterQuoted) {
      consumedEnd = afterScheme + afterQuoted[0].length
      if (sortedBoundaries) {
        const qOpenLen = afterQuoted[0].startsWith('\\') ? 2 : 1
        const qOpen = afterQuoted[0].slice(0, qOpenLen)
        const qChar = (qOpenLen === 2 ? qOpen[1] : qOpen) as '"' | "'"
        const closeAt = consumedEnd - qOpenLen
        if (
          isBalancedLaterChunkQuote(
            text,
            afterScheme + qOpenLen,
            closeAt,
            qChar,
            qOpenLen === 2,
            sortedBoundaries,
          )
        ) {
          consumedEnd = chunkEndAt(sortedBoundaries, afterScheme + qOpenLen, text.length)
        }
      }
    } else if (afterUnclosed) {
      consumedEnd = afterScheme + afterUnclosed[0].length
      if (sortedBoundaries) consumedEnd = Math.min(consumedEnd, chunkEndAt(sortedBoundaries, afterScheme, text.length))
    } else {
      consumedEnd = scanBareEnd(text, afterScheme, sortedBoundaries)
    }
    if (consumedEnd > afterScheme) {
      spans.push({ start: afterScheme, end: consumedEnd, replacement: '[REDACTED]' })
      return consumedEnd
    }
    return afterScheme
  }
  const bare = scanBareEnd(text, itemValStart, sortedBoundaries)
  if (bare > itemValStart) {
    spans.push({ start: itemValStart, end: bare, replacement: '[REDACTED]' })
    return bare
  }
  return itemValStart
}

function collectNamedSpans(
  text: string,
  boundaries?: ReadonlySet<number>,
  sortedBoundaries?: readonly number[],
): RedactSpan[] {
  const pattern = boundaries ? namedCoreHead : namedHead
  pattern.lastIndex = 0
  const spans: RedactSpan[] = []
  let multiLineBudget = Math.max(4096, text.length)
  const tracker = createQuoteTracker(text, boundaries)
  const advState = { maxConsumedEnd: 0 }
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const groups = match.groups!
    const close = groups.close ?? ''
    const sep = groups.sep ?? ''
    let open = ''
    if (boundaries) {
      tracker.advance(match.index)
      const resolved = resolveCoreKeyHead(
        text,
        match.index,
        close,
        tracker.inEscapedDouble,
        boundaries,
        sortedBoundaries,
      )
      if (!resolved) {
        pattern.lastIndex = match.index + 1
        continue
      }
      open = resolved.open
    } else {
      tracker.advance(match.index)
      if (!validBoundary(text, match.index, tracker.inEscapedDouble)) {
        pattern.lastIndex = match.index + 1
        continue
      }
      open = groups.open ?? ''
    }
    const valStart = pattern.lastIndex
    const isJsonProp = sep === ':' && ((open === '"' && close === '"') || (open === '\\"' && close === '\\"'))
    const enclosing = open && !close ? open : ''

    if (enclosing && text.startsWith(enclosing, valStart)) continue
    if (!enclosing && isClosingStringQuote(text, valStart, tracker)) continue

    const q = matchSticky(quotedAt, text, valStart)
    if (q) {
      const openLen = q[0].startsWith('\\') ? 2 : 1
      const qOpen = q[0].slice(0, openLen)
      const qChar = (openLen === 2 ? qOpen[1] : qOpen) as '"' | "'"
      const consumedEnd = valStart + q[0].length
      if (
        sortedBoundaries &&
        isBalancedLaterChunkQuote(text, valStart + openLen, consumedEnd, qChar, openLen === 2, sortedBoundaries)
      ) {
        const clampedEnd = chunkEndAt(sortedBoundaries, valStart + openLen, text.length)
        spans.push({ start: valStart + openLen, end: clampedEnd, replacement: `[REDACTED]${qOpen}` })
        advancePattern(pattern, match.index, clampedEnd, text.length, sortedBoundaries, advState)
        continue
      }
      spans.push({ start: valStart + openLen, end: consumedEnd, replacement: '[REDACTED]' })
      advancePattern(pattern, match.index, consumedEnd, text.length, sortedBoundaries, advState)
      continue
    }
    const u = matchSticky(unclosedAt, text, valStart)
    if (u) {
      const openLen = u[0].startsWith('\\') ? 2 : 1
      const qOpen = u[0].slice(0, openLen)
      const rawEnd = valStart + u[0].length
      const consumedEnd = sortedBoundaries
        ? Math.min(rawEnd, chunkEndAt(sortedBoundaries, valStart + openLen, text.length))
        : rawEnd
      spans.push({ start: valStart + openLen, end: consumedEnd, replacement: `[REDACTED]${qOpen}` })
      advancePattern(pattern, match.index, consumedEnd, text.length, sortedBoundaries, advState)
      continue
    }
    if (text[valStart] === '{' || text[valStart] === '[') {
      // A key matched mid-name can still sit inside an escaped JSON string; its
      // closing quote is escaped even when the opening quote was not captured.
      const escaped = open === '\\"' || close === '\\"'
      const scanned = scanJsonContainer(text, valStart, escaped, multiLineBudget, boundaries)
      multiLineBudget = Math.max(0, multiLineBudget - scanned.spent)
      const maxEnd = sortedBoundaries ? chunkEndAt(sortedBoundaries, valStart, text.length) : text.length
      const valEnd =
        scanned.end >= 0
          ? scanned.end
          : escaped
            ? scanQuotedEnd(text, valStart, '"', false, maxEnd)
            : lineEnd(text, valStart, maxEnd)
      const valueQuote = open === close ? open : !open ? close : ''
      spans.push({
        start: valStart,
        end: valEnd,
        replacement: valueQuote ? `${valueQuote}[REDACTED]${valueQuote}` : '[REDACTED]',
      })
      advancePattern(pattern, match.index, valEnd, text.length, sortedBoundaries, advState)
      continue
    }
    const schemeMatch = boundaries
      ? matchSticky(authSchemeBoundaryAt, text, valStart)
      : matchSticky(authSchemeAt, text, valStart)
    const schemeValid =
      !!schemeMatch &&
      (!boundaries ||
        (schemeMatch.groups?.ws?.length ?? 0) > 0 ||
        boundaries.has(valStart + schemeMatch[0].length))
    if (schemeValid && schemeMatch) {
      const afterStart = valStart + schemeMatch[0].length
      if (enclosing && text.startsWith(enclosing, afterStart)) continue
      if (!enclosing && isClosingStringQuote(text, afterStart, tracker)) continue
      const afterQuoted = matchSticky(quotedConsumeAt, text, afterStart)
      const afterUnclosed = !afterQuoted ? matchSticky(unclosedAt, text, afterStart) : null
      let consumedEnd = afterStart
      if (afterQuoted) {
        consumedEnd = afterStart + afterQuoted[0].length
        if (sortedBoundaries) {
          const qOpenLen = afterQuoted[0].startsWith('\\') ? 2 : 1
          const qOpen = afterQuoted[0].slice(0, qOpenLen)
          const qChar = (qOpenLen === 2 ? qOpen[1] : qOpen) as '"' | "'"
          const closeAt = consumedEnd - qOpenLen
          if (
            isBalancedLaterChunkQuote(
              text,
              afterStart + qOpenLen,
              closeAt,
              qChar,
              qOpenLen === 2,
              sortedBoundaries,
            )
          ) {
            consumedEnd = chunkEndAt(sortedBoundaries, afterStart + qOpenLen, text.length)
          }
        }
      } else if (afterUnclosed) {
        consumedEnd = afterStart + afterUnclosed[0].length
        if (sortedBoundaries) consumedEnd = Math.min(consumedEnd, chunkEndAt(sortedBoundaries, afterStart, text.length))
      } else {
        consumedEnd = scanBareEnd(text, afterStart, sortedBoundaries)
      }
      if (consumedEnd > afterStart) {
        if (isJsonProp) {
          spans.push({
            start: valStart,
            end: consumedEnd,
            replacement: `${open}${schemeMatch[0]}[REDACTED]${open}`,
          })
        } else {
          spans.push({ start: afterStart, end: consumedEnd, replacement: '[REDACTED]' })
        }
        advancePattern(pattern, match.index, consumedEnd, text.length, sortedBoundaries, advState)
        continue
      }
    }
    // YAML sequence under a credential key (`api_token:\n  - secret-val`): avoid
    // redacting only the leading `-` bullet while leaving list item values exposed.
    if (
      sep === ':' &&
      text[valStart] === '-' &&
      valStart + 1 < text.length &&
      (text[valStart + 1] === ' ' || text[valStart + 1] === '\t')
    ) {
      if (boundaries) {
        // Compact view joins lines without `\n`: skip each `- ` bullet without redacting
        // `-`, and redact every consecutive same-indent item value across chunk boundaries
        // so split-key multi-item YAML lists never leak.
        let chunkStart = 0
        if (sortedBoundaries && sortedBoundaries.length) {
          let lo = 0
          let hi = sortedBoundaries.length - 1
          while (lo <= hi) {
            const mid = (lo + hi) >>> 1
            if (sortedBoundaries[mid]! <= valStart) {
              chunkStart = sortedBoundaries[mid]!
              lo = mid + 1
            } else {
              hi = mid - 1
            }
          }
        }
        let itemLineStart = valStart
        while (itemLineStart > chunkStart && text[itemLineStart - 1] !== '\n') itemLineStart--
        const itemIndent = valStart - itemLineStart
        let dashPos = valStart
        let lastEnd = valStart
        while (dashPos < text.length && text[dashPos] === '-') {
          let itemValStart = dashPos + 1
          while (itemValStart < text.length && (text[itemValStart] === ' ' || text[itemValStart] === '\t')) {
            itemValStart++
          }
          const itemEnd = collectYamlListItemSpan(text, itemValStart, spans, sortedBoundaries)
          lastEnd = Math.max(lastEnd, itemEnd)
          if (!sortedBoundaries) break
          let nextLine = itemEnd
          if (!boundaries.has(nextLine)) {
            const maxEnd = chunkEndAt(sortedBoundaries, nextLine, text.length)
            nextLine = lineEnd(text, nextLine, maxEnd)
          }
          if (nextLine >= text.length) break
          if (text[nextLine] === '\r' || text[nextLine] === '\n') {
            if (text[nextLine] === '\r') nextLine++
            if (text[nextLine] === '\n') nextLine++
          } else if (!boundaries.has(nextLine)) {
            break
          }
          let nextIndent = 0
          while (
            nextLine + nextIndent < text.length &&
            (text[nextLine + nextIndent] === ' ' || text[nextLine + nextIndent] === '\t')
          ) {
            nextIndent++
          }
          const candDash = nextLine + nextIndent
          if (
            candDash > dashPos &&
            nextIndent === itemIndent &&
            candDash + 1 < text.length &&
            text[candDash] === '-' &&
            (text[candDash + 1] === ' ' || text[candDash + 1] === '\t')
          ) {
            dashPos = candDash
          } else {
            break
          }
        }
        if (lastEnd > valStart) {
          advancePattern(pattern, match.index, lastEnd, text.length, sortedBoundaries, advState)
        }
        continue
      }
      if (/[\r\n]/.test(text.slice(match.index, valStart))) {
        let keyLineStart = match.index
        while (keyLineStart > 0 && text[keyLineStart - 1] !== '\n') keyLineStart--
        let keyIndent = 0
        while (
          keyLineStart + keyIndent < text.length &&
          (text[keyLineStart + keyIndent] === ' ' || text[keyLineStart + keyIndent] === '\t')
        ) {
          keyIndent++
        }
        let itemLineStart = valStart
        while (itemLineStart > 0 && text[itemLineStart - 1] !== '\n') itemLineStart--
        const itemIndent = valStart - itemLineStart
        if (itemIndent >= keyIndent) {
          let dashPos = valStart
          let lastEnd = valStart
          while (dashPos < text.length && text[dashPos] === '-') {
            let itemValStart = dashPos + 1
            while (itemValStart < text.length && (text[itemValStart] === ' ' || text[itemValStart] === '\t')) {
              itemValStart++
            }
            const itemEnd = collectYamlListItemSpan(text, itemValStart, spans)
            lastEnd = Math.max(lastEnd, itemEnd)
            const eol = lineEnd(text, itemEnd)
            if (eol >= text.length) break
            let nextLine = eol
            if (text[nextLine] === '\r') nextLine++
            if (text[nextLine] === '\n') nextLine++
            let nextIndent = 0
            while (
              nextLine + nextIndent < text.length &&
              (text[nextLine + nextIndent] === ' ' || text[nextLine + nextIndent] === '\t')
            ) {
              nextIndent++
            }
            const candDash = nextLine + nextIndent
            if (
              nextIndent === itemIndent &&
              candDash + 1 < text.length &&
              text[candDash] === '-' &&
              (text[candDash + 1] === ' ' || text[candDash + 1] === '\t')
            ) {
              dashPos = candDash
            } else {
              break
            }
          }
          if (lastEnd > valStart) {
            advancePattern(pattern, match.index, lastEnd, text.length, sortedBoundaries, advState)
            continue
          }
        }
      }
    }
    const bareEnd = scanBareEnd(text, valStart, sortedBoundaries)
    if (bareEnd > valStart) {
      spans.push({
        start: valStart,
        end: bareEnd,
        replacement: isJsonProp ? `${open}[REDACTED]${open}` : '[REDACTED]',
      })
      advancePattern(pattern, match.index, bareEnd, text.length, sortedBoundaries, advState)
    }
  }
  return spans
}

function redactNamed(text: string): string {
  return applySpans(text, collectNamedSpans(text))
}

function collectBearerSpans(
  text: string,
  boundaries?: ReadonlySet<number>,
  sortedBoundaries?: readonly number[],
): RedactSpan[] {
  const pattern = boundaries ? bearerUnanchored : bearer
  pattern.lastIndex = 0
  const spans: RedactSpan[] = []
  const tracker = createQuoteTracker(text, boundaries)
  const advState = { maxConsumedEnd: 0 }
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    tracker.advance(match.index)
    if (!validBoundary(text, match.index, tracker.inEscapedDouble) && !boundaries?.has(match.index)) {
      pattern.lastIndex = match.index + 1
      continue
    }
    const scheme = match.groups?.scheme ?? 'Bearer '
    const ws = match.groups?.ws ?? ''
    const tokenStart = match.index + scheme.length + ws.length
    // In compact mode, require either literal whitespace after `Bearer` OR an
    // exact chunk boundary right after `Bearer` (M1), never matching `BearerToken`.
    if (boundaries && ws.length === 0 && !boundaries.has(tokenStart)) {
      pattern.lastIndex = match.index + 1
      continue
    }
    const consumedEnd = boundaries ? scanBareEnd(text, tokenStart, sortedBoundaries) : pattern.lastIndex
    if (consumedEnd <= tokenStart) continue
    spans.push({ start: tokenStart, end: consumedEnd, replacement: '[REDACTED]' })
    advancePattern(pattern, match.index, consumedEnd, text.length, sortedBoundaries, advState)
  }
  return spans
}

function redactBearer(text: string): string {
  return applySpans(text, collectBearerSpans(text))
}

function collectUserinfoSpans(
  text: string,
  boundaries?: ReadonlySet<number>,
  sortedBoundaries?: readonly number[],
): RedactSpan[] {
  const spans: RedactSpan[] = []
  if (!boundaries) {
    userinfo.lastIndex = 0
    for (let match = userinfo.exec(text); match; match = userinfo.exec(text)) {
      const scheme = match.groups?.scheme ?? ''
      spans.push({
        start: match.index + scheme.length,
        end: match.index + match[0].length - 1,
        replacement: '[REDACTED]',
      })
    }
    return spans
  }
  // Linear O(N) scan anchored on `://` to avoid quadratic backtracking without lookbehind.
  let from = 0
  while (from < text.length) {
    const sep = text.indexOf('://', from)
    if (sep < 0) break
    let schemeStart = sep
    while (schemeStart > 0 && /[A-Za-z0-9+.-]/.test(text[schemeStart - 1]!)) schemeStart--
    // Trim leading non-letter scheme chars when glued to a chunk boundary.
    let validScheme = false
    if (schemeStart < sep && /[A-Za-z]/.test(text[schemeStart]!)) {
      validScheme = true
    } else {
      for (let p = schemeStart + 1; p < sep; p++) {
        if (boundaries.has(p) && /[A-Za-z]/.test(text[p]!)) {
          validScheme = true
          break
        }
      }
    }
    if (!validScheme) {
      from = sep + 3
      continue
    }
    let i = sep + 3
    let lastAt = -1
    while (i < text.length && !/[\s/'"<>#?,;()]/.test(text[i]!)) {
      if (text[i] === '@') lastAt = i
      i++
    }
    if (lastAt > sep + 3) {
      // If a chunk boundary falls between `://` and `@`, avoid misreading a complete
      // public URL (e.g. `https://github.com`) followed by `@mention` or `email@host`
      // in the next chunk as URL userinfo.
      const firstB = sortedBoundaries ? nextBoundaryAfter(sortedBoundaries, sep + 3) : -1
      let validCrossUserinfo = true
      if (firstB >= sep + 3 && firstB <= lastAt) {
        const beforeBoundary = text.slice(sep + 3, firstB)
        const wholeUserinfo = text.slice(sep + 3, lastAt)
        const hasColon = wholeUserinfo.includes(':')
        const looksLikeHost = beforeBoundary.includes('.') || /^localhost(?::\d+)?$/i.test(beforeBoundary)
        const looksLikeHostPort = /^(?:localhost|[^:@]+\.[^:@]+):\d+$/i.test(beforeBoundary)
        if (looksLikeHostPort || (!hasColon && looksLikeHost)) validCrossUserinfo = false
      }
      if (validCrossUserinfo) {
        spans.push({ start: sep + 3, end: lastAt, replacement: '[REDACTED]' })
        from = lastAt + 1
      } else {
        from = sep + 3
      }
    } else {
      from = sep + 3
    }
  }
  return spans
}

const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----/gi
const PEM_END_RE = /-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/gi
const PEM_BEGIN_AT = /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----/iy
const PEM_END_AT = /-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/iy
const PEM_RFC1421_AT = /(?:Proc-Type|DEK-Info):[ \t]*[A-Za-z0-9,._ -]+/iy
const PEM_BODY_SEG_AT = /[A-Za-z0-9+/=_]+/y
export const MAX_PEM_SPAN = 32 * 1024

// Strictly linear O(N) PEM private-key block redaction without a 32 KiB truncation
// cliff: handles arbitrarily large closed or unclosed PEM blocks (literal multi-line,
// indented YAML, RFC 1421 encrypted headers, JSON-escaped `\n`, and compact cross-chunk
// layouts) while stopping cleanly before normal prose/code lines.
function collectPemSpans(text: string): RedactSpan[] {
  PEM_BEGIN_RE.lastIndex = 0
  const spans: RedactSpan[] = []
  let nextEnd: { index: number; end: number } | null | undefined
  const findNextEnd = (from: number): { index: number; end: number } | null => {
    if (nextEnd !== undefined && (nextEnd === null || nextEnd.index >= from)) return nextEnd
    PEM_END_RE.lastIndex = from
    const m = PEM_END_RE.exec(text)
    nextEnd = m ? { index: m.index, end: m.index + m[0].length } : null
    return nextEnd
  }

  for (let match = PEM_BEGIN_RE.exec(text); match; match = PEM_BEGIN_RE.exec(text)) {
    const start = match.index
    const afterBegin = start + match[0].length
    let i = afterBegin
    let closedEnd = -1
    let atLineStart = false
    let lastGoodEnd = afterBegin

    while (i < text.length) {
      if (text[i] === '\r' || text[i] === '\n') {
        while (i < text.length && (text[i] === '\r' || text[i] === '\n')) i++
        atLineStart = true
        continue
      }
      if (text[i] === '\\' && i + 1 < text.length && (text[i + 1] === 'n' || text[i + 1] === 'r')) {
        i += 2
        atLineStart = true
        continue
      }
      if (
        text[i] === '\\' &&
        i + 2 < text.length &&
        text[i + 1] === '\\' &&
        (text[i + 2] === 'n' || text[i + 2] === 'r')
      ) {
        i += 3
        atLineStart = true
        continue
      }
      if (text[i] === ' ' || text[i] === '\t') {
        let wsEnd = i
        while (wsEnd < text.length && (text[wsEnd] === ' ' || text[wsEnd] === '\t')) wsEnd++
        if (atLineStart) {
          i = wsEnd
          continue
        }
        if (
          wsEnd >= text.length ||
          text[wsEnd] === '\r' ||
          text[wsEnd] === '\n' ||
          (text[wsEnd] === '\\' && wsEnd + 1 < text.length && (text[wsEnd + 1] === 'n' || text[wsEnd + 1] === 'r')) ||
          matchSticky(PEM_END_AT, text, wsEnd) !== null
        ) {
          i = wsEnd
          continue
        }
        break
      }

      const endHit = matchSticky(PEM_END_AT, text, i)
      if (endHit) {
        closedEnd = i + endHit[0].length
        break
      }
      if (matchSticky(PEM_BEGIN_AT, text, i)) break

      if (atLineStart) {
        const hdr = matchSticky(PEM_RFC1421_AT, text, i)
        if (hdr) {
          i += hdr[0].length
          lastGoodEnd = i
          atLineStart = false
          continue
        }
      }

      const seg = matchSticky(PEM_BODY_SEG_AT, text, i)
      if (seg) {
        const segEnd = i + seg[0].length
        let peek = segEnd
        while (peek < text.length && (text[peek] === ' ' || text[peek] === '\t')) peek++
        const validLineTail =
          peek >= text.length ||
          text[peek] === '\r' ||
          text[peek] === '\n' ||
          text[peek] === '"' ||
          text[peek] === "'" ||
          text[peek] === '\\' ||
          matchSticky(PEM_END_AT, text, peek) !== null
        if (!validLineTail) break
        i = segEnd
        lastGoodEnd = i
        atLineStart = false
        continue
      }
      break
    }

    let end = closedEnd >= 0 ? closedEnd : lastGoodEnd
    if (closedEnd < 0) {
      // Amortized O(N) fallback for unusual short closed PEMs whose interior includes
      // spaces or non-base64 commentary between BEGIN and END.
      const candEnd = findNextEnd(afterBegin)
      if (candEnd && candEnd.index <= afterBegin + MAX_PEM_SPAN) {
        PEM_BEGIN_RE.lastIndex = afterBegin
        const nextBegin = PEM_BEGIN_RE.exec(text)
        if (!nextBegin || nextBegin.index > candEnd.index) {
          end = candEnd.end
        }
      }
    }
    spans.push({ start, end, replacement: '[REDACTED]' })
    PEM_BEGIN_RE.lastIndex = end
  }
  return spans
}

function redactPemBlocks(text: string): string {
  return applySpans(text, collectPemSpans(text))
}

// Well-known high-entropy vendor secret token prefixes and 3-part JWTs.
const KNOWN_SECRET_CORE =
  String.raw`sk-(?:ant|proj|live|test)-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|ya29\.[0-9A-Za-z_-]{20,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}`
const knownSecret = new RegExp(
  String.raw`(?<![A-Za-z0-9_-])(?:${KNOWN_SECRET_CORE})(?![A-Za-z0-9_-])`,
  'g',
)
const knownSecretUnanchored = new RegExp(String.raw`(?:${KNOWN_SECRET_CORE})`, 'g')
const knownSecretExact = new RegExp(String.raw`^(?:${KNOWN_SECRET_CORE})$`)

function collectKnownSecretSpans(
  text: string,
  boundaries?: ReadonlySet<number>,
  sortedBoundaries?: readonly number[],
): RedactSpan[] {
  const spans: RedactSpan[] = []
  if (!boundaries) {
    knownSecret.lastIndex = 0
    for (let match = knownSecret.exec(text); match; match = knownSecret.exec(text)) {
      spans.push({ start: match.index, end: match.index + match[0].length, replacement: '[REDACTED]' })
    }
    return spans
  }
  knownSecretUnanchored.lastIndex = 0
  const advState = { maxConsumedEnd: 0 }
  for (let match = knownSecretUnanchored.exec(text); match; match = knownSecretUnanchored.exec(text)) {
    const start = match.index
    let end = start + match[0].length
    const leftOk = start === 0 || !/[A-Za-z0-9_-]/.test(text[start - 1]!) || boundaries.has(start)
    if (!leftOk) {
      knownSecretUnanchored.lastIndex = start + 1
      continue
    }
    // Trim greedy extension before an interior chunk boundary that clearly starts
    // unrelated prose/tags/paths once `[start, b)` already forms a complete secret (H4).
    if (sortedBoundaries) {
      const firstIdx = upperBound(sortedBoundaries, start)
      for (let k = firstIdx; k < sortedBoundaries.length; k++) {
        const b = sortedBoundaries[k]!
        if (b >= end) break
        const nextB = k + 1 < sortedBoundaries.length ? sortedBoundaries[k + 1]! : text.length
        if (stopsCrossChunkExtension(text, b, nextB) && knownSecretExact.test(text.slice(start, b))) {
          end = b
          break
        }
      }
    }
    const rightOk = (pos: number) => pos === text.length || !/[A-Za-z0-9_-]/.test(text[pos]!) || boundaries.has(pos)
    if (!rightOk(end)) {
      // Binary-search for the largest interior chunk boundary < end (O(log B), M3).
      let trimmedEnd = -1
      if (sortedBoundaries) {
        const lastIdx = lowerBound(sortedBoundaries, end) - 1
        for (let k = lastIdx; k >= 0; k--) {
          const b = sortedBoundaries[k]!
          if (b <= start) break
          if (knownSecretExact.test(text.slice(start, b))) {
            trimmedEnd = b
            break
          }
        }
      }
      if (trimmedEnd < 0) {
        knownSecretUnanchored.lastIndex = start + 1
        continue
      }
      end = trimmedEnd
    }
    spans.push({ start, end, replacement: '[REDACTED]' })
    advancePattern(knownSecretUnanchored, start, end, text.length, sortedBoundaries, advState)
  }
  return spans
}

function applySpans(text: string, spans: readonly RedactSpan[]): string {
  if (!spans.length) return text
  const merged = mergeSpans(spans)
  let out = ''
  let copied = 0
  for (const span of merged) {
    if (span.start < copied) continue
    out += text.slice(copied, span.start) + span.replacement
    copied = span.end
  }
  return copied ? out + text.slice(copied) : text
}

/** Redact credential-shaped values without touching ordinary words. */
export const redactCredentials: RedactFn = Object.assign(
  function redactCredentials(text: string): string {
    if (!text) return text
    let output = redactPemBlocks(text)
    output = redactParameterized(output)
    output = redactNamed(output)
    output = redactBearer(output)
    output = applySpans(output, collectUserinfoSpans(output))
    return applySpans(output, collectKnownSecretSpans(output))
  },
  {
    redactParts(parts: string[], afterBreak?: readonly boolean[]): RedactedPart[] {
      return redactParts(parts, { afterBreak })
    },
  },
)

const dataUrlStart = /data:/gi
const dataUrlType = /[\w.+/-]+/y
const dataUrlParamDouble =
  /;[\w.+-]+=(?:"(?!,+")(?:[^"\\\r\n]|\\[^\r\n])*"|\\"(?:[^"\\\r\n]|\\\\\\\\|\\\\\\"|\\\\(?![\\"\r\n])|\\[^\\\r\n])*\\"|[^;\s,"'<>)]+)/y
const dataUrlParamEscaped =
  /;[\w.+-]+=(?:"(?:[^"\\\r\n]|\\[^\r\n])*"|\\"(?!,+\\")(?:[^"\\\r\n]|\\\\\\\\|\\\\\\"|\\\\(?![\\"\r\n])|\\[^\\\r\n])*\\"|[^;\s,"'<>)]+)/y
const dataUrlParamPlain =
  /;[\w.+-]+=(?:"(?:[^"\\\r\n]|\\[^\r\n])*"|\\"(?:[^"\\\r\n]|\\\\\\\\|\\\\\\"|\\\\(?![\\"\r\n])|\\[^\\\r\n])*\\"|[^;\s,"'<>)]+)/y
const dataUrlBase64 = /;base64,/iy
const dataUrlPayload = /(?:[^\s"'<>\)\\]|\\\\|\\(?![\"'\\]))*/y
const base64Char = /[A-Za-z0-9+/]/
const payloadDelimiter = /["'<>)\]},;]/

// Run a sticky pattern at one offset; -1 when it does not match there.
function reach(pattern: RegExp, text: string, at: number): number {
  pattern.lastIndex = at
  const match = text.match(pattern)
  return match ? at + match[0].length : -1
}

// Follow newline-wrapped base64 lines until the payload is no longer a valid
// wrapped line. Only accept a run when the accumulated length is valid base64,
// so prose or key=value text after a data URL is not swallowed.
function wrappedLine(text: string, at: number) {
  let next = at
  if (text[next] === '\r' && text[next + 1] === '\n') next += 2
  else if (text[next] === '\n') next += 1
  else return
  const lineStart = next
  while (next < text.length && base64Char.test(text[next]!)) next++
  let padding = 0
  while (text[next] === '=' && padding < 2) {
    next++
    padding++
  }
  const length = next - lineStart
  if (length < 4) return
  const after = text[next]
  if (after !== undefined && after !== '\r' && after !== '\n' && !payloadDelimiter.test(after)) return
  return { end: next, length, padding, after, line: text.slice(lineStart, next) }
}
function wrapSignal(line: string, length: number, padding: number): boolean {
  if (length < 8) return false
  if (!padding && length >= 20 && /^[A-Z]+$/.test(line)) return length % 4 === 0
  if (!/[A-Z+/]/.test(line)) return false
  return length >= 40 || /[0-9+/]/.test(line)
}
function wrappedPayloadEnd(text: string, start: number, end: number): number {
  const firstLength = end - start
  const lineEndAt = (after: string | undefined) =>
    after === undefined || after === '\r' || after === '\n'
  // Standard MIME wrapping (76 columns, or another 8-column multiple at least
  // 64 wide) uses its own line rules. Other widths need either multiple
  // continuation lines consistent with the first width, or a single padded tail.
  const standardWrap = firstLength === 76 || (firstLength >= 64 && firstLength % 8 === 0)
  let mode: 'standard' | 'short' | 'multi' | 'tail' | 'none' = 'none'
  if (text.slice(start, end).endsWith('=')) mode = 'none'
  else if (standardWrap) mode = 'standard'
  else if (firstLength < 8) mode = 'short'
  else {
    const first = wrappedLine(text, end)
    if (first) {
      const second = wrappedLine(text, first.end)
      if (second) mode = 'multi'
      else if (
        first.length <= firstLength &&
        firstLength >= 20 &&
        first.padding > 0 &&
        lineEndAt(first.after)
      )
        mode = 'tail'
    }
  }
  if (mode === 'none') return end
  let total = firstLength
  let cursor = end
  let accepted = end
  for (;;) {
    const entry = wrappedLine(text, cursor)
    if (!entry) break
    const { line, length, padding, after, end: next } = entry
    total += length
    if (padding) {
      const body = length - padding
      const validPad = (padding === 1 && body % 4 === 3) || (padding === 2 && body % 4 === 2)
      if (
        (validPad && total % 4 === 0) ||
        ((mode === 'standard' || mode === 'multi' || mode === 'tail') && lineEndAt(after))
      )
        accepted = next
      break
    }
    if (mode === 'standard') {
      if (length !== firstLength && (!wrapSignal(line, length, padding) || total % 4 === 1)) break
    } else if (mode === 'multi') {
      if (length !== firstLength) {
        // A shorter tail must be the last base64 line; otherwise this is not
        // a wrapped payload but a run of unrelated base64-looking text lines.
        if (wrappedLine(text, next) || total % 4 !== 0) break
      }
    } else if (mode === 'short') {
      if (!(length === firstLength && length < 8 && /[A-Z+/=]/.test(line))) break
    } else if (mode === 'tail') {
      break
    }
    if (total % 4 === 0 || (mode === 'standard' && total % 4 !== 1)) accepted = next
    cursor = next
    if (after !== '\r' && after !== '\n') break
  }
  return accepted
}

// One forward scan. Parameter chains form a deterministic graph: when a chain
// fails to reach `;base64,`, unquoted chains jump straight to `end`, and quoted
// chains memoize their visited offsets so nested `data:` values are still
// inspected without quadratic rescanning.
function collectMediaDataUrlSpans(text: string): RedactSpan[] {
  const spans: RedactSpan[] = []
  let from = 0
  let dead: Set<number> | undefined
  for (;;) {
    dataUrlStart.lastIndex = from
    if (!dataUrlStart.test(text)) break
    const start = dataUrlStart.lastIndex - 5
    const matchedType = reach(dataUrlType, text, start + 5)
    const type = matchedType >= 0 ? matchedType : start + 5
    let end = type
    let firstQuoted = -1
    let visited: number[] | undefined
    const precededByEscapedDouble = start > 1 && text[start - 1] === '"' && text[start - 2] === '\\'
    const precededByDouble = start > 0 && text[start - 1] === '"' && !precededByEscapedDouble
    const dataUrlParam = precededByDouble
      ? dataUrlParamDouble
      : precededByEscapedDouble
        ? dataUrlParamEscaped
        : dataUrlParamPlain
    while (!dead?.has(end)) {
      const at = reach(dataUrlParam, text, end)
      if (at < 0) break
      if (firstQuoted < 0) {
        const eq = text.indexOf('=', end + 1)
        const ch = text[eq + 1]
        if (ch === '"' || (ch === '\\' && text[eq + 2] === '"')) firstQuoted = eq + 1
      }
      if (firstQuoted >= 0) (visited ??= []).push(end)
      end = at
    }
    const payloadStart = dead?.has(end) ? -1 : reach(dataUrlBase64, text, end)
    if (payloadStart >= 0) {
      const payloadEnd = wrappedPayloadEnd(
        text,
        payloadStart,
        reach(dataUrlPayload, text, payloadStart),
      )
      spans.push({ start, end: payloadEnd, replacement: '[media omitted]' })
      from = payloadEnd
    } else if (firstQuoted >= 0) {
      dead ??= new Set()
      if (visited) for (const pos of visited) dead.add(pos)
      dead.add(end)
      from = firstQuoted + 1
    } else if (end > type) from = end
    // Only without parameters can a later `data:` be the tail of the media type.
    else from = Math.max(start + 5, end - 4)
  }
  return spans
}

/** Replace inline base64 data URLs, including ones with MIME parameters. */
export function redactMediaDataUrls(text: string): string {
  return applySpans(text, collectMediaDataUrlSpans(text))
}

const base64Body = /^[A-Za-z0-9+/]{64,}={0,2}$/
const jsonBinaryField = /("(?:base64|blob|dataUrl)"\s*:\s*")((?:[^"\\\r\n]|\\.)*)"/gi
// Anchor on the key literal rather than an unanchored leading `\\+` run so long
// bare backslash runs stay O(N); backslash counts are measured linearly around
// each candidate key while keeping exact maximal-run `k = 2^L - 1` semantics.
const escapedJsonBinaryHead = /"(?:base64|blob|dataUrl)/gi
const escapedJsonBinaryWs = /\s*/y

function isJsonBinaryBody(raw: string, escapedBackslashes = 0): boolean {
  if (raw.length >= 4096) return true
  if (escapedBackslashes === 0) {
    const compact = raw.replace(/\\(.)|\s+/g, (m, ch: string | undefined) =>
      ch === 'r' || ch === 'n' || !ch ? '' : m,
    )
    return base64Body.test(compact)
  }
  const nlSlashes = escapedBackslashes + 1
  const compact = raw.replace(/(\\+)([rn])|\s+/g, (m, sl: string | undefined) =>
    !sl || sl.length === nlSlashes ? '' : m,
  )
  return base64Body.test(compact)
}

function collectJsonBinarySpans(text: string): RedactSpan[] {
  jsonBinaryField.lastIndex = 0
  const spans: RedactSpan[] = []
  for (let match = jsonBinaryField.exec(text); match; match = jsonBinaryField.exec(text)) {
    const prefix = match[1]!
    const body = match[2]!
    if (!isJsonBinaryBody(body)) continue
    const start = match.index + prefix.length
    spans.push({ start, end: start + body.length, replacement: '[media omitted]' })
  }
  return spans
}

function redactJsonBinary(text: string): string {
  return applySpans(text, collectJsonBinarySpans(text))
}

function collectEscapedJsonBinarySpans(text: string): RedactSpan[] {
  escapedJsonBinaryHead.lastIndex = 0
  const spans: RedactSpan[] = []
  for (let match = escapedJsonBinaryHead.exec(text); match; match = escapedJsonBinaryHead.exec(text)) {
    const quotePos = match.index
    // Count the maximal contiguous backslash run immediately before `"key`.
    let kStart = quotePos
    while (kStart > 0 && text[kStart - 1] === '\\') kStart--
    const k = quotePos - kStart
    if (k < 1) continue

    let p = quotePos + match[0].length
    let k2 = 0
    while (p + k2 < text.length && text[p + k2] === '\\') k2++
    if (k2 < 1 || text[p + k2] !== '"') continue
    p += k2 + 1

    escapedJsonBinaryWs.lastIndex = p
    p += escapedJsonBinaryWs.exec(text)![0].length
    if (text[p] !== ':') continue
    p++
    escapedJsonBinaryWs.lastIndex = p
    p += escapedJsonBinaryWs.exec(text)![0].length

    let k3 = 0
    while (p + k3 < text.length && text[p + k3] === '\\') k3++
    if (k3 < 1 || text[p + k3] !== '"') continue
    const valStart = p + k3 + 1

    if (k2 !== k || k3 !== k || ((k + 1) & k) !== 0) {
      escapedJsonBinaryHead.lastIndex = valStart
      continue
    }
    const unit = 2 * (k + 1)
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
    if (valEnd < 0) {
      escapedJsonBinaryHead.lastIndex = valStart
      continue
    }
    if (!isJsonBinaryBody(text.slice(valStart, valEnd), k)) {
      escapedJsonBinaryHead.lastIndex = after
      continue
    }
    spans.push({ start: valStart, end: valEnd, replacement: '[media omitted]' })
    escapedJsonBinaryHead.lastIndex = after
  }
  return spans
}

function redactEscapedJsonBinary(text: string): string {
  return applySpans(text, collectEscapedJsonBinarySpans(text))
}

// Shared media cleanup for prompts, sidecar records and audit originals: base64
// data URLs plus long encoded JSON binary fields. Structured screenshots use
// separate raw base64 fields and are not matched here.
export function redactMedia(text: string): string {
  return redactEscapedJsonBinary(redactJsonBinary(redactMediaDataUrls(text)))
}

function mergeSpans(spans: readonly RedactSpan[]): RedactSpan[] {
  if (spans.length <= 1) return spans.map((s) => ({ ...s }))
  const sorted = spans
    .slice()
    .sort((a, b) => a.start - b.start || b.end - a.end)
  const merged: RedactSpan[] = [{ ...sorted[0]! }]
  for (let i = 1; i < sorted.length; i++) {
    const next = sorted[i]!
    const cur = merged[merged.length - 1]!
    if (next.start < cur.end || (next.start === cur.end && cur.start === cur.end && next.start === next.end)) {
      if (next.end > cur.end) {
        cur.end = next.end
        cur.replacement =
          cur.replacement === '[media omitted]' && next.replacement === '[media omitted]'
            ? '[media omitted]'
            : '[REDACTED]'
      }
    } else if (
      next.start === cur.end &&
      cur.end > cur.start &&
      next.end > next.start &&
      cur.replacement === '[REDACTED]' &&
      next.replacement === '[REDACTED]'
    ) {
      cur.end = next.end
    } else {
      merged.push({ ...next })
    }
  }
  return merged
}

function collectKeySpans(text: string, keys: readonly string[]): RedactSpan[] {
  const spans: RedactSpan[] = []
  for (const key of keys) {
    if (!key) continue
    let from = 0
    while (from < text.length) {
      const idx = text.indexOf(key, from)
      if (idx < 0) break
      spans.push({ start: idx, end: idx + key.length, replacement: '[REDACTED]' })
      from = idx + key.length
    }
  }
  return spans
}

function collectBuiltinSpans(
  text: string,
  boundaries?: ReadonlySet<number>,
  sortedBoundaries?: readonly number[],
): RedactSpan[] {
  if (!text) return []
  return [
    ...collectMediaDataUrlSpans(text),
    ...collectJsonBinarySpans(text),
    ...collectEscapedJsonBinarySpans(text),
    ...collectPemSpans(text),
    ...collectParameterizedSpans(text, boundaries, sortedBoundaries),
    ...collectNamedSpans(text, boundaries, sortedBoundaries),
    ...collectBearerSpans(text, boundaries, sortedBoundaries),
    ...collectUserinfoSpans(text, boundaries, sortedBoundaries),
    ...collectKnownSecretSpans(text, boundaries, sortedBoundaries),
  ]
}

const DIFF_MARKERS = ['[REDACTED]', '[media omitted]'] as const
const DIFF_QUOTES = ['\\"', "\\'", '"', "'"] as const

function matchReplacementToken(text: string, at: number): number {
  for (const token of DIFF_MARKERS) {
    if (text.startsWith(token, at)) return at + token.length
  }
  for (const q of DIFF_QUOTES) {
    if (text.startsWith(q, at)) {
      const inner = at + q.length
      for (const token of DIFF_MARKERS) {
        if (text.startsWith(token, inner) && text.startsWith(q, inner + token.length)) {
          return inner + token.length + q.length
        }
      }
      // Also recognize JSON-property scheme redactions such as `"Bearer [REDACTED]"` (H3 / M4).
      diffQuotedSchemeAt.lastIndex = inner
      const scheme = diffQuotedSchemeAt.exec(text)
      if (scheme && text.startsWith(q, inner + scheme[0].length)) {
        return inner + scheme[0].length + q.length
      }
    }
  }
  return -1
}

// Recover exact raw & clean spans from an arbitrary redaction callback `(text) => string`.
// Runs in linear O(N) time by caching per-marker search cursors, coalesces adjacent
// replacement tokens to avoid zero-length span distortion, and returns null if the
// callback produced a non-standard token so callers never fall back to raw plaintext.
export function diffSpans(raw: string, clean: string): DiffSpan[] | null {
  if (clean === raw) return []
  const spans: DiffSpan[] = []
  const markerPos = new Int32Array(DIFF_MARKERS.length).fill(-2)
  const nextMarker = (from: number): { index: number; token: string } | null => {
    let bestIndex = -1
    let bestToken = ''
    for (let m = 0; m < DIFF_MARKERS.length; m++) {
      let idx = markerPos[m]!
      if (idx === -1) continue
      if (idx < from) {
        idx = clean.indexOf(DIFF_MARKERS[m]!, from)
        markerPos[m] = idx
      }
      if (idx >= 0 && (bestIndex < 0 || idx < bestIndex)) {
        bestIndex = idx
        bestToken = DIFF_MARKERS[m]!
      }
    }
    return bestIndex >= 0 ? { index: bestIndex, token: bestToken } : null
  }

  let i = 0
  let j = 0
  while (i < raw.length || j < clean.length) {
    const runStartI = i
    while (i < raw.length && j < clean.length && raw[i] === clean[j]) {
      i++
      j++
    }
    if (i >= raw.length && j >= clean.length) break
    let jEnd = matchReplacementToken(clean, j)
    if (jEnd < 0) {
      const maxBack = Math.min(i - runStartI, 32)
      for (let k = 1; k <= maxBack; k++) {
        const end = matchReplacementToken(clean, j - k)
        if (end >= 0) {
          i -= k
          j -= k
          jEnd = end
          break
        }
      }
    }
    if (jEnd < 0) return null
    // Coalesce immediately adjacent replacement tokens (e.g. `[REDACTED][REDACTED]`)
    // into one span instead of emitting a bogus zero-length prefix span (L1).
    for (let adjEnd = matchReplacementToken(clean, jEnd); adjEnd > jEnd; adjEnd = matchReplacementToken(clean, jEnd)) {
      jEnd = adjEnd
    }

    const trySync = (candJEnd: number): number => {
      const next = nextMarker(candJEnd)
      if (!next) {
        const tail = clean.slice(candJEnd)
        if (tail.length === 0) return raw.length
        if (raw.length - tail.length >= i && raw.endsWith(tail)) return raw.length - tail.length
        return -1
      }
      const anchor = clean.slice(candJEnd, next.index)
      if (anchor.length === 0) return i
      const found = raw.indexOf(anchor, i)
      if (found >= 0) return found
      // Handle a quoted marker `"[REDACTED]"` or `"Bearer [REDACTED]"` immediately following anchor.
      for (const q of DIFF_QUOTES) {
        const qPos = anchor.lastIndexOf(q)
        if (qPos >= 0) {
          const afterQ = anchor.slice(qPos + q.length)
          if (afterQ === '' || diffTrailingSchemeRe.test(afterQ)) {
            const trimmed = anchor.slice(0, qPos)
            if (!trimmed) return i
            const f2 = raw.indexOf(trimmed, i)
            if (f2 >= 0) return f2
          }
        }
      }
      return -1
    }

    let iEnd = trySync(jEnd)
    if (iEnd < 0) {
      // Unclosed quoted value redactions append a closing quote after `[REDACTED]`.
      for (const q of DIFF_QUOTES) {
        if (clean.startsWith(q, jEnd)) {
          const synced = trySync(jEnd + q.length)
          if (synced >= 0) {
            jEnd += q.length
            iEnd = synced
            break
          }
        }
      }
    }
    if (iEnd < 0) return null
    spans.push({ start: i, end: iEnd, cleanStart: j, cleanEnd: jEnd, replacement: clean.slice(j, jEnd) })
    i = iEnd
    j = jEnd
  }
  return spans
}

// Bounded anchor-splitting diff for non-standard custom callbacks so multiple
// separate custom redactions never collapse untouched interior slots into one span.
function fallbackDiffSpans(
  raw: string,
  clean: string,
  rStart = 0,
  rEnd = raw.length,
  cStart = 0,
  cEnd = clean.length,
  depth = 0,
): RedactSpan[] {
  let rs = rStart
  let re = rEnd
  let cs = cStart
  let ce = cEnd
  while (rs < re && cs < ce && raw[rs] === clean[cs]) {
    rs++
    cs++
  }
  while (rs < re && cs < ce && raw[re - 1] === clean[ce - 1]) {
    re--
    ce--
  }
  if (rs === re && cs === ce) return []
  const rLen = re - rs
  const cLen = ce - cs
  if (depth < 16 && rLen >= 8 && cLen >= 8) {
    const step = Math.max(1, Math.floor(rLen / 64))
    let bestR = -1
    let bestC = -1
    let bestLen = 0
    for (let rp = rs; rp + 4 <= re; rp += step) {
      const needle = raw.slice(rp, rp + 4)
      const hit = clean.indexOf(needle, cs)
      if (hit >= 0 && hit + 4 <= ce) {
        let aR = rp
        let aC = hit
        while (aR > rs && aC > cs && raw[aR - 1] === clean[aC - 1]) {
          aR--
          aC--
        }
        let bR = rp + 4
        let bC = hit + 4
        while (bR < re && bC < ce && raw[bR] === clean[bC]) {
          bR++
          bC++
        }
        const len = bR - aR
        if (len > bestLen && aR > rs && bR < re && aC > cs && bC < ce) {
          bestLen = len
          bestR = aR
          bestC = aC
        }
      }
    }
    if (bestLen >= 4) {
      return [
        ...fallbackDiffSpans(raw, clean, rs, bestR, cs, bestC, depth + 1),
        ...fallbackDiffSpans(raw, clean, bestR + bestLen, re, bestC + bestLen, ce, depth + 1),
      ]
    }
  }
  return [{ start: rs, end: re, replacement: clean.slice(cs, ce) }]
}

function mapCleanIndexToRaw(spans: readonly DiffSpan[], cleanIdx: number, rawLen: number, isEnd: boolean): number {
  let rawPos = 0
  let cleanPos = 0
  for (const s of spans) {
    if (cleanIdx < s.cleanStart) return rawPos + (cleanIdx - cleanPos)
    if (cleanIdx === s.cleanStart) return s.start
    if (cleanIdx < s.cleanEnd) return isEnd ? s.end : s.start
    rawPos = s.end
    cleanPos = s.cleanEnd
  }
  return Math.min(rawLen, rawPos + (cleanIdx - cleanPos))
}

// Extract only custom-callback redactions from `compactStr` while subtracting
// unboundary-aware single-string built-in spans — and recursively re-scanning the
// stripped inner slice of any strictly-shorter greedy built-in span (e.g. Digest or
// unclosed quote) so an opaque custom secret inside later chunks can never be dropped.
function extractCustomOnlyCompactSpans(
  compactStr: string,
  custom: (text: string) => string,
  depth = 0,
): RedactSpan[] | null {
  const postCompact = custom(compactStr)
  if (postCompact === compactStr) return []
  const compactDiff = diffSpans(compactStr, postCompact)
  if (compactDiff === null) return null
  const builtinClean = redactCredentials(redactMedia(compactStr))
  if (builtinClean === compactStr) return compactDiff
  const builtinDiff = diffSpans(compactStr, builtinClean)
  if (!builtinDiff) return compactDiff
  const builtinKeys = new Set(builtinDiff.map((s) => `${s.start}:${s.end}`))
  const out: RedactSpan[] = []
  for (const s of compactDiff) {
    if (!builtinKeys.has(`${s.start}:${s.end}`)) {
      out.push(s)
    } else if (depth < 4 && s.end > s.start && s.end - s.start < compactStr.length) {
      const inner = compactStr.slice(s.start, s.end)
      const innerSpans = extractCustomOnlyCompactSpans(inner, custom, depth + 1)
      if (innerSpans === null) return null
      for (const is of innerSpans) {
        out.push({ start: s.start + is.start, end: s.start + is.end, replacement: is.replacement })
      }
    }
  }
  return out
}

function customCompactFallbackSpans(
  compactStr: string,
  custom: (text: string) => string,
  depth = 0,
): RedactSpan[] {
  const postCompact = custom(compactStr)
  if (postCompact === compactStr) return []
  const builtinClean = redactCredentials(redactMedia(compactStr))
  if (builtinClean === compactStr) {
    return fallbackDiffSpans(compactStr, postCompact)
  }
  const builtinSpans = diffSpans(compactStr, builtinClean)
  if (!builtinSpans) return fallbackDiffSpans(compactStr, postCompact)
  const out: RedactSpan[] = []
  if (postCompact !== builtinClean) {
    for (const s of fallbackDiffSpans(builtinClean, postCompact)) {
      out.push({
        start: mapCleanIndexToRaw(builtinSpans, s.start, compactStr.length, false),
        end: mapCleanIndexToRaw(builtinSpans, s.end, compactStr.length, true),
        replacement: s.replacement,
      })
    }
  }
  if (depth < 4) {
    // When built-in redaction inside `custom` masked outside segments, scan them individually.
    if (postCompact === builtinClean) {
      let pos = 0
      for (const bs of builtinSpans) {
        if (bs.start > pos) {
          const seg = compactStr.slice(pos, bs.start)
          for (const s of customCompactFallbackSpans(seg, custom, depth + 1)) {
            out.push({ start: pos + s.start, end: pos + s.end, replacement: s.replacement })
          }
        }
        pos = bs.end
      }
      if (pos < compactStr.length) {
        const seg = compactStr.slice(pos)
        for (const s of customCompactFallbackSpans(seg, custom, depth + 1)) {
          out.push({ start: pos + s.start, end: pos + s.end, replacement: s.replacement })
        }
      }
    }
    // Always re-scan the stripped inner value slice of any strictly-shorter greedy built-in
    // span (omitting its leading Digest/quote trigger header) so hidden custom secrets never leak.
    for (const bs of builtinSpans) {
      if (bs.end > bs.start && bs.end - bs.start < compactStr.length) {
        const inner = compactStr.slice(bs.start, bs.end)
        for (const s of customCompactFallbackSpans(inner, custom, depth + 1)) {
          out.push({ start: bs.start + s.start, end: bs.start + s.end, replacement: s.replacement })
        }
      }
    }
  }
  return out
}

function buildPartCoords(texts: readonly string[]): {
  nlText: string
  compactText: string
  slotStart: number[]
  slotEnd: number[]
  compactToNl: Int32Array
} {
  const slotStart = new Array<number>(texts.length)
  const slotEnd = new Array<number>(texts.length)
  let nlPos = 0
  let compactLen = 0
  for (let k = 0; k < texts.length; k++) {
    const len = texts[k]!.length
    slotStart[k] = nlPos
    slotEnd[k] = nlPos + len
    nlPos += len + 1
    compactLen += len
  }
  const nlText = texts.join('\n')
  const compactText = texts.join('')
  const compactToNl = new Int32Array(compactLen + 1)
  let cPos = 0
  for (let k = 0; k < texts.length; k++) {
    const s = slotStart[k]!
    const len = texts[k]!.length
    for (let offset = 0; offset < len; offset++) compactToNl[cPos + offset] = s + offset
    cPos += len
  }
  compactToNl[compactLen] = nlText.length
  return { nlText, compactText, slotStart, slotEnd, compactToNl }
}

function applySequentialCustomFallback(
  initial: RedactedPart[],
  custom: (text: string) => string,
  afterBreak?: readonly boolean[],
): RedactedPart[] {
  const runCompactOnly = (items: RedactedPart[]): RedactedPart[] => {
    if (items.length <= 1) return items
    const coords = buildPartCoords(items.map((p) => p.text))
    const compactSpans = customCompactFallbackSpans(coords.compactText, custom)
    if (!compactSpans.length) return items
    const projected = projectCompactSpans(compactSpans, coords.compactToNl, coords.nlText.length)
    const applied = applySpansToParts(
      items.map((p) => p.text),
      coords.nlText,
      coords.slotStart,
      coords.slotEnd,
      mergeSpans(projected),
    )
    return applied.map((p, k) => ({ text: items[k]!.absorbed ? '' : p.text, absorbed: items[k]!.absorbed || p.absorbed }))
  }

  const runGroup = (items: RedactedPart[]): RedactedPart[] => {
    if (items.length <= 1) return items
    let cur = items
    // Pass 1: newline-joined custom redactions strictly within one contiguous non-image group.
    const c1 = buildPartCoords(cur.map((p) => p.text))
    const postNl = custom(c1.nlText)
    if (postNl !== c1.nlText) {
      const nlSpans = fallbackDiffSpans(c1.nlText, postNl)
      if (nlSpans.length) {
        const applied = applySpansToParts(
          cur.map((p) => p.text),
          c1.nlText,
          c1.slotStart,
          c1.slotEnd,
          mergeSpans(nlSpans),
        )
        cur = applied.map((p, k) => ({ text: cur[k]!.absorbed ? '' : p.text, absorbed: cur[k]!.absorbed || p.absorbed }))
      }
    }
    // Pass 2: compact-joined custom redactions on the updated slots within the group.
    return runCompactOnly(cur)
  }

  // Partition by image barriers (`afterBreak`) and process each contiguous group independently.
  const grouped = initial.slice()
  const groups: Array<{ start: number; end: number }> = []
  let gStart = 0
  while (gStart < grouped.length) {
    let gEnd = gStart + 1
    while (gEnd < grouped.length && !afterBreak?.[gEnd]) gEnd++
    groups.push({ start: gStart, end: gEnd })
    if (gEnd - gStart > 1) {
      const updated = runGroup(grouped.slice(gStart, gEnd))
      for (let i = 0; i < updated.length; i++) grouped[gStart + i] = updated[i]!
    }
    gStart = gEnd
  }
  if (groups.length <= 1) return grouped

  // Cross-image pass is STRICTLY compact-only (never joining across an image barrier with `\n`):
  // check adjacent group pairs first so independent middle groups are never swept into one span,
  // then run a final compact-only safety check if a single secret spans 3+ image-separated groups.
  for (let m = 0; m + 1 < groups.length; m++) {
    const start = groups[m]!.start
    const end = groups[m + 1]!.end
    const updated = runCompactOnly(grouped.slice(start, end))
    for (let i = 0; i < updated.length; i++) grouped[start + i] = updated[i]!
  }
  return groups.length > 2 ? runCompactOnly(grouped) : grouped
}

function projectCompactSpans(
  compactSpans: readonly RedactSpan[],
  compactToNl: Int32Array,
  nlLen: number,
): RedactSpan[] {
  const out: RedactSpan[] = []
  const compactLen = compactToNl.length - 1
  for (const span of compactSpans) {
    if (span.start < span.end) {
      const nlStart = compactToNl[span.start]!
      const nlEnd = compactToNl[span.end - 1]! + 1
      out.push({ start: nlStart, end: nlEnd, replacement: span.replacement })
    } else {
      const nlPos = span.start < compactLen ? compactToNl[span.start]! : nlLen
      out.push({ start: nlPos, end: nlPos, replacement: span.replacement })
    }
  }
  return out
}

function applySpansToParts(
  parts: readonly string[],
  nlText: string,
  slotStart: readonly number[],
  slotEnd: readonly number[],
  merged: readonly RedactSpan[],
): RedactedPart[] {
  const out: RedactedPart[] = new Array(parts.length)
  let si = 0
  for (let k = 0; k < parts.length; k++) {
    const s = slotStart[k]!
    const e = slotEnd[k]!
    const original = parts[k]!
    while (si < merged.length && (merged[si]!.end < s || (merged[si]!.end === s && merged[si]!.start < s))) {
      si++
    }
    let pos = s
    let buf = ''
    let touched = false
    let emittedReplacement = false
    let j = si
    while (j < merged.length) {
      const span = merged[j]!
      if (span.start > e || (span.start === e && span.end > e)) break
      touched = true
      const ovStart = Math.max(span.start, s)
      const ovEnd = Math.min(span.end, e)
      if (ovStart > pos) buf += nlText.slice(pos, ovStart)
      if (span.start >= s) {
        buf += span.replacement
        emittedReplacement = true
      }
      pos = Math.max(pos, ovEnd)
      if (span.end <= e) j++
      else break
    }
    if (!touched) {
      out[k] = { text: original, absorbed: false }
    } else {
      if (pos < e) buf += nlText.slice(pos, e)
      out[k] = { text: buf, absorbed: buf.length === 0 && !emittedReplacement }
    }
    si = j
  }
  return out
}

/**
 * Redact a sequence of text parts in-place across both newline-joined (`\n`) and
 * chunk-boundary-bridged coordinates, projecting every redacted span back to its
 * original part slot without reordering blocks or falling back to raw plaintext.
 */
export function redactParts(
  parts: readonly string[],
  options: {
    keys?: readonly string[]
    custom?: (text: string) => string
    afterBreak?: readonly boolean[]
  } = {},
): RedactedPart[] {
  if (parts.length === 0) return []
  const { keys = [], custom, afterBreak } = options
  if (parts.length === 1) {
    const raw = parts[0]!
    let clean: string
    if (custom) {
      clean = custom(raw)
    } else {
      clean = redactMedia(raw)
      for (const key of keys) clean = clean.replaceAll(key, '[REDACTED]')
      clean = redactCredentials(clean)
    }
    return [{ text: clean, absorbed: false }]
  }

  const slotStart = new Array<number>(parts.length)
  const slotEnd = new Array<number>(parts.length)
  let nlPos = 0
  let compactLen = 0
  for (let k = 0; k < parts.length; k++) {
    const len = parts[k]!.length
    slotStart[k] = nlPos
    slotEnd[k] = nlPos + len
    nlPos += len + 1
    compactLen += len
  }
  const nlText = parts.join('\n')
  if (compactLen === 0) {
    return parts.map(() => ({ text: '', absorbed: false }))
  }

  const compactText = parts.join('')
  const compactToNl = new Int32Array(compactLen + 1)
  const boundarySet = new Set<number>([0, compactLen])
  const sortedBoundaries: number[] = [0]
  let cPos = 0
  for (let k = 0; k < parts.length; k++) {
    if (cPos > 0 && sortedBoundaries[sortedBoundaries.length - 1] !== cPos) {
      sortedBoundaries.push(cPos)
    }
    boundarySet.add(cPos)
    const s = slotStart[k]!
    const len = parts[k]!.length
    for (let offset = 0; offset < len; offset++) {
      compactToNl[cPos + offset] = s + offset
    }
    cPos += len
  }
  compactToNl[compactLen] = nlText.length
  if (sortedBoundaries[sortedBoundaries.length - 1] !== compactLen) sortedBoundaries.push(compactLen)

  // Collect spans from both newline-joined text (preserving natural line breaks &
  // left word boundaries) and compact text with explicit chunk boundaries.
  const allSpans: RedactSpan[] = [
    ...collectKeySpans(nlText, keys),
    ...projectCompactSpans(collectKeySpans(compactText, keys), compactToNl, nlText.length),
    ...collectBuiltinSpans(nlText),
    ...projectCompactSpans(
      collectBuiltinSpans(compactText, boundarySet, sortedBoundaries),
      compactToNl,
      nlText.length,
    ),
  ]

  if (custom) {
    // Run newline-joined custom redaction strictly within each image-delimited group so
    // slots separated by an image barrier are never joined by `\n` and matched together.
    let nlDiffOk = true
    const hasBreak = !!afterBreak && afterBreak.some((b, idx) => idx > 0 && b)
    if (!hasBreak) {
      const nlDiff = diffSpans(nlText, custom(nlText))
      if (nlDiff !== null) allSpans.push(...nlDiff)
      else nlDiffOk = false
    } else {
      let gStart = 0
      while (gStart < parts.length) {
        let gEnd = gStart + 1
        while (gEnd < parts.length && !afterBreak?.[gEnd]) gEnd++
        const gNl = parts.slice(gStart, gEnd).join('\n')
        const gDiff = diffSpans(gNl, custom(gNl))
        if (gDiff === null) {
          nlDiffOk = false
        } else {
          const offset = slotStart[gStart]!
          for (const s of gDiff) {
            allSpans.push({ start: offset + s.start, end: offset + s.end, replacement: s.replacement })
          }
        }
        gStart = gEnd
      }
    }
    const customOnlyCompact = extractCustomOnlyCompactSpans(compactText, custom)
    if (customOnlyCompact !== null) {
      allSpans.push(...projectCompactSpans(customOnlyCompact, compactToNl, nlText.length))
    }
    if (!nlDiffOk || customOnlyCompact === null) {
      // Never discard built-in/projected `allSpans`, leak cross-block non-standard custom
      // placeholders, or collapse/duplicate slots across `afterBreak` barriers (H3 / M3).
      const preRedacted = allSpans.length
        ? applySpansToParts(parts, nlText, slotStart, slotEnd, mergeSpans(allSpans))
        : parts.map((text) => ({ text, absorbed: false }))
      const perSlot = preRedacted.map((p) => ({
        text: p.absorbed ? '' : custom(p.text),
        absorbed: p.absorbed,
      }))
      const resolved = applySequentialCustomFallback(perSlot, custom, afterBreak)
      return resolved.map((p) => ({
        text: p.absorbed ? '' : redactCredentials(redactMedia(p.text)),
        absorbed: p.absorbed,
      }))
    }
  }

  if (allSpans.length === 0) {
    return parts.map((text) => ({ text, absorbed: false }))
  }
  const merged = mergeSpans(allSpans)
  return applySpansToParts(parts, nlText, slotStart, slotEnd, merged)
}
