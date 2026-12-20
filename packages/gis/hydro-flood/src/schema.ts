/** Static connected water-level scenario request and receipt. @module */
import { GisHarnessError } from '@deepseek-ai/dsh-gis-workbench-policy'
import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import type { InferArgs, InferValue } from '@deepseek-ai/dsh-tools'
import type { Config } from './index.ts'
import { evidenceFields, rasterEvidence, workflowContract } from './v8.ts'

const text = { type: 'string', required: true } as const
const number = { type: 'number', required: true } as const
const integer = { type: 'integer', required: true } as const
const yes = { type: 'boolean', const: true, required: true } as const
const item = { type: 'object', additionalProperties: false, required: true } as const
const file = { ...item, properties: { path: text, sha256: text, sizeBytes: integer } } as const
const tiff = { ...file, properties: { ...file.properties, mediaType: { ...text, const: 'image/tiff' } } } as const
const json = { ...file, properties: { ...file.properties, mediaType: { ...text, const: 'application/json' } } } as const

export const floodTool = workflowContract.toolName
export const parameters = {
  model: { ...text, const: 'connected_static_water_level' },
  dem: { ...text, description: 'Workspace-relative single-band metre DEM GeoTIFF.' },
  target_water_level: { ...number, description: 'Static water level in the declared metre vertical reference.' },
  vertical_reference: { ...item, properties: {
    vertical_unit: { ...text, const: 'm' }, vertical_datum: text, horizontal_crs: text, source_ref: text,
  } },
  seed: { ...item, properties: { x: number, y: number, crs: text, source_ref: text } },
  neighbourhood: { ...text, const: 'eight_connected' },
  mask_policy: { ...text, const: 'preserve_dem_valid_mask' },
  output_dir: { ...text, description: 'New ASCII directory name directly under the Session workspace.' },
  resource_profile: { ...text, const: 'deployment_default' },
} as const

const workerSchema = { type: 'object', additionalProperties: false, properties: {
  success: yes, tool: { ...text, const: floodTool }, sessionId: text, callId: text,
  plugin: { ...text, const: 'gis-hydro-flood' }, pluginVersion: { ...text, const: '1.0.0' },
  method: { ...text, const: 'GRASS r.lake 8.4.1' }, model: { ...text, const: 'connected_static_water_level' },
  source: file,
  scenario: { ...item, properties: {
    targetWaterLevel: number, verticalUnit: { ...text, const: 'm' }, verticalDatum: text,
    seedX: number, seedY: number, row: integer, column: integer, snapDistancePixel: { ...number, const: 0 },
    connectivity: { ...text, const: 'eight_connected' },
  } },
  outputs: { ...item, properties: { wetMask: tiff, relativeDepth: tiff, manifest: json, qc: json } },
  grid: { ...item, properties: {
    width: integer, height: integer, crs: text, geotransform: { type: 'array', items: { type: 'number' }, required: true },
    pixelAreaM2: number,
  } },
  summary: { ...item, properties: {
    validCellCount: integer, wettedCellCount: integer, wettedAreaM2: number, maxDepth: number,
    depthUnit: { ...text, const: 'm' },
  } },
  qc: { ...item, properties: {
    status: { ...text, const: 'PASSED' }, readbackPassed: yes, gridUnchanged: yes, wetMaskDomainChecked: yes,
    depthDomainChecked: yes, seedChecked: yes, boundaryTruncated: { type: 'boolean', required: true },
  } },
  limitations: { type: 'array', items: { type: 'string' }, required: true },
  execution: { ...item, properties: { state: { ...text, const: 'completed' } } },
} } as const

/** Public receipt includes measurements bound to the primary depth GeoTIFF. */
export const outputSchema = { ...workerSchema, properties: { ...workerSchema.properties, ...evidenceFields, output: tiff } } as const
export type Request = { tool: typeof floodTool; args: InferArgs<typeof parameters> }
export type Receipt = InferValue<typeof outputSchema>
export interface CallIdentity { sessionId: string; callId: string }

const receiptSchema = valueSchemaSpecToJsonSchema(workerSchema)

/** @param code - Stable refusal code. @param message - Public reason. @returns Native GIS error. */
export function failure(code: string, message: string): Error {
  return new GisHarnessError(`${code}: ${message}`, code)
}

