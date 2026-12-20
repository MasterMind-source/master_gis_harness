/** Normalize a bounded JSON or CSV snapshot to the inline chart data model. */
import { chartData, maxSamples, type ChartSource } from './chart-contract.ts'

/** Maximum original artifact size. */
export const chartSourceBytes = 8 * 2 ** 20

/** A readable artifact failed parsing, selection, field mapping or chart validation. */
export class ChartSourceError extends Error {
  readonly code = 'INVALID_CHART_SOURCE'

  /** @param message - Correction for the selected artifact or field mapping. @param options - Optional parsing cause. */
  constructor(message: string, options?: ErrorOptions) {
    super('INVALID_CHART_SOURCE: ' + message, options)
  }
}

type RecordRow = Record<string, unknown>
type ChartType = ChartSource['type']
const objectFields = {
  density_scatter: ['x', 'y'],
  time_series: ['series', 'breakpoints'],
  box_plot: ['groups', 'jitter', 'showMean'],
  error_distribution: ['residuals'],
  feature_importance: ['features', 'method', 'top_k', 'signed'],
  pdp: ['grid_values', 'average', 'std', 'ice_curves', 'rug_values'],
} as const satisfies Record<ChartType, readonly string[]>
const rowFields = {
  density_scatter: ['x', 'y'],
  time_series: ['series', 'date', 'value', 'lower', 'upper', 'climatology'],
  box_plot: ['group', 'value'],
  error_distribution: ['residual'],
  feature_importance: ['name', 'importance', 'std', 'ci_low', 'ci_high'],
  pdp: ['grid_values', 'average', 'std', 'rug_values'],
} as const satisfies Record<ChartType, readonly string[]>

function isRecord(value: unknown): value is RecordRow {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function own(row: RecordRow, key: string) {
  return Object.hasOwn(row, key) ? row[key] : undefined
}

function select(value: unknown, path: ChartSource['selector']) {
  for (const key of path ?? []) {
    value = typeof key === 'number'
      ? (Array.isArray(value) ? value[key] : undefined)
      : (isRecord(value) ? own(value, key) : undefined)
    if (value === undefined) throw new ChartSourceError('Select an existing JSON object or table.')
  }
  return value
}

function csvRows(text: string, columns: readonly string[], aliases: ChartSource['fields']) {
  const required = new Set(columns.map(key => aliases?.[key] ?? key))
  const token = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n|[\r\n]|$)/guy
  let header: string[] | undefined
  const records: RecordRow[] = []
  let cells: string[] = []
  for (;;) {
    const match = token.exec(text)
    if (!match) throw new ChartSourceError('Use a comma-separated CSV with valid quoted fields.')
    const [, quoted, raw, delimiter] = match
    cells.push(quoted?.replaceAll('""', '"') ?? raw ?? '')
    if (cells.length > (header?.length ?? 256)) throw new ChartSourceError('Use a CSV with at most 256 columns and consistent rows.')
    if (delimiter === ',') continue
    if (header === undefined) {
      if (cells.some(key => !key.trim()) || new Set(cells).size !== cells.length) {
        throw new ChartSourceError('Use a CSV with distinct, nonempty headers.')
      }
      header = cells
    } else {
      if (cells.length !== header.length) throw new ChartSourceError('Match each CSV row to its header.')
      records.push(Object.fromEntries(header.flatMap((key, i) => required.has(key) ? [[key, cells[i]]] : [])))
      if (records.length > maxSamples) throw new ChartSourceError(`Select at most ${maxSamples} rows.`)
    }
    if (delimiter === '' || token.lastIndex === text.length) return records
    cells = []
  }
}

function group(rows: readonly RecordRow[], name: (row: RecordRow) => unknown) {
  const groups = new Map<unknown, RecordRow[]>()
  for (const row of rows) {
    const key = name(row)
    const existing = groups.get(key)
    if (existing) existing.push(row)
    else groups.set(key, [row])
  }
  return [...groups]
}

