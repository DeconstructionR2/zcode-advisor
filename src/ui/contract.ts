import type { Selection, Provider } from '../core/types.ts'
import type { ReviewHealth } from '../core/failure-health.ts'
import type { Audit, CooldownReason, State, VerdictCounts } from '../core/state-ledger.ts'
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
    tests?: number
    duration: number
    input: number
    output: number
    cached: number
    reported: number
    verdicts?: VerdictCounts
  }
  latestAdvice?: string
  original?: string
  // Issued with advisor_state so the panel can poll a session-bound read resource.
  snapshot?: string
  busy: boolean
  source?: string
  finalNotice?: string
  reviewHalt?: State['reviewHalt']
  reviewCooldownUntil?: number
  reviewCooldownReason?: CooldownReason
  reviewHealth?: ReviewHealth
  steps: number
  message?: string
}
export type Call = (action: Action, args?: Record<string, unknown>) => Promise<View>
