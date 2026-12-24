import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { JSDOM } from 'jsdom'
import type { Call, View } from '../src/ui/contract.ts'
import { mount } from '../src/ui/controls.ts'

function sample(): View {
  const model = {
    id: 'model/1',
    name: '<img src=x>',
    supportsImages: true,
    contextWindow: 32768,
    efforts: ['low', 'xhigh'] as const,
  }
  return {
    busy: false,
    steps: 3,
    source: 'sidecar',
    selection: {
      mode: 'hybrid',
      midTurn: false,
      reviewEverySteps: 5,
      timeoutMs: 180000,
      provider: 'a/b',
      model: model.id,
      effort: 'xhigh',
    },
    providers: [
      {
        id: 'a/b',
        name: 'First',
        baseURL: 'https://example.com/v1',
        protocol: 'chat',
        hasKey: true,
        models: [
          { ...model, efforts: [...model.efforts] },
          { id: 'two', contextWindow: 2048, supportsImages: false, efforts: [], mapping: 'none' },
        ],
      },
      {
        id: 'a',
        name: 'Second',
        baseURL: 'https://example.org',
        protocol: 'gemini',
        hasKey: false,
        models: [{ ...model, efforts: ['high'] }],
      },
    ],
    history: [],
  }
}
function fixture(t: TestContext, compact = false, view = sample(), handler?: Call) {
  const { window } = new JSDOM('<!doctype html><main></main>')
  const main = window.document.querySelector('main')!
  const tree = compact ? main.attachShadow({ mode: 'open' }) : window.document
  const root = window.document.createElement('div')
  ;(compact ? tree : main).appendChild(root)
  const calls: Parameters<Call>[] = []
  const controls = mount(
    root,
    async (action, args) => {
      calls.push([action, args])
      if (handler) return handler(action, args)
      if (action === 'select') {
        Object.assign(view.selection, args)
        if (args?.effort === null) delete view.selection.effort
      }
      return { ...view, message: action === 'test' ? '连接成功' : undefined }
    },
    compact,
  )
  t.after(() => {
    controls.dispose()
    window.close()
  })
  function get<T extends HTMLElement = HTMLInputElement>(selector: string) {
    const node = root.querySelector<T>(selector)
    assert.ok(node, selector)
    return node
  }
  function button(name: string) {
    const b = Array.from(root.querySelectorAll('button')).find((b) => b.textContent === name)
    assert.ok(b, name)
    return b
  }
  function change(node: HTMLElement, type = 'change') {
    node.dispatchEvent(new window.Event(type, { bubbles: true }))
  }
  return { window, tree, root, get, button, change, calls, view, ...controls }
}

test('a capped final review is visible without inflating call totals or hiding earlier history', async (t) => {
  const { view, root, refresh, button } = fixture(t)
  view.finalNotice = 'final_capped'
  view.history = [{ seq: 14, at: 100, kind: 'final', outcome: 'final_capped', text: '', duration: 0 }]
  view.totals = { calls: 1, entries: 2, duration: 5, input: 10, output: 1, cached: 0, reported: 1 }
  await refresh()
  assert.match(root.querySelector('.review-notice')!.textContent!, /上限/)
  assert.match(root.querySelector('ol')!.textContent!, /上限/)
  assert.doesNotMatch(root.querySelector('ol')!.textContent!, /用量未知/)
  assert.equal(button('加载更早记录').hidden, false)
  view.history.push({ seq: 9, at: 90, kind: 'final', outcome: 'advice', text: 'Check the result.', duration: 5 })
  await refresh()
  assert.equal(button('加载更早记录').hidden, true)
  delete view.totals
  await refresh()
  assert.match(root.querySelector('.totals')!.textContent!, /已加载 1 次/)
})

test('the final review warning is session state, independent of configuration and action messages', async (t) => {
  for (const compact of [true, false]) {
    const { refresh, view, get } = fixture(t, compact)
    view.finalNotice = 'rate_limited'
    await refresh()
    const notice = get('.review-notice')
    assert.equal(notice.hidden, false)
    assert.match(notice.textContent!, /终审未完成.*限流/)
    view.finalNotice = undefined
    view.reviewCooldownUntil = Date.now() + 60_000
    await refresh()
    assert.match(notice.textContent!, /自动评审超时/)
    assert.doesNotMatch(notice.textContent!, /终审未完成/)
    view.reviewCooldownReason = 'rate_limited'
    await refresh()
    assert.match(notice.textContent!, /自动评审触发限流/)
    assert.doesNotMatch(notice.textContent!, /自动评审超时/)
    view.finalNotice = 'rate_limit_cooldown'
    view.reviewCooldownUntil = Date.now() - 1
    view.reviewCooldownReason = undefined
    await refresh()
    assert.match(notice.textContent!, /终审未完成.*限流冷却期/)
    view.finalNotice = undefined
    await refresh()
    assert.equal(notice.hidden, true)
    assert.equal(notice.textContent, '')
    view.reviewHalt = 401
    await refresh()
    assert.match(notice.textContent!, /已暂停.*401.*凭据.*手动咨询.*恢复/)
    view.selection.mode = 'proactive'
    await refresh()
    assert.match(notice.textContent!, /已暂停.*401.*凭据.*恢复/)
    assert.doesNotMatch(notice.textContent!, /手动咨询/)
    view.reviewHalt = 404
    await refresh()
    assert.match(notice.textContent!, /已暂停.*404.*模型名称/)
    view.reviewHalt = undefined
    await refresh()
    assert.equal(notice.hidden, true)
  }
})

