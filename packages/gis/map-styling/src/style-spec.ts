/** Declarative list of independent vector and raster renderers. */
import { classificationMethods, classifyNumericSeries } from '@deepseek-ai/dsh-gis-map-statistics'
import type { InferValue, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { CartographyError, integer, number, object, text } from './cartography.ts'

const geometry = { ...text, enum: ['point', 'line', 'polygon'] } as const
const field = { ...text, description: 'Literal source attribute name.' } as const
const symbol = object({
  color: { ...text, description: 'Color in #RRGGBB form.' },
  stroke: { type: 'string', description: 'Optional outline in #RRGGBB form.' },
  size: { type: 'number', description: 'Point diameter or line width in millimetres.' },
  svg: { type: 'string', description: 'Point SVG selector, optionally qualified as pack-id:symbol.' },
})
const symbolField = { ...symbol, required: true } as const
const scalar = { oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }], required: true } as const
const category = object({ value: scalar, label: text, symbol: symbolField })
const predicate = object({ field, operator: { ...text, enum: ['eq', 'ne', 'lt', 'lte', 'gt', 'gte'] }, value: scalar })
const rule = object({ label: text, filter: { ...predicate, required: true }, symbol: symbolField })
const entry = object({ value: number, label: text, color: text })
const observations = { type: 'array', items: { oneOf: [{ type: 'number' }, { type: 'null' }] },
  description: 'Observations from the classification field. Null observations are omitted.' } as const
const graduated = {
  field, k: integer, nodata: { type: 'number' },
  symbols: { type: 'array', items: symbol, required: true, description: 'One symbol for each requested class.' },
  noDataLabel: { type: 'string', description: 'Legend label for null attributes. Defaults to No data when noDataColor is supplied.' },
  noDataColor: { type: 'string', description: 'Null attribute color in #RRGGBB form. Defaults to #d9d9d9 when noDataLabel is supplied.' },
} as const

function vector<const K extends string, const P extends ParameterSchemaSpec>(kind: K, properties: P) {
  return object({ id: text, kind: { ...text, const: kind }, geometry, ...properties })
}
function raster<const K extends string, const P extends ParameterSchemaSpec>(kind: K, properties: P) {
  return object({ id: text, kind: { ...text, const: kind }, ...properties })
}

/** Tool schema for one vector or raster layer. */
export const layerStyleSchema = { oneOf: [
  vector('single', { symbol: symbolField }),
  vector('categorized', { field, categories: { type: 'array', items: category, required: true } }),
  vector('graduated', {
    ...graduated, method: { ...text, enum: classificationMethods }, values: { ...observations, required: true },
  }),
  vector('graduated', {
    ...graduated, method: { ...text, const: 'manual' }, values: observations,
    breaks: { type: 'array', items: { type: 'number' }, required: true,
      description: 'k + 1 finite, strictly increasing boundaries including the lower and upper bounds.' },
  }),
  vector('rules', { rules: { type: 'array', items: rule, required: true } }),
  raster('pseudocolor', {
    band: integer, mode: { ...text, enum: ['linear', 'discrete', 'exact'] },
    stops: { type: 'array', items: entry, required: true },
  }),
  raster('hillshade', { band: integer, azimuth: number, altitude: number, zFactor: number }),
  raster('rgb', { red: integer, green: integer, blue: integer }),
] } as const

/** Model and composition input for one layer. */
export type LayerStyle = InferValue<typeof layerStyleSchema>
type Symbol = InferValue<typeof symbol>
type QVector = Extract<LayerStyle, { geometry: string }>
type Graduated = Extract<QVector, { kind: 'graduated' }>
type Compiled = Exclude<LayerStyle, Graduated> | (Omit<Graduated, 'values' | 'nodata' | 'symbols' | 'k'> & {
  classes: { lower: number; upper: number; upperInclusive: boolean; label: string; count: number; symbol: Symbol }[]
  nodata?: number
})

function requireStyle(value: unknown, diagnostic: string): asserts value {
  if (!value) throw new CartographyError('INVALID_STYLE', diagnostic)
}

function literal(value: string, max = 128) {
  return value.trim().length > 0 && value.length <= max && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value)
}

function validColor(color: string) {
  return /^#[a-f0-9]{6}$/iu.test(color)
}

function band(value: number) {
  return Number.isSafeInteger(value) && value >= 1 && value <= 65535
}

function bounded(value: number, min: number, max: number) {
  return Number.isFinite(value) && value >= min && value <= max
}

/** Validate layer renderers and collect their distinct SVG dependencies.
 * @param layers - Typed layer styles in display order.
 * @returns Normalized renderer specs and the SVG selectors that must be frozen before export.
 * Compiled graduated specs carry both no-data fields when either one is supplied.
 */
