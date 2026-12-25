/** Session telemetry and local experiment snapshots for the training monitor. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'

const MiB = 1024 * 1024

/** Inclusive integer limits and defaults for training monitor settings. */
export const trainingBounds = {
  metricsMiB: { min: 1, max: 64, default: 4 },
  pointLimit: { min: 100, max: 2000, default: 500 },
  pollSeconds: { min: 1, max: 30, default: 2 },
} as const

/** Normalize a setting before using it for a file read, chart or timer.
 * @param setting - Limit to apply.
 * @param value - Raw numeric setting.
 * @returns A clamped integer, or the default for invalid input.
 */
export function trainingSetting(setting: keyof typeof trainingBounds, value: unknown): number {
  const { min, max, default: fallback } = trainingBounds[setting]
  return typeof value === 'number' && Number.isInteger(value) ? Math.max(min, Math.min(max, value)) : fallback
}

/** Continuous error and loss fields supported by the training monitor. */
export const regressionFields = ['val_loss', 'val_rmse', 'val_ubrmse', 'rmse', 'mae', 'r2', 'l1', 'mse', 'huber'] as const
const boxLosses = ['box_loss', 'cls_loss', 'dfl_loss'] as const
const detection = ['mAP50', 'mAP50_95', ...boxLosses] as const
const segmentation = ['miou', 'dice', 'pixel_accuracy', 'foreground_fraction'] as const
const change = ['iou', 'false_alarm_rate', 'no_change_fraction'] as const
const rates = ['precision', 'recall'] as const
const errors = new Set<string>([...regressionFields, ...boxLosses])
/** Only observed values are plotted. Size, timestamp and allocation metadata stay out of the curves. */
export const metricFields = ['loss', 'mAP', ...detection, ...segmentation, 'f1', ...change, ...rates, ...regressionFields] as const
/** Numeric fields eligible for plotting. */
export type Metric = typeof metricFields[number]
interface NamedPoint { step: number; name: string; value: number }
interface Point extends Partial<Record<Metric, number>> { epoch: number; loss: number }
const positiveInteger = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0
const nonnegative = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0
type Box = [number, number, number, number]
/** One chart history and an optional validation preview. */
export interface Snapshot {
  points: Point[] | NamedPoint[]
  sample?: { image: string; truth: Box[]; predicted: Box[] }
}

function isBox(value: unknown): value is Box {
  if (!Array.isArray(value) || value.length !== 4 || !value.every(Number.isFinite)) return false
  const [x, y, w, h] = value as Box
  return x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= 1 && y + h <= 1
}

function boxes(value: unknown): Box[] {
  if (!Array.isArray(value) || value.length > 256 || !value.every(isBox)) throw new Error('Invalid boxes')
  return value
}

/** Validate one newline-delimited numeric history.
 * @param text - Contents of metrics.jsonl.
 * @param metricsMiB - Maximum history size in MiB, normalized to the supported range.
 * @returns One history of named steps or increasing epochs with consistent metric fields.
 */
