/** File-backed trainer telemetry and reservations under the batch supervisor lease. */
import { randomUUID } from 'node:crypto'
import {
  closeSync, constants, fstatSync, openSync, readSync, realpathSync, statfsSync, statSync, type BigIntStats,
} from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { bindTypertRemote, Remote } from '@deepseek-ai/dsh-typert-protocol'
import { z } from 'zod'
import type { TrainingRun, TrainingMetrics } from './workflow-remote-types.ts'
import type { Watchdog } from './batch-watchdog.ts'

const positive = z.int().positive()
const task = z.enum(['object_detection', 'semantic_segmentation', 'change_detection', 'continuous_regression', 'tabular_spatial_ml'])
const rate = z.number().min(0).max(1)
const capacity = positive.max(64).default(4)
const optionsSchema = z.strictObject({
  metricsMiB: capacity, taskId: z.uuidv4(), directory: z.string().refine(isAbsolute),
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
export function adviceFor(family: WatchOptions['task']): typeof advice | TaskAdviceSchema {
  return family === undefined ? advice : z.strictObject({
    ...commonAdvice, suggestion: z.enum([...commonSuggestions, ...suggestions[family]]),
  })
}

/** Operator-supplied limits and durable task UUID. */
type WatchOptions = z.input<typeof optionsSchema>
/** A native job watch or a Web Host subscription to Session training telemetry. */
export type TrainingOptions = WatchOptions | { kind: 'sessions'; metricsMiB?: number }
/** Numeric observations only. Identifiers travel in transport headers. */
export type Advisor = (input: z.infer<typeof trainingPayload>,
  ids: Parameters<Watchdog>[1], signal: AbortSignal) => Promise<unknown>
type Report = { status: 'advice_blocked'; reason: 'TASK_LIMIT' | 'COOLDOWN'; mode: 'advice_only' }
  | { status: 'protective_stop'; reason: Reason; cancellation: 'requested' | 'already-finished' | 'unknown'; persisted: boolean }
  | { status: 'advice'; value: Advice } | { status: 'advice_unavailable' }

/** Trusted Host probes and native job guard. The advisor receives none of these callbacks. */
export interface TrainingJobSource {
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
/** A Web subscription supplies its plugin scope instead of a native probe. */
export type TrainingSource = TrainingJobSource | { ctx: Context }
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
interface FileVersion {
  stat: BigIntStats
  generation: string
  start: Buffer
  end: Buffer
}
interface History { file: FileVersion; points: Point[] }

function parsePoint(raw: unknown, family: WatchOptions['task']): Point {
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

function readBytes(fd: number, offset: number, length: number) {
  const bytes = Buffer.alloc(length)
  if (readSync(fd, bytes, 0, length, offset) !== length) throw new Error('Incomplete metrics read')
  return bytes
}

function sameFile(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino
}

function version(fd: number, stat: BigIntStats, previous?: FileVersion): FileVersion {
  const size = Number(stat.size)
  const sample = Math.min(size, 512)
  let append = false
  if (previous && sameFile(previous.stat, stat)) {
    const old = previous.stat
    if (old.size === stat.size && old.mtimeNs === stat.mtimeNs && old.ctimeNs === stat.ctimeNs) return previous
    // A rewritten unterminated last line must be parsed again, even on the same inode.
    append = old.size < stat.size && previous.end.at(-1) === 10 &&
      readBytes(fd, 0, previous.start.length).equals(previous.start) &&
      readBytes(fd, Number(old.size) - previous.end.length, previous.end.length).equals(previous.end)
  }
  return {
    stat, generation: append && previous ? previous.generation : randomUUID(),
    start: readBytes(fd, 0, sample), end: readBytes(fd, size - sample, sample),
  }
}

function withMetrics<T>(directory: string, metricsMiB: number, previous: FileVersion | undefined,
  read: (fd: number, current: FileVersion) => T, identity?: BigIntStats): T {
  const path = join(directory, 'metrics.jsonl')
  for (let attempt = 0; attempt < 2; attempt++) {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(fd, { bigint: true })
      // A rename between open and fstat can unlink the previously published vision file.
      if (!stat.nlink) continue
      if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(metricsMiB * 2 ** 20)) throw new Error('Invalid metrics file')
      if (identity && (realpathSync(directory) !== directory || !sameFile(identity, statSync(directory, { bigint: true })))) {
        throw new Error('Directory changed')
      }
      return read(fd, version(fd, stat, previous))
    } finally {
      closeSync(fd)
    }
  }
  throw new Error('Unstable metrics file')
}

// Complete lines only at page boundaries. A final record need not have a newline.
function page(fd: number, size: number, offset: number) {
  const bytes = readBytes(fd, offset, Math.min(size - offset, 128 * 1024))
  const length = offset + bytes.length === size ? bytes.length : bytes.lastIndexOf(10) + 1
  if (!length && offset < size) throw new Error('Invalid metrics line')
  const lines = new TextDecoder('utf8', { fatal: true }).decode(bytes.subarray(0, length)).split('\n')
  return { lines, offset: offset + length }
}

function record(line: string, named = false) {
  if (line.length > 512 || line.includes('\\')) throw new Error('Invalid record')
  const raw: unknown = JSON.parse(line)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
    line.split('"').length !== 2 * Object.keys(raw).length + (named ? 3 : 1)) throw new Error('Invalid metric keys')
  if ('mAP' in raw && 'mAP50_95' in raw && raw.mAP !== raw.mAP50_95) throw new Error('Invalid mAP')
  return raw
}

function readPoints({ directory, trendEpochs, task, metricsMiB }: z.output<typeof optionsSchema>, previous?: History): History {
  return withMetrics(directory, metricsMiB, previous?.file, (fd, file) => {
    if (previous?.file === file) return previous
    const prior = previous?.file.generation === file.generation ? previous : undefined
    const points = prior?.points.slice() ?? []
    let offset = Number(prior?.file.stat.size ?? 0)
    const size = Number(file.stat.size)
    while (offset < size) {
      const next = page(fd, size, offset)
      for (const line of next.lines) {
        if (!line) continue
        const point = parsePoint(record(line), task)
        if (point.values.epoch <= (points.at(-1)?.values.epoch ?? -1)) throw new Error('Invalid metric sequence')
        points.push(point)
        if (points.length > trendEpochs) points.shift()
      }
      offset = next.offset
    }
    return { file, points }
  })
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

function hazard(options: WatchOptions, probe: ReturnType<TrainingJobSource['probe']>, now: number): Reason | undefined {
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

const namedMetric = z.strictObject({
  step: z.int().nonnegative(), name: z.string().regex(/^[a-zA-Z][\w.-]{0,63}$/), value: z.number(),
})
const families = {
  reviewed_cpu: undefined, linear_binary: undefined, yolo_detect: undefined, yolo11: 'object_detection',
  pytorch_segmentation: 'semantic_segmentation', pytorch_change_detection: 'change_detection',
  pytorch_pixel_regression: 'continuous_regression',
} as const satisfies Record<TrainingRun['model'], string | undefined>
type TrainingModel = TrainingRun['model']
type TrainingRow = TrainingMetrics['rows'][number]
const modelSchema = z.enum(Object.keys(families) as TrainingModel[])

interface TrainingRegistration {
  metricsMiB: number
  stage(path: string): void
  publish(path: string): void
  cancel(): void
}
interface Registration {
  info: TrainingRun
  directory?: { path: string; identity: BigIntStats }
  file?: FileVersion
}
interface Subscription {
  ctx: Context
  metricsMiB: number
  runs: Map<Session, Map<string, Registration>>
  close(): void
}

function trainingRow(line: string, { model, kind }: TrainingRun): TrainingRow {
  if (model === 'reviewed_cpu') return namedMetric.parse(record(line, true))
  const raw = record(line)
  if (kind === 'cpu') return epoch.parse(raw)
  const family = families[model]
  if (!family) return fileMetric.parse(raw)
  const values = family === 'continuous_regression' ? regressionHistory.parse(raw) : parsePoint(raw, family).values
  const numeric: Record<string, number> = {}
  for (const [key, value] of Object.entries(values)) if (value !== undefined) numeric[key] = value
  return numeric
}

function metricsPage(run: Registration, limit: number, cursor?: string): TrainingMetrics {
  const location = run.directory
  const empty = { rows: [], cursor: '', reset: true, more: false }
  if (!location) return empty
  const { path, identity } = location
  return withMetrics(path, limit, run.file, (fd, current) => {
    const size = Number(current.stat.size)
    const prefix = current.generation + ':'
    const start = cursor?.startsWith(prefix) ? Number(cursor.slice(prefix.length)) : NaN
    const resume = Number.isSafeInteger(start) && start >= 0 && start <= size &&
      (start === size || !start || readBytes(fd, start - 1, 1)[0] === 10)
    const { lines, offset } = page(fd, size, resume ? start : 0)
    const rows = lines.filter(Boolean).map(line => trainingRow(line, run.info))
    run.file = current
    return { rows, cursor: prefix + offset, reset: !resume, more: offset < size }
  }, identity)
}

/** Task wakeups commit before dispatch, including timeouts and rejected replies. */
export class TrainingMonitor {
  /** Exposes Session-scoped training reads while the monitor is subscribed. */
  readonly typertRemote = bindTypertRemote(this, 'gisTrainingMonitor', { namespace: 'session' })
  private subscription?: Subscription
  private readonly watches = new Map<string, TrainingWatch>()
  private closed = false

  constructor(private readonly db: DatabaseSync, private readonly write: (op: () => void) => void,
    private readonly advisor?: Advisor) {
    db.exec(`CREATE TABLE IF NOT EXISTS training_watch(
      task TEXT PRIMARY KEY, started INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0 CHECK(used BETWEEN 0 AND 5),
      lastAt INTEGER, epoch INTEGER NOT NULL DEFAULT -1, stopped TEXT, requestId TEXT,
      cooldown INTEGER NOT NULL, budget INTEGER NOT NULL, reserved INTEGER NOT NULL DEFAULT 0 CHECK(reserved BETWEEN 0 AND budget))`)
  }

  private subscribe(ctx: Context, metricsMiB: number): TrainingWatch {
    if (this.closed || this.subscription) throw new Error('Training monitor unavailable')
    const runs: Subscription['runs'] = new Map()
    const unregister = ctx.provide('gisTrainingMonitor', this)
    const dispose = ctx.on('session/disposed', (session) => {
      runs.get(session)?.clear()
      runs.delete(session)
    }, { global: true })
    const active = () => this.subscription === subscription
    const close = () => {
      if (!active()) return
      delete this.subscription
      for (const registrations of runs.values()) registrations.clear()
      runs.clear()
      dispose()
      unregister()
    }
    const subscription: Subscription = { ctx, runs, metricsMiB, close }
    this.subscription = subscription
    ctx.effect(() => close)
    return {
      get active() { return active() },
      check() { if (!active()) throw new Error('Training monitor unavailable') },
      close,
    }
  }

  /** Register a host-approved producer until failure, Session disposal or plugin teardown.
   * @param session - The live owner, checked by reference on reads and registration.
   * @param kind - Execution device.
   * @param model - Fixed trainer identity, independent of user-controlled experiment names.
   * @returns Private directory transition and cancellation callbacks.
   */
  registerTraining(session: Session, kind: 'cpu' | 'gpu', model: TrainingModel): TrainingRegistration {
    const sub = this.subscription
    if (!sub || sub.ctx.sessions.get(session.id) !== session) throw new Error('Training Session unavailable')
    const runId = randomUUID()
    const run: Registration = { info: {
      runId, kind: z.enum(['cpu', 'gpu']).parse(kind), model: modelSchema.parse(model), status: 'active', startedAt: Date.now(),
    } }
    const runs = sub.runs.get(session) ?? new Map<string, Registration>()
    sub.runs.set(session, runs)
    runs.set(runId, run)
    function locate(path: string) {
      if (runs.get(runId) !== run || run.info.status !== 'active') return
      const identity = statSync(path, { bigint: true })
      if (!identity.isDirectory() || realpathSync(path) !== path) throw new Error('Invalid training directory')
      run.directory = { path, identity }
      delete run.file
    }
    return {
      metricsMiB: sub.metricsMiB,
      stage: locate,
      publish(path: string) {
        if (run.info.status !== 'active') return
        locate(path)
        run.info = { ...run.info, status: 'completed', finishedAt: Date.now() }
      },
      cancel() { runs.delete(runId) },
    }
  }

  /** List live and published tasks for the authorized Session.
   * @param sessionId - Session checked by the gateway.
   * @returns Safe task fields and the current metrics capacity.
   */
  @Remote({ resources: { session: sessionId => sessionId } })
  listTrainingRuns(sessionId: SessionId): { metricsMiB: number; runs: TrainingRun[] } {
    const sub = this.subscription
    const owner = sub?.ctx.sessions.get(sessionId)
    const entries = owner && sub?.runs.get(owner)
    return { metricsMiB: sub?.metricsMiB ?? 4, runs: entries ? Array.from(entries.values(), run => ({ ...run.info })) : [] }
  }

  /** Read one bounded page of validated telemetry. File errors never cross the gateway.
   * @param sessionId - Session checked by the gateway.
   * @param runId - Opaque identity returned by listTrainingRuns.
   * @param cursor - Previous page cursor, omitted for a new graph.
   * @returns Null for unavailable tasks, including foreign runs, or invalid data.
   */
  @Remote({ resources: { session: sessionId => sessionId } })
  readTrainingMetrics(sessionId: SessionId, runId: string, cursor?: string): TrainingMetrics | null {
    const sub = this.subscription
    const owner = sub?.ctx.sessions.get(sessionId)
    const run = owner && sub?.runs.get(owner)?.get(runId)
    if (!sub || !run || (cursor !== undefined && (typeof cursor !== 'string' ||
      (cursor !== '' && !/^[a-f0-9-]{36}:[0-9]{1,8}$/.test(cursor))))) return null
    try {
      return metricsPage(run, sub.metricsMiB, cursor)
    } catch (error) {
      if (run.info.status === 'active' && error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        return { rows: [], reset: false, more: false, cursor: cursor ?? '' }
      }
      return null
    }
  }

  /** Start one fail-closed monitor per active task.
   * @param input - Operator settings.
   * @param source - Host telemetry and control.
   * @returns Disposer and synchronous event probe.
   */
  watch(input: TrainingOptions, source: TrainingSource): TrainingWatch {
    if ('kind' in input && input.kind === 'sessions' && 'ctx' in source) {
      return this.subscribe(source.ctx, capacity.parse(input.metricsMiB))
    }
    if ('ctx' in source) throw new Error('Training source unavailable')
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
    this.subscription?.close()
    for (const watch of this.watches.values()) watch.close()
  }
}
