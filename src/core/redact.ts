// Shared credential and media redaction. This module must stay a zero-dependency
// leaf so both configuration and transcript projection can import it without
// adding cycles.

// Key names may carry a bounded prefix/compound segment such as x-api-key,
// x-goog-api-key or openai_api_key. The bounded prefix keeps text matching
// linear while binding the whole key name instead of starting mid-key.
const KEY_PREFIX = String.raw`(?:[A-Za-z0-9]{1,32}[._-]){0,8}`
// Non-credential leading segments excluded from generic `*_secret`, `*_token`, and
// `*_key` suffix matching so ordinary DB, storage, pagination, UI, and LLM counter
// fields stay unredacted across both structured (`secretKey`) and free-text paths.
const NON_CREDENTIAL_SECRET_SEGMENTS = String.raw`non|no|is|has`
const NON_CREDENTIAL_TOKEN_SEGMENTS =
  String.raw`next|prev|previous|page|continuation|cursor|sync|resume|scroll|cancel|cancellation|abort|max|min|input|output|prompt|completion|cached|total|budget|count|limit|bos|eos|pad|unk|cls|sep|mask|stop|peek|lookahead|lex|lexer|syntax|ast|parse|parser|css|color|theme|design|font|spacing|radius|subword|bpe|special|is|has`
const NON_CREDENTIAL_KEY_SEGMENTS =
  String.raw`sort|public|primary|foreign|partition|cache|idempotency|routing|storage|object|file|bucket|s3|shard|sharding|hash|range|composite|unique|index|lookup|search|filter|group|order|cursor|dedup|dedupe|query|state|react|item|row|col|column|node|map|dict|record|entry|field|prop|attr|hot|shortcut|alt|ctrl|meta|shift|arrow|enter|escape|tab|translation|i18n|locale|label|display|metric|tag|entity|component|widget|route|path|dir|folder|name|type|kind|mode|format|version|websocket|is|has`
const EXPLICIT_CREDENTIAL_KEYS =
  String.raw`api[_-]?key|api[_-]?token|access[_-]?token|refresh[_-]?token|auth[_-]?token|oauth[_-]?token|id[_-]?token|session[_-]?token|bearer[_-]?token|github[_-]?token|gitlab[_-]?token|bot[_-]?token|private[_-]?key|client[_-]?secret|client[_-]?key[_-]?data|secret[_-]?access[_-]?key|secret[_-]?key|signing[_-]?key|signing[_-]?secret|encryption[_-]?key|master[_-]?key|proxy[_-]?authorization|authorization|password|passwd|passphrase|smtp[_-]?pass(?:word)?|db[_-]?pass(?:word)?|frame_id|image_ref`
// Generic `.env` / config suffix forms (`*_SECRET`, `*_TOKEN`, `*_KEY` with `_` or `-`,
// excluding `.` so property reads like `config.token` / `entry.key` stay untouched and
// bare `token` remains scoped to `context-request.ts:redactFileText`).
const genericCredentialSuffix = (segQuant: string) =>
  String.raw`(?!(?:${NON_CREDENTIAL_SECRET_SEGMENTS})[_-]secret(?![A-Za-z0-9]))[A-Za-z][A-Za-z0-9]${segQuant}[_-]secret|(?!(?:${NON_CREDENTIAL_TOKEN_SEGMENTS})[_-]token(?![A-Za-z0-9]))[A-Za-z][A-Za-z0-9]${segQuant}[_-]token|(?!(?:${NON_CREDENTIAL_KEY_SEGMENTS})[_-]key(?![A-Za-z0-9]))[A-Za-z][A-Za-z0-9]${segQuant}[_-]key`
const CREDENTIAL_KEYS = `${EXPLICIT_CREDENTIAL_KEYS}|${genericCredentialSuffix('{0,31}')}`
const KEYS = String.raw`${KEY_PREFIX}(?:${CREDENTIAL_KEYS})`
const AUTH_KEY_CORE = String.raw`proxy[_-]?authorization|authorization`
const AUTH_KEYS = String.raw`${KEY_PREFIX}(?:${AUTH_KEY_CORE})`
const COOKIE_KEY_CORE = String.raw`set[_-]cookie|cookie`
const COOKIE_KEYS = String.raw`${KEY_PREFIX}(?:${COOKIE_KEY_CORE})`
// Structured field names are matched in full without an arbitrary prefix
// segment cap; the anchored pattern stays linear on long property names.
export const secretKey = new RegExp(
  String.raw`^(?:[A-Za-z0-9._-]*[._-])?(?:${EXPLICIT_CREDENTIAL_KEYS}|${genericCredentialSuffix('*')}|${COOKIE_KEY_CORE})$`,
  'i',
)
// Only a listed name is a scheme: Bearer and the like carry one token after
// them, a parameterized scheme carries the rest of its line or enclosing
// quoted string. Any other word after an Authorization key may be the
// credential itself, so just that word is redacted, exactly as far as the
// line's own delimiters go.
const TOKEN_SCHEMES = String.raw`(?:Bearer|Basic|Token|Api[_-]?Key|Negotiate|NTLM|SharedKey|DPoP)`
const PARAMETERIZED = String.raw`(?:Digest|OAuth|Hawk|AWS4-HMAC-SHA256)`
const AUTH = String.raw`(?:${TOKEN_SCHEMES}|${PARAMETERIZED})`
// Valid JSON-escaped quote backslash counts at nesting depths 0..4: 0, 1, 3, 7, 15 (2^L - 1).
// Even counts (e.g. `\\"`, `\\\\"`) represent escaped literal backslashes followed
// by a real quote and are intentionally excluded.
function isEscapedQuoteSlashCount(k: number): boolean {
  return k === 0 || (k >= 1 && k <= 15 && ((k + 1) & k) === 0)
}

// Determine the unique JSON quote nesting level (0, 1, 3, 7, 15) represented by a
// run of `slashes` backslashes immediately before `"`, or -1 beyond depth 4.
// Every non-negative `slashes` equals `2^d - 1 + m * 2^(d+1)` for a unique `d >= 0`:
// even runs (`0, 2, 4, ...`) carry literal backslashes before a depth-0 quote (`0`),
// `1, 5, 9, ...` end in a depth-1 quote (`1`), `3, 11, ...` in depth-2 (`3`), etc.
function quoteLevelOfSlashes(slashes: number): number {
  let lvl = 0
  let rem = slashes
  while ((rem & 1) === 1 && lvl < 15) {
    lvl = (lvl << 1) | 1
    rem = Math.floor(rem / 2)
  }
  return (rem & 1) === 1 ? -1 : lvl
}

type QuotedMatch = {
  openLen: number
  quote: '"' | "'"
  slashCount: number
  bodyStart: number
  bodyEnd: number
  closeEnd: number
}

// Linear O(N) matcher for quoted credential values at JSON encoding depths 0..4
// (`"`, `\"`, `\\\"`, `\\\\\\\"`, ... and matching single-quoted forms). Only a
// complete escaped value is recognized so an unclosed escaped quote never swallows
// sibling JSON fields.
function quoted(
  text: string,
  at: number,
  limit = text.length,
  boundaries?: ReadonlySet<number>,
): QuotedMatch | null {
  if (at >= limit) return null
  let k = 0
  while (at + k < limit && text[at + k] === '\\') k++
  if (at + k >= limit) return null
  const quote = text[at + k]
  if (quote !== '"' && quote !== "'") return null
  if (!isEscapedQuoteSlashCount(k)) return null
  const bodyStart = at + k + 1
  const bodyEnd = scanQuotedEnd(text, bodyStart, quote, k, limit, boundaries)
  if (k === 0) {
    if (bodyEnd >= limit || text[bodyEnd] !== quote) return null
    return { openLen: 1, quote, slashCount: 0, bodyStart, bodyEnd, closeEnd: bodyEnd + 1 }
  }
  if (bodyEnd + k >= limit || text[bodyEnd + k] !== quote) return null
  for (let j = 0; j < k; j++) {
    if (text[bodyEnd + j] !== '\\') return null
  }
  return { openLen: k + 1, quote, slashCount: k, bodyStart, bodyEnd, closeEnd: bodyEnd + k + 1 }
}

// Only unescaped quotes participate in unclosed-quote fallback; escaped quotes must close.
const UNCLOSED = String.raw`"[^"\r\n]+|'[^'\r\n]+`
// Allow credential keys and Bearer right after JSON-escaped whitespace (\n, \r,
// \t); the caller verifies backslash parity so \\n in a path is not treated as
// a newline escape.
const BOUNDARY = String.raw`(?:(?<![A-Za-z0-9])|(?<=\\[nrt]))`
const CLOSE_QUOTE = String.raw`(?:(?:\\{1,15})?["']|\\)?`

