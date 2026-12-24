// Shared failure taxonomy and sliding-window health evaluation for automatic
// reviews (proactive / final). Zero Node dependencies so UI bundles may import
// the types and helpers directly.

export const HEALTH_WINDOW_SIZE = 10
export const HEALTH_WINDOW_MIN_FAILURES = 6
export const HEALTH_WINDOW_MIN_RATE = 0.5
export const HEALTH_STREAK_THRESHOLD = 3
export const ALERT_THROTTLE_HOURS = [1, 3, 6, 24] as const

// Outcomes representing unexecuted, locally interrupted, or control-skipped
// reviews. Excluded from both numerator and denominator of review health.
export const NON_PROVIDER_OUTCOMES = [
  'final_capped',
  'review_cooldown',
  'review_halted',
  'steered',
  'cancelled',
  'superseded',
  'busy',
  'consult_limit',
] as const

export const FAILURE_OUTCOMES = [
  'timed_out',
  'rate_limited',
  'provider_error',
  'model_unavailable',
  'context_overflow',
  'empty_response',
  'withheld',
  'non_english',
] as const

export type FailureOutcome = (typeof FAILURE_OUTCOMES)[number]
export type FailureCategory =
  | 'rate_limited'
  | 'timed_out'
  | 'unavailable'
  | 'context_overflow'
  | 'output_quality'
  | 'provider_error'

export type ReviewHealthAlert = {
  reason: 'streak' | 'rate'
  category: FailureCategory
  summary: string
  action: string
  enSummary: string
  enAction: string
}

export type ReviewHealth = {
  window: number
  failed: number
  streak: number
  categories: Partial<Record<FailureCategory, number>>
  alert?: ReviewHealthAlert
}

const FAILURE_SET = new Set<string>(FAILURE_OUTCOMES)
const NON_PROVIDER_SET = new Set<string>(NON_PROVIDER_OUTCOMES)

export function isFailureOutcome(outcome: string): outcome is FailureOutcome {
  return FAILURE_SET.has(outcome)
}

export function isNonProviderOutcome(outcome: string): boolean {
  return NON_PROVIDER_SET.has(outcome)
}

export function categorizeFailure(outcome: FailureOutcome): FailureCategory {
  switch (outcome) {
    case 'rate_limited':
      return 'rate_limited'
    case 'timed_out':
      return 'timed_out'
    case 'model_unavailable':
      return 'unavailable'
    case 'context_overflow':
      return 'context_overflow'
    case 'empty_response':
    case 'non_english':
    case 'withheld':
      return 'output_quality'
    case 'provider_error':
      return 'provider_error'
  }
}

const CATEGORY_GUIDANCE: Record<
  FailureCategory,
  { zhLabel: string; zhAction: string; enLabel: string; enAction: string }
> = {
  rate_limited: {
    zhLabel: '限流',
    zhAction: '请检查供应商配额或调大巡检步数间隔。',
    enLabel: 'rate limiting',
    enAction: 'Check provider rate limits/quota or increase the review step interval in the Advisor panel.',
  },
  timed_out: {
    zhLabel: '超时',
    zhAction: '请调大请求超时或更换响应更快的顾问模型。',
    enLabel: 'timeouts',
    enAction: 'Increase the request timeout or switch to a faster advisor model in the Advisor panel.',
  },
  unavailable: {
    zhLabel: '模型或鉴权不可用',
    zhAction: '请检查供应商凭据、权限、服务地址和模型名称。',
    enLabel: 'model or auth errors',
    enAction: 'Check provider credentials, permissions, endpoint URL, and model name in the Advisor panel.',
  },
  context_overflow: {
    zhLabel: '超出上下文窗口',
    zhAction: '请精简上下文或换用更大窗口的顾问模型。',
    enLabel: 'context overflow',
    enAction: 'Reduce conversation context size or switch to an advisor model with a larger context window.',
  },
  output_quality: {
    zhLabel: '空正文/拒答/非英文输出',
    zhAction: '建议调低推理强度或更换顾问模型。',
    enLabel: 'empty, withheld, or non-English responses',
    enAction: 'Consider lowering reasoning effort or switching advisor models in the Advisor panel.',
  },
  provider_error: {
    zhLabel: '供应商错误',
    zhAction: '请检查供应商服务状态与接口协议配置。',
    enLabel: 'provider errors',
    enAction: 'Check provider service health and protocol configuration in the Advisor panel.',
  },
}

// Evaluates recent automatic review outcomes ordered newest-first (already
// filtered to real executed attempts excluding NON_PROVIDER_OUTCOMES).
export function evaluateReviewHealth(outcomes: readonly string[]): ReviewHealth {
  const recent = outcomes.slice(0, HEALTH_WINDOW_SIZE)
  const window = recent.length
  let streak = 0
  for (const outcome of recent) {
    if (isFailureOutcome(outcome)) streak++
    else break
  }
  const categories: Partial<Record<FailureCategory, number>> = {}
  const order: FailureCategory[] = []
  let failed = 0
  for (const outcome of recent) {
    if (!isFailureOutcome(outcome)) continue
    failed++
    const cat = categorizeFailure(outcome)
    if (categories[cat] === undefined) order.push(cat)
    categories[cat] = (categories[cat] ?? 0) + 1
  }

  const streakHit = streak >= HEALTH_STREAK_THRESHOLD
  const rateHit =
    window > 0 && failed >= HEALTH_WINDOW_MIN_FAILURES && failed / window >= HEALTH_WINDOW_MIN_RATE

  let alert: ReviewHealthAlert | undefined
  if ((streakHit || rateHit) && order.length > 0) {
    let dominant = order[0]!
    for (const cat of order) {
      if ((categories[cat] ?? 0) > (categories[dominant] ?? 0)) dominant = cat
    }
    const guide = CATEGORY_GUIDANCE[dominant]
    const reason = streakHit ? 'streak' : 'rate'
    const summary =
      reason === 'streak'
        ? `连续 ${streak} 次失败，主因：${guide.zhLabel}`
        : `近 ${window} 次失败 ${failed} 次，主因：${guide.zhLabel}`
    const enSummary =
      reason === 'streak'
        ? `${streak} consecutive automatic review failures, mainly ${guide.enLabel}`
        : `${failed} of the last ${window} automatic reviews failed, mainly ${guide.enLabel}`
    alert = {
      reason,
      category: dominant,
      summary,
      action: guide.zhAction,
      enSummary,
      enAction: guide.enAction,
    }
  }

  return { window, failed, streak, categories, ...(alert && { alert }) }
}