/**
 * Bind the worker's checked grid, invocation and outputs before publication.
 * @param value - Parsed bounded worker response.
 * @param request - Authorized scenario request.
 * @param identity - Native Session and call IDs.
 * @param config - Deployment limits.
 * @returns Checked result with the deterministic depth receipt.
 */
export function parseReceipt(value: unknown, request: Request, identity: CallIdentity, config: Config): Receipt {
  const invalid = (): never => {
    throw failure('CONTRACT', 'Invalid flood scenario receipt; inspect the destination before retrying')
  }
  if (validateJsonSchemaValue(receiptSchema, value, '').length) invalid()
  const receipt = value as InferValue<typeof workerSchema>
  const { args } = request
  const { source, outputs, summary, scenario, grid } = receipt
  const root = args.output_dir
  const matches = (entry: Receipt['source'], path: string, max: number) => entry.path === path
    && /^[a-f0-9]{64}$/u.test(entry.sha256) && Number.isSafeInteger(entry.sizeBytes) && entry.sizeBytes > 0 && entry.sizeBytes <= max
  const bytes = Object.values(outputs).reduce((sum, entry) => sum + entry.sizeBytes, 0)
  const [x, dx, rx, y, ry, dy] = grid.geotransform
  if (grid.geotransform.length !== 6 || x === undefined || dx === undefined || y === undefined || dy === undefined) return invalid()
  if (receipt.sessionId !== identity.sessionId || receipt.callId !== identity.callId
    || !matches(source, args.dem, config.maxFileBytes)
    || !matches(outputs.wetMask, `${root}/wet-mask.tif`, config.maxOutputBytes)
    || !matches(outputs.relativeDepth, `${root}/depth.tif`, config.maxOutputBytes)
    || !matches(outputs.manifest, `${root}/manifest.json`, config.maxOutputBytes)
    || !matches(outputs.qc, `${root}/qc.json`, config.maxOutputBytes) || bytes > config.maxOutputBytes
    || grid.width < 3 || grid.height < 3 || grid.width * grid.height > config.maxCells
    || !/^EPSG:[1-9][0-9]{0,6}$/u.test(grid.crs) || grid.crs !== args.vertical_reference.horizontal_crs || grid.crs !== args.seed.crs
    || !(dx > 0) || dy !== -dx || rx !== 0 || ry !== 0 || grid.pixelAreaM2 !== dx * dx
    || !(grid.pixelAreaM2 > 0) || !Number.isFinite(x + dx * grid.width) || !Number.isFinite(y + dy * grid.height)
    || scenario.row < 0 || scenario.row >= grid.height || scenario.column < 0 || scenario.column >= grid.width
    || scenario.targetWaterLevel !== args.target_water_level || scenario.verticalDatum !== args.vertical_reference.vertical_datum
    || scenario.seedX !== args.seed.x || scenario.seedY !== args.seed.y
    || Math.abs((scenario.seedX - x) / dx - 0.5 - scenario.column) > 1e-9
    || Math.abs((y - scenario.seedY) / dx - 0.5 - scenario.row) > 1e-9
    || summary.validCellCount > grid.width * grid.height || summary.wettedCellCount > summary.validCellCount
    || summary.wettedCellCount < 1 || summary.wettedAreaM2 !== summary.wettedCellCount * grid.pixelAreaM2
    || summary.maxDepth <= 0) invalid()
  return { ...receipt, output: outputs.relativeDepth, ...rasterEvidence(outputs.relativeDepth.sha256, [
    ['floodedCells', summary.wettedCellCount, 'cells', 'Eight-connected wet cells below the water level', 'summary.wettedCellCount'],
    ['wettedAreaM2', summary.wettedAreaM2, 'm2', 'Wet cells multiplied by projected pixel area', 'summary.wettedAreaM2'],
    ['maxDepth', summary.maxDepth, 'm', 'Maximum stored relative depth', 'summary.maxDepth'],
    ['boundaryTruncated', receipt.qc.boundaryTruncated, '1', 'Wet cells touch a grid edge or NoData', 'qc.boundaryTruncated'],
  ]) }
}
