import type { Selection, Provider } from '../core/types.ts'
import type { Audit, State, VerdictCounts } from '../core/state-ledger.ts'
export const actions = ['state', 'select', 'import', 'test', 'save', 'delete', 'history', 'original'] as const
export type Action = (typeof actions)[number]
export type View = {
  publicKey?: JsonWebKey
  selection: Selection
  providers: (Provider & { hasKey: boolean })[]
  history: (Audit & { seq: number })[]
  eligibility?: 'ready' | 'off' | 'missing_model' | 'missing_key' | 'same_model' | 'unsupported_effort'
  totals?: {
    entries?: number
    calls: number
    duration: number
    input: number
    output: number
    cached: number
    reported: number
    verdicts?: VerdictCounts
  }
  latestAdvice?: string
  original?: string
  busy: boolean
  source?: string
  finalNotice?: string
  reviewHalt?: State['reviewHalt']
  reviewCooldownUntil?: number
  steps: number
  message?: string
}
export type Call = (action: Action, args?: Record<string, unknown>) => Promise<View>
