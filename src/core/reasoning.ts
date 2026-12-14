import type { Effort, Model, Protocol, Provider } from './types.ts'

type Capabilities = { kind: 'none' | 'default' | 'switch' | 'tiers'; levels: Effort[] }
const budgets = { low: 1024, medium: 4096, high: 8192, xhigh: 16384, max: 24576 }

// Keep the UI, same-model check and wire payload on the same protocol mapping.
function reasoningMode(protocol: Protocol, model: Model) {
  if (model.mapping === 'none') return 'none'
  if (model.mapping === 'switch') return protocol === 'responses' || protocol === 'gemini' ? 'none' : 'switch'
  if (protocol === 'responses') return 'effort'
  const thinking = (model.mapping ?? (protocol === 'kimi' ? 'thinking' : 'effort')) === 'thinking'
  if (protocol === 'gemini') return thinking || /gemini-2\./i.test(model.id) ? 'budget' : 'level'
  if (thinking) return protocol === 'anthropic' ? 'budget' : 'switch'
  return 'effort'
}

function geminiLevel(effort: string) {
  return effort === 'xhigh' || effort === 'max' ? 'HIGH' : effort.toUpperCase()
}

function allowed(mode: ReturnType<typeof reasoningMode>, model: Model, effort: Effort) {
  return mode !== 'none' && Object.hasOwn(budgets, effort) && model.efforts.includes(effort)
}

export function supportsEffort(protocol: Protocol, model: Model, effort?: Effort): boolean {
  return effort === undefined || allowed(reasoningMode(protocol, model), model, effort)
}

export function capabilities(protocol: Protocol, model: Model): Capabilities {
  const mode = reasoningMode(protocol, model)
  if (mode === 'none') return { kind: 'none', levels: [] }
  const levels = [...new Set(model.efforts.filter((level) => Object.hasOwn(budgets, level)))]
  if (!levels.length) return { kind: 'default', levels: [] }
  if (mode === 'switch') return { kind: 'switch', levels: [levels[0]] }
  if (mode === 'level') {
    // Prefer high, but never offer a value absent from the saved catalog.
    const high = levels.includes('high') ? 'high' : levels.find((level) => geminiLevel(level) === 'HIGH')
    return { kind: 'tiers', levels: levels.filter((level) => geminiLevel(level) !== 'HIGH' || level === high) }
  }
  return { kind: 'tiers', levels }
}

// Older selections can refer to any configured alias of the same wire option.
export function distinctEffort(protocol: Protocol, model: Model, effort?: Effort, main?: string): boolean {
  const mode = reasoningMode(protocol, model)
  if (!effort || !allowed(mode, model, effort) || mode === 'switch') return false
  const current = main?.trim().toLowerCase()
  if (!current || !Object.hasOwn(budgets, current)) return ['high', 'xhigh', 'max'].includes(effort)
  return mode === 'level' ? geminiLevel(current) !== geminiLevel(effort) : current !== effort
}

export function canAdvise(
  provider: Provider,
  model: Model,
  effort: Effort | undefined,
  main?: { provider: string; model: string; effort?: string },
): boolean {
  if (effort !== undefined && !allowed(reasoningMode(provider.protocol, model), model, effort)) return false
  return (
    !main ||
    main.provider.toLowerCase() !== provider.id.toLowerCase() ||
    main.model.toLowerCase() !== model.id.toLowerCase() ||
    distinctEffort(provider.protocol, model, effort, main.effort)
  )
}

export function reasoning(protocol: Protocol, model: Model, effort?: Effort) {
  const mode = reasoningMode(protocol, model)
  if (!effort || !allowed(mode, model, effort)) return {}
  const budget = budgets[effort]
  if (protocol === 'responses') return { reasoning: { effort } }
  if (protocol === 'gemini') {
    const thinkingConfig =
      mode === 'budget' ? { thinkingBudget: budget } : { thinkingLevel: geminiLevel(effort) }
    return { generationConfig: { thinkingConfig } }
  }
  if (mode === 'budget') {
    return { thinking: { type: 'enabled', budget_tokens: budget }, max_tokens: budget + 4096 }
  }
  if (mode === 'switch') {
    if (protocol === 'anthropic' && /^claude-/i.test(model.id))
      return { thinking: { type: 'enabled', budget_tokens: budget }, max_tokens: budget + 4096 }
    return { thinking: { type: protocol.startsWith('minimax') ? 'adaptive' : 'enabled' } }
  }
  if (protocol === 'anthropic' || protocol === 'minimax-anthropic') {
    const auto = /^claude-(?:(?:opus|sonnet|fable|mythos)-5|mythos-preview)(?:\[1m\])?$/i.test(model.id)
    return { ...(!auto && { thinking: { type: 'adaptive' } }), output_config: { effort } }
  }
  return { reasoning_effort: effort }
}
