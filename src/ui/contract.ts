import type { Selection, Provider } from '../core/types.ts'
import type { Audit } from '../core/state-ledger.ts'
export const actions = ['state', 'select', 'import', 'test', 'save', 'history'] as const
export type Action = (typeof actions)[number]
export type View = {
  publicKey?: JsonWebKey
  selection: Selection
  providers: (Provider & { hasKey: boolean })[]
  history: (Audit & { seq: number })[]
  busy: boolean
  source?: string
  steps: number
  message?: string
}
export type Call = (action: Action, args?: Record<string, unknown>) => Promise<View>
