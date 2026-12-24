// Explicit placeholder API key patterns that must not be stored or treated as
// usable credentials. Never reject by length alone: local gateways commonly
// accept short literal keys such as "local", "test", or "none".
const PLACEHOLDER_KEY_PATTERNS = [
  /^replace$/i,
  /(?:^|[-_\s<\[({])replace[-_\s]{0,2}(?:me|this|with)(?:$|[-_\s>\]})])/i,
  /^(?:(?:sk|pk|ak|api|key)[-_])?your[-_\s]{1,4}(?:[a-z0-9]{1,24}[-_\s]{1,4})?(?:api[-_\s]{1,4})?(?:key|token|secret|password|credential)(?:[-_\s]{1,4}here)?$/i,
  /(?:^|[-_\s<\[({])your(?:api)?(?:key|token|secret)(?:$|[-_\s>\]})])/i,
  /(?:^|[-_\s<\[({])change[-_\s]{0,2}me(?:$|[-_\s>\]})])/i,
  /(?:^|[-_\s<\[({])(?:insert|put|enter|add|paste)[-_\s]{1,4}(?:your[-_\s]{1,4})?(?:api[-_\s]{0,4})?(?:key|token|secret)(?:$|[-_\s>\]})])/i,
  /(?:^|[-_\s<\[({])(?:api[-_\s]{1,4})?(?:key|token|secret)[-_\s]{1,4}here(?:$|[-_\s>\]})])/i,
  /(?:^|[-_\s<\[({])placeholder(?:$|[-_\s>\]})])/i,
  /^(?:sk-)?\.{3,}$/i,
  /^<[^<>]{1,64}>$/,
  /^\[[^\[\]]{1,64}\]$/,
  /^[*•]{3,}$/,
  /^(?:sk-|pk-|ak-|key-)?x{6,}$/i,
  /^(?:todo|fixme|tbd)$/i,
]

export function isPlaceholderKey(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed) return false
  return PLACEHOLDER_KEY_PATTERNS.some((pattern) => pattern.test(trimmed))
}
