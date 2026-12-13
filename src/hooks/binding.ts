import { digest, sessionId, type Store } from '../core/state-ledger.ts'
import { redact } from '../core/config.ts'
import type { Hook } from '../core/types.ts'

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
export function consume(store: Store, input: Record<string, unknown>, cwd = process.cwd()) {
  const id = input._session_id === undefined ? null : sessionId(input._session_id)
  const question = typeof input.question === 'string' ? input.question : ''
  return store.atomic(() => {
    const pending = store.db
      .prepare(
        `SELECT call,id,cwd FROM pending WHERE ts>=? AND question=?
      AND (? IS NULL OR id=?) LIMIT 2`,
      )
      .all(Date.now() - 30000, digest(question), id, id)
    if (pending.length !== 1 || (!id && pending[0].cwd !== cwd)) return
    store.db.prepare('DELETE FROM pending WHERE call=?').run(pending[0].call)
    return sessionId(pending[0].id)
  })
}
