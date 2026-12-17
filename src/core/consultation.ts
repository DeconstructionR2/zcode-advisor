import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { config, current, resolveKey, secrets, redact, redactor } from './config.ts'
import { debug } from './debug.ts'
import { readMain, readTranscript } from './transcript-reader.ts'
import { OVERFLOW_TOOL_RESULT_CHARS, serialize } from './transcript-serializer.ts'
import { request, unavailableStatus, type RequestOptions } from './provider-client.ts'
import { canAdvise, fallbackEffort, isAutoThinking, plannedMaxTokens, supportsEffort } from './reasoning.ts'
import {
  fallback,
  foreignProse,
  isIntentStub,
  parseVerdict,
  reviewText,
  adviseText,
  toolFallback,
  type PreFlightReason,
} from './prompts.ts'
import type { Audit, State, Store } from './state-ledger.ts'
import {
  MAX_HOOK_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  type Effort,
  type Hook,
  type Kind,
  type Model,
  type Provider,
  type Selection,
} from './types.ts'

// Cap default multi-turn transcript serialization even when a catalog declares
// a 1M+ window, falling back to model.contextWindow only when mandatory context
// alone would overflow the cap.
export const DEFAULT_ADVISOR_CONTEXT_WINDOW = 200_000
export const MAX_TOOL_CONSULTS_PER_TURN = 4
export const MAX_CONSECUTIVE_TOOL_CONSULTS = 2
export const MAX_CONSECUTIVE_TOOL_FAILURES = 3
const REVIEW_BACKOFF_MINUTES = [3, 10, 30]
const MAX_STOP_BLOCKS = 2

export type Event = 'consultation_started' | 'consultation_finished' | 'changed'
export type Notify = (id: string, event: Event) => void
export type Engine = { store: Store; send?: typeof request; notify?: Notify }
export function toolMode(s: Selection) {
  return s.mode === 'tool' || s.mode === 'hybrid'
}
export function reviewing(s: Selection) {
  return s.mode === 'proactive' || s.mode === 'hybrid'
}
export function midTurn(s: Selection) {
  return s.mode === 'proactive' || (s.mode === 'hybrid' && s.midTurn)
}
export function finalDue(state: State) {
  return !!(state.steps || state.pendingFinal || state.compacted)
}
function allowed(s: Selection, kind: Kind | 'test', state: State) {
  if (kind === 'test') return true
  if (kind === 'tool') return toolMode(s)
  if (!reviewing(s)) return false
  if (kind === 'final') return finalDue(state)
  return midTurn(s) && (!!state.compacted || state.steps >= s.reviewEverySteps)
}
const failures: Record<string, string> = {
  unavailable: 'model_unavailable',
  overflow: 'context_overflow',
  rate_limited: 'rate_limited',
  timeout: 'timed_out',
  cancelled: 'cancelled',
  withheld: 'withheld',
  steered: 'steered',
  empty_response: 'empty_response',
  failed: 'provider_error',
}

type Usage = NonNullable<Audit['usage']>
function mergeUsage(prev: Usage | undefined, next: Usage | undefined): Usage | undefined {
  if (!prev) return next
  if (!next) return prev
  return { input: prev.input + next.input, output: prev.output + next.output, cached: prev.cached + next.cached }
}

function errorMeta(err: unknown): { usage?: Usage; retryableMaxTokens?: boolean } {
  if (typeof err !== 'object' || err === null) return {}
  const record = err as Record<string, unknown>
  const raw = record.usage
  const usage =
    typeof raw === 'object' &&
    raw !== null &&
    typeof (raw as Usage).input === 'number' &&
    typeof (raw as Usage).output === 'number' &&
    typeof (raw as Usage).cached === 'number'
      ? (raw as Usage)
      : undefined
  return { usage, retryableMaxTokens: record.retryableMaxTokens === true }
}