export function compileStyle(layers: readonly LayerStyle[]): { layers: Compiled[]; selectors: string[] } {
  requireStyle(layers.length >= 1 && layers.length <= 32, 'Supply 1 to 32 layers.')
  requireStyle(new Set(layers.map(layer => layer.id.toLowerCase())).size === layers.length, 'Use distinct layer IDs.')
  const selectors = new Set<string>()
  const compiled: Compiled[] = layers.map((layer) => {
    requireStyle(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(layer.id), 'Use an ASCII layer ID of up to 64 characters.')
    const check = (value: Symbol) => {
      requireStyle(validColor(value.color) && (value.stroke === undefined || validColor(value.stroke))
        && (value.size === undefined || bounded(value.size, 0.1, 30)), 'Use #RRGGBB colors and a size from 0.1 to 30 mm.')
      if (value.svg !== undefined) {
        requireStyle('geometry' in layer && layer.geometry === 'point'
          && /^(?:(?:@builtin|[a-z0-9][a-z0-9_-]{0,63}):)?[\w.-]+(?:\/[\w.-]+)*$/u.test(value.svg)
          && value.svg.length <= 305, 'Choose a valid static SVG selector for a point symbol.')
        selectors.add(value.svg)
      }
    }
    switch (layer.kind) {
      case 'single':
        check(layer.symbol)
        break
      case 'categorized':
        requireStyle(literal(layer.field) && bounded(layer.categories.length, 1, 64)
          && new Set(layer.categories.map(row => JSON.stringify(row.value))).size === layer.categories.length
          && layer.categories.every(row => typeof row.value === typeof layer.categories[0]?.value),
        'Use 1 to 64 unique category values of one type and a literal attribute.')
        for (const row of layer.categories) {
          requireStyle(literal(row.label) && (typeof row.value !== 'string' || literal(row.value)), 'Use printable categories and labels.')
          check(row.symbol)
        }
        break
      case 'graduated': {
        requireStyle(literal(layer.field) && layer.symbols.length === layer.k, 'Supply a literal field and one symbol per requested class.')
        requireStyle(layer.method === 'manual' || layer.values !== undefined, 'Supply observations for computed graduated breaks.')
        const { noDataLabel, noDataColor } = layer
        requireStyle(noDataLabel === undefined || literal(noDataLabel), 'Use a printable noDataLabel of up to 128 characters.')
        requireStyle(noDataColor === undefined || validColor(noDataColor), 'Use a #RRGGBB noDataColor.')
        layer.symbols.forEach(check)
        const result = classifyNumericSeries(layer.values ?? [], layer)
        const classes = result.classes.map(({ lower, upper, upperInclusive, count }, i) => {
          const symbol = layer.symbols[i]
          requireStyle(symbol, 'The palette is missing a class symbol.')
          return { lower, upper, upperInclusive, count, label: `[${lower}, ${upper}${upperInclusive ? ']' : ')'}`, symbol }
        })
        return { id: layer.id, kind: layer.kind, geometry: layer.geometry, field: layer.field,
          method: layer.method, classes, ...(layer.nodata !== undefined && { nodata: layer.nodata }),
          ...(noDataLabel !== undefined || noDataColor !== undefined
            ? { noDataLabel: noDataLabel ?? 'No data', noDataColor: noDataColor ?? '#d9d9d9' } : {}) }
      }
      case 'rules':
        requireStyle(bounded(layer.rules.length, 1, 64), 'Supply 1 to 64 symbol rules.')
        for (const row of layer.rules) {
          requireStyle(literal(row.label) && literal(row.filter.field)
            && (typeof row.filter.value !== 'string' || literal(row.filter.value)), 'Use printable literal filters and labels.')
          check(row.symbol)
        }
        break
      case 'pseudocolor':
        requireStyle(band(layer.band) && bounded(layer.stops.length, 2, 64)
          && layer.stops.every((stop, i) => validColor(stop.color) && literal(stop.label) && Number.isFinite(stop.value)
            && stop.value > (layer.stops[i - 1]?.value ?? -Infinity)), 'Use one band and 2 to 64 increasing finite color stops.')
        break
      case 'hillshade':
        requireStyle(band(layer.band) && bounded(layer.azimuth, 0, 360) && bounded(layer.altitude, 0, 90)
          && bounded(layer.zFactor, 0.001, 1000), 'Set a valid hillshade band, azimuth, altitude and Z factor.')
        break
      case 'rgb':
        requireStyle([layer.red, layer.green, layer.blue].every(band), 'Use positive RGB band numbers.')
        break
    }
    return layer
  })
  requireStyle(selectors.size <= 64, 'Use at most 64 distinct SVG symbols.')
  return { layers: compiled, selectors: [...selectors].sort() }
}
