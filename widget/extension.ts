import { observe, owner } from './anchors.ts'
import { mount, selectionInfo } from '../src/ui/controls.ts'
import { reviewWarning } from '../src/ui/ledger.ts'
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
  transition:background-color 120ms ease-out,color 120ms ease-out,border-color 120ms ease-out;
}
#signal.icon-only{padding:0;inline-size:calc(7 * var(--unit));justify-content:center}
#signal.icon-only .label-slot{display:none}
#signal.icon-only.issue::after{content:"";position:absolute;inset-block-start:3px;inset-inline-end:3px;inline-size:6px;block-size:6px;border-radius:999px;background:currentColor}
#signal:hover,#signal:focus-visible{background:var(--color-hover,ButtonFace)}
#signal.active{color:var(--color-primary,Highlight)}
#signal.issue{color:var(--color-warning,var(--color-foreground-subtle,GrayText))}
#signal svg{width:1.25em;height:1.25em;flex:none}
#signal:not(.active):not(.issue) svg{color:var(--color-foreground-subtle,GrayText)}
.label-slot{position:relative;display:inline-flex;align-items:center;height:1.3em;min-width:0;max-width:var(--label-max,8em);overflow:hidden;font-style:normal;line-height:1.25}
.label-current{display:inline-block;min-width:0;max-width:100%;text-overflow:ellipsis;white-space:nowrap;overflow:hidden}
.label-exit{position:absolute;inset:0;display:inline-block;max-width:100%;text-overflow:ellipsis;white-space:nowrap;overflow:hidden;font-style:normal;pointer-events:none;opacity:0}
@keyframes za-roll-in{from{transform:translateY(0.75em);opacity:0}to{transform:translateY(0);opacity:1}}
@keyframes za-roll-out{from{transform:translateY(0);opacity:1}to{transform:translateY(-0.75em);opacity:0}}
.label-current.rolling{animation:za-roll-in 200ms cubic-bezier(0.4,0,0.2,1) both}
.label-exit.rolling{animation:za-roll-out 200ms cubic-bezier(0.4,0,0.2,1) both}
#signal:focus-visible{outline:2px solid var(--color-primary,Highlight);outline-offset:1px}
#signal:has(+ #popover:popover-open){background:var(--color-hover,ButtonFace)}
#signal.busy svg{animation:review 1.25s ease-in-out infinite}
@keyframes review{50%{opacity:.38;transform:scale(.84)}}
#popover{
  position:fixed;inset:auto;margin:0;padding:0;box-sizing:border-box;
  width:min(350px,calc(100vw - 16px));max-height:min(660px,calc(100vh - 16px));overflow:auto;
  scrollbar-width:thin;scrollbar-color:var(--color-border,ButtonBorder) transparent;
  border:1px solid var(--color-popover-border,var(--color-border,ButtonBorder));
  background:var(--color-popover,Canvas);color:var(--color-popover-foreground,var(--color-foreground,CanvasText));
  border-radius:var(--radius-xl,12px);
  box-shadow:0 4px 6px -1px rgb(0 0 0 / 0.12),0 2px 4px -2px rgb(0 0 0 / 0.12);
  font:13px/1.5 var(--font-sans,system-ui,sans-serif);
  --slide-y:8px;transform-origin:bottom left;opacity:0;transform:translateY(var(--slide-y)) scale(0.95);
  transition:opacity 100ms cubic-bezier(0.4,0,0.2,1),transform 100ms cubic-bezier(0.4,0,0.2,1),overlay 100ms allow-discrete,display 100ms allow-discrete;
}
#popover[data-side="bottom"]{--slide-y:-8px;transform-origin:top left}
#popover:popover-open{opacity:1;transform:translateY(0) scale(1)}
@starting-style{#popover:popover-open{opacity:0;transform:translateY(var(--slide-y)) scale(0.95)}}
#tooltip{
  position:fixed;inset:auto;margin:0;pointer-events:none;box-sizing:border-box;
  padding:4px 10px;max-width:min(28rem,calc(100vw - 16px));
  border:1px solid var(--color-border,ButtonBorder);border-radius:var(--radius-lg,8px);
  background:var(--color-tooltip,var(--color-popover,Canvas));
  color:var(--color-tooltip-foreground,var(--color-foreground,CanvasText));
  font:500 var(--text-ui-sm,12px)/1.4 var(--font-sans,system-ui,sans-serif);
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
  box-shadow:0 4px 6px -1px rgb(0 0 0 / 0.12),0 2px 4px -2px rgb(0 0 0 / 0.08);
  --slide-y:6px;transform-origin:bottom center;opacity:0;transform:translateY(var(--slide-y)) scale(0.95);
  transition:opacity 100ms cubic-bezier(0.4,0,0.2,1),transform 100ms cubic-bezier(0.4,0,0.2,1),overlay 100ms allow-discrete,display 100ms allow-discrete;
}
#tooltip[data-side="bottom"]{--slide-y:-6px;transform-origin:top center}
#tooltip:not([data-open="true"]){display:none}
#tooltip[data-open="true"],#tooltip:popover-open{display:block;opacity:1;transform:translateY(0) scale(1)}
@starting-style{#tooltip[data-open="true"],#tooltip:popover-open{opacity:0;transform:translateY(var(--slide-y)) scale(0.95)}}
@media(prefers-reduced-motion:reduce){
  #signal{transition:none}
  #signal.busy svg{animation:none}
  #signal.busy{border:1px solid currentColor}
  .label-current.rolling,.label-exit.rolling{animation:none}
  #popover,#tooltip{transition:none;transform:none}
}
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
      </svg><em class="label-slot"><span class="label-current">顾问</span><i class="label-exit" aria-hidden="true"></i></em></button><div id="popover" popover="auto" role="dialog" aria-label="顾问设置"><div></div></div><div id="tooltip" popover="manual" role="tooltip"></div>`
    const button = shadow.querySelector('button')!
    const badge = button.querySelector<HTMLSpanElement>('.label-current')!
    const exitBadge = button.querySelector<HTMLElement>('.label-exit')!
    const pop = shadow.querySelector<HTMLElement>('#popover')!
    const tip = shadow.querySelector<HTMLElement>('#tooltip')!
    if ('commandForElement' in HTMLButtonElement.prototype) {
      button.setAttribute('commandfor', 'popover')
      button.setAttribute('command', 'toggle-popover')
    } else button.setAttribute('popovertarget', 'popover')
    let disposed = false
    let painted = false
    let renderedLabel = '顾问'
    let closedLabel = '顾问'
    let currentTitle = ''
    let tipVisible = false
    let popOpen = false
    let rollTimer: ReturnType<typeof setTimeout> | undefined
    function reducedMotion() {
      return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    }
    function popoverOpen() {
      try {
        return pop.matches(':popover-open') || popOpen
      } catch {
        return popOpen
      }
    }
    function clearRoll() {
      if (rollTimer !== undefined) {
        clearTimeout(rollTimer)
        rollTimer = undefined
      }
      badge.classList.remove('rolling')
      exitBadge.classList.remove('rolling')
      exitBadge.textContent = ''
    }
    function setLabel(next: string, animate: boolean) {
      if (next === renderedLabel) return
      const prev = renderedLabel
      renderedLabel = next
      clearRoll()
      if (!animate || !painted || button.classList.contains('icon-only') || reducedMotion()) {
        badge.textContent = next
        return
      }
      exitBadge.textContent = prev
      badge.textContent = next
      void badge.offsetWidth
      badge.classList.add('rolling')
      exitBadge.classList.add('rolling')
      rollTimer = setTimeout(clearRoll, 240)
    }
    badge.addEventListener('animationend', clearRoll)
    function positionTooltip() {
      if (!tipVisible) return
      const box = button.getBoundingClientRect()
      const tipWidth = tip.offsetWidth || Math.min(280, Math.max(80, currentTitle.length * 8 + 20))
      const left = Math.max(8, Math.min(box.left + box.width / 2 - tipWidth / 2, innerWidth - tipWidth - 8))
      const above = box.top >= 40 || box.top > innerHeight - box.bottom
      tip.dataset.side = above ? 'top' : 'bottom'
      tip.style.left = `${Math.round(left)}px`
      tip.style.top = above ? 'auto' : `${Math.round(box.bottom + 6)}px`
      tip.style.bottom = above ? `${Math.round(innerHeight - box.top + 6)}px` : 'auto'
    }
    function showTooltip() {
      if (disposed || !currentTitle || popoverOpen()) return
      tip.textContent = currentTitle
      tipVisible = true
      tip.dataset.open = 'true'
      button.removeAttribute('title')
      if (typeof tip.showPopover === 'function') {
        try {
          tip.showPopover()
        } catch {
          /* Already open or unsupported in headless test DOM. */
        }
      }
      positionTooltip()
    }
    function hideTooltip() {
      if (!tipVisible) return
      tipVisible = false
      tip.dataset.open = 'false'
      if (currentTitle) button.title = currentTitle
      if (typeof tip.hidePopover === 'function') {
        try {
          tip.hidePopover()
        } catch {
          /* Already closed. */
        }
      }
    }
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
        button.style.removeProperty('min-width')
        clearRoll()
      } else {
        button.classList.remove('icon-only')
        const labelBudget = Math.max(28, available - 40)
        if (labelBudget < 128) button.style.setProperty('--label-max', `${labelBudget}px`)
        else button.style.removeProperty('--label-max')
      }
    }
    let cooldownTimer: ReturnType<typeof setTimeout> | undefined
    function paint(view: View) {
      clearTimeout(cooldownTimer)
      const remaining = (view.reviewCooldownUntil ?? 0) - Date.now()
      if (remaining > 0) cooldownTimer = setTimeout(() => void controls.refresh(), remaining + 1)
      const { mode } = view.selection
      const { model, effective, eligibility } = selectionInfo(view)
      const enabled = mode !== 'off'
      const ready = enabled && eligibility === 'ready'
      const issue = enabled && !ready
      const notice = reviewWarning(view)
      button.classList.toggle('active', ready)
      button.classList.toggle('issue', issue || !!notice)
      button.classList.toggle('busy', view.busy)
      const name = model?.id ?? view.selection.model
      const modeLabel = mode[0].toUpperCase() + mode.slice(1)
      let nextLabel: string
      let nextTitle: string
      if (!enabled) {
        nextLabel = '顾问'
        nextTitle = 'Advisor: Off'
      } else if (issue) {
        const reason =
          eligibility === 'missing_model' || eligibility === 'missing_key' ? '待配置' : '不可用'
        nextLabel = `顾问 · ${reason}`
        nextTitle = `Advisor: ${reason}${name ? ` (${name})` : ''} (${modeLabel})`
      } else {
        nextLabel = name ? `顾问 · ${name}` : '顾问'
        nextTitle = `Advisor: ${[name, effective].filter(Boolean).join(' · ')} (${modeLabel})`
      }
      if (view.busy) nextTitle += ' · Reviewing…'
      if (notice) nextTitle += ' · ' + notice
      closedLabel = nextLabel
      currentTitle = nextTitle
      if (!tipVisible) button.title = nextTitle
      else tip.textContent = nextTitle
      button.setAttribute('aria-label', nextTitle)
      if (!popoverOpen()) setLabel(closedLabel, painted)
      painted = true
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
      if (!popoverOpen()) return
      const box = button.getBoundingClientRect()
      const popWidth = pop.offsetWidth || Math.min(350, innerWidth - 16)
      const left = Math.max(8, Math.min(box.left, innerWidth - popWidth - 8))
      pop.style.left = `${Math.round(left)}px`
      const above = box.top > innerHeight - box.bottom
      pop.dataset.side = above ? 'top' : 'bottom'
      const originX = Math.max(12, Math.min(popWidth - 12, Math.round(box.left + box.width / 2 - left)))
      pop.style.transformOrigin = `${originX}px ${above ? '100%' : '0%'}`
      pop.style.maxHeight = `${Math.max(80, (above ? box.top : innerHeight - box.bottom) - 14)}px`
      pop.style.top = above ? 'auto' : `${Math.round(box.bottom + 6)}px`
      pop.style.bottom = above ? `${Math.round(innerHeight - box.top + 6)}px` : 'auto'
    }
    const controls = mount(pop.firstElementChild as HTMLElement, call, true)
    function receive(session: string, event: string) {
      if (session !== id && session !== '*' && event !== 'changed') return
      if (session === id && event.startsWith('consultation_'))
        button.classList.toggle('busy', event === 'consultation_started')
      void controls.refresh().catch(() => {
        currentTitle = 'Advisor: unavailable'
        if (!tipVisible) button.title = currentTitle
        else tip.textContent = currentTitle
      })
    }
    listeners.add(receive)
    button.addEventListener('pointerenter', (event) => {
      if (event.pointerType !== 'touch') showTooltip()
    })
    button.addEventListener('pointerleave', hideTooltip)
    button.addEventListener('pointerdown', hideTooltip)
    button.addEventListener('focus', () => {
      try {
        if (button.matches(':focus-visible')) showTooltip()
      } catch {
        showTooltip()
      }
    })
    button.addEventListener('blur', hideTooltip)
    pop.addEventListener('toggle', (event) => {
      const nextState = (event as Event & { newState?: string }).newState
      if (nextState === 'open' || nextState === 'closed') popOpen = nextState === 'open'
      else {
        try {
          popOpen = pop.matches(':popover-open')
        } catch {
          popOpen = false
        }
      }
      if (popOpen) {
        hideTooltip()
        if (!button.classList.contains('icon-only')) {
          const width = Math.ceil(button.getBoundingClientRect().width)
          if (width > 0) button.style.minWidth = `${width}px`
          setLabel('配置顾问', true)
        }
        position()
        receive(id, 'changed')
      } else {
        button.style.removeProperty('min-width')
        setLabel(closedLabel, true)
      }
    })
    function onResize() {
      position()
      positionTooltip()
      fit()
    }
    window.addEventListener('resize', onResize)
    queueMicrotask(fit)
    return {
      host,
      dispose: () => {
        disposed = true
        clearTimeout(cooldownTimer)
        clearRoll()
        hideTooltip()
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
