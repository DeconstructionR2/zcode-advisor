import { MIN_REDACTED_SECRET_LENGTH } from './config.ts'
import { debug } from './debug.ts'
import { post } from './network.ts'
import { isAutoThinking, reasoning } from './reasoning.ts'
import type { Block, Effort, Model, Protocol, Provider } from './types.ts'

export { distinctEffort } from './reasoning.ts'
export type RequestOptions = { disableThinking?: boolean }

type Prompt = { system: string; blocks: Block[] }
type Advice = {
  text: string
  usage: { input: number; output: number; cached: number }
  usageReported?: boolean
  truncated?: boolean
}
type Failure =
  | 'rate_limited'
  | 'overflow'
  | 'timeout'
  | 'cancelled'
  | 'unavailable'
  | 'empty_response'
  | 'failed'
  | 'withheld'

/**
 * baseURL is an API prefix, not an origin to which we always add /v1.
 * Chat (including Kimi/MiniMax) and Responses: include the version in the
 * prefix, e.g. /v1. Messages: use the service root, e.g. /anthropic for
 * MiniMax; we append /v1/messages once. Gemini: include /v1beta or /v1;
 * a bare origin defaults to /v1beta. Never put credentials in the URL.
 */
function endpoint({ baseURL, protocol }: Provider, model: string): URL {
  if (!/^https?:\/\/[^/]/i.test(baseURL) || /[\\\s?#]/.test(baseURL)) throw new Error('unavailable')
  const url = new URL(baseURL)
  const prefix = url.pathname.replace(/\/+$/, '')
  switch (protocol) {
    case 'anthropic':
    case 'minimax-anthropic':
      url.pathname = prefix.replace(/\/messages$/, '').replace(/\/v1$/, '') + '/v1/messages'
      break
    case 'gemini': {
      const base = prefix.replace(/\/(?:models|tunedModels)(?:\/[^/]+)?$/, '') || '/v1beta'
      const collection = model.startsWith('tunedModels/') ? 'tunedModels' : 'models'
      const id = model.replace(/^(?:models|tunedModels)\//, '')
      if (!id) throw new Error('unavailable')
      url.pathname = `${base}/${collection}/${encodeURIComponent(id)}:generateContent`
      break
    }
    case 'chat':
    case 'minimax':
    case 'kimi':
    case 'responses':
      url.pathname =
        prefix.replace(/\/(?:chat\/completions|responses)$/, '') +
        (protocol === 'responses' ? '/responses' : '/chat/completions')
      break
    default:
      throw new Error('unavailable')
  }
  return url
}

function auth(protocol: Protocol, key: string): Record<string, string> {
  if (protocol === 'gemini') return { 'x-goog-api-key': key }
  if (protocol === 'anthropic' || protocol === 'minimax-anthropic') {
    return { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
  }
  return { authorization: `Bearer ${key}` }
}

function payload(
  protocol: Protocol,
  model: Model,
  effort: Effort | undefined,
  prompt: Prompt,
  requestOptions?: RequestOptions,
) {
  const { system } = prompt
  const blocks = prompt.blocks.filter((b) => (b.type === 'image' ? model.supportsImages : b.text.length > 0))
  if (!blocks.length) throw new Error('unavailable')
  const options =
    requestOptions?.disableThinking &&
    (protocol === 'anthropic' || protocol === 'minimax-anthropic') &&
    model.mapping !== 'none' &&
    model.efforts.length > 0 &&
    !isAutoThinking(model.id)
      ? { thinking: { type: 'disabled' } }
      : reasoning(protocol, model, effort)
  if (protocol === 'gemini') {
    const parts = blocks.map((b) =>
      b.type === 'text' ? { text: b.text } : { inlineData: { mimeType: b.mime, data: b.data } },
    )
    return {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts }],
      ...options,
    }
  }
  const base = { model: model.id, stream: false }
  if (protocol === 'anthropic' || protocol === 'minimax-anthropic') {
    // Messages permits at most four explicit breakpoints. Prefer recent
    // transcript boundaries, never infer one from the changing closing note.
    let skip = blocks.filter((b) => b.cache).length - 4
    const content = blocks.map((b) => {
      const part =
        b.type === 'text'
          ? { type: 'text', text: b.text }
          : { type: 'image', source: { type: 'base64', media_type: b.mime, data: b.data } }
      return b.cache && skip-- <= 0 ? { ...part, cache_control: { type: 'ephemeral' } } : part
    })
    return { ...base, system, messages: [{ role: 'user', content }], max_tokens: 8192, ...options }
  }
  const responses = protocol === 'responses'
  const content = blocks.map((b) => {
    if (b.type === 'text') return { type: responses ? 'input_text' : 'text', text: b.text }
    const url = `data:${b.mime};base64,${b.data}`
    return responses ? { type: 'input_image', image_url: url } : { type: 'image_url', image_url: { url } }
  })
  const user = { role: 'user', content }
  if (responses) return { ...base, store: false, instructions: system, input: [user], ...options }
  return {
    ...base,
    messages: [{ role: 'system', content: system }, user],
    ...(protocol === 'minimax' && { reasoning_split: true }),
    ...options,
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}
function list(value: unknown) {
  return Array.isArray(value) ? value.map(record) : []
}
function string(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function errorDetail(data: Record<string, unknown>, raw: string): string {
  const base = record(data.base_resp)
  const err = record(data.error)
  return (
    [err.code, err.type, err.status, err.message, data.message, data.error, base.status_msg]
      .map(string)
      .join(' ')
      .trim()
      .slice(0, 8192) || raw.slice(0, 8192)
  )
}

export function unavailableStatus(status: unknown): status is 401 | 403 | 404 {
  return status === 401 || status === 403 || status === 404
}

export function transientStatus(status: unknown): status is 408 | 429 | 502 | 503 | 504 {
  return status === 408 || status === 429 || status === 502 || status === 503 || status === 504
}

function failure(status: number, data: Record<string, unknown>, raw: string): Failure | undefined {
  if (unavailableStatus(status)) return 'unavailable'
  const base = record(data.base_resp)
  const code = typeof base.status_code === 'string' ? Number(base.status_code) : (base.status_code ?? 0)
  if (typeof code !== 'number') return 'failed'
  if (
    status >= 200 &&
    status < 300 &&
    !data.error &&
    code === 0 &&
    data.type !== 'error' &&
    data.status !== 'failed'
  )
    return
  const detail = errorDetail(data, raw)
  if ([1004, 1008, 2049, 1400010161].includes(code)) return 'unavailable'
  if (
    status === 429 ||
    [1002, 2056, 2067].includes(code) ||
    /rate[ _-]?limit|resource_exhausted/i.test(detail)
  )
    return 'rate_limited'
  if (
    status === 408 ||
    status === 504 ||
    code === 2066 ||
    /deadline_exceeded|request[ _-]?timeout/i.test(detail)
  )
    return 'timeout'
  if (
    status === 413 ||
    /context[ _-]?(?:length|window|limit|overflow)|(?:prompt|input|request)[ _-](?:is[ _-])?too[ _-](?:long|large)|exceeded model token limit|model max length exceeded|prompt exceeds max|token count.*exceeds/i.test(
      detail,
    )
  )
    return 'overflow'
  if (/authentication|invalid[ _-]?api[ _-]?key|unauthorized|permission_denied|model_not_found/i.test(detail))
    return 'unavailable'
  if (
    [1026, 1027].includes(code) ||
    /content[ _-]?(?:filter|policy)|safety[ _-]?filter|\brefusal\b/i.test(detail)
  )
    return 'withheld'
  return 'failed'
}

// A provider may resolve an unversioned alias to a dated snapshot. Never
// accept a different variant (e.g. -mini) or a change to a pinned snapshot.
function matchesModel(requested: string, actual: unknown): boolean {
  if (actual == null) return true // Some compatible APIs omit the model.
  const normalize = (id: string) => id.toLowerCase().replace(/^models\//, '')
  const expected = normalize(requested)
  const returned = normalize(string(actual))
  if (expected === returned) return true
  const base = expected.replace(/-latest$/, '')
  if (/-\d{4}-?\d\d-?\d\d$/.test(base)) return false
  return (
    base === returned.replace(/-\d{4}-?\d\d-?\d\d$/, '') ||
    (base.startsWith('gemini-') && base === returned.replace(/-\d{3}$/, ''))
  )
}

/** Input is total prompt tokens (including cache reads and writes); cached
 * is the read subset. Gemini bills thought tokens separately from candidates. */
function parse(protocol: Protocol, model: string, status: number, body: string, retryAfterMs?: number): Advice {
  let data: Record<string, unknown> = {}
  let parsed = false
  try {
    const value: unknown = JSON.parse(body)
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      data = value as Record<string, unknown>
      parsed = true
    }
  } catch {
    /* Non-JSON HTTP failures still carry a status. */
  }
  const error = failure(status, data, body)
  // Diagnostics name the protocol, the normalized failure and the status only:
  // never the body, the model, the key or a provider message.
  if (error) {
    debug(`provider.${protocol}`, error, { code: status })
    const err = new Error(error)
    if (unavailableStatus(status) || transientStatus(status)) Object.assign(err, { httpStatus: status })
    if (retryAfterMs !== undefined && (error === 'rate_limited' || transientStatus(status))) {
      Object.assign(err, { retryAfterMs })
    }
    if (error === 'failed' && status === 400 && /max[_ ]?(?:output[_ ]?)?tokens/i.test(errorDetail(data, body))) {
      Object.assign(err, { retryableMaxTokens: true })
    }
    throw err
  }
  if (!parsed) {
    debug(`provider.${protocol}`, 'parse_failed')
    throw new Error('failed')
  }
  if (!matchesModel(model, data.model) || !matchesModel(model, data.modelVersion)) {
    debug(`provider.${protocol}`, 'model_mismatch')
    throw new Error('unavailable')
  }
  const usage = record(data.usage)
  let usageReported = false
  function count(value: unknown): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return 0
    usageReported = true
    return value
  }
  let truncated = false
  let recognized = false
  let text: string
  let input: number
  let output: number
  let cached: number
  if (protocol === 'gemini') {
    const candidates = list(data.candidates)
    const candidate = candidates[0]
    recognized = Array.isArray(data.candidates) && candidates.length > 0
    const finish = candidate?.finishReason
    if (
      record(data.promptFeedback).blockReason ||
      ['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY'].includes(
        string(finish),
      )
    ) {
      throw new Error('withheld')
    }
    truncated = finish === 'MAX_TOKENS'
    if (finish && finish !== 'STOP' && !truncated) {
      debug(`provider.${protocol}`, 'parse_failed')
      throw new Error('failed')
    }
    text = list(record(candidate?.content).parts)
      .filter((p) => !p.thought)
      .map((p) => string(p.text))
      .join('')
    const meta = record(data.usageMetadata)
    input = count(meta.promptTokenCount)
    output = count(meta.candidatesTokenCount) + count(meta.thoughtsTokenCount)
    cached = count(meta.cachedContentTokenCount)
  } else if (protocol === 'anthropic' || protocol === 'minimax-anthropic') {
    if (data.stop_reason === 'model_context_window_exceeded') throw new Error('overflow')
    const parts = list(data.content)
    recognized = Array.isArray(data.content) || typeof data.stop_reason === 'string'
    if (data.stop_reason === 'refusal' || parts.some((p) => p.type === 'refusal')) throw new Error('withheld')
    truncated = data.stop_reason === 'max_tokens'
    text = parts
      .filter((p) => p.type === 'text')
      .map((p) => string(p.text))
      .join('')
    cached = count(usage.cache_read_input_tokens)
    input = count(usage.input_tokens) + count(usage.cache_creation_input_tokens) + cached
    output = count(usage.output_tokens)
  } else if (protocol === 'responses') {
    const reason = record(data.incomplete_details).reason
    const parts = list(data.output)
      .filter((p) => p.type === 'message')
      .flatMap((p) => list(p.content))
    recognized = Array.isArray(data.output) || typeof data.status === 'string' || typeof data.output_text === 'string'
    if (reason === 'content_filter' || parts.some((p) => p.type === 'refusal')) throw new Error('withheld')
    truncated = data.status === 'incomplete' && reason === 'max_output_tokens'
    if (data.status && data.status !== 'completed' && !truncated) {
      debug(`provider.${protocol}`, 'parse_failed')
      throw new Error('failed')
    }
    text =
      string(data.output_text) ||
      parts
        .filter((p) => p.type === 'output_text')
        .map((p) => string(p.text))
        .join('')
    input = count(usage.input_tokens)
    output = count(usage.output_tokens)
    cached = count(record(usage.input_tokens_details).cached_tokens)
  } else {
    const choices = list(data.choices)
    const choice = choices[0]
    recognized = Array.isArray(data.choices) && choices.length > 0
    const { content, refusal } = record(choice?.message)
    const parts = list(content)
    if (refusal || choice?.finish_reason === 'content_filter' || parts.some((p) => p.type === 'refusal'))
      throw new Error('withheld')
    truncated = choice?.finish_reason === 'length'
    text =
      string(content) ||
      parts
        .filter((p) => p.type === 'text')
        .map((p) => string(p.text))
        .join('')
    text = text.replace(/^\s*<think>[\s\S]*?(?:<\/think>|$)/i, '')
    input = count(usage.prompt_tokens)
    output = count(usage.completion_tokens)
    cached = count(
      record(usage.prompt_tokens_details).cached_tokens ??
        usage.cached_tokens ??
        usage.prompt_cache_hit_tokens,
    )
  }
  if (!text.trim()) {
    if (recognized) {
      debug(`provider.${protocol}`, 'empty_response')
      const meta: { truncated?: boolean; usage?: Advice['usage'] } = {}
      if (truncated) meta.truncated = true
      if (usageReported) meta.usage = { input, output, cached }
      throw Object.assign(new Error('empty_response'), meta)
    }
    debug(`provider.${protocol}`, 'parse_failed')
    throw new Error('failed')
  }
  return { text: text.trim(), usage: { input, output, cached }, usageReported, ...(truncated && { truncated: true }) }
}

/** Caller owns the whole-call deadline: pass AbortSignal.timeout(ms) or
 * combine it with the caller's cancellation signal using AbortSignal.any. */
export async function request(
  provider: Provider,
  model: Model,
  effort: Effort | undefined,
  key: string,
  prompt: Prompt,
  signal: AbortSignal,
  options?: RequestOptions,
): Promise<Advice> {
  const { protocol } = provider
  const modelId = model.id
  let response
  try {
    signal.throwIfAborted()
    if (!key.trim() || /[\r\n]/.test(key) || !model.id.trim()) throw new Error('unavailable')
    const url = endpoint(provider, model.id)
    const body = JSON.stringify(payload(provider.protocol, model, effort, prompt, options))
    response = await post(url, auth(provider.protocol, key), body, signal, provider.baseURL)
    signal.throwIfAborted()
  } catch (err) {
    // Never forward a transport message, URL, headers, abort reason or cause.
    if (signal.aborted) {
      const reason = signal.reason
      throw new Error(
        reason?.name === 'TimeoutError' || reason?.message === 'timeout' || reason === 'timeout'
          ? 'timeout'
          : 'cancelled',
      )
    }
    if (record(err).code === 'ETIMEDOUT' || record(err).message === 'timeout') throw new Error('timeout')
    throw new Error(record(err).message === 'failed' ? 'failed' : 'unavailable')
  }
  const result = parse(protocol, modelId, response.status, response.body, response.retryAfterMs)
  // A placeholder key of a local gateway (local, test, none) is an ordinary
  // word: only a reply that is exactly the key echoes it. A real key is a leak
  // wherever it appears.
  if ((key.length >= MIN_REDACTED_SECRET_LENGTH && result.text.includes(key)) || result.text.trim() === key)
    throw new Error('failed')
  return result
}
