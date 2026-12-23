/** File-backed trainer telemetry and reservations under the batch supervisor lease. */
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readSync, statfsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { Watchdog } from './batch-watchdog.ts'

const positive = z.int().positive()
const task = z.enum(['object_detection', 'semantic_segmentation', 'change_detection', 'continuous_regression', 'tabular_spatial_ml'])
const rate = z.number().min(0).max(1)
const optionsSchema = z.strictObject({
  taskId: z.uuidv4(), directory: z.string().refine(isAbsolute),
  pollMs: positive.max(2_147_483_647), heartbeatMs: positive,
  vramStopMiB: positive, minFreeBytes: positive, budgetMicros: z.int().nonnegative(), perCallMicros: positive,
  cooldownMs: positive, intervalMs: positive.min(60_000), timeoutMs: positive.max(2_147_483_647),
  trendEpochs: positive.min(3).max(100), minGain: z.number().positive().max(1),
  task: task.optional(), vramAdviceFraction: z.number().positive().lt(1).default(0.9),
}).refine(o => o.pollMs < o.heartbeatMs && o.intervalMs >= o.cooldownMs)
const nonnegative = z.number().nonnegative()
const epoch = z.strictObject({ epoch: z.int().nonnegative(), loss: nonnegative })
const metric = epoch.extend({ mAP: rate })
const fileMetric = z.union([metric, metric.extend({
  mAP50: rate, mAP50_95: rate,
  box_loss: nonnegative, cls_loss: nonnegative, dfl_loss: nonnegative, vram_mib: nonnegative, timestamp: positive,
})])
const memory = { vram_mib: nonnegative.optional(), batch_size: positive.optional() }
const detection = metric.extend({
  ...memory, mAP50: rate.optional(), mAP50_95: rate.optional(), recall: rate.optional(),
  box_loss: nonnegative.optional(), cls_loss: nonnegative.optional(), dfl_loss: nonnegative.optional(),
  timestamp: positive.optional(),
})
const segmentation = epoch.extend({
  ...memory, mAP: rate.optional(), miou: rate, dice: rate, foreground_fraction: rate, tile_size: positive.optional(),
})
const change = epoch.extend({ mAP: rate.optional(), f1: rate, iou: rate, false_alarm_rate: rate, no_change_fraction: rate })
const regression = epoch.extend({
  ...memory, tile_size: positive.optional(), val_loss: nonnegative, val_rmse: nonnegative, val_ubrmse: nonnegative,
})
const regressionHistory = regression.extend({
  mae: nonnegative.optional(), r2: z.number().max(1).optional(), huber: nonnegative.optional(),
})
const tabular = epoch.extend({
  spatial_cv: rate.optional(), random_cv: rate.optional(), residual_rmse: nonnegative.optional(),
  majority_class_fraction: rate.optional(),
}).refine(row => (row.spatial_cv === undefined) === (row.random_cv === undefined) &&
  (row.spatial_cv !== undefined || row.residual_rmse !== undefined || row.majority_class_fraction !== undefined))

const triggerSchema = z.enum(['plateau', 'overfit', 'interval'])
type Alarm = z.infer<typeof triggerSchema> | 'loss_divergence' | 'vram_pressure' | 'tile_pressure'
  | 'metric_collapse' | 'foreground_collapse' | 'change_imbalance' | 'spatial_cv_gap' | 'class_collapse'
