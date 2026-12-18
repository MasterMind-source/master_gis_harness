/** Checked measurements for single-file GIS publications. */
import { z } from 'zod'

const positive = z.int().positive()
const count = z.int().nonnegative()
const finite = z.number()
const size = finite.positive()
const threshold = finite.nonnegative()
const flag = z.boolean()
const schemas = {
  ingest: z.strictObject({ featureCount: positive, crsEpsg: positive, duplicatesRemoved: count }),
  atlas: z.strictObject({ sheets: positive, periods: z.literal(2), featureCount: positive, offline: z.literal(true) }),
  mcda: z.strictObject({ validCells: positive, criteria: z.int().min(2), minScore: finite.min(0).max(1),
    maxScore: finite.min(0).max(1), meanScore: finite.min(0).max(1) }),
  inundation: z.strictObject({ basinCells: positive, floodedCells: count, pixelAreaM2: size,
    waterLevelM: finite, maxDepthM: threshold, selectedBasinTruncated: flag }),
  transition: z.strictObject({ validCells: positive, pixelAreaM2: size, threshold: finite.min(-1).max(1),
    lowLow: count, lowHigh: count, highLow: count, highHigh: count }),
  residual: z.strictObject({ observations: positive, rSquared: finite.max(1), rmse: threshold, moranI: finite,
    breuschPaganLM: threshold, hc3SE: z.array(threshold).min(2).max(33) }),
  closure: z.strictObject({ legs: z.int().min(3), linearM: threshold, angularArcsec: finite,
    elevationM: finite, linearToleranceM: threshold, angularToleranceArcsec: threshold, elevationToleranceM: threshold }),
  archive: z.strictObject({ sourceBytes: positive, archiveBytes: positive }),
}
type Measurement = [string, number | boolean, string, string, string]
const definitions: Record<string, [string, string]> = {
  featureCount: ['features', 'Features reopened in the output'],
  crsEpsg: ['EPSG', 'Output coordinate reference system'],
  duplicatesRemoved: ['rows', 'Duplicate trimmed rows removed'],
  sheets: ['pages', 'Printable atlas sheets'],
  periods: ['epochs', 'Side-by-side periods'],
  offline: ['boolean', 'Map requires no network resources'],
  validCells: ['cells', 'Jointly valid pixels'],
  criteria: ['layers', 'Weighted criteria'],
  minScore: ['ratio', 'Minimum suitability'],
  maxScore: ['ratio', 'Maximum suitability'],
  meanScore: ['ratio', 'Mean suitability'],
  basinCells: ['cells', 'Upstream D8 catchment'],
  floodedCells: ['cells', 'Positive depth connected to the outlet'],
  waterLevelM: ['m', 'Static water elevation'],
  maxDepthM: ['m', 'Maximum inundation depth'],
  selectedBasinTruncated: ['boolean', 'Basin touches raster or missing-data boundary'],
  pixelAreaM2: ['m²', 'Projected area per pixel'],
  threshold: ['NDVI', 'High class lower bound'],
  observations: ['rows', 'OLS observations'],
  rSquared: ['ratio', 'OLS coefficient of determination'],
  rmse: ['response units', 'Root mean squared residual'],
  moranI: ['index', 'Residual Moran I with row-standardized nearest neighbours'],
  breuschPaganLM: ['statistic', 'Studentized Breusch-Pagan LM'],
  legs: ['segments', 'Closed traverse observations'],
  linearM: ['m', 'Horizontal misclosure magnitude'],
  angularArcsec: ['arcsec', 'Interior angle sum minus theoretical sum'],
  elevationM: ['m', 'Signed height misclosure'],
  linearToleranceM: ['m', 'Horizontal tolerance'],
  angularToleranceArcsec: ['arcsec', 'Angular tolerance'],
  elevationToleranceM: ['m', 'Height tolerance'],
  sourceBytes: ['bytes', 'Verified delivery inputs'],
  archiveBytes: ['bytes', 'Reopened ZIP size'],
}

/**
 * Validate worker measurements and derive totals and tolerance decisions.
 * @param operation - Audited operation name.
 * @param raw - Measurements from a read-only reopen.
 * @returns Ordered facts and their hashed inputs, absent on inconsistent values.
 */
export function measurements(operation: string, raw: unknown) {
  if (!Object.hasOwn(schemas, operation)) return
  const result = schemas[operation as keyof typeof schemas].safeParse(raw)
  if (!result.success) return
  const data = result.data
  const values: Measurement[] = []
  for (const [key, value] of Object.entries(data)) {
    const def = definitions[key]
    if (def && !Array.isArray(value)) values.push([key, value, ...def, 'readback.' + key])
  }
  if ('minScore' in data && (data.minScore > data.meanScore || data.meanScore > data.maxScore)) return
  if ('floodedCells' in data) {
    if (data.floodedCells > data.basinCells || (data.maxDepthM === 0) !== (data.floodedCells === 0)) return
    values.push(['floodedAreaM2', data.floodedCells * data.pixelAreaM2, 'm²', 'Inundated area', 'readback.floodedCells * readback.pixelAreaM2'])
  }
  if ('lowLow' in data) {
    const { lowLow, lowHigh, highLow, highHigh, validCells, pixelAreaM2 } = data
    if (lowLow + lowHigh + highLow + highHigh !== validCells) return
    const matrix = { lowLow, lowHigh, highLow, highHigh, rowLow: lowLow + lowHigh, rowHigh: highLow + highHigh,
      columnLow: lowLow + highLow, columnHigh: lowHigh + highHigh, total: validCells }
    for (const [name, cells] of Object.entries(matrix)) {
      const source = 'readback.lowLow,lowHigh,highLow,highHigh,pixelAreaM2'
      const area = cells * pixelAreaM2
      values.push([name + 'M2', area, 'm²', 'NDVI transition ' + name, source],
        [name + 'Ha', area / 10000, 'ha', 'NDVI transition ' + name, source])
    }
  }
  if ('hc3SE' in data) {
    if (data.hc3SE.length >= data.observations) return
    data.hc3SE.forEach((value, i) => values.push(['hc3SE' + String(i), value, 'coefficient units',
      i ? 'HC3 standard error for predictor ' + String(i) : 'HC3 intercept standard error', 'readback.hc3SE[' + String(i) + ']']))
  }
  if ('legs' in data) {
    for (const [name, field, limit] of [['linear', 'linearM', 'linearToleranceM'], ['angular', 'angularArcsec', 'angularToleranceArcsec'],
      ['elevation', 'elevationM', 'elevationToleranceM']] as const) {
      values.push([name + 'Pass', Math.abs(data[field]) <= data[limit], 'boolean', name + ' misclosure within tolerance',
        'abs(readback.' + field + ') <= readback.' + limit])
    }
  }
  if (values.some(([, value]) => typeof value === 'number' && !Number.isFinite(value))) return
  return { data, values }
}
