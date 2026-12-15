// Shared credential and media redaction. This module must stay a zero-dependency
// leaf so both configuration and transcript projection can import it without
// adding cycles.

const KEYS = String.raw`api[_-]?key|access[_-]?token|proxy[_-]?authorization|authorization|password|frame_id`
// Only a listed name is a scheme: Bearer and the like carry one token after
// them, a parameterized scheme carries the rest of its line or enclosing
// quoted string. Any other word after an Authorization key may be the
// credential itself, so just that word is redacted, exactly as far as the
// line's own delimiters go.
const TOKEN_SCHEMES = String.raw`(?:Bearer|Basic|Token|Api[_-]?Key|Negotiate|NTLM|SharedKey|DPoP)`
const PARAMETERIZED = String.raw`(?:Digest|OAuth|Hawk|AWS4-HMAC-SHA256)`
const AUTH = String.raw`(?:${TOKEN_SCHEMES}|${PARAMETERIZED})`
// Inside a JSON string or source code a quote is still escaped (\" or \'). One
// level is recognized: the backslash stays with its quote, and the closing quote
// of a complete value is left in place. There the next escaped quote ends the
// value again; in plain text an escaped quote belongs to the value.
function quoted(consume = false) {
  const close = (quote: string) => (consume ? quote : `(?=${quote})`)
  const escaped = String.raw`\\"`
  const escapedSingle = String.raw`\\'`
  return String.raw`(?:"(?:[^"\\\r\n]|\\.)*${close('"')}|'(?:[^'\\\r\n]|\\.)*${close("'")})|(?:\\(?:"(?:[^"\\\r\n]|\\[^"\r\n])*${close(escaped)}|'(?:[^'\\\r\n]|\\[^'\r\n])*${close(escapedSingle)}))`
}
// Only a complete escaped value is recognized. An escaped quote that nothing
// closes may belong to the text of another value, so it is never taken for the
// start of one.
const UNCLOSED = String.raw`"[^"\r\n]+|'[^'\r\n]+`
// One bare value: everything up to the next whitespace, delimiter, or an
// escaped closing quote (\" or \') at the end of a JSON-escaped string.
const BARE = String.raw`(?:[^\s,"'\`}\\]|\\\\|\\(?![\"'\\]))+`

