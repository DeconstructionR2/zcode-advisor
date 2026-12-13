import { DatabaseSync } from 'node:sqlite'
import { spawnSync } from 'node:child_process'
import { closeSync, openSync, statSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID, createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { Kind } from './types.ts'
import { CompactionReader } from './transcript-reader.ts'

export const zcodeHome = join(homedir(), '.zcode')
export function dataDir() {
  const path = process.env.ZCODE_PLUGIN_DATA || join(homedir(), '.local', 'share', 'zcode-advisor')
  if (!isAbsolute(path)) throw Error('Invalid data directory')
  return path
}
export function sessionId(id: unknown): string {
  if (typeof id !== 'string' || !/^[\w.:-]{1,256}$/.test(id) || id in Object.prototype)
    throw Error('Invalid session')
  return id
}
export function digest(value: string) {
  return createHash('sha256').update(value).digest('hex')
}
export type State = {
  turn: number
  steps: number
  boundaries: string[]
  compacted?: boolean
  guidanceInjected?: boolean
  probe?: { first: string; count: number; marker: string }
  busy?: { owner: string; until: number; turn: number }
  testing?: { owner: string; until: number; turn: number }
  main?: { provider: string; model: string; effort?: string }
  source?: 'sqlite' | 'sidecar'
}
export type Audit = {
  at: number
  kind: Kind | 'test'
  provider?: string
  model?: string
  effort?: string
  duration: number
  outcome: string
  text: string
  source?: string
  usage?: { input: number; output: number; cached: number }
}

// Only this private database is writable. Never hold a transaction over an await.
export class Store {
  dir: string
  home: string
  db: DatabaseSync
  constructor(dir = dataDir(), home = zcodeHome) {
    this.dir = dir
    this.home = home
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(join(dir, 'state.sqlite'), { timeout: 1200 })
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pending(call TEXT PRIMARY KEY, id TEXT, cwd TEXT, question TEXT, ts INTEGER);
      CREATE TABLE IF NOT EXISTS audit(seq INTEGER PRIMARY KEY, id TEXT, entry TEXT);
      CREATE INDEX IF NOT EXISTS audit_session ON audit(id, seq);
      CREATE TABLE IF NOT EXISTS seen(id TEXT, call TEXT, PRIMARY KEY(id,call));`)
  }
  file(name: string) {
    return join(this.dir, name)
  }
  log(id: string) {
    return this.file(`${digest(id)}.jsonl`)
  }
  private files = new Map<string, { revision: string; value: unknown }>()
  private logs = new Map<string, number>()
  append(id: string, line: string) {
    let fd = this.logs.get(id)
    if (fd === undefined) {
      if (this.logs.size >= 8) {
        const [old, handle] = this.logs.entries().next().value!
        closeSync(handle)
        this.logs.delete(old)
      }
      fd = openSync(this.log(id), 'a', 0o600)
      this.logs.set(id, fd)
    }
    writeFileSync(fd, line + '\n')
  }
  read<T>(name: string, initial: T): T {
    const file = this.file(name)
    const stat = statSync(file, { throwIfNoEntry: false, bigint: true })
    if (!stat) {
      this.files.delete(name)
      return initial
    }
    const revision = `${stat.ino}:${stat.mtimeNs}:${stat.size}`
    const cached = this.files.get(name)
    if (cached?.revision === revision) return cached.value as T
    const value = JSON.parse(readFileSync(file, 'utf8'))
    this.files.set(name, { revision, value })
    return value
  }
  write(name: string, value: unknown) {
    const temp = this.file(`${randomUUID()}.tmp`)
    writeFileSync(temp, '', { mode: 0o600, flag: 'wx' })
    if (process.platform === 'win32' && name !== 'config.json') {
      const opts = { windowsHide: true, shell: false, encoding: 'utf8' as const, timeout: 3000 }
      const user = spawnSync('C:\\Windows\\System32\\whoami.exe', ['/user', '/fo', 'csv', '/nh'], opts)
      const sid = user.stdout?.match(/S-1-\d+(?:-\d+)+/)?.[0]
      if (!sid) throw Error('Cannot identify file owner')
      const acl = spawnSync(
        'C:\\Windows\\System32\\icacls.exe',
        [temp, '/inheritance:r', '/grant:r', `*${sid}:(F)`],
        opts,
      )
      if (acl.status !== 0) throw Error('Cannot secure private file')
    }
    writeFileSync(temp, JSON.stringify(value, null, 2))
    renameSync(temp, this.file(name))
  }
  atomic<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      if (result instanceof Promise) throw Error('Async transaction')
      this.db.exec('COMMIT')
      return result
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
  state(id: string): State {
    const row = this.db.prepare('SELECT state FROM sessions WHERE id=?').get(sessionId(id))
    const state: State = row ? JSON.parse(String(row.state)) : { turn: 0, steps: 0, boundaries: [] }
    if (state.busy && state.busy.until < Date.now()) delete state.busy
    if (state.testing && state.testing.until < Date.now()) delete state.testing
    return state
  }
  update<T>(id: string, fn: (s: State) => T): T {
    return this.atomic(() => {
      const state = this.state(id)
      const result = fn(state)
      this.db.prepare('INSERT OR REPLACE INTO sessions VALUES (?,?)').run(id, JSON.stringify(state))
      return result
    })
  }
  history(id: string, before = Number.MAX_SAFE_INTEGER) {
    return this.db
      .prepare('SELECT seq,entry FROM audit WHERE id=? AND seq<? ORDER BY seq DESC LIMIT 50')
      .all(sessionId(id), before)
      .map((row) => ({ seq: Number(row.seq), ...(JSON.parse(String(row.entry)) as Audit) }))
  }
  reader = new CompactionReader()
  close() {
    this.reader.close()
    for (const fd of this.logs.values()) closeSync(fd)
    this.logs.clear()
    this.db.close()
  }
}
