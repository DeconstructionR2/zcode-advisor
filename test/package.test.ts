import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { JSDOM } from 'jsdom'
import { createHash, randomBytes } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { defaults } from '../src/core/config.ts'
import { toolName } from '../src/hooks/dispatch.ts'
import { hookEvents } from '../src/hooks/events.ts'
import { version } from '../src/core/version.ts'
import { install } from '../widget/extension.ts'
import { market } from './built.ts'

// The marketplace staged by the pretest build, wherever that build wrote it.
const root = market
const json = (path: string) => JSON.parse(readFileSync(join(root, path), 'utf8'))
test('distribution: metadata, discoverable commands/hooks, exact official matcher, host timeouts, UI resource', () => {
  assert.ok(
    existsSync(join(root, '.zcode-plugin/plugin.json')),
    `npm test builds first; ${root} is missing`,
  )
  const manifest = json('.zcode-plugin/plugin.json')
  const market = json('marketplace.json')
  assert.equal(market.name, 'dev-zcode-advisor')
  for (const field of ['version', 'description', 'name'])
    assert.equal(market.plugins[0][field], manifest[field])
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'))
  // package.json is the only hand-written copy. The checkout manifests and the staged
  // manifests must all carry it; the shipped server must announce it (mcp.test.ts reads
  // it back from the initialize handshake, which is the only proof for a bundle).
  assert.equal(pkg.version, version)
  assert.equal(lock.version, version)
  assert.equal(lock.packages[''].version, version)
  const checkoutPlugin = JSON.parse(readFileSync('.zcode-plugin/plugin.json', 'utf8'))
  const checkoutMarket = JSON.parse(readFileSync('marketplace.json', 'utf8'))
  assert.equal(checkoutPlugin.version, version)
  assert.equal(checkoutMarket.plugins[0].version, version)
  assert.equal(manifest.version, version)
  assert.equal(market.plugins[0].version, version)
  // The panel has no handshake to read, so its source is held to the same rule as the server's.
  for (const file of ['src/mcp/server.ts', 'src/ui/panel.ts']) {
    const typed = readFileSync(file, 'utf8').match(/["'`]\d+\.\d+\.\d+["'`]/)?.[0]
    assert.equal(typed, undefined, `${file} writes ${typed} by hand; import it from src/core/version.ts`)
  }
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

test('staging starts from an empty tree and stamps the package.json version', (t) => {
  // A private copy of what the build reads. Both manifests are left a version behind,
  // so a build that only copied them would ship that stale version.
  const dir = mkdtempSync(join(tmpdir(), 'advisor-build-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const checkout = join(dir, 'checkout')
  const out = join(dir, 'out')
  for (const name of [
    'scripts',
    'src',
    'widget',
    'hooks',
    'commands',
    'native',
    'package.json',
    'tsconfig.json',
    'LICENSE',
    'THIRD_PARTY_NOTICES.txt',
  ])
    cpSync(name, join(checkout, name), { recursive: true })
  symlinkSync(
    resolve('node_modules'),
    join(checkout, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  )
  for (const file of ['.zcode-plugin/plugin.json', 'marketplace.json']) {
    const text = readFileSync(file, 'utf8')
    const staleText = text.replace(`"version": "${version}"`, '"version": "0.0.1-stale"')
    assert.notEqual(staleText, text, `${file} does not spell the version as this test expects`)
    mkdirSync(dirname(join(checkout, file)), { recursive: true })
    writeFileSync(join(checkout, file), staleText)
  }
  // Pre-existing files in the checkout's own dist/ must neither be read nor modified.
  const checkoutHook = join(checkout, 'dist', 'hook.mjs')
  const checkoutMarket = join(checkout, 'dist', 'marketplace', 'keep.txt')
  mkdirSync(dirname(checkoutMarket), { recursive: true })
  writeFileSync(checkoutHook, 'preexisting-hook')
  writeFileSync(checkoutMarket, 'preexisting-market')
  // Left behind by an earlier build of a previous version.
  const stale = join(out, 'marketplace', 'dist', 'stale-from-an-earlier-build.mjs')
  mkdirSync(dirname(stale), { recursive: true })
  writeFileSync(stale, 'stale')
  const snapshotTree = (base: string, ignore: string) => {
    const entries = new Map<string, string>()
    const skip = resolve(ignore)
    const walk = (current: string) => {
      for (const name of readdirSync(current).sort()) {
        const full = join(current, name)
        if (resolve(full) === skip) continue
        const rel = relative(base, full)
        const st = lstatSync(full, { bigint: true })
        if (st.isSymbolicLink()) {
          entries.set(rel, `link:${readlinkSync(full)}`)
        } else if (st.isDirectory()) {
          entries.set(rel, 'dir')
          walk(full)
        } else if (st.isFile()) {
          const digest = createHash('sha256').update(readFileSync(full)).digest('hex')
          entries.set(rel, `file:${st.size}:${st.ino}:${st.mtimeNs}:${digest}`)
        } else {
          entries.set(rel, `other:${st.mode}`)
        }
      }
    }
    walk(base)
    return entries
  }
  const before = snapshotTree(dir, out)
  // The build script resolves its paths from the working directory, as `npm run build`
  // does. A child process gives it that environment exactly once.
  const build = spawnSync(process.execPath, ['scripts/build.mjs'], {
    cwd: checkout,
    encoding: 'utf8',
    env: { ...process.env, ZCODE_ADVISOR_DIST: out },
  })
  assert.equal(build.status, 0, build.stderr)
  assert.equal(existsSync(stale), false)
  assert.ok(existsSync(join(out, 'marketplace', 'dist', 'hook.mjs')))
  assert.equal(
    readFileSync(join(out, 'marketplace', 'dist', 'hook.mjs'), 'utf8'),
    readFileSync(join(out, 'hook.mjs'), 'utf8'),
  )
  // Stamped with the package.json version, and nothing else about them changed.
  for (const file of ['.zcode-plugin/plugin.json', 'marketplace.json'])
    assert.equal(readFileSync(join(out, 'marketplace', file), 'utf8'), readFileSync(file, 'utf8'), file)
  // Nothing outside the declared output root was created, removed or modified.
  assert.deepEqual(snapshotTree(dir, out), before)
})

test('the output root override resolves once, for both build scripts', (t) => {
  // The relay build only runs on Windows, so its path logic is read here instead of built.
  const probe = (env: NodeJS.ProcessEnv) =>
    spawnSync(
      process.execPath,
      ['--input-type=module', '-e', "import('./scripts/output-root.mjs').then((m) => console.log(m.out))"],
      { encoding: 'utf8', env },
    ).stdout.trim()
  const dir = mkdtempSync(join(tmpdir(), 'advisor-root-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  // An absolute root stays absolute: a Windows temp path must not end up nested in the checkout.
  assert.equal(probe({ ...process.env, ZCODE_ADVISOR_DIST: dir }), resolve(dir))
  assert.equal(probe({ ...process.env, ZCODE_ADVISOR_DIST: 'build-private' }), resolve('build-private'))
  const plain = { ...process.env }
  delete plain.ZCODE_ADVISOR_DIST
  assert.equal(probe(plain), resolve('dist'))
  for (const script of ['scripts/build.mjs', 'scripts/build-relay.mjs'])
    assert.match(
      readFileSync(script, 'utf8'),
      /from '\.\/output-root\.mjs'/,
      `${script} must take the output root from scripts/output-root.mjs`,
    )
})

test('the npm version script moves both manifests, keeps their formatting and stages them', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'advisor-sync-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const plugin = readFileSync('.zcode-plugin/plugin.json', 'utf8')
  const marketText = readFileSync('marketplace.json', 'utf8')
  const target = (file: string) => join(dir, file)
  const write = (files: Record<string, string>) => {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(target(file)), { recursive: true })
      writeFileSync(target(file), text)
    }
  }
  const run = () =>
    spawnSync(process.execPath, [resolve('scripts/sync-version.mjs')], { cwd: dir, encoding: 'utf8' })
  const moved = (text: string) => text.replace(`"version": "${version}"`, '"version": "9.9.9"')
  // Outside a git checkout npm commits nothing, and the script still moves the manifests.
  write({
    'package.json': JSON.stringify({ version: '9.9.9' }),
    '.zcode-plugin/plugin.json': plugin,
    'marketplace.json': marketText,
  })
  const bare = run()
  assert.equal(bare.status, 0, bare.stderr)
  assert.equal(readFileSync(target('.zcode-plugin/plugin.json'), 'utf8'), moved(plugin))
  assert.equal(readFileSync(target('marketplace.json'), 'utf8'), moved(marketText))
  // A checkout of its own, with no hooks and no signing from the machine running the test.
  const git = (...args: string[]) =>
    spawnSync('git', ['-c', `core.hooksPath=${join(dir, 'no-hooks')}`, '-c', 'commit.gpgsign=false', ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'advisor test',
        GIT_AUTHOR_EMAIL: 'advisor@example.invalid',
        GIT_COMMITTER_NAME: 'advisor test',
        GIT_COMMITTER_EMAIL: 'advisor@example.invalid',
      },
    })
  write({
    'package.json': JSON.stringify({ version }),
    '.zcode-plugin/plugin.json': plugin,
    'marketplace.json': marketText,
  })
  for (const args of [
    ['init', '-q'],
    ['add', '.'],
    ['commit', '-q', '-m', 'base'],
  ]) {
    const step = git(...args)
    assert.equal(step.status, 0, step.stderr)
  }
  // npm bumps package.json first and commits only it and the lockfile; the script has
  // to stage what it rewrote, or the tagged commit ships the manifests a version behind.
  write({ 'package.json': JSON.stringify({ version: '9.9.9' }) })
  const bumped = run()
  assert.equal(bumped.status, 0, bumped.stderr)
  assert.equal(readFileSync(target('.zcode-plugin/plugin.json'), 'utf8'), moved(plugin))
  assert.equal(readFileSync(target('marketplace.json'), 'utf8'), moved(marketText))
  // `M ` in the index column and nothing in the work-tree column.
  const staged = git('status', '--porcelain', '--', '.zcode-plugin/plugin.json', 'marketplace.json')
  assert.equal(staged.stdout, 'M  .zcode-plugin/plugin.json\nM  marketplace.json\n')
  // Already in sync: the files are not touched at all.
  const paths = [target('.zcode-plugin/plugin.json'), target('marketplace.json')]
  const before = paths.map((path) => statSync(path, { bigint: true }).mtimeNs)
  assert.equal(run().status, 0)
  assert.deepEqual(
    paths.map((path) => statSync(path, { bigint: true }).mtimeNs),
    before,
  )
  // Two places carry the old version: nothing is moved.
  const twice = '{"name":"x","version":"9.9.8","extra":{"version":"9.9.8"}}'
  write({ '.zcode-plugin/plugin.json': twice })
  const stuck = run()
  assert.notEqual(stuck.status, 0)
  assert.equal(readFileSync(target('.zcode-plugin/plugin.json'), 'utf8'), twice)
})
