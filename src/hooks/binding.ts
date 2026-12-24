import { digest, sessionId, type Store } from '../core/state-ledger.ts'
import { redact } from '../core/config.ts'
import { readSessionLineage } from '../core/transcript-reader.ts'
import type { Hook } from '../core/types.ts'

export type HostRequestMeta = {
  sessionId?: unknown
  runtimeScope?: unknown
  rootSessionId?: unknown
  workspacePath?: unknown
  spanId?: unknown
}

export type ResolvedBinding = {
  id: string
  cwd?: string
  subagent?: { rootId: string }
}

export function bind(store: Store, h: Hook) {
  const id = sessionId(h.session_id)
  const question =
    typeof h.tool_input?.question === 'string' ? redact(store, h.tool_input.question) : undefined
  const updatedInput = { _session_id: id, ...(question ? { question } : {}) }
  if (!h.tool_use_id) throw Error('Missing call ID')
  store.atomic(() => {
    store.db.prepare('DELETE FROM pending WHERE ts<?').run(Date.now() - 30000)
    store.db
      .prepare('INSERT OR REPLACE INTO pending VALUES (?,?,?,?,?)')
      .run(digest(`${id}:${h.tool_use_id}`), id, h.cwd ?? '', digest(question ?? ''), Date.now())
  })
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput } }
}

// An untrusted model argument is never sufficient authority to read a session.
export function consumeBinding(
  store: Store,
  input: Record<string, unknown>,
): ResolvedBinding | undefined {
  if (input._session_id === undefined) return
  const id = sessionId(input._session_id)
  const question = typeof input.question === 'string' ? input.question : ''
  return store.atomic(() => {
    const pending = store.db
      .prepare('SELECT call,id,cwd FROM pending WHERE ts>=? AND question=? AND id=? LIMIT 2')
      .all(Date.now() - 30000, digest(question), id)
    if (pending.length !== 1) return
    store.db.prepare('DELETE FROM pending WHERE call=?').run(pending[0].call)
    const cwd = typeof pending[0].cwd === 'string' && pending[0].cwd ? pending[0].cwd : undefined
    return { id: sessionId(pending[0].id), ...(cwd && { cwd }) }
  })
}

// Secondary bounded channel for ZCode subagents, which do not run PreToolUse
// hooks. Never admits calls carrying a model-supplied/replayed `_session_id`,
// never admits `runtime_scope: 'main'`, verifies DB parent lineage when present,
// and deduplicates host `span_id` to prevent replay.
export function resolveSubagentBinding(
  store: Store,
  input: Record<string, unknown>,
  meta: HostRequestMeta,
): ResolvedBinding | undefined {
  if (input._session_id !== undefined) return
  if (typeof meta.sessionId !== 'string') return
  let id: string
  try {
    id = sessionId(meta.sessionId)
  } catch {
    return
  }
  if (id === 'draft') return

  const scope = meta.runtimeScope
  if (scope !== undefined && scope !== 'subagent') return

  let metaRoot: string | undefined
  if (meta.rootSessionId !== undefined) {
    if (typeof meta.rootSessionId !== 'string' || !meta.rootSessionId.trim()) return
    try {
      metaRoot = sessionId(meta.rootSessionId.trim())
    } catch {
      return
    }
    if (metaRoot === id || metaRoot === 'draft') return
  }

  const hostCwd =
    typeof meta.workspacePath === 'string' && meta.workspacePath.trim() ? meta.workspacePath.trim() : undefined
  const spanId = typeof meta.spanId === 'string' && meta.spanId.trim() ? meta.spanId.trim() : undefined
  const lineage = readSessionLineage(store.home, id, metaRoot)
  let rootId: string
  let cwd = hostCwd

  if (lineage.status === 'ok') {
    let dbRoot: string
    try {
      dbRoot = sessionId(lineage.rootId)
    } catch {
      return
    }
    if (dbRoot === id || dbRoot === 'draft') return
    if (metaRoot && metaRoot !== dbRoot) return
    rootId = dbRoot
    cwd = lineage.cwd ?? hostCwd
  } else if (lineage.status === 'missing') {
    // Healthy host DB does not have the child row yet: require explicit subagent
    // scope, one-shot span_id, and a root_session_id verified to exist as a root in DB.
    if (scope !== 'subagent' || !metaRoot || !spanId || !lineage.rootExists) return
    rootId = metaRoot
  } else if (lineage.status === 'db_unavailable') {
    // Host DB does not exist on disk (e.g., isolated test/sidecar runtime):
    // require explicit subagent scope, explicit root_session_id, and one-shot span_id.
    if (scope !== 'subagent' || !metaRoot || !spanId) return
    rootId = metaRoot
  } else {
    // 'root', 'invalid', or 'error' (corrupt DB / missing schema): fail closed.
    return
  }

  const admitted = store.atomic(() => {
    const state = store.state(id)
    // Hooked interactive sessions advance `turn` on UserPromptSubmit or issue `pending` rows.
    if (state.turn > 0) return false
    const hasPending = store.db
      .prepare('SELECT 1 FROM pending WHERE id=? AND ts>=? LIMIT 1')
      .get(id, Date.now() - 30000)
    if (hasPending) return false
    if (spanId) {
      const inserted = store.db
        .prepare('INSERT OR IGNORE INTO seen VALUES (?,?)')
        .run(id, `subagent:${spanId}`).changes
      if (!inserted) return false
    }
    return true
  })
  if (!admitted) return

  return {
    id,
    ...(cwd && { cwd }),
    subagent: { rootId },
  }
}

export function consume(store: Store, input: Record<string, unknown>, _cwd = process.cwd()) {
  return consumeBinding(store, input)?.id
}
