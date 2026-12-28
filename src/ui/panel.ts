import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps'
import type { Call, View } from './contract.ts'
import { mount } from './controls.ts'
import { MAX_MCP_TIMEOUT_MS } from '../core/types.ts'
import { version } from '../core/version.ts'

const root = document.getElementById('app')!
const app = new App(
  { name: 'zcode-advisor', version },
  { availableDisplayModes: ['fullscreen'] },
  { autoResize: false },
)
const lifetime = new AbortController()
let controls: ReturnType<typeof mount> | undefined
let timer: number | undefined

document.title = '顾问 · ZCode'
const style = document.createElement('style')
style.textContent = `
  :root { color-scheme:light dark; background:var(--color-background-primary, Canvas); color:var(--color-text-primary, CanvasText); scrollbar-width:thin; scrollbar-color:var(--color-border, var(--color-border-primary, ButtonBorder)) transparent }
  :root[data-theme=dark] { color-scheme:dark }
  :root[data-theme=light] { color-scheme:light }
  body { margin:0; font:var(--font-text-md-size, 14px)/1.5 var(--font-sans, system-ui, sans-serif) }
  #app > p { margin:16px }
`
document.head.append(style)
const notice = document.createElement('p')
notice.setAttribute('role', 'status')
notice.textContent = '正在连接顾问服务…'
root.append(notice)

function applyContext(context: ReturnType<typeof app.getHostContext>) {
  if (context?.theme) applyDocumentTheme(context.theme)
  if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables)
}

let snapshot: string | undefined
let lastBusy = false
const call: Call = async (action, args) => {
  // Some SDK versions retain the abort listener after a successful call. Don't let
  // every completed poll retain its payload or emit a cancellation during teardown.
  const request = new AbortController()
  const cancel = () => request.abort()
  lifetime.signal.addEventListener('abort', cancel, { once: true })
  try {
    // Poll a session-bound read resource, not an approval-gated tool. On
    // expiration or failure only a manual refresh may request access again.
    if (snapshot && action === 'state') {
      try {
        const { contents } = await app.readServerResource({ uri: snapshot }, { signal: request.signal })
        if (!('text' in contents[0])) throw Error('Invalid state')
        const view = JSON.parse(contents[0].text) as View
        lastBusy = view.busy
        return view
      } catch (error) {
        snapshot = undefined
        throw error
      }
    }
    const result = await app.callServerTool(
      { name: `advisor_${action}`, arguments: args ?? {} },
      { signal: request.signal, timeout: action === 'test' ? MAX_MCP_TIMEOUT_MS : 60000 },
    )
    // structuredContent is `unknown` to ext-apps; the advisor_* tools return the View.
    const data = result.structuredContent as View | undefined
    if (
      result.isError ||
      !data?.selection ||
      !Array.isArray(data.providers) ||
      !Array.isArray(data.history)
    ) {
      throw Error('顾问服务未返回有效状态')
    }
    if (typeof data.snapshot === 'string' && app.getHostCapabilities()?.serverResources)
      snapshot = data.snapshot
    const view = data as View
    lastBusy = view.busy
    return view
  } finally {
    lifetime.signal.removeEventListener('abort', cancel)
  }
}

function schedule() {
  window.clearTimeout(timer)
  if (lifetime.signal.aborted) return
  timer = window.setTimeout(poll, lastBusy ? 1500 : 3000)
}
function poll() {
  if (snapshot && !document.hidden) void controls?.refresh().finally(schedule)
  else schedule()
}
function dispose() {
  window.clearTimeout(timer)
  lifetime.abort()
  controls?.dispose()
  controls = undefined
}
app.onhostcontextchanged = applyContext
app.onteardown = async () => {
  dispose()
  return {}
}
window.addEventListener('pagehide', dispose, { once: true, signal: lifetime.signal })

async function connect() {
  await app.connect()
  if (lifetime.signal.aborted) return
  applyContext(app.getHostContext())
  if (!app.getHostCapabilities()?.serverTools) {
    notice.textContent = '此宿主不支持从面板调用插件工具。请使用 ZCode 桌面端的本地会话。'
    return
  }
  controls = mount(root, call, false)
  document.addEventListener('visibilitychange', poll, { signal: lifetime.signal })
  window.addEventListener('focus', poll, { signal: lifetime.signal })
  schedule()
}
void connect().catch(() => {
  if (!lifetime.signal.aborted)
    notice.textContent = '无法连接顾问服务。请检查插件是否启用，然后重新打开面板。'
})