const digestHead = new RegExp(
  String.raw`${BOUNDARY}(?<prefix>(?<open>["']?)(?:${AUTH_KEYS})(?<close>${CLOSE_QUOTE})\s*[:=]\s*)`,
  'gi',
)
const digestCoreHead = new RegExp(
  String.raw`(?:${AUTH_KEY_CORE})(?<close>${CLOSE_QUOTE})\s*[:=]\s*`,
  'gi',
)
const namedHead = new RegExp(
  String.raw`${BOUNDARY}(?<prefix>(?<open>["']?)(?:(?<cred>${KEYS})|(?<cookie>${COOKIE_KEYS}))(?<close>${CLOSE_QUOTE})\s*(?<sep>[:=])\s*)`,
  'gi',
)
const namedCoreHead = new RegExp(
  String.raw`(?:(?<cred>${CREDENTIAL_KEYS})|(?<cookie>${COOKIE_KEY_CORE}))(?<close>${CLOSE_QUOTE})\s*(?<sep>[:=])\s*`,
  'gi',
)
const exactCredentialKeyRe = new RegExp(String.raw`^(?:${KEYS})$`, 'i')
const exactCookieKeyRe = new RegExp(String.raw`^(?:${COOKIE_KEYS})$`, 'i')
const COOKIE_HEADER_HEAD = /(?:set-cookie|cookie)[ \t]*:/gi
const nestedCookieHeadAt = /(?:(?:\\{1,15})?["']|[><][ \t]+)?(?:set-cookie|cookie)[ \t]*:/iy
const COOKIE_PAIR_RE = /(?:^|[\s;,])[A-Za-z0-9_.$~!*+'^-]+=[^=\s;]/
const RFC6265_ATTR_RE =
  /;\s*(?:(?:path|domain|max-age|expires|samesite|priority)[ \t]*=|(?:httponly|secure|partitioned)(?=[ \t]*(?:;|$|\r|\n)))/i
const SINGLE_OPAQUE_TOKEN_RE = /^[^\s"'`;,{}[\]()<>]+$/
const nestedKeyHeadAt = new RegExp(String.raw`(?:${KEYS})(?<close>${CLOSE_QUOTE})[ \t]*[:=][ \t]*`, 'iy')
const nestedAuthHeadAt = new RegExp(
  String.raw`(?:(?:\\{1,15})?["'])?(?:${AUTH_KEYS})(?<close>${CLOSE_QUOTE})[ \t]*[:=]`,
  'iy',
)
const trailingAuthSchemeRe = new RegExp(String.raw`^(?:${AUTH})[ \t]+$`, 'i')
const unclosedAt = new RegExp(UNCLOSED, 'y')
const parameterizedSchemeAt = new RegExp(String.raw`(?<scheme>${PARAMETERIZED})(?<ws>\s*)`, 'iy')
const authSchemeAt = new RegExp(String.raw`${AUTH}\s+`, 'iy')
const authSchemeBoundaryAt = new RegExp(String.raw`(?<scheme>${AUTH})(?<ws>\s*)`, 'iy')
const bearer = new RegExp(String.raw`${BOUNDARY}(?<scheme>Bearer\s+)`, 'gi')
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

function validBoundary(text: string, index: number, activeSlashCount: number): boolean {
  if (index === 0) return true
  const prev = text[index - 1]
  if (!/[A-Za-z0-9]/.test(prev)) return true
  if (prev !== 'n' && prev !== 'r' && prev !== 't') return false
  let slashes = 0
  for (let i = index - 2; i >= 0 && text[i] === '\\'; i--) slashes++
  if ((slashes & 1) === 1) return true
  // Inside nested JSON strings (\" -> 1, \\\" -> 3, \\\\\\\" -> 7), escaped
  // whitespace carries 2^d backslashes (e.g. \\n at depth 2, \\\\n at depth 3).
  if (activeSlashCount >= 1) {
    let bit = 2
    while (bit <= activeSlashCount + 1) {
      if ((slashes & (bit * 2 - 1)) === bit) return true
      bit <<= 1
    }
  }
  return false
}

function isOuterQuoteAt(text: string, pos: number, slashCount: number): boolean {
  if (slashCount <= 0 || pos >= text.length) return false
  let s = 0
  while (pos + s < text.length && text[pos + s] === '\\' && s < slashCount) s++
  return pos + s < text.length && text[pos + s] === '"' && s < slashCount && isEscapedQuoteSlashCount(s)
}

function leadingQuoteBefore(
  text: string,
  pos: number,
  minPos = 0,
): { headStart: number; open: string; slashCount: number } | null {
  if (pos <= minPos) return null
  const quote = text[pos - 1]
  if (quote !== '"' && quote !== "'") return null
  const quotePos = pos - 1
  let kStart = quotePos
  while (kStart > minPos && text[kStart - 1] === '\\') kStart--
  const k = quotePos - kStart
  if (isEscapedQuoteSlashCount(k)) {
    return { headStart: kStart, open: text.slice(kStart, pos), slashCount: k }
  }
  // An even backslash run (`\\"`, `\\\\"`, ...) before `"` represents literal
  // backslash(es) followed by a closing quote of a prior string, never an
  // enclosing opening quote for this key.
  if ((k & 1) === 0) {
    return null
  }
  return { headStart: quotePos - 1, open: text.slice(quotePos - 1, pos), slashCount: 1 }
}

function validCloseQuote(close: string): { valid: boolean; slashCount: number } {
  if (!close || close === '\\') return { valid: true, slashCount: 0 }
  const k = close.length - 1
  return { valid: isEscapedQuoteSlashCount(k), slashCount: k }
}

function createQuoteTracker(text: string, boundaries?: ReadonlySet<number>) {
  let cursor = 0
  const stack: number[] = []
  return {
    advance(to: number) {
      while (cursor < to) {
        if (boundaries?.has(cursor)) {
          // Chunk boundaries represent line separations in the original message,
          // so an unclosed quote in an earlier chunk must never bleed into later chunks.
          stack.length = 0
        }
        const ch = text[cursor]
        if (ch === '\r' || ch === '\n') {
          stack.length = 0
          cursor++
        } else if (ch === '"') {
          const idx = stack.lastIndexOf(0)
          if (idx >= 0) stack.length = idx
          else {
            stack.length = 0
            stack.push(0)
          }
          cursor++
        } else if (ch === '\\') {
          let slashes = 0
          while (
            cursor + slashes < to &&
            (slashes === 0 || !boundaries?.has(cursor + slashes)) &&
            text[cursor + slashes] === '\\'
          ) {
            slashes++
          }
          if (
            cursor + slashes < to &&
            !boundaries?.has(cursor + slashes) &&
            text[cursor + slashes] === '"'
          ) {
            const qLvl = quoteLevelOfSlashes(slashes)
            if (qLvl >= 0) {
              const idx = stack.lastIndexOf(qLvl)
              if (idx >= 0) {
                stack.length = idx
              } else if (stack.length === 0) {
                if (qLvl === 0 || slashes === qLvl) stack.push(qLvl)
              } else {
                const topK = stack[stack.length - 1]!
                const nextK = 2 * topK + 1
                if (qLvl === nextK && nextK <= 15 && stack.length < 5) {
                  stack.push(nextK)
                }
              }
            }
            cursor += slashes + 1
          } else if (
            stack.length > 0 &&
            slashes === 1 &&
            cursor + 1 < to &&
            !boundaries?.has(cursor + 1) &&
            text[cursor + 1] !== '\r' &&
            text[cursor + 1] !== '\n'
          ) {
            cursor += 2
          } else {
            cursor += slashes
          }
        } else {
          cursor++
        }
      }
      if (boundaries?.has(cursor)) {
        stack.length = 0
      }
    },
    get inDouble() {
      return stack.length > 0
    },
    get inEscapedDouble() {
      return stack.length > 1
    },
    get activeSlashCount() {
      return stack.length > 0 ? stack[stack.length - 1]! : -1
    },
    get activeLevels(): readonly number[] {
      return stack
    },
  }
}

// Scan to the end of an enclosing quoted string on the same line, leaving its
// closing quote intact. Supports unescaped quotes (slashCount = 0) and nested
// JSON-escaped quotes at depths 1..4 (slashCount = 1, 3, 7, 15).
function scanQuotedEnd(
  text: string,
  from: number,
  quote: '"' | "'",
  slashCount: number,
  limit = text.length,
  boundaries?: ReadonlySet<number>,
): number {
  let i = from
  const max = Math.min(limit, text.length)
  if (slashCount === 0) {
    while (i < max) {
      const ch = text[i]
      if (ch === '\r' || ch === '\n' || ch === quote) return i
      if (ch === '\\' && i + 1 < max && text[i + 1] !== '\r' && text[i + 1] !== '\n') i += 2
      else i++
    }
    return i
  }
  const unit = 2 * (slashCount + 1)
  while (i < max) {
    const ch = text[i]
    if (ch === '\r' || ch === '\n' || ch === quote) return i
    if (ch === '\\') {
      let slashes = 0
      while (i + slashes < max && text[i + slashes] === '\\') slashes++
      if (i + slashes < max && text[i + slashes] === quote) {
        const mod = slashes % unit
        if (mod === slashCount) return i + slashes - slashCount
        if (mod === 2 * slashCount + 1) {
          i += slashes + 1
          continue
        }
        // A shallower escaped quote inside depth >= 2 (e.g. `\"` inside `\\\"`) aborts
        // immediately if it closes an outer JSON value; otherwise keep scanning for the
        // matching depth-L terminator (handles mixed hand-escaped headers safely).
        if (
          quote === '"' &&
          slashCount >= 3 &&
          slashes < slashCount &&
          isEscapedQuoteSlashCount(slashes) &&
          !isJsonValueBoundaryAfter(text, i + slashes + 1, slashes, boundaries)
        ) {
          i += slashes + 1
          continue
        }
        return i
      }
      i += slashes
    } else {
      i++
    }
  }
  return i
}

function skipHorizontal(text: string, at: number, boundaries?: ReadonlySet<number>): number {
  let j = at
  while (j < text.length && !boundaries?.has(j) && (text[j] === ' ' || text[j] === '\t')) j++
  return j
}

// Verify that `afterQuote` sits at a legal continuation of a JSON string value
// (not an unescaped quote inside a plain log line such as token=":x" or realm=",").
function isJsonValueBoundaryAfter(
  text: string,
  afterQuote: number,
  slashCount: number,
  boundaries?: ReadonlySet<number>,
): boolean {
  const j = skipHorizontal(text, afterQuote, boundaries)
  if (j >= text.length) return true
  const ch = text[j]
  if (ch === '\r' || ch === '\n') return true
  if (isOuterQuoteAt(text, j, slashCount)) return true
  if (ch === '}' || ch === ']') {
    const next = skipHorizontal(text, j + 1, boundaries)
    if (next >= text.length || boundaries?.has(next)) return true
    const c = text[next]
    return (
      c === ',' ||
      c === '}' ||
      c === ']' ||
      c === '\r' ||
      c === '\n' ||
      isOuterQuoteAt(text, next, slashCount) ||
      (c === '<' && text[next + 1] === '/')
    )
  }
  if (ch !== ',') return false
  const next = skipHorizontal(text, j + 1, boundaries)
  if (next >= text.length || boundaries?.has(next)) return true
  const c = text[next]
  if (c === '\r' || c === '\n' || c === '{' || c === '[') return true
  if (c === '-' || (c >= '0' && c <= '9')) {
    const num = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(next, next + 64))
    if (num) {
      const afterPos = next + num[0].length
      const after = text[afterPos]
      if (!after || boundaries?.has(afterPos) || /[\s,}\]\r\n]/.test(after) || isOuterQuoteAt(text, afterPos, slashCount)) {
        return true
      }
    }
    return false
  }
  for (const lit of ['true', 'false', 'null']) {
    if (text.startsWith(lit, next)) {
      const afterPos = next + lit.length
      const after = text[afterPos]
      if (!after || boundaries?.has(afterPos) || /[\s,}\]\r\n]/.test(after) || isOuterQuoteAt(text, afterPos, slashCount)) {
        return true
      }
    }
  }
  const nextQ = quoted(text, next, text.length, boundaries)
  if (nextQ && nextQ.quote === '"' && nextQ.slashCount === slashCount) {
    const after = skipHorizontal(text, nextQ.closeEnd, boundaries)
    if (after >= text.length || boundaries?.has(after)) return true
    const tail = text[after]
    return (
      tail === ':' ||
      tail === ',' ||
      tail === ']' ||
      tail === '\r' ||
      tail === '\n' ||
      isOuterQuoteAt(text, after, slashCount)
    )
  }
  return false
}

function matchesClosingQuoteAt(text: string, at: number, quote: '"' | "'", slashCount: number): boolean {
  if (at + slashCount >= text.length || text[at + slashCount] !== quote) return false
  for (let j = 0; j < slashCount; j++) {
    if (text[at + j] !== '\\') return false
  }
  return true
}

function isClosingStringQuote(
  text: string,
  at: number,
  tracker: ReturnType<typeof createQuoteTracker>,
  boundaries?: ReadonlySet<number>,
): boolean {
  const levels = tracker.activeLevels
  for (let idx = levels.length - 1; idx >= 0; idx--) {
    const k = levels[idx]!
    if (matchesClosingQuoteAt(text, at, '"', k) && isJsonValueBoundaryAfter(text, at + k + 1, k, boundaries)) {
      return true
    }
  }
  return false
}

function isUnclosedContainerPrefix(s: string): boolean {
  const trimmed = s.trimStart()
  if (trimmed[0] !== '{' && trimmed[0] !== '[') return false
  let depth = 0
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!
    if (ch === '{' || ch === '[') depth++
    else if (ch === '}' || ch === ']') {
      depth--
      if (depth <= 0) return false
    }
  }
  return depth > 0
}

