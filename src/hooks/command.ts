import { config, current, select } from '../core/config.ts'
import { eligibilityOf, toolMode, type Engine } from '../core/consultation.ts'
import type { Selection } from '../core/types.ts'

type CommandResult = { feedback: string; ask?: boolean }
const help = {
  feedback:
    'Advisor: status | on | off | mode tool/proactive/hybrid | steps 1..30 | mid on/off | model provider/model [low/medium/high/xhigh/max] | ask. Configure providers in the Advisor panel.',
}
const raw = /^\/(?:zcode-advisor[:/])?advisor(?:[ \t]+([^\r\n]*))?$/
const expanded =
  /^Run custom command \/(?:zcode-advisor[:/])?advisor\.\r?\nCommand source: [\w.-]+(?:\/[\w.-]+)*\.\r?\n\r?\nZCODE_ADVISOR_COMMAND:([^\r\n]*)/

export function command(engine: Engine, id: string, prompt: string): CommandResult | undefined {
  const text = prompt.trim()
  const match = text.match(raw) ?? text.match(expanded)
  if (!match) return
  const [cmd, arg, value, extra] = (match[1] ?? '').trim().split(/\s+/)
  const { store } = engine
  const s = current(config(store), id)
  let patch: Partial<Selection> | undefined
  if (extra || (value && cmd !== 'model') || (arg && !['mode', 'model', 'steps', 'mid'].includes(cmd)))
    return help
  switch (cmd) {
    case '':
    case 'status':
      break
    case 'ask':
      return toolMode(s)
        ? { feedback: 'Advisor: call advisor({}) now and report its advice.', ask: true }
        : { feedback: 'Advisor: enable tool or hybrid mode first.' }
    case 'on':
      patch = { mode: s.mode === 'off' ? 'tool' : s.mode }
      break
    case 'off':
      patch = { mode: 'off' }
      break
    case 'mode':
      if (!arg) return help
      patch = { mode: arg as Selection['mode'] }
      break
    case 'mid':
      if (!['on', 'off'].includes(arg)) return help
      patch = { midTurn: arg === 'on' }
      break
    case 'steps':
      patch = { reviewEverySteps: Number(arg) }
      break
    case 'model': {
      const i = arg?.indexOf('/') ?? -1
      if (i <= 0) return help
      patch = { provider: arg.slice(0, i), model: arg.slice(i + 1), effort: value as Selection['effort'] }
      break
    }
    default:
      return help
  }
  try {
    const next = patch ? select(store, id, patch, { clearHalt: cmd === 'on' }) : s
    if (patch) engine.notify?.(id, 'changed')
    const state = store.state(id)
    const status = eligibilityOf(store, id, config(store), next, state)
    const health = store.reviewHealth(id, state.healthSinceSeq ?? 0)
    const reviewHealth = health.failed
      ? {
          failed: health.failed,
          window: health.window,
          streak: health.streak,
          categories: health.categories,
          ...(health.alert && { alert: health.alert.category, action: health.alert.enAction }),
        }
      : undefined
    const note = cmd === 'mid' && next.mode !== 'hybrid'
      ? ' This preference applies only to Hybrid. Proactive always runs mid-turn reviews.' : ''
    return {
      feedback: `Advisor: ${JSON.stringify({ ...next, status, steps: state.steps, reviewHalt: state.reviewHalt, reviewHealth })}${note}`,
    }
  } catch {
    return { feedback: `Advisor: invalid or unavailable selection. ${help.feedback}` }
  }
}
