import { capabilities, reasoning } from '../core/reasoning.ts'
import type { Effort, Model, Provider, Selection } from '../core/types.ts'
import type { Action, Call, View } from './contract.ts'

const levels: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']
const protocols: Record<Provider['protocol'], string> = {
  chat: 'OpenAI Chat Completions',
  responses: 'OpenAI Responses',
  anthropic: 'Anthropic Messages',
  minimax: 'MiniMax · OpenAI',
  'minimax-anthropic': 'MiniMax · Anthropic',
  kimi: 'Kimi',
  gemini: 'Gemini',
}
const modes: Record<Selection['mode'], [string, string]> = {
  off: ['关闭', '不调用顾问。'],
  tool: ['Tool', '由主模型按需请教顾问。'],
  proactive: ['Proactive', '按步数自动巡检，并在交付前终审。'],
  hybrid: ['Hybrid', '按需请教并在交付前终审。没有新步骤时跳过重复终审。'],
}

// Shadow roots inherit ZCode tokens; the isolated MCP page receives their standard MCP Apps aliases.
const css = `
.za {
  --fg:var(--color-foreground,var(--color-text-primary,CanvasText)); --muted:var(--color-foreground-subtle,var(--color-text-secondary,GrayText));
  --bg:var(--color-background,var(--color-background-primary,Canvas)); --surface:var(--color-surface,var(--color-background-tertiary,ButtonFace));
  --line:var(--color-border,var(--color-border-primary,ButtonBorder)); --hover:var(--color-hover,var(--color-background-ghost,ButtonFace));
  --focus:var(--color-brand,var(--color-ring-primary,Highlight)); --primary:var(--color-primary,var(--color-background-inverse,CanvasText));
  --sm:var(--text-ui-sm,var(--font-text-sm-size,calc(var(--ui-font-size,14px) - 2px)));
  --lg:var(--radius-lg,var(--border-radius-lg,8px)); --xl:var(--radius-xl,var(--border-radius-xl,12px));
  font:var(--text-ui-base,var(--font-text-md-size,var(--ui-font-size,14px)))/1.5 var(--font-sans,system-ui,sans-serif);
  color:var(--fg); background:var(--bg); accent-color:var(--primary); text-align:start; white-space:normal;
  overflow-wrap:anywhere; font-variant-numeric:tabular-nums; max-width:48rem; margin:auto; padding:16px; min-width:0;
}
.za.compact { padding:12px; background:var(--color-popover,var(--bg)) }
.za, .za * { box-sizing:border-box; min-width:0 }
.za [hidden], .za p:empty { display:none !important }
.za :where(p,h1,h2,ol,fieldset,legend,input,button,select) { margin:0; padding:0; font:inherit; color:inherit }
.za :where(h1,h2,legend,summary) { font-weight:var(--font-weight-medium,500) }
.za :where(fieldset,ol) { border:0; list-style:none }
.za.stack, .za .stack { display:grid; grid-template-columns:minmax(0,1fr); gap:8px }
.za .row { display:flex; align-items:center; flex-wrap:wrap; gap:4px 8px }
.za .split { justify-content:space-between }
.za .grow { flex:1 1 10rem }
.za .pair { display:grid; gap:8px; grid-template-columns:repeat(auto-fit,minmax(min(100%,9rem),1fr)) }
.za .section { border-top:1px solid var(--line); padding-top:12px; margin-top:4px }
.za .hint { color:var(--muted); font-size:var(--sm) }
.za .mono { font-family:var(--font-mono,ui-monospace,monospace) }
.za .tag { background:var(--color-tag,var(--surface)); padding:2px 8px; border-radius:var(--lg); font-size:var(--sm) }
.za .busy { color:var(--color-progress-surface-foreground,var(--fg)); background:var(--color-progress-surface,var(--surface)) }
.za .warning, .za .error { padding:8px; border-radius:var(--lg); border-inline-start:2px solid var(--color-warning,var(--color-border-warning,CanvasText)); color:var(--color-warning-surface-foreground,var(--fg)); background:var(--color-warning-surface,var(--surface)) }
.za .error { border-color:var(--color-destructive,var(--color-border-danger,CanvasText)); color:var(--color-destructive-surface-foreground,var(--fg)); background:var(--color-destructive-surface,var(--surface)) }
.za button, .za summary, .za :where(select,input[type=range],.check) { cursor:pointer }
.za button { background:transparent; min-height:28px; padding:2px 8px; border:1px solid var(--line); border-radius:var(--lg) }
.za button.ghost { border-color:transparent; color:var(--muted); font-size:var(--sm) }
.za button:enabled:hover, .za summary:hover, .za .segments label:hover { background:var(--hover); color:var(--fg) }
.za button.primary { background:var(--primary); color:var(--color-primary-foreground,var(--color-text-inverse,Canvas)); border-color:var(--primary) }
.za button.primary:enabled:hover { text-decoration:underline }
.za :disabled, .za :disabled + label { color:var(--color-foreground-subtlest,var(--color-text-disabled,GrayText)); cursor:not-allowed }
.za :focus-visible, .za .segments input:focus-visible + label { outline:2px solid var(--focus); outline-offset:2px }
.za .field { display:grid; gap:4px; grid-template-columns:minmax(0,1fr) }
.za :where(select,input:not([type=range],[type=checkbox],[type=radio])) { width:100%; padding:4px 8px; min-height:32px; border-radius:var(--lg); border:1px solid var(--color-input-border,var(--line)); background:var(--color-input,var(--bg)) }
.za :where(input,select):hover { border-color:var(--color-input-border-hover,var(--color-border-secondary,var(--muted))) }
.za :where(input,select):focus { border-color:var(--color-input-border-focused,var(--focus)); background-color:var(--color-input-focused,var(--bg)) }
.za input[type=number].short { width:7em }
.za input[type=range] { width:100%; min-height:28px }
.za .check { display:inline-flex; align-items:center; gap:4px; min-height:28px }
.za .segments { display:flex; flex-wrap:wrap; gap:4px; padding:4px; background:var(--surface); border-radius:var(--xl) }
.za .segments input { position:absolute; clip-path:inset(50%); width:1px; height:1px; overflow:hidden }
.za .segments label { text-align:center; padding:4px; min-height:28px; border:1px solid transparent; border-radius:var(--lg); flex:1 0 auto; cursor:pointer }
.za .segments :checked + label { font-weight:600; background:var(--color-selected,var(--bg)); border-color:var(--line) }
.za summary { padding:4px 0; min-height:28px; border-radius:var(--lg) }
.za details[open] > summary { margin-bottom:8px }
.za .card { border:1px solid var(--color-card-border,var(--line)); border-radius:var(--xl); padding:8px 12px; background:var(--color-card,var(--bg)) }
.za .card .card { border-radius:var(--lg) }
.za li { border-top:1px solid var(--line); padding:4px 0 }
.za li summary .hint { display:block }
.za .advice { white-space:pre-wrap; user-select:text; padding-block:4px }
.za .preview { display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden }
@media (forced-colors:active) { .za .segments :checked + label { border-color:Highlight; text-decoration:underline } }
@media (pointer:coarse) { .za :is(button,summary,select,.check,.segments label,input:not([type=checkbox],[type=radio])) { min-height:48px } }
`

