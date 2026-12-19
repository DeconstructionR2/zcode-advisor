// Shared credential and media redaction. This module must stay a zero-dependency
// leaf so both configuration and transcript projection can import it without
// adding cycles.

// Key names may carry a bounded prefix/compound segment such as x-api-key,
// x-goog-api-key or openai_api_key. The bounded prefix keeps text matching
// linear while binding the whole key name instead of starting mid-key.
const KEY_PREFIX = String.raw`(?:[A-Za-z0-9]{1,32}[._-]){0,8}`
const CREDENTIAL_KEYS = String.raw`api[_-]?key|access[_-]?token|proxy[_-]?authorization|authorization|password|frame_id|image_ref`
const KEYS = String.raw`${KEY_PREFIX}(?:${CREDENTIAL_KEYS})`
const AUTH_KEYS = String.raw`${KEY_PREFIX}(?:proxy[_-]?authorization|authorization)`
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
const namedHead = new RegExp(
  String.raw`${BOUNDARY}(?<prefix>(?<open>\\?["']?)(?:${KEYS})(?<close>\\?["']?)\s*(?<sep>[:=])\s*)`,
  'gi',
)
const quotedAt = new RegExp(quoted(), 'y')
const quotedConsumeAt = new RegExp(quoted(true), 'y')
const unclosedAt = new RegExp(UNCLOSED, 'y')
const authSchemeAt = new RegExp(String.raw`${AUTH}\s+`, 'iy')
const bareAt = new RegExp(BARE, 'y')
const bearer = new RegExp(String.raw`${BOUNDARY}(?<scheme>Bearer\s+)(?<token>${BARE})`, 'gi')
// Only a URL with an explicit scheme carries credentials in front of its host.
// Everything up to the last `@` of the run belongs to them, as a URL parser sees it.
const userinfo =
  /(?<![A-Za-z0-9+.-])(?<scheme>[a-z][a-z0-9+.-]*:\/\/)[^\s/'"<>#?,;()]+@/gi

function lineEnd(text: string, from: number): number {
  let i = from
  while (i < text.length && text[i] !== '\r' && text[i] !== '\n') i++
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

function createQuoteTracker(text: string) {
  let cursor = 0
  let inDouble = false
  let inEscapedDouble = false
  return {
    advance(to: number) {
      while (cursor < to) {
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
          if (cursor + 1 < to && text[cursor + 1] === '"') {
            inEscapedDouble = !inEscapedDouble
            cursor += 2
          } else if (
            cursor + 3 < to &&
            text[cursor + 1] === '\\' &&
            text[cursor + 2] === '\\' &&
            (text[cursor + 3] === '"' || text[cursor + 3] === '\\')
          ) {
            cursor += 4
          } else if (cursor + 1 < to && text[cursor + 1] !== '\r' && text[cursor + 1] !== '\n') {
            cursor += 2
          } else {
            cursor++
          }
        } else {
          cursor++
        }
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
function scanQuotedEnd(text: string, from: number, quote: '"' | "'", escaped: boolean): number {
  let i = from
  if (!escaped) {
    while (i < text.length) {
      const ch = text[i]
      if (ch === '\r' || ch === '\n' || ch === quote) return i
      if (ch === '\\' && i + 1 < text.length && text[i + 1] !== '\r' && text[i + 1] !== '\n') i += 2
      else i++
    }
    return i
  }
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\r' || ch === '\n' || (quote === '"' && ch === '"')) return i
    if (ch === '\\') {
      if (text[i + 1] === quote) return i
      if (text[i + 1] === '\\' && text[i + 2] === '\\' && (text[i + 3] === quote || text[i + 3] === '\\')) i += 4
      else if (i + 1 < text.length && text[i + 1] !== '\r' && text[i + 1] !== '\n') i += 2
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
): { end: number; spent: number } {
  const stack: string[] = [text[from] === '{' ? '}' : ']']
  let i = from + 1
  let crossed = false
  let spent = 0
  const max = text.length
  while (i < max) {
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

function redactQuoted(prefix: string, value: string, unclosed: boolean): string {
  // The opening quote, with its backslash when the text is JSON-escaped.
  const open = value.slice(0, value.startsWith('\\') ? 2 : 1)
  // An unterminated value is closed again so the surrounding text stays well formed.
  return unclosed ? `${prefix}${open}[REDACTED]${open}` : `${prefix}${open}[REDACTED]`
}

function redactParameterized(text: string): string {
  digestHead.lastIndex = 0
  let out = ''
  let copied = 0
  const tracker = createQuoteTracker(text)
  for (let match = digestHead.exec(text); match; match = digestHead.exec(text)) {
    tracker.advance(match.index)
    if (!validBoundary(text, match.index, tracker.inEscapedDouble)) {
      digestHead.lastIndex = match.index + 1
      continue
    }
    const groups = match.groups!
    const prefix = groups.prefix ?? ''
    const open = groups.open ?? ''
    const close = groups.close ?? ''
    const enclosing = open && !close ? open : ''
    if (groups.quoted || groups.unclosed) {
      const value = groups.quoted ?? groups.unclosed!
      const valAt = match.index + prefix.length
      if ((enclosing && value.startsWith(enclosing)) || (!enclosing && isClosingStringQuote(text, valAt, tracker))) {
        digestHead.lastIndex = valAt
        continue
      }
      out += text.slice(copied, match.index) + redactQuoted(prefix, value, !!groups.unclosed)
      copied = digestHead.lastIndex
      continue
    }
    const scheme = groups.scheme ?? ''
    const valStart = digestHead.lastIndex
    let valEnd = -1
    if (enclosing) {
      const escaped = open.startsWith('\\')
      const quote = (escaped ? open[1] : open) as '"' | "'"
      const end = scanQuotedEnd(text, valStart, quote, escaped)
      if (quote === "'") valEnd = end
      else if (escaped) {
        if (text[end] === '\\' && text[end + 1] === '"' && isJsonValueBoundaryAfter(text, end + 2, true)) valEnd = end
      } else if (isClosedEnclosingDouble(text, valStart, end)) {
        valEnd = end
      }
      if (valEnd < 0) valEnd = lineEnd(text, valStart)
    } else {
      if (tracker.inEscapedDouble) {
        const end = scanQuotedEnd(text, valStart, '"', true)
        if (text[end] === '\\' && text[end + 1] === '"' && isJsonValueBoundaryAfter(text, end + 2, true)) valEnd = end
      }
      if (valEnd < 0 && tracker.inDouble) {
        const end = scanQuotedEnd(text, valStart, '"', false)
        if (text[end] === '"' && isJsonValueBoundaryAfter(text, end + 1, false)) valEnd = end
      }
      if (valEnd < 0) valEnd = lineEnd(text, valStart)
    }
    if (valEnd <= valStart) continue
    out += text.slice(copied, match.index) + `${prefix}${scheme}[REDACTED]`
    copied = digestHead.lastIndex = valEnd
  }
  return copied ? out + text.slice(copied) : text
}

function matchSticky(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at
  return pattern.exec(text)
}

function redactNamed(text: string): string {
  namedHead.lastIndex = 0
  let out = ''
  let copied = 0
  let multiLineBudget = Math.max(4096, text.length)
  const tracker = createQuoteTracker(text)
  for (let match = namedHead.exec(text); match; match = namedHead.exec(text)) {
    tracker.advance(match.index)
    if (!validBoundary(text, match.index, tracker.inEscapedDouble)) {
      namedHead.lastIndex = match.index + 1
      continue
    }
    const groups = match.groups!
    const prefix = groups.prefix ?? ''
    const open = groups.open ?? ''
    const close = groups.close ?? ''
    const sep = groups.sep ?? ''
    const valStart = namedHead.lastIndex
    const isJsonProp = sep === ':' && ((open === '"' && close === '"') || (open === '\\"' && close === '\\"'))
    const enclosing = open && !close ? open : ''

    if (enclosing && text.startsWith(enclosing, valStart)) continue
    if (!enclosing && isClosingStringQuote(text, valStart, tracker)) continue

    const q = matchSticky(quotedAt, text, valStart)
    if (q) {
      out += text.slice(copied, match.index) + redactQuoted(prefix, q[0], false)
      copied = namedHead.lastIndex = valStart + q[0].length
      continue
    }
    const u = matchSticky(unclosedAt, text, valStart)
    if (u) {
      out += text.slice(copied, match.index) + redactQuoted(prefix, u[0], true)
      copied = namedHead.lastIndex = valStart + u[0].length
      continue
    }
    if (text[valStart] === '{' || text[valStart] === '[') {
      // A key matched mid-name can still sit inside an escaped JSON string; its
      // closing quote is escaped even when the opening quote was not captured.
      const escaped = open === '\\"' || close === '\\"'
      const scanned = scanJsonContainer(text, valStart, escaped, multiLineBudget)
      multiLineBudget = Math.max(0, multiLineBudget - scanned.spent)
      const valEnd =
        scanned.end >= 0
          ? scanned.end
          : escaped
            ? scanQuotedEnd(text, valStart, '"', false)
            : lineEnd(text, valStart)
      const valueQuote = open === close ? open : !open ? close : ''
      out +=
        text.slice(copied, match.index) +
        (valueQuote ? `${prefix}${valueQuote}[REDACTED]${valueQuote}` : `${prefix}[REDACTED]`)
      copied = namedHead.lastIndex = valEnd
      continue
    }
    const schemeMatch = matchSticky(authSchemeAt, text, valStart)
    if (schemeMatch) {
      const afterStart = valStart + schemeMatch[0].length
      if (enclosing && text.startsWith(enclosing, afterStart)) continue
      if (!enclosing && isClosingStringQuote(text, afterStart, tracker)) continue
      const after =
        matchSticky(quotedConsumeAt, text, afterStart) ??
        matchSticky(unclosedAt, text, afterStart) ??
        matchSticky(bareAt, text, afterStart)
      if (after) {
        const replacement = isJsonProp
          ? `${prefix}${open}${schemeMatch[0]}[REDACTED]${open}`
          : `${prefix}${schemeMatch[0]}[REDACTED]`
        out += text.slice(copied, match.index) + replacement
        copied = namedHead.lastIndex = afterStart + after[0].length
        continue
      }
    }
    const b = matchSticky(bareAt, text, valStart)
    if (b) {
      const replacement = isJsonProp ? `${prefix}${open}[REDACTED]${open}` : `${prefix}[REDACTED]`
      out += text.slice(copied, match.index) + replacement
      copied = namedHead.lastIndex = valStart + b[0].length
    }
  }
  return copied ? out + text.slice(copied) : text
}

function redactBearer(text: string): string {
  bearer.lastIndex = 0
  let out = ''
  let copied = 0
  const tracker = createQuoteTracker(text)
  for (let match = bearer.exec(text); match; match = bearer.exec(text)) {
    tracker.advance(match.index)
    if (!validBoundary(text, match.index, tracker.inEscapedDouble)) {
      bearer.lastIndex = match.index + 1
      continue
    }
    out += text.slice(copied, match.index) + `${match.groups?.scheme ?? 'Bearer '}[REDACTED]`
    copied = bearer.lastIndex
  }
  return copied ? out + text.slice(copied) : text
}

function replaceGroups(
  pattern: RegExp,
  text: string,
  render: (groups: Record<string, string | undefined>) => string,
): string {
  return text.replace(pattern, (...args: unknown[]) => {
    const groups = args[args.length - 1] as Record<string, string | undefined>
    return render(groups)
  })
}

/** Redact credential-shaped values without touching ordinary words. */
export function redactCredentials(text: string): string {
  if (!text) return text
  let output = redactParameterized(text)
  output = redactNamed(output)
  output = redactBearer(output)
  return replaceGroups(userinfo, output, (groups) => `${groups.scheme}[REDACTED]@`)
}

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
/** Replace inline base64 data URLs, including ones with MIME parameters. */
export function redactMediaDataUrls(text: string): string {
  let out = ''
  let copied = 0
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
      out += text.slice(copied, start) + '[media omitted]'
      copied = from = payloadEnd
    } else if (firstQuoted >= 0) {
      dead ??= new Set()
      if (visited) for (const pos of visited) dead.add(pos)
      dead.add(end)
      from = firstQuoted + 1
    } else if (end > type) from = end
    // Only without parameters can a later `data:` be the tail of the media type.
    else from = Math.max(start + 5, end - 4)
  }
  return copied ? out + text.slice(copied) : text
}

const base64Body = /^[A-Za-z0-9+/]{64,}={0,2}$/
const jsonBinaryField = /("(?:base64|blob|dataUrl)"\s*:\s*")((?:[^"\\\r\n]|\\.)*)"/gi
// The same field inside an escaped JSON string (for example a nested payload
// stored as a string) carries a backslash run of length 2^L - 1 before its quotes.
const escapedJsonBinaryHead = /(\\+)"(?:base64|blob|dataUrl)(\\+)"\s*:\s*(\\+)"/gi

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

function redactJsonBinary(text: string): string {
  return text.replace(jsonBinaryField, (match, prefix: string, body: string) =>
    isJsonBinaryBody(body) ? `${prefix}[media omitted]"` : match,
  )
}

function redactEscapedJsonBinary(text: string): string {
  escapedJsonBinaryHead.lastIndex = 0
  let out = ''
  let copied = 0
  for (let match = escapedJsonBinaryHead.exec(text); match; match = escapedJsonBinaryHead.exec(text)) {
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
    if (!isJsonBinaryBody(text.slice(valStart, valEnd), k)) {
      escapedJsonBinaryHead.lastIndex = after
      continue
    }
    out += text.slice(copied, valStart) + '[media omitted]' + text.slice(valEnd, after)
    copied = escapedJsonBinaryHead.lastIndex = after
  }
  return copied ? out + text.slice(copied) : text
}

// Shared media cleanup for prompts, sidecar records and audit originals: base64
// data URLs plus long encoded JSON binary fields. Structured screenshots use
// separate raw base64 fields and are not matched here.
export function redactMedia(text: string): string {
  return redactEscapedJsonBinary(redactJsonBinary(redactMediaDataUrls(text)))
}
