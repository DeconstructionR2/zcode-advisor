export const selector = '[data-testid="chat-model-select-trigger"]'
export function owner(trigger: Element) {
  return trigger.closest('[data-session-id]')?.getAttribute('data-session-id')
}
export function observe(
  doc: Document,
  attach: (trigger: HTMLElement, id: string) => { host: HTMLElement; dispose: () => void },
) {
  const mounts = new Map<HTMLElement, ReturnType<typeof attach> & { id: string }>()
  function scan() {
    for (const [trigger, m] of mounts) {
      if (!trigger.isConnected || !trigger.matches(selector) || owner(trigger) !== m.id) {
        m.dispose()
        m.host.remove()
        mounts.delete(trigger)
      }
    }
    for (const trigger of doc.querySelectorAll<HTMLElement>(selector)) {
      const id = owner(trigger)
      if (!id || !trigger.parentElement) continue
      let m = mounts.get(trigger)
      if (!m) {
        m = { ...attach(trigger, id), id }
        mounts.set(trigger, m)
      }
      if (trigger.previousElementSibling !== m.host) trigger.before(m.host)
    }
  }
  const observer = new doc.defaultView!.MutationObserver(scan)
  observer.observe(doc, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['data-session-id', 'data-testid'],
  })
  scan()
  return () => {
    observer.disconnect()
    for (const m of mounts.values()) {
      m.dispose()
      m.host.remove()
    }
    mounts.clear()
  }
}
