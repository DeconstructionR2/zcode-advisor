// Opt-in diagnostics. Nothing is written unless ZCODE_ADVISOR_DEBUG is exactly
// "1", and then only to stderr: stdout carries the MCP and hook protocols.
// A line holds identifiers only. A message, stack or stringified value can hold
// a key, a prompt, a host path or a URL, so none of them is ever read.
const ident = /^[A-Za-z][A-Za-z0-9_]*$/
const tagged = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_-]*)?$/
const word = (value: unknown, max: number) =>
  typeof value === 'string' && value.length <= max && ident.test(value) ? value : undefined
const code = (value: unknown) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 2 ** 31
    ? String(value)
    : word(value, 48)
const tag = (value: string) => (value.length <= 48 && tagged.test(value) ? value : 'invalid')

export function debug(scope: string, event: string, err?: unknown): void {
  if (process.env.ZCODE_ADVISOR_DEBUG !== '1') return
  try {
    // Both are literals at every call site. They are still checked, so that a
    // composed name can never become the one place a dynamic value escapes.
    const parts = ['[zcode-advisor]', new Date().toISOString(), tag(scope), tag(event)]
    if (err && typeof err === 'object') {
      const { name, code: errno, errcode } = err as Record<string, unknown>
      const kind = word(name, 32)
      const value = code(errno)
      const extended = code(errcode)
      if (kind) parts.push(kind)
      if (value) parts.push(value)
      if (extended) parts.push(`errcode=${extended}`)
    }
    process.stderr.write(parts.join(' ') + '\n')
  } catch {
    /* A diagnostic must never throw into the code it describes. */
  }
}