export function metrics(text: string, metricsMiB: number = trainingBounds.metricsMiB.default): Snapshot['points'] {
  if (text.length > trainingSetting('metricsMiB', metricsMiB) * MiB) throw new Error('Metrics too large')
  const points: Point[] = []
  const named: NamedPoint[] = []
  for (const line of text.split('\n')) {
    if (!line) continue
    if (line.length > 512 || line.includes('\\')) throw new Error('Invalid record')
    const row: unknown = JSON.parse(line)
    if (!isRecord(row)) throw new Error('Invalid metric fields')
    if (isNamedPoint(row)) {
      if (points.length || Object.keys(row).length !== 3 || line.split('"').length !== 9) throw new Error('Invalid named metric')
      named.push(row)
      continue
    }
    if (named.length || !('epoch' in row) || !('loss' in row)) {
      throw new Error('Invalid metric fields')
    }
    const keys = Object.keys(row)
    if (line.split('"').length !== keys.length * 2 + 1) throw new Error('Duplicate metric')
    const { epoch, loss } = row
    const previous = points.at(-1)
    if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch <= (previous?.epoch ?? -1) ||
        !nonnegative(loss)) throw new Error('Invalid metric')
    const values = new Map<string, unknown>(Object.entries(row))
    const point: Point = { epoch, loss }
    values.delete('epoch')
    values.delete('loss')
    for (const key of ['batch_size', 'tile_size']) {
      if (values.has(key) && !positiveInteger(values.get(key))) throw new Error('Invalid training metadata')
      values.delete(key)
    }

    // All three discrete drivers can report mAP. Identify the task by its other validation fields.
    let fields: readonly Metric[]
    if ('miou' in row) {
      if (!('dice' in row || 'f1' in row)) throw new Error('Missing segmentation score')
      fields = ['mAP', ...segmentation, 'f1', 'val_loss']
    } else if ('iou' in row) {
      if (!('f1' in row)) throw new Error('Missing change score')
      fields = ['mAP', 'f1', ...change, ...rates, 'val_loss']
    } else if ('mAP50' in row || 'mAP50_95' in row) {
      if (detection.some(key => !values.has(key)) ||
        ('mAP' in row && row.mAP !== values.get('mAP50_95'))) throw new Error('Invalid detection metrics')
      if (values.has('timestamp') || values.has('vram_mib')) {
        if (!positiveInteger(values.get('timestamp')) || !nonnegative(values.get('vram_mib'))) {
          throw new Error('Invalid detection metadata')
        }
        values.delete('timestamp')
        values.delete('vram_mib')
      }
      fields = ['mAP', ...detection, ...rates]
    } else if ('mAP' in row && keys.length === 3) {
      fields = ['mAP']
    } else {
      fields = regressionFields
    }
    for (const key of fields) {
      if (!values.has(key)) continue
      const n = values.get(key)
      if (typeof n !== 'number' || !Number.isFinite(n) ||
        (key === 'r2' ? n > 1 : n < 0 || (!errors.has(key) && n > 1))) throw new Error('Invalid metric value')
      point[key] = n
      values.delete(key)
    }
    if (values.size || (keys.length !== 2 && Object.keys(point).length === 2)) throw new Error('Invalid metric fields')
    if (previous && (Object.keys(previous).length !== Object.keys(point).length ||
      Object.keys(point).some(key => !Object.hasOwn(previous, key)))) throw new Error('Metric fields changed within history')
    points.push(point)
  }
  return named.length ? named : points
}

/** Load a user-selected history and optional paired sample without resolving supplied URLs.
 * @param files - Local experiment files.
 * @param metricsMiB - Maximum history size in MiB. Sample limits are fixed.
 * @returns Data safe for inline SVG rendering.
 */
export async function snapshot(files: File[], metricsMiB: number = trainingBounds.metricsMiB.default): Promise<Snapshot> {
  const history = files.find(file => file.name === 'metrics.jsonl')
  const capacity = trainingSetting('metricsMiB', metricsMiB)
  if (!history || history.size > capacity * MiB) throw new Error('Invalid metrics file')
  const points = metrics(await history.text(), capacity)
  const image = files.find(file => file.name === 'sample.png')
  const labels = files.find(file => file.name === 'sample.json')
  if (!image && !labels) return { points }
  if (!image || !labels || image.size > 4 * 1024 * 1024 || labels.size > 64 * 1024) throw new Error('Invalid sample files')
  const view = new DataView(await image.slice(0, 24).arrayBuffer())
  if (view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a ||
      view.getUint32(16) * view.getUint32(20) > 4096 ** 2) throw new Error('Invalid PNG')
  const raw: unknown = JSON.parse(await labels.text())
  if (!raw || typeof raw !== 'object' || !('truth' in raw) || !('predicted' in raw)) throw new Error('Invalid labels')
  const { truth, predicted } = raw
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result)
      else reject(new Error('Invalid PNG URL'))
    }
    reader.onerror = () => { reject(new Error('PNG read failed', { cause: reader.error })) }
    reader.readAsDataURL(new Blob([image], { type: 'image/png' }))
  })
  const decoded = new Image()
  decoded.src = url
  await decoded.decode()
  return { points, sample: { image: url, truth: boxes(truth), predicted: boxes(predicted) } }
}

/** Read only the fixed names under a read-only directory handle.
 * @param directory - User-selected experiment.
 * @param metricsMiB - Maximum history size in MiB.
 * @returns Fresh files on each poll.
 */
export async function readExperiment(directory: FileSystemDirectoryHandle, metricsMiB?: number): Promise<Snapshot> {
  const history = await (await directory.getFileHandle('metrics.jsonl')).getFile()
  const files = [history]
  try {
    const evaluation = await directory.getDirectoryHandle('eval')
    for (const name of ['sample.png', 'sample.json']) {
      files.push(await (await evaluation.getFileHandle(name)).getFile())
    }
  } catch (error) {
    if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error
  }
  return snapshot(files, metricsMiB)
}

/** Safe metadata for a Session-registered run. The ID is used only for RPC. */
export interface TrainingRun {
  runId: string
  kind: 'cpu' | 'gpu'
  model: string
  status: 'active' | 'completed'
  startedAt: number
  finishedAt?: number
}

