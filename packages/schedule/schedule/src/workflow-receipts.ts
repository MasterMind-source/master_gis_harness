/** Host execution evidence. Only completed checkpoints can supply downstream inputs. */
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import {
  redactWorkflowFields, redactWorkflowInputBindings, redactWorkflowItemKey, visualQaReadback,
} from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  compareWorkflowKeys, workflowExtensionBindingSchema, workflowReduceBusinessCode, workflowReduceParamsSchema,
  type CompiledGisWorkflowV2, type CompiledWorkflowNode, type GisWorkflowV2,
  type WorkflowNodeResult, type WorkflowNodeV2,
} from '@deepseek-ai/dsh-gis-agent-planning'
import { z } from 'zod'
import { decodeRow } from './workflow-db.ts'
import type { WorkflowRunId } from './workflow-store.ts'

const digest = z.string().regex(/^[a-f0-9]{64}$/u)
const positive = z.int().positive()
const imageHash = z.string().regex(/^(?:sha256:)?[a-f0-9]{64}$/u)
const file = z.strictObject({
  path: z.string().min(1), sha256: digest, sizeBytes: z.int().nonnegative().nullable(),
  publicationState: z.enum(['reported', 'published']),
})
const qgisProcessingReadback = z.strictObject({
  artifactSha256: digest,
  outputs: z.array(z.strictObject({
    path: file.shape.path, crs: z.string().min(1), layer: z.string().min(1), featureCount: z.int().nonnegative(),
  })).min(1).max(128),
})

const coverage = { sampled: z.boolean(), truncated: z.boolean() }
const skippedItem = z.strictObject({ itemKey: z.string().min(1), code: workflowReduceBusinessCode })
const statistic = z.number().nullable()
const label = z.string().refine(value => value.trim().length > 0 && value.isWellFormed())
const parentMetric = z.strictObject({
  name: label, definition: label, unit: label, formulaVersion: label,
  dataset: label.optional(), split: label.optional(),
})
const measurement = z.object({ ...parentMetric.shape, sourceField: label, value: z.number() })
const reduction = z.strictObject({
  parentMetric: parentMetric.optional(),
  fanOutNodeId: z.string(), batchNodeId: z.string(), parentNodeId: z.string(), fromPort: z.string(),
  params: workflowReduceParamsSchema,
  outputs: z.strictObject({
    chart: z.strictObject({ type: z.literal('box_plot'), groups: z.tuple([
      z.strictObject({ name: z.literal('Values'), values: z.array(z.number()).min(1).max(10_000) }),
    ]) }).nullable(),
    summary: z.strictObject({
      ...coverage, strategy: z.literal('numeric-summary'), strategyVersion: z.literal([1, 2]), valueField: z.string().optional(),
      completedCount: z.int().nonnegative(), skippedCount: z.int().nonnegative(), chartTruncated: z.boolean(),
      min: statistic, max: statistic, mean: statistic, median: statistic.optional(),
    }),
    table: z.strictObject({ ...coverage, rows: z.array(z.discriminatedUnion('status', [
      z.strictObject({ itemKey: z.string(), status: z.literal('completed'), value: z.number(), ...coverage }),
      skippedItem.extend({ status: z.literal('skipped') }),
    ])).min(1) }),
  }),
})

type Reduction = z.output<typeof reduction>
type Observation = { itemKey: string; sampled: boolean; truncated: boolean }

/** Hash the approved strategy, key coverage and the exact receipt selected for each completed key.
 * @param source - Approved reduction parameters and input edge.
 * @param completed - Completed keys in canonical order with their coverage flags.
 * @param skipped - Canonically ordered keys and approved business errors.
 * @param receipts - Parent digests in completed key order.
 * @returns Canonical aggregate checkpoint input digest.
 */
export function reductionDigest(source: Omit<Reduction, 'outputs'>, completed: Observation[],
  skipped: z.output<typeof skippedItem>[], receipts: string[]): string {
  return receiptHash({
    ...source, skipped,
    completed: completed.map(({ itemKey, sampled, truncated }, i) =>
      ({ itemKey, sampled, truncated, receiptDigest: receipts[i] })),
  })
}

