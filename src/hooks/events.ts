import { sessionId } from '../core/state-ledger.ts'
import type { Hook } from '../core/types.ts'

export const hookEvents: readonly string[] = Object.freeze([
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'Stop',
])

// The CLI and relay must agree on the event and session before opening a store.
export function parseEvent(json: string, expectedSession?: string): Hook {
  const hook = JSON.parse(json)
  if (!hook || !hookEvents.includes(hook.hook_event_name)) throw Error('Invalid hook')
  const id = sessionId(hook.session_id)
  if (expectedSession && expectedSession !== id) throw Error('Invalid session')
  return hook
}
