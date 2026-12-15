// Shared credential and media redaction. This module must stay a zero-dependency
// leaf so both configuration and transcript projection can import it without
// adding cycles.

const KEYS = String.raw`api[_-]?key|access[_-]?token|proxy[_-]?authorization|authorization|password|frame_id`
// Only a listed name is a scheme: Bearer and the like carry one token after
// them, a parameterized scheme carries the rest of its line. Any other word
// after an Authorization key may be the credential itself, so just that word
// is redacted, exactly as far as the line's own delimiters go. The lists cannot
// be inferred from the shape of the text: the same characters are a quoted
// credential in a header and the end of a JSON string inside a log line.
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
// One bare value: everything up to the next whitespace or delimiter.
const BARE = String.raw`[^\s,"'\`}]+`

const digest = new RegExp(
  String.raw`(?<![A-Za-z0-9])(?<prefix>\\?["']?(?:proxy[_-]?authorization|authorization)\\?["']?\s*[:=]\s*)(?:(?<quoted>${quoted()})|(?<unclosed>${UNCLOSED})|(?<scheme>${PARAMETERIZED}\s+)[^\r\n]+)`,
  'gi',
)
const named = new RegExp(
  String.raw`(?<![A-Za-z0-9])(?<prefix>\\?["']?(?:${KEYS})\\?["']?\s*[:=]\s*)(?:(?<quoted>${quoted()})|(?<unclosed>${UNCLOSED})|(?<scheme>${AUTH}\s+)(?<after>${quoted(true)}|${UNCLOSED}|${BARE})|(?<token>${BARE}))`,
  'gi',
)
const bearer = new RegExp(String.raw`(?<![A-Za-z0-9])(?<scheme>Bearer\s+)(?<token>${BARE})`, 'gi')
// Only a URL with an explicit scheme carries credentials in front of its host.
// Everything up to the last `@` of the run belongs to them, as a URL parser sees it.
const userinfo =
  /(?<![A-Za-z0-9+.-])(?<scheme>[a-z][a-z0-9+.-]*:\/\/)[^\s/'"<>#?,;()]+@/gi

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

function redacted(groups: Record<string, string | undefined>): string {
  const prefix = groups.prefix ?? ''
  if (groups.quoted || groups.unclosed) {
    // The opening quote, with its backslash when the text is JSON-escaped.
    const value = groups.quoted ?? groups.unclosed!
    const open = value.slice(0, value.startsWith('\\') ? 2 : 1)
    // An unterminated value is closed again so the surrounding text stays well formed.
    return groups.unclosed ? `${prefix}${open}[REDACTED]${open}` : `${prefix}${open}[REDACTED]`
  }
  return `${prefix}${groups.scheme ?? ''}[REDACTED]`
}

/** Redact credential-shaped values without touching ordinary words. */
export function redactCredentials(text: string): string {
  if (!text) return text
  let output = replaceGroups(digest, text, redacted)
  output = replaceGroups(named, output, redacted)
  output = replaceGroups(bearer, output, (groups) => `${groups.scheme ?? 'Bearer '}[REDACTED]`)
  return replaceGroups(userinfo, output, (groups) => `${groups.scheme}[REDACTED]@`)
}

const dataUrlStart = /data:/gi
const dataUrlType = /[\w.+/-]+/y
const dataUrlParam = /;[\w.+-]+=[^;\s,"'<>)]+/y
const dataUrlBase64 = /;base64,/iy
const dataUrlPayload = /[^\s"'<>)]*/y

// Run a sticky pattern at one offset; -1 when it does not match there.
function reach(pattern: RegExp, text: string, at: number): number {
  pattern.lastIndex = at
  const match = text.match(pattern)
  return match ? at + match[0].length : -1
}

// One forward scan. A `data:` inside the parameters of a chain that stops short
// of `;base64,` fails the same way, so the scan resumes where that chain ended
// instead of retrying the whole suffix at every nested start.
/** Replace inline base64 data URLs, including ones with MIME parameters. */
export function redactMediaDataUrls(text: string): string {
  let out = ''
  let copied = 0
  let from = 0
  for (;;) {
    dataUrlStart.lastIndex = from
    if (!dataUrlStart.test(text)) break
    const start = dataUrlStart.lastIndex - 5
    const type = reach(dataUrlType, text, start + 5)
    if (type < 0) {
      from = start + 5
      continue
    }
    let end = type
    for (let at = reach(dataUrlParam, text, end); at >= 0; at = reach(dataUrlParam, text, end)) end = at
    if (reach(dataUrlBase64, text, end) >= 0) {
      out += text.slice(copied, start) + '[media omitted]'
      copied = from = reach(dataUrlPayload, text, end + 8)
    } else if (end > type) from = end
    // Only without parameters can a later `data:` be the tail of the media type.
    else from = Math.max(start + 1, end - 4)
  }
  return copied ? out + text.slice(copied) : text
}