function isCustomProcessing(binding: CompiledWorkflowNode['extensionBinding'] | null) {
  return binding?.kind === 'qgis_script' || binding?.kind === 'qgis_model'
}

const receipt = z.strictObject({
  runId: z.string(), executionSeq: positive, stepId: z.string(), itemKey: z.string(), revision: positive, attempt: positive,
  toolName: z.string().nullable(), stepStatus: z.enum(['published', 'completed']),
  inputDigest: digest, paramsDigest: digest, dagDigest: digest,
  upstreamReceiptDigests: z.array(digest), outputArtifacts: z.array(file),
  metadata: z.strictObject({
    nodeFingerprint: digest, leaseGeneration: positive, callId: z.string().nullable(),
    producerReceiptDigests: z.array(digest), outputsDigest: digest.nullable(), verifiedFactsDigest: digest.nullable(),
    assetSnapshotDigests: z.array(digest),
    extensionSnapshot: workflowExtensionBindingSchema.nullable(),
    qgisProcessing: qgisProcessingReadback.optional(),
    visualQa: visualQaReadback.optional(),
    batchInputDigest: digest.optional(),
    sampleFingerprint: digest.optional(),
    batchSource: z.string().optional(),
    skippedBatchItems: z.array(skippedItem).optional(),
    reduce: reduction.optional(),
    coverage: z.strictObject(coverage).optional(),
    inputFiles: z.array(z.strictObject({
      path: z.string().min(1), sha256: digest, sizeBytes: z.int().nonnegative(), evidence: z.literal('recorded-at-execution'),
    })).optional(),
    inputBindings: z.record(z.string(), z.json()).optional(),
    outputTargets: z.record(z.string(), z.string()).optional(),
    collectedFrom: z.string().optional(),
    imageDigest: imageHash.nullable(),
    randomSeed: z.union([z.number(), z.string()]).nullable(),
  }),
  receiptDigest: digest,
}).refine(({ stepStatus, toolName, metadata, outputArtifacts, inputDigest, paramsDigest, upstreamReceiptDigests }) => {
  const { qgisProcessing, extensionSnapshot, producerReceiptDigests } = metadata
  if (metadata.visualQa?.atlas && (toolName !== 'map.produce_cartography' || stepStatus !== 'completed')) return false
  if (metadata.reduce) {
    const { outputs, ...source } = metadata.reduce
    const { rows } = outputs.table
    const completed = rows.filter(row => row.status === 'completed')
    const skipped = rows.flatMap(row => row.status === 'skipped' ? [{ itemKey: row.itemKey, code: row.code }] : [])
    if (stepStatus !== 'completed' || paramsDigest !== receiptHash(source.params) ||
      rows.some((row, i) => i > 0 && compareWorkflowKeys(rows[i - 1]?.itemKey ?? '', row.itemKey) >= 0) ||
      upstreamReceiptDigests.length !== completed.length || !isDeepStrictEqual(skipped, metadata.skippedBatchItems) ||
      metadata.collectedFrom !== (completed.length ? source.parentNodeId : undefined) ||
      inputDigest !== reductionDigest(source, completed, skipped, upstreamReceiptDigests) ||
      metadata.outputsDigest !== receiptHash(outputs) ||
      metadata.verifiedFactsDigest !== receiptHash(reductionFacts(outputs, source.parentMetric))) return false
  }
  if (stepStatus === 'published' || !isCustomProcessing(extensionSnapshot)) return qgisProcessing === undefined
  if (!qgisProcessing || producerReceiptDigests.length !== 1) return false
  const paths = new Set(qgisProcessing.outputs.map(output => output.path))
  return paths.size === qgisProcessing.outputs.length && paths.size === outputArtifacts.length
    && outputArtifacts.every(artifact => paths.delete(artifact.path) && artifact.sizeBytes !== null)
})

/** One execution, with an empty item key outside fan-out. A null size denotes an unmeasured producer claim. */
export type WorkflowStepReceipt = z.output<typeof receipt>

/** Current verified checkpoints in execution order, including clean steps reused from earlier revisions. */
export interface WorkflowReceiptBundle {
  runId: WorkflowRunId
  workflowId: string
  state: 'completed'
  revision: number
  dagDigest: string
  dagDefinition: Pick<GisWorkflowV2, 'schemaVersion' | 'budget' | 'assetSnapshotDigest' | 'edges'> & {
    nodes: (WorkflowNodeV2 & { inputPorts: string[] })[]
  }
  receipts: WorkflowStepReceipt[]
}