function retryPlan(
  provider: Provider,
  model: Model,
  effort: Effort | undefined,
  main: { provider: string; model: string; effort?: string } | undefined,
  reason: string,
  retryableMaxTokens: boolean,
): { effort: Effort | undefined; options?: RequestOptions } | null {
  const canDisableThinking =
    (provider.protocol === 'anthropic' || provider.protocol === 'minimax-anthropic') &&
    model.mapping !== 'none' &&
    model.efforts.length > 0 &&
    !isAutoThinking(model.id)
  if (reason === 'empty_response') {
    const lower = fallbackEffort(provider, model, effort, main)
    if (lower !== null) {
      return { effort: lower, ...(lower === undefined && canDisableThinking && { options: { disableThinking: true } }) }
    }
    if (effort === undefined && canDisableThinking && canAdvise(provider, model, undefined, main)) {
      return { effort: undefined, options: { disableThinking: true } }
    }
    return null
  }
  if (reason === 'failed' && retryableMaxTokens && effort !== undefined) {
    const lower = fallbackEffort(provider, model, effort, main)
    if (lower !== null) return { effort: lower }
  }
  return null
}
// SQLITE_BUSY (5) and SQLITE_LOCKED (6) are a momentary lock on the private
// database. They say nothing about a lease, unlike a database that cannot be
// read at all.
function locked(err: unknown): boolean {
  const errcode = typeof err === 'object' && err !== null && 'errcode' in err ? err.errcode : undefined
  return errcode === 5 || errcode === 6 || (err instanceof Error && /busy|locked/i.test(err.message))
}
const retryDelays = [50, 100, 200, 400, 600, 800]
// Wait out a momentary lock a bounded number of times before reporting it.
async function retryLocked<T>(fn: () => T, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted()
    try {
      return fn()
    } catch (err) {
      if (!locked(err) || attempt >= retryDelays.length) throw err
      await delay(retryDelays[attempt], undefined, { signal })
    }
  }
}
export type Eligibility = 'ready' | 'off' | 'missing_model' | 'missing_key' | 'same_model' | 'unsupported_effort'
export function eligibilityOf(
  store: Store,
  id: string,
  c = config(store),
  selection = current(c, id),
  state = store.state(id),
): Eligibility {
  const keys = secrets(store)
  const provider = c.providers.find((p) => p.id === selection.provider)
  const model = provider?.models.find((m) => m.id === selection.model)
  const main = id === 'draft' ? undefined : (readMain(store.home, id) ?? state.main)
  if (!provider || !model) return 'missing_model'
  if (!resolveKey(keys[provider.id])?.trim()) return 'missing_key'
  if (!supportsEffort(provider.protocol, model, selection.effort)) return 'unsupported_effort'
  if (!canAdvise(provider, model, selection.effort, main)) return 'same_model'
  if (selection.mode === 'off') return 'off'
  return 'ready'
}
export function unavailable(forTool = true) {
  return {
    outcome: 'model_unavailable',
    text: forTool ? toolFallback('model_unavailable') : fallback('model_unavailable'),
  }
}

