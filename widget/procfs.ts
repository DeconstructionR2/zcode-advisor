import { lstatSync, realpathSync } from 'node:fs'
import { readdir, readFile, readlink } from 'node:fs/promises'
import { endianness } from 'node:os'
import { basename, dirname, join } from 'node:path'

export type Snapshot = {
  desktop: { pid: number; path: string | null }[]
  listeners: { pid: number; address: string; port: number }[]
}

export function validInstall(executable: string) {
  try {
    if (!lstatSync(executable).isFile()) return false
    const resolved = realpathSync.native(executable)
    const asar = join(dirname(resolved), 'resources', 'app.asar')
    const stat = lstatSync(asar)
    return stat.isFile() || stat.isDirectory()
  } catch {
    return false
  }
}

// /proc prints each 32-bit word of an address in host byte order.
function address(hex: string, words: number) {
  if (hex.length !== words * 8 || !/^[0-9A-Fa-f]+$/.test(hex)) return
  const bytes: number[] = []
  for (let word = 0; word < words; word++) {
    const value = Number.parseInt(hex.slice(word * 8, word * 8 + 8), 16)
    for (const shift of endianness() === 'LE' ? [0, 8, 16, 24] : [24, 16, 8, 0])
      bytes.push((value >>> shift) & 255)
  }
  if (words === 1) return bytes.join('.')
  // An IPv4-mapped IPv6 listener still covers the IPv4 loopback and nothing wider.
  if (bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 255 && bytes[11] === 255)
    return bytes.slice(12).join('.')
  const groups: string[] = []
  for (let i = 0; i < 16; i += 2) groups.push(((bytes[i]! << 8) | bytes[i + 1]!).toString(16))
  return groups.join(':')
}

// The Linux counterpart of the CIM inventory: static, read-only queries with no
// path, argument or user text reaching a shell. A listener's self-reported CDP
// metadata is not proof of ownership. Root and uid are only substitutes for tests.
type HeldSocket = {
  entry: Snapshot['listeners'][number]
  pids: number[]
  trusted: boolean
}

export async function snapshot(
  ports: number[],
  { root = '/proc', uid = process.getuid?.() }: { root?: string; uid?: number } = {},
): Promise<Snapshot> {
  const want = new Set(ports)
  const sockets = new Map<string, HeldSocket>()
  const listeners: Snapshot['listeners'] = []
  for (const table of ['tcp', 'tcp6']) {
    let text: string
    try {
      text = await readFile(join(root, 'net', table), 'utf8')
    } catch (error) {
      // A kernel without IPv6 exposes no tcp6 table; a missing tcp table still fails closed.
      if (table === 'tcp6' && (error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    const rows = text.split('\n').slice(1)
    for (const row of rows) {
      const cells = row.trim().split(/\s+/)
      if (cells[3] !== '0A') continue
      const [host, service] = cells[1]!.split(':')
      const port = Number.parseInt(service!, 16)
      if (!want.has(port)) continue
      // An address of an unknown shape is still a listener that nobody can vouch for.
      const origin = address(host!, table === 'tcp' ? 1 : 4)
      const entry = { pid: 0, address: origin ?? '', port }
      listeners.push(entry)
      if (origin) sockets.set(cells[9]!, { entry, pids: [], trusted: true })
    }
  }
  const desktop: Snapshot['desktop'] = []
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[1-9]\d*$/.test(entry.name)) continue
    const pid = Number(entry.name)
    const dir = join(root, entry.name)
    const owner = (await readFile(join(dir, 'status'), 'utf8').catch(() => '')).match(
      /^Uid:\s+(\d+)\s/m,
    )?.[1]
    // Another user's process is never inspected further. Its listener stays unattributed.
    if (owner !== String(uid)) continue
    const exe = await readlink(join(dir, 'exe')).catch(() => '')
    // A replaced binary reports " (deleted)" and is no longer the install that was checked.
    const zcode = basename(exe).toLowerCase() === 'zcode'
    if (zcode) desktop.push({ pid, path: exe })
    if (!sockets.size) continue
    let trusted: boolean | undefined
    for (const fd of await readdir(join(dir, 'fd')).catch(() => [])) {
      const link = await readlink(join(dir, 'fd', fd)).catch(() => '')
      const found = link.startsWith('socket:[') ? sockets.get(link.slice(8, -1)) : undefined
      if (!found) continue
      // A shared socket belongs to a trusted install only if every current-user holder is one.
      trusted ??= zcode && validInstall(exe)
      if (!found.pids.includes(pid)) found.pids.push(pid)
      if (!trusted) found.trusted = false
    }
  }
  for (const { entry, pids, trusted } of sockets.values()) {
    // A single holder is attributed even if untrusted; callers still validate it.
    // A shared socket is attributed only when every holder is a valid install, to the lowest pid.
    if (pids.length === 1) entry.pid = pids[0]!
    else if (pids.length > 1 && trusted) entry.pid = Math.min(...pids)
  }
  return { desktop, listeners }
}
