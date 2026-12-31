/** Methods that derive thematic breaks from finite observations. */
export const classificationMethods = ['equal', 'quantile', 'jenks', 'stddev'] as const
/** Supported thematic classification methods. */
export type ClassificationMethod = typeof classificationMethods[number] | 'manual'

/** Upper endpoints are exclusive except in the final class. */
export type ThematicClass = {
  index: number
  lower: number
  upper: number
  upperInclusive: boolean
  count: number
  frequency: number
}

/** Limits on exact classification within a synchronous tool call. */
export const classificationLimits = { classes: 12, observations: 100_000, jenksUnique: 2_048 } as const

/** Actionable input or computation refusal. */
export class ClassificationError extends RangeError {
  constructor(readonly code: 'INVALID_REQUEST' | 'NO_NUMERIC_VALUES' | 'BUDGET_EXCEEDED', message: string) {
    super(code + ': ' + message)
  }
}

type Group = { value: number; weight: number }

function indexed<T>(values: ArrayLike<T>, index: number): T {
  const value = values[index]
  if (value === undefined) throw new RangeError(`Missing classification element at index ${index}`)
  return value
}

function quantiles(groups: Group[], k: number, count: number) {
  const cuts: number[] = []
  let end = 1
  let cumulative = indexed(groups, 0).weight
  for (let i = 1; i < k; i++) {
    const target = count * i / k
    const last = groups.length - (k - i)
    let group = indexed(groups, end)
    while (end < last && Math.abs(cumulative + group.weight - target) < Math.abs(cumulative - target)) {
      cumulative += group.weight
      group = indexed(groups, ++end)
    }
    cuts.push(group.value)
    cumulative += group.weight
    end++
  }
  return cuts
}

function moments(groups: Group[]) {
  let weight = 0, mean = 0, squares = 0
  for (const group of groups) {
    const delta = group.value - mean
    const next = weight + group.weight
    squares += delta * delta * (weight * group.weight / next)
    mean += delta * (group.weight / next)
    weight = next
  }
  return { mean, squares, weight }
}

function naturalBreaks(groups: Group[], normalized: Group[], k: number) {
  const n = groups.length
  if (n > classificationLimits.jenksUnique && k > 1 && k < n) {
    throw new ClassificationError('BUDGET_EXCEEDED', 'Fisher–Jenks supports up to 2048 distinct values per request.')
  }
  if (k === 1) return { cuts: [], gvf: n === 1 ? 1 : 0 }
  if (k === n) return { cuts: groups.slice(1).map(group => group.value), gvf: 1 }

  const total = moments(normalized).squares
  let previous = new Float64Array(n + 1).fill(Infinity)
  previous[0] = 0
  const splits = Array.from({ length: k }, () => new Uint32Array(n + 1))
  for (let c = 1; c <= k; c++) {
    const current = new Float64Array(n + 1).fill(Infinity)
    const split = indexed(splits, c - 1)
    for (let end = c; end <= n; end++) {
      // Weighted online variance avoids subtracting nearly equal sums of squares.
      let weight = 0, mean = 0, squares = 0
      for (let start = end - 1; start >= c - 1; start--) {
        const { value, weight: repeated } = indexed(normalized, start)
        const delta = value - mean
        const next = weight + repeated
        squares += delta * delta * (weight * repeated / next)
        mean += delta * (repeated / next)
        weight = next
        const cost = indexed(previous, start) + squares
        if (cost <= indexed(current, end)) {
          current[end] = cost
          split[end] = start
        }
      }
    }
    previous = current
  }
  const cuts: number[] = []
  let end = n
  for (let c = k - 1; c > 0; c--) {
    end = indexed(indexed(splits, c), end)
    cuts.push(indexed(groups, end).value)
  }
  return { cuts: cuts.reverse(), gvf: total === 0 ? 1 : Math.max(0, Math.min(1, 1 - indexed(previous, n) / total)) }
}

function manualBreaks(valid: number[], k: number, breaks: readonly number[] | undefined): number[] {
  if (!breaks || breaks.length !== k + 1) {
    throw new ClassificationError('INVALID_REQUEST', `Supply ${k + 1} manual break boundaries for ${k} classes.`)
  }
  for (const [i, boundary] of breaks.entries()) {
    if (!Number.isFinite(boundary) || boundary <= (breaks[i - 1] ?? -Infinity)) {
      throw new ClassificationError('INVALID_REQUEST', 'Manual break boundaries must be finite and strictly increasing.')
    }
  }
  const min = indexed(breaks, 0), max = indexed(breaks, k)
  if (valid.some(value => value < min || value > max)) {
    throw new ClassificationError('INVALID_REQUEST', 'Manual break boundaries must cover all finite observations outside nodata.')
  }
  return [...breaks]
}