/** Invalid or incomplete execution evidence. Inspect the Host checkpoints before using the run for delivery. */
export class WorkflowReceiptError extends Error {
  /** Stable code for invalid or incomplete step receipt data. */
  readonly code = 'INVALID_STEP_RECEIPT'
  /** @param cause - Private storage or validation diagnostic. */
  constructor(cause?: unknown) {
    super('Workflow receipt verification failed', { cause })
    this.name = 'WorkflowReceiptError'
  }
}

// Match the planning compiler's JSON key order, retaining array order and JSON number encoding.
function canonical(value: unknown): string {
  return JSON.stringify(value, (_, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
  })
}

/** Compute a receipt digest independent of object key order and sensitive to array order.
 * @param value - JSON data from the approved plan or execution.
 * @returns SHA-256 of the canonical JSON bytes.
 */
export function receiptHash(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex')
}

/** Check the complete receipt payload without reading files or resolving links.
 * @param value - Decoded receipt, including its recorded digest.
 * @returns Whether the fields and canonical SHA-256 agree.
 */
export function verifyStepReceipt(value: unknown): value is WorkflowStepReceipt {
  const parsed = receipt.safeParse(value)
  if (!parsed.success) return false
  const { receiptDigest, ...payload } = parsed.data
  if (payload.metadata.reduce && !isDeepStrictEqual(value, parsed.data)) return false
  return receiptHash(payload) === receiptDigest
}

/** Decode a stored step and check its payload against the recorded digest.
 * @param row - SQLite receipt row.
 * @returns Checked fields, or throws WorkflowReceiptError on malformed or altered data.
 */
export function readReceipt(row: Record<string, SQLOutputValue>): WorkflowStepReceipt {
  let value
  try {
    value = decodeRow(row)
  } catch (error) {
    if (error instanceof SyntaxError) throw new WorkflowReceiptError(error)
    throw error
  }
  if (!verifyStepReceipt(value)) throw new WorkflowReceiptError()
  return value
}

const checkpointOutputs = z.record(z.string(), z.json())

/** Check the two payloads stored beside a current checkpoint.
 * @param step - Verified receipt referenced by the checkpoint.
 * @param ports - Stored output JSON.
 * @param facts - Stored verified facts JSON.
 * @returns Decoded named outputs after both digest checks.
 * @throws WorkflowReceiptError if a payload is malformed or either digest differs.
 */
export function checkpointPorts(step: WorkflowStepReceipt, ports: SQLOutputValue | undefined,
  facts: SQLOutputValue | undefined): z.output<typeof checkpointOutputs> {
  try {
    const outputs = checkpointOutputs.parse(JSON.parse(String(ports)))
    if (step.metadata.outputsDigest !== receiptHash(outputs) ||
      step.metadata.verifiedFactsDigest !== receiptHash(JSON.parse(String(facts)))) throw new WorkflowReceiptError()
    return outputs
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof z.ZodError) throw new WorkflowReceiptError(error)
    throw error
  }
}

function object(value: WorkflowNodeResult['value'] | undefined) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function imageOf(...sources: Record<string, unknown>[]) {
  for (const source of sources) {
    const image = imageHash.safeParse(source.image_digest ?? source.imageDigest)
    if (image.success) return image.data
  }
  return null
}

function seedOf(params: Record<string, unknown>) {
  const seed = params.random_seed ?? params.randomSeed ?? params.seed
  return typeof seed === 'number' || typeof seed === 'string' ? seed : null
}

function inputPorts(plan: CompiledWorkflowNode) {
  const names = new Set(plan.workflowContract?.inputs.map(port => port.name))
  if (plan.node.kind === 'tool') {
    for (const key of ['input', 'inputs', 'input_path', 'inputPath', 'sourcePath']) {
      if (Object.hasOwn(plan.node.params, key)) names.add(key)
    }
  }
  return [...names]
}

/** Project approved execution fields without canvas coordinates, credentials or local absolute paths.
 * @param compiled - Verified plan of the exported revision.
 * @returns Portable nodes and edges with the original resource limits and asset identity.
 */
