import { z } from 'zod'
import { generateKeyPairSync, privateDecrypt } from 'node:crypto'
import { config, current, deleteProvider, saveProvider, secrets, select, providerSchema, usableKey } from '../core/config.ts'
import { consult, eligibilityOf, type Engine } from '../core/consultation.ts'
import { importProviders } from '../core/importer.ts'
import { canAdvise } from '../core/reasoning.ts'
import { sessionId } from '../core/state-ledger.ts'
import { readMain } from '../core/transcript-reader.ts'
import { actions, type View } from '../ui/contract.ts'
import { MAX_MCP_TIMEOUT_MS } from '../core/types.ts'

// App tool arguments may be recorded by host hooks. Only ciphertext crosses that
// boundary. The pair is made the first time it is needed, never while this
// module is being imported, so starting the service is not held up by RSA.
const makePair = () => generateKeyPairSync('rsa', { modulusLength: 3072 })
let made: { keys: ReturnType<typeof makePair>; jwk: JsonWebKey } | undefined
function keyPair() {
  if (!made) {
    const keys = makePair()
    made = { keys, jwk: keys.publicKey.export({ format: 'jwk' }) }
  }
  return made
}

export const tools = actions.map((action) => ({
  name: `advisor_${action}`,
  description: `Advisor panel: ${action}`,
  annotations: { readOnlyHint: ['history', 'state', 'original'].includes(action), destructiveHint: action === 'delete' },
  inputSchema: { type: 'object' as const, properties: {}, additionalProperties: true },
  _meta: { ui: { visibility: ['app'] }, timeoutMs: MAX_MCP_TIMEOUT_MS },
}))

export async function act(
  engine: Engine,
  id: string,
  action: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<View> {
  const { store, notify } = engine
  sessionId(id)
  let message: string | undefined
  let before: number | undefined
  let original: string | undefined
  switch (action) {
    case 'original':
      original = store.original(id, z.int().positive().parse(args.seq))
      break
    case 'state':
      break
    case 'history':
      before = z.int().positive().parse(args.before)
      break
    case 'select': {
      const { clearHalt, ...patch } = args
      const clear = z.boolean().optional().parse(clearHalt)
      select(store, id, patch.effort === null ? { ...patch, effort: undefined } : patch, { clearHalt: clear })
      break
    }
    case 'save': {
      // App calls also pass through host hooks; never send a literal credential through MCP.
      const ref = z
        .string()
        .regex(/^\$\{[A-Za-z_]\w*\}$/)
        .optional()
        .parse(args.credential || undefined)
      const sealed = z.string().max(1024).optional().parse(args.sealed)
      const credential = sealed
        ? privateDecrypt(
            { key: keyPair().keys.privateKey, oaepHash: 'sha256' },
            Buffer.from(sealed, 'base64'),
          ).toString('utf8')
        : ref
      const clearCredential = z.boolean().optional().parse(args.clearCredential)
      saveProvider(store, providerSchema.parse(args.provider), credential, clearCredential)
      message = '已保存供应商设置'
      break
    }
    case 'delete': {
      deleteProvider(store, z.string().min(1).max(256).parse(args.providerId), id)
      message = '已删除供应商'
      break
    }
    case 'import':
      message = importProviders(store)
      break
    case 'test': {
      const result = await consult(engine, id, 'test', { signal })
      // A test ended by the user's own edit or message did not fail to connect.
      const ended = ['superseded', 'steered', 'cancelled'].includes(result.outcome)
      message =
        result.outcome === 'connected' ? '连接成功' : ended ? '已取消' : `连接失败：${result.text}`
      break
    }
    default:
      throw Error('Unknown action')
  }
  if (['select', 'save', 'delete', 'import'].includes(action)) notify?.(id, 'changed')
  const c = config(store)
  const keys = secrets(store)
  const state = store.state(id)
  const selection = current(c, id)
  const eligibility = eligibilityOf(store, id, c, selection, state)
  if (action === 'test' && message === '连接成功') {
    const provider = c.providers.find((p) => p.id === selection.provider)
    const model = provider?.models.find((m) => m.id === selection.model)
    const main = id === 'draft' ? undefined : (readMain(store.home, id) ?? state.main)
    if (provider && model && !canAdvise(provider, model, selection.effort, main)) {
      message = '连接成功，但顾问与当前主模型没有独立的推理档位，实际咨询不可用。'
    }
  }
  const activeCooldown =
    state.reviewCooldown && state.reviewCooldown.until > Date.now() ? state.reviewCooldown : undefined
  const health = id === 'draft' ? undefined : store.reviewHealth(id, state.healthSinceSeq ?? 0)
  return {
    publicKey: keyPair().jwk,
    selection,
    eligibility,
    ...store.summary(id),
    original,
    providers: c.providers.map((p) => ({ ...p, hasKey: !!usableKey(keys[p.id]) })),
    history: store.history(id, before),
    busy: !!(state.busy || state.testing),
    source: state.source,
    finalNotice: state.finalNotice,
    reviewHalt: state.reviewHalt,
    reviewCooldownUntil: activeCooldown?.until,
    reviewCooldownReason: activeCooldown ? (activeCooldown.reason ?? 'timed_out') : undefined,
    reviewHealth: health && health.failed > 0 ? health : undefined,
    steps: state.steps,
    message,
  }
}