test('shared shadow controls select exact provider/model, filter effort levels and change review settings', async (t) => {
  const { root, get, change, calls, refresh, button } = fixture(t, true)
  await refresh()
  assert.equal(calls.length, 1)
  assert.equal(root.querySelectorAll('optgroup').length, 2)
  assert.equal(root.querySelector('img'), null)
  assert.match(root.textContent!, /备用记录/)
  assert.equal(get('[name=effort]').getAttribute('aria-valuetext'), 'xhigh')
  const effort = get('[name=effort]')
  effort.value = '1'
  change(effort, 'input')
  assert.equal(effort.getAttribute('aria-valuetext'), 'low')
  change(effort)
  await settle()
  assert.deepEqual(calls.at(-1), ['select', { effort: 'low' }])
  button('恢复默认').click()
  await settle()
  assert.deepEqual(calls.at(-1), ['select', { effort: null }])
  get('[name=midTurn]').click()
  await settle()
  assert.deepEqual(calls.at(-1), ['select', { midTurn: true }])
  const steps = get('[name=reviewEverySteps]')
  assert.equal(steps.parentElement!.hidden, false)
  steps.value = '31'
  change(steps)
  await settle()
  assert.equal(steps.value, '5')
  steps.value = '30'
  change(steps)
  get('[name=mode][value=proactive]').click()
  await settle()
  assert.deepEqual(calls.slice(-2), [
    ['select', { reviewEverySteps: 30 }],
    ['select', { mode: 'proactive' }],
  ])
  assert.equal(get('[name=midTurn]').parentElement!.hidden, true)
  const timeout = get('[name=timeoutMs]')
  assert.equal(timeout.min, '1')
  assert.equal(timeout.max, '600000')
  timeout.value = '11000'
  change(timeout)
  await settle()
  assert.deepEqual(calls.at(-1), ['select', { timeoutMs: 11000 }])
  timeout.value = '300000'
  change(timeout)
  await settle()
  assert.deepEqual(calls.at(-1), ['select', { timeoutMs: 300000 }])
  timeout.value = '600000'
  change(timeout)
  await settle()
  assert.deepEqual(calls.at(-1), ['select', { timeoutMs: 600000 }])
  timeout.value = '600001'
  change(timeout)
  await settle()
  assert.equal(timeout.value, '600000')
  assert.equal(calls.at(-1)?.[1]?.timeoutMs, 600000)
  button('测试连通性').click()
  await settle()
  assert.match(root.textContent!, /连接成功/)
  const picker = get<HTMLSelectElement>('[name=model]')
  picker.selectedIndex = 3
  change(picker)
  await settle()
  assert.deepEqual(calls.at(-1), ['select', { provider: 'a', model: 'model/1', effort: null }])
  assert.equal(effort.max, '1')
  assert.equal(button('测试连通性').disabled, true)
  assert.match(root.textContent!, /缺少凭据/)
  button('导入 ZCode 供应商').click()
  await settle()
  assert.equal(calls.at(-1)?.[0], 'import')
})

test('polls preserve drafts and focus; edit sends a full schema-safe provider, never plaintext', async (t) => {
  const { get, button, calls, view, tree, refresh, change, root } = fixture(t, true)
  await refresh()
  const steps = get('[name=reviewEverySteps]')
  steps.value = '2'
  change(steps, 'input')
  await refresh()
  assert.equal(steps.value, '2')
  get<HTMLSelectElement>('select[name=editProvider]').closest('details')!.open = true
  button('编辑').click()
  const name = get('[name=name]')
  name.value = 'Edited'
  name.focus()
  name.setSelectionRange(1, 3)
  view.busy = true
  await refresh()
  assert.equal(tree.activeElement, name)
  assert.equal(name.selectionStart, 1)
  assert.equal(name.value, 'Edited')
  assert.match(root.textContent!, /评审中/)
  const key = get('[name=credential]')
  key.value = 'not-a-reference'
  button('保存供应商').click()
  await settle()
  assert.equal(key.value, '')
  assert.equal(
    calls.some(([action]) => action === 'save'),
    false,
  )
  key.value = '${ADVISOR_KEY}'
  button('保存供应商').click()
  await settle()
  const { hasKey, ...provider } = view.providers[0]
  assert.deepEqual(calls.at(-1), [
    'save',
    { provider: { ...provider, name: 'Edited' }, credential: '${ADVISOR_KEY}' },
  ])
  assert.equal(root.querySelector('form'), null)
})