function dom(doc: Document) {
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
type UI = ReturnType<typeof dom>
type Run = (action: Action, args?: Record<string, unknown>) => Promise<View | undefined>
function text(node: HTMLElement, value: string) {
  if (node.textContent !== value) node.textContent = value
}
function count(n: number) {
  return n.toLocaleString('zh-CN')
}
function duration(ms: number) {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(2)} s`
}
function source(value?: string) {
  return value === 'sidecar' ? '备用记录' : value === 'sqlite' ? '会话数据库' : value
}

// Display the actual wire value, not a catalog alias or a guessed model family.
function wireOption(protocol: Provider['protocol'], model: Model, level: Effort) {
  const payload = reasoning(protocol, model, level)
  if ('generationConfig' in payload && payload.generationConfig) {
    const config = payload.generationConfig.thinkingConfig
    if (config.thinkingLevel) return { field: 'thinkingLevel', label: config.thinkingLevel }
    return { field: 'thinkingBudget', label: `${level} (${config.thinkingBudget})` }
  }
  if ('output_config' in payload && payload.output_config) return { field: 'output_config.effort', label: level }
  if ('thinking' in payload && payload.thinking) {
    const thinking = payload.thinking
    if ('budget_tokens' in thinking && thinking.budget_tokens)
      return { field: 'thinking.budget_tokens', label: `${level} (${thinking.budget_tokens})` }
    return { field: `thinking.type = ${thinking.type}`, label: '显式开启' }
  }
  return { field: 'reasoning' in payload ? 'reasoning.effort' : 'reasoning_effort', label: level }
}

function capability(protocol: Provider['protocol'], model: Model) {
  const { kind, levels } = capabilities(protocol, model)
  const options = levels.map((level) => ({ level, ...wireOption(protocol, model, level) }))
  const hint = kind === 'none'
    ? model.mapping === 'none' ? '已设为不传推理参数。' : '当前协议不支持此映射，不传推理参数。'
    : kind === 'default'
      ? '未声明推理能力，使用协议默认设置。'
      : kind === 'switch'
        ? `仅支持开关，显式开启时发送 ${options[0].field}。协议默认不代表关闭。`
        : `按 ${options[0].field} 调节，协议默认不传推理参数。`
  return { kind, options, hint }
}

export function selectionInfo(view: View) {
  const { mode, effort } = view.selection
  const provider = view.providers.find((p) => p.id === view.selection.provider)
  const model = provider?.models.find((m) => m.id === view.selection.model)
  const cap = provider && model ? capability(provider.protocol, model) : undefined
  const effective = provider && model && effort && model.efforts.includes(effort) && cap?.options.length
    ? wireOption(provider.protocol, model, effort).label : undefined
  const unsupported = view.eligibility === 'unsupported_effort' || !!(model && effort && !effective)
  const eligibility = mode === 'off' ? 'off' : !model ? 'missing_model' : !provider?.hasKey ? 'missing_key'
    : unsupported ? 'unsupported_effort' : view.eligibility ?? 'ready'
  return { provider, model, cap, effective, unsupported, eligibility }
}

function tokens(usage?: { input: number; output: number; cached: number }) {
  if (!usage) return '用量未知（未报告）'
  const { input, output, cached } = usage
  const rate = input ? `${Number(((cached / input) * 100).toFixed(1))}%` : '未知'
  return `输入 ${count(input)} · 输出 ${count(output)} · 缓存命中 ${count(cached)} tokens（命中率 ${rate}）`
}

function ledger(ui: UI, compact: boolean, run: Run) {
  const { el, box, button, disclosure } = ui
  const section = disclosure(compact ? '打开完整账本与建议' : '本会话账本', !compact, 'section')
  const preview = el('p', 'hint preview')
  const totals = el('p', 'hint advice totals')
  const list = el('ol')
  const more = button('加载更早记录', async () => {
    more.disabled = true
    await run('history', { before: cursor })
    more.disabled = false
  })
  const summary = box('stack', totals, preview)
  if (!compact) section.append(summary)
  section.append(box('stack', list, more))
  const kinds = { tool: '按需咨询', proactive: '巡检', final: '终审', test: '连接测试' }
  const outcomes = new Map(
    Object.entries({
      advice: '有建议',
      no_concerns: '未发现问题',
      connected: '已连接',
      truncated: '输出截断',
      model_unavailable: '模型不可用',
      provider_error: '供应商错误',
      timed_out: '超时',
      cancelled: '已取消',
      rate_limited: '限流',
      context_overflow: '超出上下文',
      steered: '已中断',
      superseded: '已被新请求取代',
      non_english: '非英文回复',
      withheld: '未返回内容',
    }),
  )
  type Entry = View['history'][number]
  const known = new Set<number>()
  let cursor: number | undefined
  let oldest = Infinity, newest = 0
  const loaded = { calls: 0, duration: 0, input: 0, output: 0, cached: 0, reported: 0 }
  function advice(details: HTMLDetailsElement, entry: Entry) {
    const { seq, outcome, original } = entry
    const hasOriginal = entry.hasOriginal || (original && original !== entry.text)
    const clipped = hasOriginal || entry.text.includes('[The advice was cut to fit the conversation.]')
    if (entry.kind !== 'test' && (outcome === 'advice' || outcome === 'truncated')) {
      const label = clipped ? '会话版（已裁剪）' : outcome === 'truncated' ? '模型输出已截断' : '完整建议'
      details.append(el('p', 'hint', label))
    }
    const body = el('p', 'advice', entry.text || (outcome === 'no_concerns' ? 'NO_CONCERNS' : '无正文'))
    if (entry.text) body.lang = 'en'
    details.append(body)
    if (!hasOriginal) return

    const full = el('p', 'advice', original)
    full.lang = 'en'
    full.id = `za-original-${seq}`
    full.hidden = true
    const toggle = button('查看脱敏原文', async () => {
      if (toggle.hasAttribute('aria-disabled')) return
      if (!full.textContent) {
        toggle.setAttribute('aria-disabled', 'true')
        text(toggle, '正在读取原文…')
        const result = await run('original', { seq })
        toggle.removeAttribute('aria-disabled')
        if (!result?.original) return text(toggle, '读取原文失败，重试')
        text(full, result.original)
      }
      full.hidden = !full.hidden
      toggle.setAttribute('aria-expanded', String(!full.hidden))
      text(toggle, full.hidden ? '查看脱敏原文' : '收起脱敏原文')
    })
    toggle.setAttribute('aria-controls', full.id)
    toggle.setAttribute('aria-expanded', 'false')
    details.append(toggle, full)
  }
  function add(entry: Entry) {
    const { seq, at, kind, provider, model, effort, usage, outcome } = entry
    if (known.has(seq)) return
    const row = el('li')
    const details = disclosure(
      `${kinds[kind]} · ${outcomes.get(outcome) ?? outcome} · ${duration(entry.duration)}`,
    )
    const meta = [new Date(at).toLocaleString('zh-CN'), provider, model, effort, source(entry.source)]
      .filter(Boolean)
      .join(' · ')
    details.firstElementChild!.append(el('span', 'hint', meta))
    details.append(el('p', 'hint', `#${seq} · ${tokens(usage)}`))
    advice(details, entry)
    row.append(details)
    row.dataset.seq = String(seq)
    if (seq < oldest) {
      oldest = seq
      list.append(row)
    } else if (seq > newest) list.prepend(row)
    else {
      // A new page may span a gap if the app was hidden for many calls.
      const next = Array.from(list.children).find((node) => Number(node.getAttribute('data-seq')) < seq)
      list.insertBefore(row, next ?? null)
    }
    known.add(seq)
    newest = Math.max(seq, newest)
    loaded.calls++
    loaded.duration += entry.duration
    if (usage) {
      loaded.input += usage.input
      loaded.output += usage.output
      loaded.cached += usage.cached
      loaded.reported++
    }
  }
  function update(view: View, action: Action) {
    const { history: entries, latestAdvice } = view
    const older = action === 'history'
    // seq is global across sessions, not a per-session count.
    const overlaps = entries.some((e) => known.has(e.seq))
    if (entries.length && (older || !overlaps)) cursor = Math.min(...entries.map((e) => e.seq))
    if (older && !entries.length) cursor = undefined
    for (const entry of entries) add(entry)
    more.hidden = !cursor || cursor <= 1 || known.size === view.totals?.calls
    if (latestAdvice !== undefined || action === 'state')
      text(preview, latestAdvice?.trim() ? `最近建议 · ${latestAdvice}` : '')
    if (!view.totals && (older || action === 'original') && sessionTotals) return
    sessionTotals = view.totals
    const sum = sessionTotals ?? loaded
    const scope = sessionTotals ? '本会话' : '已加载'
    const missing = sum.calls - sum.reported
    const coverage = missing ? ` · ${count(missing)} 次用量未知` : ''
    text(
      totals,
      sum.calls
        ? `${scope} ${count(sum.calls)} 次 · 总耗时 ${duration(sum.duration)}${coverage}\n` +
          (sum.reported ? `${missing ? '已报告：' : ''}${tokens(sum)}` : '输入、输出和缓存命中率未知')
        : '本会话暂无顾问记录。',
    )
  }
  let sessionTotals: View['totals']
  return { section: compact ? box('stack', summary, section) : section, update }
}

