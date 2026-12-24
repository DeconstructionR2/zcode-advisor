import { count, duration, source, text, type Run, type UI } from './dom.ts'
import type { VerdictCounts } from '../core/state-ledger.ts'
import type { Action, View } from './contract.ts'

export function tokens(usage?: { input: number; output: number; cached: number }) {
  if (!usage) return '用量未知（未报告）'
  const { input, output, cached } = usage
  const rate = input ? `${Number(((cached / input) * 100).toFixed(1))}%` : '未知'
  return `输入 ${count(input)} · 输出 ${count(output)} · 缓存命中 ${count(cached)} tokens（命中率 ${rate}）`
}

const outcomes = new Map(
  Object.entries({
    advice: '有建议',
    no_concerns: '未发现问题',
    connected: '已连接',
    truncated: '输出截断',
    model_unavailable: '模型不可用',
    busy: '当时已有评审在进行',
    review_cooldown: '当时处于超时冷却期',
    rate_limit_cooldown: '当时处于限流冷却期',
    final_capped: '已达终审打回上限',
    consult_limit: '已达咨询上限',
    provider_error: '供应商错误',
    timed_out: '超时',
    cancelled: '已取消',
    rate_limited: '限流',
    context_overflow: '超出上下文',
    steered: '已中断',
    superseded: '已被新请求取代',
    non_english: '非英文回复',
    empty_response: '无可见正文',
    withheld: '未返回内容',
  }),
)

export function reviewWarning(view: View) {
  const { finalNotice, reviewHalt, reviewCooldownUntil, reviewCooldownReason } = view
  const warnings: string[] = []
  if (reviewHalt) {
    const check = reviewHalt === 404 ? '模型名称和服务地址' : '供应商凭据和访问权限'
    const manual = view.selection.mode === 'tool' || view.selection.mode === 'hybrid'
    const recovery = manual
      ? '修正配置、测试连通通过、重新启用或成功手动咨询后恢复'
      : '修正配置、测试连通通过或重新启用后恢复'
    warnings.push(`自动评审已暂停（HTTP ${reviewHalt}）。请检查${check}，${recovery}。`)
  } else if (finalNotice === 'review_halted') {
    warnings.push('上次自动评审未完成。')
  } else if (finalNotice) warnings.push(`上次终审未完成（${outcomes.get(finalNotice) ?? '请查看账本'}）。`)
  if (reviewCooldownUntil && reviewCooldownUntil > Date.now()) {
    const resume = new Date(reviewCooldownUntil).toLocaleTimeString('zh-CN')
    const label = reviewCooldownReason === 'rate_limited' ? '自动评审触发限流' : '自动评审超时'
    warnings.push(`${label}，${resume} 后可再次巡检或终审。`)
  }
  if (!reviewHalt && view.reviewHealth?.alert) {
    warnings.push(`自动评审异常告警（${view.reviewHealth.alert.summary}）：${view.reviewHealth.alert.action}`)
  }
  return warnings.join(' ')
}

export function ledger(ui: UI, compact: boolean, run: Run) {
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
  const verdictLabels: Record<keyof VerdictCounts, string> = {
    proceed: '可继续',
    proceed_with_changes: '修改后继续',
    stop: '暂停重审',
    unknown: '结论未解析',
  }
  function verdictSummary(counts?: VerdictCounts) {
    if (!counts) return ''
    const parts = (['proceed', 'proceed_with_changes', 'stop', 'unknown'] as const)
      .filter((key) => counts[key] > 0)
      .map((key) => `${verdictLabels[key]} ${count(counts[key])}`)
    return parts.length ? ` · 结论：${parts.join(' / ')}` : ''
  }
  type Entry = View['history'][number]
  const known = new Set<number>()
  let cursor: number | undefined
  let oldest = Infinity, newest = 0
  const loaded = {
    calls: 0,
    tests: 0,
    duration: 0,
    input: 0,
    output: 0,
    cached: 0,
    reported: 0,
    verdicts: { proceed: 0, proceed_with_changes: 0, stop: 0, unknown: 0 } as VerdictCounts,
  }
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
    const { seq, at, kind, provider, model, effort, usage, outcome, verdict } = entry
    if (known.has(seq)) return
    const row = el('li')
    const skipped = outcome === 'final_capped'
    const title = [
      kind === 'tool' && entry.subagent ? '子智能体咨询' : kinds[kind],
      outcomes.get(outcome) ?? outcome,
      verdict ? (verdictLabels[verdict] ?? verdict) : '',
      skipped ? '' : duration(entry.duration),
    ]
      .filter(Boolean)
      .join(' · ')
    const details = disclosure(title)
    const meta = [new Date(at).toLocaleString('zh-CN'), provider, model, effort, source(entry.source)]
      .filter(Boolean)
      .join(' · ')
    details.firstElementChild!.append(el('span', 'hint', meta))
    details.append(el('p', 'hint', `#${seq} · ${skipped ? '本次未调用顾问' : tokens(usage)}`))
    if (!skipped) advice(details, entry)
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
    if (skipped) return
    if (kind === 'test') {
      loaded.tests++
      return
    }
    loaded.calls++
    loaded.duration += entry.duration
    if (verdict && verdict in loaded.verdicts) loaded.verdicts[verdict]++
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
    more.hidden = !cursor || cursor <= 1 || known.size === (view.totals?.entries ?? view.totals?.calls)
    if (latestAdvice !== undefined || action === 'state')
      text(preview, latestAdvice?.trim() ? `最近建议 · ${latestAdvice}` : '')
    if (!view.totals && (older || action === 'original') && sessionTotals) return
    sessionTotals = view.totals
    const sum = sessionTotals ?? loaded
    const scope = sessionTotals ? '本会话' : '已加载'
    const missing = sum.calls - sum.reported
    const coverage = missing ? ` · ${count(missing)} 次用量未知` : ''
    const verdictStats = verdictSummary(sessionTotals?.verdicts ?? loaded.verdicts)
    const testCount = sessionTotals?.tests ?? loaded.tests
    const testNote = testCount ? `（另含 ${count(testCount)} 次连接测试）` : ''
    text(
      totals,
      sum.calls
        ? `${scope} ${count(sum.calls)} 次 · 总耗时 ${duration(sum.duration)}${coverage}${verdictStats}${testNote}\n` +
          (sum.reported ? `${missing ? '已报告：' : ''}${tokens(sum)}` : '输入、输出和缓存命中率未知')
        : testCount
          ? `本会话暂无顾问咨询记录（含 ${count(testCount)} 次连接测试）。`
          : '本会话暂无顾问记录。',
    )
  }
  let sessionTotals: View['totals']
  return { section: compact ? box('stack', summary, section) : section, update }
}
