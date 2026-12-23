/** Local experiment snapshots. Only numeric metrics, normalized boxes and bounded PNGs reach the panel. */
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
interface Point extends Partial<Record<Metric, number>> { epoch: number; loss: number }
const positiveInteger = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0
const nonnegative = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0
type Box = [number, number, number, number]
/** One chart history and an optional validation preview. */
export interface Snapshot {
  points: Point[]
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
 * @returns Strictly increasing epochs with a consistent set of curves for one vision task.
 */
export function metrics(text: string): Point[] {
  if (text.length > 1024 * 1024) throw new Error('Metrics too large')
  const points: Point[] = []
  for (const line of text.split('\n')) {
    if (!line) continue
    if (line.length > 512 || line.includes('\\')) throw new Error('Invalid record')
    const row: unknown = JSON.parse(line)
    if (!row || typeof row !== 'object' || !('epoch' in row) || !('loss' in row)) {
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
    if (values.size || Object.keys(point).length === 2) throw new Error('Invalid metric fields')
    if (previous && (Object.keys(previous).length !== Object.keys(point).length ||
      Object.keys(point).some(key => !Object.hasOwn(previous, key)))) throw new Error('Metric fields changed within history')
    points.push(point)
  }
  return points
}

/** Load a user-selected history and optional paired sample without resolving supplied URLs.
 * @param files - Local experiment files.
 * @returns Data safe for inline SVG rendering.
 */
export async function snapshot(files: File[]): Promise<Snapshot> {
  const history = files.find(file => file.name === 'metrics.jsonl')
  if (!history || history.size > 1024 * 1024) throw new Error('Invalid metrics file')
  const points = metrics(await history.text())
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
 * @returns Fresh files on each poll.
 */
export async function readExperiment(directory: FileSystemDirectoryHandle): Promise<Snapshot> {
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
  return snapshot(files)
}
