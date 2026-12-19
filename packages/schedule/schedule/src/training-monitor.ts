/** File-backed trainer telemetry and reservations under the batch supervisor lease. */
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readSync, statfsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { Watchdog } from './batch-watchdog.ts'

const positive = z.int().positive()
const optionsSchema = z.strictObject({
  taskId: z.uuidv4(), directory: z.string().refine(isAbsolute),
  pollMs: positive.max(2_147_483_647), heartbeatMs: positive,
  vramStopMiB: positive, minFreeBytes: positive, budgetMicros: z.int().nonnegative(), perCallMicros: positive,
  cooldownMs: positive, intervalMs: positive.min(60_000), timeoutMs: positive.max(2_147_483_647),
  trendEpochs: positive.min(3).max(100), minGain: z.number().positive().max(1),
}).refine(o => o.pollMs < o.heartbeatMs && o.intervalMs >= o.cooldownMs)
const metric = z.strictObject({
  epoch: z.int().nonnegative(), loss: z.number().nonnegative(), mAP: z.number().min(0).max(1),
})
const nonnegative = z.number().nonnegative()
const fileMetric = z.union([metric, metric.extend({
  mAP50: metric.shape.mAP, mAP50_95: metric.shape.mAP,
  box_loss: nonnegative, cls_loss: nonnegative, dfl_loss: nonnegative, vram_mib: nonnegative, timestamp: positive,
})])
const validator = z.fromJSONSchema(z.toJSONSchema(fileMetric))
type Point = z.infer<typeof metric>
const triggerSchema = z.enum(['plateau', 'overfit', 'interval'])
type Alarm = z.infer<typeof triggerSchema>
/** Complete allowlist checked again at the proxy transport. */
export const trainingPayload = z.strictObject({ trigger: triggerSchema, first: metric, last: metric })
const stopReason = z.enum(['OOM', 'VRAM', 'HEARTBEAT', 'DISK', 'INVALID_METRICS', 'MONITOR_LOST'])
type Reason = z.infer<typeof stopReason>
/** The only admitted proxy result. */
export const advice = z.strictObject({
  mode: z.literal('advice_only'),
  diagnosis: z.enum(['stable', 'plateau', 'overfit', 'uncertain']),
  suggestion: z.enum(['hold', 'lower_learning_rate', 'increase_regularization', 'review_validation']),
})

/** Operator-supplied limits and durable task UUID. */
export type TrainingOptions = z.infer<typeof optionsSchema>
/** Numeric observations only. Identifiers travel in transport headers. */
export type Advisor = (input: z.infer<typeof trainingPayload>,
  ids: Parameters<Watchdog>[1], signal: AbortSignal) => Promise<unknown>
type Report = { status: 'advice_blocked'; reason: 'TASK_LIMIT' | 'COOLDOWN'; mode: 'advice_only' }
  | { status: 'protective_stop'; reason: Reason; cancellation: 'requested' | 'already-finished' | 'unknown'; persisted: boolean }
  | { status: 'advice'; value: z.infer<typeof advice> } | { status: 'advice_unavailable' }

/** Trusted Host probes and native job guard. The advisor receives none of these callbacks. */
export interface TrainingSource {
  job: { running(): boolean; stop(reason: string): { outcome: 'requested' | 'already-finished' } }
  probe(): { heartbeatAt: number; vramMiB: number; oom: boolean; exitCode?: number }
  report(event: Report): void
}
/** Producers can signal OOM synchronously, independently of the polling interval. */
export interface TrainingWatch {
  /** False after the queue stops sampling, including during Host teardown. */
  readonly active: boolean
  check(): void
  close(): void
}

interface History { hash: string; points: Point[] }

