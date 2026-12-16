export type Block =
  | { type: 'text'; text: string; cache?: boolean }
  | { type: 'image'; mime: string; data: string; cache?: boolean }
export type Message = {
  id: string
  role: 'user' | 'assistant' | 'tool'
  blocks: (
    | { type: 'reasoning'; text: string }
    | { type: 'call'; name: string; input: unknown; callID: string }
    | { type: 'result'; name: string; output: string; callID: string; error?: boolean }
    | Block
  )[]
  synthetic?: boolean
}
export type Transcript = {
  system: string[]
  messages: Message[]
  askUser: boolean
  source?: 'sqlite' | 'sidecar'
}
export type Kind = 'tool' | 'proactive' | 'final'
export type Hook = Record<string, any> & { hook_event_name: string; session_id: string }
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export type Model = {
  id: string
  name?: string
  contextWindow: number
  supportsImages: boolean
  efforts: Effort[]
  mapping?: 'effort' | 'thinking' | 'switch' | 'none'
}
export type Protocol =
  | 'chat'
  | 'responses'
  | 'anthropic'
  | 'minimax'
  | 'minimax-anthropic'
  | 'kimi'
  | 'gemini'
export type Provider = { id: string; name: string; baseURL: string; protocol: Protocol; models: Model[] }
export const MAX_TIMEOUT_MS = 600_000
export const MAX_HOOK_TIMEOUT_MS = MAX_TIMEOUT_MS - 3_000
export const MAX_RELAY_TIMEOUT_MS = MAX_TIMEOUT_MS - 1_000
export const MAX_MCP_TIMEOUT_MS = MAX_TIMEOUT_MS + 10_000
export type Selection = {
  mode: 'off' | 'tool' | 'hybrid' | 'proactive'
  reviewEverySteps: number
  midTurn: boolean
  provider?: string
  model?: string
  effort?: Effort
  timeoutMs: number
}
