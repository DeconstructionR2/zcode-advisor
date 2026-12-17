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

// The CLI and relay must agree on the event, session and required payload
// fields before opening a store.
export function parseEvent(json: string, expectedSession?: string): Hook {
  const hook = JSON.parse(json)
  if (!hook || typeof hook !== 'object' || !hookEvents.includes(hook.hook_event_name))
    throw Error('Invalid hook')
  const id = sessionId(hook.session_id)
  if (expectedSession && expectedSession !== id) throw Error('Invalid session')
  if (hook.hook_event_name === 'UserPromptSubmit' && typeof hook.prompt !== 'string')
    throw Error('Invalid prompt')
  if (
    hook.hook_event_name.includes('ToolUse') &&
    (typeof hook.tool_name !== 'string' ||
      !hook.tool_name ||
      typeof hook.tool_use_id !== 'string' ||
      !hook.tool_use_id)
  )
    throw Error('Invalid tool event')
  return hook
}