function tableData(rows: readonly RecordRow[], source: ChartSource, csv: boolean): RecordRow {
  const read = (row: RecordRow, key: string) => own(row, source.fields?.[key] ?? key)
  const number = (row: RecordRow, key: string) => {
    const value = read(row, key)
    if (!csv || typeof value !== 'string') return value
    const text = value.trim()
    return !text ? undefined : /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u.test(text) ? Number(text) : value
  }
  const optional = (row: RecordRow, keys: readonly string[]) => Object.fromEntries(keys.flatMap((key) => {
    const value = number(row, key)
    return value === undefined ? [] : [[key, value]]
  }))
  const column = (key: string) => rows.map(row => number(row, key))
  switch (source.type) {
    case 'density_scatter': return { x: column('x'), y: column('y') }
    case 'error_distribution': return { residuals: column('residual') }
    case 'box_plot':
      return { groups: group(rows, row => read(row, 'group')).map(([name, records]) =>
        ({ name, values: records.map(row => number(row, 'value')) })) }
    case 'time_series':
      return { series: group(rows, row => read(row, 'series') ?? 'Observations').map(([name, records]) => ({
        name, ...(source.options?.trend !== undefined && { trend: source.options.trend }),
        points: records.map((row) => {
          const band = optional(row, ['lower', 'upper'])
          return { date: read(row, 'date'), value: number(row, 'value') ?? null,
            ...(Object.keys(band).length > 0 && { band }), ...optional(row, ['climatology']) }
        }),
      })) }
    case 'feature_importance': return { features: rows.map(row => ({
      name: read(row, 'name'), importance: number(row, 'importance'), ...optional(row, ['std', 'ci_low', 'ci_high']),
    })) }
    case 'pdp': {
      const std = column('std')
      const rugValues = column('rug_values').filter(value => value !== undefined)
      return { grid_values: column('grid_values'), average: column('average'),
        ...(std.some(value => value !== undefined) && { std }), ...(rugValues.length && { rug_values: rugValues }) }
    }
  }
}

/**
 * Read a chart-shaped JSON object or project JSON/CSV rows into chart data.
 * @param bytes - Confined artifact snapshot with its original digest already verified.
 * @param source - Chart type, artifact selector and field aliases.
 * @returns The same validated chart data accepted by the inline API.
 * @throws {ChartSourceError} The selected data cannot be rendered as the requested chart.
 */
export function sourceChart(bytes: Uint8Array, source: ChartSource) {
  const csv = source.path.toLowerCase().endsWith('.csv')
  let value: unknown
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    value = csv ? csvRows(text, rowFields[source.type], source.fields) : JSON.parse(text)
  } catch (error) {
    if (error instanceof ChartSourceError) throw error
    throw new ChartSourceError('Use valid UTF-8 JSON or CSV.', { cause: error })
  }
  const selected = select(value, source.selector)
  const table = Array.isArray(selected)
  const columns: readonly string[] = table ? rowFields[source.type] : objectFields[source.type]
  for (const [key, alias] of Object.entries(source.fields ?? {})) {
    if (!columns.includes(key)) throw new ChartSourceError(`Use chart fields available for ${source.type}.`)
    const records = table ? selected : [selected]
    if (!records.some(record => isRecord(record) && Object.hasOwn(record, alias))) {
      throw new ChartSourceError('Map fields to existing source keys or CSV headers.')
    }
  }

  const { trend, ...options } = source.options ?? {}
  if (trend !== undefined && (!table || source.type !== 'time_series')) {
    throw new ChartSourceError('Apply the trend option to time-series rows, or set trend on each JSON series.')
  }
  let data: RecordRow
  if (table) {
    if (!selected.length || selected.length > maxSamples || !selected.every(isRecord)) {
      throw new ChartSourceError(`Select a nonempty table of at most ${maxSamples} object rows.`)
    }
    data = tableData(selected, source, csv)
  } else if (isRecord(selected) && (own(selected, 'type') === undefined || own(selected, 'type') === source.type)) {
    data = Object.fromEntries(columns.flatMap((key) => {
      const value = own(selected, source.fields?.[key] ?? key)
      return value === undefined ? [] : [[key, value]]
    }))
  } else {
    throw new ChartSourceError('Select a chart object of the requested type or a table of observations.')
  }
  const parsed = chartData.safeParse({ type: source.type, ...data, ...options })
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const field = issue?.path.join('.') || source.type
    throw new ChartSourceError(`Check the selected observations and mapping for ${field}. ${issue?.message ?? ''}`.trim())
  }
  return parsed.data
}
