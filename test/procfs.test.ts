import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { endianness, tmpdir } from 'node:os'
import { join } from 'node:path'
import { trustedListener } from '../widget/loader.ts'
import { launch } from '../widget/launch.ts'
import { snapshot } from '../widget/procfs.ts'

const skip = process.platform === 'linux' ? false : 'Reads the Linux process table'
const port = 9333
const service = port.toString(16).toUpperCase()
const uid = 1000

// The kernel prints each 32-bit word of an address in host byte order.
function hex(bytes: number[]) {
  let text = ''
  for (let i = 0; i < bytes.length; i += 4) {
    const [a = 0, b = 0, c = 0, d = 0] = bytes.slice(i, i + 4)
    const word =
      endianness() === 'LE' ? a | (b << 8) | (c << 16) | (d << 24) : (a << 24) | (b << 16) | (c << 8) | d
    text += (word >>> 0).toString(16).padStart(8, '0')
  }
  return text.toUpperCase()
}
const loopback = hex([127, 0, 0, 1])
const wildcard = hex([0, 0, 0, 0])
const v6 = (tail: number[]) => hex([...Array<number>(16 - tail.length).fill(0), ...tail])
const any = v6([])
const only = v6([1])
const mapped = v6([255, 255, 127, 0, 0, 1])

// A disposable /proc. Addresses use the kernel's host byte order: on a little-endian
// host 127.0.0.1 is printed as 0100007F.
function fake(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'advisor-proc-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const proc = join(root, 'proc')
  const file = (path: string, text = '') => {
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, text)
  }
  const row = (local: string, state = '0A', inode = '500') =>
    `0: ${local}:${service} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000 ${uid} 0 ${inode}`
  return {
    proc,
    row,
    tables(tcp: string[], tcp6 = ['']) {
      file(join(proc, 'net', 'tcp'), `header\n${tcp.join('\n')}\n`)
      file(join(proc, 'net', 'tcp6'), `header\n${tcp6.join('\n')}\n`)
    },
    install(name = 'ZCode', packed = true) {
      const dir = join(root, 'opt', name)
      file(join(dir, 'zcode'))
      if (packed) file(join(dir, 'resources', 'app.asar'))
      return join(dir, 'zcode')
    },
    process(
      pid: number,
      { user = uid, exe, sockets = [], fds = true }: { user?: number; exe?: string; sockets?: string[]; fds?: boolean } = {},
    ) {
      const dir = join(proc, String(pid))
      file(join(dir, 'status'), `Name:\tzcode\nUid:\t${user}\t${user}\t${user}\t${user}\n`)
      if (exe !== undefined) symlinkSync(exe, join(dir, 'exe'))
      if (fds) {
        mkdirSync(join(dir, 'fd'))
        for (const [i, inode] of sockets.entries())
          symlinkSync(`socket:[${inode}]`, join(dir, 'fd', String(3 + i)))
      }
    },
    read: () => snapshot([port], { root: proc, uid }),
  }
}

test('the sole IPv4 loopback listener of the current user running a real install is trusted', { skip }, async (t) => {
  const f = fake(t)
  const exe = f.install()
  // An accepted connection keeps the local port in state 01. Only listeners count.
  f.tables([f.row(loopback), f.row(loopback, '01', '600')])
  f.process(4242, { exe, sockets: ['777', '500'] })
  const state = await f.read()
  assert.deepEqual(state.listeners, [{ pid: 4242, address: '127.0.0.1', port }])
  assert.deepEqual(state.desktop, [{ pid: 4242, path: exe }])
  assert.deepEqual(trustedListener(state, port), { pid: 4242 })
  // Shared by two valid installs: still trusted, attributed to the lowest holder pid.
  f.process(300, { exe, sockets: ['500'] })
  const shared = await f.read()
  assert.deepEqual(shared.listeners, [{ pid: 300, address: '127.0.0.1', port }])
  assert.deepEqual(trustedListener(shared, port), { pid: 300 })
})