const legacyPayload = z.strictObject({ trigger: triggerSchema, first: metric, last: metric })
const taskPayload = z.discriminatedUnion('task', [
  z.strictObject({ task: z.literal('object_detection'),
    trigger: z.enum(['plateau', 'overfit', 'interval', 'loss_divergence', 'vram_pressure']), first: detection, last: detection }),
  z.strictObject({ task: z.literal('semantic_segmentation'),
    trigger: z.enum(['interval', 'metric_collapse', 'foreground_collapse', 'tile_pressure']), first: segmentation, last: segmentation }),
  z.strictObject({ task: z.literal('change_detection'),
    trigger: z.enum(['interval', 'metric_collapse', 'change_imbalance']), first: change, last: change }),
  z.strictObject({ task: z.literal('continuous_regression'),
    trigger: z.enum(['interval', 'plateau', 'loss_divergence', 'tile_pressure']), first: regression, last: regression }),
  z.strictObject({ task: z.literal('tabular_spatial_ml'),
    trigger: z.enum(['interval', 'spatial_cv_gap', 'class_collapse']), first: tabular, last: tabular }),
])
/** Complete allowlist checked again at the proxy transport. */
export const trainingPayload = z.union([legacyPayload, taskPayload])
const stopReason = z.enum(['OOM', 'VRAM', 'HEARTBEAT', 'DISK', 'INVALID_METRICS', 'MONITOR_LOST',
  'NONFINITE', 'QUARANTINED', 'CRASH', 'TIMEOUT'])
type Reason = z.infer<typeof stopReason>
const commonSuggestions = ['hold', 'lower_learning_rate', 'increase_regularization', 'review_validation'] as const
const commonAdvice = {
  mode: z.literal('advice_only'),
  diagnosis: z.enum(['stable', 'plateau', 'overfit', 'uncertain']),
}
const suggestions = {
  object_detection: ['reduce_batch_size', 'review_box_labels'],
  semantic_segmentation: ['reduce_tile_size', 'reduce_batch_size', 'review_mask_labels'],
  change_detection: ['review_temporal_alignment', 'review_change_labels'],
  continuous_regression: ['reduce_tile_size', 'reduce_batch_size', 'review_spatial_split', 'review_mask_labels'],
  tabular_spatial_ml: ['review_spatial_split', 'review_class_balance'],
} as const
/** The legacy proxy result for callers without a selected task. */
export const advice = z.strictObject({ ...commonAdvice, suggestion: z.enum(commonSuggestions) })
type TaskSuggestion = typeof suggestions[keyof typeof suggestions][number]
type Advice = Omit<z.infer<typeof advice>, 'suggestion'> & {
  suggestion: typeof commonSuggestions[number] | TaskSuggestion
}
type TaskAdviceSchema = z.ZodObject<typeof commonAdvice & {
  suggestion: z.ZodEnum<{ [Suggestion in Advice['suggestion']]: Suggestion }>
}, z.core.$strict>

/**
 * Allow only read-only suggestions relevant to the selected task.
 * @param family - Trainer task, or undefined for the legacy schema.
 * @returns Closed response schema for the Host and proxy.
 */
export function adviceFor(family: TrainingOptions['task']): typeof advice | TaskAdviceSchema {
  return family === undefined ? advice : z.strictObject({
    ...commonAdvice, suggestion: z.enum([...commonSuggestions, ...suggestions[family]]),
  })
}

/** Operator-supplied limits and durable task UUID. */
export type TrainingOptions = z.input<typeof optionsSchema>
/** Numeric observations only. Identifiers travel in transport headers. */
export type Advisor = (input: z.infer<typeof trainingPayload>,
  ids: Parameters<Watchdog>[1], signal: AbortSignal) => Promise<unknown>
type Report = { status: 'advice_blocked'; reason: 'TASK_LIMIT' | 'COOLDOWN'; mode: 'advice_only' }
  | { status: 'protective_stop'; reason: Reason; cancellation: 'requested' | 'already-finished' | 'unknown'; persisted: boolean }
  | { status: 'advice'; value: Advice } | { status: 'advice_unavailable' }

/** Trusted Host probes and native job guard. The advisor receives none of these callbacks. */
export interface TrainingSource {
  job: { running(): boolean; stop(reason: string): { outcome: 'requested' | 'already-finished' } }
  /** Hard failures come from the native supervisor. Exit 0 closes the watch. */
  probe(): {
    heartbeatAt: number
    vramMiB: number
    oom: boolean
    exitCode?: number
    failure?: 'VRAM' | 'NONFINITE' | 'QUARANTINED' | 'CRASH' | 'TIMEOUT' | 'MONITOR_LOST'
  }
  report(event: Report): void
}
/** Producers can signal OOM synchronously, independently of the polling interval. */
export interface TrainingWatch {
  /** False after the queue stops sampling, including during Host teardown. */
  readonly active: boolean
  check(): void
  close(): void
}

