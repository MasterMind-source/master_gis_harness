/** Native terrain request and verified worker receipt. @module */
import { GisHarnessError } from '@deepseek-ai/dsh-gis-workbench-policy'
import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import type { InferArgs, InferValue } from '@deepseek-ai/dsh-tools'
import { evidenceFields, rasterEvidence, workflowContract } from './v8.ts'
import type { Config } from './index.ts'

const text = { type: 'string', required: true } as const
const integer = { type: 'integer', required: true } as const
const number = { type: 'number', required: true } as const
const yes = { type: 'boolean', const: true, required: true } as const
const item = { type: 'object', additionalProperties: false, required: true } as const
const file = { path: text, sha256: text, sizeBytes: integer } as const
const operation = { ...text, enum: ['slope', 'aspect'] } as const

export const terrainTool = workflowContract.toolName
export const parameters = {
  dem: { ...text, description: 'Workspace-relative single-band DEM GeoTIFF in a north-up, square-pixel projected metre CRS.' },
  operation,
  output: { ...text, description: 'New workspace-relative .tif or .tiff path.' },
  horizontal_crs: { type: 'string', description: 'Optional EPSG CRS assertion, checked against the DEM.' },
  vertical_datum: { type: 'string', description: 'Optional elevation datum assertion, checked against embedded datum metadata when present.' },
  vertical_unit_to_metre: { ...number, const: 1, description: 'Declare elevations stored in metres. Use 1.' },
} as const
const workerSchema = { type: 'object', additionalProperties: false, properties: {
  success: yes, tool: { ...text, const: terrainTool }, sessionId: text, callId: text, operation,
  plugin: { ...text, const: 'gis-terrain-derivatives' }, pluginVersion: { ...text, const: '1.1.0' },
  backend: { ...item, properties: { name: { ...text, const: 'GDAL' }, gdalVersion: text, algorithm: { ...text, const: 'Horn' } } },
  source: { ...item, properties: file },
  output: { ...item, properties: { ...file, mediaType: { ...text, const: 'image/tiff' } } },
  grid: { ...item, properties: {
    width: integer, height: integer, crs: text, pixelSizeMetre: number,
    geotransform: { type: 'array', items: { type: 'number' }, required: true },
  } },
  units: { ...item, properties: {
    verticalUnitToMetre: { ...number, const: 1 },
    verticalDatum: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    slope: { oneOf: [{ type: 'string', const: 'degree' }, { type: 'null' }], required: true },
    aspect: { oneOf: [{ type: 'string', const: 'clockwise_from_grid_north_downslope' }, { type: 'null' }], required: true },
  } },
  domain: { ...item, properties: {
    edgePolicy: { ...text, const: 'strict_3x3_nodata' }, nodata: { ...number, const: -9999 },
    validCells: integer, nodataCells: integer,
    minimumDegrees: { oneOf: [{ type: 'number' }, { type: 'null' }], required: true },
    maximumDegrees: { oneOf: [{ type: 'number' }, { type: 'null' }], required: true },
  } },
  qc: { ...item, properties: { status: { ...text, const: 'PASSED' }, readbackPassed: yes, gridUnchanged: yes, rangeChecked: yes } },
  execution: { ...item, properties: { state: { ...text, const: 'completed' } } },
} } as const
/** Public receipt includes evidence computed after checking staged raster readback. */
export const outputSchema = { ...workerSchema, properties: { ...workerSchema.properties, ...evidenceFields } } as const
export type Request = { tool: typeof terrainTool; args: InferArgs<typeof parameters> }
export type Receipt = InferValue<typeof outputSchema>
export interface CallIdentity { sessionId: string; callId: string }

const receiptSchema = valueSchemaSpecToJsonSchema(workerSchema)

/** @param code - stable error code. @param message - public diagnostic. @returns Native error. */
export function failure(code: string, message: string): Error {
  return new GisHarnessError(`${code}: ${message}`, code)
}

/** Verify the worker returned the expected request, identity, grid and file digests. */
export function parseReceipt(value: unknown, request: Request, identity: CallIdentity, config: Config): Receipt {
  const invalid = (): never => {
    throw failure('CONTRACT', 'Invalid terrain receipt; inspect the destination before retrying')
  }
  if (validateJsonSchemaValue(receiptSchema, value, '').length) invalid()
  const receipt = value as InferValue<typeof workerSchema>
  const matches = (entry: Receipt['source'], path: string, bytes: number) => entry.path === path
    && /^[a-f0-9]{64}$/.test(entry.sha256) && Number.isSafeInteger(entry.sizeBytes) && entry.sizeBytes > 0 && entry.sizeBytes <= bytes
  const { grid, domain, units } = receipt
  const [x, dx, rx, y, ry, dy] = grid.geotransform
  if (grid.geotransform.length !== 6 || x === undefined || dx === undefined || y === undefined || dy === undefined) return invalid()
  if (receipt.sessionId !== identity.sessionId || receipt.callId !== identity.callId
    || receipt.operation !== request.args.operation || receipt.backend.gdalVersion !== config.gdalVersion
    || !matches(receipt.source, request.args.dem, config.maxFileBytes)
    || !matches(receipt.output, request.args.output, config.maxOutputBytes)
    || grid.width < 3 || grid.height < 3 || grid.width * grid.height > config.maxCells || !/^EPSG:[1-9][0-9]*$/.test(grid.crs)
    || !(grid.pixelSizeMetre > 0)
    || dx !== grid.pixelSizeMetre || dy !== -grid.pixelSizeMetre || rx !== 0 || ry !== 0
    || !Number.isFinite(x + grid.width * dx) || !Number.isFinite(y + grid.height * dy)
    || !(x + grid.width * dx > x) || !(y + grid.height * dy < y)
    || (request.args.horizontal_crs !== undefined && grid.crs !== request.args.horizontal_crs)
    || (request.args.vertical_datum !== undefined && units.verticalDatum !== request.args.vertical_datum)
    || (domain.validCells === 0 ? domain.minimumDegrees !== null || domain.maximumDegrees !== null :
      domain.minimumDegrees === null || domain.maximumDegrees === null || domain.minimumDegrees < 0
      || domain.maximumDegrees < domain.minimumDegrees || domain.maximumDegrees > (receipt.operation === 'slope' ? 90 : 360))
    || domain.validCells < 0 || domain.nodataCells < 0 || domain.validCells + domain.nodataCells !== grid.width * grid.height
    || (receipt.operation === 'slope' ? units.slope !== 'degree' || units.aspect !== null
      : units.slope !== null || units.aspect !== 'clockwise_from_grid_north_downslope')) invalid()
  const angles: [string, number, string, string, string][] = []
  if (domain.minimumDegrees !== null && domain.maximumDegrees !== null) {
    angles.push(['minimumDegrees', domain.minimumDegrees, 'degree', 'Minimum stored angle', 'domain.minimumDegrees'],
      ['maximumDegrees', domain.maximumDegrees, 'degree', 'Maximum stored angle', 'domain.maximumDegrees'])
  }
  return { ...receipt, ...rasterEvidence(receipt.output.sha256, [
    ['validCells', domain.validCells, 'cells', 'Cells with checked Horn derivatives', 'domain.validCells'],
    ['nodataCells', domain.nodataCells, 'cells', 'Cells without an output angle', 'domain.nodataCells'],
    ...angles,
  ]) }
}
