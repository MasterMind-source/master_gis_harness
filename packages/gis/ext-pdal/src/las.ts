import { setImmediate } from 'node:timers/promises'
import { z } from 'zod'
import { axes, fail } from './contract.ts'

const headerBytes = 227
const vlrHeaderBytes = 54
const crs = 'EPSG:26918'
const horizontalUnit = 'm'
const keyDirectory = 34735
const doubles = 34736
const ascii = 34737
const inline = new Map([
  [1024, 1], [1025, 1], [2048, 4269], [2050, 6269], [2051, 8901], [2054, 9102],
  [2056, 7019], [3072, 26918], [3075, 1], [3076, 9001], [4099, 9001],
])
const doubleKeys = new Map([
  [2055, Math.PI / 180], [2057, 6378137], [2059, 298.257222101], [2061, 0],
  [3077, 1], [3081, 0], [3082, 500000], [3083, 0], [3088, -75], [3092, 0.9996],
])
const asciiKeys = new Set([1026, 2049, 3073, 4097])
const requiredKeys = [1024, 3072, 3076]

function validateCrs(records: ReadonlyMap<number, Buffer>) {
  const dir = records.get(keyDirectory)
  if (!dir || dir.length < 8 || dir.readUInt16LE(0) !== 1 || dir.readUInt16LE(2) !== 1 ||
    dir.readUInt16LE(4) > 1 || dir.length !== 8 + dir.readUInt16LE(6) * 8) fail('CRS_REQUIRED')
  const numeric = records.get(doubles) ?? Buffer.alloc(0)
  const comments = records.get(ascii) ?? Buffer.alloc(0)
  if (numeric.length % 8 || comments.some(byte => byte !== 0 && (byte < 32 || byte > 126))) fail('CRS_REQUIRED')
  const found = new Set<number>()
  for (let pos = 8; pos < dir.length; pos += 8) {
    const key = dir.readUInt16LE(pos)
    const location = dir.readUInt16LE(pos + 2)
    const count = dir.readUInt16LE(pos + 4)
    const offset = dir.readUInt16LE(pos + 6)
    if (found.has(key) || !count) fail('CRS_REQUIRED')
    found.add(key)
    if (location === 0 && count === 1 && inline.get(key) === offset) continue
    if (location === ascii && asciiKeys.has(key) && offset + count <= comments.length &&
      comments[offset + count - 1] === 124) continue
    if (location === doubles && count === 1 && (offset + 1) * 8 <= numeric.length) {
      const expected = doubleKeys.get(key)
      const value = numeric.readDoubleLE(offset * 8)
      if (expected !== undefined && Math.abs(value - expected) <= Math.max(1, Math.abs(expected)) * 1e-12) continue
    }
    fail('CRS_REQUIRED')
  }
  if (!requiredKeys.every(key => found.has(key))) fail('CRS_REQUIRED')
  return { crs, horizontalUnit, verticalUnit: found.has(4099) ? 'm' : 'UNKNOWN' } as const
}

/** @param data - pinned source bytes. @param maxPoints - deployment point limit. @param signal - call lifetime.
 * @returns Independent statistics and a VLR-free snapshot for the coordinate-only reader. */
