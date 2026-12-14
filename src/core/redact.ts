// Shared credential and media redaction. This module must stay a zero-dependency
// leaf so both configuration and transcript projection can import it without
// adding cycles.

const KEYS = String.raw`api[_-]?key|access[_-]?token|proxy[_-]?authorization|authorization|password|frame_id`
const AUTH = String.raw`(?:Bearer|Basic|Digest|Token)`
const QUOTED = String.raw`"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'`
const UNCLOSED = String.raw`"[^"\r\n]+|'[^'\r\n]+`

const digest = new RegExp(
  String.raw`(?<![A-Za-z0-9])(?<prefix>["']?(?:proxy[_-]?authorization|authorization)["']?\s*[:=]\s*)(?<value>(?<quoted>${QUOTED})|(?<unclosed>${UNCLOSED})|(?<scheme>Digest\s+)[^\r\n]+)`,
  'gi',
)
const named = new RegExp(
  String.raw`(?<![A-Za-z0-9])(?<prefix>["']?(?:${KEYS})["']?\s*[:=]\s*)(?<value>(?<quoted>${QUOTED})|(?<unclosed>${UNCLOSED})|(?<scheme>${AUTH}\s+)(?<after>${QUOTED}|${UNCLOSED}|[^\s,"'\`}]+)|(?<token>[^\s,"'\`}]+))`,
  'gi',
)
const bearer = /(?<![A-Za-z0-9])(?<scheme>Bearer\s+)(?<token>[^\s,"'`}]+)/gi
const dataUrl =
  /data:[\w.+/-]+(?:;[\w.+-]+=[^;\s,"'<>)]+)*;base64,[^\s"'<>)]*/gi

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

function quoteOf(value: string): string {
  return value.startsWith('"') ? '"' : "'"
}

/** Redact credential-shaped values without touching ordinary words. */
export function redactCredentials(text: string): string {
  if (!text) return text
  let output = replaceGroups(digest, text, (groups) => {
    const prefix = groups.prefix ?? ''
    if (groups.quoted || groups.unclosed) {
      const quote = quoteOf(groups.quoted ?? groups.unclosed ?? '')
      return `${prefix}${quote}[REDACTED]${quote}`
    }
    return `${prefix}${groups.scheme ?? ''}[REDACTED]`
  })
  output = replaceGroups(named, output, (groups) => {
    const prefix = groups.prefix ?? ''
    if (groups.quoted || groups.unclosed) {
      const quote = quoteOf(groups.quoted ?? groups.unclosed ?? '')
      return `${prefix}${quote}[REDACTED]${quote}`
    }
    if (groups.scheme) return `${prefix}${groups.scheme}[REDACTED]`
    return `${prefix}[REDACTED]`
  })
  return replaceGroups(bearer, output, (groups) => `${groups.scheme ?? 'Bearer '}[REDACTED]`)
}

/** Replace inline base64 data URLs, including ones with MIME parameters. */
export function redactMediaDataUrls(text: string): string {
  return text.replace(dataUrl, '[media omitted]')
}
