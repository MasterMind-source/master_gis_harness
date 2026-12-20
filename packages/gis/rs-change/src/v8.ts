/** CPU-only worker admission and the verified artifact fields exposed to callers. */
import { createHash } from 'node:crypto'
import type { ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { decodedSourcesSpec } from './decoded-source.ts'
import profile from './backend-profile.json' with { type: 'json' }

/** Admit one CPU thread with the cache ceiling from the pinned backend profile. */
export const governance = { workload: 'raster_heavy', cpuThreads: 1, gdalCacheMiB: profile.limits.gdalCacheBytes / 2 ** 20 } as const

/** Registered tool name. */
export const toolName = 'raster.change_detect'

/** Registered plugin ID. */
export const pluginId = 'gis-rs-change'

const text = { type: 'string', required: true } as const
const integer = { type: 'integer', required: true } as const
const fact = {
  name: text, value: { type: 'number', required: true }, unit: text, definition: text,
  formulaVersion: text, sourceField: text, readbackHash: text,
} as const
const artifact = { path: text, sha256: text, sizeBytes: integer, mediaType: text }

/** Native results retain their original fields and require artifact-bound evidence. */
export const outputSchema = {
  type: 'object',
  additionalProperties: true,
  properties: {
    decodedSources: decodedSourcesSpec,
    status: { ...text, const: 'SUCCEEDED' },
    schema_id: text, recipe_id: text, call_id: text, session_id: text,
    success: { type: 'boolean', required: true, const: true },
    tool: { ...text, const: toolName },
    plugin: { ...text, const: pluginId },
    pluginVersion: text, sessionId: text, callId: text,
    output: { type: 'object', required: true, additionalProperties: false, properties: artifact },
    receiptVersion: { ...text, const: 'gis.receipt.v2' },
    verifiedFacts: { type: 'array', required: true, items: {
      type: 'object', additionalProperties: false, properties: fact,
    } },
    deliveryCard: text,
    deltaRaster: text,
    classRaster: text,
    receiptRef: text,
    pixelCount: integer,
    counts: { type: 'object', required: true, additionalProperties: false, properties: {
      negative: integer, between: integer, positive: integer, valid: integer,
      maskExcluded: integer, maskUnknown: integer, invalidInput: integer,
    } },
    minimum: { type: 'number', required: true },
    maximum: { type: 'number', required: true },
  },
} as const satisfies ValueSchemaSpec

type Metric = readonly [name: string, value: number, unit: string, definition: string, sourceField: string]

/**
 * Encode measurements verified against the exact bytes selected for publication.
 * @param identity - The original tool result's Session and call IDs.
 * @param path - Workspace-relative primary artifact reference.
 * @param bytes - Verified primary artifact bytes.
 * @param metrics - Ordered numeric readings from the primary artifact.
 * @returns Artifact identity and stable GIS receipt fields.
 */
export function artifactReceipt(identity: { readonly session_id: string; readonly call_id: string },
  path: string, bytes: Uint8Array, metrics: readonly Metric[]) {
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const verifiedFacts = metrics.map(([name, value, unit, definition, sourceField]) => ({
    name, value, unit, definition, sourceField, formulaVersion: '1', readbackHash: sha256,
  }))
  return {
    success: true as const, tool: toolName as typeof toolName, plugin: pluginId as typeof pluginId, pluginVersion: '0.1.0',
    sessionId: identity.session_id, callId: identity.call_id,
    output: { path, sha256, sizeBytes: bytes.byteLength, mediaType: 'image/tiff' },
    receiptVersion: 'gis.receipt.v2' as const, verifiedFacts,
    deliveryCard: verifiedFacts.map(fact => `${fact.name}=${fact.value} ${fact.unit} (${fact.definition})`).join('\n'),
  }
}