function nestedQuotedCredentialDeferPos(
  text: string,
  valStart: number,
  q: QuotedMatch,
  enclosing: string,
  tracker: ReturnType<typeof createQuoteTracker>,
  boundaries?: ReadonlySet<number>,
): number {
  const bodyLen = q.bodyEnd - q.bodyStart
  if (bodyLen === 0) return -1

  // Case 1: The quoted body is an exact credential key immediately followed by `[:=]` and a value
  // (e.g. `\"api_key\": \"x-api-key\": \"SECRET\"`). Defer to `valStart` so the nested quoted key matches.
  if (bodyLen <= 300) {
    let p = skipHorizontal(text, q.closeEnd)
    if (p < text.length) {
      const sep = text[p]
      if (sep === ':' || sep === '=') {
        p = skipHorizontal(text, p + 1)
        if (p < text.length) {
          const ch = text[p]!
          if (
            ch !== '\r' &&
            ch !== '\n' &&
            ch !== '}' &&
            ch !== ']' &&
            ch !== ',' &&
            !(enclosing && text.startsWith(enclosing, p)) &&
            !(!enclosing && isClosingStringQuote(text, p, tracker, boundaries))
          ) {
            const body = text.slice(q.bodyStart, q.bodyEnd)
            if (
              exactCredentialKeyRe.test(body) ||
              ((ch === '"' || ch === "'" || ch === '\\' || ch === '[') && exactCookieKeyRe.test(body))
            ) {
              return valStart
            }
          }
        }
      }
    }
  }

  // Case 2: The quoted body starts with a credential key head (`key:` / `key = `) whose
  // remainder is empty, an unclosed `{`/`[` container opener, or a trailing auth scheme, and
  // `q.closeEnd` continues directly into non-delimiter text (meaning `q`'s "closing" quote
  // actually opened an inner same-depth quote inside the nested key's value, e.g.
  // `api_key: \\\"x-api-key:{\\\"inner\\\":\\\"SECRET\\\"}\\\"`). Defer to `q.bodyStart` so
  // the nested key matches and redacts its entire container/value cleanly.
  const nested = matchSticky(nestedKeyHeadAt, text, q.bodyStart)
  if (nested && validCloseQuote(nested.groups?.close ?? '').valid) {
    const nestedEnd = q.bodyStart + nested[0].length
    if (nestedEnd <= q.bodyEnd && q.bodyEnd - nestedEnd <= 64) {
      const rem = text.slice(nestedEnd, q.bodyEnd)
      const isTruncatedValue =
        rem.length === 0 || isUnclosedContainerPrefix(rem) || trailingAuthSchemeRe.test(rem)
      const afterCh = text[q.closeEnd]
      if (
        isTruncatedValue &&
        afterCh !== undefined &&
        !/[\s,}\]);\r\n]/.test(afterCh) &&
        !isJsonValueBoundaryAfter(text, q.closeEnd, q.slashCount, boundaries)
      ) {
        return q.bodyStart
      }
    }
  }

  return -1
}

const PARAM_KEY_CHAR_RE = /[\w.-]/
const PARAM_KEY_LEAD_RE = /[\s,]/

export function opensParameterValueBefore(text: string, valStart: number, end: number): boolean {
  if (end <= valStart || text[end - 1] !== '=') return false
  let j = end - 2
  while (j >= valStart && PARAM_KEY_CHAR_RE.test(text[j]!)) j--
  if (j === end - 2) return false
  return j < valStart || PARAM_KEY_LEAD_RE.test(text[j]!)
}

function isClosedEnclosingDouble(
  text: string,
  valStart: number,
  end: number,
  boundaries?: ReadonlySet<number>,
): boolean {
  if (text[end] !== '"') return false
  if (isJsonValueBoundaryAfter(text, end + 1, 0, boundaries)) return true
  // An unescaped quote immediately after `key=` inside a non-JSON line opens a
  // parameter value (e.g. `realm=" x", response="..."`), not the outer string.
  if (opensParameterValueBefore(text, valStart, end)) return false
  const next = text[end + 1]
  if (next === undefined || boundaries?.has(end + 1) || next === '\r' || next === '\n' || next === ')') return true
  if (next === ' ' || next === '\t') {
    const after = skipHorizontal(text, end + 1, boundaries)
    const c = text[after]
    return c === undefined || boundaries?.has(after) || c === '\r' || c === '\n' || (c !== '"' && c !== ',' && c !== ':')
  }
  return false
}

