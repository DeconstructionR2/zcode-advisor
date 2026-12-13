import { randomUUID } from 'node:crypto'
import { config, current, target, resolveKey, secrets, redact, redactor } from './config.ts'
import { readTranscript } from './transcript-reader.ts'
import { serialize } from './transcript-serializer.ts'
import { distinctEffort, request } from './provider-client.ts'
import { fallback, reviewText, adviseText } from './prompts.ts'
import type { Audit, State, Store } from './state-ledger.ts'
import type { Hook, Kind, Selection } from './types.ts'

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
function allowed(s: Selection, kind: Kind | 'test', state: State) {
  if (kind === 'test') return true
  if (kind === 'tool') return toolMode(s)
  if (!reviewing(s) || (!state.steps && !state.compacted)) return false
  return kind === 'final' || (midTurn(s) && (state.compacted || state.steps >= s.reviewEverySteps))
}
const failures: Record<string, string> = {
  unavailable: 'model_unavailable',
  overflow: 'context_overflow',
  rate_limited: 'rate_limited',
  timeout: 'timed_out',
  cancelled: 'cancelled',
  withheld: 'withheld',
  steered: 'steered',
}
export function unavailable() {
  return { outcome: 'model_unavailable', text: fallback('model_unavailable') }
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
  const c = config(store)
  const s = current(c, id)
  if (options.signal?.aborted) return { outcome: 'cancelled', text: fallback('cancelled') }
  const slot = kind === 'test' ? 'testing' : 'busy'
  const lease = store.update(id, (state) => {
    if (!allowed(s, kind, state) || state[slot]) return
    state[slot] = { owner, until: at + s.timeoutMs + 5000, turn: state.turn }
    const reserved = { steps: state.steps, compacted: state.compacted }
    if (kind !== 'test') {
      // Reserve only work already visible. A parallel tool finishing during the request stays dirty.
      state.steps = 0
      state.compacted = false
    }
    return { ...state, reserved }
  })
  if (!lease) return unavailable()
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
  const timeout = AbortSignal.timeout(Math.min(s.timeoutMs, options.live ? 177000 : 180000))
  const steering = new AbortController()
  const signal = AbortSignal.any([timeout, steering.signal, ...(options.signal ? [options.signal] : [])])
  const watch = setInterval(() => {
    try {
      if (store.state(id)[slot]?.owner !== owner) steering.abort()
    } catch {
      steering.abort()
    }
  }, 250)
  let boundary: string | undefined
  let main = lease.main
  try {
    notify?.(id, 'consultation_started')
    const { provider, model } = target(c, s)
    const key = resolveKey(secrets(store)[provider.id])
    if (!key) throw Error('unavailable')
    let prompt
    if (kind === 'test') {
      prompt = { system: 'Respond with OK.', blocks: [{ type: 'text' as const, text: 'Connection test.' }] }
    } else {
      const data = readTranscript(store.home, id, store.log(id), options.live)
      audit.source = data.source
      main = data.main ?? main
      // Same model at an explicitly different effort is a valid MiniMax selection.
      if (
        main &&
        main.provider.toLowerCase() === provider.id.toLowerCase() &&
        main.model.toLowerCase() === model.id.toLowerCase() &&
        !distinctEffort(provider.protocol, model, s.effort, main.effort)
      )
        throw Error('unavailable')
      if (!data.messages.length) throw Error('unavailable')
      const transcript = serialize(data, {
        kind,
        supportsImages: model.supportsImages,
        contextWindow: model.contextWindow,
        boundaries: lease.boundaries,
        question: options.question,
      })
      if (transcript.overflow) throw Error('overflow')
      boundary = transcript.boundary
      const clean = redactor(store)
      prompt = {
        system: transcript.system,
        blocks: [
          {
            type: 'text' as const,
            text: 'Write your response in English. Preserve direct quotations in their original language.\n',
          },
          ...transcript.blocks.map((b) => (b.type === 'text' ? { ...b, text: clean(b.text) } : b)),
        ],
      }
    }
    signal.throwIfAborted()
    const response = await send(provider, model, s.effort, key, prompt, signal)
    audit.usage = response.usage
    signal.throwIfAborted()
    if (store.state(id)[slot]?.owner !== owner) throw Error('steered')
    const raw = redact(store, response.text)
    const truncated = 'truncated' in response && response.truncated
    if (kind === 'test') {
      audit.text = 'OK'
      audit.outcome = 'connected'
    } else {
      audit.text = kind === 'tool' ? adviseText(raw, truncated) : reviewText(raw)
      audit.outcome = truncated ? 'truncated' : audit.text ? 'advice' : 'no_concerns'
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : ''
    audit.outcome = steering.signal.aborted
      ? 'steered'
      : timeout.aborted
        ? 'timed_out'
        : signal.aborted
          ? 'cancelled'
          : Object.hasOwn(failures, reason)
            ? failures[reason]
            : 'provider_error'
    audit.text = fallback(audit.outcome)
  } finally {
    clearInterval(watch)
    audit.duration = Date.now() - at
    store.update(id, (state) => {
      if (state[slot]?.owner !== owner) {
        audit.outcome = 'steered'
        audit.text = fallback('steered')
      } else {
        delete state[slot]
        if (kind !== 'test') {
          if (audit.outcome === 'cancelled') {
            state.steps += lease.reserved.steps
            state.compacted ||= lease.reserved.compacted
          }
          if (audit.source) state.source = audit.source as State['source']
          state.main = main
          if (boundary && audit.usage && !state.boundaries.includes(boundary)) state.boundaries.push(boundary)
        }
      }
      store.db.prepare('INSERT INTO audit(id,entry) VALUES (?,?)').run(id, JSON.stringify(audit))
    })
    notify?.(id, 'consultation_finished')
  }
  return { outcome: audit.outcome, text: audit.text }
}
