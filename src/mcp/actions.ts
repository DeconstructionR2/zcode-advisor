import { z } from 'zod'
import { generateKeyPairSync, privateDecrypt } from 'node:crypto'

// App tool arguments may be recorded by host hooks. Only ciphertext crosses that boundary.
const keysForRun = generateKeyPairSync('rsa', { modulusLength: 3072 })
const publicKey = keysForRun.publicKey.export({ format: 'jwk' })
import { config, current, saveProvider, secrets, resolveKey, select, providerSchema } from '../core/config.ts'
import { consult, type Engine } from '../core/consultation.ts'
import { importProviders } from '../core/importer.ts'
import { sessionId } from '../core/state-ledger.ts'
import { actions, type View } from '../ui/contract.ts'

export const tools = actions.map((action) => ({
  name: `advisor_${action}`,
  description: `Advisor panel: ${action}`,
  annotations: { readOnlyHint: action === 'history' || action === 'state', destructiveHint: false },
  inputSchema: { type: 'object' as const, properties: {}, additionalProperties: true },
  _meta: { ui: { visibility: ['app'] }, timeoutMs: 190000 },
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
  switch (action) {
    case 'state':
      break
    case 'history':
      before = z.int().positive().parse(args.before)
      break
    case 'select':
      select(store, id, args.effort === null ? { ...args, effort: undefined } : args)
      break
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
            { key: keysForRun.privateKey, oaepHash: 'sha256' },
            Buffer.from(sealed, 'base64'),
          ).toString('utf8')
        : ref
      saveProvider(store, providerSchema.parse(args.provider), credential)
      message = '已保存供应商设置'
      break
    }
    case 'import':
      message = importProviders(store)
      break
    case 'test': {
      const result = await consult(engine, id, 'test', { signal })
      message = result.outcome === 'connected' ? '连接成功' : `连接失败：${result.text}`
      break
    }
    default:
      throw Error('Unknown action')
  }
  if (['select', 'save', 'import'].includes(action)) notify?.(id, 'changed')
  const c = config(store)
  const keys = secrets(store)
  const state = store.state(id)
  return {
    publicKey,
    selection: current(c, id),
    providers: c.providers.map((p) => ({ ...p, hasKey: !!resolveKey(keys[p.id]) })),
    history: store.history(id, before),
    busy: !!(state.busy || state.testing),
    source: state.source,
    steps: state.steps,
    message,
  }
}