function computedBreaks(valid: number[], method: typeof classificationMethods[number], k: number) {
  if (!valid.length) throw new ClassificationError('NO_NUMERIC_VALUES', 'Supply at least one finite observation outside nodata.')
  const weights = new Map<number, number>()
  for (const value of valid) weights.set(value, (weights.get(value) ?? 0) + 1)
  const groups = [...weights].map(([value, weight]) => ({ value, weight })).sort((a, b) => a.value - b.value)
  const min = indexed(groups, 0).value, max = indexed(groups, groups.length - 1).value
  const count = Math.min(k, groups.length)
  const span = max - min
  const scale = Number.isFinite(span) ? span : Math.max(Math.abs(min), Math.abs(max))
  const normalized = count > 1 && (method === 'jenks' || method === 'stddev')
    ? groups.map(({ value, weight }) => ({ value: Number.isFinite(span) ? (value - min) / scale : value / scale, weight }))
    : groups
  let cuts: number[] = []
  let gvf: number | undefined
  switch (method) {
    case 'equal':
      for (let i = 1; i < count; i++) {
        const t = i / count
        cuts.push(Number.isFinite(span) ? min + t * span : (1 - t) * min + t * max)
      }
      break
    case 'quantile':
      cuts = quantiles(groups, count, valid.length)
      break
    case 'jenks':
      ({ cuts, gvf } = naturalBreaks(groups, normalized, count))
      break
    case 'stddev': {
      if (count === 1) break
      const { mean, squares, weight } = moments(normalized)
      const deviation = Math.sqrt(squares / weight)
      for (let i = 1; i < count; i++) {
        const boundary = mean + (i - count / 2) * deviation
        cuts.push(Number.isFinite(span) ? min + boundary * scale : boundary * scale)
      }
      break
    }
  }
  const discrete = method === 'jenks' || method === 'quantile'
  const internal = [...new Set(cuts.filter(value => value > min && (value < max || (discrete && value === max))))]
  return { breaks: [min, ...internal, max], gvf }
}

/**
 * Classify a numeric series in input order. Missing observations have null assignments.
 * @param values - Observations, including nullable or non-finite values. Manual bounds also support an empty series.
 * @param options - Method, requested class count from 1 to 12 and optional numeric nodata sentinel.
 * Manual mode requires `k + 1` strictly increasing finite `breaks` whose endpoints cover the series.
 * @returns Ordered intervals, counts, frequencies, assignments and Jenks GVF when applicable.
 * Empty manual classes have zero frequency when the series contains no finite observations outside nodata.
 * @throws ClassificationError for invalid options, observations outside manual bounds, missing data for computed breaks or exceeded limits.
 */
export function classifyNumericSeries(values: readonly (number | null | undefined)[],
  options: { method: ClassificationMethod; k: number; nodata?: number; breaks?: readonly number[] }): {
  method: ClassificationMethod
  requestedClasses: number
  actualClasses: number
  observationCount: number
  validCount: number
  missingCount: number
  breaks: number[]
  classes: ThematicClass[]
  assignments: (number | null)[]
  gvf?: number
} {
  const { method, k, nodata } = options
  if (!Number.isInteger(k) || k < 1 || k > classificationLimits.classes) {
    throw new ClassificationError('INVALID_REQUEST', 'Choose a class count from 1 to 12.')
  }
  if (method !== 'manual') {
    if (!classificationMethods.includes(method)) {
      throw new ClassificationError('INVALID_REQUEST', 'Choose equal, quantile, jenks, stddev or manual.')
    }
    if (options.breaks !== undefined) {
      throw new ClassificationError('INVALID_REQUEST', 'Choose manual to supply explicit break boundaries.')
    }
  }
  if (values.length > classificationLimits.observations) {
    throw new ClassificationError('BUDGET_EXCEEDED', 'Submit at most 100000 observations.')
  }
  const eligible = (value: number | null | undefined): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value !== nodata
  const valid = values.filter(eligible)
  const { breaks, gvf } = method === 'manual'
    ? { breaks: manualBreaks(valid, k, options.breaks), gvf: undefined }
    : computedBreaks(valid, method, k)
  const internal = breaks.slice(1, -1)
  const classes: ThematicClass[] = breaks.slice(1).map((upper, i) => ({
    index: i + 1, lower: indexed(breaks, i), upper, upperInclusive: i === internal.length, count: 0, frequency: 0,
  }))
  const assignments = Array.from(values, (value) => {
    if (!eligible(value)) return null
    const index = internal.findIndex(boundary => value < boundary)
    const bin = indexed(classes, index < 0 ? internal.length : index)
    bin.count++
    return bin.index
  })
  if (valid.length) for (const bin of classes) bin.frequency = bin.count / valid.length
  return { method, requestedClasses: k, actualClasses: classes.length, observationCount: values.length,
    validCount: valid.length, missingCount: values.length - valid.length, breaks, classes, assignments,
    ...(gvf === undefined ? {} : { gvf }) }
}