test('a shared socket is trusted only when every current-user holder is a valid install', { skip }, async (t) => {
  const node = '/usr/bin/node'
  const create = async (
    setup: (f: ReturnType<typeof fake>, exe: string) => void,
  ) => {
    const f = fake(t)
    const exe = f.install()
    f.tables([f.row(loopback)])
    setup(f, exe)
    return { state: await f.read(), exe }
  }
  // Untrusted holder with the lower pid: the socket stays unattributed.
  const mixedLow = await create((f, exe) => {
    f.process(100, { exe: node, sockets: ['500'] })
    f.process(200, { exe, sockets: ['500'] })
  })
  assert.deepEqual(mixedLow.state.listeners, [{ pid: 0, address: '127.0.0.1', port }], 'an untrusted holder prevents attribution')
  assert.deepEqual(mixedLow.state.desktop, [{ pid: 200, path: mixedLow.exe }])
  assert.deepEqual(trustedListener(mixedLow.state, port), undefined)
  // Exact regression: a trusted install with the lower pid shared with an untrusted higher pid.
  const mixedHigh = await create((f, exe) => {
    f.process(200, { exe, sockets: ['500'] })
    f.process(300, { exe: node, sockets: ['500'] })
  })
  assert.deepEqual(mixedHigh.state.listeners, [{ pid: 0, address: '127.0.0.1', port }], 'every holder must be trusted')
  assert.deepEqual(mixedHigh.state.desktop, [{ pid: 200, path: mixedHigh.exe }])
  assert.deepEqual(trustedListener(mixedHigh.state, port), undefined)
  // A same-named executable without resources/app.asar is not a valid install either.
  const unpacked = await create((f, exe) => {
    f.process(100, { exe, sockets: ['500'] })
    f.process(200, { exe: f.install('Unpacked', false), sockets: ['500'] })
  })
  assert.deepEqual(unpacked.state.listeners, [{ pid: 0, address: '127.0.0.1', port }], 'all holders must pass validInstall')
  assert.equal(unpacked.state.desktop.length, 2)
  assert.deepEqual(trustedListener(unpacked.state, port), undefined)
  // Two distinct valid installs sharing the socket: trusted and reported as the lowest holder pid.
  const validShared = await create((f, exe) => {
    f.process(200, { exe, sockets: ['500'] })
    f.process(300, { exe: f.install('Second', true), sockets: ['500'] })
  })
  assert.deepEqual(validShared.state.listeners, [{ pid: 200, address: '127.0.0.1', port }])
  assert.equal(validShared.state.desktop.length, 2)
  assert.deepEqual(trustedListener(validShared.state, port), { pid: 200 })
})

test('wildcard, dual-stack, duplicate, IPv6 and unparseable listeners are never trusted', { skip }, async (t) => {
  const f = fake(t)
  f.process(4242, { exe: f.install(), sockets: ['500', '501', '502'] })
  for (const [tcp, tcp6] of [
    [[f.row(wildcard)], []],
    [[], [f.row(any)]],
    [[], [f.row(only)]],
    [[f.row(loopback), f.row(loopback, '0A', '501')], []],
    [[f.row(loopback)], [f.row(mapped)]],
    // A listener whose address cannot be parsed is never dropped from the count.
    [[f.row(loopback), f.row('0100007')], []],
    [[f.row('0100007')], []],
  ] as const) {
    f.tables([...tcp], [...tcp6])
    const state = await f.read()
    // Refusing an empty table would prove nothing: each case must show its listener.
    assert.ok(state.listeners.length > 0, JSON.stringify([tcp, tcp6]))
    assert.equal(trustedListener(state, port), undefined)
  }
  // Boundary: an IPv4-mapped IPv6 listener still covers the IPv4 loopback and nothing wider.
  f.tables([], [f.row(mapped)])
  const state = await f.read()
  assert.deepEqual(state.listeners, [{ pid: 4242, address: '127.0.0.1', port }])
  assert.deepEqual(trustedListener(state, port), { pid: 4242 })
})

test('another user, a foreign program, an unpacked install, an unattributable socket and a replaced binary are refused', { skip }, async (t) => {
  const exe = fake(t).install()
  for (const [setup, desktop, owner] of [
    [(f: ReturnType<typeof fake>) => f.process(4242, { user: uid + 1, exe, sockets: ['500'] }), 0, 0],
    [(f: ReturnType<typeof fake>) => f.process(4242, { exe: '/usr/bin/node', sockets: ['500'] }), 0, 4242],
    [(f: ReturnType<typeof fake>) => f.process(4242, { exe: f.install('ZCode', false), sockets: ['500'] }), 1, 4242],
    [(f: ReturnType<typeof fake>) => f.process(4242, { exe, sockets: ['500'], fds: false }), 1, 0],
    [(f: ReturnType<typeof fake>) => f.process(4242, { exe: exe + ' (deleted)', sockets: ['500'] }), 0, 4242],
  ] as const) {
    const f = fake(t)
    f.tables([f.row(loopback)])
    setup(f)
    const state = await f.read()
    assert.equal(state.desktop.length, desktop)
    assert.deepEqual(state.listeners, [{ pid: owner, address: '127.0.0.1', port }])
    assert.equal(trustedListener(state, port), undefined)
  }
})