export function receiptDefinition(compiled: CompiledGisWorkflowV2): WorkflowReceiptBundle['dagDefinition'] {
  const { schemaVersion, budget, assetSnapshotDigest, edges } = compiled.workflow
  const nodes = compiled.nodePlans.map((plan) => {
    const { ui: _ui, ...node } = plan.node
    if (node.kind === 'reduce') return { ...node, inputPorts: ['input'] }
    return { ...node, params: redactWorkflowFields(node.params), inputPorts: inputPorts(plan) }
  })
  return { schemaVersion, budget, assetSnapshotDigest, nodes, edges }
}

type Dispatch = {
  runId: WorkflowRunId
  revision: number
  leaseGeneration: number
  graphDigest: string
  assetSnapshotDigest: string
  attempt: number
  itemKey: string
  item?: WorkflowNodeResult['value']
  bindings: Record<string, WorkflowNodeResult['value']>
  batchInputDigest?: string
  sampleFingerprint?: string
  batchSource?: string
  skippedBatchItems?: z.output<typeof skippedItem>[]
  reductionDigest?: string
  outputTargets?: Record<string, string> | undefined
  collectedFrom?: string | undefined
}

/** Receipt fields captured with the leased claim, before invoking the tool. */
export type ReceiptClaim = Omit<WorkflowStepReceipt, 'stepStatus' | 'outputArtifacts' | 'receiptDigest'>

/** Capture dispatch identity and the next run sequence number under the caller's writer lock.
 * @param db - Fenced writer connection.
 * @param plan - Approved step and declared input ports.
 * @param dispatch - Resolved arguments and execution identity.
 * @param parents - Distinct upstream checkpoints in edge order.
 * @returns Immutable input identity and portable evidence for publication and completion.
 */
export function claimReceipt(db: DatabaseSync, plan: CompiledWorkflowNode, dispatch: Dispatch,
  parents: WorkflowStepReceipt[]): ReceiptClaim {
  const {
    runId, revision, attempt, itemKey, leaseGeneration, graphDigest, assetSnapshotDigest, bindings, item,
    batchInputDigest, sampleFingerprint, batchSource, skippedBatchItems, outputTargets, collectedFrom,
  } = dispatch
  const { node, nodeFingerprint } = plan
  const { params } = node
  const literals: Record<string, JsonValue> = {}
  for (const name of inputPorts(plan)) {
    if (Object.hasOwn(params, name)) literals[name] = params[name] ?? null
  }
  const inputs = node.kind === 'input' ? params : { ...literals, ...bindings }
  const recorded = plan.reduce || (node.kind === 'input' && plan.batch) ? {} : redactWorkflowInputBindings(inputs)
  const artifacts = parents.flatMap(parent => parent.outputArtifacts.map(({ path, sha256 }) => ({ path, sha256 })))
  const next = db.prepare('SELECT coalesce(max(execution_seq),0)+1 AS seq FROM workflow_step_receipts WHERE run_id=?').get(runId)
  return {
    runId, executionSeq: Number(next?.seq), stepId: node.nodeId, itemKey: redactWorkflowItemKey(itemKey), revision, attempt,
    toolName: node.kind === 'tool' ? node.toolName : null,
    inputDigest: dispatch.reductionDigest ?? receiptHash({
      inputs, item, artifacts, batchInputDigest, outputTargets, ...(skippedBatchItems?.length && { skippedBatchItems }),
    }),
    paramsDigest: receiptHash(params), dagDigest: graphDigest,
    upstreamReceiptDigests: parents.map(parent => parent.receiptDigest),
    metadata: {
      nodeFingerprint, leaseGeneration, callId: null, producerReceiptDigests: [], outputsDigest: null, verifiedFactsDigest: null,
      assetSnapshotDigests: assetSnapshotDigest === 'none' ? [] : [assetSnapshotDigest],
      extensionSnapshot: plan.extensionBinding ?? null, imageDigest: imageOf(params),
      ...(plan.batch?.content && { inputFiles: plan.batch.content.map(({ path, sha256, sizeBytes }) =>
        ({ path, sha256, sizeBytes, evidence: 'recorded-at-execution' as const })) }),
      ...(batchInputDigest !== undefined && { batchInputDigest }),
      ...(sampleFingerprint !== undefined && { sampleFingerprint }),
      ...(batchSource !== undefined && { batchSource }),
      ...(skippedBatchItems && { skippedBatchItems: skippedBatchItems.map(skipped =>
        ({ ...skipped, itemKey: redactWorkflowItemKey(skipped.itemKey) })) }),
      ...(Object.keys(recorded).length > 0 && { inputBindings: recorded }),
      ...(outputTargets !== undefined && { outputTargets }),
      ...(collectedFrom !== undefined && { collectedFrom }),
      randomSeed: seedOf(params) ?? seedOf(object(params.params)),
    },
  }
}