const digestHead = new RegExp(
  String.raw`(?<![A-Za-z0-9])(?<prefix>(?<open>\\?["']?)(?:proxy[_-]?authorization|authorization)(?<close>\\?["']?)\s*[:=]\s*)(?:(?<quoted>${quoted()})|(?<unclosed>${UNCLOSED})|(?<scheme>${PARAMETERIZED}\s+))`,
  'gi',
)
const namedHead = new RegExp(
  String.raw`(?<![A-Za-z0-9])(?<prefix>(?<open>\\?["']?)(?:${KEYS})(?<close>\\?["']?)\s*(?<sep>[:=])\s*)`,
  'gi',
)
const quotedAt = new RegExp(quoted(), 'y')
const quotedConsumeAt = new RegExp(quoted(true), 'y')
const unclosedAt = new RegExp(UNCLOSED, 'y')
const authSchemeAt = new RegExp(String.raw`${AUTH}\s+`, 'iy')
const bareAt = new RegExp(BARE, 'y')
const bearer = new RegExp(String.raw`(?<![A-Za-z0-9])(?<scheme>Bearer\s+)(?<token>${BARE})`, 'gi')
// Only a URL with an explicit scheme carries credentials in front of its host.
// Everything up to the last `@` of the run belongs to them, as a URL parser sees it.
const userinfo =
  /(?<![A-Za-z0-9+.-])(?<scheme>[a-z][a-z0-9+.-]*:\/\/)[^\s/'"<>#?,;()]+@/gi

function lineEnd(text: string, from: number): number {
  let i = from
  while (i < text.length && text[i] !== '\r' && text[i] !== '\n') i++
  return i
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

function isJsonBoundaryAfter(text: string, afterQuote: number): boolean {
  let j = afterQuote
  while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j++
  if (j >= text.length) return true
  const ch = text[j]
  return ch === ',' || ch === '}' || ch === ']' || ch === ':' || ch === '\r' || ch === '\n'
}

function scanJsonContainer(
  text: string,
  from: number,
  escaped: boolean,
  multiLineBudget: number,
): { end: number; spent: number } {
  const stack: string[] = [text[from] === '{' ? '}' : ']']
  const firstLine = lineEnd(text, from)
  const limit = multiLineBudget > 0 ? text.length : firstLine
  let i = from + 1
  while (i < limit) {
    const ch = text[i]
    if (!escaped) {
      if (ch === '"') {
        i++
        while (i < limit) {
          const inner = text[i]
          if (inner === '"') {
            i++
            break
          }
          if (inner === '\r' || inner === '\n') return { end: -1, spent: Math.max(0, i - firstLine) }
          if (inner === '\\') i += 2
          else i++
        }
        continue
      }
    } else {
      if (ch === '\r' || ch === '\n' || ch === '"') return { end: -1, spent: Math.max(0, i - firstLine) }
      if (ch === '\\' && text[i + 1] === '"') {
        i = scanQuotedEnd(text, i + 2, '"', true)
        if (text[i] === '\\' && text[i + 1] === '"') {
          i += 2
          continue
        }
        return { end: -1, spent: Math.max(0, i - firstLine) }
      }
    }
    if (ch === '{') stack.push('}')
    else if (ch === '[') stack.push(']')
    else if (ch === '}' || ch === ']') {
      if (stack[stack.length - 1] !== ch) return { end: -1, spent: Math.max(0, i - firstLine) }
      stack.pop()
      i++
      if (stack.length === 0) return { end: i, spent: 0 }
      continue
    }
    i++
  }
  return { end: -1, spent: Math.max(0, i - firstLine) }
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
  let quoteCursor = 0
  let inDouble = false
  let inEscapedDouble = false
  const advanceQuotes = (to: number) => {
    while (quoteCursor < to) {
      const ch = text[quoteCursor]
      if (ch === '\r' || ch === '\n') {
        inDouble = false
        inEscapedDouble = false
        quoteCursor++
      } else if (ch === '"') {
        inDouble = !inDouble
        if (!inDouble) inEscapedDouble = false
        quoteCursor++
      } else if (inDouble && ch === '\\') {
        if (text[quoteCursor + 1] === '"') {
          inEscapedDouble = !inEscapedDouble
          quoteCursor += 2
        } else if (
          text[quoteCursor + 1] === '\\' &&
          text[quoteCursor + 2] === '\\' &&
          (text[quoteCursor + 3] === '"' || text[quoteCursor + 3] === '\\')
        ) {
          quoteCursor += 4
        } else if (quoteCursor + 1 < to && text[quoteCursor + 1] !== '\r' && text[quoteCursor + 1] !== '\n') {
          quoteCursor += 2
        } else {
          quoteCursor++
        }
      } else {
        quoteCursor++
      }
    }
  }
  for (let match = digestHead.exec(text); match; match = digestHead.exec(text)) {
    const groups = match.groups!
    const prefix = groups.prefix ?? ''
    const open = groups.open ?? ''
    const close = groups.close ?? ''
    const enclosing = open && !close ? open : ''
    if (groups.quoted || groups.unclosed) {
      const value = groups.quoted ?? groups.unclosed!
      if (enclosing && value.startsWith(enclosing)) {
        digestHead.lastIndex = match.index + prefix.length
        continue
      }
      out += text.slice(copied, match.index) + redactQuoted(prefix, value, !!groups.unclosed)
      copied = digestHead.lastIndex
      continue
    }
    const scheme = groups.scheme ?? ''
    const valStart = digestHead.lastIndex
    let valEnd: number
    if (enclosing) {
      const escaped = open.startsWith('\\')
      const quote = (escaped ? open[1] : open) as '"' | "'"
      valEnd = scanQuotedEnd(text, valStart, quote, escaped)
    } else {
      advanceQuotes(match.index)
      valEnd = -1
      if (inEscapedDouble) {
        const end = scanQuotedEnd(text, valStart, '"', true)
        if (text[end] === '\\' && text[end + 1] === '"' && isJsonBoundaryAfter(text, end + 2)) valEnd = end
      }
      if (valEnd < 0 && inDouble) {
        const end = scanQuotedEnd(text, valStart, '"', false)
        if (text[end] === '"' && isJsonBoundaryAfter(text, end + 1)) valEnd = end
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
  for (let match = namedHead.exec(text); match; match = namedHead.exec(text)) {
    const groups = match.groups!
    const prefix = groups.prefix ?? ''
    const open = groups.open ?? ''
    const close = groups.close ?? ''
    const sep = groups.sep ?? ''
    const valStart = namedHead.lastIndex
    const isJsonProp = sep === ':' && ((open === '"' && close === '"') || (open === '\\"' && close === '\\"'))
    const enclosing = open && !close ? open : ''

    if (enclosing && text.startsWith(enclosing, valStart)) continue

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
    if (isJsonProp && (text[valStart] === '{' || text[valStart] === '[')) {
      const escaped = open === '\\"'
      const scanned = scanJsonContainer(text, valStart, escaped, multiLineBudget)
      multiLineBudget = Math.max(0, multiLineBudget - scanned.spent)
      const valEnd =
        scanned.end >= 0
          ? scanned.end
          : escaped
            ? scanQuotedEnd(text, valStart, '"', false)
            : lineEnd(text, valStart)
      out += text.slice(copied, match.index) + `${prefix}${open}[REDACTED]${open}`
      copied = namedHead.lastIndex = valEnd
      continue
    }
    const schemeMatch = matchSticky(authSchemeAt, text, valStart)
    if (schemeMatch) {
      const afterStart = valStart + schemeMatch[0].length
      if (enclosing && text.startsWith(enclosing, afterStart)) continue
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
  output = replaceGroups(bearer, output, (groups) => `${groups.scheme ?? 'Bearer '}[REDACTED]`)
  return replaceGroups(userinfo, output, (groups) => `${groups.scheme}[REDACTED]@`)
}

const dataUrlStart = /data:/gi
const dataUrlType = /[\w.+/-]+/y
const dataUrlParam =
  /;[\w.+-]+=(?:"(?:[^"\\\r\n,]|\\[^,\r\n])*"|\\"(?:[^"\\\r\n,]|\\[^"\r\n,])*\\"|[^;\s,"'<>)]+)/y
const dataUrlBase64 = /;base64,/iy
const dataUrlPayload = /[^\s"'<>)]*/y

// Run a sticky pattern at one offset; -1 when it does not match there.
function reach(pattern: RegExp, text: string, at: number): number {
  pattern.lastIndex = at
  const match = text.match(pattern)
  return match ? at + match[0].length : -1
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
    if (!dead?.has(end) && reach(dataUrlBase64, text, end) >= 0) {
      out += text.slice(copied, start) + '[media omitted]'
      copied = from = reach(dataUrlPayload, text, end + 8)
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