function scanJsonContainer(
  text: string,
  from: number,
  slashCount: number,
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
      if (slashCount > 0 || multiLineBudget <= 0) return { end: -1, spent }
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
    if (slashCount === 0) {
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
      if (isOuterQuoteAt(text, i, slashCount)) return { end: -1, spent }
      if (ch === '\\') {
        const q = quoted(text, i, max, boundaries)
        if (q && q.quote === '"' && q.slashCount === slashCount) {
          i = q.closeEnd
          continue
        }
        if (matchesClosingQuoteAt(text, i, '"', slashCount)) return { end: -1, spent }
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
  activeSlashCount: number,
  boundaries: ReadonlySet<number>,
  sortedBoundaries?: readonly number[],
): { headStart: number; open: string } | null {
  const isBoundary = (pos: number) => validBoundary(text, pos, activeSlashCount) || boundaries.has(pos)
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
  const lead = leadingQuoteBefore(text, keyStart)
  const candOpen = lead?.open ?? ''
  const candStart = lead?.headStart ?? keyStart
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

// Linear O(N) BARE scanner matching the exact character rules of `BARE` while
// leaving multi-depth JSON closing quotes (`\"`, `\\\"`, `\\\\\\\"`) intact and
// stopping at chunk boundaries that open distinct prose, XML tags, paths or assignments.
function scanBareEnd(text: string, from: number, sortedBoundaries?: readonly number[]): number {
  let i = from
  let bIdx = sortedBoundaries ? upperBound(sortedBoundaries, from) : 0
  let nextB = sortedBoundaries && bIdx < sortedBoundaries.length ? sortedBoundaries[bIdx]! : text.length
  while (i < text.length) {
    if (sortedBoundaries && i === nextB) {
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
      let slashes = 0
      while (i + slashes < text.length && text[i + slashes] === '\\') slashes++
      const afterPos = i + slashes
      if (afterPos >= text.length) {
        if (!sortedBoundaries || afterPos <= nextB) {
          i = afterPos
          break
        }
        i = nextB
        continue
      }
      const next = text[afterPos]
      if (next === '"' || next === "'") {
        // Odd 2^L - 1 runs (`\"`, `\\\"`, `\\\\\\\"`) open/close a nested JSON string;
        // stop before the entire backslash run so closing quotes stay valid JSON.
        // Even runs (`\\"`, `\\\\"`) are literal backslashes before a real quote.
        if (isEscapedQuoteSlashCount(slashes)) break
        i += slashes - (slashes & 1)
        break
      }
      i = sortedBoundaries && afterPos > nextB ? nextB : afterPos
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
  slashCount: number,
  sortedBoundaries: readonly number[],
): boolean {
  const firstB = nextBoundaryAfter(sortedBoundaries, valStart)
  if (firstB < 0 || firstB > closeAt) return false
  const closeChunkIdx = upperBound(sortedBoundaries, closeAt) - 1
  const chunkStart = closeChunkIdx >= 0 ? sortedBoundaries[closeChunkIdx]! : 0
  const chunkEnd =
    closeChunkIdx + 1 < sortedBoundaries.length ? sortedBoundaries[closeChunkIdx + 1]! : text.length
  let count = 0
  let i = chunkStart
  if (i > 0 && text[i - 1] === '\\') {
    // When a chunk boundary splits a contiguous backslash run (e.g. `\\\` split as 1+2, 2+1, or 3+0),
    // evaluate the full run across the boundary so every split position yields the same quote parity.
    let lead = 0
    while (i - 1 - lead >= 0 && text[i - 1 - lead] === '\\') lead++
    let tail = 0
    while (i + tail < chunkEnd && text[i + tail] === '\\') tail++
    if (i + tail < chunkEnd && text[i + tail] === quoteChar) {
      if ((lead + tail) % (2 * (slashCount + 1)) === slashCount) count++
      i += tail + 1
    } else {
      i += tail
    }
  }
  for (; i < chunkEnd; i++) {
    const ch = text[i]!
    if (ch === '\r' || ch === '\n') break
    if (slashCount === 0) {
      if (ch === '\\') {
        i++
        continue
      }
      if (ch === quoteChar) count++
    } else if (ch === '\\') {
      let slashes = 0
      while (i + slashes < chunkEnd && text[i + slashes] === '\\') slashes++
      if (i + slashes < chunkEnd && text[i + slashes] === quoteChar) {
        if (slashes % (2 * (slashCount + 1)) === slashCount) count++
        i += slashes
      } else {
        i += slashes - 1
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

function resolveSingleHeadOpen(
  text: string,
  matchIndex: number,
  rawOpen: string,
  tracker: ReturnType<typeof createQuoteTracker>,
): { headStart: number; open: string } | null {
  if (rawOpen) {
    const lead = leadingQuoteBefore(text, matchIndex + 1)
    if (!lead) {
      // Even backslash run before `"`: literal backslash(es) followed by a closing
      // quote of an earlier string; do not treat `"` as an enclosing opening quote
      // and stop tracker before `"` so it does not falsely open a new JSON string.
      tracker.advance(matchIndex)
      return { headStart: matchIndex + 1, open: '' }
    }
    tracker.advance(lead.headStart)
    if (validBoundary(text, lead.headStart, tracker.activeSlashCount)) {
      return { headStart: lead.headStart, open: lead.open }
    }
    if (lead.slashCount >= 3) {
      const escStart = matchIndex - 1
      tracker.advance(escStart)
      if (validBoundary(text, escStart, tracker.activeSlashCount)) {
        return { headStart: escStart, open: text.slice(escStart, matchIndex + 1) }
      }
    }
    tracker.advance(matchIndex)
    if (lead.slashCount === 0 && validBoundary(text, matchIndex, tracker.activeSlashCount)) {
      return { headStart: matchIndex, open: rawOpen }
    }
    return { headStart: matchIndex + 1, open: '' }
  }
  tracker.advance(matchIndex)
  if (!validBoundary(text, matchIndex, tracker.activeSlashCount)) return null
  return { headStart: matchIndex, open: '' }
}

const SIBLING_HEADER_OR_YAML_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]*[ \t]*:(?:[ \t]|$)/

function indentWidth(text: string, start: number, limit: number): { width: number; content: number } {
  let i = start
  let width = 0
  while (i < limit) {
    const ch = text[i]
    if (ch === ' ') width += 1
    else if (ch === '\t') width += 4
    else break
    i++
  }
  return { width, content: i }
}

function createLineIndentTracker(text: string, boundaries?: ReadonlySet<number>) {
  let cursor = 0
  let lineStart = 0
  let cachedWidth = -1
  let cachedContent = -1
  return (pos: number): number => {
    if (pos < lineStart) {
      let ls = pos
      while (ls > 0 && !boundaries?.has(ls) && text[ls - 1] !== '\n' && text[ls - 1] !== '\r') ls--
      return indentWidth(text, ls, pos).width
    }
    while (cursor < pos) {
      if (boundaries?.has(cursor)) {
        lineStart = cursor
        cachedWidth = -1
      }
      const ch = text[cursor]!
      if (ch === '\n' || ch === '\r') {
        lineStart = cursor + 1
        cachedWidth = -1
      }
      cursor++
    }
    if (boundaries?.has(cursor)) {
      lineStart = cursor
      cachedWidth = -1
    }
    if (cachedWidth < 0) {
      const { width, content } = indentWidth(text, lineStart, text.length)
      cachedWidth = width
      cachedContent = content
    }
    return cachedContent <= pos ? cachedWidth : indentWidth(text, lineStart, pos).width
  }
}

function isEnclosingDoubleClosedOnLine1(
  text: string,
  valStart: number,
  firstEnd: number,
  slashCount: number,
): boolean {
  let i = valStart
  const step = slashCount + 1
  while (i < firstEnd) {
    const qEnd = scanQuotedEnd(text, i, '"', slashCount, firstEnd)
    if (qEnd >= firstEnd || !matchesClosingQuoteAt(text, qEnd, '"', slashCount)) return false
    if (/(?:^|[\s,])[\w.-]+=$/.test(text.slice(i, qEnd))) {
      const pairEnd = scanQuotedEnd(text, qEnd + step, '"', slashCount, firstEnd)
      if (pairEnd < firstEnd && matchesClosingQuoteAt(text, pairEnd, '"', slashCount)) {
        i = pairEnd + step
        continue
      }
      return false
    }
    return true
  }
  return false
}

function scanFoldedLine(
  text: string,
  from: number,
  limit: number,
  enclosing: { quote: '"' | "'"; slashCount: number } | null,
  outerJsonSlashCount: number,
  boundaries?: ReadonlySet<number>,
): { end: number; closed: boolean } {
  const eol = lineEnd(text, from, limit)
  if (!enclosing) {
    if (outerJsonSlashCount >= 0) {
      let i = from
      while (i < eol) {
        const qEnd = scanQuotedEnd(text, i, '"', outerJsonSlashCount, eol, boundaries)
        if (qEnd >= eol) break
        if (outerJsonSlashCount === 0 && text[qEnd] === '"' && /(?:^|[\s,])[\w.-]+=$/.test(text.slice(i, qEnd))) {
          const pairEnd = scanQuotedEnd(text, qEnd + 1, '"', 0, eol, boundaries)
          if (pairEnd < eol && text[pairEnd] === '"') {
            i = pairEnd + 1
            continue
          }
          break
        }
        if (
          matchesClosingQuoteAt(text, qEnd, '"', outerJsonSlashCount) &&
          isJsonValueBoundaryAfter(text, qEnd + outerJsonSlashCount + 1, outerJsonSlashCount, boundaries)
        ) {
          return { end: qEnd, closed: true }
        }
        i = matchesClosingQuoteAt(text, qEnd, '"', outerJsonSlashCount) ? qEnd + outerJsonSlashCount + 1 : qEnd + 1
      }
    }
    return { end: eol, closed: false }
  }
  const { quote, slashCount } = enclosing
  if (slashCount > 0) {
    const qEnd = scanQuotedEnd(text, from, quote, slashCount, eol, boundaries)
    if (
      matchesClosingQuoteAt(text, qEnd, quote, slashCount) &&
      (quote === "'" || isJsonValueBoundaryAfter(text, qEnd + slashCount + 1, slashCount, boundaries))
    ) {
      return { end: qEnd, closed: true }
    }
    return { end: eol, closed: false }
  }
  if (quote === "'") {
    const qEnd = scanQuotedEnd(text, from, "'", 0, eol, boundaries)
    if (qEnd < eol && text[qEnd] === "'") return { end: qEnd, closed: true }
    return { end: eol, closed: false }
  }
  let i = from
  while (i < eol) {
    const qEnd = scanQuotedEnd(text, i, '"', 0, eol, boundaries)
    if (qEnd >= eol || text[qEnd] !== '"') break
    if (/(?:^|[\s,])[\w.-]+=$/.test(text.slice(i, qEnd))) {
      const pairEnd = scanQuotedEnd(text, qEnd + 1, '"', 0, eol, boundaries)
      if (pairEnd < eol && text[pairEnd] === '"') {
        i = pairEnd + 1
        continue
      }
      break
    }
    if (isClosedEnclosingDouble(text, from, qEnd, boundaries)) {
      return { end: qEnd, closed: true }
    }
    i = qEnd + 1
  }
  return { end: eol, closed: false }
}

// Extend a parameterized Authorization header span across RFC-folded continuation
// lines starting with space or tab (` ` / `\t`), stopping at blank lines,
// whitespace-only lines, unindented lines, sibling `Key:` header lines at
// `indent <= keyIndent`, enclosing closing quotes, or `limit` (which enforces
// both `afterBreak` image barriers in `nlText` and single-chunk truncation in
// `compactText` under Plan B).
function foldedHeaderEnd(
  text: string,
  firstLineEnd: number,
  limit: number,
  enclosing: { quote: '"' | "'"; slashCount: number } | null,
  outerJsonSlashCount: number,
  keyIndent: number,
  boundaries?: ReadonlySet<number>,
): number {
  let end = firstLineEnd
  while (end < limit) {
    let nextLine = end
    if (text[nextLine] === '\r') {
      nextLine++
      if (nextLine < limit && text[nextLine] === '\n') nextLine++
    } else if (text[nextLine] === '\n') {
      nextLine++
    } else {
      break
    }
    if (nextLine >= limit) break
    const firstCh = text[nextLine]
    if (firstCh !== ' ' && firstCh !== '\t') break
    const { width: indent, content } = indentWidth(text, nextLine, limit)
    if (content >= limit || text[content] === '\r' || text[content] === '\n') break
    // Stop unconditionally before an indented line that opens another Authorization-family
    // header so the main loop scans the inner header (and any cross-line scheme value) itself.
    const nestedAuth = matchSticky(nestedAuthHeadAt, text, content)
    if (nestedAuth && content + nestedAuth[0].length <= limit && validCloseQuote(nestedAuth.groups?.close ?? '').valid) {
      break
    }
    // When the header key itself is indented (e.g. `\tAuthorization: ...`), allow
    // same-width/narrower folded continuations (`\tresponse="..."`), while stopping
    // on a sibling `Key: value` header or YAML mapping key at `indent <= keyIndent`.
    if (keyIndent > 0 && indent <= keyIndent) {
      const nextEol = lineEnd(text, content, limit)
      if (SIBLING_HEADER_OR_YAML_KEY_RE.test(text.slice(content, Math.min(nextEol, content + 64)))) {
        break
      }
    }
    const res = scanFoldedLine(text, content, limit, enclosing, outerJsonSlashCount, boundaries)
    end = res.end
    if (res.closed) break
  }
  return end
}

function collectParameterizedSpans(
  text: string,
  boundaries?: ReadonlySet<number>,
  sortedBoundaries?: readonly number[],
  nlBreakStarts?: readonly number[],
): RedactSpan[] {
  const pattern = boundaries ? digestCoreHead : digestHead
  pattern.lastIndex = 0
  const spans: RedactSpan[] = []
  const tracker = createQuoteTracker(text, boundaries)
  const lineIndentAt = createLineIndentTracker(text, boundaries)
  const advState = { maxConsumedEnd: 0 }
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const groups = match.groups!
    const close = groups.close ?? ''
    const closeInfo = validCloseQuote(close)
    if (!closeInfo.valid) {
      pattern.lastIndex = match.index + 1
      continue
    }
    let headStart = match.index
    let open = ''
    if (boundaries) {
      tracker.advance(match.index)
      const resolved = resolveCoreKeyHead(
        text,
        match.index,
        close,
        tracker.activeSlashCount,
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
      const resolved = resolveSingleHeadOpen(text, match.index, groups.open ?? '', tracker)
      if (!resolved) {
        pattern.lastIndex = match.index + 1
        continue
      }
      headStart = resolved.headStart
      open = resolved.open
    }
    const headEnd = pattern.lastIndex
    const enclosing = open && !close ? open : ''
    const enclosingInfo: { quote: '"' | "'"; slashCount: number } | null = enclosing
      ? {
          quote: enclosing[enclosing.length - 1] as '"' | "'",
          slashCount: enclosing.length - 1,
        }
      : null

    // 1. Quoted value (handles depths 0..4: `"`, `\"`, `\\\"`, `\\\\\\\"`, ...).
    const q = quoted(text, headEnd, text.length, boundaries)
    if (q) {
      const qOpen = text.slice(headEnd, q.bodyStart)
      if ((enclosing && qOpen === enclosing) || (!enclosing && isClosingStringQuote(text, headEnd, tracker, boundaries))) {
        pattern.lastIndex = headEnd
        continue
      }
      const deferPos = nestedQuotedCredentialDeferPos(text, headEnd, q, enclosing, tracker, boundaries)
      if (deferPos >= 0) {
        pattern.lastIndex = deferPos
        continue
      }
      let consumedEnd = q.bodyEnd
      let unclosed = false
      if (
        sortedBoundaries &&
        isBalancedLaterChunkQuote(text, q.bodyStart, q.bodyEnd, q.quote, q.slashCount, sortedBoundaries)
      ) {
        consumedEnd = chunkEndAt(sortedBoundaries, q.bodyStart, text.length)
        unclosed = true
      }
      spans.push({
        start: q.bodyStart,
        end: consumedEnd,
        replacement: unclosed ? `[REDACTED]${qOpen}` : '[REDACTED]',
      })
      advancePattern(pattern, match.index, unclosed ? consumedEnd : q.closeEnd, text.length, sortedBoundaries, advState)
      continue
    }

    // 2. Unclosed unescaped quote (`"abc` / `'abc`).
    const u = matchSticky(unclosedAt, text, headEnd)
    if (u) {
      const qOpen = u[0][0]!
      if ((enclosing && qOpen === enclosing) || (!enclosing && isClosingStringQuote(text, headEnd, tracker, boundaries))) {
        pattern.lastIndex = headEnd
        continue
      }
      const rawEnd = headEnd + u[0].length
      const consumedEnd = sortedBoundaries
        ? Math.min(rawEnd, chunkEndAt(sortedBoundaries, headEnd + 1, text.length))
        : rawEnd
      spans.push({
        start: headEnd + 1,
        end: consumedEnd,
        replacement: `[REDACTED]${qOpen}`,
      })
      advancePattern(pattern, match.index, consumedEnd, text.length, sortedBoundaries, advState)
      continue
    }

    // 3. Unquoted parameterized auth scheme (`Digest`, `OAuth`, `Hawk`, `AWS4-HMAC-SHA256`).
    const sm = matchSticky(parameterizedSchemeAt, text, headEnd)
    if (!sm) continue
    const wsLen = sm.groups?.ws?.length ?? 0
    const schemeEnd = headEnd + sm[0].length
    // In compact mode, accept scheme followed either by explicit whitespace OR
    // directly by a chunk boundary (where `\n` separated scheme and params, M1).
    if (wsLen === 0 && !(boundaries && boundaries.has(schemeEnd))) continue
    const valStart = schemeEnd
    const maxLineEnd = sortedBoundaries ? chunkEndAt(sortedBoundaries, valStart, text.length) : text.length
    const foldLimit = nlBreakStarts ? chunkEndAt(nlBreakStarts, valStart, maxLineEnd) : maxLineEnd
    let valEnd = -1
    if (enclosingInfo) {
      const { quote, slashCount } = enclosingInfo
      const end = scanQuotedEnd(text, valStart, quote, slashCount, maxLineEnd, boundaries)
      if (quote === "'" && slashCount === 0) {
        if (end < maxLineEnd && text[end] === "'") valEnd = end
      } else if (slashCount > 0) {
        if (
          matchesClosingQuoteAt(text, end, quote, slashCount) &&
          (quote === "'" || isJsonValueBoundaryAfter(text, end + slashCount + 1, slashCount, boundaries))
        ) {
          valEnd = end
        }
      } else if (isClosedEnclosingDouble(text, valStart, end, boundaries)) {
        valEnd = end
      }
    }
    if (valEnd < 0 || valEnd > maxLineEnd) {
      valEnd = -1
      const levels = tracker.activeLevels
      for (let idx = levels.length - 1; idx >= 0; idx--) {
        const k = levels[idx]!
        const end = scanQuotedEnd(text, valStart, '"', k, maxLineEnd, boundaries)
        if (
          matchesClosingQuoteAt(text, end, '"', k) &&
          isJsonValueBoundaryAfter(text, end + k + 1, k, boundaries)
        ) {
          valEnd = end
          break
        }
      }
    }
    if (
      (valEnd < 0 || valEnd > maxLineEnd) &&
      enclosingInfo &&
      enclosingInfo.quote === '"' &&
      enclosingInfo.slashCount >= 1
    ) {
      // When a chunk split or newline reset the quote tracker's active stack (e.g. a two-pass
      // S5 line split mid-key with depth-2 opening `\\\"` and depth-1 closing `\"`), probe
      // strictly shallower enclosing JSON quote levels so the closing quote and `</tool_call>` survive.
      valEnd = -1
      for (let k = (enclosingInfo.slashCount - 1) >> 1; k >= 0; k = k > 0 ? (k - 1) >> 1 : -1) {
        const end = scanQuotedEnd(text, valStart, '"', k, maxLineEnd, boundaries)
        if (
          matchesClosingQuoteAt(text, end, '"', k) &&
          isJsonValueBoundaryAfter(text, end + k + 1, k, boundaries)
        ) {
          valEnd = end
          break
        }
      }
    }
    if (valEnd < 0 || valEnd > maxLineEnd) {
      const firstEnd = lineEnd(text, valStart, foldLimit)
      const doubleClosedOnLine1 =
        enclosingInfo !== null &&
        enclosingInfo.quote === '"' &&
        isEnclosingDoubleClosedOnLine1(text, valStart, firstEnd, enclosingInfo.slashCount)
      if (doubleClosedOnLine1) {
        valEnd = firstEnd
      } else {
        const outerJsonSlashCount =
          !enclosingInfo && tracker.activeLevels.length > 0
            ? tracker.activeLevels[tracker.activeLevels.length - 1]!
            : -1
        valEnd = foldedHeaderEnd(
          text,
          firstEnd,
          foldLimit,
          enclosingInfo,
          outerJsonSlashCount,
          lineIndentAt(headStart),
          boundaries,
        )
      }
    }
    if (valEnd <= valStart) continue
    spans.push({ start: valStart, end: valEnd, replacement: '[REDACTED]' })
    advancePattern(pattern, match.index, valEnd, text.length, sortedBoundaries, advState)
  }
  return spans
}

function matchEscapedNewlineAt(text: string, at: number, limit: number, nlSlashes: number): number {
  if (nlSlashes <= 0 || at + nlSlashes >= limit) return -1
  for (let j = 0; j < nlSlashes; j++) {
    if (text[at + j] !== '\\') return -1
  }
  const ch = text[at + nlSlashes]
  if (ch === 'n') return at + nlSlashes + 1
  if (ch === 'r') {
    const afterR = at + nlSlashes + 1
    if (afterR + nlSlashes < limit && text[afterR + nlSlashes] === 'n') {
      let ok = true
      for (let j = 0; j < nlSlashes; j++) {
        if (text[afterR + j] !== '\\') {
          ok = false
          break
        }
      }
      if (ok) return afterR + nlSlashes + 1
    }
    return afterR
  }
  return -1
}

function matchEscapedTabAt(text: string, at: number, limit: number, nlSlashes: number): number {
  if (nlSlashes <= 0 || at + nlSlashes >= limit || text[at + nlSlashes] !== 't') return -1
  for (let j = 0; j < nlSlashes; j++) {
    if (text[at + j] !== '\\') return -1
  }
  return at + nlSlashes + 1
}

function indentWidthWithEscapedTab(
  text: string,
  start: number,
  limit: number,
  nlSlashes: number,
): { width: number; content: number } {
  let i = start
  let width = 0
  while (i < limit) {
    const ch = text[i]
    if (ch === ' ') {
      width += 1
      i++
    } else if (ch === '\t') {
      width += 4
      i++
    } else if (ch === '\\' && nlSlashes > 0) {
      const next = matchEscapedTabAt(text, i, limit, nlSlashes)
      if (next < 0) break
      width += 4
      i = next
    } else {
      break
    }
  }
  return { width, content: i }
}

function normalizeCookieValueForCheck(raw: string, nlSlashes: number): string {
  if (nlSlashes <= 0 || !raw.includes('\\')) return raw
  const mask = 2 * nlSlashes - 1
  let out = ''
  let copied = 0
  let i = 0
  while (i < raw.length) {
    if (raw[i] !== '\\') {
      i++
      continue
    }
    let slashes = 0
    while (i + slashes < raw.length && raw[i + slashes] === '\\') slashes++
    if (i + slashes < raw.length) {
      const next = raw[i + slashes]
      if ((next === 'n' || next === 'r' || next === 't') && (slashes & mask) === nlSlashes) {
        out += raw.slice(copied, i + slashes - nlSlashes)
        out += next === 'n' ? '\n' : next === 'r' ? '\r' : '\t'
        i += slashes + 1
        copied = i
        continue
      }
    }
    i += slashes
  }
  return copied === 0 ? raw : out + raw.slice(copied)
}

// Positive structural grammar for Channel 3 (explicit HTTP Cookie / Set-Cookie
// header values): accepts any header value carrying a spaceless `name=value`
// pair, a `;`-delimited RFC 6265 attribute, or a single opaque token once
// leading/trailing whitespace is trimmed.
export function isCookieHeaderValue(raw: string, nlSlashes = 0): boolean {
  const norm = normalizeCookieValueForCheck(raw, nlSlashes)
  const trimmed = norm.trim()
  if (!trimmed) return false
  if (COOKIE_PAIR_RE.test(norm)) return true
  if (RFC6265_ATTR_RE.test(norm)) return true
  return SINGLE_OPAQUE_TOKEN_RE.test(trimmed)
}

type CookieLineScan = {
  end: number
  closed: boolean
  eolKind: 'literal' | 'escaped' | 'closed' | 'limit'
  nlAfter: number
}

// Single-pass O(len) line scanner for Channel 3 HTTP Cookie / Set-Cookie values.
// Stops at the earliest literal newline, same-layer JSON-escaped newline,
// enclosing closing quote, outer JSON closing quote, or `limit` so repeated
// anchors inside one JSON string never rescan to the outer string tail (Plan C).
function scanCookieLine(
  text: string,
  from: number,
  limit: number,
  enclosing: { quote: '"' | "'"; slashCount: number } | null,
  outerJsonSlashCount: number,
  nlSlashes: number,
  boundaries?: ReadonlySet<number>,
): CookieLineScan {
  let i = from
  const max = Math.min(limit, text.length)
  const nlMask = nlSlashes > 0 ? 2 * nlSlashes - 1 : 0
  const closeSlashCount = enclosing ? enclosing.slashCount : outerJsonSlashCount
  while (i < max) {
    const ch = text[i]!
    if (ch === '\r' || ch === '\n') {
      let nlAfter = i + 1
      if (ch === '\r' && nlAfter < max && text[nlAfter] === '\n') nlAfter++
      return { end: i, closed: false, eolKind: 'literal', nlAfter }
    }
    if (ch === '\\') {
      let slashes = 0
      while (i + slashes < max && text[i + slashes] === '\\') slashes++
      const afterSlashes = i + slashes
      if (afterSlashes < max) {
        const nextCh = text[afterSlashes]!
        if (nlSlashes > 0 && (nextCh === 'r' || nextCh === 'n') && (slashes & nlMask) === nlSlashes) {
          const nlStart = afterSlashes - nlSlashes
          let nlAfter = afterSlashes + 1
          if (nextCh === 'r') {
            const lfAfter = matchEscapedNewlineAt(text, nlAfter, max, nlSlashes)
            if (lfAfter > nlAfter && text[nlAfter + nlSlashes] === 'n') nlAfter = lfAfter
          }
          return { end: nlStart, closed: false, eolKind: 'escaped', nlAfter }
        }
        if (nextCh === '"' || nextCh === "'") {
          if (enclosing && enclosing.slashCount > 0 && nextCh === enclosing.quote) {
            const unit = 2 * (enclosing.slashCount + 1)
            const mod = slashes % unit
            if (mod === enclosing.slashCount) {
              return { end: afterSlashes - enclosing.slashCount, closed: true, eolKind: 'closed', nlAfter: afterSlashes + 1 }
            }
            if (mod === 2 * enclosing.slashCount + 1) {
              i = afterSlashes + 1
              continue
            }
          }
          if (nextCh === '"' && outerJsonSlashCount >= 1) {
            const oUnit = 2 * (outerJsonSlashCount + 1)
            const oMod = slashes % oUnit
            if (
              oMod === outerJsonSlashCount &&
              isJsonValueBoundaryAfter(text, afterSlashes + 1, outerJsonSlashCount, boundaries)
            ) {
              return { end: afterSlashes - outerJsonSlashCount, closed: true, eolKind: 'closed', nlAfter: afterSlashes + 1 }
            }
            if (oMod === 2 * outerJsonSlashCount + 1) {
              i = afterSlashes + 1
              continue
            }
          }
          if (
            nextCh === '"' &&
            closeSlashCount >= 3 &&
            slashes < closeSlashCount &&
            isEscapedQuoteSlashCount(slashes) &&
            isJsonValueBoundaryAfter(text, afterSlashes + 1, slashes, boundaries)
          ) {
            return { end: i, closed: true, eolKind: 'closed', nlAfter: afterSlashes + 1 }
          }
          if (slashes === 1 && (closeSlashCount === 0 || (enclosing === null && outerJsonSlashCount === 0))) {
            i += 2
            continue
          }
          if ((slashes & 1) === 0) {
            i = afterSlashes
            continue
          }
          i = afterSlashes + 1
          continue
        }
      }
      if (slashes === 1 && closeSlashCount === 0 && i + 1 < max && text[i + 1] !== '\r' && text[i + 1] !== '\n') {
        i += 2
      } else {
        i = afterSlashes
      }
      continue
    }
    if (ch === "'" && enclosing && enclosing.quote === "'" && enclosing.slashCount === 0) {
      return { end: i, closed: true, eolKind: 'closed', nlAfter: i + 1 }
    }
    if (ch === '"') {
      if (enclosing && enclosing.quote === '"' && enclosing.slashCount === 0) {
        if (isJsonValueBoundaryAfter(text, i + 1, 0, boundaries)) {
          return { end: i, closed: true, eolKind: 'closed', nlAfter: i + 1 }
        }
        if (opensParameterValueBefore(text, from, i)) {
          // Skip a paired double-quoted parameter value (`sid="val"`) inside an unescaped
          // shell double-quoted header without scanning past the current line or escaped newline.
          let j = i + 1
          let paired = -1
          while (j < max) {
            const c = text[j]!
            if (c === '\r' || c === '\n') break
            if (c === '\\') {
              if (nlSlashes > 0 && matchEscapedNewlineAt(text, j, max, nlSlashes) >= 0) break
              j += j + 1 < max && text[j + 1] !== '\r' && text[j + 1] !== '\n' ? 2 : 1
              continue
            }
            if (c === '"') {
              paired = j
              break
            }
            j++
          }
          if (paired >= 0) {
            i = paired + 1
            continue
          }
          i = j
          continue
        }
        if (isClosedEnclosingDouble(text, from, i, boundaries)) {
          return { end: i, closed: true, eolKind: 'closed', nlAfter: i + 1 }
        }
      } else if (outerJsonSlashCount === 0 && isJsonValueBoundaryAfter(text, i + 1, 0, boundaries)) {
        return { end: i, closed: true, eolKind: 'closed', nlAfter: i + 1 }
      }
    }
    i++
  }
  return { end: max, closed: false, eolKind: 'limit', nlAfter: max }
}

function foldedCookieEnd(
  text: string,
  firstRes: CookieLineScan,
  firstLineEmpty: boolean,
  limit: number,
  enclosing: { quote: '"' | "'"; slashCount: number } | null,
  outerJsonSlashCount: number,
  nlSlashes: number,
  keyIndent: number,
  boundaries?: ReadonlySet<number>,
): { end: number; closed: boolean; folded: boolean } {
  let end = firstRes.end
  let cur = firstRes
  let folded = false
  if (cur.closed) return { end, closed: true, folded: false }
  while (cur.eolKind === 'literal' || cur.eolKind === 'escaped') {
    const nextLine = cur.nlAfter
    if (nextLine >= limit) break
    const { width: indent, content } = indentWidthWithEscapedTab(text, nextLine, limit, nlSlashes)
    if (indent === 0 || content >= limit) break
    if (text[content] === '\r' || text[content] === '\n') break
    if (nlSlashes > 0 && matchEscapedNewlineAt(text, content, limit, nlSlashes) >= 0) break
    // Stop unconditionally before an indented nested Cookie/Set-Cookie or Authorization-family header.
    const nestedCookie = matchSticky(nestedCookieHeadAt, text, content)
    if (nestedCookie && content + nestedCookie[0].length <= limit) break
    const nestedAuth = matchSticky(nestedAuthHeadAt, text, content)
    if (nestedAuth && content + nestedAuth[0].length <= limit && validCloseQuote(nestedAuth.groups?.close ?? '').valid) {
      break
    }
    // When line 1 had no value (`session:\n  cookie:\n    secure: true`), never fold YAML mapping children.
    // When the Cookie header itself is indented, stop on sibling `Key:` lines or `curl -v`
    // trace lines (`  > Host: ...`, `  < HTTP/2 ...`) at `indent <= keyIndent`.
    if (firstLineEmpty || (keyIndent > 0 && indent <= keyIndent)) {
      if (SIBLING_HEADER_OR_YAML_KEY_RE.test(text.slice(content, Math.min(limit, content + 64)))) {
        break
      }
      if (
        keyIndent > 0 &&
        indent <= keyIndent &&
        (text[content] === '>' || text[content] === '<') &&
        (content + 1 >= limit ||
          text[content + 1] === ' ' ||
          text[content + 1] === '\t' ||
          text[content + 1] === '\r' ||
          text[content + 1] === '\n' ||
          (nlSlashes > 0 && matchEscapedNewlineAt(text, content + 1, limit, nlSlashes) >= 0))
      ) {
        break
      }
    }
    const nextRes = scanCookieLine(text, content, limit, enclosing, outerJsonSlashCount, nlSlashes, boundaries)
    if (nextRes.end > content) {
      end = nextRes.end
      folded = true
    }
    cur = nextRes
    if (cur.closed) return { end, closed: true, folded }
  }
  return { end, closed: false, folded }
}

function resolveCookieHeaderAnchor(
  text: string,
  keyStart: number,
  tracker: ReturnType<typeof createQuoteTracker>,
  boundaries?: ReadonlySet<number>,
  sortedBoundaries?: readonly number[],
): {
  enclosing: { quote: '"' | "'"; slashCount: number } | null
  outerJsonSlashCount: number
  nlSlashes: number
  keyIndent: number
} | null {
  tracker.advance(keyStart)
  const walkIndent = (from: number, initialEscLevel: number) => {
    let p = from
    let width = 0
    let escLevel = initialEscLevel
    while (p > 0 && !boundaries?.has(p)) {
      const ch = text[p - 1]!
      if (ch === ' ') {
        p--
        width += 1
      } else if (ch === '\t') {
        p--
        width += 4
      } else if (ch === 't' && tracker.activeLevels.length > 0) {
        let sStart = p - 1
        while (sStart > 0 && !boundaries?.has(sStart) && text[sStart - 1] === '\\') sStart--
        const ts = p - 1 - sStart
        if (ts < 1) break
        const tLevel = (ts & -ts) - 1
        if (ts !== tLevel + 1 || !tracker.activeLevels.includes(tLevel)) break
        if (escLevel >= 0 && escLevel !== tLevel) break
        escLevel = tLevel
        p = sStart
        width += 4
      } else {
        break
      }
    }
    return { p, width, escLevel }
  }

  const checkAnchorAt = (p: number, keyIndent: number, indentEscLevel: number) => {
    // 1. Immediately inside an opening quote (allowing optional indentation right after the quote,
    //    e.g. `curl -H "Cookie: ..."`, `{"h": "Cookie: ..."}`, `{"raw": "  Cookie: ..."}`).
    if (p > 0 && (text[p - 1] === '"' || text[p - 1] === "'") && indentEscLevel < 0) {
      const lead = leadingQuoteBefore(text, p)
      if (lead) {
        const nextBAfterLead = sortedBoundaries ? nextBoundaryAfter(sortedBoundaries, lead.headStart) : -1
        const crossedChunk =
          !!boundaries?.has(p) || (nextBAfterLead > lead.headStart && nextBAfterLead <= keyStart)
        if (!crossedChunk) {
          // Because `tracker` has already processed `lead` up to `keyStart`, an opening
          // double quote leaves `lead.slashCount` on top of `activeLevels`, whereas a
          // closing quote popped it off.
          const quote = lead.open[lead.open.length - 1] as '"' | "'"
          const isValidOpen =
            quote === "'"
              ? validBoundary(text, lead.headStart, tracker.activeSlashCount) || !!boundaries?.has(lead.headStart)
              : tracker.activeLevels.length > 0 &&
                tracker.activeLevels[tracker.activeLevels.length - 1] === lead.slashCount &&
                (validBoundary(
                  text,
                  lead.headStart,
                  tracker.activeLevels.length > 1 ? tracker.activeLevels[tracker.activeLevels.length - 2]! : -1,
                ) ||
                  !!boundaries?.has(lead.headStart))
          if (isValidOpen) {
            const outerJsonSlashCount =
              quote === '"'
                ? tracker.activeLevels.length > 1
                  ? tracker.activeLevels[tracker.activeLevels.length - 2]!
                  : -1
                : tracker.activeSlashCount
            let prev = lead.headStart
            while (prev > 0 && !boundaries?.has(prev) && (text[prev - 1] === ' ' || text[prev - 1] === '\t')) prev--
            const prevCh = prev > 0 ? text[prev - 1]! : ''
            const tightOuterQuote = lead.headStart > 0 && text[lead.headStart - 1] === '"'
            const isJsonString =
              quote === '"' &&
              (lead.headStart === 0 ||
                prevCh === ':' ||
                prevCh === ',' ||
                prevCh === '[' ||
                prevCh === '\n' ||
                prevCh === '\r' ||
                tightOuterQuote ||
                !!boundaries?.has(prev))
            const nlSlashes = isJsonString
              ? lead.slashCount + 1
              : outerJsonSlashCount >= 0
                ? outerJsonSlashCount + 1
                : 0
            return {
              enclosing: { quote, slashCount: lead.slashCount },
              outerJsonSlashCount,
              nlSlashes,
              keyIndent,
            }
          }
        }
      }
    }

    // 2. Line start: start of string, literal newline, or chunk boundary (in compactText).
    if (
      indentEscLevel < 0 &&
      (p === 0 || text[p - 1] === '\n' || text[p - 1] === '\r' || !!boundaries?.has(p))
    ) {
      return {
        enclosing: null,
        outerJsonSlashCount: tracker.activeSlashCount,
        nlSlashes: 0,
        keyIndent,
      }
    }

    // 3. Same-layer JSON-escaped newline (`\n`, `\r`, `\\n`, `\\\\n`, ...) inside an active JSON string.
    if (tracker.activeLevels.length > 0 && p >= 2 && (text[p - 1] === 'n' || text[p - 1] === 'r')) {
      let sStart = p - 1
      while (sStart > 0 && !boundaries?.has(sStart) && text[sStart - 1] === '\\') sStart--
      const s = p - 1 - sStart
      if (s >= 1) {
        const levelK = (s & -s) - 1
        if (
          tracker.activeLevels.includes(levelK) &&
          (indentEscLevel < 0 || indentEscLevel === levelK)
        ) {
          return {
            enclosing: null,
            outerJsonSlashCount: levelK,
            nlSlashes: levelK + 1,
            keyIndent,
          }
        }
      }
    }

    return null
  }

  // Walk backwards over optional leading horizontal indentation (spaces, tabs, and same-layer escaped tabs).
  const first = walkIndent(keyStart, -1)
  const direct = checkAnchorAt(first.p, first.width, first.escLevel)
  if (direct) return direct

  // 4. `curl -v` wire-trace prefix (`> Cookie: ...` / `< Set-Cookie: ...`) requiring at
  //    least one horizontal whitespace after `>`/`<`, with `>`/`<` itself anchored at a
  //    line start, same-layer JSON-escaped newline, or opening quote.
  if (
    first.p < keyStart &&
    first.p > 0 &&
    !boundaries?.has(first.p) &&
    (text[first.p - 1] === '>' || text[first.p - 1] === '<')
  ) {
    const beforePrefix = walkIndent(first.p - 1, first.escLevel)
    return checkAnchorAt(beforePrefix.p, beforePrefix.width, beforePrefix.escLevel)
  }

  return null
}

function collectCookieHeaderSpans(
  text: string,
  boundaries?: ReadonlySet<number>,
  sortedBoundaries?: readonly number[],
  nlBreakStarts?: readonly number[],
): RedactSpan[] {
  COOKIE_HEADER_HEAD.lastIndex = 0
  const spans: RedactSpan[] = []
  const tracker = createQuoteTracker(text, boundaries)
  const advState = { maxConsumedEnd: 0 }
  let rejectedFoldEnd = -1

  for (let match = COOKIE_HEADER_HEAD.exec(text); match; match = COOKIE_HEADER_HEAD.exec(text)) {
    const keyStart = match.index
    const colonEnd = COOKIE_HEADER_HEAD.lastIndex
    const anchor = resolveCookieHeaderAnchor(text, keyStart, tracker, boundaries, sortedBoundaries)
    if (!anchor) {
      COOKIE_HEADER_HEAD.lastIndex = colonEnd
      continue
    }

    const { enclosing, outerJsonSlashCount, nlSlashes, keyIndent } = anchor
    const nlStop = nlBreakStarts ? chunkEndAt(nlBreakStarts, colonEnd, text.length) : text.length

    // Skip horizontal whitespace (and same-layer JSON-escaped `\t`) after `:` before
    // computing the active chunk boundary so `['Cookie: ', 'sid=…']` lands inside slot 1.
    const wsAfter = indentWidthWithEscapedTab(text, colonEnd, nlStop, nlSlashes)
    const valStart = wsAfter.content

    // Reject URL schemes (`cookie://...`) when `:` is followed immediately by `//`.
    if (valStart === colonEnd && text.startsWith('//', valStart)) {
      COOKIE_HEADER_HEAD.lastIndex = colonEnd
      continue
    }

    // Skip already-redacted placeholders and defer bare JSON arrays to Channel 2.
    if (text.startsWith('[REDACTED]', valStart)) {
      COOKIE_HEADER_HEAD.lastIndex = valStart + 10
      continue
    }
    if (!enclosing && text[valStart] === '[') {
      COOKIE_HEADER_HEAD.lastIndex = colonEnd
      continue
    }

    const chunkEnd = sortedBoundaries ? chunkEndAt(sortedBoundaries, valStart, text.length) : text.length
    const maxLineEnd = sortedBoundaries ? (enclosing ? text.length : chunkEnd) : text.length
    const foldLimit = nlBreakStarts ? chunkEndAt(nlBreakStarts, valStart, maxLineEnd) : maxLineEnd

    const firstRes = scanCookieLine(text, valStart, foldLimit, enclosing, outerJsonSlashCount, nlSlashes, boundaries)
    const firstLineEmpty = firstRes.end === valStart

    let valEnd = firstRes.end
    let closed = firstRes.closed
    let folded = false
    if (!closed) {
      // Plan C: if this anchor sits inside a previously rejected multi-line fold and its very next
      // line is another continuation inside that same rejected span, skip redundant O(N) refolding.
      let skipFold = false
      if (valStart < rejectedFoldEnd && (firstRes.eolKind === 'literal' || firstRes.eolKind === 'escaped')) {
        const nextLine = firstRes.nlAfter
        if (nextLine < rejectedFoldEnd) {
          const { width, content } = indentWidthWithEscapedTab(text, nextLine, foldLimit, nlSlashes)
          if (
            width > 0 &&
            content < rejectedFoldEnd &&
            text[content] !== '\r' &&
            text[content] !== '\n' &&
            !(nlSlashes > 0 && matchEscapedNewlineAt(text, content, foldLimit, nlSlashes) >= 0) &&
            !matchSticky(nestedCookieHeadAt, text, content) &&
            !matchSticky(nestedAuthHeadAt, text, content)
          ) {
            skipFold = true
          }
        }
      }
      if (skipFold) {
        COOKIE_HEADER_HEAD.lastIndex = colonEnd
        continue
      }
      const foldRes = foldedCookieEnd(
        text,
        firstRes,
        firstLineEmpty,
        foldLimit,
        enclosing,
        outerJsonSlashCount,
        nlSlashes,
        keyIndent,
        boundaries,
      )
      valEnd = foldRes.end
      closed = foldRes.closed
      folded = foldRes.folded
    }

    // Defer complete single-line quoted values (e.g. YAML `Cookie: "sid=..."` or
    // `{"yaml": "Cookie: \"sid=...\""}`) to Channel 2 so quotes stay intact, while still
    // handling quoted cookie names followed by more header text (`Cookie: "sid"=1; csrf=2`)
    // or folded continuations (`Cookie: "sid=1"\n  csrf=2`).
    if (!folded && !firstLineEmpty) {
      const firstCh = text[valStart]
      if (firstCh === '"' || firstCh === "'" || firstCh === '\\') {
        const q = quoted(text, valStart, firstRes.end, boundaries)
        if (q && !(enclosing && q.quote === enclosing.quote && q.slashCount === enclosing.slashCount)) {
          const afterQ = indentWidthWithEscapedTab(text, q.closeEnd, firstRes.end, nlSlashes).content
          if (afterQ >= firstRes.end) {
            COOKIE_HEADER_HEAD.lastIndex = colonEnd
            continue
          }
        }
      }
    }

    // In compact mode, never let an unclosed enclosing quote swallow a self-balanced quoted string
    // inside a later chunk (same invariant as `collectNamedSpans` / `collectParameterizedSpans`).
    if (sortedBoundaries && enclosing) {
      const clampedChunkEnd = chunkEndAt(sortedBoundaries, valStart, text.length)
      if (!closed) {
        valEnd = Math.min(valEnd, clampedChunkEnd)
      } else if (
        isBalancedLaterChunkQuote(text, valStart, valEnd, enclosing.quote, enclosing.slashCount, sortedBoundaries)
      ) {
        valEnd = Math.min(valEnd, clampedChunkEnd)
        closed = false
      }
    }

    if (valEnd <= valStart || !isCookieHeaderValue(text.slice(valStart, valEnd), nlSlashes)) {
      if (folded && !closed && valEnd > rejectedFoldEnd) {
        rejectedFoldEnd = valEnd
      }
      COOKIE_HEADER_HEAD.lastIndex = colonEnd
      continue
    }

    spans.push({ start: valStart, end: valEnd, replacement: '[REDACTED]' })
    advancePattern(COOKIE_HEADER_HEAD, keyStart, valEnd, text.length, sortedBoundaries, advState)
  }
  return spans
}

function matchSticky(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at
  return pattern.exec(text)
}

function collectYamlListItemSpan(
  text: string,
  itemValStart: number,
  spans: RedactSpan[],
  boundaries?: ReadonlySet<number>,
  sortedBoundaries?: readonly number[],
): number {
  if (itemValStart >= text.length || text[itemValStart] === '\r' || text[itemValStart] === '\n') {
    return itemValStart
  }
  const iq = quoted(text, itemValStart, text.length, boundaries)
  const iu = !iq ? matchSticky(unclosedAt, text, itemValStart) : null
  if (iq) {
    const qOpen = text.slice(itemValStart, iq.bodyStart)
    if (
      sortedBoundaries &&
      isBalancedLaterChunkQuote(text, iq.bodyStart, iq.bodyEnd, iq.quote, iq.slashCount, sortedBoundaries)
    ) {
      const clampedEnd = chunkEndAt(sortedBoundaries, iq.bodyStart, text.length)
      spans.push({ start: iq.bodyStart, end: clampedEnd, replacement: `[REDACTED]${qOpen}` })
      return clampedEnd
    }
    spans.push({ start: iq.bodyStart, end: iq.bodyEnd, replacement: '[REDACTED]' })
    return iq.closeEnd
  }
  if (iu) {
    const qOpen = iu[0][0]!
    const rawEnd = itemValStart + iu[0].length
    const consumedEnd = sortedBoundaries
      ? Math.min(rawEnd, chunkEndAt(sortedBoundaries, itemValStart + 1, text.length))
      : rawEnd
    spans.push({ start: itemValStart + 1, end: consumedEnd, replacement: `[REDACTED]${qOpen}` })
    return consumedEnd
  }
  const ischeme = matchSticky(authSchemeAt, text, itemValStart)
  if (ischeme) {
    const afterScheme = itemValStart + ischeme[0].length
    const afterQuoted = quoted(text, afterScheme, text.length, boundaries)
    const afterUnclosed = !afterQuoted ? matchSticky(unclosedAt, text, afterScheme) : null
    let consumedEnd = afterScheme
    if (afterQuoted) {
      consumedEnd = afterQuoted.closeEnd
      if (
        sortedBoundaries &&
        isBalancedLaterChunkQuote(
          text,
          afterQuoted.bodyStart,
          afterQuoted.bodyEnd,
          afterQuoted.quote,
          afterQuoted.slashCount,
          sortedBoundaries,
        )
      ) {
        consumedEnd = chunkEndAt(sortedBoundaries, afterQuoted.bodyStart, text.length)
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
    const closeInfo = validCloseQuote(close)
    if (!closeInfo.valid) {
      pattern.lastIndex = match.index + 1
      continue
    }
    const sep = groups.sep ?? ''
    const isCookieKey = !!groups.cookie
    let open = ''
    if (boundaries) {
      tracker.advance(match.index)
      const resolved = resolveCoreKeyHead(
        text,
        match.index,
        close,
        tracker.activeSlashCount,
        boundaries,
        sortedBoundaries,
      )
      if (!resolved) {
        pattern.lastIndex = match.index + 1
        continue
      }
      open = resolved.open
    } else {
      const resolved = resolveSingleHeadOpen(text, match.index, groups.open ?? '', tracker)
      if (!resolved) {
        pattern.lastIndex = match.index + 1
        continue
      }
      open = resolved.open
    }
    const valStart = pattern.lastIndex
    const openSlashCount = open ? open.length - 1 : 0
    const isJsonProp = sep === ':' && !!open && open === close && open.endsWith('"')
    const enclosing = open && !close ? open : ''

    if (enclosing && text.startsWith(enclosing, valStart)) continue
    if (!enclosing && isClosingStringQuote(text, valStart, tracker, boundaries)) continue

    const hasNlBeforeVal =
      isCookieKey &&
      sep === ':' &&
      (/[\r\n]/.test(text.slice(match.index, valStart)) ||
        (sortedBoundaries !== undefined &&
          nextBoundaryAfter(sortedBoundaries, match.index) > match.index &&
          nextBoundaryAfter(sortedBoundaries, match.index) <= valStart))
    const q = quoted(text, valStart, text.length, boundaries)
    if (q) {
      // Under a YAML mapping block (`session:\n  cookie:\n    "secure": true`), a quoted key
      // on a later line followed by `:` is a child mapping key, not a quoted cookie value.
      if (hasNlBeforeVal) {
        const afterQ = skipHorizontal(text, q.closeEnd, boundaries)
        if (text[afterQ] === ':') {
          pattern.lastIndex = valStart
          continue
        }
      }
      const deferPos = nestedQuotedCredentialDeferPos(text, valStart, q, enclosing, tracker, boundaries)
      if (deferPos >= 0) {
        pattern.lastIndex = deferPos
        continue
      }
      const qOpen = text.slice(valStart, q.bodyStart)
      if (
        sortedBoundaries &&
        isBalancedLaterChunkQuote(text, q.bodyStart, q.bodyEnd, q.quote, q.slashCount, sortedBoundaries)
      ) {
        const clampedEnd = chunkEndAt(sortedBoundaries, q.bodyStart, text.length)
        spans.push({ start: q.bodyStart, end: clampedEnd, replacement: `[REDACTED]${qOpen}` })
        advancePattern(pattern, match.index, clampedEnd, text.length, sortedBoundaries, advState)
        continue
      }
      spans.push({ start: q.bodyStart, end: q.bodyEnd, replacement: '[REDACTED]' })
      advancePattern(pattern, match.index, q.closeEnd, text.length, sortedBoundaries, advState)
      continue
    }
    const u = !hasNlBeforeVal ? matchSticky(unclosedAt, text, valStart) : null
    if (u) {
      const qOpen = u[0][0]!
      const rawEnd = valStart + u[0].length
      const consumedEnd = sortedBoundaries
        ? Math.min(rawEnd, chunkEndAt(sortedBoundaries, valStart + 1, text.length))
        : rawEnd
      spans.push({ start: valStart + 1, end: consumedEnd, replacement: `[REDACTED]${qOpen}` })
      advancePattern(pattern, match.index, consumedEnd, text.length, sortedBoundaries, advState)
      continue
    }
    if (
      (!isCookieKey && text[valStart] === '{') ||
      (text[valStart] === '[' && (!isCookieKey || !text.startsWith('[REDACTED]', valStart)))
    ) {
      // A key matched mid-name (or deferred from a same-depth nested quote) can still
      // sit inside an escaped JSON string; infer the container's escaped-quote depth
      // when `open` and `close` are unquoted or when inner quotes sit at a shallower depth.
      const inferContainerSlashCount = (): number => {
        let p = valStart + 1
        const scanLimit = Math.min(text.length, valStart + 65)
        while (p < scanLimit && text[p] !== '\r' && text[p] !== '\n' && text[p] !== '}' && text[p] !== ']') {
          if (text[p] === '"') return 0
          if (text[p] === '\\') {
            let k = 0
            while (p + k < text.length && text[p + k] === '\\') k++
            if (p + k < text.length && text[p + k] === '"' && isEscapedQuoteSlashCount(k)) return k
            return 0
          }
          p++
        }
        return 0
      }
      const keySlashCount =
        open && open.endsWith('"')
          ? openSlashCount
          : close && close.endsWith('"')
            ? closeInfo.slashCount
            : 0
      let containerSlashCount = keySlashCount > 0 ? keySlashCount : inferContainerSlashCount()
      let scanned = scanJsonContainer(text, valStart, containerSlashCount, multiLineBudget, boundaries)
      multiLineBudget = Math.max(0, multiLineBudget - scanned.spent)
      if (scanned.end < 0 && keySlashCount > 0) {
        const inferred = inferContainerSlashCount()
        if (inferred !== containerSlashCount) {
          containerSlashCount = inferred
          scanned = scanJsonContainer(text, valStart, containerSlashCount, multiLineBudget, boundaries)
          multiLineBudget = Math.max(0, multiLineBudget - scanned.spent)
        }
      }
      const maxEnd = sortedBoundaries ? chunkEndAt(sortedBoundaries, valStart, text.length) : text.length
      const valEnd =
        scanned.end >= 0
          ? scanned.end
          : containerSlashCount > 0
            ? scanQuotedEnd(text, valStart, '"', (containerSlashCount - 1) >> 1, maxEnd, boundaries)
            : lineEnd(text, valStart, maxEnd)
      const closeQuote = close === '\\' ? '' : close
      const valueQuote = open === closeQuote ? open : !open ? closeQuote : ''
      spans.push({
        start: valStart,
        end: valEnd,
        replacement: valueQuote ? `${valueQuote}[REDACTED]${valueQuote}` : '[REDACTED]',
      })
      advancePattern(pattern, match.index, valEnd, text.length, sortedBoundaries, advState)
      continue
    }
    // Channel 2 (Enhanced Plan A): cookie / set-cookie keys only redact quoted values
    // and JSON arrays here; unquoted expressions, type annotations, identifier assignments,
    // and YAML mapping blocks are left untouched (explicit HTTP headers run in Channel 3).
    if (isCookieKey) continue
    // Do not consume a nested credential key name (e.g. `\\\"api_key\\\": x-api-key: SECRET`,
    // `\\\"api_key\\\": api_key = SECRET`, `\\\"api_key\\\": x-api-key:Bearer SECRET`, or
    // `\\\"api_key\\\": x-api-key:{"inner":"SECRET"}`) as an auth scheme or bare value, which
    // would redact the nested key name/separator and leave its secret value exposed.
    const nestedBare = matchSticky(nestedKeyHeadAt, text, valStart)
    if (nestedBare && validCloseQuote(nestedBare.groups?.close ?? '').valid) {
      const nestedValStart = valStart + nestedBare[0].length
      const nvCh = text[nestedValStart]
      const hasNestedValue =
        nvCh !== undefined &&
        nvCh !== '\r' &&
        nvCh !== '\n' &&
        nvCh !== '}' &&
        nvCh !== ']' &&
        nvCh !== ',' &&
        !(enclosing && text.startsWith(enclosing, nestedValStart)) &&
        !(!enclosing && isClosingStringQuote(text, nestedValStart, tracker, boundaries))
      if (hasNestedValue) {
        pattern.lastIndex = valStart
        continue
      }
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
      if (!enclosing && isClosingStringQuote(text, afterStart, tracker, boundaries)) continue
      const afterQuoted = quoted(text, afterStart, text.length, boundaries)
      const afterUnclosed = !afterQuoted ? matchSticky(unclosedAt, text, afterStart) : null
      let consumedEnd = afterStart
      if (afterQuoted) {
        consumedEnd = afterQuoted.closeEnd
        if (
          sortedBoundaries &&
          isBalancedLaterChunkQuote(
            text,
            afterQuoted.bodyStart,
            afterQuoted.bodyEnd,
            afterQuoted.quote,
            afterQuoted.slashCount,
            sortedBoundaries,
          )
        ) {
          consumedEnd = chunkEndAt(sortedBoundaries, afterQuoted.bodyStart, text.length)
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
          const itemEnd = collectYamlListItemSpan(text, itemValStart, spans, boundaries, sortedBoundaries)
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
    if (!validBoundary(text, match.index, tracker.activeSlashCount) && !boundaries?.has(match.index)) {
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
    const consumedEnd = scanBareEnd(text, tokenStart, sortedBoundaries)
    if (consumedEnd <= tokenStart) continue
    spans.push({ start: tokenStart, end: consumedEnd, replacement: '[REDACTED]' })
    advancePattern(pattern, match.index, consumedEnd, text.length, sortedBoundaries, advState)
  }
  return spans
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

// Well-known high-entropy vendor secret token prefixes and 3-part JWTs.
// Short prefixes (`hf_`, `gsk_`, `pplx-`, `whsec_`, `secret_`, `ntn_`, `vercel_`, `fc-`, `r8_`)
// forbid `_` and `-` in the body and enforce minimum lengths so snake_case / kebab-case
// identifiers and CSS class names stay untouched.
const KNOWN_SECRET_CORE =
  String.raw`sk-(?:ant|proj|live|test)-[A-Za-z0-9_-]{12,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|ya29\.[0-9A-Za-z_-]{20,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{24,}|tvly-(?:(?:dev|prod)-)?[A-Za-z0-9_-]{16,}|gsk_[A-Za-z0-9]{20,}|pplx-[A-Za-z0-9]{20,}|whsec_[A-Za-z0-9]{20,}|secret_[A-Za-z0-9]{32,}|ntn_[A-Za-z0-9]{24,}|vercel_[A-Za-z0-9]{20,}|fc-[A-Za-z0-9]{24,}|r8_[A-Za-z0-9]{24,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}`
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
  const merged = mergeSpans(spans, text)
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
    return applySpans(text, collectCredentialSpans(text))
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

const DIFF_MARKERS = ['[REDACTED]', '[media omitted]'] as const
const DIFF_QUOTES = [
  String.raw`\\\\\\\"`,
  String.raw`\\\\\\\'`,
  String.raw`\\\"`,
  String.raw`\\\'`,
  String.raw`\"`,
  String.raw`\'`,
  '"',
  "'",
] as const

type ReplacementInfo =
  | { kind: 'media'; rank: -1 }
  | { kind: 'bare'; rank: 0 }
  | { kind: 'other'; rank: 1; raw: string }
  | { kind: 'trailing'; rank: 2; quote: string; raw: string }
  | { kind: 'quoted'; rank: 3 | 4; quote: string; raw: string }

function parseReplacement(rep: string): ReplacementInfo {
  if (rep === '[REDACTED]') return { kind: 'bare', rank: 0 }
  if (rep === '[media omitted]') return { kind: 'media', rank: -1 }
  for (const q of DIFF_QUOTES) {
    if (rep === `${q}[REDACTED]${q}`) return { kind: 'quoted', rank: 3, quote: q, raw: rep }
    if (rep === `[REDACTED]${q}`) return { kind: 'trailing', rank: 2, quote: q, raw: rep }
    if (rep.startsWith(q) && rep.endsWith(q) && rep.length > 2 * q.length) {
      const inner = rep.slice(q.length, rep.length - q.length)
      diffQuotedSchemeAt.lastIndex = 0
      const m = diffQuotedSchemeAt.exec(inner)
      if (m && m[0].length === inner.length) {
        return { kind: 'quoted', rank: 4, quote: q, raw: rep }
      }
    }
  }
  return { kind: 'other', rank: 1, raw: rep }
}

function mergeSpans(spans: readonly RedactSpan[], text?: string): RedactSpan[] {
  if (spans.length <= 1) return spans.map((s) => ({ ...s }))
  const sorted = spans
    .slice()
    .sort(
      (a, b) =>
        a.start - b.start ||
        b.end - a.end ||
        parseReplacement(b.replacement).rank - parseReplacement(a.replacement).rank,
    )
  const merged: RedactSpan[] = [{ ...sorted[0]! }]
  for (let i = 1; i < sorted.length; i++) {
    const next = sorted[i]!
    const cur = merged[merged.length - 1]!
    if (next.start < cur.end || (next.start === cur.end && cur.start === cur.end && next.start === next.end)) {
      if (next.end > cur.end) {
        const left = parseReplacement(cur.replacement)
        const right = parseReplacement(next.replacement)
        cur.end = next.end
        if (left.kind === 'media' && right.kind === 'media') {
          cur.replacement = '[media omitted]'
        } else if (left.kind === 'quoted' && right.kind === 'quoted' && left.quote === right.quote) {
          cur.replacement = left.raw
        } else if (
          left.kind === 'trailing' &&
          (right.kind === 'bare' || (right.kind === 'trailing' && right.quote === left.quote))
        ) {
          cur.replacement =
            text !== undefined && text.startsWith(left.quote, next.end) ? '[REDACTED]' : left.raw
        } else {
          cur.replacement = '[REDACTED]'
        }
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

function collectCredentialSpans(
  text: string,
  boundaries?: ReadonlySet<number>,
  sortedBoundaries?: readonly number[],
  nlBreakStarts?: readonly number[],
): RedactSpan[] {
  if (!text) return []
  return [
    ...collectPemSpans(text),
    ...collectParameterizedSpans(text, boundaries, sortedBoundaries, nlBreakStarts),
    ...collectCookieHeaderSpans(text, boundaries, sortedBoundaries, nlBreakStarts),
    ...collectNamedSpans(text, boundaries, sortedBoundaries),
    ...collectBearerSpans(text, boundaries, sortedBoundaries),
    ...collectUserinfoSpans(text, boundaries, sortedBoundaries),
    ...collectKnownSecretSpans(text, boundaries, sortedBoundaries),
  ]
}

function collectBuiltinSpans(
  text: string,
  boundaries?: ReadonlySet<number>,
  sortedBoundaries?: readonly number[],
  nlBreakStarts?: readonly number[],
): RedactSpan[] {
  if (!text) return []
  return [
    ...collectMediaDataUrlSpans(text),
    ...collectJsonBinarySpans(text),
    ...collectEscapedJsonBinarySpans(text),
    ...collectCredentialSpans(text, boundaries, sortedBoundaries, nlBreakStarts),
  ]
}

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

// Explicit `afterBreak` length contract (only `n` and `n - 1` are supported):
// - `afterBreak.length === partCount` (`n`): `afterBreak[k]` marks an image barrier immediately before `parts[k]` (as in `redactMessageSlots`);
// - `afterBreak.length === partCount - 1` (`n - 1`): `afterBreak[k - 1]` marks an image barrier between `parts[k - 1]` and `parts[k]` (§5.3).
// Any other length is unsupported and treated as no barrier.
function isBreakBefore(k: number, partCount: number, afterBreak?: readonly boolean[]): boolean {
  if (k <= 0 || k >= partCount || !afterBreak) return false
  if (afterBreak.length === partCount - 1) return afterBreak[k - 1] === true
  if (afterBreak.length === partCount) return afterBreak[k] === true
  return false
}

function nlJoinSeparator(prev: string): string {
  return prev.endsWith('\n') || prev.endsWith('\r') ? '' : '\n'
}

function buildPartCoords(texts: readonly string[]): {
  nlText: string
  compactText: string
  slotStart: number[]
  slotEnd: number[]
  compactToNl: Int32Array
  compactLen: number
} {
  const slotStart = new Array<number>(texts.length)
  const slotEnd = new Array<number>(texts.length)
  const nlChunks = new Array<string>(texts.length > 0 ? texts.length * 2 - 1 : 0)
  let nlPos = 0
  let compactLen = 0
  for (let k = 0; k < texts.length; k++) {
    const t = texts[k]!
    const len = t.length
    slotStart[k] = nlPos
    slotEnd[k] = nlPos + len
    nlPos += len
    compactLen += len
    if (nlChunks.length > 0) {
      nlChunks[k * 2] = t
      if (k + 1 < texts.length) {
        const sep = nlJoinSeparator(t)
        nlChunks[k * 2 + 1] = sep
        nlPos += sep.length
      }
    }
  }
  const nlText = nlChunks.join('')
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
  return { nlText, compactText, slotStart, slotEnd, compactToNl, compactLen }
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
      mergeSpans(projected, coords.nlText),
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
          mergeSpans(nlSpans, c1.nlText),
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
    while (gEnd < grouped.length && !isBreakBefore(gEnd, grouped.length, afterBreak)) gEnd++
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
 *
 * `options.afterBreak` explicitly supports only two lengths:
 * - `parts.length` (`n`): `afterBreak[k]` is true iff an image barrier precedes `parts[k]`;
 * - `parts.length - 1` (`n - 1`): `afterBreak[k - 1]` is true iff an image barrier sits between `parts[k - 1]` and `parts[k]`.
 * Other lengths are unsupported and treated as no barrier.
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

  const { nlText, compactText, slotStart, slotEnd, compactToNl, compactLen } = buildPartCoords(parts)
  if (compactLen === 0) {
    return parts.map(() => ({ text: '', absorbed: false }))
  }

  const boundarySet = new Set<number>([0, compactLen])
  const sortedBoundaries: number[] = [0]
  const nlBreakStarts: number[] = []
  let cPos = 0
  for (let k = 0; k < parts.length; k++) {
    if (cPos > 0 && sortedBoundaries[sortedBoundaries.length - 1] !== cPos) {
      sortedBoundaries.push(cPos)
    }
    boundarySet.add(cPos)
    if (isBreakBefore(k, parts.length, afterBreak)) {
      const s = slotStart[k]!
      if (nlBreakStarts.length === 0 || nlBreakStarts[nlBreakStarts.length - 1] !== s) {
        nlBreakStarts.push(s)
      }
    }
    cPos += parts[k]!.length
  }
  if (sortedBoundaries[sortedBoundaries.length - 1] !== compactLen) sortedBoundaries.push(compactLen)
  const hasBreak = nlBreakStarts.length > 0

  // Collect spans from both newline-joined text (preserving natural line breaks &
  // left word boundaries, without synthesizing artificial blank lines or folding
  // across `afterBreak` image barriers) and compact text with explicit chunk boundaries.
  const allSpans: RedactSpan[] = [
    ...collectKeySpans(nlText, keys),
    ...projectCompactSpans(collectKeySpans(compactText, keys), compactToNl, nlText.length),
    ...collectBuiltinSpans(nlText, undefined, undefined, hasBreak ? nlBreakStarts : undefined),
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
    if (!hasBreak) {
      const nlDiff = diffSpans(nlText, custom(nlText))
      if (nlDiff !== null) allSpans.push(...nlDiff)
      else nlDiffOk = false
    } else {
      let gStart = 0
      while (gStart < parts.length) {
        let gEnd = gStart + 1
        while (gEnd < parts.length && !isBreakBefore(gEnd, parts.length, afterBreak)) gEnd++
        const gNl = nlText.slice(slotStart[gStart]!, slotEnd[gEnd - 1]!)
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
        ? applySpansToParts(parts, nlText, slotStart, slotEnd, mergeSpans(allSpans, nlText))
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
  const merged = mergeSpans(allSpans, nlText)
  return applySpansToParts(parts, nlText, slotStart, slotEnd, merged)
}