interface MetricsPage {
  rows: Record<string, unknown>[]
  cursor: string
  reset: boolean
  more: boolean
}

/** The training monitor's two authenticated Session reads. */
export interface TrainingRemote {
  /** @param sessionId - The visible preview's Session.
   * @param signal - Cancellation for the current panel or source.
   * @returns Registered runs and the host's metrics capacity.
   */
  listTrainingRuns(sessionId: SessionId, signal: AbortSignal): Promise<{ metricsMiB: number; runs: TrainingRun[] }>
  /** @param sessionId - The visible preview's Session.
   * @param runId - Opaque ID from the inventory.
   * @param signal - Cancellation for the current panel or source.
   * @param cursor - Omitted for the initial page.
   * @returns The next page or null if the run's metrics are unavailable.
   */
  readTrainingMetrics(sessionId: SessionId, runId: string, signal: AbortSignal, cursor?: string): Promise<MetricsPage | null>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const safeName = /^[a-zA-Z][\w.-]{0,63}$/
function isNamedPoint(row: Record<string, unknown>): row is NamedPoint & Record<string, unknown> {
  const { step, name, value } = row
  return nonnegative(step) && Number.isSafeInteger(step) && typeof name === 'string' && safeName.test(name) &&
    typeof value === 'number' && Number.isFinite(value)
}

function trainingRun(value: unknown): TrainingRun {
  if (!isRecord(value)) throw new Error('Invalid training run')
  const { runId, kind, model, status, startedAt, finishedAt } = value
  if (typeof runId !== 'string' || !runId || (kind !== 'cpu' && kind !== 'gpu') ||
      typeof model !== 'string' || !safeName.test(model) || (status !== 'active' && status !== 'completed') ||
      !nonnegative(startedAt) || (finishedAt !== undefined && !nonnegative(finishedAt))) throw new Error('Invalid training run')
  return { runId, kind, model, status, startedAt, ...(finishedAt === undefined ? {} : { finishedAt }) }
}

type Carrier = {
  rpc?: {
    call(channel: '/api', endpoint: string, payload: unknown, signal: AbortSignal): Promise<
    { ok: true; value: unknown } | { ok: false }>
  }
  fetch?: (input: string, init: RequestInit) => Promise<Response>
}

const pageCarrier = () => (globalThis as { __DSH_TRANSPORT__?: Carrier }).__DSH_TRANSPORT__

/** Bind the Session methods to the page's authenticated RPC carrier.
 * @param getCarrier - Override the shell-owned carrier, resolved at call time after boot.
 * @returns Session reads with validated data and local failure messages.
 */
export function createTrainingRemote(getCarrier: () => Carrier | undefined = pageCarrier): TrainingRemote {
  async function call(endpoint: string, args: object, signal: AbortSignal): Promise<unknown> {
    const carrier = getCarrier()
    const payload = { args }
    if (carrier?.rpc) {
      const result = await carrier.rpc.call('/api', endpoint, payload, signal)
      if (!result.ok) throw new Error('Training request failed')
      return result.value
    }
    const send = carrier?.fetch ?? ((input, init) => globalThis.fetch(input, init))
    const rpcId = globalThis.crypto.getRandomValues(new Uint32Array(4)).join('-')
    const response = await send('api/' + endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal,
      body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload }),
    })
    if (!response.ok) throw new Error('Training request failed')
    const reply: unknown = await response.json()
    if (!isRecord(reply) || reply.type !== 'server-response' || reply.rpcId !== rpcId ||
        !isRecord(reply.result) || reply.result.ok !== true) throw new Error('Training request failed')
    return reply.result.value
  }

  return {
    async listTrainingRuns(sessionId, signal) {
      const result = await call('session/listTrainingRuns', { sessionId }, signal)
      if (!isRecord(result) || !Array.isArray(result.runs)) throw new Error('Invalid training inventory')
      return { metricsMiB: trainingSetting('metricsMiB', result.metricsMiB), runs: result.runs.map(trainingRun) }
    },
    async readTrainingMetrics(sessionId, runId, signal, cursor) {
      const result = await call('session/readTrainingMetrics', {
        sessionId, runId, ...(cursor === undefined ? {} : { cursor }),
      }, signal)
      if (result === null) return null
      if (!isRecord(result)) throw new Error('Invalid training metrics page')
      const { rows, cursor: next, reset, more } = result
      if (!Array.isArray(rows) || !rows.every(isRecord) || typeof next !== 'string' ||
          typeof reset !== 'boolean' || typeof more !== 'boolean') throw new Error('Invalid training metrics page')
      return { rows, cursor: next, reset, more }
    },
  }
}

