import { z } from 'zod'
import { isPlaceholderKey } from './credential.ts'
import { supportsEffort } from './reasoning.ts'
import { redactCredentials, redactMedia, redactParts, type RedactFn } from './redact.ts'
import { releaseReview, sessionId, type State, type Store } from './state-ledger.ts'
import { MAX_TIMEOUT_MS, type Provider, type Selection } from './types.ts'

export { isPlaceholderKey }

const name = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[^\x00-\x1f]+$/)
  .refine((v) => !(v in Object.prototype))
const effort = z.enum(['low', 'medium', 'high', 'xhigh', 'max'])
export const providerSchema = z.strictObject({
  id: name,
  name,
  protocol: z.enum(['chat', 'responses', 'anthropic', 'minimax', 'minimax-anthropic', 'kimi', 'gemini']),
  baseURL: z
    .string()
    .url()
    .refine((value) => {
      const url = new URL(value)
      return (
        ['http:', 'https:'].includes(url.protocol) &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash
      )
    }),
  models: z
    .array(
      z.strictObject({
        id: name,
        name: name.optional(),
        contextWindow: z.int().min(1024).max(10000000),
        supportsImages: z.boolean(),
        efforts: z.array(effort),
        mapping: z.enum(['effort', 'thinking', 'switch', 'none']).optional(),
      }),
    )
    .refine((list) => new Set(list.map((m) => m.id)).size === list.length),
})
const selection = z.strictObject({
  mode: z.enum(['off', 'tool', 'hybrid', 'proactive']),
  reviewEverySteps: z.int().min(1).max(30),
  midTurn: z.boolean(),
  provider: name.optional(),
  model: name.optional(),
  effort: effort.optional(),
  timeoutMs: z.int().min(1).max(MAX_TIMEOUT_MS),
})
const schema = z.strictObject({
  providers: z.array(providerSchema),
  defaultAdvisor: selection,
  sessionOverrides: z.record(name, selection),
})
export type Config = z.infer<typeof schema>
export const defaults: Selection = { mode: 'off', reviewEverySteps: 5, midTurn: false, timeoutMs: 180000 }
export function config(store: Store): Config {
  return schema.parse(
    store.read('config.json', { providers: [], defaultAdvisor: defaults, sessionOverrides: {} }),
  )
}
export function current(c: Config, id: string): Selection {
  return c.sessionOverrides[sessionId(id)] ?? c.defaultAdvisor
}
export function freeze(store: Store, id: string) {
  return store.atomic(() => {
    const c = config(store)
    if (id !== 'draft' && !c.sessionOverrides[sessionId(id)]) {
      c.sessionOverrides[id] = { ...c.defaultAdvisor }
      store.write('config.json', c)
    }
    return current(c, id)
  })
}
export function target(c: Config, s: Selection) {
  const provider = c.providers.find((p) => p.id === s.provider)
  const model = provider?.models.find((m) => m.id === s.model)
  if (!provider || !model || !supportsEffort(provider.protocol, model, s.effort))
    throw Error('unavailable')
  return { provider, model }
}
export function select(
  store: Store,
  id: string,
  patch: Partial<Selection>,
  options: { clearHalt?: boolean } = {},
) {
  const apply = (state?: State) => {
    const c = config(store)
    const old = current(c, id)
    const next = selection.parse({ ...old, ...patch })
    if ((old.provider !== next.provider || old.model !== next.model) && !('effort' in patch))
      delete next.effort
    if (next.mode !== 'off' || patch.provider || patch.model || patch.effort) target(c, next)
    if (state) {
      const changed = old.provider !== next.provider || old.model !== next.model || old.effort !== next.effort
      const revokeReview =
        changed ||
        old.mode !== next.mode ||
        (old.mode === 'hybrid' && old.midTurn && !next.midTurn && state.busy?.kind === 'proactive')
      const revokeSubagents =
        changed || (old.mode !== next.mode && !['tool', 'hybrid'].includes(next.mode))
      const revokeTest = changed || next.mode === 'off'
      const clearHalt =
        state.reviewHalt !== undefined &&
        (changed ||
          (old.mode === 'off' && next.mode !== 'off') ||
          (options.clearHalt === true && next.mode !== 'off'))
      if (
        clearHalt ||
        (revokeReview && state.busy) ||
        (revokeSubagents && state.subagentActive?.length) ||
        (revokeTest && state.testing)
      )
        state.rev = (state.rev ?? 0) + 1
      if (revokeReview) {
        // Revoke the exact lease in the same critical section as selection. Even
        // an off/on round trip between two polls must invalidate the old call.
        const prevOwner = state.busy?.owner
        releaseReview(state)
        store.releaseLease(prevOwner)
      }
      if (revokeSubagents && state.subagentActive?.length) {
        for (const entry of state.subagentActive) store.releaseLease(entry.owner)
        delete state.subagentActive
      }
      if (changed) {
        state.consecutiveToolConsults = 0
        state.consecutiveToolFailures = 0
      }
      if (
        changed ||
        old.mode !== next.mode ||
        old.timeoutMs !== next.timeoutMs ||
        (state.reviewCooldown?.reason === 'rate_limited' && old.reviewEverySteps !== next.reviewEverySteps)
      )
        delete state.reviewCooldown
      if (clearHalt) delete state.reviewHalt
      if (changed || clearHalt || old.mode !== next.mode || old.timeoutMs !== next.timeoutMs) {
        state.healthSinceSeq = store.latestAuditSeq(id)
        delete state.alertThrottle
        state.configGen = (state.configGen ?? 0) + 1
        delete state.subagentFailPending
      }
      if (state.busy && old.timeoutMs !== next.timeoutMs) state.busy.settingsChanged = true
      if (revokeTest) delete state.testing
      c.sessionOverrides[id] = next
      // The panel can disable and re-enable the tool between two hook events.
      if (next.mode === 'off' || next.mode === 'proactive') state.guidanceInjected = false
    }
    c.defaultAdvisor = next
    store.write('config.json', c)
    return next
  }
  return id === 'draft' ? store.atomic(apply) : store.update(id, apply)
}
export function secrets(store: Store) {
  return z.record(name, z.string()).parse(store.read('secrets.json', {}))
}
export function resolveKey(value?: string) {
  const env = value?.match(/^\$\{([A-Za-z_]\w*)\}$/)
  return env ? process.env[env[1]] : value
}
export function usableKey(value?: string) {
  const resolved = resolveKey(value)?.trim()
  return resolved && !isPlaceholderKey(resolved) ? resolved : undefined
}
// A corrected provider can be used again even if the session selection did
// not change. Display names and edits to unrelated models do not affect retries.
export type ProviderChanges = Map<string, 'all' | Set<string>>
function changedModels(prev: Provider, next: Provider, keyChanged: boolean) {
  if (keyChanged || prev.protocol !== next.protocol || prev.baseURL !== next.baseURL) return 'all' as const
  const settings = ({ name, ...model }: Provider['models'][number]) => JSON.stringify(model)
  const previous = new Map(prev.models.map((model) => [model.id, settings(model)]))
  const changed = new Set(previous.keys())
  for (const model of next.models) {
    if (previous.get(model.id) === settings(model)) changed.delete(model.id)
    else changed.add(model.id)
  }
  return changed
}
// Each import can change multiple providers. Scan retry state once per transaction.
export function resetProviderFailures(store: Store, c: Config, changes: ProviderChanges) {
  if (!changes.size) return
  const candidates = store.db.prepare(`SELECT id, state FROM sessions
    WHERE json_extract(state,'$.consecutiveToolFailures') > 0
       OR json_extract(state,'$.subagentFailPending') = 1
       OR json_type(state,'$.reviewCooldown') IS NOT NULL
       OR json_type(state,'$.reviewHalt') IS NOT NULL
       OR json_type(state,'$.busy') IS NOT NULL
       OR json_type(state,'$.testing') IS NOT NULL
       OR json_type(state,'$.alertThrottle') IS NOT NULL
       OR EXISTS (SELECT 1 FROM audit a WHERE a.id = sessions.id AND a.seq > COALESCE(json_extract(state,'$.healthSinceSeq'), 0))`)
  const reset = store.db.prepare('UPDATE sessions SET state=?, updated_at=? WHERE id=?')
  const now = Date.now()
  for (const { id, state } of candidates.all()) {
    const sid = String(id)
    const session: State = JSON.parse(String(state))
    // Subagent failure counters track their parent session's `configGen`, never `defaultAdvisor`.
    if (session.subagentFailGen !== undefined) continue
    const selected = current(c, sid)
    const models = changes.get(selected.provider ?? '')
    if (models !== 'all' && !models?.has(selected.model ?? '')) continue
    if (session.consecutiveToolFailures) session.consecutiveToolFailures = 0
    delete session.reviewCooldown
    delete session.reviewHalt
    session.healthSinceSeq = store.latestAuditSeq(sid)
    delete session.alertThrottle
    session.configGen = (session.configGen ?? 0) + 1
    delete session.subagentFailPending
    // A late failure from the previous settings must not pause the repaired provider,
    // and a stale in-flight connection test must not clear a later halt.
    if (session.busy) session.busy.settingsChanged = true
    if (session.testing) {
      session.rev = (session.rev ?? 0) + 1
      delete session.testing
    }
    reset.run(JSON.stringify(session), now, sid)
  }
}
// Never rebind a saved credential to a newly edited origin.
export function saveProvider(store: Store, input: Provider, credential?: string, clearCredential = false) {
  const p = providerSchema.parse(input)
  const trimmedCredential = credential?.trim()
  const parsedCredential = trimmedCredential
    ? z
        .string()
        .max(8192)
        .regex(/^[^\r\n]+$/)
        .parse(trimmedCredential)
    : undefined
  if (parsedCredential && !/^\$\{[A-Za-z_]\w*\}$/.test(parsedCredential) && isPlaceholderKey(parsedCredential))
    throw Error('Placeholder API key is not allowed')
  const secretsWrite = parsedCredential || clearCredential ? store.prepareWrite('secrets.json') : undefined
  try {
    store.atomic(() => {
      const c = config(store)
      const keys = secrets(store)
      const prev = c.providers.find((x) => x.id === p.id)
      if (keys[p.id] && prev?.baseURL !== p.baseURL) throw Error('Use a new provider ID for another endpoint')
      const priorKey = keys[p.id]
      let secretsChanged = false
      if (parsedCredential) {
        keys[p.id] = parsedCredential
        secretsChanged = true
      } else if (clearCredential && Object.hasOwn(keys, p.id)) {
        delete keys[p.id]
        secretsChanged = true
      }
      if (prev) {
        const changed = changedModels(prev, p, priorKey !== keys[p.id])
        if (changed === 'all' || changed.size) resetProviderFailures(store, c, new Map([[p.id, changed]]))
        Object.assign(prev, p)
      } else c.providers.push(p)
      // The catalog goes first: an interrupted save can leave a provider without
      // its credential, which the user re-enters, but never a credential without
      // its provider. Deletion reverses this order for the same reason.
      store.write('config.json', c)
      if (secretsChanged) {
        if (!secretsWrite) throw Error('Cannot prepare credential writer')
        store.write('secrets.json', keys, secretsWrite)
      }
    })
  } finally {
    secretsWrite?.discard()
  }
}
export function deleteProvider(store: Store, providerId: string, activeSession?: string) {
  const id = name.parse(providerId)
  // Only a stored credential needs the private writer. Should one appear before
  // the transaction runs, the plain write below secures the file itself.
  const secretsWrite = Object.hasOwn(secrets(store), id) ? store.prepareWrite('secrets.json') : undefined
  try {
    store.atomic(() => {
      const c = config(store)
      const index = c.providers.findIndex((x) => x.id === id)
      if (index < 0) throw Error('Unknown provider')
      c.providers.splice(index, 1)
      const reset = (s: Selection) => {
        if (s.provider !== id) return false
        s.mode = 'off'
        delete s.provider
        delete s.model
        delete s.effort
        return true
      }
      const defaultReset = reset(c.defaultAdvisor)
      const affected = new Set<string>()
      for (const [sid, override] of Object.entries(c.sessionOverrides)) {
        if (reset(override)) affected.add(sid)
      }
      if (activeSession && activeSession !== 'draft' && defaultReset && !c.sessionOverrides[activeSession])
        affected.add(activeSession)
      for (const sid of affected) {
        const state = store.state(sid)
        if (state.busy || state.testing || state.subagentActive?.length) state.rev = (state.rev ?? 0) + 1
        const prevOwner = state.busy?.owner
        releaseReview(state)
        store.releaseLease(prevOwner)
        if (state.subagentActive?.length) {
          for (const entry of state.subagentActive) store.releaseLease(entry.owner)
          delete state.subagentActive
        }
        state.configGen = (state.configGen ?? 0) + 1
        delete state.subagentFailPending
        delete state.testing
        delete state.reviewCooldown
        delete state.reviewHalt
        state.healthSinceSeq = store.latestAuditSeq(sid)
        delete state.alertThrottle
        state.guidanceInjected = false
        store.db
          .prepare('INSERT OR REPLACE INTO sessions(id, state, updated_at) VALUES (?,?,?)')
          .run(sid, JSON.stringify(state), Date.now())
      }
      const keys = secrets(store)
      const hadKey = Object.hasOwn(keys, id)
      if (hadKey) delete keys[id]
      // Remove the credential first. Should the next write fail, the provider
      // merely stays without a key; the reverse order could strand a key with no
      // provider, which the importer then refuses to bind forever.
      if (hadKey) store.write('secrets.json', keys, secretsWrite)
      store.write('config.json', c)
    })
  } finally {
    secretsWrite?.discard()
  }
}
// Local gateways take placeholder keys such as "local" or "test". Shorter than
// this they are ordinary words and are not redacted as substrings; an explicit
// credential context (Bearer, api_key=, authorization:) still redacts any length.
export const MIN_REDACTED_SECRET_LENGTH = 8
export function redactor(store: Store): RedactFn {
  const keys = [...new Set(Object.values(secrets(store)).map(resolveKey).filter((k): k is string => !!k))]
    .filter((key) => key.length >= MIN_REDACTED_SECRET_LENGTH)
    // Longest first: a key extending another must not leave its suffix behind.
    .sort((a, b) => b.length - a.length)
  const fn: RedactFn = (text: string) => {
    let output = redactMedia(text)
    for (const key of keys) output = output.replaceAll(key, '[REDACTED]')
    return redactCredentials(output)
  }
  fn.redactParts = (parts: string[], afterBreak?: readonly boolean[]) =>
    redactParts(parts, { keys, afterBreak })
  return fn
}
export function redact(store: Store, text: string) {
  return redactor(store)(text)
}