function providerEditor(ui: UI, run: Run) {
  const { el, box, button, input, number, field, checkbox, select, option, disclosure } = ui
  const section = disclosure('供应商与凭据', false, 'section')
  const picker = select('editProvider')
  const edit = button('编辑', () => open(providers.find((p) => p.id === picker.value)))
  const create = button('新增供应商', () => open())
  let armedDelete = ''
  const removeProvider = button(
    '删除供应商',
    async () => {
      const target = picker.value
      if (!target) return
      if (armedDelete !== target) {
        armedDelete = target
        text(removeProvider, '确认删除')
        return
      }
      armedDelete = ''
      text(removeProvider, '删除供应商')
      removeProvider.disabled = true
      await run('delete', { providerId: target })
      removeProvider.disabled = false
    },
    'ghost',
  )
  function disarmDelete() {
    if (!armedDelete) return
    armedDelete = ''
    text(removeProvider, '删除供应商')
  }
  picker.onchange = disarmDelete
  removeProvider.onblur = disarmDelete
  const choose = box('stack', field('管理供应商', picker), box('row', edit, create, removeProvider))
  const host = box('stack')
  section.append(choose, host)
  let providers: View['providers'] = []
  let publicKey: JsonWebKey | undefined
  let clearSecret = () => {}
  let selected: string | undefined
  function update(view: View, changed: boolean) {
    publicKey = view.publicKey ?? publicKey
    const prev = picker.value
    providers = view.providers
    if (changed) {
      picker.replaceChildren(
        ...providers.map((p) => option(p.id, `${p.name} · ${p.id}${p.hasKey ? '' : ' · 缺少凭据'}`)),
      )
      picker.value = providers.find((p) => p.id === prev)?.id ?? providers[0]?.id ?? ''
    }
    if (selected !== view.selection.provider) {
      selected = view.selection.provider
      if (selected && providers.some((p) => p.id === selected)) picker.value = selected
    }
    picker.parentElement!.hidden = !providers.length
    edit.hidden = !providers.length
    removeProvider.hidden = !providers.length
    if (armedDelete && !providers.some((p) => p.id === armedDelete)) disarmDelete()
  }
  function close() {
    clearSecret()
    clearSecret = () => {}
    host.replaceChildren()
    choose.hidden = false
    ;(picker.value ? edit : create).focus()
  }
  function open(original?: View['providers'][number]) {
    choose.hidden = true
    const form = el('form', 'stack')
    form.setAttribute('aria-label', original ? '编辑供应商' : '新增供应商')
    form.method = 'post'
    form.autocomplete = 'off'
    const id = input('id', 'text', original?.id)
    id.readOnly = !!original
    const name = input('name', 'text', original?.name)
    const url = input('baseURL', 'url', original?.baseURL)
    url.readOnly = !!original?.hasKey
    url.placeholder = 'https://api.example.com/v1'
    const protocol = select('protocol', protocols)
    protocol.value = original?.protocol ?? 'chat'
    id.required = name.required = url.required = true
    const win = form.ownerDocument.defaultView!
    const crypto = win.crypto?.subtle
    const key = publicKey
    const credential = input('credential', key && crypto ? 'password' : 'text')
    credential.autocomplete = 'off'
    credential.removeAttribute('maxlength')
    clearSecret = () => {
      credential.value = ''
    }
    const hint = el(
      'p',
      'hint',
      (original?.hasKey
        ? '已配置，留空保留。更换地址需新增供应商。'
        : 'OAuth 或系统密钥链中的密钥无法导入。') +
        (key && crypto ? '可填 API Key（加密传输）或 ${ENV_VAR}。' : '仅支持 ${ENV_VAR}，请勿粘贴明文密钥。'),
    )
    hint.id = 'za-credential-hint'
    credential.setAttribute('aria-describedby', hint.id)
    const clearKey = input('clearCredential', 'checkbox')
    const clearKeyRow = checkbox('清除已保存凭据', clearKey)
    clearKeyRow.hidden = !original?.hasKey
    credential.oninput = () => {
      if (credential.value.trim()) clearKey.checked = false
      clearKey.disabled = !!credential.value.trim()
    }
    form.append(
      box('pair', field('供应商 ID *', id), field('名称 *', name)),
      field('接口地址 *', url),
      field('协议', protocol),
      hint,
      field(key && crypto ? 'API Key 或环境变量引用' : '环境变量引用', credential),
      clearKeyRow,
    )

    const models = box('stack')
    const read = new Map<HTMLDetailsElement, { draft(): Model; updateChoices(): void }>()
    protocol.onchange = () => {
      for (const row of read.values()) row.updateChoices()
    }
    function add(model?: Model) {
      const row = disclosure(model?.id ?? '新模型', !model || original?.models.length === 1, 'card')
      const modelId = input('modelId', 'text', model?.id)
      modelId.required = true
      modelId.oninput = () => {
        text(row.querySelector('summary')!, modelId.value || '新模型')
        updateChoices()
      }
      const alias = input('modelName', 'text', model?.name)
      const context = number('contextWindow', 1024, 10000000, model?.contextWindow ?? 128000)
      const images = input('supportsImages', 'checkbox')
      images.checked = model?.supportsImages ?? false
      const mapping = select('mapping', {
        '': '协议默认',
        effort: 'effort',
        thinking: 'thinking',
        switch: '仅开关（switch）',
        none: '不传推理参数',
      })
      mapping.value = model?.mapping ?? ''
      const supported = el('fieldset')
      const choices = box('row')
      const mappingHint = el('p', 'hint')
      mappingHint.id = `${modelId.id || `za-model-${read.size}`}-mapping`
      supported.append(el('legend', 'hint', '声明推理能力'), choices, mappingHint)
      supported.setAttribute('aria-describedby', mappingHint.id)
      mapping.setAttribute('aria-describedby', mappingHint.id)
      let efforts = model?.efforts.slice() ?? []
      function draft(): Model {
        return {
          id: modelId.value.trim(),
          ...(alias.value.trim() && { name: alias.value.trim() }),
          contextWindow: context.valueAsNumber,
          supportsImages: images.checked,
          efforts,
          ...(mapping.value && { mapping: mapping.value as Model['mapping'] }),
        }
      }
      function updateChoices() {
        const p = protocol.value as Provider['protocol']
        // Probe all declarations so an empty model can still be configured. Preserve
        // imported aliases when saving unrelated changes or switching protocols.
        const probe = { ...draft(), efforts: levels }
        const available = capability(p, probe)
        choices.replaceChildren()
        function explain() {
          text(mappingHint, capability(p, draft()).hint)
        }
        for (const { level, label } of available.options) {
          const aliases = levels.filter((l) => wireOption(p, probe, l).label === label)
          const control = input('efforts', 'checkbox', level)
          control.checked = efforts.some((l) => aliases.includes(l))
          control.onchange = () => {
            const next = control.checked
              ? [...efforts.filter((l) => !aliases.includes(l)), level]
              : efforts.filter((l) => !aliases.includes(l))
            efforts = levels.filter((l) => next.includes(l))
            explain()
          }
          choices.append(checkbox(label, control))
        }
        explain()
      }
      mapping.onchange = updateChoices
      updateChoices()
      const remove = button(
        '移除此模型',
        () => {
          read.delete(row)
          row.remove()
          addModel.focus()
        },
        'ghost',
      )
      row.append(
        box(
          'stack',
          box('pair', field('模型 ID *', modelId), field('显示名', alias)),
          box('pair', field('上下文窗口 *', context), field('推理参数', mapping)),
          supported,
          box('row split', checkbox('支持图片', images), remove),
        ),
      )
      read.set(row, { draft, updateChoices })
      models.append(row)
      if (!model) modelId.focus()
    }
    const addModel = button('添加模型', () => add())
    for (const model of original?.models ?? []) add(model)
    if (!read.size) add()
    const feedback = el('p', 'error')
    feedback.setAttribute('role', 'alert')
    const save = el('button', 'primary', '保存供应商')
    save.type = 'submit'
    const cancel = button('取消', close)
    form.append(models, addModel, feedback, box('row', save, cancel))
    form.addEventListener(
      'invalid',
      (event) => {
        const row = (event.target as HTMLElement).closest('details')
        if (row) row.open = true
      },
      true,
    )
    form.onsubmit = async (event) => {
      event.preventDefault()
      if (save.disabled) return
      const provider: Provider = {
        id: id.value.trim(),
        name: name.value.trim(),
        baseURL: url.value.trim(),
        protocol: protocol.value as Provider['protocol'],
        models: Array.from(read.values(), (item) => item.draft()),
      }
      const current = providers.find((p) => p.id === provider.id)
      if (JSON.stringify(current) !== JSON.stringify(original)) {
        return text(
          feedback,
          original ? '供应商设置已变更，请取消后重新编辑。' : '此供应商 ID 已存在，请改用编辑。',
        )
      }
      const endpoint = URL.canParse(provider.baseURL) ? new URL(provider.baseURL) : undefined
      if (
        !endpoint ||
        !['http:', 'https:'].includes(endpoint.protocol) ||
        endpoint.username ||
        endpoint.password ||
        endpoint.search ||
        endpoint.hash
      ) {
        return text(feedback, '请填写 HTTP(S) 接口地址，不要包含账号、密码、查询参数或片段。')
      }
      if (
        !provider.name ||
        !provider.id ||
        !provider.models.length ||
        provider.models.some((m) => !m.id) ||
        new Set(provider.models.map((m) => m.id)).size !== provider.models.length
      ) {
        return text(feedback, '请填写供应商 ID、名称和至少一个模型，模型 ID 不能重复或留空。')
      }
      const args: Record<string, unknown> = { provider }
      const value = credential.value.trim()
      if (!value && original?.hasKey && clearKey.checked) args.clearCredential = true
      clearSecret()
      save.disabled = true
      form.inert = true
      try {
        if (/^\$\{[A-Za-z_]\w*\}$/.test(value)) args.credential = value
        else if (value) {
          // The MCP service may have restarted and rotated its key while this
          // form was open. Seal with the key it publishes now, not at opening.
          const key = publicKey
          if (!crypto || !key || value.startsWith('${'))
            return text(feedback, '请使用 ${ENV_VAR} 格式引用环境变量。')
          const rsa = await crypto.importKey('jwk', key, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, [
            'encrypt',
          ])
          const sealed = await crypto.encrypt({ name: 'RSA-OAEP' }, rsa, new TextEncoder().encode(value))
          args.sealed = win.btoa(String.fromCharCode(...new Uint8Array(sealed)))
        }
        if (!form.isConnected) return
        if (await run('save', args)) {
          picker.value = provider.id
          close()
        } else text(feedback, '未保存。请检查设置，必要时重新填写凭据。')
      } catch {
        text(feedback, '无法加密凭据，请改用 ${ENV_VAR}。')
      } finally {
        save.disabled = false
        form.inert = false
      }
    }
    host.replaceChildren(form)
    ;(original ? name : id).focus()
  }
  return { section, update, dispose: () => clearSecret() }
}

