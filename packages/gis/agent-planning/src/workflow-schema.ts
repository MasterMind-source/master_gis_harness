/** JSON schema and compile diagnostics for version 2 GIS workflows. */
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { z } from 'zod'

/** Exact port and parameter names in a workflow declaration. */
export const portName = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_-]*$/u)

/** Classified business outcomes eligible for explicit skip approval. */
export const workflowReduceBusinessCode = z.enum([
  'BUSINESS_DATA_EMPTY', 'BUSINESS_VALIDATION_FAILED', 'BUSINESS_NO_VALID_PIXELS', 'BUSINESS_RULE_REJECTED',
])

/** Approved strategy parameters. The skip list is a canonical set and all-skipped results require opt-in. */
export const workflowReduceParamsSchema = z.strictObject({
  strategy: z.literal('numeric-summary'),
  strategyVersion: z.literal([1, 2]),
  valueField: portName.refine(name => !Object.hasOwn(Object.prototype, name)).optional(),
  skipPolicy: z.strictObject({
    skipBusinessErrors: z.array(workflowReduceBusinessCode).refine(codes => new Set(codes).size === codes.length)
      .transform(codes => codes.sort()).default([]),
    allowAllSkipped: z.boolean().default(false),
  }).default(() => ({ skipBusinessErrors: [], allowAllSkipped: false })),
}).transform(({ valueField, ...params }) => ({ ...params, ...(valueField !== undefined && { valueField }) }))

/** Normalized reduce configuration with an exact strategy version and explicit skip policy. */
export type WorkflowReduceParams = z.output<typeof workflowReduceParamsSchema>

/** Signed Processing artifact kinds supported by the native QGIS provider. */
export const qgisProcessingKind = z.enum(['qgis_script', 'qgis_model'])

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u)
const positiveInteger = z.int().positive()
const budget = z.strictObject({
  maxWallClockSec: z.number().positive(),
  maxCpuThreads: positiveInteger,
  maxRamMiB: positiveInteger,
  allowGpu: z.boolean(),
  maxNodes: positiveInteger,
  maxFanOutItems: positiveInteger,
})
const json: z.ZodType<JsonValue> = z.json()
/** Identity of the signed extension snapshot approved for a tool node. */
export const workflowExtensionBindingSchema = z.strictObject({
  extension_id: z.string().regex(/^[a-z][a-z0-9_-]{0,95}$/u),
  kind: z.enum(['operator', 'codec', ...qgisProcessingKind.options]),
  snapshot_id: z.string().regex(/^[a-f0-9]{64}$/u),
  manifest_sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  image_profile: z.enum(['cpu', 'sci']),
}).refine(({ kind, image_profile }) => kind === 'operator' || kind === 'codec' || image_profile === 'cpu')
/** Frozen identity persisted alongside the exact native invocation arguments. */
export type WorkflowExtensionBinding = z.infer<typeof workflowExtensionBindingSchema>

const gpkg = z.string().regex(/\.gpkg$/iu).refine(path => Buffer.byteLength(path) <= 1024
  && path.split('/').every(part => /^[\p{L}\p{N}_ .-]+$/u.test(part) && part.trim() === part && !part.endsWith('.')
    && Buffer.byteLength(part) <= 255 && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(part)))
const processingFields = {
  extension_id: workflowExtensionBindingSchema.shape.extension_id.optional(),
  snapshot_id: workflowExtensionBindingSchema.shape.snapshot_id.optional(),
  expected_manifest_sha256: workflowExtensionBindingSchema.shape.manifest_sha256.optional(),
  input: gpkg.optional(), // A DAG edge may supply the GeoPackage.
  layer: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,62}$/u),
  output: gpkg,
}

/** DAG arguments for signed custom QGIS Processing. The manifest digest is a Host approval pin. */
export const workflowQgisProcessingParamsSchema = z.discriminatedUnion('algorithmId', [
  z.strictObject({ ...processingFields, algorithmId: z.literal('qgis_script'),
    parameters: z.strictObject({ DISTANCE: z.number().min(0.001).max(100_000) }) }),
  z.strictObject({ ...processingFields, algorithmId: z.literal('qgis_model'), parameters: z.strictObject({}).optional() }),
])
const fields = {
  nodeId: id,
  params: z.record(z.string(), json),
  declaredCrs: z.string().optional(),
  declaredUnit: z.string().optional(),
  ui: z.strictObject({ x: z.number(), y: z.number() }).optional(),
  enabled: z.boolean().optional(),
}
// Generic consumers can inspect JSON params before narrowing the node kind.
const reduceParams: z.ZodType<WorkflowReduceParams & Record<string, JsonValue>, z.input<typeof workflowReduceParamsSchema>> =
  workflowReduceParamsSchema
const node = z.discriminatedUnion('kind', [
  z.strictObject({
    ...fields, kind: z.literal('tool'), toolName: z.string().min(1), extensionBinding: workflowExtensionBindingSchema.optional(),
  }),
  z.strictObject({ ...fields, kind: z.enum(['fan_out', 'input', 'output']) }),
  z.strictObject({ ...fields, kind: z.literal('reduce'), params: reduceParams }),
])
const edge = z.strictObject({ edgeId: id, fromNodeId: id, fromPort: portName, toNodeId: id, toPort: portName })