function readPoints(directory: string, count: number, previous?: History): History {
  const fd = openSync(join(directory, 'metrics.jsonl'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const file = fstatSync(fd)
    if (!file.isFile() || file.size > 1024 * 1024) throw new Error('Invalid metrics file')
    const bytes = Buffer.alloc(file.size)
    if (readSync(fd, bytes) !== bytes.length) throw new Error('Incomplete metrics read')
    const hash = createHash('sha256').update(bytes).digest('hex')
    if (hash === previous?.hash) return previous
    const points: Point[] = []
    for (const line of new TextDecoder('utf8', { fatal: true }).decode(bytes).split('\n')) {
      if (line === '') continue
      // Only literal keys can carry quotes in these flat numeric records. Count them to catch duplicates.
      if (line.length > 512 || line.includes('\\')) throw new Error('Invalid record')
      const point = fileMetric.parse(validator.parse(JSON.parse(line)))
      if (line.split('"').length !== 2 * Object.keys(point).length + 1 ||
        ('mAP50_95' in point && point.mAP !== point.mAP50_95) ||
        !Object.values(point).every(Number.isFinite) || point.epoch <= (points.at(-1)?.epoch ?? -1)) {
        throw new Error('Invalid metric sequence')
      }
      points.push({ epoch: point.epoch, loss: point.loss, mAP: point.mAP })
      if (points.length > count) points.shift()
    }
    return { hash, points }
  } finally {
    closeSync(fd)
  }
}

function hazard(options: TrainingOptions, probe: ReturnType<TrainingSource['probe']>, now: number): Reason | undefined {
  if (probe.oom || probe.exitCode === 137) return 'OOM'
  if (!Number.isFinite(probe.vramMiB) || probe.vramMiB < 0 || probe.vramMiB >= options.vramStopMiB) return 'VRAM'
  const age = now - probe.heartbeatAt
  if (!Number.isFinite(age) || age < 0 || age >= options.heartbeatMs) return 'HEARTBEAT'
  const disk = statfsSync(options.directory)
  if (disk.bavail * disk.bsize < options.minFreeBytes) return 'DISK'
}

const state = z.object({
  used: z.int().min(0).max(5), lastAt: z.int().nullable(), started: z.int(), epoch: z.int(),
  stopped: stopReason.nullable(), cooldown: positive, budget: z.int().nonnegative(), reserved: z.int().nonnegative(),
})

/** Task wakeups commit before dispatch, including timeouts and rejected replies. */
export class TrainingMonitor {
  private readonly watches = new Map<string, TrainingWatch>()
  private closed = false

  constructor(private readonly db: DatabaseSync, private readonly write: (op: () => void) => void,
    private readonly advisor?: Advisor) {
    db.exec(`CREATE TABLE IF NOT EXISTS training_watch(
      task TEXT PRIMARY KEY, started INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0 CHECK(used BETWEEN 0 AND 5),
      lastAt INTEGER, epoch INTEGER NOT NULL DEFAULT -1, stopped TEXT, requestId TEXT,
      cooldown INTEGER NOT NULL, budget INTEGER NOT NULL, reserved INTEGER NOT NULL DEFAULT 0 CHECK(reserved BETWEEN 0 AND budget))`)
  }

  /** Start one fail-closed monitor per active task.
   * @param input - Operator settings.
   * @param source - Host telemetry and control.
   * @returns Disposer and synchronous event probe.
   */
  watch(input: TrainingOptions, source: TrainingSource): TrainingWatch {
    const options = optionsSchema.parse(input)
    const { taskId, cooldownMs, intervalMs, trendEpochs, minGain, perCallMicros } = options
    if (this.closed || this.watches.has(taskId)) throw new Error('Training monitor unavailable')
    let history: History | undefined
    let blockedEpoch = -1
    let pending: AbortController | undefined
    const close = () => {
      if (this.watches.get(taskId) !== watch) return
      this.watches.delete(taskId)
      clearInterval(timer)
      pending?.abort()
    }
    const report = (event: Report) => {
      try { source.report(event) } catch (_error) {
        console.error('Training report failed. Check the Host report sink and native job status.', event.status)
      }
    }
    const register = (reason: Reason | null) => {
      this.write(() => {
        this.db.prepare(`INSERT INTO training_watch(task,started,cooldown,budget,stopped) VALUES(?,?,?,?,?)
          ON CONFLICT(task) DO UPDATE SET stopped=COALESCE(stopped,excluded.stopped) WHERE excluded.stopped IS NOT NULL`)
          .run(taskId, Date.now(), cooldownMs, options.budgetMicros, reason)
      })
    }
    const stop = (reason: Reason) => {
      close()
      let cancellation: 'requested' | 'already-finished' | 'unknown' = 'unknown'
      try { cancellation = source.job.stop(reason).outcome } catch (_error) { /* Outcome requires reconciliation. */ }
      let persisted = false
      try {
        register(reason)
        persisted = true
      } catch (_error) { /* A full disk must never prevent cancellation. */ }
      report({ status: 'protective_stop', reason, cancellation, persisted })
    }
    const send = async (advisor: Advisor, input: Parameters<Advisor>[0], requestId: string) => {
      const controller = pending = new AbortController()
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(options.timeoutMs)])
      let result: Report
      try {
        const value = await advisor(input, { batchId: taskId, taskId, requestId }, signal)
        signal.throwIfAborted()
        result = { status: 'advice', value: advice.parse(value) }
      } catch (_error) {
        result = { status: 'advice_unavailable' }
      } finally {
        pending = undefined
      }
      if (!controller.signal.aborted) report(result)
    }
    const sample = (): Reason | undefined => {
      const probe = source.probe()
      const now = Date.now()
      const reason = hazard(options, probe, now)
      if (reason) return reason
      if (probe.exitCode !== undefined || !source.job.running()) {
        close()
        return
      }
      if (!history) register(null)
      const row = state.parse(this.db.prepare('SELECT * FROM training_watch WHERE task=?').get(taskId))
      if (row.stopped) return row.stopped
      try { history = readPoints(options.directory, trendEpochs, history) } catch (_error) { return 'INVALID_METRICS' }
      const { points } = history
      const first = points[0]
      const last = points.at(-1)
      // Reserve the proxy's worst-case price even when the reply is lost.
      const remaining = Math.min(options.budgetMicros, row.budget) - row.reserved
      const cooldown = Math.max(row.cooldown, cooldownMs)
      if (!first || !last || pending || !this.advisor || last.epoch <= row.epoch) return
      let trigger: Alarm
      if (points.length === trendEpochs && last.loss < first.loss && first.mAP - last.mAP >= minGain) trigger = 'overfit'
      else if (points.length === trendEpochs && Math.max(...points.map(p => p.mAP)) - first.mAP < minGain) trigger = 'plateau'
      else if (now - (row.lastAt ?? row.started) >= intervalMs) trigger = 'interval'
      else return
      if (row.used >= 5 || (row.lastAt !== null && now - row.lastAt < cooldown)) {
        if (blockedEpoch !== last.epoch) {
          blockedEpoch = last.epoch
          report({ status: 'advice_blocked', reason: row.used >= 5 ? 'TASK_LIMIT' : 'COOLDOWN', mode: 'advice_only' })
        }
        return
      }
      if (remaining < perCallMicros) return
      const requestId = randomUUID()
      this.write(() => {
        const reserved = this.db.prepare(`UPDATE training_watch SET used=used+1,reserved=reserved+?,lastAt=?,epoch=?,requestId=?
          WHERE task=? AND stopped IS NULL AND used<5 AND epoch<? AND (lastAt IS NULL OR lastAt<=?)`)
          .run(perCallMicros, now, last.epoch, requestId, taskId, last.epoch, now - cooldown)
        if (reserved.changes !== 1) throw new Error('Training reservation failed')
      })
      void send(this.advisor, { trigger, first, last }, requestId)
    }
    const check = () => {
      if (this.watches.get(taskId) !== watch) return
      let reason: Reason | undefined
      try { reason = sample() } catch (_error) { reason = 'MONITOR_LOST' }
      if (reason) stop(reason)
    }
    const active = () => this.watches.get(taskId) === watch
    const watch: TrainingWatch = { check, close, get active() { return active() } }
    this.watches.set(taskId, watch)
    const timer = setInterval(check, options.pollMs)
    check()
    return watch
  }

  /** Release timers and abort pending diagnostics before the queue relinquishes its lease. */
  close(): void {
    this.closed = true
    for (const watch of this.watches.values()) watch.close()
  }
}
