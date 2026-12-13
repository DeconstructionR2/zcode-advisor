import { observe, owner } from './anchors.ts'
import { mount, selectionInfo } from '../src/ui/controls.ts'
import type { Call, View } from '../src/ui/contract.ts'

const css = `
:host{display:inline-flex;align-items:center;flex:0 1 auto;min-width:0;max-width:100%;position:relative;font:inherit}
#signal{
  --unit:var(--spacing,.25rem);
  display:inline-flex;align-items:center;gap:var(--unit);box-sizing:border-box;
  min-width:0;max-width:100%;
  min-block-size:calc(7 * var(--unit));padding:0 calc(2 * var(--unit));
  font:inherit;font-size:var(--text-ui-base,var(--ui-font-size,1rem));line-height:1.5;
  color:var(--color-foreground,CanvasText);background:transparent;border:1px solid transparent;
  border-radius:var(--radius-lg,.5rem);cursor:pointer;position:relative;
}
#signal.icon-only{padding:0;inline-size:calc(7 * var(--unit));justify-content:center}
#signal.icon-only span{display:none}
#signal.icon-only.issue::after{content:"";position:absolute;inset-block-start:3px;inset-inline-end:3px;inline-size:6px;block-size:6px;border-radius:999px;background:currentColor}
#signal:hover,#signal:focus-visible{background:var(--color-hover,ButtonFace)}
#signal.active{color:var(--color-primary,Highlight)}
#signal.issue{color:var(--color-warning,var(--color-foreground-subtle,GrayText))}
#signal svg{width:1.25em;height:1.25em;flex:none}
#signal:not(.active):not(.issue) svg{color:var(--color-foreground-subtle,GrayText)}
#signal span{max-width:var(--label-max,8em);text-overflow:ellipsis;white-space:nowrap;overflow:hidden}
#signal:focus-visible{outline:2px solid var(--color-primary,Highlight);outline-offset:1px}
#signal:has(+ #popover:popover-open){background:var(--color-hover,ButtonFace)}
#signal.busy svg{animation:review 1.25s ease-in-out infinite}
@keyframes review{50%{opacity:.38;transform:scale(.84)}}
@media(prefers-reduced-motion:reduce){#signal.busy svg{animation:none}#signal.busy{border:1px solid currentColor}}
#popover{position:fixed;inset:auto;margin:0;padding:0;box-sizing:border-box;width:min(350px,calc(100vw - 16px));max-height:min(660px,calc(100vh - 16px));overflow:auto;border:1px solid var(--color-border,ButtonBorder);background:var(--color-popover,Canvas);color:var(--color-foreground,CanvasText);border-radius:12px;box-shadow:0 8px 34px #0002;font:13px/1.5 system-ui}
`
type Descriptor = { port: number; token: string }
type Installation = { dispose: () => void; version: string }
const key = Symbol.for('zcode-advisor.installed')
export function install({ port, token }: Descriptor, version: string) {
  const scope = window as unknown as Record<symbol, Installation>
  if (scope[key]?.version === version) return
  scope[key]?.dispose()
  const controller = new AbortController()
  const { signal } = controller
  const base = `http://127.0.0.1:${port}`
  const headers = { Authorization: `Bearer ${token}` }
  const listeners = new Set<(session: string, event: string) => void>()
  const detach = observe(document, (trigger, id) => {
    const host = document.createElement('span')
    const shadow = host.attachShadow({ mode: 'closed' })
    shadow.innerHTML = `<style>${css}</style><button type="button" id="signal" aria-label="Advisor" aria-haspopup="dialog">
      <svg width="19" height="19" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round">
        <circle cx="12" cy="12" r="2.4"/><path d="M7.2 7.3a6.8 6.8 0 0 0 0 9.4m9.6 0a6.8 6.8 0 0 0 0-9.4M4.3 4.5a10.7 10.7 0 0 0 0 15m15.4 0a10.7 10.7 0 0 0 0-15"/>
      </svg><span>顾问</span></button><div id="popover" popover="auto" role="dialog" aria-label="顾问设置"><div></div></div>`
    const button = shadow.querySelector('button')!
    const badge = button.querySelector('span')!
    const pop = shadow.querySelector<HTMLElement>('#popover')!
    if ('commandForElement' in HTMLButtonElement.prototype) {
      button.setAttribute('commandfor', 'popover')
      button.setAttribute('command', 'toggle-popover')
    } else button.setAttribute('popovertarget', 'popover')
    let disposed = false
    function toolbar() {
      let branch: HTMLElement | null = host
      for (let i = 0; i < 6 && branch?.parentElement; i++) {
        const row: HTMLElement = branch.parentElement
        const left = branch.previousElementSibling as HTMLElement | null
        const rowStyle = window.getComputedStyle(row)
        if (left && rowStyle.display.includes('flex') && Number(window.getComputedStyle(left).flexGrow) > 0)
          return { row, left, right: branch }
        branch = row
      }
      return undefined
    }
    let observed: ReturnType<typeof toolbar>
    const resizer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => fit()) : undefined
    function watchLayout() {
      const next = toolbar()
      if (next?.row === observed?.row && next?.left === observed?.left && next?.right === observed?.right) return
      resizer?.disconnect()
      observed = next
      if (next && resizer) {
        resizer.observe(next.row)
        resizer.observe(next.left)
        resizer.observe(next.right)
        resizer.observe(trigger)
      }
    }
    function fit() {
      watchLayout()
      if (!observed) return
      const { row, left, right } = observed
      const rowWidth = row.clientWidth
      if (rowWidth <= 0) return
      const rowStyle = window.getComputedStyle(row)
      const gap = parseFloat(rowStyle.columnGap || rowStyle.gap) || 0
      const leftNeed = Math.max(
        left.scrollWidth,
        ...Array.from(left.children, (child) => child.getBoundingClientRect().width),
      )
      const rightWidth = right.getBoundingClientRect().width
      const selfWidth = host.getBoundingClientRect().width
      const otherRight = Math.max(0, rightWidth - selfWidth)
      const available = Math.floor(rowWidth - leftNeed - gap - otherRight - 4)
      if (available < 72) {
        button.classList.add('icon-only')
        button.style.removeProperty('--label-max')
      } else {
        button.classList.remove('icon-only')
        const labelBudget = Math.max(28, available - 40)
        if (labelBudget < 128) button.style.setProperty('--label-max', `${labelBudget}px`)
        else button.style.removeProperty('--label-max')
      }
    }
    function paint(view: View) {
      const { mode } = view.selection
      const { model, effective, eligibility } = selectionInfo(view)
      const enabled = mode !== 'off'
      const ready = enabled && eligibility === 'ready'
      const issue = enabled && !ready
      button.classList.toggle('active', ready)
      button.classList.toggle('issue', issue)
      button.classList.toggle('busy', view.busy)
      const name = model?.id ?? view.selection.model
      const modeLabel = mode[0].toUpperCase() + mode.slice(1)
      if (!enabled) {
        badge.textContent = '顾问'
        button.title = 'Advisor: Off'
      } else if (issue) {
        const reason =
          eligibility === 'missing_model' || eligibility === 'missing_key' ? '待配置' : '不可用'
        badge.textContent = `顾问 · ${reason}`
        button.title = `Advisor: ${reason}${name ? ` (${name})` : ''} (${modeLabel})`
      } else {
        badge.textContent = name ? `顾问 · ${name}` : '顾问'
        button.title = `Advisor: ${[name, effective].filter(Boolean).join(' · ')} (${modeLabel})`
      }
      if (view.busy) button.title += ' · Reviewing…'
      button.setAttribute('aria-label', button.title)
      fit()
    }
    let sequence = 0
    const call: Call = async (action, args = {}) => {
      if (disposed || owner(trigger) !== id) throw Error('Session changed')
      const n = ++sequence
      const response = await fetch(base + '/call', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        redirect: 'error',
        credentials: 'omit',
        body: JSON.stringify({ id, action, args }),
        signal,
      })
      if (!response.ok) throw Error('Advisor unavailable')
      const view: View = await response.json()
      if (!disposed && n === sequence) paint(view)
      return view
    }
    function position() {
      if (!pop.matches(':popover-open')) return
      const box = button.getBoundingClientRect()
      pop.style.left = Math.max(8, Math.min(box.left, innerWidth - pop.offsetWidth - 8)) + 'px'
      const above = box.top > innerHeight - box.bottom
      pop.style.maxHeight = `${Math.max(80, (above ? box.top : innerHeight - box.bottom) - 14)}px`
      pop.style.top = above ? 'auto' : `${box.bottom + 6}px`
      pop.style.bottom = above ? `${innerHeight - box.top + 6}px` : 'auto'
    }
    const controls = mount(pop.firstElementChild as HTMLElement, call, true)
    function receive(session: string, event: string) {
      if (session !== id && session !== '*' && event !== 'changed') return
      if (session === id && event.startsWith('consultation_'))
        button.classList.toggle('busy', event === 'consultation_started')
      void controls.refresh().catch(() => {
        button.title = 'Advisor: unavailable'
      })
    }
    listeners.add(receive)
    pop.addEventListener('toggle', () => {
      position()
      if (pop.matches(':popover-open')) receive(id, 'changed')
    })
    function onResize() {
      position()
      fit()
    }
    window.addEventListener('resize', onResize)
    queueMicrotask(fit)
    return {
      host,
      dispose: () => {
        disposed = true
        resizer?.disconnect()
        listeners.delete(receive)
        controls.dispose()
        window.removeEventListener('resize', onResize)
      },
    }
  })
  scope[key] = {
    version,
    dispose() {
      controller.abort()
      detach()
      delete scope[key]
    },
  }
  async function events() {
    while (!signal.aborted) {
      try {
        const r = await fetch(base + '/events', { headers, signal, redirect: 'error', credentials: 'omit' })
        if (!r.ok || !r.body) throw Error('Bridge unavailable')
        for (const listener of listeners) listener('*', 'changed')
        const reader = r.body.pipeThrough(new TextDecoderStream()).getReader()
        let buffer = ''
        while (!signal.aborted) {
          const { value, done } = await reader.read()
          if (done) break
          const parts = (buffer + value).split('\n\n')
          buffer = parts.pop()!
          for (const frame of parts) {
            const match = frame.match(/^event: (\w+)\ndata: (.+)$/)
            if (match) for (const listener of listeners) listener(JSON.parse(match[2]).sessionId, match[1])
          }
        }
      } catch {
        if (signal.aborted) return
      }
      await new Promise((resolve) => setTimeout(resolve, 2000))
    }
  }
  void events()
}
