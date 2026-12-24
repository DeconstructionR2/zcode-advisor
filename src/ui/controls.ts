import { MAX_TIMEOUT_MS, type Effort, type Selection } from '../core/types.ts'
import type { Action, Call, View } from './contract.ts'
import { count, dom, source, text } from './dom.ts'
import { ledger, reviewWarning } from './ledger.ts'
import { providerEditor } from './provider-editor.ts'
import { selectionInfo } from './reasoning-ui.ts'
import { css } from './styles.ts'

export { selectionInfo }

const modes: Record<Selection['mode'], [string, string]> = {
  off: ['关闭', '不调用顾问。'],
  tool: ['Tool', '由主模型按需请教顾问。'],
  proactive: ['Proactive', '按步数自动巡检，并在交付前终审。'],
  hybrid: ['Hybrid', '按需请教并在交付前终审。没有新步骤时跳过重复终审。'],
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
  const reviewNotice = el('p', 'hint review-notice')
  reviewNotice.setAttribute('aria-live', 'polite')
  reviewNotice.hidden = true
  const resumeReview = button('恢复自动评审', () => change({ clearHalt: true }))
  const resumeRow = box('row', resumeReview)
  resumeRow.hidden = true
  const header = box(
    'row split',
    box('row', el(compact ? 'h2' : 'h1', '', '顾问'), state),
    button('刷新', () => void refresh(), 'ghost'),
  )
  const content = box('stack')
  content.hidden = true
  app.append(header, error, reviewNotice, resumeRow, content)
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
  const timeout = numeric('timeoutMs', MAX_TIMEOUT_MS, 180000)
  const timeoutRow = box('row split', label(`超时（毫秒，1–${MAX_TIMEOUT_MS}）`, timeout), timeout)
  const picker = select('model')
  const detail = el('p', 'hint')
  const warning = el('p', 'warning')
  // Fixed seed matching ZCode's ComposerModelMenu so max-effort bubbles drift smoothly without random jumps.
  const effortBubbles = [
    { top: 4, size: 2, duration: 2.6, delay: -0.4 },
    { top: 14, size: 3, duration: 3.2, delay: -2.1 },
    { top: 8, size: 4, duration: 2.8, delay: -1.1 },
    { top: 18, size: 2, duration: 3.6, delay: -0.8 },
    { top: 3, size: 3, duration: 3, delay: -2.5 },
    { top: 12, size: 2, duration: 3.4, delay: -1.7 },
    { top: 6, size: 3, duration: 3.1, delay: -0.9 },
    { top: 17, size: 4, duration: 2.9, delay: -2.3 },
    { top: 10, size: 2, duration: 3.5, delay: -0.2 },
    { top: 2, size: 2, duration: 2.7, delay: -1.8 },
    { top: 15, size: 3, duration: 3.3, delay: -1.2 },
    { top: 7, size: 4, duration: 3.6, delay: -3.1 },
  ]
  const slider = input('effort', 'range', '0')
  slider.className = 'za-slider-range'
  slider.min = '0'
  slider.step = '1'
  const sliderFill = box('za-slider-fill')
  const sliderBubbles = box('za-slider-bubbles')
  sliderBubbles.hidden = true
  for (const bubble of effortBubbles) {
    const dot = el('span')
    dot.style.width = `${bubble.size}px`
    dot.style.height = `${bubble.size}px`
    const lane = el('span', 'za-slider-bubble')
    lane.style.top = `${bubble.top}px`
    lane.style.animationDuration = `${bubble.duration}s`
    lane.style.animationDelay = `${bubble.delay}s`
    lane.append(dot)
    sliderBubbles.append(lane)
  }
  sliderFill.append(sliderBubbles)
  const sliderTrack = box('za-slider-track', box('za-slider-border'), sliderFill)
  const sliderStops = box('za-slider-stops')
  const sliderThumb = box('za-slider-thumb')
  const sliderVisual = box('za-slider-visual', sliderTrack, sliderStops, sliderThumb)
  sliderVisual.setAttribute('aria-hidden', 'true')
  const sliderWrap = box('za-slider', sliderVisual, slider)
  const effort = el('span', 'mono')
  const scale = box('row split hint')
  let effortOptions: { level: Effort; label: string; field: string }[] = []
  let effortKind: 'none' | 'default' | 'switch' | 'tiers' = 'none'
  let stopDots: HTMLSpanElement[] = []
  let hoveredStop = -1
  function paintStops(current: number, filled: boolean) {
    for (let i = 0; i < stopDots.length; i++) {
      const dot = stopDots[i]!
      dot.dataset.filled = String(filled && i <= current)
      dot.dataset.hovered = String(!slider.disabled && hoveredStop === i)
    }
  }
  function rebuildStops(total: number) {
    const count = total > 0 ? total + 1 : 0
    if (stopDots.length === count) return
    hoveredStop = -1
    stopDots = Array.from({ length: count }, () => el('span', 'za-slider-stop'))
    sliderStops.replaceChildren(...stopDots)
  }
  function showEffort() {
    const current = Number.isFinite(slider.valueAsNumber) ? slider.valueAsNumber : 0
    const choice = effortOptions[current - 1]
    const value = choice ? choice.label : '默认'
    text(effort, value)
    slider.setAttribute('aria-valuetext', value)
    const count = effortOptions.length
    const disabled = slider.disabled || count === 0
    sliderWrap.dataset.disabled = String(disabled)
    const ratio = count > 0 ? Math.max(0, Math.min(1, current / count)) : 0
    const filled = !disabled && current > 0
    const isMax = filled && current === count && effortKind === 'tiers'
    sliderFill.dataset.max = String(isMax)
    sliderFill.style.width = filled ? `calc(14px + (100% - 28px) * ${ratio})` : '0'
    sliderBubbles.hidden = !isMax
    sliderThumb.hidden = disabled
    sliderThumb.style.left = `calc((100% - 28px) * ${ratio})`
    paintStops(current, filled)
  }
  slider.onpointermove = (event) => {
    const count = effortOptions.length
    if (slider.disabled || count <= 0 || event.pointerType === 'touch') {
      if (hoveredStop !== -1) {
        hoveredStop = -1
        paintStops(slider.valueAsNumber, slider.valueAsNumber > 0)
      }
      return
    }
    const rect = slider.getBoundingClientRect()
    const trackWidth = rect.width - 28
    if (trackWidth <= 0) return
    const index = Math.round(((event.clientX - rect.left - 14) / trackWidth) * count)
    const center = rect.left + 14 + (trackWidth * index) / count
    const next = index >= 0 && index <= count && Math.abs(event.clientX - center) <= 10 ? index : -1
    if (next !== hoveredStop) {
      hoveredStop = next
      paintStops(slider.valueAsNumber, slider.valueAsNumber > 0)
    }
  }
  slider.onpointerleave = () => {
    if (hoveredStop === -1) return
    hoveredStop = -1
    paintStops(slider.valueAsNumber, !slider.disabled && slider.valueAsNumber > 0)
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
    sliderWrap,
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
    const notice = reviewWarning(v)
    text(reviewNotice, notice)
    reviewNotice.hidden = !notice
    reviewNotice.classList.toggle('warning', !!notice)
    resumeRow.hidden = !v.reviewHalt || s.mode === 'off'
    resumeReview.disabled = v.busy || edits > 0 || testing > 0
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
    test.disabled = !model || !provider?.hasKey || v.busy || edits > 0 || testing > 0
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
          ? '缺少凭据（或当前为占位符）。请在「供应商与凭据」中编辑，系统密钥链无法直接导入。'
          : eligibility === 'unsupported_effort'
            ? '当前选择的推理档位不受支持，请调整推理强度或恢复默认。'
            : eligibility === 'same_model'
              ? '当前顾问与主模型相同且没有独立推理档位，实际咨询不可用。请更换更强模型或选择独立档位。'
              : '',
    )
    if (!editing.has(slider)) {
      effortOptions = cap?.options ?? []
      effortKind = cap?.kind ?? 'none'
      effortBox.hidden = !model
      slider.max = String(effortOptions.length)
      slider.disabled = !effortOptions.length
      rebuildStops(effortOptions.length)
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
  // A connection test holds its request for the whole timeout. It runs beside the
  // queue: polls stay live and an edit, which revokes the test on the server, is
  // not delayed behind it. An edit made meanwhile is authoritative whether or not
  // it succeeded: its outcome, an error included, is not overwritten by the test.
  let testing = 0
  let edits = 0
  let version = 0
  let snapshot = 0
  const edit = (action: Action) => ['select', 'save', 'delete', 'import'].includes(action)
  function accept(action: Action, result: View) {
    view = result
    history.update(result, action)
    if (result.message || !['state', 'history', 'original'].includes(action)) text(status, result.message ?? '')
    if (action !== 'state' || error.dataset.action === 'state') text(error, '')
  }
  function reject(action: Action) {
    error.dataset.action = action
    text(error, action === 'state' ? '未能获取顾问状态，请刷新重试。' : '操作失败，请检查配置和插件连接后重试。')
    if (action !== 'state') text(status, '')
  }
  function run(action: Action, args?: Record<string, unknown>): Promise<View | undefined> {
    if (action === 'test') {
      const started = version
      testing++
      test.disabled = true
      text(status, '正在测试连接…')
      return (async () => {
        try {
          const result = await call(action, args)
          snapshot++
          if (!disposed) {
            if (version === started && edits === 0) accept('test', result)
            else {
              history.update(result, 'test')
              text(status, result.message ?? '')
              void refresh()
            }
          }
          return result
        } catch {
          snapshot++
          // A failure reported after an edit belongs to a test that edit ended.
          if (!disposed) {
            if (version === started && edits === 0) {
              reject('test')
              if (view?.busy) void refresh()
            } else void refresh()
          }
        } finally {
          testing--
          if (!disposed && view) render(view)
        }
      })()
    }
    const mutating = edit(action)
    if (mutating) {
      version++
      edits++
      test.disabled = true
    }
    if (action === 'import') importButton.disabled = true
    const work = queue.then(async () => {
      if (disposed) {
        if (action === 'select') pending--
        if (mutating) edits--
        if (action === 'import') importButton.disabled = false
        return
      }
      if (action === 'state') scheduled = undefined
      if (action === 'import') text(status, '正在导入…')
      const seen = snapshot
      try {
        const result = await call(action, args)
        if (disposed) return
        if (!mutating && seen !== snapshot) {
          if (action === 'history') history.update(result, action)
          void refresh()
          return result
        }
        accept(action, result)
        return result
      } catch {
        if (!disposed) {
          if (action === 'state' && seen !== snapshot) void refresh()
          else reject(action)
        }
      } finally {
        if (action === 'select') pending--
        if (mutating) {
          edits--
          version++
        }
        if (action === 'import') importButton.disabled = false
        if (!disposed && view) render(view)
      }
    })
    queue = work.then(() => {})
    return work
  }
  function change(patch: Record<string, unknown>) {
    pending++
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