/** Canonical parser for the contents of `gis-workflow.v2.json`. */
export const gisWorkflowV2Schema = z.strictObject({
  schemaVersion: z.literal('gis-workflow.v2'),
  workflowId: id,
  name: z.string().trim().min(1),
  revision: positiveInteger,
  assetSnapshotDigest: z.union([z.literal('none'), z.string().regex(/^[a-f0-9]{64}$/u)]),
  budget,
  nodes: z.array(node).min(1),
  edges: z.array(edge),
})

/** Workflow intent with pinned asset identity and explicit resource limits. */
export type GisWorkflowV2 = z.infer<typeof gisWorkflowV2Schema>
/** The six approval-bound resource limits. */
export type WorkflowBudget = GisWorkflowV2['budget']
/** An authored workflow node. */
export type WorkflowNodeV2 = GisWorkflowV2['nodes'][number]
/** A keyed aggregation node with a validated strategy and skip policy. */
export type WorkflowReduceNode = Extract<WorkflowNodeV2, { kind: 'reduce' }>
/** A directed binding between named workflow ports. */
export type WorkflowEdgeV2 = GisWorkflowV2['edges'][number]

/** Minimal CSV collection and fan-out to include in a V2 workflow. */
export const workflowCsvBatchExample = {
  nodes: [
    { nodeId: 'files', kind: 'input', params: { dataType: 'workspace-file[]', batch: {
      keyFields: ['id'], sources: { files: {
        columns: { id: 'string', file: 'path' }, inputs: { input_path: 'file' }, csv: 'id,file\na,data.parquet',
      } },
    } } },
    { nodeId: 'each', kind: 'fan_out', params: { dataType: 'workspace-file' } },
  ],
  edges: [{ edgeId: 'samples', fromNodeId: 'files', fromPort: 'output', toNodeId: 'each', toPort: 'input' }],
} satisfies Pick<GisWorkflowV2, 'nodes' | 'edges'>

/** Stable failure category and affected graph coordinates. */
export interface WorkflowDiagnostic {
  code: 'INVALID_WORKFLOW' | 'WORKFLOW_ID_MISMATCH' | 'STALE_REVISION' | 'BUDGET_EXCEEDED'
    | 'DUPLICATE_NODE_ID' | 'DUPLICATE_EDGE_ID' | 'UNKNOWN_NODE' | 'UNKNOWN_PORT'
    | 'DUPLICATE_INPUT_BINDING' | 'MISSING_REQUIRED_INPUT' | 'CYCLE_DETECTED'
    | 'UNDECLARED_WORKFLOW_CONTRACT' | 'INVALID_WORKFLOW_CONTRACT' | 'TYPE_MISMATCH'
    | 'UNDECLARED_CRS' | 'UNDECLARED_UNIT' | 'CRS_MISMATCH' | 'UNIT_MISMATCH' | 'PACK_DIGEST_REQUIRED'
    | 'INVALID_BATCH' | 'INVALID_BATCH_CSV' | 'INVALID_BATCH_FIELD' | 'MISSING_BATCH_FIELD'
    | 'DUPLICATE_BATCH_KEY' | 'UNMATCHED_BATCH_KEY' | 'INVALID_OUTPUT_TEMPLATE' | 'INVALID_OUTPUT_PATH' | 'OUTPUT_PATH_CONFLICT'
    | 'INVALID_EXTENSION_REQUEST' | 'INVALID_EXTENSION_CONFIG' | 'EXTENSION_NOT_ACTIVE'
    | 'AMBIGUOUS_EXTENSION_CAPABILITY' | 'AMBIGUOUS_FORMAT_REQUEST' | 'EXTENSION_WRONG_KIND'
    | 'EXTENSION_REVOKED' | 'EXTENSION_REVOCATION_INVALID' | 'EXTENSION_SIGNATURE_INVALID' | 'EXTENSION_SNAPSHOT_INVALID' | 'EXTENSION_MANIFEST_MISMATCH'
  nodeId?: string
  toolName?: string
  edgeId?: string
  port?: string
  path?: string
  source?: string
  row?: number
  itemKey?: string
  conflict?: { nodeId: string; source: string; row: number; itemKey: string }
}

/** Compilation stopped before producing a reusable workflow plan. */
export class WorkflowValidationError extends Error {
  /**
   * @param diagnostic - Stable failure and graph coordinates for caller reporting.
   * @param options - Cause for private Host diagnostics.
   */
  constructor(readonly diagnostic: WorkflowDiagnostic, options?: ErrorOptions) {
    const { code, nodeId, port, edgeId, path, source, row, itemKey, conflict } = diagnostic
    super([code, nodeId, port, edgeId, path, source, row && `row ${row}`, itemKey,
      conflict && `conflicts with ${conflict.nodeId} ${conflict.source} row ${conflict.row} ${conflict.itemKey}`,
    ].filter(Boolean).join(' '), options)
    this.name = 'WorkflowValidationError'
  }

  /** Stable failure category for programmatic handling. */
  get code(): WorkflowDiagnostic['code'] {
    return this.diagnostic.code
  }
}
