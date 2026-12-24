import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import { randomBytes } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { defaults } from '../src/core/config.ts'
import { toolName } from '../src/hooks/dispatch.ts'
import { hookEvents } from '../src/hooks/events.ts'
import { install } from '../widget/extension.ts'

const root = 'dist/marketplace'
const json = (path: string) => JSON.parse(readFileSync(join(root, path), 'utf8'))
test('distribution: metadata, discoverable commands/hooks, exact official matcher, host timeouts, UI resource', () => {
  assert.ok(
    existsSync(join(root, '.zcode-plugin/plugin.json')),
    'Run `npm run build` before `npm test` (missing dist/marketplace)',
  )
  const manifest = json('.zcode-plugin/plugin.json')
  const market = json('marketplace.json')
  assert.equal(market.name, 'dev-zcode-advisor')
  for (const field of ['version', 'description', 'name'])
    assert.equal(market.plugins[0][field], manifest[field])
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'))
  const serverSource = readFileSync('src/mcp/server.ts', 'utf8')
  const panelSource = readFileSync('src/ui/panel.ts', 'utf8')
  assert.equal(pkg.version, manifest.version)
  assert.equal(lock.version, manifest.version)
  assert.equal(lock.packages[''].version, manifest.version)
  assert.equal(
    serverSource.match(/new Server\(\s*\{\s*name:\s*'zcode-advisor',\s*version:\s*'([^']+)'/)?.[1],
    manifest.version,
  )
  assert.equal(
    panelSource.match(/new App\(\s*\{\s*name:\s*'zcode-advisor',\s*version:\s*'([^']+)'/)?.[1],
    manifest.version,
  )
  assert.equal(market.plugins[0].source, './')
  assert.equal(manifest.ui.surfaces[0].availability, 'session')
  assert.equal(manifest.mcpServers.advisor.timeoutMs, 610000)
  assert.ok(manifest.mcpServers[manifest.ui.surfaces[0].server])
  assert.ok(existsSync(join(root, 'commands/advisor.md')))
  const { hooks } = json('hooks/hooks.json')
  assert.deepEqual(Object.keys(hooks).sort(), [
    'PostToolUse',
    'PostToolUseFailure',
    'PreToolUse',
    'SessionStart',
    'Stop',
    'UserPromptSubmit',
  ])
  assert.deepEqual(Object.keys(hooks).sort(), [...hookEvents].sort())
  assert.equal(hooks.PreToolUse[0].matcher, `^${toolName}$`)
  for (const name of Object.keys(hooks)) {
    const h = hooks[name][0].hooks[0]
    assert.equal(h.type, 'process')
    assert.equal(h.timeoutMs, ['PostToolUse', 'PostToolUseFailure', 'Stop'].includes(name) ? 600000 : 5000)
    const target = (h.command === 'node' ? h.args.at(-1) : h.command).replace('${ZCODE_PLUGIN_ROOT}', root)
    assert.ok(existsSync(target))
  }
  for (const file of [
    'server.mjs',
    'hook.mjs',
    'extension.js',
    'panel.html',
    'cdp.mjs',
    'zcode-pro.mjs',
    'standalone.mjs',
    'start-advisor.cmd',
    'start-advisor.sh',
  ])
    assert.ok(existsSync(join(root, 'dist', file)))
  // Only a Windows build ships the native relay. Elsewhere every hook is the Node CLI.
  assert.equal(existsSync(join(root, 'dist/relay.exe')), process.platform === 'win32')
  if (process.platform !== 'win32') {
    for (const name of Object.keys(hooks))
      assert.deepEqual(
        [hooks[name][0].hooks[0].command, hooks[name][0].hooks[0].args],
        ['node', ['--disable-warning=ExperimentalWarning', '${ZCODE_PLUGIN_ROOT}/dist/hook.mjs']],
      )
    assert.ok(statSync(join(root, 'dist/start-advisor.sh')).mode & 0o111)
  }
})

test('extension installs once, calls scoped API and updates busy/active UI on streamed frames', async (t) => {
  const dom = new JSDOM(
    '<main data-session-id="first"><button data-testid="chat-model-select-trigger"></button></main>',
  )
  const win = dom.window
  Object.assign(globalThis, { window: win, document: win.document, HTMLButtonElement: win.HTMLButtonElement })
  const attach = win.HTMLElement.prototype.attachShadow
  let shadow: ShadowRoot | undefined
  win.HTMLElement.prototype.attachShadow = function (options) {
    shadow = attach.call(this, options)
    return shadow
  }
  const bridge = { port: 34343, token: randomBytes(32).toString('hex') }
  const calls: string[] = []
  let busy = false
  let finalNotice: string | undefined
  let frames!: ReadableStreamDefaultController<Uint8Array>
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      frames = c
    },
  })
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(new Headers(init?.headers).get('Authorization') === `Bearer ${bridge.token}`, true)
    if (String(url).endsWith('/events')) return new Response(stream)
    const request = JSON.parse(String(init?.body))
    calls.push(request.id)
    const providers = [
      {
        id: 'p',
        name: 'Provider',
        baseURL: 'https://example.org/v1',
        protocol: 'chat',
        hasKey: true,
        models: [{ id: 'M4', contextWindow: 128000, supportsImages: false, efforts: ['high'] }],
      },
    ]
    return Response.json({
      selection:
        request.id === 'second'
          ? defaults
          : { ...defaults, mode: 'hybrid', provider: 'p', model: 'M4', effort: 'high' },
      providers,
      eligibility: request.id === 'second' ? 'off' : 'ready',
      history: [],
      steps: 0,
      busy,
      finalNotice,
    })
  })
  t.after(() => {
    ;(win as any)[Symbol.for('zcode-advisor.installed')]?.dispose()
    frames.close()
    win.close()
    for (const key of ['window', 'document', 'HTMLButtonElement']) Reflect.deleteProperty(globalThis, key)
  })
  install(bridge, 'v1')
  install(bridge, 'v1')
  await wait(25)
  assert.ok(shadow)
  const signal = shadow.querySelector<HTMLButtonElement>('#signal')!
  assert.equal(signal.title, 'Advisor: M4 · high (Hybrid)')
  assert.equal(signal.querySelector('span')?.textContent, '顾问 · M4')
  assert.equal(win.document.querySelector('main')!.children.length, 2)
  assert.equal(signal.getAttribute('popovertarget') || signal.getAttribute('commandfor'), 'popover')
  assert.ok(calls.length > 0 && calls.every((v) => v === 'first'))
  busy = true
  frames.enqueue(new TextEncoder().encode('event: consultation_started\ndata: {"sessionId":"first"}\n\n'))
  await wait(25)
  assert.ok(signal.classList.contains('busy'))
  busy = false
  finalNotice = 'rate_limited'
  frames.enqueue(new TextEncoder().encode('event: consultation_finished\ndata: {"sessionId":"first"}\n\n'))
  await wait(25)
  assert.ok(!signal.classList.contains('busy'))
  assert.ok(signal.classList.contains('issue'))
  assert.match(signal.title, /终审未完成.*限流/)
  finalNotice = undefined
  win.document.querySelector('main')!.dataset.sessionId = 'second'
  await wait(25)
  assert.equal(calls.at(-1), 'second')
  assert.equal(shadow.querySelector('#signal span')?.textContent, '顾问')
  assert.equal(shadow.querySelector('#signal')?.getAttribute('aria-label'), 'Advisor: Off')
})

