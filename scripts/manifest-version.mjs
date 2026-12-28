// package.json is the only place the version is written by hand. Both manifests
// carry it as well: the checkout copies follow `npm version`, the staged copies
// are stamped by the build. Only the value is replaced, so the hand formatting of
// a file survives a bump.
const value = (version) =>
  new RegExp(`("version"\\s*:\\s*)"${version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`, 'g')

export function versionOf(text) {
  const manifest = JSON.parse(text)
  return manifest.plugins ? manifest.plugins[0].version : manifest.version
}

export function withVersion(text, version) {
  const old = versionOf(text)
  if (old === version) return text
  const hits = text.match(value(old))?.length ?? 0
  // More than one place carries the old version: a person has to decide which one moves.
  if (hits !== 1) throw Error(`version ${old} appears in ${hits} places, expected 1`)
  return text.replace(value(old), `$1"${version}"`)
}