export async function consult(
  engine: Engine,
  id: string,
  kind: Kind | 'test',
  options: { signal?: AbortSignal; question?: string; live?: Hook } = {},
) {
  const { store, send = request, notify } = engine
  const at = Date.now()
  const owner = randomUUID()
  const formatFallback = (outcome: string, reason?: PreFlightReason) =>
    kind === 'tool' ? toolFallback(outcome, reason) : fallback(outcome)
  if (options.signal?.aborted) return { outcome: 'cancelled', text: formatFallback('cancelled') }
  const slot = kind === 'test' ? 'testing' : 'busy'
  const stop = kind === 'final' && options.live?.hook_event_name === 'Stop' ? options.live : undefined
  const admission = store.update(id, (state) => {
    const c = config(store)
    const s = current(c, id)
    if (kind === 'tool' && !toolMode(s)) return { denied: { outcome: s.mode, text: formatFallback(s.mode) } }
    // A manual recovery attempt must not replace the original pause notice with "busy".
    if ((kind === 'proactive' || kind === 'final') && state.reviewHalt) {
      return { denied: { outcome: 'review_halted', text: '' } }
    }
    if (state[slot]) {
      const missedFinal = kind === 'final' && allowed(s, kind, state)
      if (missedFinal) state.finalNotice = 'busy'
      return { denied: { outcome: 'busy', text: formatFallback('busy', 'busy') }, missedFinal }
    }
    if (!allowed(s, kind, state)) return { denied: unavailable(kind === 'tool') }
    // Leave pending work intact. A skipped review is neither a paid call nor a pass.
    if (stop) {
      const active = stop.stop_hook_active ?? stop.stopHookActive
      // A missing flag is not evidence of a new chain. A continuation that
      // started elsewhere already used one slot, even on repeated callbacks.
      if (active === false) delete state.stopBlocks
      else if (active === true && !state.stopBlocks) state.stopBlocks = 1
      if ((state.stopBlocks ?? 0) >= MAX_STOP_BLOCKS) {
        const first = state.finalNotice !== 'final_capped'
        if (first) {
          state.finalNotice = 'final_capped'
          store.appendAudit(id, { at, kind: 'final', outcome: 'final_capped', duration: 0, text: '' })
        }
        return { denied: { outcome: 'final_capped', text: '' }, missedFinal: first }
      }
    }
    if ((kind === 'proactive' || kind === 'final') && state.reviewCooldown && state.reviewCooldown.until > at) {
      if (kind === 'final') state.finalNotice = 'review_cooldown'
      return { denied: { outcome: 'review_cooldown', text: '' }, missedFinal: kind === 'final' }
    }
    if (kind === 'tool') {
      if ((state.toolConsults ?? 0) >= MAX_TOOL_CONSULTS_PER_TURN)
        return { denied: { outcome: 'consult_limit', text: formatFallback('consult_limit', 'consult_limit') } }
      if ((state.consecutiveToolConsults ?? 0) >= MAX_CONSECUTIVE_TOOL_CONSULTS)
        return {
          denied: {
            outcome: 'consult_limit',
            text: formatFallback('consult_limit', 'consecutive_consult_limit'),
          },
        }
      if ((state.consecutiveToolFailures ?? 0) >= MAX_CONSECUTIVE_TOOL_FAILURES)
        return {
          denied: {
            outcome: 'consult_limit',
            text: formatFallback('consult_limit', 'consecutive_failure_limit'),
          },
        }
    }
    const lease = { owner, until: at + s.timeoutMs + 5000, turn: state.turn }
    const rev = state.rev ?? 0
    const reserved = { steps: state.steps, compacted: !!state.compacted }
    const boundaries = state.boundaries.slice()
    if (kind === 'test') state.testing = lease
    else {
      // Keep the reservation in shared state so another process can revoke it
      // without losing work completed before or during the request.
      state.busy = { ...lease, kind, reserved: reserved.steps, compacted: reserved.compacted }
      state.steps = 0
      state.compacted = false
    }
    return { c, s, lease, rev, reserved, main: state.main, boundaries }
  })
  if (admission.denied) {
    if (admission.missedFinal) notify?.(id, 'changed')
    return admission.denied
  }
  const { c, s, lease, rev, reserved, boundaries } = admission
  const audit: Audit = {
    at,
    kind,
    provider: s.provider,
    model: s.model,
    effort: s.effort,
    duration: 0,
    outcome: 'provider_error',
    text: '',
  }
  const timeout = AbortSignal.timeout(Math.min(s.timeoutMs, options.live ? MAX_HOOK_TIMEOUT_MS : MAX_TIMEOUT_MS))
  const steering = new AbortController()
  // Ends a consultation whose lease can no longer be read at all. That is a
  // failure of this process, not a newer message: it is never "steered".
  const fatal = new AbortController()
  const signal = AbortSignal.any([timeout, steering.signal, fatal.signal, ...(options.signal ? [options.signal] : [])])
  const watch = setInterval(() => {
    try {
      if (store.state(id)[slot]?.owner !== owner) steering.abort()
    } catch (err) {
      if (!locked(err)) fatal.abort()
    }
  }, 250)
  let boundary: string | undefined
  let main = admission.main
  let preflightReason: PreFlightReason | undefined
  let halt: State['reviewHalt']
  let stubOriginal: string | undefined
  try {
    notify?.(id, 'consultation_started')
    const provider = c.providers.find((p) => p.id === s.provider)
    const model = provider?.models.find((m) => m.id === s.model)
    if (!provider || !model) {
      preflightReason = 'missing_model'
      throw Error('unavailable')
    }
    const key = resolveKey(secrets(store)[provider.id])?.trim()
    if (!key) {
      preflightReason = 'missing_key'
      throw Error('unavailable')
    }
    if (!supportsEffort(provider.protocol, model, s.effort)) {
      preflightReason = 'unsupported_effort'
      throw Error('unavailable')
    }
    let prompt
    if (kind === 'test') {
      prompt = { system: 'Respond with OK.', blocks: [{ type: 'text' as const, text: 'Connection test.' }] }
    } else {
      const data = readTranscript(store.home, id, store.log(id), options.live)
      audit.source = data.source
      main = data.main ?? main
      if (!canAdvise(provider, model, s.effort, main)) {
        preflightReason = 'same_model'
        throw Error('unavailable')
      }
      if (!data.messages.length) throw Error('unavailable')
      const maxOutputTokens = plannedMaxTokens(provider.protocol, model, s.effort)
      const cappedWindow = Math.min(model.contextWindow, DEFAULT_ADVISOR_CONTEXT_WINDOW)
      const clean = redactor(store)
      let transcript = serialize(data, {
        kind,
        supportsImages: model.supportsImages,
        contextWindow: cappedWindow,
        maxOutputTokens,
        boundaries,
        question: options.question,
        redact: clean,
      })
      if (transcript.overflow && cappedWindow < model.contextWindow) {
        transcript = serialize(data, {
          kind,
          supportsImages: model.supportsImages,
          contextWindow: model.contextWindow,
          maxOutputTokens,
          boundaries,
          question: options.question,
          redact: clean,
        })
      }
      if (transcript.overflow) {
        transcript = serialize(data, {
          kind,
          supportsImages: model.supportsImages,
          contextWindow: model.contextWindow,
          maxOutputTokens,
          boundaries,
          question: options.question,
          maxToolResultChars: OVERFLOW_TOOL_RESULT_CHARS,
          redact: clean,
        })
      }
      if (transcript.overflow) throw Error('overflow')
      boundary = transcript.boundary
      prompt = {
        system: transcript.system,
        blocks: [
          {
            type: 'text' as const,
            text: 'Write your response in English. Preserve direct quotations in their original language.\n',
          },
          ...transcript.blocks.map((b) => (b.type === 'text' ? { ...b, text: clean(b.text) } : b)),
          {
            type: 'text' as const,
            text: '\nReminder: write your advice in English (keep direct quotations in their original language).',
          },
        ],
      }
    }
    signal.throwIfAborted()
    const invoke = async (effort: Effort | undefined, requestOptions?: RequestOptions) => {
      const res = await send(provider, model, effort, key, prompt, signal, requestOptions)
      if (kind !== 'test' && isIntentStub(res.text)) {
        stubOriginal = redact(store, res.text)
        debug('consultation', 'intent_stub')
        const err = new Error('empty_response')
        if (res.usageReported !== false && res.usage) Object.assign(err, { usage: res.usage })
        throw err
      }
      return res
    }
    let response
    try {
      response = await invoke(s.effort)
    } catch (err) {
      const meta = errorMeta(err)
      if (meta.usage) audit.usage = mergeUsage(audit.usage, meta.usage)
      const reason = err instanceof Error ? err.message : ''
      const retry =
        kind !== 'test' && !signal.aborted
          ? retryPlan(provider, model, s.effort, main, reason, !!meta.retryableMaxTokens)
          : null
      if (!retry) throw err
      if ((await retryLocked(() => store.state(id)[slot]?.owner, signal)) !== owner) throw Error('steered')
      signal.throwIfAborted()
      debug('consultation', 'retry_downgraded')
      try {
        response = await invoke(retry.effort, retry.options)
      } catch (retryErr) {
        const retryMeta = errorMeta(retryErr)
        if (retryMeta.usage) audit.usage = mergeUsage(audit.usage, retryMeta.usage)
        throw retryErr
      }
      if (retry.effort === undefined) delete audit.effort
      else audit.effort = retry.effort
    }
    if (response.usageReported !== false && response.usage) audit.usage = mergeUsage(audit.usage, response.usage)
    signal.throwIfAborted()
    // A paid answer is not dropped for a momentary lock on its own lease.
    if ((await retryLocked(() => store.state(id)[slot]?.owner, signal)) !== owner) throw Error('steered')
    signal.throwIfAborted()
    const raw = redact(store, response.text)
    const truncated = 'truncated' in response && response.truncated
    if (kind === 'test') {
      audit.text = 'OK'
      audit.outcome = 'connected'
    } else {
      const text = kind === 'tool' ? adviseText(raw, truncated) : reviewText(raw, truncated)
      if (text && foreignProse(raw)) {
        audit.original = raw
        audit.outcome = 'non_english'
        audit.text = formatFallback('non_english')
      } else {
        if (text) audit.original = raw
        audit.text = text
        audit.outcome = !text ? 'no_concerns' : truncated ? 'truncated' : 'advice'
        if (kind === 'tool' && (audit.outcome === 'advice' || audit.outcome === 'truncated')) {
          audit.verdict = parseVerdict(raw)
        }
      }
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : ''
    audit.outcome = steering.signal.aborted
      ? 'steered'
      : fatal.signal.aborted
        ? 'cancelled'
        : timeout.aborted
          ? 'timed_out'
          : signal.aborted
            ? 'cancelled'
            : Object.hasOwn(failures, reason)
              ? failures[reason]
              : 'provider_error'
    if (audit.outcome === 'model_unavailable' && err instanceof Error && 'httpStatus' in err &&
        unavailableStatus(err.httpStatus)) halt = err.httpStatus
    if (audit.outcome === 'empty_response' && stubOriginal) audit.original = stubOriginal
    audit.text = formatFallback(
      audit.outcome,
      audit.outcome === 'model_unavailable' ? preflightReason : undefined,
    )
  } finally {
    clearInterval(watch)
    audit.duration = Date.now() - at
    const finalize = () =>
      store.update(id, (state) => {
        if (state[slot]?.owner !== owner) {
          const outcome = (state.rev ?? 0) !== rev ? 'superseded' : 'steered'
          audit.outcome = outcome
          audit.text = formatFallback(outcome)
          delete audit.original
          delete audit.verdict
        } else {
          const settingsChanged = state.busy?.settingsChanged
          delete state[slot]
          if (kind !== 'test') {
            // Only a current lease may change review status. Never count
            // an interrupted or superseded request as a failed review.
            const reviewed = ['advice', 'no_concerns', 'truncated'].includes(audit.outcome)
            // A failed mid-turn review leaves work for Stop, not for the next
            // step counter. Only an actual final attempt consumes that obligation.
            const interrupted = ['cancelled', 'steered', 'superseded'].includes(audit.outcome)
            // Cancellation and failed manual tool consults give back any work
            // they reserved; only a reviewed tool answer actually consumes it.
            if (
              audit.outcome === 'cancelled' ||
              (kind === 'tool' && !reviewed && !interrupted)
            ) {
              state.steps += reserved.steps
              state.compacted ||= reserved.compacted
            }
            if (audit.source) state.source = audit.source as State['source']
            state.main = main
            if (reviewed || (kind === 'final' && !interrupted)) delete state.pendingFinal
            else if (kind === 'proactive' && !interrupted) state.pendingFinal = true
            // Commit the block and its audit together, only for the owning Stop.
            if (stop && (audit.outcome === 'advice' || audit.outcome === 'truncated'))
              state.stopBlocks = (state.stopBlocks ?? 0) + 1
            if (reviewed) {
              delete state.reviewCooldown
              delete state.reviewHalt
            }
            if (!settingsChanged && (kind === 'proactive' || kind === 'final') && audit.outcome === 'timed_out') {
              const streak = Math.min((state.reviewCooldown?.streak ?? 0) + 1, REVIEW_BACKOFF_MINUTES.length)
              state.reviewCooldown = { streak, until: Date.now() + REVIEW_BACKOFF_MINUTES[streak - 1] * 60_000 }
            }
            if (!settingsChanged && halt && kind !== 'tool') {
              state.reviewHalt = halt
              delete state.reviewCooldown
              state.finalNotice = 'review_halted'
            } else if (kind === 'final') {
              if (reviewed) delete state.finalNotice
              else if (!interrupted) state.finalNotice = audit.outcome
            }
            if (kind === 'tool' && state.turn === lease.turn) {
              if (['advice', 'truncated'].includes(audit.outcome)) {
                state.toolConsults = (state.toolConsults ?? 0) + 1
                state.consecutiveToolConsults = (state.consecutiveToolConsults ?? 0) + 1
                state.consecutiveToolFailures = 0
              } else if (!settingsChanged && !interrupted) {
                // Repeating a failed preflight also repeats transcript preparation.
                state.consecutiveToolFailures = (state.consecutiveToolFailures ?? 0) + 1
              }
            }
            if (boundary && reviewed && !state.boundaries.includes(boundary))
              state.boundaries.push(boundary)
          }
        }
        store.appendAudit(id, audit)
      })
    try {
      await retryLocked(finalize)
    } catch (err) {
      debug('consultation', 'finalize_failed', err)
      throw err
    }
    notify?.(id, 'consultation_finished')
  }
  return { outcome: audit.outcome, text: audit.text }
}
