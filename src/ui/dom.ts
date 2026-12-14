import type { Action, View } from './contract.ts'

export function dom(doc: Document) {
  let serial = 0
  function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') {
    const node = doc.createElement(tag)
    if (cls) node.className = cls
    if (text) node.textContent = text
    return node
  }
  function box(cls: string, ...children: Node[]) {
    const node = el('div', cls)
    node.append(...children)
    return node
  }
  function button(text: string, action: () => void, cls = '') {
    const b = el('button', cls, text)
    b.type = 'button'
    b.onclick = action
    return b
  }
  function input(name: string, type = 'text', value = '') {
    const node = el('input')
    node.type = type
    node.name = name
    node.value = value
    if (type === 'text' || type === 'url') {
      node.maxLength = type === 'text' ? 256 : 8192
      node.spellcheck = false
      node.autocapitalize = 'none'
      node.setAttribute('autocorrect', 'off')
    }
    return node
  }
  function number(name: string, min: number, max: number, value: number) {
    const node = input(name, 'number', String(value))
    node.min = String(min)
    node.max = String(max)
    node.step = '1'
    node.required = true
    return node
  }
  function label(text: string, control: HTMLInputElement | HTMLSelectElement, cls = '') {
    const node = el('label', cls, text)
    node.htmlFor = control.id = `za-${++serial}`
    return node
  }
  function field(text: string, control: HTMLInputElement | HTMLSelectElement) {
    return box('field', label(text, control), control)
  }
  function checkbox(text: string, control: HTMLInputElement) {
    const node = label(text, control, 'check')
    node.prepend(control)
    return node
  }
  function option(value: string, text: string) {
    const node = el('option', '', text)
    node.value = value
    return node
  }
  function select(name: string, options: Record<string, string> = {}) {
    const node = el('select')
    node.name = name
    for (const [value, text] of Object.entries(options)) node.append(option(value, text))
    return node
  }
  function disclosure(text: string, open = false, cls = '') {
    const node = el('details', cls)
    node.open = open
    node.append(el('summary', '', text))
    return node
  }
  return { el, box, button, input, number, label, field, checkbox, option, select, disclosure }
}
export type UI = ReturnType<typeof dom>
export type Run = (action: Action, args?: Record<string, unknown>) => Promise<View | undefined>
export function text(node: HTMLElement, value: string) {
  if (node.textContent !== value) node.textContent = value
}
export function count(n: number) {
  return n.toLocaleString('zh-CN')
}
export function duration(ms: number) {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(2)} s`
}
export function source(value?: string) {
  return value === 'sidecar' ? '备用记录' : value === 'sqlite' ? '会话数据库' : value
}
