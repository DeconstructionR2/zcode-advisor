import { MAX_ENCODED } from '../core/artifact-loader.ts'
import { config, current, freeze, redactor } from '../core/config.ts'
import { secretKey } from '../core/redact.ts'
import {
  hasMedia,
  hiddenImageObject,
  isMedia,
  mediaJsonHint,
  redactHiddenImageJson,
} from '../core/transcript-reader.ts'
import { debug } from '../core/debug.ts'
import { digest, sessionId, type State, type Store } from '../core/state-ledger.ts'
import { guidance, reviewContext } from '../core/prompts.ts'
import { consult, finalDue, toolMode, midTurn, reviewing, type Engine } from '../core/consultation.ts'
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
const imageUrl = /^data:(image\/[\w.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i
type MediaImage = { mime: string; data: string }
type MediaHit = { image: MediaImage; useUrlMime: boolean }
type Clean = (text: string) => string
type Container = Record<string, unknown> | unknown[]
type PlainState = { changed: boolean }
type SanitizeState = { changed: boolean; remaining: number }
function imageData(value: unknown): MediaImage | undefined {
  if (typeof value !== 'string') return
  const match = value.match(imageUrl)
  return match ? { mime: match[1]!.toLowerCase(), data: match[2]! } : undefined
}
const pngMagic = Buffer.from('89504e470d0a1a0a', 'hex')
function imageKind(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 8).equals(pngMagic)) return 'image/png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (/^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6))) return 'image/gif'
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP')
    return 'image/webp'
}
// Only keep a screenshot payload the reader can actually decode; malformed or
// unsupported data URLs must be redacted instead of retaining a dead base64 copy.
function decodableImage(image: MediaImage): boolean {
  if (image.data.length % 4 !== 0) return false
  try {
    return imageKind(Buffer.from(image.data, 'base64')) === image.mime
  } catch {
    return false
  }
}
function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}
function setValue(out: Record<string, unknown>, key: string, value: unknown) {
  if (key === '__proto__')
    Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true })
  else out[key] = value
}
function declaredMime(part: Record<string, unknown>): string {
  const source = object(part.source)
  for (const value of [
    part.mime,
    part.mimeType,
    part.mediaType,
    source?.mimeType,
    source?.media_type,
  ])
    if (typeof value === 'string' && value) return value
  return ''
}
function strField(value: unknown): string {
  return typeof value === 'string' ? value : ''
}
function stdoutMedia(part: Record<string, unknown>): string | undefined {
  if (part.isImage !== true || typeof part.stdout !== 'string') return
  const compact = part.stdout.replace(/\s/g, '')
  return /^data:image\//i.test(compact) || compact.startsWith('zcode-artifact://')
    ? compact
    : undefined
}
// The reader extracts media only where it walks the payload. Resolve the same
// URL the reader's file() would use, and keep the declared MIME semantics so
// replay renders exactly what the live hook path renders.
function mediaHit(part: Record<string, unknown>): MediaHit | undefined {
  const stdout = stdoutMedia(part)
  if (stdout !== undefined) {
    if (!/^data:image\//i.test(stdout)) return
    const image = imageData(part.stdout) ?? imageData(stdout)
    return image && decodableImage(image) ? { image, useUrlMime: true } : undefined
  }
  if (!isMedia(part)) return
  const source = object(part.source)
  const metadata = object(part.metadata)
  const declared = declaredMime(part)
  if (metadata?.storageKind === 'local_ref') return
  const preview = object(metadata?.preview)?.text
  if (declared.toLowerCase().startsWith('text/') && typeof preview === 'string' && preview) return
  const raw =
    strField(part.base64) || strField(part.data) || strField(source?.data) || strField(part.blob)
  const direct =
    strField(part.dataUrl) || strField(part.url) || strField(part.content) || raw
  let url =
    strField(metadata?.artifactUri) ||
    strField(part.artifactUri) ||
    strField(source?.uri) ||
    strField(part.uri) ||
    direct
  if (/^data:/i.test(direct)) url = direct
  const image = imageData(url)
  if (!image || !decodableImage(image)) return
  const lower = declared.toLowerCase()
  if (lower && lower !== 'image/*' && lower !== image.mime) return
  return { image, useUrlMime: !lower || lower === 'image/*' }
}
// A data URL screenshot is rewritten to the raw-base64 media shape so the
// sidecar never stores the data URL while replay can still rebuild the image.
function canonicalImage(part: Record<string, unknown>, hit: MediaHit): Record<string, unknown> {
  const next: Record<string, unknown> = { ...part, type: 'image', data: hit.image.data }
  if (hit.useUrlMime) {
    next.mime = hit.image.mime
    next.mimeType = hit.image.mime
  }
  for (const key of ['dataUrl', 'url', 'uri', 'content', 'stdout', 'base64', 'blob'])
    if (typeof next[key] === 'string') delete next[key]
  if (typeof next.artifactUri === 'string') delete next.artifactUri
  const metadata = object(next.metadata)
  if (metadata && typeof metadata.artifactUri === 'string') {
    const copy = { ...metadata }
    delete copy.artifactUri
    next.metadata = copy
  }
  const source = object(next.source)
  if (source) {
    let changed = false
    const copy = { ...source }
    for (const key of ['data', 'blob'])
      if (imageData(source[key])) {
        delete copy[key]
        changed = true
      }
    if (typeof copy.uri === 'string') {
      delete copy.uri
      changed = true
    }
    if (changed) next.source = copy
  }
  return next
}
const binaryKey = /^(?:base64|blob|dataUrl)$/i
const binaryValue = /^[A-Za-z0-9+/]{64,}={0,2}$/
function isImageLikeObject(part: Record<string, unknown>): boolean {
  return (
    part.type === 'image' ||
    Boolean(strField(part.mime) || strField(part.mimeType) || strField(part.mediaType) || strField(part.media_type))
  )
}
function isBinaryString(child: string): boolean {
  return (
    /^data:/i.test(child) ||
    child.length >= 4096 ||
    binaryValue.test(child.replace(/\s+/g, ''))
  )
}
function cleanString(value: string, clean: Clean): string {
  const source =
    /^[\[{]/.test(value.trim()) && hiddenImageObject.test(value) ? redactHiddenImageJson(value) : value
  return clean(source)
}
function decodableRaw(declared: string, raw: string): boolean {
  const lower = declared.toLowerCase()
  if (raw.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) return false
  try {
    const kind = imageKind(Buffer.from(raw, 'base64'))
    if (!kind) return false
    return lower === 'image/*' || kind === lower
  } catch {
    return false
  }
}
// The reader consumes only the first populated raw carrier of an image part
// when no higher-priority URL or artifact reference is present, and only when
// that raw payload actually decodes to the declared image format.
function rawCarrier(part: Record<string, unknown>): string | undefined {
  if (!isMedia(part) || stdoutMedia(part) !== undefined) return
  const source = object(part.source)
  const metadata = object(part.metadata)
  const declared = declaredMime(part)
  if (metadata?.storageKind === 'local_ref') return
  const preview = object(metadata?.preview)?.text
  if (declared.toLowerCase().startsWith('text/') && typeof preview === 'string' && preview) return
  if (!/^image\/(?:png|jpeg|gif|webp|\*)$/i.test(declared)) return
  if (
    strField(metadata?.artifactUri) ||
    strField(part.artifactUri) ||
    strField(source?.uri) ||
    strField(part.uri) ||
    strField(part.dataUrl) ||
    strField(part.url) ||
    strField(part.content)
  )
    return
  for (const [key, value] of [
    ['base64', part.base64],
    ['data', part.data],
    ['source.data', source?.data],
    ['blob', part.blob],
  ] as const) {
    if (typeof value === 'string' && value) {
      if (
        value.startsWith('zcode-artifact://') ||
        /^data:/i.test(value) ||
        value.length > MAX_ENCODED ||
        !decodableRaw(declared, value)
      )
        return
      return key
    }
  }
}
function sanitizeText(
  value: string,
  clean: Clean,
  slot = true,
  depth = 0,
  state?: SanitizeState,
): unknown {
  if (!slot || depth > 16) {
    const cleaned = cleanString(value, clean)
    if (cleaned !== value && state) state.changed = true
    return cleaned
  }
  const trimmed = value.trim()
  const image = imageData(trimmed)
  if (image && decodableImage(image)) {
    if (state) state.changed = true
    return {
      type: 'image',
      mime: image.mime,
      mimeType: image.mime,
      data: clean(image.data),
    }
  }
  if (/^[\[{]/.test(trimmed) && mediaJsonHint.test(trimmed)) {
    try {
      const parsed = JSON.parse(trimmed)
      if (hasMedia(parsed)) {
        const sub: SanitizeState = { changed: false, remaining: state?.remaining ?? 4096 }
        const next = sanitizeMedia(parsed, clean, true, true, depth + 1, sub)
        if (state) state.remaining = sub.remaining
        if (sub.changed) {
          if (state) state.changed = true
          return JSON.stringify(next)
        }
        return value
      }
    } catch {
      /* Not structured media. */
    }
  }
  const cleaned = cleanString(value, clean)
  if (cleaned !== value && state) state.changed = true
  return cleaned
}
function sanitizeMedia(
  value: unknown,
  clean: Clean,
  jsonBinaries = false,
  slot = true,
  depth = 0,
  state: SanitizeState = { changed: false, remaining: 4096 },
): unknown {
  if (!slot || depth > 16 || --state.remaining < 0)
    return sanitizePlain(value, clean, jsonBinaries, state)
  if (typeof value === 'string') return sanitizeText(value, clean, slot, depth, state)
  if (Array.isArray(value))
    return value.map((item) => sanitizeMedia(item, clean, jsonBinaries, slot, depth + 1, state))
  if (!value || typeof value !== 'object') return value
  const part = value as Record<string, unknown>
  const stdout = stdoutMedia(part)
  if (stdout !== undefined) {
    if (/^data:image\//i.test(stdout)) {
      const image = imageData(part.stdout) ?? imageData(stdout)
      if (image && decodableImage(image)) {
        state.changed = true
        return {
          type: 'image',
          mime: image.mime,
          mimeType: image.mime,
          data: clean(image.data),
        }
      }
      return sanitizePlain(part, clean, jsonBinaries, state)
    }
    const out: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(part)) {
      if (key === 'isImage' || key === 'stdout') {
        setValue(out, key, child)
        continue
      }
      if (secretKey.test(key)) {
        setValue(out, key, '[REDACTED]')
        state.changed = true
        continue
      }
      if (
        jsonBinaries &&
        typeof child === 'string' &&
        (binaryKey.test(key) || (key === 'data' && isImageLikeObject(part))) &&
        isBinaryString(child)
      ) {
        setValue(out, key, '[media omitted]')
        state.changed = true
        continue
      }
      setValue(out, key, sanitizePlain(child, clean, jsonBinaries, state))
    }
    return out
  }
  const hit = mediaHit(part)
  if (hit) {
    state.changed = true
    const canonical = canonicalImage(part, hit)
    const out: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(canonical)) {
      if (key === 'data') {
        setValue(out, key, clean(hit.image.data))
        continue
      }
      if (secretKey.test(key)) {
        setValue(out, key, '[REDACTED]')
        continue
      }
      if (jsonBinaries && typeof child === 'string' && binaryKey.test(key) && isBinaryString(child)) {
        setValue(out, key, '[media omitted]')
        continue
      }
      setValue(out, key, sanitizePlain(child, clean, jsonBinaries, state))
    }
    return out
  }
  const carrier = rawCarrier(part)
  const mediaLike = isMedia(part)
  let preSanitizedText: unknown
  let hasPreSanitizedText = false
  let slots: Set<string> | undefined
  if (!mediaLike) {
    slots = new Set()
    if (part.type === 'text' && typeof part.text === 'string') {
      preSanitizedText = sanitizeText(part.text, clean, true, depth + 1, state)
      hasPreSanitizedText = true
      if (typeof preSanitizedText !== 'string') {
        state.changed = true
        return preSanitizedText
      }
      slots.add('text')
    } else if (part.type === 'resource') slots.add('resource')
    else if (Array.isArray(part.images)) slots.add('images')
    else {
      const emptyContent = Array.isArray(part.content) && !part.content.length
      const content = emptyContent ? part.structuredContent : part.content
      const present = (candidate: unknown) => candidate !== null && candidate !== undefined
      if (present(content)) slots.add(emptyContent ? 'structuredContent' : 'content')
      else if (present(part.output)) slots.add('output')
      else if (present(part.result)) slots.add('result')
      else if (present(part.text)) slots.add('text')
      else if (present(part.pages)) slots.add('pages')
      if (part.attachments) slots.add('attachments')
      if (part.artifacts) slots.add('artifacts')
    }
  }
  const out: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(part)) {
    if (secretKey.test(key)) {
      setValue(out, key, '[REDACTED]')
      state.changed = true
      continue
    }
    if (carrier === key && typeof child === 'string') {
      const cleaned = clean(child)
      if (cleaned !== child) state.changed = true
      setValue(out, key, cleaned)
      continue
    }
    if (carrier === 'source.data' && key === 'source') {
      const sourceObj = object(child)
      if (!sourceObj) {
        setValue(out, key, sanitizePlain(child, clean, jsonBinaries, state))
        continue
      }
      const sourceOut: Record<string, unknown> = {}
      for (const [sk, sv] of Object.entries(sourceObj)) {
        if (sk === 'data' && typeof sv === 'string') {
          const cleaned = clean(sv)
          if (cleaned !== sv) state.changed = true
          setValue(sourceOut, sk, cleaned)
          continue
        }
        if (secretKey.test(sk)) {
          setValue(sourceOut, sk, '[REDACTED]')
          state.changed = true
          continue
        }
        if (
          jsonBinaries &&
          typeof sv === 'string' &&
          binaryKey.test(sk) &&
          isBinaryString(sv)
        ) {
          setValue(sourceOut, sk, '[media omitted]')
          state.changed = true
          continue
        }
        setValue(sourceOut, sk, sanitizePlain(sv, clean, jsonBinaries, state))
      }
      setValue(out, key, sourceOut)
      continue
    }
    if (hasPreSanitizedText && key === 'text') {
      setValue(out, key, preSanitizedText)
      continue
    }
    if (
      jsonBinaries &&
      typeof child === 'string' &&
      (binaryKey.test(key) || (key === 'data' && isImageLikeObject(part))) &&
      isBinaryString(child)
    ) {
      setValue(out, key, '[media omitted]')
      state.changed = true
      continue
    }
    setValue(
      out,
      key,
      sanitizeMedia(child, clean, jsonBinaries, Boolean(slots?.has(key)), depth + 1, state),
    )
  }
  return out
}
function sanitizePlain(
  value: unknown,
  clean: Clean,
  redactBinaries = false,
  state?: PlainState,
): unknown {
  if (typeof value === 'string') {
    const cleaned = cleanString(value, clean)
    if (cleaned !== value && state) state.changed = true
    return cleaned
  }
  if (!value || typeof value !== 'object') return value
  // JSON.stringify/JSON.parse recursion dies past a few thousand levels on
  // older V8; cap copies far below that so record() can always serialize.
  const plainDepthLimit = 200
  const root: Container = Array.isArray(value) ? [] : {}
  const stack: { from: Container; to: Container; depth: number }[] = [
    { from: value as Container, to: root, depth: 0 },
  ]
  while (stack.length) {
    const { from, to, depth } = stack.pop()!
    if (Array.isArray(from)) {
      const target = to as unknown[]
      for (let i = 0; i < from.length; i++) {
        const child = from[i]
        if (typeof child === 'string') {
          const cleaned = cleanString(child, clean)
          if (cleaned !== child && state) state.changed = true
          target[i] = cleaned
        } else if (child && typeof child === 'object') {
          if (depth >= plainDepthLimit) {
            target[i] = '[depth omitted]'
            if (state) state.changed = true
            continue
          }
          const next: Container = Array.isArray(child) ? [] : {}
          target[i] = next
          stack.push({ from: child as Container, to: next, depth: depth + 1 })
        } else target[i] = child
      }
    } else {
      const target = to as Record<string, unknown>
      const imageLike = redactBinaries && isImageLikeObject(from)
      for (const [key, child] of Object.entries(from)) {
        if (secretKey.test(key)) {
          setValue(target, key, '[REDACTED]')
          if (state) state.changed = true
          continue
        }
        if (
          redactBinaries &&
          typeof child === 'string' &&
          (binaryKey.test(key) || (key === 'data' && imageLike)) &&
          isBinaryString(child)
        ) {
          setValue(target, key, '[media omitted]')
          if (state) state.changed = true
          continue
        }
        if (typeof child === 'string') {
          const cleaned = cleanString(child, clean)
          if (cleaned !== child && state) state.changed = true
          setValue(target, key, cleaned)
        } else if (child && typeof child === 'object') {
          if (depth >= plainDepthLimit) {
            setValue(target, key, '[depth omitted]')
            if (state) state.changed = true
            continue
          }
          const next: Container = Array.isArray(child) ? [] : {}
          setValue(target, key, next)
          stack.push({ from: child as Container, to: next, depth: depth + 1 })
        } else setValue(target, key, child)
      }
    }
  }
  return root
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
  const line = JSON.stringify({
    hook_event_name: sanitizePlain(hook_event_name, clean),
    session_id: sanitizePlain(session_id, clean),
    model: sanitizePlain(model, clean),
    prompt: sanitizePlain(prompt, clean),
    tool_name: sanitizePlain(tool_name, clean),
    tool_use_id: sanitizePlain(tool_use_id, clean),
    tool_input: sanitizePlain(tool_input, clean, true),
    tool_response: sanitizeMedia(tool_response, clean, true),
    error: sanitizePlain(error, clean),
    last_assistant_message: sanitizePlain(last_assistant_message, clean),
  })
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
        (busy?.kind === 'proactive' || busy?.kind === 'tool') &&
        busy.turn === state.turn && (busy.reserved || busy.compacted)
      ) {
        state.finalNotice = 'busy'
        return { shouldRecord: true, due: false, missedFinal: true }
      }
      return { shouldRecord: true, due: finalDue(state) }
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
