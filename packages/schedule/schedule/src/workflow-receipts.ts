/** Host execution evidence. Only completed checkpoints can supply downstream inputs. */
import { createHash } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type {
  CompiledGisWorkflowV2, CompiledWorkflowNode, GisWorkflowV2, WorkflowNodeResult, WorkflowNodeV2,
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
const receipt = z.strictObject({
  runId: z.string(), executionSeq: positive, stepId: z.string(), itemKey: z.string(), revision: positive, attempt: positive,
  toolName: z.string().nullable(), stepStatus: z.enum(['published', 'completed']),
  inputDigest: digest, paramsDigest: digest, dagDigest: digest,
  upstreamReceiptDigests: z.array(digest), outputArtifacts: z.array(file),
  metadata: z.strictObject({
    nodeFingerprint: digest, leaseGeneration: positive, callId: z.string().nullable(),
    producerReceiptDigests: z.array(digest), outputsDigest: digest.nullable(), verifiedFactsDigest: digest.nullable(),
    assetSnapshotDigests: z.array(digest),
    extensionSnapshot: z.strictObject({
      extension_id: z.string(), kind: z.enum(['operator', 'codec']), snapshot_id: digest,
      manifest_sha256: digest, image_profile: z.enum(['cpu', 'sci']),
    }).nullable(),
    batchInputDigest: digest.optional(),
    sampleFingerprint: digest.optional(),
    batchSource: z.string().optional(),
    skippedBatchItems: z.array(z.strictObject({ itemKey: z.string(), code: z.string() })).optional(),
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

const confidential = /(?:password|passwd|secret|credential|token|api[_-]?key|private[_-]?key|authorization|cookie)/iu
const privateText = /(?:^|[\s=,"'])(?:\/|[a-z]:[\\/]|\\\\|~\/|\.\.[\\/]|bearer\s|sk-|ghp_)|:\/\/|-----BEGIN .*PRIVATE KEY/iu

function portableValue(value: JsonValue): JsonValue {
  if (typeof value === 'string') return privateText.test(value) ? '[redacted]' : value
  if (Array.isArray(value)) return value.map(portableValue)
  return value && typeof value === 'object' ? portableFields(value) : value
}

function portableFields(params: Record<string, JsonValue>): Record<string, JsonValue> {
  return Object.fromEntries(Object.entries(params).filter(([key]) => !privateText.test(key))
    .map(([key, value]) => [key, confidential.test(key) ? '[redacted]' : portableValue(value)]))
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
    const { ui: _ui, params, ...node } = plan.node
    return { ...node, params: portableFields(params), inputPorts: inputPorts(plan) }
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
  skippedBatchItems?: { itemKey: string; code: string }[]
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
 * @returns Immutable input identity for publication and completion.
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
  const recorded = node.kind === 'input' && plan.batch ? {} : portableFields(inputs)
  const artifacts = parents.flatMap(parent => parent.outputArtifacts.map(({ path, sha256 }) => ({ path, sha256 })))
  const next = db.prepare('SELECT coalesce(max(execution_seq),0)+1 AS seq FROM workflow_step_receipts WHERE run_id=?').get(runId)
  return {
    runId, executionSeq: Number(next?.seq), stepId: node.nodeId, itemKey, revision, attempt,
    toolName: node.kind === 'tool' ? node.toolName : null,
    inputDigest: receiptHash({
      inputs, item, artifacts, batchInputDigest, outputTargets, ...(skippedBatchItems?.length && { skippedBatchItems }),
    }),
    paramsDigest: receiptHash(params), dagDigest: graphDigest,
    upstreamReceiptDigests: parents.map(parent => parent.receiptDigest),
    metadata: {
      nodeFingerprint, leaseGeneration, callId: null, producerReceiptDigests: [], outputsDigest: null, verifiedFactsDigest: null,
      assetSnapshotDigests: assetSnapshotDigest === 'none' ? [] : [assetSnapshotDigest],
      extensionSnapshot: plan.extensionBinding ?? null, imageDigest: imageOf(params),
      ...(batchInputDigest !== undefined && { batchInputDigest }),
      ...(sampleFingerprint !== undefined && { sampleFingerprint }),
      ...(batchSource !== undefined && { batchSource }),
      ...(skippedBatchItems?.length && { skippedBatchItems }),
      ...(Object.keys(recorded).length > 0 && { inputBindings: recorded }),
      ...(outputTargets !== undefined && { outputTargets }),
      ...(collectedFrom !== undefined && { collectedFrom }),
      randomSeed: seedOf(params) ?? seedOf(object(params.params)),
    },
  }
}

type Completion = { ports: unknown; result: WorkflowNodeResult | undefined }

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
    metadata.imageDigest = result?.imageDigest ??
      imageOf(value, object(value.sandbox), object(value.execution)) ?? metadata.imageDigest
    metadata.randomSeed ??= seedOf(value) ?? seedOf(object(value.execution))
    const assets = new Set(metadata.assetSnapshotDigests)
    for (const candidate of [value.beforeSnapshotDigest, value.assetSnapshotDigest, value.afterSnapshotDigest]) {
      const parsed = digest.safeParse(candidate)
      if (parsed.success) assets.add(parsed.data)
    }
    metadata.assetSnapshotDigests = [...assets]
    metadata.callId = result?.callId ?? null
    metadata.producerReceiptDigests = result?.receiptDigests ?? []
    metadata.outputsDigest = receiptHash(ports)
    metadata.verifiedFactsDigest = receiptHash(result?.verifiedFacts ?? [])
  }
  const stepStatus = completion ? 'completed' : 'published'
  const receiptDigest = receiptHash({ ...claim, stepStatus, outputArtifacts, metadata })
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
