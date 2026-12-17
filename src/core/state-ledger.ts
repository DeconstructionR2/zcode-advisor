import { DatabaseSync } from 'node:sqlite'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  closeSync,
  lstatSync,
  openSync,
  statSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { randomUUID, createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { Kind } from './types.ts'
import type { Verdict } from './prompts.ts'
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
// The current user cannot change while the process runs, so whoami.exe is
// consulted once. Only a well-formed SID is remembered, never a failure.
let owner: string | undefined
function ownerSid(): string {
  if (owner) return owner
  const opts = { windowsHide: true, shell: false, encoding: 'utf8' as const, timeout: 3000 }
  const user = spawnSync('C:\\Windows\\System32\\whoami.exe', ['/user', '/fo', 'csv', '/nh'], opts)
  const sid = user.stdout?.match(/S-1-\d+(?:-\d+)+/)?.[0]
  if (!sid) throw Error('Cannot identify file owner')
  owner = sid
  return sid
}
function tightenFile(path: string) {
  try {
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.uid !== process.getuid?.()) return
    if ((stat.mode & 0o077) !== 0) chmodSync(path, 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

export type State = {
  turn: number
  rev?: number
  steps: number
  boundaries: string[]
  compacted?: boolean
  guidanceInjected?: boolean
  toolConsults?: number
  consecutiveToolConsults?: number
  consecutiveToolFailures?: number
  reviewCooldown?: { streak: number; until: number }
  reviewHalt?: 401 | 403 | 404
  pendingFinal?: boolean
  stopBlocks?: number
  finalNotice?: string
  probe?: { first: string; count: number; marker: string }
  controlTurn?: boolean
  busy?: {
    owner: string
    until: number
    turn: number
    kind?: Kind
    reserved?: number
    compacted?: boolean
    settingsChanged?: boolean
  }
  testing?: { owner: string; until: number; turn: number }
  main?: { provider: string; model: string; effort?: string }
  source?: 'sqlite' | 'sidecar'
}
export function releaseReview(state: State) {
  if (state.busy?.turn === state.turn) {
    state.steps += state.busy.reserved ?? 0
    if (state.busy.compacted) state.compacted = true
  }
  delete state.busy
}
export type PreparedWrite = {
  readonly name: string
  readonly temp: string
  commit(value: unknown): void
  discard(): void
}
export type VerdictCounts = {
  proceed: number
  proceed_with_changes: number
  stop: number
  unknown: number
}
export type Audit = {
  at: number
  kind: Kind | 'test'
  provider?: string
  model?: string
  effort?: string
  duration: number
  outcome: string
  verdict?: Verdict
  text: string
  hasOriginal?: boolean
  original?: string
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
    const posix = process.platform !== 'win32'
    const sqlite = join(dir, 'state.sqlite')
    if (posix) {
      // Tighten an existing migrated or host-created directory, but never follow a symlink.
      const stat = lstatSync(dir)
      if (stat.isDirectory() && stat.uid === process.getuid?.()) chmodSync(dir, 0o700)
      try {
        writeFileSync(sqlite, '', { mode: 0o600, flag: 'wx' })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      for (const name of ['state.sqlite', 'state.sqlite-wal', 'state.sqlite-shm'])
        tightenFile(join(dir, name))
    }
    this.db = new DatabaseSync(sqlite, { timeout: 1200 })
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pending(call TEXT PRIMARY KEY, id TEXT, cwd TEXT, question TEXT, ts INTEGER);
      CREATE TABLE IF NOT EXISTS audit(seq INTEGER PRIMARY KEY, id TEXT, entry TEXT);
      CREATE INDEX IF NOT EXISTS audit_session ON audit(id, seq);
      CREATE TABLE IF NOT EXISTS audit_original(seq INTEGER PRIMARY KEY REFERENCES audit(seq) ON DELETE CASCADE, text TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS seen(id TEXT, call TEXT, PRIMARY KEY(id,call));`)
    // Enforce audit_original -> audit on every connection; a pragma is per connection.
    this.db.exec('PRAGMA foreign_keys=ON')
    if (posix) {
      for (const name of [
        'state.sqlite',
        'state.sqlite-wal',
        'state.sqlite-shm',
        'secrets.json',
        'config.json',
        'bridge.json',
      ])
        tightenFile(join(dir, name))
    }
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
  prepareWrite(name: string): PreparedWrite {
    const temp = this.file(`${randomUUID()}.tmp`)
    try {
      writeFileSync(temp, '', { mode: 0o600, flag: 'wx' })
      if (process.platform === 'win32' && name !== 'config.json') {
        const opts = { windowsHide: true, shell: false, encoding: 'utf8' as const, timeout: 3000 }
        const acl = spawnSync('C:\\Windows\\System32\\icacls.exe', [temp, '/inheritance:r', '/grant:r', `*${ownerSid()}:(F)`], opts)
        if (acl.status !== 0) throw Error('Cannot secure private file')
      }
    } catch (err) {
      // Never leave a new private file, even an empty one, in the data directory.
      try {
        unlinkSync(temp)
      } catch {
        /* It was never created. */
      }
      throw err
    }
    let state: 'ready' | 'committed' | 'discarded' = 'ready'
    return {
      name,
      temp,
      commit: (value: unknown) => {
        if (state !== 'ready') throw Error('Prepared write is no longer usable')
        try {
          writeFileSync(temp, JSON.stringify(value, null, 2))
          renameSync(temp, this.file(name))
          state = 'committed'
        } finally {
          // The next read sees the file as it is now, never a cached revision.
          this.files.delete(name)
          if (state !== 'committed') {
            try {
              unlinkSync(temp)
            } catch {
              /* Already removed or never written. */
            }
            state = 'discarded'
          }
        }
      },
      discard: () => {
        if (state !== 'ready') return
        state = 'discarded'
        try {
          unlinkSync(temp)
        } catch {
          /* Already removed. */
        }
      },
    }
  }
  write(name: string, value: unknown, prepared?: PreparedWrite) {
    if (prepared) {
      if (prepared.name !== name) throw Error('Prepared write mismatch')
      prepared.commit(value)
      return
    }
    const write = this.prepareWrite(name)
    write.commit(value)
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
    if (state.busy && state.busy.until < Date.now()) releaseReview(state)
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
  // Called inside the lease completion transaction. Keep large originals out of
  // paged results and the five-second UI refresh, and scope every read by id.
  appendAudit(id: string, { original, ...entry }: Audit) {
    if (original && original !== entry.text) entry.hasOriginal = true
    const { lastInsertRowid } = this.db.prepare('INSERT INTO audit(id,entry) VALUES (?,?)').run(sessionId(id), JSON.stringify(entry))
    if (entry.hasOriginal && original) this.db.prepare('INSERT INTO audit_original(seq,text) VALUES (?,?)').run(lastInsertRowid, original)
  }
  original(id: string, seq: number) {
    const row = this.db.prepare(`SELECT o.text FROM audit a JOIN audit_original o USING(seq)
      WHERE a.id=? AND a.seq=?`).get(sessionId(id), seq)
    if (typeof row?.text !== 'string') throw Error('Original unavailable')
    return row.text
  }
  summary(id: string) {
    const row = this.db.prepare(`SELECT count(*) entries,
        count(*) FILTER (WHERE json_extract(entry,'$.outcome') IS NOT 'final_capped') calls,
        total(json_extract(entry,'$.duration')) duration,
        total(json_extract(entry,'$.usage.input')) input, total(json_extract(entry,'$.usage.output')) output,
        total(json_extract(entry,'$.usage.cached')) cached, count(json_extract(entry,'$.usage')) reported,
        sum(CASE WHEN json_extract(entry,'$.verdict')='proceed' THEN 1 ELSE 0 END) proceed,
        sum(CASE WHEN json_extract(entry,'$.verdict')='proceed_with_changes' THEN 1 ELSE 0 END) proceed_with_changes,
        sum(CASE WHEN json_extract(entry,'$.verdict')='stop' THEN 1 ELSE 0 END) stop,
        sum(CASE WHEN json_extract(entry,'$.verdict')='unknown' THEN 1 ELSE 0 END) unknown
        FROM audit WHERE id=?`).get(sessionId(id))!
    const latest = this.db.prepare(`SELECT json_extract(entry,'$.text') AS text FROM audit
        WHERE id=? AND json_extract(entry,'$.kind')!='test' AND json_extract(entry,'$.outcome') IN ('advice','truncated')
        AND length(trim(json_extract(entry,'$.text')))>0 ORDER BY seq DESC LIMIT 1`).get(id)
    const verdicts: VerdictCounts = {
      proceed: Number(row.proceed ?? 0),
      proceed_with_changes: Number(row.proceed_with_changes ?? 0),
      stop: Number(row.stop ?? 0),
      unknown: Number(row.unknown ?? 0),
    }
    return {
      totals: {
        entries: Number(row.entries),
        calls: Number(row.calls),
        duration: Number(row.duration),
        input: Number(row.input),
        output: Number(row.output),
        cached: Number(row.cached),
        reported: Number(row.reported),
        verdicts,
      },
      latestAdvice: String(latest?.text ?? ''),
    }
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