test('composer button collapses to icon-only or clamps label when toolbar space is tight', async (t) => {
  const dom = new JSDOM(
    `<main data-session-id="draft">
      <div id="row" style="display:flex;column-gap:12px">
        <div id="left" style="display:flex;flex-grow:1"><div id="left-inner"></div></div>
        <div id="right" style="display:flex">
          <span id="group" style="display:flex"><button data-testid="chat-model-select-trigger"></button></span>
        </div>
      </div>
    </main>`,
  )
  const win = dom.window
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLButtonElement: win.HTMLButtonElement,
    getComputedStyle: win.getComputedStyle.bind(win),
  })
  const attach = win.HTMLElement.prototype.attachShadow
  let shadow: ShadowRoot | undefined
  win.HTMLElement.prototype.attachShadow = function (options) {
    shadow = attach.call(this, options)
    return shadow
  }
  const row = win.document.querySelector<HTMLElement>('#row')!
  const left = win.document.querySelector<HTMLElement>('#left')!
  const leftInner = win.document.querySelector<HTMLElement>('#left-inner')!
  const right = win.document.querySelector<HTMLElement>('#right')!
  let rowWidth = 647
  let selfWidth = 140
  Object.defineProperty(row, 'clientWidth', { get: () => rowWidth })
  Object.defineProperty(left, 'scrollWidth', { get: () => 151 })
  leftInner.getBoundingClientRect = () => ({ width: 151 }) as DOMRect
  right.getBoundingClientRect = () => ({ width: 440 + selfWidth }) as DOMRect

  const bridge = { port: 34344, token: randomBytes(32).toString('hex') }
  const stream = new ReadableStream<Uint8Array>({ start() {} })
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (String(url).endsWith('/events')) return new Response(stream)
    return Response.json({
      selection: { ...defaults, mode: 'hybrid', provider: 'p', model: 'glm-5.4' },
      providers: [
        {
          id: 'p',
          name: 'P',
          baseURL: 'https://example.org/v1',
          protocol: 'anthropic',
          hasKey: true,
          models: [{ id: 'glm-5.4', contextWindow: 128000, supportsImages: false, efforts: [] }],
        },
      ],
      eligibility: 'ready',
      history: [],
      steps: 0,
      busy: false,
    })
  })
  t.after(() => {
    ;(win as any)[Symbol.for('zcode-advisor.installed')]?.dispose()
    win.close()
    for (const key of ['window', 'document', 'HTMLButtonElement', 'getComputedStyle'])
      Reflect.deleteProperty(globalThis, key)
  })
  install(bridge, 'v-fit')
  const host = win.document.querySelector('#group')!.firstElementChild as HTMLElement
  host.getBoundingClientRect = () => ({ width: selfWidth }) as DOMRect
  await wait(25)
  assert.ok(shadow)
  const signal = shadow.querySelector<HTMLButtonElement>('#signal')!
  // 647 - 151 - 12 - 440 - 4 = 40px -> collapses to icon-only without overlapping left controls.
  assert.equal(signal.classList.contains('icon-only'), true)
  selfWidth = 28
  win.dispatchEvent(new win.Event('resize'))
  assert.equal(signal.classList.contains('icon-only'), true)

  // Intermediate room (710 -> 103px available) shows truncated label clamped to budget.
  rowWidth = 710
  win.dispatchEvent(new win.Event('resize'))
  assert.equal(signal.classList.contains('icon-only'), false)
  assert.equal(signal.style.getPropertyValue('--label-max'), '63px')

  // Wide toolbar (860 -> 253px available) shows full label without clamping.
  rowWidth = 860
  win.dispatchEvent(new win.Event('resize'))
  assert.equal(signal.classList.contains('icon-only'), false)
  assert.equal(signal.style.getPropertyValue('--label-max'), '')
})