/** Identify the single measurement backing every completed input, independent of business skips.
 * @param field - Selected field of the value object, or the scalar output port.
 * @param inputs - Values with their digest-checked parent facts.
 * @returns The shared metric, absent for missing, ambiguous or incompatible evidence.
 */
export function reductionMetric(field: string, inputs: { value: unknown; facts: unknown }[]): Reduction['parentMetric'] {
  let shared: Reduction['parentMetric']
  for (const { value, facts } of inputs) {
    if (!Array.isArray(facts)) return
    const items: unknown[] = facts
    const matches = items.filter(item =>
      item && typeof item === 'object' && 'sourceField' in item && item.sourceField === field)
    if (matches.length !== 1) return
    const parsed = measurement.safeParse(matches[0])
    if (!parsed.success || parsed.data.value !== value) return
    const { value: _value, sourceField: _source, ...metric } = parsed.data
    if ((metric.dataset === undefined) !== (metric.split === undefined) ||
      (shared && !isDeepStrictEqual(shared, metric))) return
    shared = metric
  }
  return shared
}

/** Project statistics and coverage in a stable order.
 * @param outputs - Frozen inline reduce ports.
 * @param parent - Verified metric shared by all completed inputs, if available.
 * @returns Facts bound to the same output digest as the checkpoint.
 */
export function reductionFacts(outputs: Reduction['outputs'], parent?: Reduction['parentMetric']): WorkflowNodeResult['verifiedFacts'] {
  const { summary } = outputs
  const readbackHash = receiptHash(outputs)
  const fields = ['completedCount', 'skippedCount', 'min', 'max', 'mean', 'median', 'sampled', 'truncated', 'chartTruncated'] as const
  return fields.flatMap((field) => {
    const value = summary[field]
    if (value == null) return []
    const statistic = [summary.strategy, summary.valueField ?? 'input', field].join('.')
    const unit = field.endsWith('Count') ? 'count' : typeof value === 'boolean' ? 'unitless' : parent?.unit ?? 'unknown'
    return [{
      name: field, value, unit,
      definition: parent ? `${statistic} (${parent.name}: ${parent.definition})` : statistic,
      formulaVersion: parent ? `${parent.formulaVersion}+${summary.strategy}@${summary.strategyVersion}` : String(summary.strategyVersion),
      sourceField: 'summary.' + field, readbackHash, sources: ['value'] as const,
    }]
  })
}

type Completion = { ports: unknown; result: WorkflowNodeResult | undefined; verifiedFacts?: WorkflowNodeResult['verifiedFacts'] }

/** Persist confirmed files or seal the verified checkpoint under the caller's existing writer lock.
 * @param db - Publication or completion transaction.
 * @param claim - Identity captured at dispatch.
 * @param files - Files confirmed by the sandbox or reported by the verified result.
 * @param completion - Present only after the executor accepts the result and resolves the output ports.
 * @returns SHA-256 to bind to the checkpoint in the same transaction.
 */
