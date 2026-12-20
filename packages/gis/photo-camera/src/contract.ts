/** Validate ExifTool observations before issuing a Session-bound evidence card. @module */
import { createHash } from 'node:crypto'
import { type InferArgs, type InferValue, type ParameterPropertySpec, type ValueSchemaSpec,
  validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'

/** Registered ExifTool inspection. */
export const tool = 'photo.camera.inspect'

/** JPEGs and their local inspection result carry no verified CRS. */
export const workflowContract = {
  toolName: tool, contractVersion: '1',
  inputs: [{ name: 'images', dataType: 'jpeg-observation[]', crsPolicy: 'not_spatial', unitPolicy: 'pixel', required: true }],
  outputs: [{ name: 'result', dataType: 'camera-inspection', crsPolicy: 'not_spatial', unitPolicy: 'unitless' }],
  sideEffects: 'read_only', authScope: 'workspace', resourceClass: 'photogrammetry', idempotent: true,
} as const

const text = { type: 'string', required: true } as const
const integer = { type: 'integer', required: true } as const
const none = { type: 'null', required: true } as const
const optionalText = { oneOf: [{ type: 'string' }, { type: 'null' }], required: true } as const
const optionalNumber = { oneOf: [{ type: 'number' }, { type: 'null' }], required: true } as const
const list = { type: 'array', required: true, items: { type: 'string' } } as const

/** JPEG inspection accepts observations without calibration or control references. */
export const parameters = {
  images: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
    path: { ...text, description: 'Session-relative JPEG file' }, imageId: text,
  } } },
  cameraModelRef: { ...none, description: 'Use null for EXIF inspection without a calibrated camera model.' },
  controlDatasetRef: { ...none, description: 'Use null for EXIF inspection without control points.' },
  detail: { type: 'string', enum: ['full', 'intake'], description: 'Defaults to full. Intake returns camera, dimensions, GPS observations and source hashes.' },
  limits: { type: 'object', required: true, additionalProperties: false, properties: {
    maxBytes: { ...integer, description: 'Total JPEG input byte limit, at most 16 MiB' },
    timeoutMs: { ...integer, description: 'Deadline in milliseconds, at most 30 seconds' },
  } },
} as const

const object = <const P extends Record<string, ParameterPropertySpec>>(properties: P) =>
  ({ type: 'object', additionalProperties: false, properties }) as const
const required = <const S extends ValueSchemaSpec>(spec: S) => ({ ...spec, required: true }) as const

const dimensions = { width_px: integer, height_px: integer }
const image = { image_id: text, source: required(object({ path: text, sha256: text, bytes: integer })) }
const gps = required(object({ latitude: optionalNumber, longitude: optionalNumber, latitude_ref: optionalText,
  longitude_ref: optionalText, altitude: optionalNumber, altitude_ref: optionalNumber,
  map_datum: optionalText, date: optionalText, time: optionalText }))
const fullImage = object({ ...image,
  metadata: required(object({ ...dimensions, make: optionalText, model: optionalText, lens_model: optionalText,
    capture_time_raw: optionalText, capture_time_basis: { ...text, const: 'unknown' },
    focal_length_mm: optionalNumber, gps_raw: gps })),
  camera_model: required(object({ model_id: none, parameters: none, source_ref: none, completeness: { ...text, const: 'unknown' } })),
  qc: required(object({ structural: { ...text, const: 'PASS' }, scientific: { ...text, const: 'UNVERIFIED' },
    missing: list, limitations: list })),
})
const intakeImage = object({ ...image, ...dimensions, make: optionalText, model: optionalText,
  gps_latitude: optionalNumber, gps_longitude: optionalNumber, gps_map_datum: optionalText })
const base = {
  status: { ...text, const: 'SUCCEEDED' },
  backend: required(object({ name: { ...text, const: 'ExifTool' }, version: text, sha256: text })),
  receipt: required(object({ tool: { ...text, const: tool }, pluginVersion: { ...text, const: '0.2.0' }, session_id: text, call_id: text })),
} as const
const full = { ...base, camera_model_ref: none, control_dataset_ref: none,
  images: { type: 'array', required: true, items: fullImage } } as const
const intake = { ...base, detail: { ...text, const: 'intake' },
  gps_units: { ...text, const: 'signed_decimal_degrees' }, scientific_validation: { ...text, const: 'UNVERIFIED' },
  images: { type: 'array', required: true, items: intakeImage } } as const
const workerSpec = { oneOf: [object(full), object(intake)] } as const
const workerSchema = valueSchemaSpecToJsonSchema(workerSpec)
const evidence = required(object({
  receiptVersion: { ...text, const: 'gis.receipt.v2' },
  verifiedFacts: { type: 'array', required: true, items: object({
    name: text, value: integer, unit: text, definition: text, formulaVersion: text, sourceField: text, readbackHash: text,
  }) },
  deliveryCard: text,
}))

/** The full and intake variants retain their original fields and carry local evidence. */
export const outputSchema = { oneOf: [object({ ...full, evidence }), object({ ...intake, evidence })] } as const

/** Readback failure before returning an inspection result.
 * @param code Stable failure identifier.
 * @param message Actionable diagnostic.
 * @returns The error to throw.
 */
export function failure(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code })
}

/** Bind the worker response to the expected JPEGs, backend and invocation.
 * @param value Parsed worker JSON.
 * @param args Authorized inspection arguments.
 * @param expected Backend identity and invocation identifiers.
 * @returns Checked full or intake result.
 */
export function parseInspection(value: unknown, args: InferArgs<typeof parameters>,
  expected: { sessionId: string; callId: string; version: string; sha256: string }): InferValue<typeof outputSchema> {
  const invalid = () => failure('METADATA_PARSE_FAILED', 'Inspection readback disagrees with the requested JPEGs or backend.')
  if (validateJsonSchemaValue(workerSchema, value, '').length) throw invalid()
  const readback = value as InferValue<typeof workerSpec>
  if (('detail' in readback) !== (args.detail === 'intake') || readback.images.length !== args.images.length
    || readback.receipt.session_id !== expected.sessionId || readback.receipt.call_id !== expected.callId
    || readback.backend.version !== expected.version || readback.backend.sha256 !== expected.sha256) throw invalid()
  let bytes = 0
  for (const [i, item] of readback.images.entries()) {
    const input = args.images[i] as (typeof args.images)[number]
    const size = 'metadata' in item ? item.metadata : item
    if (item.image_id !== input.imageId || item.source.path !== input.path || !/^[a-f0-9]{64}$/.test(item.source.sha256)
      || !Number.isSafeInteger(item.source.bytes) || item.source.bytes < 1
      || ![size.width_px, size.height_px].every(n => n >= 1 && n <= 65_535)) throw invalid()
    bytes += item.source.bytes
  }
  if (bytes > args.limits.maxBytes) throw invalid()
  const readbackHash = createHash('sha256').update(JSON.stringify(readback)).digest('hex')
  const fact = { name: 'images', value: readback.images.length, unit: 'images', definition: 'JPEG frames checked against ExifTool dimensions',
    formulaVersion: '1', sourceField: 'images.length', readbackHash }
  return { ...readback, evidence: { receiptVersion: 'gis.receipt.v2', verifiedFacts: [fact],
    deliveryCard: `${fact.name}=${fact.value} ${fact.unit} (${fact.definition})` } }
}
