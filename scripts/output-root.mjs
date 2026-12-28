import { resolve } from 'node:path'

// Both build scripts write under this root: `dist/` in the checkout, or a private
// directory when a test sets ZCODE_ADVISOR_DIST. It is absolute, so that joining
// another root in front of it can never nest one inside the other.
export const out = resolve(process.env.ZCODE_ADVISOR_DIST || 'dist')