export function mount(
  root: HTMLElement,
  call: Call,
  compact: boolean,
): { refresh(): Promise<void>; dispose(): void } {
  const ui = dom(root.ownerDocument)
  const { el, box, button, input, number, label, checkbox, option, select } = ui
  const style = el('style', '', css)
  const app = box(compact ? 'za stack compact' : 'za stack')
  app.lang = 'zh-CN'
  const state = el('span', 'tag', '正在连接…')
  const status = el('p', 'hint')
  status.setAttribute('role', 'status')
  const error = el('p', 'error')
  error.setAttribute('role', 'alert')
  const header = box(
    'row split',
    box('row', el(compact ? 'h2' : 'h1', '', '顾问'), state),
    button('刷新', () => void refresh(), 'ghost'),
  )
  const content = box('stack')
  content.hidden = true
  app.append(header, error, content)
  root.replaceChildren(style, app)

  const modeGroup = el('fieldset', 'stack')
  const segments = box('segments')
  const explanation = el('p', 'hint')
  const radios = Object.entries(modes).map(([mode, [title]]) => {
    const radio = input('mode', 'radio', mode)
    radio.onchange = () => {
      if (radio.checked) change({ mode })
    }
    segments.append(radio, label(title, radio))
    return radio
  })
  const counters = el('span', 'hint')
  const legend = el('legend')
  legend.append('工作模式 ', counters)
  modeGroup.append(legend, segments, explanation)
  const mid = input('midTurn', 'checkbox')
  const midLabel = checkbox('启用中途巡检', mid)
  mid.onchange = () => change({ midTurn: mid.checked })
  const editing = new Set<HTMLInputElement>()
  function numeric(name: string, max: number, value: number) {
    const control = number(name, 1, max, value)
    control.className = 'short'
    control.oninput = () => editing.add(control)
    control.onchange = () => {
      editing.delete(control)
      if (control.reportValidity()) change({ [name]: control.valueAsNumber })
      else if (view) control.value = String(view.selection[name as 'timeoutMs' | 'reviewEverySteps'])
    }
    control.onblur = () => editing.delete(control)
    return control
  }
  const steps = numeric('reviewEverySteps', 30, 5)
  const interval = box('row', label('巡检间隔', steps), steps, el('span', 'hint', '步（1–30）'))
  const timeout = numeric('timeoutMs', 180000, 180000)
  const timeoutRow = box('row split', label('超时（毫秒）', timeout), timeout)
  const picker = select('model')
  const detail = el('p', 'hint')
  const warning = el('p', 'warning')
  const slider = input('effort', 'range', '0')
  slider.min = '0'
  slider.step = '1'
  const effort = el('span', 'mono')
  const scale = box('row split hint')
  let effortOptions: { level: Effort; label: string; field: string }[] = []
  function showEffort() {
    const choice = effortOptions[slider.valueAsNumber - 1]
    const value = choice ? choice.label : '默认'
    text(effort, value)
    slider.setAttribute('aria-valuetext', value)
  }
  slider.oninput = () => {
    editing.add(slider)
    showEffort()
  }
  slider.onchange = () => {
    editing.delete(slider)
    change({ effort: effortOptions[slider.valueAsNumber - 1]?.level ?? null })
  }
  slider.onblur = () => editing.delete(slider)
  const reset = button('恢复默认', () => change({ effort: null }), 'ghost')
  const effortBox = box(
    'field',
    box('row split', label('推理强度', slider), box('row', effort, reset)),
    slider,
    scale,
  )
  picker.onchange = () => {
    if (!picker.value) return
    const [provider, model] = JSON.parse(picker.value) as [string, string]
    change({ provider, model, effort: null })
  }
  const importButton = button('导入 ZCode 供应商', () => void run('import'))
  const test = button('测试连通性', () => void run('test'))
  const editor = providerEditor(ui, run)
  const history = ledger(ui, compact, run)
  const sourceInfo = el('p', 'hint')
  const scope = el('p', 'hint', '选择将用于当前会话和新会话。启用后，顾问会将会话轨迹发给所选供应商。')
  const advanced = ui.disclosure('请求超时', !compact, 'section')
  advanced.append(timeoutRow)
  content.append(
    modeGroup,
    midLabel,
    interval,
    box(
      'stack section',
      box('row split', label('顾问模型', picker), el('span', 'hint', '建议选更强的模型')),
      picker,
      detail,
      warning,
      effortBox,
      box('row', importButton, test),
      status,
      scope,
    ),
    advanced,
    editor.section,
    sourceInfo,
    history.section,
  )

  let view: View | undefined
  let catalog = ''
  let disposed = false
  let pending = 0
  function render(v: View) {
    content.hidden = false
    const s = v.selection
    const info = selectionInfo(v)
    const { provider, model, cap, effective, eligibility } = info
    text(
      state,
      v.busy
        ? '评审中'
        : eligibility === 'off'
          ? '已关闭'
          : eligibility === 'missing_model' || eligibility === 'missing_key'
            ? '待配置'
            : eligibility === 'same_model' || eligibility === 'unsupported_effort'
              ? '不可用'
              : '已启用',
    )
    state.classList.toggle('busy', v.busy)
    text(counters, `· 已执行 ${v.steps} 步`)
    sourceInfo.classList.toggle('warning', v.source === 'sidecar')
    text(
      sourceInfo,
      v.source === 'sidecar'
        ? '会话数据库不可用，正在使用备用记录，轨迹可能不完整。'
        : v.source
          ? `轨迹来源：${source(v.source)}`
          : '',
    )
    test.disabled = !model || !provider?.hasKey || v.busy || pending > 0
    if (pending) return
    for (const radio of radios) {
      radio.checked = radio.value === s.mode
      radio.disabled = radio.value !== 'off' && !model
    }
    text(explanation, modes[s.mode][1])
    midLabel.hidden = s.mode !== 'hybrid'
    mid.checked = s.midTurn
    interval.hidden = s.mode !== 'proactive' && !(s.mode === 'hybrid' && s.midTurn)
    if (!editing.has(steps)) steps.value = String(s.reviewEverySteps)
    if (!editing.has(timeout)) timeout.value = String(s.timeoutMs)
    const signature = JSON.stringify(v.providers)
    editor.update(v, signature !== catalog)
    if (signature !== catalog) {
      catalog = signature
      const placeholder = option('', '请选择顾问模型')
      placeholder.disabled = true
      picker.replaceChildren(placeholder)
      for (const p of v.providers) {
        const group = el('optgroup')
        group.label = `${p.name} · ${p.id}`
        for (const m of p.models)
          group.append(
            option(JSON.stringify([p.id, m.id]), m.name && m.name !== m.id ? `${m.name} · ${m.id}` : m.id),
          )
        if (group.children.length) picker.append(group)
      }
      picker.disabled = picker.options.length === 1
    }
    const value = model ? JSON.stringify([s.provider, s.model]) : ''
    if (picker.value !== value) picker.value = value
    text(
      detail,
      model && provider
        ? `${provider.name} · ${count(model.contextWindow)} 上下文 · ${model.supportsImages ? '支持图片' : '仅文本'}`
        : '',
    )
    text(
      warning,
      !model
        ? picker.disabled
          ? '请先导入或新增供应商和模型。'
          : '请先选择模型，再启用顾问。'
        : !provider?.hasKey
          ? '缺少凭据。请在「供应商与凭据」中编辑，系统密钥链无法直接导入。'
          : eligibility === 'unsupported_effort'
            ? '当前选择的推理档位不受支持，请调整推理强度或恢复默认。'
            : eligibility === 'same_model'
              ? '当前顾问与主模型相同且没有独立推理档位，实际咨询不可用。请更换更强模型或选择独立档位。'
              : '',
    )
    if (!editing.has(slider)) {
      effortOptions = cap?.options ?? []
      effortBox.hidden = !model
      slider.max = String(effortOptions.length)
      slider.disabled = !effortOptions.length
      const index = s.effort
        ? effortOptions.findIndex((opt) => opt.level === s.effort || (effective && opt.label === effective))
        : -1
      slider.value = String(index >= 0 ? index + 1 : 0)
      showEffort()
      reset.hidden = !s.effort
      if (s.effort && index < 0) {
        text(effort, '档位不可用')
        slider.setAttribute('aria-valuetext', '档位不可用')
      }
      const scaleText =
        !cap
          ? ''
          : cap.kind === 'default'
            ? `${cap.hint}可在「供应商与凭据」中手动配置推理能力。`
            : cap.kind === 'none'
              ? cap.hint
              : `默认 · ${effortOptions.map((o) => o.label).join(' · ')}（${cap.hint}）`
      text(scale, scaleText)
    }
  }

  // Serialize calls so a poll started before an edit cannot win a race against the edit.
  let queue = Promise.resolve()
  function run(action: Action, args?: Record<string, unknown>): Promise<View | undefined> {
    const work = queue.then(async () => {
      if (disposed) return
      if (action === 'state') scheduled = undefined
      if (action === 'import') importButton.disabled = true
      if (action === 'test') test.disabled = true
      if (action === 'test' || action === 'import')
        text(status, action === 'test' ? '正在测试连接…' : '正在导入…')
      try {
        const result = await call(action, args)
        if (disposed) return
        view = result
        history.update(result, action)
        if (result.message || !['state', 'history', 'original'].includes(action)) text(status, result.message ?? '')
        if (action !== 'state' || error.dataset.action === 'state') text(error, '')
        return result
      } catch {
        if (!disposed) {
          error.dataset.action = action
          text(
            error,
            action === 'state' ? '未能获取顾问状态，请刷新重试。' : '操作失败，请检查配置和插件连接后重试。',
          )
          if (action !== 'state') text(status, '')
        }
      } finally {
        if (action === 'select') pending--
        if (action === 'import') importButton.disabled = false
        if (!disposed && view) render(view)
      }
    })
    queue = work.then(() => {})
    return work
  }
  function change(patch: Record<string, unknown>) {
    pending++
    test.disabled = true
    void run('select', patch)
  }
  // Coalesce queued refreshes but retain one trailing read for SSE changes
  // arriving after the server has taken an in-flight snapshot.
  let scheduled: Promise<void> | undefined
  function refresh(): Promise<void> {
    if (disposed) return Promise.resolve()
    return (scheduled ??= run('state').then(() => {}))
  }
  void refresh()
  return {
    refresh,
    dispose() {
      disposed = true
      editor.dispose()
      style.remove()
      app.remove()
    },
  }
}