export function persistReceipt(db: DatabaseSync, claim: ReceiptClaim, files: WorkflowStepReceipt['outputArtifacts'],
  completion?: Completion): string {
  const row = db.prepare('SELECT * FROM workflow_step_receipts WHERE run_id=? AND execution_seq=?')
    .get(claim.runId, claim.executionSeq)
  const previous = row && readReceipt(row)
  if (previous && (previous.stepStatus !== 'published' || previous.stepId !== claim.stepId || previous.itemKey !== claim.itemKey ||
    previous.attempt !== claim.attempt || previous.revision !== claim.revision ||
    previous.metadata.leaseGeneration !== claim.metadata.leaseGeneration)) throw new WorkflowReceiptError()
  const artifacts = new Map((previous?.outputArtifacts ?? []).map(entry => [entry.path, entry]))
  for (const entry of files) {
    const prior = artifacts.get(entry.path)
    if (prior && (prior.sha256 !== entry.sha256 || (entry.sizeBytes !== null && entry.sizeBytes !== prior.sizeBytes))) {
      throw new WorkflowReceiptError()
    }
    if (!prior) artifacts.set(entry.path, entry)
  }
  const outputArtifacts = [...artifacts.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  const metadata = { ...claim.metadata }
  if (completion) {
    const { result, ports } = completion
    const value = object(result?.value)
    if (metadata.batchInputDigest && (value.sampled === true || value.truncated === true)) {
      metadata.coverage = { sampled: value.sampled === true, truncated: value.truncated === true }
    }
    if (claim.toolName === 'map.produce_cartography') {
      const { visualQa, pages, files: manifestFiles } = object(value.manifest)
      if (visualQa !== undefined) {
        const qa = visualQaReadback.safeParse(visualQa)
        if (!qa.success) throw new WorkflowReceiptError(qa.error)
        const { atlas } = qa.data
        if (atlas && (!Array.isArray(pages) || pages.length !== atlas.totalPageCount || !Array.isArray(manifestFiles)
          || !atlas.pages.every(({ artifact }) => manifestFiles.some(entry => isDeepStrictEqual(entry, artifact))))) {
          throw new WorkflowReceiptError()
        }
        metadata.visualQa = qa.data
      }
    }
    const processing = isCustomProcessing(metadata.extensionSnapshot)
    if (processing) {
      const readback = qgisProcessingReadback.safeParse(result?.qgisProcessing)
      if (!readback.success) throw new WorkflowReceiptError(readback.error)
      metadata.qgisProcessing = readback.data
    }
    metadata.imageDigest = result?.imageDigest ??
      imageOf(value, object(value.sandbox), object(value.execution)) ?? metadata.imageDigest
    metadata.randomSeed ??= seedOf(value) ?? seedOf(object(value.execution))
    const assets = new Set(metadata.assetSnapshotDigests)
    for (const candidate of processing ? [] : [value.beforeSnapshotDigest, value.assetSnapshotDigest, value.afterSnapshotDigest]) {
      const parsed = digest.safeParse(candidate)
      if (parsed.success) assets.add(parsed.data)
    }
    metadata.assetSnapshotDigests = [...assets]
    metadata.callId = result?.callId ?? null
    metadata.producerReceiptDigests = result?.receiptDigests ?? []
    metadata.outputsDigest = receiptHash(ports)
    metadata.verifiedFactsDigest = receiptHash(completion.verifiedFacts ?? result?.verifiedFacts ?? [])
  }
  const stepStatus = completion ? 'completed' : 'published'
  const payload = { ...claim, stepStatus, outputArtifacts, metadata }
  const receiptDigest = receiptHash(payload)
  if ((metadata.reduce || isCustomProcessing(metadata.extensionSnapshot)) && !receipt.safeParse({ ...payload, receiptDigest }).success) {
    throw new WorkflowReceiptError()
  }
  const written = db.prepare(`INSERT INTO workflow_step_receipts(run_id,execution_seq,step_id,item_key,revision,attempt,
    tool_name,step_status,input_digest,params_digest,dag_digest,upstream_receipt_digests_json,
    output_artifacts_json,metadata_json,receipt_digest) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(run_id,execution_seq) DO UPDATE SET step_status=excluded.step_status,
      output_artifacts_json=excluded.output_artifacts_json,metadata_json=excluded.metadata_json,receipt_digest=excluded.receipt_digest
    WHERE step_status='published'`)
    .run(claim.runId, claim.executionSeq, claim.stepId, claim.itemKey, claim.revision, claim.attempt, claim.toolName,
      stepStatus, claim.inputDigest, claim.paramsDigest, claim.dagDigest, canonical(claim.upstreamReceiptDigests),
      canonical(outputArtifacts), canonical(metadata), receiptDigest)
  if (written.changes !== 1) throw new WorkflowReceiptError()
  return receiptDigest
}