interface ChartPoint { step: number; value: number }

/** Numeric curve with full-history bounds and a bounded set of displayed points. */
export interface TrainingCurve {
  name: string
  points: readonly ChartPoint[]
  min: number
  max: number
}

interface BufferedCurve extends TrainingCurve { points: ChartPoint[] }

function append(curves: Map<string, BufferedCurve>, name: string, step: number, value: number): void {
  let curve = curves.get(name)
  if (!curve) {
    curve = { name, points: [], min: 0, max: 0 }
    curves.set(name, curve)
  }
  curve.points.push({ step, value })
  curve.min = Math.min(curve.min, value)
  curve.max = Math.max(curve.max, value)
}

function samplePoints<T>(points: readonly T[], limit: number): T[] {
  const count = Math.min(limit, points.length)
  const visible: T[] = []
  for (let index = 0; index < count; index++) {
    const point = points[Math.floor(index * (points.length - 1) / (count - 1 || 1))]
    if (point !== undefined) visible.push(point)
  }
  return visible
}

function chartMax(name: string, min: number, max: number, named = false): number {
  const top = !named && (name === 'mAP' || name === 'r2') ? 1 : max
  return top === min ? top + 1 : top
}

function chartCurves(curves: Map<string, BufferedCurve>, pointLimit: number, named = false): TrainingCurve[] {
  const limit = trainingSetting('pointLimit', pointLimit)
  const names = named ? curves.keys() : metricFields.filter(name => name !== 'mAP' || !curves.has('mAP50_95'))
  return Array.from(names).flatMap((name) => {
    const curve = curves.get(name)
    if (!curve) return []
    const { points, min, max } = curve
    return [{ name, points: samplePoints(points, limit), min, max: chartMax(name, min, max, named) }]
  })
}

function namedHistory(points: Snapshot['points']): points is NamedPoint[] {
  return points[0] !== undefined && 'step' in points[0]
}

/** Project selected local metrics into chart curves.
 * @param points - Validated local epochs or named steps.
 * @param pointLimit - Maximum display points per curve.
 * @returns Sampled curves that retain their first and last values.
 */
export function experimentCurves(points: Snapshot['points'], pointLimit: number): TrainingCurve[] {
  if (namedHistory(points)) {
    const curves = new Map<string, BufferedCurve>()
    for (const { name, step, value } of points) append(curves, name, step, value)
    return chartCurves(curves, pointLimit, true)
  }
  const first = points[0]
  if (!first) return []
  const visible = samplePoints(points, trainingSetting('pointLimit', pointLimit))
  return metricFields.flatMap((name) => {
    if (first[name] === undefined || (name === 'mAP' && first.mAP50_95 !== undefined)) return []
    const min = name === 'r2' ? points.reduce((bound, row) => Math.min(bound, row[name] ?? 0), 0) : 0
    const max = points.reduce((bound, row) => Math.max(bound, row[name] ?? 0), 0)
    const sampled = visible.flatMap((row) => {
      const value = row[name]
      return value === undefined ? [] : [{ step: row.epoch, value }]
    })
    return [{ name, points: sampled, min, max: chartMax(name, min, max) }]
  })
}

/** Accumulate one run's pages and discard the prior generation on reset. */
export class TrainingHistory {
  cursor?: string
  latest?: { unit: 'epoch' | 'step'; step: number }
  private readonly curves = new Map<string, BufferedCurve>()

  /** @param page - Successive page from the same run. */
  apply(page: MetricsPage): void {
    if (page.reset) {
      this.curves.clear()
      delete this.latest
    }
    for (const row of page.rows) {
      const { epoch } = row
      if (isNamedPoint(row)) {
        append(this.curves, row.name, row.step, row.value)
        this.latest = { unit: 'step', step: row.step }
      } else if (nonnegative(epoch) && Number.isSafeInteger(epoch)) {
        for (const field of metricFields) {
          const metric = row[field]
          if (typeof metric === 'number' && Number.isFinite(metric)) append(this.curves, field, epoch, metric)
        }
        this.latest = { unit: 'epoch', step: epoch }
      }
    }
    this.cursor = page.cursor
  }

  /** @param pointLimit - Maximum display points per curve.
   * @returns A display snapshot independent of subsequent appends.
   */
  charts(pointLimit: number): TrainingCurve[] {
    return chartCurves(this.curves, pointLimit, this.latest?.unit === 'step')
  }
}
