import { capabilities, reasoning } from '../core/reasoning.ts'
import type { Effort, Model, Provider } from '../core/types.ts'
import type { View } from './contract.ts'

export const levels: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']
export const protocols: Record<Provider['protocol'], string> = {
  chat: 'OpenAI Chat Completions',
  responses: 'OpenAI Responses',
  anthropic: 'Anthropic Messages',
  minimax: 'MiniMax · OpenAI',
  'minimax-anthropic': 'MiniMax · Anthropic',
  kimi: 'Kimi',
  gemini: 'Gemini',
}

// Display the actual wire value, not a catalog alias or a guessed model family.
export function wireOption(protocol: Provider['protocol'], model: Model, level: Effort) {
  const payload = reasoning(protocol, model, level)
  if ('generationConfig' in payload && payload.generationConfig) {
    const config = payload.generationConfig.thinkingConfig
    if (config.thinkingLevel) return { field: 'thinkingLevel', label: config.thinkingLevel }
    return { field: 'thinkingBudget', label: `${level} (${config.thinkingBudget})` }
  }
  if ('output_config' in payload && payload.output_config) return { field: 'output_config.effort', label: level }
  if ('thinking' in payload && payload.thinking) {
    const thinking = payload.thinking
    if ('budget_tokens' in thinking && thinking.budget_tokens)
      return { field: 'thinking.budget_tokens', label: `${level} (${thinking.budget_tokens})` }
    return { field: `thinking.type = ${thinking.type}`, label: '显式开启' }
  }
  return { field: 'reasoning' in payload ? 'reasoning.effort' : 'reasoning_effort', label: level }
}

export function capability(protocol: Provider['protocol'], model: Model) {
  const { kind, levels } = capabilities(protocol, model)
  const options = levels.map((level) => ({ level, ...wireOption(protocol, model, level) }))
  const hint = kind === 'none'
    ? model.mapping === 'none' ? '已设为不传推理参数。' : '当前协议不支持此映射，不传推理参数。'
    : kind === 'default'
      ? '未声明推理能力，使用协议默认设置。'
      : kind === 'switch'
        ? `仅支持开关，显式开启时发送 ${options[0].field}。协议默认不代表关闭。`
        : `按 ${options[0].field} 调节，协议默认不传推理参数。`
  return { kind, options, hint }
}

export function selectionInfo(view: View) {
  const { mode, effort } = view.selection
  const provider = view.providers.find((p) => p.id === view.selection.provider)
  const model = provider?.models.find((m) => m.id === view.selection.model)
  const cap = provider && model ? capability(provider.protocol, model) : undefined
  const effective = provider && model && effort && model.efforts.includes(effort) && cap?.options.length
    ? wireOption(provider.protocol, model, effort).label : undefined
  const unsupported = view.eligibility === 'unsupported_effort' || !!(model && effort && !effective)
  const eligibility = mode === 'off' ? 'off' : !model ? 'missing_model' : !provider?.hasKey ? 'missing_key'
    : unsupported ? 'unsupported_effort' : view.eligibility ?? 'ready'
  return { provider, model, cap, effective, unsupported, eligibility }
}
