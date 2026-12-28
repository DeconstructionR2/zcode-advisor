import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { act, tools } from './actions.ts'
import { bridge } from './bridge.ts'
import { composerLoader } from '../../widget/loader.ts'
import { startRelay } from '../hooks/relay.ts'
import { consumeBinding, resolveSubagentBinding } from '../hooks/binding.ts'
import { consult, unbound, unavailable, type Engine } from '../core/consultation.ts'
import { description } from '../core/prompts.ts'
import { debug } from '../core/debug.ts'
import { Store, sessionId } from '../core/state-ledger.ts'
import { MAX_MCP_TIMEOUT_MS } from '../core/types.ts'
import { version } from '../core/version.ts'

const advisor = {
  name: 'advisor',
  description,
  _meta: { timeoutMs: MAX_MCP_TIMEOUT_MS, 'anthropic/alwaysLoad': true },
  inputSchema: {
    type: 'object' as const,
    properties: {
      question: { type: 'string', maxLength: 4000 },
      _session_id: { type: 'string', description: 'Internal runtime field, omit' },
    },
    additionalProperties: false,
  },
}
const shutdown = new AbortController()
const server = new Server(
  { name: 'zcode-advisor', version },
  { capabilities: { tools: {}, resources: {} } },
)
const engine: Engine = { store: new Store() }
engine.store.pruneSafe()
const reply = (text: string) => ({ content: [{ type: 'text' as const, text }] })
const resource = { uri: 'ui://advisor/panel.html', name: 'Advisor', mimeType: 'text/html;profile=mcp-app' }
server.setRequestHandler(ListResourcesRequestSchema, () => ({ resources: [resource] }))
// resources/read carries no session id. Only a successful app call may mint a
// scoped read capability. Never list these URIs or accept a caller-supplied id.
const snapshots = new Map<string, { id: string; expires: number }>()
function issue(id: string) {
  for (const [uri, cap] of snapshots) if (cap.expires < Date.now()) snapshots.delete(uri)
  if (snapshots.size >= 256) snapshots.delete(snapshots.keys().next().value!)
  const uri = `advisor://snapshot/${randomUUID()}`
  snapshots.set(uri, { id, expires: Date.now() + 600000 })
  return uri
}
server.setRequestHandler(ReadResourceRequestSchema, async ({ params }, extra) => {
  if (params.uri === resource.uri)
    return {
      contents: [{ ...resource, text: readFileSync(new URL('./panel.html', import.meta.url), 'utf8') }],
    }
  const cap = snapshots.get(params.uri)
  if (!cap || cap.expires < Date.now()) throw Error('Unknown resource')
  cap.expires = Date.now() + 600000
  const view = await act(engine, cap.id, 'state', {}, extra.signal)
  return { contents: [{ uri: params.uri, mimeType: 'application/json', text: JSON.stringify(view) }] }
})
server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [advisor, ...tools] }))
server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
  const input = params.arguments ?? {}
  const meta = params._meta
  const metaRecord = meta as Record<string, unknown> | undefined
  const nested = metaRecord?.['com.zcode/request-context'] as Record<string, unknown> | undefined
  const host = (metaRecord?.session_id ?? nested?.session_id) as string | undefined
  const signal = AbortSignal.any([extra.signal, shutdown.signal])
  if (params.name !== 'advisor') {
    if (!tools.some((t) => t.name === params.name)) throw Error('Unknown tool')
    if (!host) return { ...reply('Missing ZCode session metadata.'), isError: true }
    try {
      const view = await act(engine, sessionId(host), params.name.slice('advisor_'.length), input, signal)
      return {
        content: [],
        structuredContent: {
          ...view,
          ...(params.name === 'advisor_state' ? { snapshot: issue(sessionId(host)) } : {}),
        },
      }
    } catch {
      return { ...reply('Advisor: check the configuration, endpoint and session binding.'), isError: true }
    }
  }
  const progressToken = meta?.progressToken
  let progress = 0
  const pulse = () => {
    if (progressToken !== undefined)
      void extra
        .sendNotification({
          method: 'notifications/progress',
          params: { progressToken, progress: ++progress, message: 'Consulting the advisor…' },
        })
        .catch(() => {})
  }
  const heartbeat = setInterval(pulse, 5000)
  try {
    if (host && input._session_id && host !== input._session_id) return reply(unbound().text)
    let boundInput: Record<string, unknown>
    try {
      boundInput = host
        ? { ...input, _session_id: sessionId(host) }
        : input._session_id !== undefined
          ? { ...input, _session_id: sessionId(input._session_id) }
          : input
    } catch {
      return reply(unbound().text)
    }
    const binding =
      consumeBinding(engine.store, boundInput) ??
      resolveSubagentBinding(engine.store, input, {
        sessionId: host,
        runtimeScope: nested?.runtime_scope ?? metaRecord?.runtime_scope,
        rootSessionId: nested?.root_session_id ?? metaRecord?.root_session_id,
        workspacePath: nested?.workspace_path ?? metaRecord?.workspace_path,
        spanId: nested?.span_id ?? metaRecord?.span_id,
      })
    if (!binding) return reply(unbound().text)
    pulse()
    const result = await consult(engine, binding.id, 'tool', {
      signal,
      question: typeof input.question === 'string' ? input.question : undefined,
      cwd: binding.cwd,
      ...(binding.subagent ? { subagent: binding.subagent } : {}),
    })
    return reply(result.text)
  } catch {
    return reply(unavailable().text)
  } finally {
    clearInterval(heartbeat)
  }
})
server.onclose = () => {
  shutdown.abort()
}
for (const name of ['SIGINT', 'SIGTERM'])
  process.once(name, () => {
    shutdown.abort()
    void server.close()
  })
try {
  await startRelay(engine, shutdown.signal)
} catch (err) {
  debug('relay', 'start_failed', err)
  process.stderr.write('Advisor relay unavailable; hooks will use the standalone dispatcher.\n')
}
try {
  const auto = process.argv.includes('--composer') && process.env.ZCODE_ADVISOR_COMPOSER !== '0'
  await bridge(engine, shutdown.signal, auto ? composerLoader(shutdown.signal) : undefined)
} catch (err) {
  debug('bridge', 'start_failed', err)
  process.stderr.write('Advisor widget bridge unavailable; use the Advisor panel.\n')
}
await server.connect(new StdioServerTransport())
