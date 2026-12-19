/** Local experiment snapshots. Only numeric metrics, normalized boxes and bounded PNGs reach the panel. */
interface Point { epoch: number; loss: number; mAP: number }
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
 * @returns Strictly increasing epochs in file order.
 */
export function metrics(text: string): Point[] {
  if (text.length > 1024 * 1024) throw new Error('Metrics too large')
  const points: Point[] = []
  for (const line of text.split('\n')) {
    if (!line) continue
    if (line.length > 512 || line.includes('\\')) throw new Error('Invalid record')
    const row: unknown = JSON.parse(line)
    if (!row || typeof row !== 'object' || !('epoch' in row) || !('loss' in row) || !('mAP' in row)) {
      throw new Error('Invalid metric fields')
    }
    const keys = Object.keys(row)
    if (line.split('"').length !== keys.length * 2 + 1) throw new Error('Duplicate metric')
    if (keys.length !== 3) {
      const fields = ['mAP50', 'mAP50_95', 'box_loss', 'cls_loss', 'dfl_loss', 'vram_mib', 'timestamp']
      const extra = new Map(Object.entries(row))
      if (keys.length !== 3 + fields.length || fields.some((key) => {
        const n: unknown = extra.get(key)
        return typeof n !== 'number' || !Number.isFinite(n) || n < 0 ||
          (key === 'timestamp' && (!Number.isSafeInteger(n) || n === 0)) ||
          (key === 'mAP50' && n > 1) || (key === 'mAP50_95' && n !== row.mAP)
      })) throw new Error('Invalid detection metrics')
    }
    const { epoch, loss, mAP } = row
    if (typeof epoch !== 'number' || typeof loss !== 'number' || typeof mAP !== 'number') throw new Error('Invalid metric')
    if (!Number.isSafeInteger(epoch) || epoch <= (points.at(-1)?.epoch ?? -1) ||
        !Number.isFinite(loss) || loss < 0 || !Number.isFinite(mAP) || mAP < 0 || mAP > 1) throw new Error('Invalid metric')
    points.push({ epoch, loss, mAP })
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
