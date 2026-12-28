import { join, resolve } from 'node:path'
import { out } from '../scripts/output-root.mjs'

// Wherever the build put its output: `dist/` in the checkout, or the private root
// that ZCODE_ADVISOR_DIST selects for both the build and every test that reads it.
export const dist = resolve(out)
export const market = join(dist, 'marketplace')
export const built = (...parts: string[]) => join(dist, ...parts)