type Point = { task: undefined; values: z.infer<typeof metric> }
  | { task: 'object_detection'; values: z.infer<typeof detection> }
  | { task: 'semantic_segmentation'; values: z.infer<typeof segmentation> }
  | { task: 'change_detection'; values: z.infer<typeof change> }
  | { task: 'continuous_regression'; values: z.infer<typeof regression> }
  | { task: 'tabular_spatial_ml'; values: z.infer<typeof tabular> }
interface History { hash: string; points: Point[] }

function parsePoint(raw: unknown, family: TrainingOptions['task']): Point {
  switch (family) {
    case 'object_detection': return { task: family, values: detection.parse(raw) }
    case 'semantic_segmentation': return { task: family, values: segmentation.parse(raw) }
    case 'change_detection': return { task: family, values: change.parse(raw) }
    case 'continuous_regression': {
      const { mae: _mae, r2: _r2, huber: _huber, ...values } = regressionHistory.parse(raw)
      return { task: family, values }
    }
    case 'tabular_spatial_ml': return { task: family, values: tabular.parse(raw) }
    case undefined: {
      const { epoch, loss, mAP } = fileMetric.parse(raw)
      return { task: family, values: { epoch, loss, mAP } }
    }
  }
}

function readPoints({ directory, trendEpochs, task }: TrainingOptions, previous?: History): History {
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
      const raw: unknown = JSON.parse(line)
      const point = parsePoint(raw, task)
      const { values } = point
      if (!raw || typeof raw !== 'object' ||
        line.split('"').length !== 2 * Object.keys(raw).length + 1 ||
        ('mAP' in values && 'mAP50_95' in raw && values.mAP !== raw.mAP50_95) ||
        values.epoch <= (points.at(-1)?.values.epoch ?? -1)) {
        throw new Error('Invalid metric sequence')
      }
      points.push(point)
      if (points.length > trendEpochs) points.shift()
    }
    return { hash, points }
  } finally {
    closeSync(fd)
  }
}

function diagnostic(points: Point[], first: Point, last: Point, options: z.output<typeof optionsSchema>,
  liveVram: number): Alarm | undefined {
  const gain = options.minGain
  const full = points.length === options.trendEpochs
  const collapsed = (start: number, end: number) => full && start - end >= gain
  const pressure = (reported = 0) => Math.max(liveVram, reported) >= options.vramStopMiB * options.vramAdviceFraction
  const plateau = (series: number[]) => full && Math.max(...series) - (series[0] ?? NaN) < gain
  switch (last.task) {
    case 'object_detection': {
      if (first.task !== last.task) return
      const end = last.values
      const start = first.values
      const losses = ['box_loss', 'cls_loss', 'dfl_loss'] as const
      if (full && losses.some((key) => {
        const base = start[key]
        const latest = end[key]
        return base !== undefined && latest !== undefined && latest - base >= gain * Math.max(1, base)
      })) return 'loss_divergence'
      if (pressure(end.vram_mib)) return 'vram_pressure'
      if (end.loss < start.loss && collapsed(start.mAP, end.mAP)) return 'overfit'
      const maps = points.flatMap(p => p.task === last.task ? [p.values.mAP] : [])
      const recalls = points.flatMap(p => p.task === last.task && p.values.recall !== undefined ? [p.values.recall] : [])
      if (plateau(maps) || recalls.length === points.length && plateau(recalls)) return 'plateau'
      return
    }
    case 'semantic_segmentation': {
      if (first.task !== last.task) return
      const { miou, dice, foreground_fraction, vram_mib } = last.values
      if (collapsed(first.values.foreground_fraction, foreground_fraction) && foreground_fraction <= gain) return 'foreground_collapse'
      if (collapsed(first.values.miou, miou) || collapsed(first.values.dice, dice)) return 'metric_collapse'
      if (pressure(vram_mib)) return 'tile_pressure'
      return
    }
    case 'change_detection': {
      if (first.task !== last.task) return
      const { f1, iou, false_alarm_rate, no_change_fraction } = last.values
      if (collapsed(first.values.f1, f1) || collapsed(first.values.iou, iou)) return 'metric_collapse'
      if (no_change_fraction >= 1 - gain || false_alarm_rate - first.values.false_alarm_rate >= gain) return 'change_imbalance'
      return
    }
    case 'continuous_regression': {
      if (first.task !== last.task) return
      if (pressure(last.values.vram_mib)) return 'tile_pressure'
      if (!full) return
      // Use relative changes so unit conversion preserves the diagnosis.
      const keys = ['val_rmse', 'val_ubrmse', 'val_loss'] as const
      const start = first.values
      const end = last.values
      if (keys.some(key => end[key] > start[key] && end[key] - start[key] >= gain * start[key])) return 'loss_divergence'
      const improved = points.some(point => point.task === last.task && keys.some(key =>
        start[key] > 0 && start[key] - point.values[key] >= gain * start[key]))
      if (!improved) return 'plateau'
      return
    }
    case 'tabular_spatial_ml': {
      const { spatial_cv, random_cv, majority_class_fraction } = last.values
      if (spatial_cv !== undefined && random_cv !== undefined && random_cv - spatial_cv >= gain) return 'spatial_cv_gap'
      if (majority_class_fraction !== undefined && majority_class_fraction >= 1 - gain) return 'class_collapse'
      return
    }
    case undefined: {
      if (first.task !== undefined) return
      if (last.values.loss < first.values.loss && collapsed(first.values.mAP, last.values.mAP)) return 'overfit'
      if (plateau(points.flatMap(p => p.task === undefined ? [p.values.mAP] : []))) return 'plateau'
    }
  }
}