export async function inspectLas(data: Buffer, maxPoints: number, signal: AbortSignal) {
  if (data.length < headerBytes || data.toString('latin1', 0, 4) !== 'LASF' ||
    data[24] !== 1 || data[25] !== 2 || data.readUInt16LE(94) !== headerBytes ||
    data.readUInt16LE(6) > 1) fail('FORMAT_UNSUPPORTED')
  const start = data.readUInt32LE(96)
  const vlrs = data.readUInt32LE(100)
  const format = data.readUInt8(104)
  const stride = data.readUInt16LE(105)
  const count = data.readUInt32LE(107)
  if (count > maxPoints) fail('BUDGET_EXCEEDED')
  if (!count || (format !== 0 && format !== 1) || stride !== (format === 0 ? 20 : 28) ||
    start < headerBytes || start > 4096 || vlrs > 5 || start + count * stride !== data.length) fail('FORMAT_UNSUPPORTED')
  const records = new Map<number, Buffer>()
  const survey = new Set<number>()
  let end = headerBytes
  for (let i = 0; i < vlrs; i++) {
    const body = end + vlrHeaderBytes
    if (body > start) fail('FORMAT_UNSUPPORTED')
    const user = data.toString('latin1', end + 2, end + 18).replace(/\x00+$/u, '')
    const kind = data.readUInt16LE(end + 18)
    end = body + data.readUInt16LE(end + 20)
    if (end > start) fail('FORMAT_UNSUPPORTED')
    if (user === 'LASF_Projection' && [keyDirectory, doubles, ascii].includes(kind) && !records.has(kind)) {
      records.set(kind, data.subarray(body, end))
    } else if (user === 'NIIRS10' && !survey.has(kind) &&
      ((kind === 1 && end - body === 26) || (kind === 4 && end - body === 10))) {
      survey.add(kind)
    } else {
      fail('FORMAT_UNSUPPORTED')
    }
  }
  // The accepted USGS survey layout has a bounded pre-point trailer after both NIIRS10 records.
  if (end !== start && (survey.size !== 2 || start - end !== 148 || data.readUInt16LE(start - 2) !== 0xccdd)) {
    fail('FORMAT_UNSUPPORTED')
  }
  const reference = validateCrs(records)
  const scales = axes.map((_, i) => data.readDoubleLE(131 + i * 8))
  const offsets = axes.map((_, i) => data.readDoubleLE(155 + i * 8))
  if (scales.some(scale => !Number.isFinite(scale) || scale <= 0) ||
    offsets.some(value => !Number.isFinite(value))) fail('FORMAT_UNSUPPORTED')

  const raw = axes.map(() => ({ min: Infinity, max: -Infinity, sum: 0 }))
  for (let i = 0; i < count; i++) {
    if (i % 8192 === 0) await setImmediate(undefined, { signal })
    const point = start + i * stride
    for (const [j, stat] of raw.entries()) {
      const v = data.readInt32LE(point + 4 * j)
      stat.min = Math.min(stat.min, v)
      stat.max = Math.max(stat.max, v)
      stat.sum += v
    }
  }
  const expected = raw.map((stat, i) => {
    const scale = (scales[i] ?? fail('OUTPUT_QC_FAILED'))
    const offset = (offsets[i] ?? fail('OUTPUT_QC_FAILED'))
    const decode = (value: number) => value * scale + offset
    const [min, max, mean] = [decode(stat.min), decode(stat.max), decode(stat.sum / count)]
    if (![min, max, mean].every(value => Number.isFinite(value) && Math.abs(value) <= 1e9)) fail('FORMAT_UNSUPPORTED')
    const floating = 8 * Number.EPSILON * (Math.abs(offset) + Math.max(Math.abs(stat.min), Math.abs(stat.max)) * scale)
    if (Math.abs(max - data.readDoubleLE(179 + i * 16)) > floating ||
      Math.abs(min - data.readDoubleLE(187 + i * 16)) > floating ||
      !Number.isFinite(data.readDoubleLE(179 + i * 16)) || !Number.isFinite(data.readDoubleLE(187 + i * 16))) fail('FORMAT_UNSUPPORTED')
    return { count, min: min, max: max, mean: mean, scale }
  })
  const header = Buffer.from(data.subarray(0, headerBytes))
  header.writeUInt32LE(headerBytes, 96)
  header.writeUInt32LE(0, 100)
  const snapshot = Buffer.concat([header, data.subarray(start)])
  return { reference, expected, snapshot, count, format, scales, offsets }
}

const metadata = z.strictObject({
  stages: z.strictObject({
    'filters.stats': z.object({
      statistic: z.array(z.object({
        name: z.enum(axes), count: z.number().int().positive(),
        minimum: z.number(), maximum: z.number(), average: z.number(),
      })).length(3),
    }),
    'readers.las': z.object({ count: z.number().int().positive(), compressed: z.literal(false) }),
    'writers.null': z.object({}),
  }),
})

/** @param reply - parsed bounded PDAL pipeline metadata. @param las - independent full-file read.
 * @returns Verified PDAL count, extrema and mean in source coordinate units. */
export function verifyStats(reply: unknown, las: Awaited<ReturnType<typeof inspectLas>>) {
  const parsed = metadata.safeParse(reply)
  if (!parsed.success || parsed.data.stages['readers.las'].count !== las.count) fail('OUTPUT_QC_FAILED')
  const stats = parsed.data.stages['filters.stats'].statistic
  const checked = (i: number) => {
    const want = (las.expected[i] ?? fail('OUTPUT_QC_FAILED'))
    const { name, count, minimum: min, maximum: max, average: mean } = (stats[i] ?? fail('OUTPUT_QC_FAILED'))
    if (name !== axes[i] || count !== want.count || min > mean || mean > max) fail('OUTPUT_QC_FAILED')
    const near = (observed: number, expected: number) => {
      // PDAL 2.9.3 metadata prints ten significant digits. Include that rounding and arithmetic error.
      const magnitude = Math.max(Math.abs(observed), Math.abs(expected))
      const decimal = magnitude === 0 ? 0 : 0.51 * 10 ** (Math.floor(Math.log10(magnitude)) - 9)
      const floating = 8 * Number.EPSILON * Math.max(magnitude, Math.abs((las.offsets[i] ?? fail('OUTPUT_QC_FAILED')))) * count
      return Math.abs(observed - expected) <= decimal + floating + want.scale * 1e-6
    }
    if (!near(min, want.min) || !near(max, want.max) || !near(mean, want.mean)) fail('OUTPUT_QC_FAILED')
    return { count, min, max, mean }
  }
  return { X: checked(0), Y: checked(1), Z: checked(2) }
}
