import { config, current, freeze, redactor } from '../core/config.ts'
import { debug } from '../core/debug.ts'
import { digest, sessionId, type State, type Store } from '../core/state-ledger.ts'
import { guidance, reviewContext } from '../core/prompts.ts'
import { consult, toolMode, midTurn, reviewing, type Engine } from '../core/consultation.ts'
import type { Hook } from '../core/types.ts'
import { bind } from './binding.ts'
import { command } from './command.ts'

export const toolName = 'mcp__plugin_zcode-advisor_advisor__advisor'
function context(h: Hook, text?: string) {
  return text
    ? { hookSpecificOutput: { hookEventName: h.hook_event_name, additionalContext: text.slice(0, 10000) } }
    : {}
}
function updateProbe(state: State, sample: State['probe'], compact = false) {
  const prev = state.probe
  if (sample) state.probe = sample
  if (compact || (sample && ((sample.marker && sample.marker !== prev?.marker) ||
    (prev && (sample.first !== prev.first || sample.count < prev.count))))) {
    state.guidanceInjected = false
    state.steps = 0
    state.compacted = true
    state.boundaries = []
  }
}
function takeGuidance(store: Store, h: Hook, state: State) {
  const s = current(config(store), h.session_id)
  // Without mid-turn checks, detect silent compaction here rather than on every tool call.
  if (h.hook_event_name === 'SessionStart' || (toolMode(s) && !midTurn(s)))
    updateProbe(state, store.reader.sample(store.home, h.session_id), h.hook_event_name === 'SessionStart' && h.source === 'compact')
  if (!toolMode(s) || state.guidanceInjected) return
  state.guidanceInjected = true
  return guidance
}
function record(store: Store, h: Hook) {
  const {
    hook_event_name,
    session_id,
    model,
    prompt,
    tool_name,
    tool_use_id,
    tool_input,
    tool_response,
    error,
    last_assistant_message,
  } = h
  const clean = redactor(store)
  const line = JSON.stringify(
    {
      hook_event_name,
      session_id,
      model,
      prompt,
      tool_name,
      tool_use_id,
      tool_input,
      tool_response,
      error,
      last_assistant_message,
    },
    (name, value) =>
      /^(?:api[_-]?key|authorization|proxy[_-]?authorization|access[_-]?token|password|frame_id|image_ref)$/i.test(
        name,
      )
        ? '[REDACTED]'
        : typeof value === 'string'
          ? clean(value)
          : value,
  )
  store.append(session_id, line)
}
export async function dispatch(engine: Engine, h: Hook, signal?: AbortSignal) {
  const { store } = engine
  const id = sessionId(h.session_id)
  if (id === 'draft') return {}
  const event = h.hook_event_name
  switch (event) {
    case 'SessionStart': {
      freeze(store, id)
      record(store, h)
      const instruction = store.update(id, (state) => takeGuidance(store, h, state))
      return context(h, instruction)
    }
    case 'PreToolUse':
      return h.tool_name === toolName ? bind(store, h) : {}
    case 'UserPromptSubmit': {
      const result = command(engine, id, h.prompt)
      let recorded = false
      let notice: string | undefined
      const instruction = store.update(id, (state) => {
        if (result && !result.ask) state.controlTurn = true
        else {
          delete state.controlTurn
          delete state.pendingFinal
          delete state.stopBlocks
          if (state.finalNotice) {
            notice = 'The previous final advisor review did not complete. Do not report that it passed.'
            if (state.finalNotice === 'final_capped')
              notice = 'The previous final advisor review was skipped because the review limit was reached. Do not report that it passed.'
            if (state.finalNotice === 'review_halted') {
              notice = state.reviewHalt
                ? `Automatic advisor reviews are paused after HTTP ${state.reviewHalt}. Check the provider and model settings in the Advisor panel. Do not report that the review passed.`
                : 'The previous automatic advisor review did not complete. Do not report that it passed.'
            }
            delete state.finalNotice
          }
          state.steps = 0
          state.turn++
          // New user turns (including /advisor ask) start with a fresh consult budget.
          state.toolConsults = 0
          state.consecutiveToolConsults = 0
          state.consecutiveToolFailures = 0
          delete state.busy
          store.db.prepare('DELETE FROM seen WHERE id=?').run(id)
          store.db.prepare('DELETE FROM pending WHERE id=?').run(id)
          recorded = true
        }
        return takeGuidance(store, h, state)
      })
      // The sidecar is a plain append. Keep it out of the write transaction.
      if (recorded) {
        try {
          record(store, h)
        } catch (error) {
          if (!notice) throw error
          // The transaction already consumed this one-time notice.
          debug('hooks', 'sidecar_write_failed', error)
        }
      }
      if (notice) engine.notify?.(id, 'changed')
      return context(h, [notice, result?.feedback, instruction].filter(Boolean).join('\n'))
    }
    case 'PostToolUse':
    case 'PostToolUseFailure':
    case 'Stop':
      break
    default:
      return {}
  }
  const stop = event === 'Stop'
  if (!stop && h.tool_name === toolName) {
    store.db.prepare('DELETE FROM pending WHERE call=?').run(digest(`${id}:${h.tool_use_id}`))
    return {}
  }
  // App-only reads, edits and connection tests are never work steps. Never
  // capture the settings payload even if a host also sends their Post hooks.
  if (!stop && h.tool_name?.startsWith(`${toolName}_`)) return {}
  const s = current(config(store), id)
  const sample = !stop && midTurn(s) ? store.reader.sample(store.home, id) : undefined
  const { shouldRecord, due, missedFinal } = store.update(id, (state) => {
    if (
      !stop &&
      h.tool_use_id &&
      !store.db.prepare('INSERT OR IGNORE INTO seen VALUES (?,?)').run(id, h.tool_use_id).changes
    )
      return { shouldRecord: false, due: false }
    if (stop && state.controlTurn) return { shouldRecord: false, due: false }
    if (!stop) {
      delete state.controlTurn
      state.consecutiveToolConsults = 0
      state.consecutiveToolFailures = 0
    }
    if (!reviewing(s)) return { shouldRecord: true, due: false }
    if (stop) {
      // A running mid-turn review has reserved the steps but has not seen the final response.
      const busy = state.busy
      if (
        !h.is_interrupt && !signal?.aborted && !state.steps &&
        busy?.kind === 'proactive' && busy.turn === state.turn && busy.reserved
      ) {
        state.finalNotice = 'busy'
        return { shouldRecord: true, due: false, missedFinal: true }
      }
      return { shouldRecord: true, due: state.steps > 0 || !!state.pendingFinal }
    }
    updateProbe(state, sample)
    state.steps++
    return { shouldRecord: true, due: midTurn(s) && (state.compacted || state.steps >= s.reviewEverySteps) }
  })
  // The sidecar can be megabytes. Append it once the write lock is released and
  // before any consultation reads the transcript back.
  if (shouldRecord) record(store, h)
  if (missedFinal) engine.notify?.(id, 'changed')
  if (!due || h.is_interrupt) return {}
  const kind = stop ? 'final' : 'proactive'
  const result = await consult(engine, id, kind, { live: h, signal })
  if (result.outcome !== 'advice' && result.outcome !== 'truncated') return {}
  const feedback = reviewContext(result.text, kind)
  if (!feedback) return {}
  return stop ? { decision: 'block', reason: feedback } : context(h, feedback)
}