test('composer widget synchronizes tooltip, popover motion origin and rolling trigger label', async (t) => {
  const dom = new JSDOM(
    '<main data-session-id="first"><button data-testid="chat-model-select-trigger"></button></main>',
  )
  const win = dom.window
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLButtonElement: win.HTMLButtonElement,
    innerWidth: 1200,
    innerHeight: 800,
  })
  const attach = win.HTMLElement.prototype.attachShadow
  let shadow: ShadowRoot | undefined
  win.HTMLElement.prototype.attachShadow = function (options) {
    shadow = attach.call(this, options)
    return shadow
  }
  const bridge = { port: 34345, token: randomBytes(32).toString('hex') }
  const stream = new ReadableStream<Uint8Array>({ start() {} })
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (String(url).endsWith('/events')) return new Response(stream)
    return Response.json({
      selection: { ...defaults, mode: 'hybrid', provider: 'p', model: 'M4', effort: 'high' },
      providers: [
        {
          id: 'p',
          name: 'P',
          baseURL: 'https://example.org/v1',
          protocol: 'chat',
          hasKey: true,
          models: [{ id: 'M4', contextWindow: 128000, supportsImages: false, efforts: ['high'] }],
        },
      ],
      eligibility: 'ready',
      history: [],
      steps: 0,
      busy: false,
    })
  })
  t.after(() => {
    ;(win as any)[Symbol.for('zcode-advisor.installed')]?.dispose()
    win.close()
    for (const key of ['window', 'document', 'HTMLButtonElement', 'innerWidth', 'innerHeight'])
      Reflect.deleteProperty(globalThis, key)
  })
  install(bridge, 'v-motion')
  await wait(25)
  assert.ok(shadow)
  const signal = shadow.querySelector<HTMLButtonElement>('#signal')!
  const pop = shadow.querySelector<HTMLElement>('#popover')!
  const tip = shadow.querySelector<HTMLElement>('#tooltip')!
  const badge = signal.querySelector<HTMLSpanElement>('.label-current')!
  const exit = signal.querySelector<HTMLElement>('.label-exit')!
  signal.getBoundingClientRect = () => ({ left: 500, top: 700, bottom: 728, width: 120, height: 28 }) as DOMRect

  // Hover opens custom tooltip and suppresses native browser title until leave.
  assert.equal(signal.title, 'Advisor: M4 · high (Hybrid)')
  const enter = new win.Event('pointerenter') as PointerEvent
  Object.defineProperty(enter, 'pointerType', { value: 'mouse' })
  signal.dispatchEvent(enter)
  assert.equal(tip.dataset.open, 'true')
  assert.equal(tip.textContent, 'Advisor: M4 · high (Hybrid)')
  assert.equal(signal.hasAttribute('title'), false)

  // Opening the popover closes the tooltip, sets top-anchored transform origin, locks width and rolls label.
  pop.dispatchEvent(Object.assign(new win.Event('toggle'), { newState: 'open' }))
  assert.equal(tip.dataset.open, 'false')
  assert.equal(signal.title, 'Advisor: M4 · high (Hybrid)')
  assert.equal(pop.dataset.side, 'top')
  assert.match(pop.style.transformOrigin, /\d+px 100%/)
  assert.equal(signal.style.minWidth, '120px')
  assert.equal(badge.textContent, '配置顾问')
  assert.equal(exit.textContent, '顾问 · M4')
  assert.equal(badge.classList.contains('rolling'), true)

  // Closing the popover restores width and rolls back to the closed label.
  pop.dispatchEvent(Object.assign(new win.Event('toggle'), { newState: 'closed' }))
  assert.equal(signal.style.minWidth, '')
  assert.equal(badge.textContent, '顾问 · M4')
  assert.equal(exit.textContent, '配置顾问')
  badge.dispatchEvent(new win.Event('animationend'))
  assert.equal(badge.classList.contains('rolling'), false)
  assert.equal(exit.textContent, '')
})

test('staging starts from an empty tree, so a file dropped from the package never ships again', async (t) => {
  assert.ok(existsSync(root), 'Run `npm run build` before `npm test` (missing dist/marketplace)')
  // Left behind by an earlier build of a previous version.
  const stale = join(root, 'dist', 'stale-from-an-earlier-build.mjs')
  writeFileSync(stale, 'stale')
  t.after(() => rmSync(stale, { force: true }))
  // The build script resolves its paths from the working directory, as `npm run build` does.
  await import('../scripts/build.mjs')
  assert.equal(existsSync(stale), false)
  assert.ok(existsSync(join(root, 'dist', 'hook.mjs')))
})
