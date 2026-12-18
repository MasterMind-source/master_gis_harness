/** Linux Web Host ownership, durable step checkpoints and local publication. */
import { batchStatus, gisCapability, gisErrorCode, type GisStatus, watchdogMetrics, watchdogPolicies } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, constants, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import { z } from 'zod'
import { bindWorkflow, type FrozenWorkflow } from './frozen-workflow.ts'
import { TrainingMonitor, type Advisor } from './training-monitor.ts'
import { decide, errorCode, type Watchdog, type WatchdogInput } from './batch-watchdog.ts'

/** One guarded native call. Throws leave any outstanding publication ambiguous. */
export type ExecuteStep = (sessionId: string, step: { tool: string; arguments: string }) => Promise<
  { ok: true; value: unknown } | ({ ok: false; code: string } & z.infer<typeof watchdogMetrics>)
>

const current = z.object({
  batch: z.uuidv4(), session: z.string(), id: z.string().regex(/^sample_[0-9]{3,12}$/), sample: z.string(),
  steps: z.string(), checkpoint: z.int(), retries: z.int(), wakeups: z.int(), used: z.int(),
  publicationIntent: z.string().nullable(), pendingDecision: z.string().nullable(),
})
interface BatchAudit {
  batch: string
  commonStatus: GisStatus
  status: SQLOutputValue | undefined
  wakeupsUsed: SQLOutputValue | undefined
  budgetStatus: SQLOutputValue | undefined
  succeeded: number
  quarantined: number
  skipped: number
  failed: number
  paused: number
  items: Record<string, SQLOutputValue>[]
}
type Item = z.infer<typeof current>
const stepsSchema = z.array(z.strictObject({ tool: z.string(), arguments: z.string(), expect: z.literal('success') }))
type Status = Extract<GisStatus, 'SUCCEEDED' | 'PAUSED' | 'QUARANTINED' | 'SKIPPED' | 'FAILED'>

/** Global location shared by Web profiles, independent of Session and browser lifetime.
 * @returns Absolute directory of the supervisor lock and database.
 */
export function batchRoot(): string {
  const root = process.env.GIS_STATE_ROOT || join(homedir(), '.local/state/master-gis')
  if (!isAbsolute(root)) throw new Error('GIS_STATE_ROOT must be absolute')
  return root
}