function hazard(options: TrainingOptions, probe: ReturnType<TrainingSource['probe']>, now: number): Reason | undefined {
  if (probe.oom || probe.exitCode === 137 && !probe.failure) return 'OOM'
  if (probe.failure) return probe.failure
  if (probe.exitCode !== undefined && probe.exitCode !== 0) return 'CRASH'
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
    const { taskId, cooldownMs, intervalMs, perCallMicros, task } = options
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
        result = { status: 'advice', value: adviceFor(task).parse(value) }
      } catch (_error) {
        result = { status: 'advice_unavailable' }
      }
      check()
      pending = undefined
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
      try { history = readPoints(options, history) } catch (_error) { return 'INVALID_METRICS' }
      const { points } = history
      const first = points[0]
      const last = points.at(-1)
      // Reserve the proxy's worst-case price even when the reply is lost.
      const remaining = Math.min(options.budgetMicros, row.budget) - row.reserved
      const cooldown = Math.max(row.cooldown, cooldownMs)
      if (!first || !last || pending || !this.advisor || last.values.epoch <= row.epoch) return
      const trigger = diagnostic(points, first, last, options, probe.vramMiB)
        ?? (now - (row.lastAt ?? row.started) >= intervalMs ? 'interval' : undefined)
      if (!trigger) return
      const payload = trainingPayload.parse({
        ...(task === undefined ? {} : { task }), trigger, first: first.values, last: last.values,
      })
      const epoch = last.values.epoch
      if (row.used >= 5 || (row.lastAt !== null && now - row.lastAt < cooldown)) {
        if (blockedEpoch !== epoch) {
          blockedEpoch = epoch
          report({ status: 'advice_blocked', reason: row.used >= 5 ? 'TASK_LIMIT' : 'COOLDOWN', mode: 'advice_only' })
        }
        return
      }
      if (remaining < perCallMicros) return
      const requestId = randomUUID()
      this.write(() => {
        const reserved = this.db.prepare(`UPDATE training_watch SET used=used+1,reserved=reserved+?,lastAt=?,epoch=?,requestId=?
          WHERE task=? AND stopped IS NULL AND used<5 AND epoch<? AND (lastAt IS NULL OR lastAt<=?)`)
          .run(perCallMicros, now, epoch, requestId, taskId, epoch, now - cooldown)
        if (reserved.changes !== 1) throw new Error('Training reservation failed')
      })
      void send(this.advisor, payload, requestId)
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
