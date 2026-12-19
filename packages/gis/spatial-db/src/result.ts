/** Closed output declaration and semantic validation before host publication. @module */
import { valueSchemaSpecToJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { InferValue } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { recipeReceiptFields, type ResolvedSelection } from './recipes.ts'
const text = { type: 'string', required: true } as const
const integer = { type: 'integer', required: true } as const
const nullableText = { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] } as const
const strings = { type: 'array', items: { type: 'string' }, required: true } as const
const hash = /^[a-f0-9]{64}$/
/** Successful result; dynamic column keys are checked against the approved catalog at runtime. */
export const resultSchema = { type: 'object', additionalProperties: false, properties: {
  success: { type: 'boolean', const: true, required: true }, tool: { ...text, const: 'gis_spatial_db.query' },
  semanticCapability: { ...text, const: 'spatial_db.approved_dataset_query.v1' }, schemaVersion: { ...text, const: '1' },
  sessionId: text, callId: text,
  source: { type: 'object', required: true, additionalProperties: false, properties: {
    datasetRef: text, datasetRevision: text, layerRef: text, sourceHash: text, sizeBytes: integer,
    crs: { type: 'object', required: true, additionalProperties: false, properties: {
      authority: nullableText, wkt: nullableText, unit: text,
    } },
  } },
  backend: { type: 'object', required: true, additionalProperties: false, properties: {
    name: { ...text, const: 'GDAL/OGR + SQLite' }, gdalVersion: text, sqliteVersion: text, pythonVersion: text, backendSha256: text,
  } },
  query: { type: 'object', required: true, additionalProperties: false, properties: {
    templateId: { ...text, const: 'approved_attributes_v1' }, templateRevision: { ...text, const: '1' }, columns: strings,
    columnTypes: { type: 'object', required: true, additionalProperties: true }, filterDigest: text, ...recipeReceiptFields,
  } },
  rows: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
  returnedCount: integer, truncated: { type: 'boolean', required: true },
  qc: { type: 'object', required: true, additionalProperties: false, properties: { status: { ...text, const: 'PASS' }, checks: strings } },
  scientificValidation: { ...text, const: 'UNVERIFIED' },
  execution: { type: 'object', required: true, additionalProperties: false, properties: {
    state: { ...text, const: 'completed' }, taskId: nullableText, runId: nullableText,
  } },
  cleanupWarnings: strings,
  artifact: { type: 'object', required: true, additionalProperties: false, properties: {
    path: text, sha256: text, sizeBytes: integer, mediaType: { ...text, const: 'application/json' },
  } },
} } as const
/** Validated public response. */
export type QueryResult = InferValue<typeof resultSchema>
/**
 * @param value - Untrusted worker value plus host artifact.
 * @param expected - Host identity and approved types.
 * @returns Validated response; throws before publication on any mismatch.
 */
export function validateResult(value: unknown, expected: {
  sessionId: string
  callId: string
  request: Record<string, unknown>
  entry: Record<string, unknown>
  types: Record<string, unknown>
  backendHash: string
  filterDigest: string
  artifactHash: string
  artifactBytes: number
  recipe?: ResolvedSelection['job'] | undefined
}): QueryResult {
  const fail = (): never => { throw new Error('OUTPUT_QC_FAILED: invalid worker result') }
  if (validateJsonSchemaValue(valueSchemaSpecToJsonSchema(resultSchema), value).length) fail()
  const v = value as QueryResult, q = expected.request
  if (v.sessionId !== expected.sessionId || v.callId !== expected.callId || v.source.datasetRef !== q.datasetRef
    || v.source.layerRef !== q.layerRef || v.source.datasetRevision !== expected.entry.revision
    || v.source.sourceHash !== expected.entry.sha256 || !hash.test(v.source.sourceHash) || v.source.sizeBytes < 1
    || v.source.sizeBytes > 16777216) fail()
  const versions = [v.backend.gdalVersion, v.backend.sqliteVersion, v.backend.pythonVersion]
  if (v.backend.backendSha256 !== expected.backendHash || !hash.test(v.backend.backendSha256)
    || !versions.every(x => /^\d+\.\d+(?:\.\d+)?$/.test(x))) fail()
  if (JSON.stringify(v.query.columns) !== JSON.stringify(q.columns) || v.query.filterDigest !== expected.filterDigest
    || !hash.test(v.query.filterDigest)) fail()
  const recipe = expected.recipe
  if (v.query.recipeAlgorithm !== recipe?.recipeAlgorithm || v.query.assetSnapshotDigest !== recipe?.assetSnapshotDigest
    || v.query.recipeSha256 !== recipe?.recipeSha256) fail()
  const columns = v.query.columns
  if (Object.keys(v.query.columnTypes).length !== columns.length || !columns.every(c => Object.hasOwn(v.query.columnTypes,c)
    && v.query.columnTypes[c] === expected.types[c])) fail()
  if (v.rows.length !== v.returnedCount || v.returnedCount < 0 || v.returnedCount > Number(q.limit) || (v.truncated
    && v.returnedCount !== q.limit)) fail()
  for (const row of v.rows) {
    if (Object.keys(row).length !== columns.length || !columns.every(c => Object.hasOwn(row,c))) fail()
    for (const c of columns) {
      const x = row[c], kind = expected.types[c]
      if (x === null) continue
      const valid = kind === 'text' ? typeof x === 'string' && Buffer.byteLength(x) <= 4096 && !x.includes('\0')
        : kind === 'int64' ? typeof x === 'string' && /^-?(?:0|[1-9][0-9]{0,18})$/.test(x)
          && BigInt(x) >= -(2n ** 63n) && BigInt(x) < 2n ** 63n
          : kind === 'integer' ? Number.isSafeInteger(x)
            : kind === 'real' && typeof x === 'number' && Number.isFinite(x) && Math.abs(x) <= Number.MAX_SAFE_INTEGER
      if (!valid) fail()
    }
  }
  const checks = ['gdal_admission', 'schema', 'types', 'stable_integer_primary_key', 'limit', 'source_identity', 'query_only', 'authorizer']
  if (JSON.stringify(v.qc.checks) !== JSON.stringify(checks) || v.cleanupWarnings.length
    || v.execution.taskId !== null || v.execution.runId !== null) fail()
  if (v.source.crs.unit.length > 256 || (v.source.crs.wkt?.length ?? 0) > 65536 || (v.source.crs.authority?.length ?? 0) > 256) fail()
  if (v.artifact.path !== q.output || v.artifact.sha256 !== expected.artifactHash || !hash.test(v.artifact.sha256)
    || v.artifact.sizeBytes !== expected.artifactBytes || v.artifact.sizeBytes < 1 || Buffer.byteLength(JSON.stringify(v)) > 1048576) fail()
  return v
}
/** @param value - JSON filters. @returns Python canonical JSON digest with sorted object keys. */
export function filterHash(value: unknown): string {
  const canonical = (v: unknown): string => {
    if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']'
    if (v !== null && typeof v === 'object') {
      const entries = Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => JSON.stringify(k) + ':' + canonical(x))
      return '{' + entries.join(',') + '}'
    }
    return JSON.stringify(v)
  }
  return createHash('sha256').update(canonical(value)).digest('hex')
}
