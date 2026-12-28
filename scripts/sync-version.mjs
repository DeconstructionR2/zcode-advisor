// npm runs this as the `version` lifecycle script: after package.json and the
// lockfile are bumped, before the release commit is made. package.json is the
// only place the version is written by hand; the two checkout manifests follow it.
// npm's commit takes in package.json and the lockfile only, so the manifests are
// staged here as well; otherwise the tagged commit would ship them a version behind.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { versionOf, withVersion } from './manifest-version.mjs'

const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
const moved = []
for (const file of ['.zcode-plugin/plugin.json', 'marketplace.json']) {
  const text = readFileSync(file, 'utf8')
  if (versionOf(text) === version) continue
  writeFileSync(file, withVersion(text, version))
  moved.push(file)
}
// Outside a git checkout npm makes no commit either, so there is nothing to stage for.
const inside = () => {
  try {
    execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}
if (moved.length && inside()) execFileSync('git', ['add', '--', ...moved], { stdio: 'inherit' })