test('empty catalog accepts a new provider and seals a direct key with RSA-OAEP SHA-256', async (t) => {
  const subtle = globalThis.crypto.subtle
  const pair = await subtle.generateKey(
    { name: 'RSA-OAEP', hash: 'SHA-256', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ['encrypt', 'decrypt'],
  )
  const view: View = { ...sample(), providers: [], publicKey: await subtle.exportKey('jwk', pair.publicKey) }
  const { window, get, button, calls, refresh, root } = fixture(t, false, view)
  Object.defineProperty(window.crypto, 'subtle', { value: subtle })
  await refresh()
  assert.equal(get('[name=model]').disabled, true)
  button('新增供应商').click()
  get('[name=id]').value = 'demo'
  get('[name=name]').value = 'Demo'
  get('[name=baseURL]').value = 'https://example.org'
  get('[name=modelId]').value = 'model'
  get('[name=efforts][value=high]').click()
  const key = get('[name=credential]')
  assert.equal(key.type, 'password')
  const secret = globalThis.crypto.randomUUID()
  key.value = secret
  button('保存供应商').click()
  assert.equal(key.value, '')
  await t.waitFor(() => assert.equal(calls.at(-1)?.[0], 'save'))
  const args = calls.at(-1)![1]!
  assert.ok(!('credential' in args))
  assert.deepEqual(args.provider, {
    id: 'demo',
    name: 'Demo',
    protocol: 'chat',
    baseURL: 'https://example.org',
    models: [{ id: 'model', supportsImages: false, contextWindow: 128000, efforts: ['high'] }],
  })
  assert.equal(JSON.stringify(calls).includes(secret), false)
  assert.equal(root.textContent!.includes(secret), false)
  const raw = await subtle.decrypt(
    { name: 'RSA-OAEP' },
    pair.privateKey,
    Buffer.from(String(args.sealed), 'base64'),
  )
  assert.equal(new TextDecoder().decode(raw), secret)
})

test('history pages merge by sequence without double-counting cache or closing open details', async (t) => {
  const view = sample()
  const entry = {
    seq: 16,
    at: 1000,
    kind: 'tool' as const,
    outcome: 'advice',
    duration: 120,
    text: '<script>unsafe()</script>',
    usage: { input: 90, output: 40, cached: 50 },
  }
  view.history = [entry]
  const { root, get, button, calls, refresh } = fixture(t, false, view, async (action, args) =>
    action === 'history' ? { ...view, history: args?.before === 16 ? [{ ...entry, seq: 7 }] : [] } : view,
  )
  await refresh()
  const row = get<HTMLDetailsElement>('li details')
  row.open = true
  button('加载更早记录').click()
  await settle()
  assert.deepEqual(calls.at(-1), ['history', { before: 16 }])
  view.history = [{ ...entry, seq: 18 }, entry]
  await refresh()
  assert.equal(root.querySelectorAll('li').length, 3)
  assert.equal(row.open, true)
  assert.equal(row.isConnected, true)
  assert.match(root.textContent!, /输入 270 · 输出 120 · 缓存命中 150/)
  assert.equal(root.querySelector('script'), null)
  assert.ok(row.textContent!.includes(entry.text))
  button('加载更早记录').click()
  await settle()
  assert.deepEqual(calls.at(-1), ['history', { before: 7 }])
  assert.equal(button('加载更早记录').hidden, true)
})

test('an event burst during an in-flight poll keeps one trailing read and ordered edits', async (t) => {
  const view = sample()
  let resume!: (value: View) => void
  let reads = 0
  const { get, refresh, calls } = fixture(t, true, view, async (action, args) => {
    if (action === 'state' && ++reads === 2)
      return new Promise((done) => {
        resume = done
      })
    if (action === 'select') Object.assign(view.selection, args)
    return view
  })
  await refresh()
  const poll = refresh()
  await settle()
  get('[name=mode][value=tool]').click()
  const events = [refresh(), refresh(), refresh()]
  resume(structuredClone(view))
  await Promise.all([poll, ...events])
  assert.deepEqual(
    calls.map(([action]) => action),
    ['state', 'state', 'select', 'state'],
  )
  assert.equal(get('[name=mode][value=tool]').checked, true)
})

test('a pending connection test does not hold back polls and edits, nor overwrite them when it returns late', async (t) => {
  const view = sample()
  const asked = Promise.withResolvers<void>()
  let finishTest!: (value: View) => void
  const { get, button, calls, refresh, root } = fixture(t, true, view, async (action, args) => {
    if (action === 'test') {
      asked.resolve()
      // A slow endpoint holds the request for the whole timeout.
      return new Promise<View>((done) => {
        finishTest = done
      })
    }
    if (action === 'select') Object.assign(view.selection, args)
    return view
  })
  await refresh()
  button('测试连通性').click()
  await asked.promise
  assert.equal(button('测试连通性').disabled, true)
  const poll = refresh()
  get('[name=mode][value=tool]').click()
  await settle()
  // Both ran while the test is still pending.
  assert.deepEqual(
    calls.map(([action]) => action),
    ['state', 'test', 'state', 'select'],
  )
  assert.equal(get<HTMLInputElement>('[name=mode][value=tool]').checked, true)
  assert.equal(button('测试连通性').disabled, true)
  // The late reply is a snapshot from before that edit.
  const stale = structuredClone(view)
  stale.selection.mode = 'hybrid'
  finishTest({ ...stale, message: '连接成功' })
  await poll
  await settle()
  assert.match(root.textContent!, /连接成功/)
  assert.equal(get<HTMLInputElement>('[name=mode][value=tool]').checked, true)
  // It is not trusted as the view: a fresh read follows it and the button is usable again.
  assert.deepEqual(
    calls.map(([action]) => action),
    ['state', 'test', 'state', 'select', 'state'],
  )
  assert.equal(button('测试连通性').disabled, false)
})

test('a failed edit made during a pending connection test keeps its error when the test then succeeds', async (t) => {
  const view = sample()
  const asked = Promise.withResolvers<void>()
  let finishTest!: (value: View) => void
  const { get, button, refresh, root } = fixture(t, true, view, async (action) => {
    if (action === 'test') {
      asked.resolve()
      return new Promise<View>((done) => {
        finishTest = done
      })
    }
    if (action === 'select') throw Error('rejected by the server')
    return view
  })
  await refresh()
  button('测试连通性').click()
  await asked.promise
  get('[name=mode][value=tool]').click()
  await settle()
  assert.match(root.textContent!, /操作失败/)
  // The test replies later: its result is shown, the edit's failure is not erased.
  finishTest({ ...structuredClone(view), message: '连接成功' })
  await settle()
  assert.match(root.textContent!, /操作失败/)
  assert.match(root.textContent!, /连接成功/)
  assert.equal(button('测试连通性').disabled, false)
})

test('a late failed connection test after an edit shows no stray error and refreshes instead', async (t) => {
  const view = sample()
  const asked = Promise.withResolvers<void>()
  let failTest!: (reason: Error) => void
  const { get, button, calls, refresh, root } = fixture(t, true, view, async (action, args) => {
    if (action === 'test') {
      asked.resolve()
      return new Promise<View>((_done, reject) => {
        failTest = reject
      })
    }
    if (action === 'select') Object.assign(view.selection, args)
    return view
  })
  await refresh()
  button('测试连通性').click()
  await asked.promise
  get('[name=mode][value=tool]').click()
  await settle()
  const before = calls.length
  // The edit ended that test on the server; its late failure is not the user's to see.
  failTest(Error('transport failed'))
  await settle()
  assert.equal(root.textContent!.includes('操作失败'), false)
  assert.equal(get<HTMLInputElement>('[name=mode][value=tool]').checked, true)
  assert.equal(calls.slice(before).some(([action]) => action === 'state'), true)
  assert.equal(button('测试连通性').disabled, false)
})

test('a connection test reports its own result and failure and never leaves the button locked', async (t) => {
  const view = sample()
  let fail = false
  const { button, calls, refresh, root } = fixture(t, true, view, async (action) => {
    if (action === 'test') {
      if (fail) throw Error('private error')
      return { ...structuredClone(view), busy: true, message: '连接成功' }
    }
    return view
  })
  await refresh()
  button('测试连通性').click()
  await settle()
  assert.match(root.textContent!, /连接成功/)
  assert.equal(calls.at(-1)?.[0], 'test')
  // The reply is a server snapshot too: the review it reports is shown at once.
  assert.match(root.textContent!, /评审中/)
  assert.equal(button('测试连通性').disabled, true)
  view.busy = false
  await refresh()
  assert.equal(button('测试连通性').disabled, false)
  fail = true
  button('测试连通性').click()
  await settle()
  assert.match(root.textContent!, /操作失败/)
  assert.equal(root.textContent!.includes('private error'), false)
  assert.equal(button('测试连通性').disabled, false)
})

test('failed state can be retried; a late response cannot repopulate a disposed mount', async (t) => {
  let resolve!: (view: View) => void
  let first = true
  const { root, refresh, dispose, calls } = fixture(t, false, sample(), async () => {
    if (first) {
      first = false
      throw Error('private error')
    }
    return new Promise((done) => {
      resolve = done
    })
  })
  await refresh()
  assert.match(root.textContent!, /刷新重试/)
  assert.ok(!root.textContent!.includes('private error'))
  const pending = refresh()
  await settle()
  dispose()
  resolve(sample())
  await pending
  await refresh()
  assert.equal(calls.length, 2)
  assert.equal(root.childElementCount, 0)
})

test('reasoning capabilities distinguish default, switch, Gemini tiers, same-model warning and ledger originals', async (t) => {
  const view = sample()
  view.providers = [
    {
      id: 'g',
      name: 'Google',
      baseURL: 'https://generativelanguage.googleapis.com/v1beta',
      protocol: 'gemini',
      hasKey: true,
      models: [{ id: 'gemini-3-pro', contextWindow: 1000000, supportsImages: true, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }],
    },
    {
      id: 'k',
      name: 'Kimi',
      baseURL: 'https://api.moonshot.ai/v1',
      protocol: 'kimi',
      hasKey: true,
      models: [
        { id: 'kimi-k2', contextWindow: 128000, supportsImages: false, efforts: ['high'] },
        { id: 'glm-5.4', contextWindow: 128000, supportsImages: true, efforts: [] },
      ],
    },
  ]
  view.selection = {
    mode: 'hybrid',
    midTurn: false,
    reviewEverySteps: 5,
    timeoutMs: 180000,
    provider: 'g',
    model: 'gemini-3-pro',
    effort: 'xhigh',
  }
  view.eligibility = 'same_model'
  view.totals = { calls: 3, duration: 900, input: 200, output: 80, cached: 100, reported: 2 }
  view.latestAdvice = 'Check edge cases.'
  view.history = [
    {
      seq: 9,
      at: 2000,
      kind: 'tool',
      outcome: 'advice',
      duration: 300,
      text: 'Clipped advice.\n[The advice was cut to fit the conversation.]',
      hasOriginal: true,
    },
  ]
  const { root, get, button, refresh } = fixture(t, false, view, async (action, args) => {
    if (action === 'original') return { ...view, original: 'Full sanitized original advice.' }
    return view
  })
  await refresh()
  // Gemini deduplicates high/xhigh/max into 3 options (LOW, MEDIUM, HIGH) and maps xhigh -> HIGH.
  const slider = get('[name=effort]')
  assert.equal(slider.max, '3')
  assert.equal(slider.getAttribute('aria-valuetext'), 'HIGH')
  assert.match(root.textContent!, /不可用/)
  assert.match(root.textContent!, /与主模型相同/)
  assert.match(root.textContent!, /1 次用量未知/)
  assert.match(root.textContent!, /命中率 50%/)
  assert.match(root.textContent!, /最近建议 · Check edge cases\./)
  assert.match(root.textContent!, /用量未知（未报告）/)

  button('查看脱敏原文').click()
  await settle()
  assert.match(root.textContent!, /Full sanitized original advice\./)

  // Switch model (Kimi default) offers a single switch option.
  view.selection = { ...view.selection, provider: 'k', model: 'kimi-k2', effort: 'high' }
  view.eligibility = 'ready'
  await refresh()
  assert.equal(slider.max, '1')
  assert.equal(slider.getAttribute('aria-valuetext'), '显式开启')

  // Unrecognized model with empty efforts guides the user to configure capabilities.
  view.selection = { ...view.selection, provider: 'k', model: 'glm-5.4', effort: undefined }
  await refresh()
  assert.equal(slider.disabled, true)
  assert.match(root.textContent!, /未声明推理能力.*供应商与凭据/)
})

test('an open editor seals with the key published at submit time, after the service rotated it', async (t) => {
  const subtle = globalThis.crypto.subtle
  const make = () =>
    subtle.generateKey(
      { name: 'RSA-OAEP', hash: 'SHA-256', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
      true,
      ['encrypt', 'decrypt'],
    )
  const before = await make()
  const after = await make()
  const view: View = { ...sample(), providers: [], publicKey: await subtle.exportKey('jwk', before.publicKey) }
  const { window, get, button, calls, refresh, root } = fixture(t, false, view)
  Object.defineProperty(window.crypto, 'subtle', { value: subtle })
  await refresh()
  button('新增供应商').click()
  // The form opened under the old key. The MCP service then restarts and the
  // next background poll delivers its new key.
  view.publicKey = await subtle.exportKey('jwk', after.publicKey)
  await refresh()
  assert.ok(root.querySelector('form'))
  get('[name=id]').value = 'demo'
  get('[name=name]').value = 'Demo'
  get('[name=baseURL]').value = 'https://example.org'
  get('[name=modelId]').value = 'model'
  const key = get('[name=credential]')
  const secret = globalThis.crypto.randomUUID()
  key.value = secret
  button('保存供应商').click()
  await t.waitFor(() => assert.equal(calls.at(-1)?.[0], 'save'))
  const args = calls.at(-1)![1]!
  assert.ok(!('credential' in args))
  const sealed = Buffer.from(String(args.sealed), 'base64')
  assert.equal(new TextDecoder().decode(await subtle.decrypt({ name: 'RSA-OAEP' }, after.privateKey, sealed)), secret)
  await assert.rejects(subtle.decrypt({ name: 'RSA-OAEP' }, before.privateKey, sealed))
})

test('provider editor supports two-step delete and clearing a saved credential', async (t) => {
  const { get, button, calls, refresh } = fixture(t, false)
  await refresh()
  get<HTMLSelectElement>('select[name=editProvider]').closest('details')!.open = true
  button('删除供应商').click()
  assert.equal(
    calls.some(([a]) => a === 'delete'),
    false,
  )
  button('确认删除').click()
  await settle()
  assert.deepEqual(calls.at(-1), ['delete', { providerId: 'a/b' }])

  button('编辑').click()
  get('[name=clearCredential]').click()
  button('保存供应商').click()
  await settle()
  assert.equal(calls.at(-1)?.[0], 'save')
  assert.equal(calls.at(-1)?.[1]?.clearCredential, true)
})

test('in-flight save, delete and import disable connection tests and never let a stale test overwrite them', async (t) => {
  const view = sample()
  let finishImport!: (value: View) => void
  let failSave!: (reason: Error) => void
  let finishDelete!: (value: View) => void
  const { get, button, calls, refresh, root } = fixture(t, false, view, async (action) => {
    if (action === 'import') {
      return new Promise<View>((done) => {
        finishImport = done
      })
    }
    if (action === 'save') {
      return new Promise<View>((_done, reject) => {
        failSave = reject
      })
    }
    if (action === 'delete') {
      return new Promise<View>((done) => {
        finishDelete = done
      })
    }
    return view
  })
  await refresh()

  button('导入 ZCode 供应商').click()
  await settle()
  assert.equal(button('测试连通性').disabled, true)
  button('测试连通性').click()
  assert.equal(
    calls.some(([action]) => action === 'test'),
    false,
  )
  const imported = structuredClone(view)
  imported.providers.push({
    id: 'imported',
    name: 'IMPORTED',
    baseURL: 'https://imported.example/v1',
    protocol: 'chat',
    hasKey: true,
    models: [{ id: 'm1', contextWindow: 8192, supportsImages: false, efforts: [] }],
  })
  finishImport({ ...imported, message: '导入完成' })
  await settle()
  assert.match(root.textContent!, /导入完成/)
  assert.match(root.textContent!, /IMPORTED/)
  assert.equal(button('测试连通性').disabled, false)

  get<HTMLSelectElement>('select[name=editProvider]').closest('details')!.open = true
  button('编辑').click()
  button('保存供应商').click()
  await settle()
  assert.equal(button('测试连通性').disabled, true)
  failSave(Error('save failed'))
  await settle()
  assert.match(root.textContent!, /操作失败/)
  assert.equal(button('测试连通性').disabled, false)

  button('取消').click()
  button('删除供应商').click()
  button('确认删除').click()
  await settle()
  assert.equal(button('测试连通性').disabled, true)
  finishDelete({ ...view, message: '已删除供应商' })
  await settle()
  assert.match(root.textContent!, /已删除供应商/)
  assert.equal(button('测试连通性').disabled, false)
})

test('a state poll started during a connection test cannot overwrite its finished snapshot when returning late', async (t) => {
  const view = sample()
  const testAsked = Promise.withResolvers<void>()
  const pollAsked = Promise.withResolvers<void>()
  let finishTest!: (value: View) => void
  let failTest!: (reason: Error) => void
  let finishPoll!: (value: View) => void
  let failNextTest = false
  let stateCalls = 0
  const { button, calls, refresh, root } = fixture(t, true, view, async (action) => {
    if (action === 'test') {
      testAsked.resolve()
      return new Promise<View>((done, reject) => {
        if (failNextTest) failTest = reject
        else finishTest = done
      })
    }
    if (action === 'state') {
      stateCalls++
      if (stateCalls === 2 || stateCalls === 4) {
        pollAsked.resolve()
        return new Promise<View>((done) => {
          finishPoll = done
        })
      }
    }
    return view
  })
  await refresh()

  button('测试连通性').click()
  await testAsked.promise
  const stalePoll = refresh()
  await pollAsked.promise
  finishTest({ ...structuredClone(view), busy: false, message: '连接成功' })
  await settle()
  assert.match(root.textContent!, /连接成功/)
  assert.equal(button('测试连通性').disabled, false)

  // The poll taken while the test ran resolves late with busy: true.
  finishPoll({ ...structuredClone(view), busy: true })
  await stalePoll
  await settle()
  assert.equal(root.textContent!.includes('评审中'), false)
  assert.equal(button('测试连通性').disabled, false)
  assert.equal(calls.at(-1)?.[0], 'state')

  // The same guard holds when the test rejects while a busy poll is in flight.
  failNextTest = true
  button('测试连通性').click()
  await settle()
  const stalePoll2 = refresh()
  await settle()
  failTest(Error('network failed'))
  await settle()
  assert.match(root.textContent!, /操作失败/)
  assert.equal(button('测试连通性').disabled, false)
  finishPoll({ ...structuredClone(view), busy: true })
  await stalePoll2
  await settle()
  assert.equal(root.textContent!.includes('评审中'), false)
  assert.equal(button('测试连通性').disabled, false)
})

test('a rejected connection test refreshes out of a busy poll snapshot and preserves its error', async (t) => {
  const view = sample()
  let failTest!: (reason: Error) => void
  let stateCalls = 0
  const { button, refresh, root } = fixture(t, false, view, async (action) => {
    if (action === 'test') {
      return new Promise<View>((_done, reject) => {
        failTest = reject
      })
    }
    if (action === 'state') {
      stateCalls++
      // A poll arriving while the test holds state.testing marks the UI busy.
      if (stateCalls === 2) return { ...structuredClone(view), busy: true }
    }
    return structuredClone(view)
  })
  await refresh()

  button('测试连通性').click()
  await settle()
  await refresh()
  await settle()
  assert.match(root.textContent!, /评审中/)
  assert.equal(button('测试连通性').disabled, true)

  failTest(Error('transport dropped'))
  await settle()
  await settle()
  assert.match(root.textContent!, /操作失败/)
  assert.equal(root.textContent!.includes('评审中'), false)
  assert.equal(button('测试连通性').disabled, false)
})

test('stale history and original reads across a connection test keep their data without relocking busy, and rapid import clicks coalesce', async (t) => {
  const view = sample()
  view.history = [
    {
      seq: 10,
      at: 1000,
      kind: 'tool',
      outcome: 'advice',
      duration: 50,
      text: 'Clipped',
      hasOriginal: true,
    },
  ]
  view.totals = { calls: 2, duration: 100, input: 10, output: 5, cached: 0, reported: 2 }
  let finishTest!: (value: View) => void
  let finishHistory!: (value: View) => void
  let finishOriginal!: (value: View) => void
  let finishState!: (value: View) => void
  let holdNextState = false
  const { button, calls, refresh, root } = fixture(t, false, view, async (action) => {
    if (action === 'test') return new Promise<View>((done) => { finishTest = done })
    if (action === 'history') return new Promise<View>((done) => { finishHistory = done })
    if (action === 'original') return new Promise<View>((done) => { finishOriginal = done })
    if (action === 'state' && holdNextState) {
      holdNextState = false
      return new Promise<View>((done) => { finishState = done })
    }
    return structuredClone(view)
  })
  await refresh()

  button('测试连通性').click()
  await settle()
  button('加载更早记录').click()
  await settle()
  finishTest({ ...structuredClone(view), busy: false, message: '连接成功' })
  await settle()
  finishHistory({
    ...structuredClone(view),
    busy: true,
    history: [{ seq: 5, at: 900, kind: 'tool', outcome: 'advice', duration: 30, text: 'Older' }],
  })
  await settle()
  await settle()
  assert.equal(root.querySelectorAll('li').length, 2)
  assert.equal(root.textContent!.includes('评审中'), false)
  assert.equal(button('测试连通性').disabled, false)

  button('测试连通性').click()
  await settle()
  button('查看脱敏原文').click()
  await settle()
  finishTest({ ...structuredClone(view), busy: false, message: '连接成功' })
  await settle()
  finishOriginal({ ...structuredClone(view), busy: true, original: 'Full original text.' })
  await settle()
  await settle()
  assert.match(root.textContent!, /Full original text\./)
  assert.equal(root.textContent!.includes('评审中'), false)
  assert.equal(button('测试连通性').disabled, false)

  // Clicking import twice while a poll is in flight disables the button immediately.
  holdNextState = true
  const poll = refresh()
  await settle()
  const importBtn = button('导入 ZCode 供应商')
  importBtn.click()
  assert.equal(importBtn.disabled, true)
  importBtn.click()
  finishState(structuredClone(view))
  await poll
  await settle()
  assert.equal(calls.filter(([action]) => action === 'import').length, 1)
  assert.equal(importBtn.disabled, false)
})

test('effort slider renders ZCode-style gradient track, max bubbles, stop dots and disabled states', async (t) => {
  const { window, root, get, change, refresh } = fixture(t, true)
  await refresh()
  const slider = get('[name=effort]')
  const wrap = root.querySelector<HTMLElement>('.za-slider')!
  const fill = root.querySelector<HTMLElement>('.za-slider-fill')!
  const bubbles = root.querySelector<HTMLElement>('.za-slider-bubbles')!
  const thumb = root.querySelector<HTMLElement>('.za-slider-thumb')!
  const stops = () => Array.from(root.querySelectorAll<HTMLElement>('.za-slider-stop'))

  // Sample starts at max tier (xhigh = index 2 of 2): filled, max gradient + 12 bubbles active.
  assert.equal(wrap.dataset.disabled, 'false')
  assert.equal(fill.dataset.max, 'true')
  assert.equal(bubbles.hidden, false)
  assert.equal(bubbles.querySelectorAll('.za-slider-bubble').length, 12)
  assert.equal(thumb.hidden, false)
  assert.equal(stops().length, 3)
  assert.deepEqual(
    stops().map((s) => s.dataset.filled),
    ['true', 'true', 'true'],
  )

  // Moving to an intermediate tier keeps green fill without max gradient or bubbles.
  slider.value = '1'
  change(slider, 'input')
  assert.equal(fill.dataset.max, 'false')
  assert.equal(bubbles.hidden, true)
  assert.deepEqual(
    stops().map((s) => s.dataset.filled),
    ['true', 'true', 'false'],
  )

  // Hovering a stop dot enlarges only that stop and clears on leave.
  slider.getBoundingClientRect = () => ({ left: 0, width: 228 }) as DOMRect
  const move = new window.Event('pointermove') as PointerEvent
  Object.defineProperties(move, { clientX: { value: 114 }, pointerType: { value: 'mouse' } })
  slider.dispatchEvent(move)
  assert.deepEqual(
    stops().map((s) => s.dataset.hovered),
    ['false', 'true', 'false'],
  )
  slider.dispatchEvent(new window.Event('pointerleave'))
  assert.deepEqual(
    stops().map((s) => s.dataset.hovered),
    ['false', 'false', 'false'],
  )

  // Default (0) empties fill and clears filled dots.
  slider.value = '0'
  change(slider, 'input')
  assert.equal(fill.style.width, '0px')
  assert.equal(fill.dataset.max, 'false')
  assert.deepEqual(
    stops().map((s) => s.dataset.filled),
    ['false', 'false', 'false'],
  )
})

test('ledger displays per-entry verdict labels and aggregated session verdict counts', async (t) => {
  const view = sample()
  view.totals = {
    calls: 4,
    duration: 400,
    input: 400,
    output: 80,
    cached: 200,
    reported: 4,
    verdicts: { proceed: 2, proceed_with_changes: 1, stop: 1, unknown: 0 },
  }
  view.history = [
    { seq: 4, at: 4000, kind: 'tool', outcome: 'advice', verdict: 'stop', duration: 100, text: 'Verdict: stop' },
    {
      seq: 3,
      at: 3000,
      kind: 'tool',
      outcome: 'advice',
      verdict: 'proceed_with_changes',
      duration: 100,
      text: 'Verdict: proceed with changes',
    },
    { seq: 2, at: 2000, kind: 'tool', outcome: 'advice', verdict: 'proceed', duration: 100, text: 'Verdict: proceed' },
    { seq: 1, at: 1000, kind: 'tool', outcome: 'advice', verdict: 'unknown', duration: 100, text: 'Freeform advice.' },
  ]
  const { root, refresh } = fixture(t, false, view)
  await refresh()
  const summaries = Array.from(root.querySelectorAll('ol summary')).map((el) => el.textContent ?? '')
  assert.match(summaries[0]!, /暂停重审/)
  assert.match(summaries[1]!, /修改后继续/)
  assert.match(summaries[2]!, /可继续/)
  assert.match(summaries[3]!, /结论未解析/)
  const totalsText = root.querySelector('.totals')?.textContent ?? ''
  assert.match(totalsText, /结论：可继续 2 \/ 修改后继续 1 \/ 暂停重审 1/)
  assert.doesNotMatch(totalsText, /结论未解析 0/)
})

test('resume button clears reviewHalt in proactive mode, placeholder keys are blocked, and ledger excludes tests from call totals', async (t) => {
  const view = sample()
  view.selection.mode = 'proactive'
  view.reviewHalt = 401
  view.history = [
    {
      seq: 2,
      at: 2000,
      kind: 'test',
      outcome: 'connected',
      duration: 250,
      text: 'OK',
      usage: { input: 10, output: 2, cached: 0 },
    },
    {
      seq: 1,
      at: 1000,
      kind: 'proactive',
      outcome: 'no_concerns',
      duration: 500,
      text: '',
      usage: { input: 100, output: 10, cached: 50 },
    },
  ]
  const { root, get, button, calls, refresh } = fixture(t, false, view, async (action, args) => {
    if (action === 'select' && args?.clearHalt) {
      view.reviewHalt = undefined
    }
    return structuredClone(view)
  })
  await refresh()

  // Loaded ledger stats exclude kind='test' from calls, duration, tokens, and reported (never negative missing).
  const totalsText = root.querySelector('.totals')?.textContent ?? ''
  assert.match(totalsText, /已加载 1 次 · 总耗时 500 ms（另含 1 次连接测试）/)
  assert.match(totalsText, /输入 100 · 输出 10 · 缓存命中 50/)
  assert.doesNotMatch(totalsText, /用量未知/)

  // Explicit resume button is visible in proactive mode when halted and sends clearHalt: true.
  const resumeBtn = button('恢复自动评审')
  assert.equal(resumeBtn.parentElement!.hidden, false)
  resumeBtn.click()
  await settle()
  assert.deepEqual(calls.at(-1), ['select', { clearHalt: true }])
  assert.equal(resumeBtn.parentElement!.hidden, true)

  // Provider editor rejects placeholder keys before submitting save, while keeping local/test allowed.
  const subtle = globalThis.crypto.subtle
  const pair = await subtle.generateKey(
    { name: 'RSA-OAEP', hash: 'SHA-256', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ['encrypt', 'decrypt'],
  )
  view.publicKey = await subtle.exportKey('jwk', pair.publicKey)
  Object.defineProperty(root.ownerDocument.defaultView!.crypto, 'subtle', { value: subtle })
  await refresh()
  get<HTMLSelectElement>('select[name=editProvider]').closest('details')!.open = true
  button('编辑').click()
  const key = get('[name=credential]')
  key.value = 'sk-REPLACE-ME'
  button('保存供应商').click()
  await settle()
  assert.equal(key.value, '')
  assert.match(root.textContent!, /不要填写占位符/)
  assert.equal(calls.some(([action]) => action === 'save'), false)
  key.value = 'local'
  button('保存供应商').click()
  await t.waitFor(() => assert.equal(calls.at(-1)?.[0], 'save'))
})

test('review health alert renders category guidance and yields to reviewHalt when halted', async (t) => {
  const { refresh, view, get } = fixture(t, false)
  view.reviewHealth = {
    window: 4,
    failed: 3,
    streak: 3,
    categories: { rate_limited: 3 },
    alert: {
      reason: 'streak',
      category: 'rate_limited',
      summary: '连续 3 次失败，主因：限流',
      action: '请检查供应商配额或调大巡检步数间隔。',
      enSummary: '3 consecutive automatic review failures, mainly rate limiting',
      enAction: 'Check provider rate limits/quota or increase the review step interval in the Advisor panel.',
    },
  }
  await refresh()
  const notice = get('.review-notice')
  assert.equal(notice.hidden, false)
  assert.match(notice.textContent!, /自动评审异常告警.*限流.*巡检步数间隔/)

  // When reviewHalt is active, halt warning stays primary without duplicating the health alert.
  view.reviewHalt = 401
  await refresh()
  assert.match(notice.textContent!, /自动评审已暂停（HTTP 401）/)
  assert.doesNotMatch(notice.textContent!, /自动评审异常告警/)
})

test('ledger renders subagent consultations with a distinct label and counts them in session totals', async (t) => {
  const { refresh, view, root } = fixture(t, false)
  view.history = [
    {
      seq: 2,
      at: Date.now(),
      kind: 'tool',
      subagent: true,
      provider: 'p',
      model: 'm',
      duration: 600,
      outcome: 'advice',
      verdict: 'proceed',
      text: 'Verdict: proceed\nLooks good.',
      usage: { input: 100, output: 40, cached: 20 },
    },
  ]
  view.totals = undefined
  await refresh()
  assert.match(root.textContent!, /子智能体咨询 · 有建议 · 可继续/)
  assert.match(root.textContent!, /已加载 1 次/)
})