test('an unreadable table cannot prove exclusivity and fails closed', { skip }, async (t) => {
  const f = fake(t)
  const exe = f.install()
  f.process(4242, { exe, sockets: ['500'] })
  f.tables([f.row(loopback)])
  // A port nobody listens on yields no listener, but the running desktop is still visible.
  assert.deepEqual(await snapshot([port + 1], { root: f.proc, uid }), {
    desktop: [{ pid: 4242, path: exe }],
    listeners: [],
  })
  rmSync(join(f.proc, 'net', 'tcp'))
  await assert.rejects(f.read(), /ENOENT/)
})

test('a missing tcp6 table is an empty table and still trusts an IPv4 loopback listener', { skip }, async (t) => {
  const f = fake(t)
  const exe = f.install()
  f.tables([f.row(loopback)])
  f.process(4242, { exe, sockets: ['500'] })
  rmSync(join(f.proc, 'net', 'tcp6'))
  const state = await f.read()
  assert.deepEqual(state.listeners, [{ pid: 4242, address: '127.0.0.1', port }])
  assert.deepEqual(state.desktop, [{ pid: 4242, path: exe }])
  assert.deepEqual(trustedListener(state, port), { pid: 4242 })
  // Other tcp6 read errors still fail closed.
  mkdirSync(join(f.proc, 'net', 'tcp6'))
  await assert.rejects(f.read())
})

test('a running ZCode without a listener makes snapshot report it and launch refuse to spawn', { skip }, async (t) => {
  const f = fake(t)
  const exe = f.install()
  f.tables([])
  f.process(4242, { exe, sockets: ['500'] })
  const waits: number[] = []
  const calls: string[][] = []
  const failure = await launch({
    env: {},
    programs: () => [exe],
    trustedFile: (file) => file === exe,
    inspect: () => snapshot([9335], { root: f.proc, uid }),
    async start(file: string, args: string[]) { calls.push([file, ...args]) },
    bridge: () => ({ port: 43210, token: 'a'.repeat(64) }),
    connect: async () => true,
    wait: async (ms) => { waits.push(ms) },
    now: () => 0,
    report() {},
  })
  assert.match(failure!, /^A ZCode binary is already running without a verified local debugger\./)
  assert.match(failure!, /start-advisor\.sh/)
  assert.deepEqual(calls, [])
  assert.deepEqual(waits, [])
})

test('the real kernel tables attribute this process by socket inode and report each bound address', { skip }, async (t) => {
  const servers: ReturnType<typeof createServer>[] = []
  t.after(() => servers.forEach((server) => server.close()))
  async function listen(host?: string) {
    const server = createServer()
    servers.push(server)
    server.listen(0, host)
    await once(server, 'listening')
    const { port } = server.address() as { port: number }
    return { port, state: await snapshot([port]) }
  }
  const v4 = await listen('127.0.0.1')
  assert.deepEqual(v4.state.listeners, [{ pid: process.pid, address: '127.0.0.1', port: v4.port }])
  // Attribution is not trust: this Node process is no Desktop install.
  assert.equal(trustedListener(v4.state, v4.port), undefined)
  // Without an address Node binds every interface, IPv6 or IPv4, never loopback alone.
  const all = await listen()
  assert.equal(all.state.listeners.length, 1)
  assert.deepEqual(all.state.listeners.map(({ pid, port }) => [pid, port]), [[process.pid, all.port]])
  assert.ok(['0.0.0.0', '0:0:0:0:0:0:0:0'].includes(all.state.listeners[0]!.address), all.state.listeners[0]!.address)
  // A host without IPv6 has nothing to show for the next two bindings.
  for (const [host, address] of [
    ['::1', '0:0:0:0:0:0:0:1'],
    ['::ffff:127.0.0.1', '127.0.0.1'],
  ] as const) {
    try {
      const bound = await listen(host)
      assert.deepEqual(bound.state.listeners, [{ pid: process.pid, address, port: bound.port }])
      assert.equal(trustedListener(bound.state, bound.port), undefined)
    } catch (error) {
      if (!['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    }
  }
})
