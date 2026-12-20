import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'

export const OPERATIONS = ['inspect', 'convert', 'clip', 'tile'] as const
export const FORMATS = ['las', 'laz'] as const

export const parameters = {
  operation: { type: 'string', enum: [...OPERATIONS], required: true, description: 'One fixed point-cloud operation.' },
  input: { type: 'string', required: true, description: 'Existing LAS/LAZ path relative to the authenticated Session workspace.' },
  output_dir: { type: 'string', required: true, description: 'New workspace-relative output directory; never overwritten.' },
  target_format: { type: 'string', enum: [...FORMATS], description: 'Required by convert.' },
  bounds: { type: 'array', items: { type: 'number' }, description: '[xmin,ymin,xmax,ymax], in input CRS.' },
  bounds_crs: { type: 'string', description: 'Explicit CRS for clip bounds.' },
  tile_size: { type: 'number', description: 'Positive grid edge in input coordinate units.' },
  origin: { type: 'array', items: { type: 'number' }, description: 'Grid origin [x,y] in input coordinates.' },
  max_points_per_tile: { type: 'integer', description: 'Tile point limit from 1 to 5,000,000, subject to the host budget.' },
} as const

const fileSpec = { type: 'object', additionalProperties: false, properties: {
  path: { type: 'string', required: true }, sha256: { type: 'string', required: true }, size_bytes: { type: 'integer', required: true },
  format: { type: 'string', enum: [...FORMATS], required: true }, point_count: { type: 'integer', required: true },
  bounds: { type: 'array', items: { type: 'number' }, required: true }, crs: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
} } as const

export const outputSpec = { type: 'object', additionalProperties: false, properties: {
  success: { type: 'boolean', const: true, required: true }, tool: { type: 'string', const: 'pointcloud.io', required: true },
  operation: { type: 'string', enum: [...OPERATIONS], required: true }, input: { ...fileSpec, required: true },
  outputs: { type: 'array', required: true, items: fileSpec },
  qc: { type: 'object', additionalProperties: false, required: true, properties: { status: { type: 'string', enum: ['PASS', 'PARTIAL'], required: true }, checks: { type: 'array', items: { type: 'string' }, required: true }, warnings: { type: 'array', items: { type: 'string' }, required: true } } },
  provenance: { type: 'object', additionalProperties: false, required: true, properties: {
    session_id: { type: 'string', required: true }, call_id: { type: 'string', required: true },
    backend: { type: 'object', additionalProperties: true, properties: {}, required: true },
    parameters_hash: { type: 'string', required: true },
  } },
  limitations: { type: 'array', items: { type: 'string' }, required: true },
} } as const

export const outputSchema = valueSchemaSpecToJsonSchema(outputSpec)
export type Receipt = import('@deepseek-ai/dsh-tools').InferValue<typeof outputSpec>

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`
  return JSON.stringify(value)
}

/**
 * @param value - Untrusted PDAL worker output.
 * @param expected - Authorized request and invocation identity.
 * @returns A receipt whose file identities belong to this operation.
 */
export function parseReceipt(value: unknown, expected: {
  operation: string
  sessionId: string
  callId: string
  request: unknown
}): Receipt {
  if (validateJsonSchemaValue(outputSchema, value, '').length) throw new Error('RECOVERY_REQUIRED: Invalid pointcloud worker receipt')
  const r = value as Receipt
  const hash = (x: unknown): x is string => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x)
  if (!hash(r.input.sha256) || !hash(r.provenance.parameters_hash) || r.provenance.session_id !== expected.sessionId || r.provenance.call_id !== expected.callId || r.operation !== expected.operation) throw new Error('RECOVERY_REQUIRED: Pointcloud receipt identity mismatch')
  const validBounds = (bounds: number[]): boolean => bounds.length === 4 && bounds.every(Number.isFinite)
  if (!validBounds(r.input.bounds) || r.outputs.some(x => !validBounds(x.bounds))) throw new Error('RECOVERY_REQUIRED: Invalid pointcloud receipt bounds')
  if (r.input.path.includes('..') || r.input.path.startsWith('/') || r.outputs.some(x => x.path.includes('..') || x.path.startsWith('/') || !hash(x.sha256))) throw new Error('RECOVERY_REQUIRED: Pointcloud receipt path/hash mismatch')
  const request = expected.request
  if (!request || typeof request !== 'object' || !('input' in request) || r.input.path !== request.input
    || !('output_dir' in request) || typeof request.output_dir !== 'string') {
    throw new Error('RECOVERY_REQUIRED: Pointcloud receipt request mismatch')
  }
  const prefix = request.output_dir + '/'
  const uniquePaths = new Set(r.outputs.map(file => file.path))
  if ((r.operation === 'inspect') !== (r.outputs.length === 0)
    || uniquePaths.size !== r.outputs.length || r.outputs.some(file => !file.path.startsWith(prefix))) {
    throw new Error('RECOVERY_REQUIRED: Pointcloud receipt output set mismatch')
  }
  return r
}
