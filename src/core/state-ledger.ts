import { DatabaseSync } from 'node:sqlite'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  closeSync,
  lstatSync,
  openSync,
  readdirSync,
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
import { debug } from './debug.ts'
import {
  evaluateReviewHealth,
  HEALTH_WINDOW_SIZE,
  NON_PROVIDER_OUTCOMES,
  type ReviewHealth,
} from './failure-health.ts'
import type { Kind } from './types.ts'
import type { Verdict } from './prompts.ts'
import { CompactionReader } from './transcript-reader.ts'

export const SCHEMA_VERSION = 2
export const DEFAULT_RETENTION_DAYS = 30
export const MAX_AUDIT_PER_SESSION = 500
export const MAX_GLOBAL_CONCURRENT_LEASES = 4
export const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000
export const ORPHAN_TMP_AGE_MS = 24 * 60 * 60 * 1000
const SIDECAR_FILE_RE = /^[a-f0-9]{64}\.jsonl$/
const TEMP_FILE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/i
const NON_PROVIDER_SQL = NON_PROVIDER_OUTCOMES.map((o) => `'${o}'`).join(',')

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

export type CooldownReason = 'timed_out' | 'rate_limited'

export type State = {
  turn: number
  rev?: number
  configGen?: number
  steps: number
  boundaries: string[]
  compacted?: boolean
  guidanceInjected?: boolean
  toolConsults?: number
  consecutiveToolConsults?: number
  consecutiveToolFailures?: number
  subagentConsults?: number
  subagentActive?: Array<{ owner: string; until: number }>
  subagentFailGen?: number
  subagentFailPending?: boolean
  reviewCooldown?: { streak: number; until: number; reason?: CooldownReason }
  reviewHalt?: 401 | 403 | 404
  pendingFinal?: boolean
  stopBlocks?: number
  finalNotice?: string
  fail?: { tool: string; signature: string; count: number; nudged?: number }
  healthSinceSeq?: number
  alertThrottle?: { key: string; count: number; until: number }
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
  testing?: { owner: string; until: number; turn: number; settingsChanged?: boolean }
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
  subagent?: boolean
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
      CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, state TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS pending(call TEXT PRIMARY KEY, id TEXT, cwd TEXT, question TEXT, ts INTEGER);
      CREATE TABLE IF NOT EXISTS audit(seq INTEGER PRIMARY KEY, id TEXT, entry TEXT);
      CREATE INDEX IF NOT EXISTS audit_session ON audit(id, seq);
      CREATE TABLE IF NOT EXISTS audit_original(seq INTEGER PRIMARY KEY REFERENCES audit(seq) ON DELETE CASCADE, text TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS seen(id TEXT, call TEXT, PRIMARY KEY(id,call));
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS leases(owner TEXT PRIMARY KEY, id TEXT NOT NULL, kind TEXT NOT NULL, until INTEGER NOT NULL);`)
    // Enforce audit_original -> audit on every connection; a pragma is per connection.
    this.db.exec('PRAGMA foreign_keys=ON')
    const version = Number(this.db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
    if (version < SCHEMA_VERSION) {
      this.atomic(() => {
        const currentVersion = Number(this.db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
        if (currentVersion >= SCHEMA_VERSION) return
        if (currentVersion < 1) {
          const cols = this.db.prepare('PRAGMA table_info(sessions)').all()
          if (!cols.some((col) => col.name === 'updated_at')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN updated_at INTEGER')
          }
          this.db.prepare('UPDATE sessions SET updated_at=? WHERE updated_at IS NULL OR updated_at=0').run(Date.now())
        }
        if (currentVersion < 2) {
          // Initialize healthSinceSeq on legacy sessions that already have historical audit rows
          // so upgrading does not trigger a spurious alert from pre-upgrade failures.
          const rows = this.db
            .prepare(
              `SELECT s.id, s.state, MAX(a.seq) AS maxSeq
               FROM sessions s
               JOIN audit a ON a.id = s.id
               WHERE json_valid(s.state) AND json_type(s.state, '$.healthSinceSeq') IS NULL
               GROUP BY s.id`,
            )
            .all()
          const patch = this.db.prepare('UPDATE sessions SET state=? WHERE id=?')
          for (const row of rows) {
            try {
              const parsed = JSON.parse(String(row.state)) as State
              parsed.healthSinceSeq = Number(row.maxSeq ?? 0)
              patch.run(JSON.stringify(parsed), String(row.id))
            } catch {
              /* ignore malformed row */
            }
          }
        }
        this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      })
    }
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
    const now = Date.now()
    if (state.busy && state.busy.until < now) releaseReview(state)
    if (state.testing && state.testing.until < now) delete state.testing
    if (state.subagentActive) {
      const active = state.subagentActive.filter((entry) => entry.until >= now)
      if (active.length) state.subagentActive = active
      else delete state.subagentActive
    }
    return state
  }
  saveState(id: string, state: State, now = Date.now()) {
    this.db
      .prepare('INSERT OR REPLACE INTO sessions(id, state, updated_at) VALUES (?,?,?)')
      .run(sessionId(id), JSON.stringify(state), now)
  }
  private closeLog(id: string) {
    const fd = this.logs.get(id)
    if (fd !== undefined) {
      this.logs.delete(id)
      try {
        closeSync(fd)
      } catch {
        /* Already closed. */
      }
    }
  }
  private closeLogByHash(hash: string) {
    for (const id of [...this.logs.keys()]) {
      if (digest(id) === hash) this.closeLog(id)
    }
  }
  update<T>(id: string, fn: (s: State) => T): T {
    return this.atomic(() => {
      const state = this.state(id)
      const result = fn(state)
      this.saveState(id, state)
      return result
    })
  }
  latestAuditSeq(id: string): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM audit WHERE id=?').get(sessionId(id))
    return Number(row?.seq ?? 0)
  }
  // Must be invoked inside an active Store.atomic() write transaction so
  // concurrent processes serialize admission on SQLite's BEGIN IMMEDIATE lock.
  acquireLease(
    owner: string,
    id: string,
    kind: Kind,
    until: number,
    now = Date.now(),
    limit = MAX_GLOBAL_CONCURRENT_LEASES,
  ): boolean {
    this.db.prepare('DELETE FROM leases WHERE until < ?').run(now)
    const active = Number(this.db.prepare('SELECT count(*) AS count FROM leases').get()?.count ?? 0)
    if (active >= limit) return false
    this.db
      .prepare('INSERT INTO leases(owner, id, kind, until) VALUES (?,?,?,?)')
      .run(owner, sessionId(id), kind, until)
    return true
  }
  releaseLease(owner?: string) {
    if (!owner) return
    this.db.prepare('DELETE FROM leases WHERE owner=?').run(owner)
  }
  reviewHealth(id: string, sinceSeq = 0): ReviewHealth {
    const rows = this.db
      .prepare(
        `SELECT json_extract(entry,'$.outcome') AS outcome FROM audit
         WHERE id=? AND seq>?
           AND json_extract(entry,'$.kind') IN ('proactive','final')
           AND json_extract(entry,'$.outcome') NOT IN (${NON_PROVIDER_SQL})
         ORDER BY seq DESC LIMIT ?`,
      )
      .all(sessionId(id), sinceSeq, HEALTH_WINDOW_SIZE)
    return evaluateReviewHealth(rows.map((r) => String(r.outcome ?? '')))
  }
  prune(
    options: {
      now?: number
      maxAgeDays?: number
      maxAuditPerSession?: number
      force?: boolean
    } = {},
  ): boolean {
    const now = options.now ?? Date.now()
    const maxAgeMs = (options.maxAgeDays ?? DEFAULT_RETENTION_DAYS) * 24 * 60 * 60 * 1000
    const maxAudit = options.maxAuditPerSession ?? MAX_AUDIT_PER_SESSION
    if (!options.force) {
      const last = Number(this.db.prepare("SELECT value FROM meta WHERE key='last_gc_at'").get()?.value ?? 0)
      if (last > 0 && now - last < PRUNE_INTERVAL_MS) return false
    }
    const { ran, removedIds, liveHashes } = this.atomic(() => {
      if (!options.force) {
        const last = Number(this.db.prepare("SELECT value FROM meta WHERE key='last_gc_at'").get()?.value ?? 0)
        if (last > 0 && now - last < PRUNE_INTERVAL_MS) {
          return { ran: false, removedIds: [] as string[], liveHashes: new Set<string>() }
        }
      }
      this.db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('last_gc_at', ?)").run(String(now))
      this.db.prepare('DELETE FROM pending WHERE ts<?').run(now - 30_000)
      this.db.prepare('DELETE FROM leases WHERE until<?').run(now)

      const cutoff = now - maxAgeMs
      const removedIds: string[] = []
      const liveHashes = new Set<string>()
      const sessionIds = new Set<string>()
      const rows = this.db.prepare('SELECT id, state, updated_at FROM sessions').all()
      const delSession = this.db.prepare('DELETE FROM sessions WHERE id=?')
      const delAudit = this.db.prepare('DELETE FROM audit WHERE id=?')
      const delSeen = this.db.prepare('DELETE FROM seen WHERE id=?')
      const delPending = this.db.prepare('DELETE FROM pending WHERE id=?')
      const delLease = this.db.prepare('DELETE FROM leases WHERE id=?')

      for (const row of rows) {
        const sid = String(row.id)
        sessionIds.add(sid)
        const updatedAt = Number(row.updated_at ?? 0)
        let activeLease = false
        try {
          const parsed = JSON.parse(String(row.state)) as State
          activeLease = Boolean(
            (parsed.busy && parsed.busy.until >= now) ||
              (parsed.testing && parsed.testing.until >= now) ||
              parsed.subagentActive?.some((entry) => entry.until >= now),
          )
        } catch {
          /* Malformed row can be expired once past cutoff. */
        }
        if (!activeLease && updatedAt < cutoff) {
          delSession.run(sid)
          delAudit.run(sid)
          delSeen.run(sid)
          delPending.run(sid)
          delLease.run(sid)
          removedIds.push(sid)
        } else {
          liveHashes.add(digest(sid))
        }
      }

      // Expire orphan audit/seen rows without a session row if their latest entry is past cutoff.
      const orphanAudits = this.db
        .prepare("SELECT id, MAX(json_extract(entry,'$.at')) AS last_at FROM audit GROUP BY id")
        .all()
      for (const row of orphanAudits) {
        const sid = String(row.id)
        if (sessionIds.has(sid)) continue
        const lastAt = Number(row.last_at ?? 0)
        if (lastAt < cutoff) {
          delAudit.run(sid)
          delSeen.run(sid)
          removedIds.push(sid)
        } else {
          liveHashes.add(digest(sid))
        }
      }

      // Enforce per-session audit retention cap on remaining active sessions.
      const capped = this.db.prepare('SELECT id FROM audit GROUP BY id HAVING count(*) > ?').all(maxAudit)
      const trimAudit = this.db.prepare(
        'DELETE FROM audit WHERE id=? AND seq NOT IN (SELECT seq FROM audit WHERE id=? ORDER BY seq DESC LIMIT ?)',
      )
      for (const row of capped) {
        const sid = String(row.id)
        trimAudit.run(sid, sid, maxAudit)
      }
      return { ran: true, removedIds, liveHashes }
    })
    if (!ran) return false

    const safeUnlink = (path: string) => {
      try {
        const stat = lstatSync(path, { throwIfNoEntry: false })
        if (stat?.isFile()) unlinkSync(path)
      } catch (err) {
        debug('store', 'prune_unlink_failed', err)
      }
    }
    for (const sid of removedIds) {
      this.closeLog(sid)
      safeUnlink(this.log(sid))
    }
    try {
      const cutoff = now - maxAgeMs
      const tmpCutoff = now - ORPHAN_TMP_AGE_MS
      for (const name of readdirSync(this.dir)) {
        if (SIDECAR_FILE_RE.test(name)) {
          const hash = name.slice(0, 64)
          if (liveHashes.has(hash)) continue
          const path = this.file(name)
          const stat = lstatSync(path, { throwIfNoEntry: false })
          if (!stat?.isFile() || stat.mtimeMs >= cutoff) continue
          this.closeLogByHash(hash)
          safeUnlink(path)
        } else if (TEMP_FILE_RE.test(name)) {
          const path = this.file(name)
          const stat = lstatSync(path, { throwIfNoEntry: false })
          if (!stat?.isFile() || stat.mtimeMs >= tmpCutoff) continue
          safeUnlink(path)
        }
      }
    } catch (err) {
      debug('store', 'prune_dir_failed', err)
    }
    return true
  }
  pruneSafe(
    options?: {
      now?: number
      maxAgeDays?: number
      maxAuditPerSession?: number
      force?: boolean
    },
  ): boolean {
    try {
      return this.prune(options)
    } catch (err) {
      debug('store', 'prune_failed', err)
      return false
    }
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
    const counted = `json_extract(entry,'$.kind') IS NOT 'test' AND json_extract(entry,'$.outcome') IS NOT 'final_capped'`
    const row = this.db.prepare(`SELECT count(*) entries,
        count(*) FILTER (WHERE ${counted}) calls,
        count(*) FILTER (WHERE json_extract(entry,'$.kind') = 'test') tests,
        total(json_extract(entry,'$.duration')) FILTER (WHERE ${counted}) duration,
        total(json_extract(entry,'$.usage.input')) FILTER (WHERE ${counted}) input,
        total(json_extract(entry,'$.usage.output')) FILTER (WHERE ${counted}) output,
        total(json_extract(entry,'$.usage.cached')) FILTER (WHERE ${counted}) cached,
        count(json_extract(entry,'$.usage')) FILTER (WHERE ${counted}) reported,
        sum(CASE WHEN json_extract(entry,'$.verdict')='proceed' THEN 1 ELSE 0 END) FILTER (WHERE ${counted}) proceed,
        sum(CASE WHEN json_extract(entry,'$.verdict')='proceed_with_changes' THEN 1 ELSE 0 END) FILTER (WHERE ${counted}) proceed_with_changes,
        sum(CASE WHEN json_extract(entry,'$.verdict')='stop' THEN 1 ELSE 0 END) FILTER (WHERE ${counted}) stop,
        sum(CASE WHEN json_extract(entry,'$.verdict')='unknown' THEN 1 ELSE 0 END) FILTER (WHERE ${counted}) unknown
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
        tests: Number(row.tests),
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