/** The OS releases the shared open file description only after the Host closes its copy. */
function acquire(root: string) {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const fd = openSync(join(root, 'batch-supervisor.lock'), constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)
  try {
    const lock = spawnSync('/usr/bin/flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 1000 })
    if (lock.status !== 0) throw new Error('Batch supervisor lock unavailable', { cause: lock.error })
    return fd
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

/** One FIFO consumer per OS lease. All mutations recheck the full durable identity. */
export class BatchQueue {
  private readonly fd: number
  private readonly db: DatabaseSync
  private readonly owner: readonly [number, number, string, string]
  private requested = false
  private running: Promise<void> | undefined
  private stopping = false

  /** Training reservations share this queue's transaction and OS lease. */
  readonly training: TrainingMonitor

  constructor(private readonly root: string, private readonly execute: ExecuteStep,
    private readonly watchdog?: Watchdog, advisor?: Advisor) {
    this.fd = acquire(root)
    let db: DatabaseSync | undefined
    try {
      db = this.db = new DatabaseSync(join(root, 'batch.sqlite'))
      db.exec(`
        PRAGMA busy_timeout=250;
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL;
        PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS lease(singleton INTEGER PRIMARY KEY CHECK(singleton=1),
          leaseGeneration INTEGER, pid INTEGER, startTime TEXT, bootId TEXT);
        CREATE TABLE IF NOT EXISTS batches(batch TEXT PRIMARY KEY, session TEXT, workflow TEXT,
          status TEXT DEFAULT 'RUNNING', used INTEGER DEFAULT 0 CHECK(used BETWEEN 0 AND 5),
          budget TEXT DEFAULT 'NOT_REQUESTED', summary TEXT);
        CREATE TABLE IF NOT EXISTS items(batch TEXT REFERENCES batches, id TEXT, sample TEXT, steps TEXT,
          checkpoint INTEGER DEFAULT 0, publicationIntent TEXT, status TEXT DEFAULT 'QUEUED',
          retries INTEGER DEFAULT 0, wakeups INTEGER DEFAULT 0 CHECK(wakeups BETWEEN 0 AND 1),
          pendingDecision TEXT, requestId TEXT, reason TEXT, output TEXT, PRIMARY KEY(batch,id));
        CREATE INDEX IF NOT EXISTS pending ON items(status);
      `)
      if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'wal') throw new Error('Batch WAL unavailable')
      this.training = new TrainingMonitor(db, (operation) => { this.write(operation) }, advisor)
      const stat = readFileSync('/proc/self/stat', 'utf8')
      const start = z.string().regex(/^[0-9]+$/).parse(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19])
      const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
      const row = db.prepare(`INSERT INTO lease VALUES (1,1,?,?,?)
        ON CONFLICT(singleton) DO UPDATE SET leaseGeneration=leaseGeneration+1,
          pid=excluded.pid,startTime=excluded.startTime,bootId=excluded.bootId RETURNING leaseGeneration`)
        .get(process.pid, start, boot)
      this.owner = [z.int().positive().parse(row?.leaseGeneration), process.pid, start, boot]
    } catch (error) {
      try { db?.close() } finally { closeSync(this.fd) }
      throw error
    }
  }

  private write(operation: () => void) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (!this.db.prepare('SELECT 1 FROM lease WHERE leaseGeneration=? AND pid=? AND startTime=? AND bootId=?')
        .get(...this.owner)) throw new Error('Stale batch lease')
      operation()
      this.db.exec('COMMIT')
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** Admit only a workflow already matched against its verified Session by the Host.
   * @param workflow - Verified native tool sequence.
   * @param cwd - Absolute Session workspace.
   * @param samples - Workspace directory or list of sample paths.
   * @returns The new batch identifier.
   */
  enqueue(workflow: FrozenWorkflow, cwd: string, samples: string | readonly string[]): ReturnType<typeof randomUUID> {
    if (this.stopping) throw new Error('Batch supervisor stopping')
    const items = bindWorkflow(workflow, cwd, samples)
    const id = randomUUID()
    this.write(() => {
      this.db.prepare('INSERT INTO batches(batch,session,workflow) VALUES(?,?,?)')
        .run(id, workflow.source.sessionId, JSON.stringify(workflow))
      const insert = this.db.prepare('INSERT INTO items(batch,id,sample,steps) VALUES(?,?,?,?)')
      for (const item of items) insert.run(id, item.id, item.sample, JSON.stringify(item.steps))
    })
    return id
  }

  /** Local-only summary including the sample mapping.
   * @param batch - Identifier returned on admission.
   * @returns The local batch summary and individual item states.
   */
  audit(batch: string): BatchAudit {
    const row = this.db.prepare('SELECT status,used,budget FROM batches WHERE batch=?').get(batch)
    if (!row) throw new Error('Unknown batch')
    const rows = this.db.prepare(`SELECT id,sample,status,reason,retries,wakeups,checkpoint,publicationIntent,requestId,output
      FROM items WHERE batch=? ORDER BY rowid`).all(batch)
    const count = (status: string) => rows.filter(r => r.status === status).length
    return { batch, status: row.status, commonStatus: batchStatus(row.status), wakeupsUsed: row.used, budgetStatus: row.budget,
      succeeded: count('SUCCEEDED'), quarantined: count('QUARANTINED'), skipped: count('SKIPPED'),
      failed: count('FAILED'), paused: count('PAUSED'), items: rows.map(item => ({
        ...item, commonStatus: batchStatus(item.status), errorCode: gisErrorCode(item.reason) ?? null,
      })) }
  }

  private finish(item: Item, status: Status, reason: string | null, abort = false) {
    this.write(() => {
      const { batch, id } = item
      this.db.prepare(`UPDATE items SET status=?,reason=?,pendingDecision=NULL,
        checkpoint=checkpoint+CASE WHEN ?='SUCCEEDED' THEN 1 ELSE 0 END,
        publicationIntent=CASE WHEN ?='PAUSED' THEN publicationIntent END WHERE batch=? AND id=?`)
        .run(status, reason, status, status, batch, id)
      if (reason === 'BUDGET_EXCEEDED') this.db.prepare("UPDATE batches SET budget='EXCEEDED' WHERE batch=?").run(batch)
      const more = this.db.prepare("SELECT 1 FROM items WHERE batch=? AND status='QUEUED'").get(batch)
      if (status === 'PAUSED' || abort || !more) {
        this.db.prepare('UPDATE batches SET status=? WHERE batch=?')
          .run(abort ? 'ABORTED' : status === 'PAUSED' ? 'PAUSED' : 'COMPLETED', batch)
        this.db.prepare('UPDATE batches SET summary=? WHERE batch=?').run(JSON.stringify(this.audit(batch)), batch)
      }
    })
  }

  private async failure(item: Item, failure: Extract<Awaited<ReturnType<ExecuteStep>>, { ok: false }>, elapsedMs: number) {
    if (failure.code === 'OOM') {
      this.finish(item, 'FAILED', 'OOM', true)
      return
    }
    const code = errorCode(failure.code)
    if (code && watchdogPolicies[code] === 'quarantine') {
      this.finish(item, 'QUARANTINED', code)
      return
    }
    if (!code || watchdogPolicies[code] === 'pause') {
      this.finish(item, 'PAUSED', code ?? 'UNCLASSIFIED')
      return
    }
    if (!this.watchdog || item.wakeups || item.used >= 5) {
      this.finish(item, 'FAILED', code)
      return
    }
    const ids = { batchId: item.batch, taskId: item.id, requestId: randomUUID() }
    const input: WatchdogInput = {
      errorCode: code, sampleId: item.id, stepId: 'step_' + String(item.checkpoint + 1).padStart(2, '0'),
      ...watchdogMetrics.parse(failure),
      elapsedMs, attemptCount: item.retries + 1, itemWakeupsUsed: 1, batchWakeupsUsed: item.used + 1,
      batchWakeupsRemaining: 4 - item.used,
    }
    this.write(() => {
      this.db.prepare("UPDATE batches SET used=used+1,budget='PROXY_MANAGED' WHERE batch=?").run(item.batch)
      this.db.prepare(`UPDATE items SET wakeups=wakeups+1,pendingDecision=?,requestId=?,publicationIntent=NULL
        WHERE batch=? AND id=?`).run(JSON.stringify(input), ids.requestId, item.batch, item.id)
    })
    const action = await decide(input, ids, this.watchdog, AbortSignal.timeout(15000))
    switch (action) {
      case 'QUARANTINE_AND_CONTINUE':
        this.finish(item, 'QUARANTINED', code)
        return
      case 'SKIP_SAMPLE':
        this.finish(item, 'SKIPPED', code)
        return
      case 'ABORT_BATCH':
        this.finish(item, 'FAILED', code, true)
        return
      case 'PAUSE_FOR_MANUAL_REVIEW':
        this.finish(item, 'PAUSED', code)
        return
      case 'BUDGET_EXCEEDED':
        this.finish(item, 'PAUSED', action)
        return
      case 'RETRY_ONCE':
        this.write(() => {
          this.db.prepare('UPDATE items SET retries=retries+1,pendingDecision=NULL WHERE batch=? AND id=?').run(item.batch, item.id)
        })
    }
  }

  private async advance(item: Item) {
    if (item.publicationIntent || item.pendingDecision) {
      this.finish(item, 'PAUSED', item.publicationIntent ? 'UNKNOWN_PUBLICATION' : 'UNKNOWN_DECISION')
      return
    }
    const { batch, id, checkpoint } = item
    const steps = stepsSchema.parse(JSON.parse(item.steps))
    const step = steps[checkpoint]
    if (!step) throw new Error('Invalid checkpoint')
    const publishes = !gisCapability(step.tool)?.permissions.includes('batchRead')
    this.write(() => {
      this.db.prepare('UPDATE items SET publicationIntent=? WHERE batch=? AND id=?')
        .run(publishes ? step.tool : null, batch, id)
    })
    const start = performance.now()
    const result = await this.execute(item.session, step)
    if (!result.ok) {
      const code = errorCode(result.code)
      if (publishes && code && watchdogPolicies[code] === 'retry-read') {
        this.finish(item, 'PAUSED', 'UNKNOWN_PUBLICATION')
        return
      }
      return this.failure(item, result, Math.round(performance.now() - start))
    }
    if (checkpoint + 1 < steps.length) {
      this.write(() => {
        this.db.prepare('UPDATE items SET checkpoint=checkpoint+1,publicationIntent=NULL WHERE batch=? AND id=?').run(batch, id)
      })
      return
    }
    // Intent precedes even the local receipt. A crash anywhere through final COMMIT requires reconciliation.
    const output = join(this.root, batch + '-' + id + '.json')
    this.write(() => {
      this.db.prepare('UPDATE items SET publicationIntent=?,output=? WHERE batch=? AND id=?').run(output, output, batch, id)
    })
    this.write(() => {
      writeFileSync(output, JSON.stringify(result.value) + '\n', { mode: 0o600, flag: 'wx', flush: true })
    })
    this.finish(item, 'SUCCEEDED', null)
  }

  private async consume() {
    const next = this.db.prepare(`SELECT i.*, b.session,b.used FROM items i JOIN batches b USING(batch)
      WHERE b.status='RUNNING' AND i.status='QUEUED' ORDER BY i.rowid LIMIT 1`)
    while (!this.stopping) {
      const row = next.get()
      if (!row) return
      const item = current.parse(row)
      try {
        await this.advance(item)
      } catch (_error) {
        // A failed COMMIT may leave the durable intent in place. Never continue from memory.
        this.finish(item, 'PAUSED', 'RECONCILIATION_REQUIRED')
      }
    }
  }

  /** Coalesce concurrent submissions into one serial drain. */
  drain(): Promise<void> {
    this.requested = true
    this.running ??= Promise.resolve().then(async () => {
      try {
        while (this.requested && !this.stopping) {
          this.requested = false
          await this.consume()
        }
      } finally {
        this.running = undefined
      }
    })
    return this.running
  }

  /** Stop before the next step and keep the OS lock until the active step settles. */
  async close(): Promise<void> {
    this.stopping = true
    this.training.close()
    try { await this.running } finally {
      try { this.db.close() } finally { closeSync(this.fd) }
    }
  }
}
