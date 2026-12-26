/** Host-only workflow calls under the Agent's exclusive between-turn lease. */
import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  batchResultCode, builtinScientificDecodeFormat, gisCapability, nativeReceiptReadbackFile, redactWorkflowText,
} from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { withWorkflowSandbox, type WorkflowSandboxContext } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import {
  assertObjectJsonSchema, JsonSchemaError, validateJsonSchemaValue, type JsonSchemaNode, type ResolvedToolSet, type ToolExecutionSuccess,
} from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import {
  acceptsWorkflowOutputTarget, compileGisWorkflowV2, WorkflowValidationError, type CompiledGisWorkflowV2,
  type CompiledWorkflowNode, type WorkflowBudget, type WorkflowExtensionBinding, type WorkflowExtensionConfig,
} from './workflow-v2.ts'
import {
  qgisProcessingKind, qgisProcessingTool, workflowExtensionIdField, workflowExtensionTool, type WorkflowToolContract,
} from './workflow-contracts.ts'
import type { GisWorkflowV2, WorkflowNodeV2 } from './workflow-types.ts'
import { extractVerifiedFacts, type WorkflowEvidence, type WorkflowFactContext } from './verified-facts.ts'
import { isWorkflowHardFault, WorkflowExecutionError } from './workflow-error.ts'
import type { WorkflowExpectedInput } from './workflow-content.ts'
import { canonicalHash } from './canonical.ts'
import { extensionJsonObject, portableExtensionPath } from './workflow-extension-store.ts'
import { freezeWorkflowExtension } from './workflow-extension.ts'

/** One compiled node. The scheduler supplies only values for the declared incoming ports. */
export interface WorkflowNodeRequest {
  readonly compiled: CompiledGisWorkflowV2
  readonly nodeId: string
  readonly runId: string
  /** Scheduler's live check of the claimed deployment approval. Direct planning calls have no durable claim. */
  readonly checkDeploymentApproval?: () => boolean
  readonly beforeCommit?: WorkflowSandboxContext['beforeCommit']
  /** Receive workspace-relative input identities measured by the sandbox at dispatch. */
  readonly onInputSnapshot?: (path: string, sha256: string, sizeBytes: number) => void
  readonly bindings?: Readonly<Record<string, ToolExecutionSuccess['value']>>
  /** Canonical sample and approved rendered destinations for a table-driven call. */
  readonly batch?: {
    readonly itemKey: string
    readonly outputTargets: Readonly<Record<string, string>>
    /** Workspace-relative path to reverified file or Zarr root and its member hashes. */
    readonly expectedInputs?: Readonly<Record<string, WorkflowExpectedInput>>
  }
  /** Pin captured by the Host when claiming a step. */
  readonly extensionSnapshot?: WorkflowExtensionBinding
}

/** Execution-local output. Only the evidence summary enters the Host log. */
export interface WorkflowNodeResult extends WorkflowEvidence {
  callId: ToolCallId
  nodeFingerprint: string
  /** Pinned scientific image ID reported by the Host sandbox. */
  imageDigest?: string
  value: ToolExecutionSuccess['value']
  /** Scoped measurements carry explicit comparison dimensions in the checkpoint facts digest. */
  verifiedFacts: (WorkflowEvidence['verifiedFacts'][number] & ({ dataset: string; split: string } | { dataset?: never; split?: never }))[]
  /** Ports derived from verified invocation results and approved destinations. */
  outputPorts?: Record<string, ToolExecutionSuccess['value']>
  /** Readback from the native Processing verifier, tied to the approved extension and output files. */
  qgisProcessing?: {
    artifactSha256: string
    outputs: { path: string; crs: string; layer: string; featureCount: number }[]
  }
}

/** Metadata on exec.toolSet.gisWorkflow, separate from native tool arguments. */
export interface WorkflowInvocation {
  readonly workflowId: string
  readonly runId: string
  readonly nodeId: string
  readonly revision: number
  readonly toolName: string
  readonly nodeFingerprint: string
  readonly assetSnapshotDigest: string
  readonly resourceClass: WorkflowToolContract['resourceClass']
  readonly budget: WorkflowBudget
  readonly pluginId: string
  readonly sideEffects: WorkflowToolContract['sideEffects']
  readonly authScope: WorkflowToolContract['authScope']
  readonly inputPorts: readonly string[]
  readonly itemKey?: string
  readonly expectedInputs?: Readonly<Record<string, WorkflowExpectedInput>>
  readonly extensionBinding?: WorkflowExtensionBinding
  /** Workbench guard only. @param lifetime - Aborted when the authorizing preset unloads. */
  confirmPolicy(lifetime: AbortSignal): void
}

declare module '@deepseek-ai/dsh-tools' {
  interface ResolvedToolSet {
    /** Present only on workflow calls from the GIS planning service. */
    readonly gisWorkflow?: WorkflowInvocation
  }
}

interface Activation {
  workflowAdmission(agent: Agent, pluginId: string, name: string, toolSet: ResolvedToolSet,
    signal: AbortSignal): Promise<(() => boolean) | undefined>
}

/** An authorized tool property and its editability in the observed graph. */
export interface WorkflowParameterField {
  name: string
  type?: JsonSchemaNode['type']
  enum?: JsonSchemaNode['enum']
  const?: JsonSchemaNode['const']
  description?: string
  default?: JsonSchemaNode['default']
  constraints?: Pick<JsonSchemaNode, 'oneOf' | 'items' | 'properties' | 'required' | 'additionalProperties'>
  required: boolean
  wired: boolean
  frozen: boolean
}

function describeFields(node: Extract<WorkflowNodeV2, { kind: 'tool' }>, schema: Record<string, unknown>,
  incoming: ReadonlySet<string>): WorkflowParameterField[] {
  // Rollback dispatch translates two workflow-only fields into the native target.
  if (node.toolName === 'gis.asset.rollback') return []
  try {
    assertObjectJsonSchema(schema)
  } catch (error) {
    if (error instanceof JsonSchemaError) return []
    throw error
  }
  const binding = node.extensionBinding
  const frozen = new Set(binding ? ['snapshot_id', 'expected_manifest_sha256', workflowExtensionIdField(binding.kind)] : [])
  if (binding && node.toolName === qgisProcessingTool) frozen.add('algorithmId')
  const required = new Set(schema.required)
  return Object.entries(schema.properties ?? {}).map(([name, property]) => {
    const { type, enum: choices, const: constant, description, default: fallback,
      title: _title, examples: _examples, ...constraints } = structuredClone(property)
    return {
      name, required: required.has(name),
      wired: incoming.has(name) || (binding?.kind === 'operator' && name === 'inputs' && incoming.has('input')),
      frozen: constant !== undefined || frozen.has(name),
      ...(type !== undefined && { type }), ...(choices !== undefined && { enum: choices }),
      ...(constant !== undefined && { const: constant }), ...(description !== undefined && { description }),
      ...(fallback !== undefined && { default: fallback }), ...(Object.keys(constraints).length > 0 && { constraints }),
    }
  })
}

/**
 * Read the declaration of each currently executable workflow tool for the Session's editor.
 * @param ctx - Host context with tools and GIS activation.
 * @param agent - Live Agent owning the reviewed run.
 * @param workflow - Reviewed graph or validated draft.
 * @param signal - Lifetime of the read.
 * @returns Detached parameter fields by node ID. Unavailable declarations are omitted.
 */
export async function describeWorkflowParameters(ctx: Context, agent: Agent, workflow: GisWorkflowV2,
  signal: AbortSignal): Promise<ReadonlyMap<string, WorkflowParameterField[]>> {
  const result = new Map<string, WorkflowParameterField[]>()
  const activation = ctx.get('gisPluginActivation') as Activation | undefined
  const modelSelection = agent.model.current()
  if (!activation?.workflowAdmission || !modelSelection || ctx.agents.get(agent.id) !== agent ||
    !workflow.nodes.some(node => node.kind === 'tool' && node.enabled !== false)) return result
  return ctx.agents.withInitiator(agent, async () => {
    const resolved = await ctx.tools.resolve({ agent, modelSelection, signal })
    try {
      const incoming = Map.groupBy(workflow.edges, edge => edge.toNodeId)
      const routes = new Map<string, (() => boolean) | undefined>()
      for (const node of workflow.nodes) {
        if (node.kind !== 'tool' || node.enabled === false) continue
        const { toolName } = node
        const pluginId = gisCapability(toolName)?.id ?? workflowExtensionTool(toolName, node.params)?.pluginId
        if (!pluginId || !ctx.tools.executable(toolName, agent, resolved)) continue
        const key = `${pluginId}:${toolName}`
        if (!routes.has(key)) routes.set(key, await activation.workflowAdmission(agent, pluginId, toolName, resolved, signal))
        const tool = ctx.tools.executable(toolName, agent, resolved)
        if (!tool || !routes.get(key)?.()) continue
        const fields = describeFields(node, tool.parameters, new Set(incoming.get(node.nodeId)?.map(edge => edge.toPort)))
        if (fields.length > 0) result.set(node.nodeId, fields)
      }
      return result
    } finally {
      resolved.dispose()
    }
  })
}

interface ReadbackFilesystem {
  resolve(path: string, options: { cwd?: string; signal: AbortSignal }): Promise<object>
  processPath(target: object): string
  fileUrl(target: object): string
  contains(parent: object, child: object): boolean
  lstat(path: string, options: { cwd: string }, signal: AbortSignal): Promise<{ type: string; version: string } | undefined>
  readBytes(target: object, signal: AbortSignal, maxBytes: number): Promise<Uint8Array>
  stat(target: object, signal: AbortSignal): Promise<{ type: string; version: string; size?: number } | undefined>
}

function approvedTargets(compiled: CompiledGisWorkflowV2, plan: CompiledWorkflowNode,
  { itemKey, outputTargets }: NonNullable<WorkflowNodeRequest['batch']>) {
  const nodes = new Map(compiled.nodePlans.map(node => [node.node.nodeId, node]))
  const ancestors = new Set(plan.incoming.map(edge => edge.fromNodeId))
  const outputs = []
  for (const id of ancestors) {
    const parent = nodes.get(id)
    if (!parent) throw new WorkflowExecutionError('INVALID_NODE')
    for (const edge of parent.incoming) ancestors.add(edge.fromNodeId)
    const sample = parent.batch?.samples.find(value => value.itemKey === itemKey)
    if (sample) outputs.push(sample.outputs)
  }
  if (!outputs.length) throw new WorkflowExecutionError('INVALID_BINDINGS')
  for (const [parameter, path] of Object.entries(outputTargets)) {
    if (!acceptsWorkflowOutputTarget(plan, parameter) ||
      !outputs.some(values => values[parameter] === path || values[`${plan.node.nodeId}-${parameter}`] === path)) {
      throw new WorkflowExecutionError('INVALID_BINDINGS')
    }
  }
  return outputTargets
}

function prepare({ compiled, nodeId, runId, bindings = {}, batch, extensionSnapshot }: WorkflowNodeRequest,
  extensions?: WorkflowExtensionConfig) {
  const plan = compiled.nodePlans.find(item => item.node.nodeId === nodeId)
  if (!plan || plan.node.kind !== 'tool' || plan.node.enabled === false ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(runId)) throw new WorkflowExecutionError('INVALID_NODE')
  const { toolName } = plan.node
  if (!plan.workflowContract) throw new WorkflowExecutionError('UNDECLARED_WORKFLOW_CONTRACT')
  let current: CompiledGisWorkflowV2
  try {
    current = compileGisWorkflowV2(compiled.workflow, { extensions, requireFrozenExtensions: true })
  } catch (cause) {
    if (cause instanceof WorkflowValidationError) {
      if (cause.diagnostic.code === 'UNDECLARED_WORKFLOW_CONTRACT') {
        throw new WorkflowExecutionError('UNDECLARED_WORKFLOW_CONTRACT', { cause })
      }
      if (cause.diagnostic.toolName && (workflowExtensionTool(cause.diagnostic.toolName,
        cause.diagnostic.nodeId === nodeId ? plan.node.params : undefined) ||
        (cause.diagnostic.toolName === qgisProcessingTool && cause.diagnostic.nodeId === nodeId && plan.extensionBinding))) {
        throw new WorkflowExecutionError('APPROVAL_DIGEST_MISMATCH', { cause })
      }
    }
    throw new WorkflowExecutionError('INVALID_NODE', { cause })
  }
  const checked = current.nodePlans.find(item => item.node.nodeId === nodeId)
  if (checked?.workflowContract && !isDeepStrictEqual(checked.workflowContract, plan.workflowContract)) {
    throw new WorkflowExecutionError('INVALID_WORKFLOW_CONTRACT')
  }
  if (!checked || checked.node.kind !== 'tool' || !checked.workflowContract ||
    !isDeepStrictEqual(checked, plan) || !isDeepStrictEqual(current.approvalDigests, compiled.approvalDigests)) {
    throw new WorkflowExecutionError(workflowExtensionTool(toolName, plan.node.params) ? 'APPROVAL_DIGEST_MISMATCH' : 'INVALID_NODE')
  }
  if ((extensionSnapshot !== undefined || batch !== undefined) && !isDeepStrictEqual(extensionSnapshot, checked.extensionBinding)) {
    throw new WorkflowExecutionError('APPROVAL_DIGEST_MISMATCH')
  }
  if (Object.keys(bindings).length !== checked.incoming.length ||
    checked.incoming.some(edge => !Object.hasOwn(bindings, edge.toPort) || bindings[edge.toPort] == null)) {
    throw new WorkflowExecutionError('INVALID_BINDINGS')
  }
  const { workflowId, revision, assetSnapshotDigest, budget } = current.workflow
  const invocation = {
    workflowId, runId, nodeId, revision, toolName, assetSnapshotDigest, budget,
    nodeFingerprint: checked.nodeFingerprint, resourceClass: checked.workflowContract.resourceClass,
    ...(batch && { itemKey: batch.itemKey }),
    ...(batch?.expectedInputs && { expectedInputs: batch.expectedInputs }),
    ...(checked.extensionBinding && { extensionBinding: checked.extensionBinding }),
  }
  const params = batch ? { ...checked.node.params, ...approvedTargets(current, checked, batch) } : checked.node.params
  const node = { ...checked.node, params }
  return { invocation, contract: checked.workflowContract, params, bindings, node }
}

function referencePath(value: ToolExecutionSuccess['value'] | undefined): string {
  const path = typeof value === 'string' ? value :
    value && typeof value === 'object' && !Array.isArray(value) ? value.path : undefined
  if (typeof path !== 'string') throw new WorkflowExecutionError('INVALID_BINDINGS')
  return path
}

function extensionArguments(node: Extract<CompiledWorkflowNode['node'], { kind: 'tool' }>,
  bindings: NonNullable<WorkflowNodeRequest['bindings']>, extensions: WorkflowExtensionConfig | undefined) {
  const { input, inputs, input_path } = bindings
  if (input_path !== undefined) node.params = { ...node.params, input_path: referencePath(input_path) }
  if (input !== undefined) {
    const path = referencePath(input)
    node.params = node.toolName === qgisProcessingTool ? { ...node.params, input: path } : { ...node.params, inputs: { source: path } }
  }
  if (inputs !== undefined) {
    if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) throw new WorkflowExecutionError('INVALID_BINDINGS')
    const paths = Object.fromEntries(Object.entries(inputs).map(([alias, value]) => [alias, referencePath(value)]))
    node.params = { ...node.params, inputs: paths }
  }
  try {
    freezeWorkflowExtension(node, extensions, true, false, 'execution')
  } catch (cause) {
    if (cause instanceof WorkflowValidationError) {
      throw new WorkflowExecutionError(cause.diagnostic.path === 'extensionBinding' ? 'APPROVAL_DIGEST_MISMATCH' : 'INVALID_BINDINGS',
        { cause })
    }
    throw cause
  }
  if (node.toolName === qgisProcessingTool) {
    const { expected_manifest_sha256: _approvalPin, ...nativeParams } = node.params
    return nativeParams
  }
  return node.params
}

function pathArgument(value: ToolExecutionSuccess['value'], schema: JsonSchemaNode): ToolExecutionSuccess['value'] {
  if (!value || typeof value !== 'object' || !validateJsonSchemaValue(schema, value).length) return value
  if (Array.isArray(value)) {
    if (schema.items) {
      const item = schema.items
      const paths = value.map(entry => pathArgument(entry, item))
      if (!validateJsonSchemaValue(schema, paths).length) return paths
    }
  } else if (typeof value.path === 'string' && !validateJsonSchemaValue(schema, value.path).length) {
    return value.path
  }
  return value
}

function toolArguments(toolName: string, params: Record<string, ToolExecutionSuccess['value']>,
  bindings: NonNullable<WorkflowNodeRequest['bindings']>, schema: Record<string, unknown>) {
  if (toolName === 'gis.asset.rollback') {
    return JSON.stringify({ target: params.targetGeneration ?? params.targetDigest })
  }
  const args = { ...params, ...bindings }
  if (toolName === 'gis_format_decode' && bindings.input_path !== undefined) {
    return JSON.stringify({ ...args, input_path: referencePath(bindings.input_path) })
  }
  if (toolName === 'map.statistics.chart' && Object.hasOwn(args, 'sourcePath')) {
    const { source, sourcePath, ...rest } = args
    if (!source || typeof source !== 'object' || Array.isArray(source)) throw new WorkflowExecutionError('INVALID_BINDINGS')
    const artifact = bindings.sourcePath
    const sha256 = artifact && typeof artifact === 'object' && !Array.isArray(artifact) ? artifact.sha256 : undefined
    if (source.sha256 !== undefined && sha256 !== undefined && source.sha256 !== sha256) {
      throw new WorkflowExecutionError('INVALID_BINDINGS')
    }
    return JSON.stringify({ ...rest, source: {
      ...source, path: referencePath(sourcePath), ...(typeof sha256 === 'string' && { sha256 }),
    } })
  }
  if (Object.values(bindings).some(value => value !== null && typeof value === 'object')) {
    assertObjectJsonSchema(schema)
    for (const [name, value] of Object.entries(bindings)) {
      const property = schema.properties?.[name]
      if (property) args[name] = pathArgument(value, property)
    }
  }
  return JSON.stringify(args)
}

const decodedFiles = z.array(z.strictObject({
  path: z.string().refine(portableExtensionPath), size_bytes: z.int().positive(), sha256: z.string().regex(/^[a-f0-9]{64}$/u),
})).max(128)
const extensionReceipt = z.object({
  extension_id: z.string(), snapshot_id: z.string(), manifest_sha256: z.string(), image: z.enum(['cpu', 'sci']),
  value: extensionJsonObject,
  files: decodedFiles,
  sandbox: z.object({
    backend: z.enum(['L1_BWRAP', 'L1_OCI']), exitCode: z.literal(0), network: z.literal('none'), readback_verified: z.literal(true),
  }),
})

const builtinDecodeReceipt = z.strictObject({
  format: z.string(), value: extensionJsonObject, files: decodedFiles.length(1), image: z.literal('sci'),
  sandbox: z.strictObject({ backend: z.literal('L1_OCI'), image: z.literal('gis-oci-sci:v9'), exitCode: z.literal(0),
    network: z.literal('none'), readback_verified: z.literal(true), durationMs: z.int().nonnegative() }),
})

function builtinDecodeEvidence(value: unknown, format: string, params: Record<string, unknown>, itemKey: string | undefined):
  WorkflowEvidence & Pick<WorkflowNodeResult, 'outputPorts' | 'verifiedFacts'> {
  const parsed = builtinDecodeReceipt.safeParse(value)
  const file = parsed.data?.files[0]
  if (!parsed.success || !file || parsed.data.format !== format) throw new WorkflowExecutionError('TOOL_FAILED')
  const { output_dir, output_path } = params
  const receiptDigest = canonicalHash(value)
  const item = itemKey === undefined ? {} : { itemKey }
  let artifact: { path: string; sha256: string; sizeBytes: number } | undefined
  if (output_dir !== undefined || output_path !== undefined) {
    if (!(typeof output_dir === 'string' ? file.path.startsWith(output_dir + '/') : file.path === output_path)) {
      throw new WorkflowExecutionError('TOOL_FAILED')
    }
    artifact = { path: file.path, sha256: file.sha256, sizeBytes: file.size_bytes }
  }
  const ref = artifact && { ...artifact, kind: 'artifact_ref', receiptDigest, ...item }
  return {
    verified: true, sources: ['value'], verifiedFacts: [], artifacts: artifact ? [artifact] : [], receiptDigests: [receiptDigest],
    outputPorts: { files: ref ? [ref] : [], ...(ref && { artifact_ref: ref }), receipt_ref: { kind: 'receipt_ref', receiptDigest, ...item } },
  }
}

const metricText = z.string().refine(value => value.trim().length > 0 && value.isWellFormed())
const extensionMetric = z.strictObject({
  dataset: metricText, split: metricText, name: metricText, definition: metricText,
  unit: metricText, formulaVersion: metricText, sourceField: metricText,
})
const batchDimensions = z.object({ dataset: metricText, split: metricText })
const batchMetric = extensionMetric.omit({ dataset: true, split: true }).extend({ scope: z.literal('batch') })
const extensionMetrics = z.array(z.union([extensionMetric, batchMetric]))
const measurement = z.union([z.number(), z.boolean()])

// Dotted fields resolve only against the verified payload. A batch declaration takes both labels from its approved key.
function readMetricFacts(payload: z.output<typeof extensionJsonObject>, itemKey?: string,
  fileHash?: string): WorkflowNodeResult['verifiedFacts'] {
  const { metricFacts, ...readback } = payload
  if (metricFacts === undefined) return []
  const readbackHash = fileHash ?? canonicalHash(payload)
  const parsed = extensionMetrics.safeParse(metricFacts)
  if (!parsed.success) throw new WorkflowExecutionError('TOOL_FAILED', { cause: parsed.error })
  const dimensions = itemKey?.startsWith('{') ? batchDimensions.safeParse(JSON.parse(itemKey)) : undefined
  const facts: WorkflowNodeResult['verifiedFacts'] = []
  for (const metric of parsed.data) {
    const raw = metric.sourceField.split('.').reduce<unknown>((value, key) =>
      key && value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, key)
        ? (value as Record<string, unknown>)[key] : undefined, readback)
    const value = measurement.safeParse(raw)
    if (!value.success) throw new WorkflowExecutionError('TOOL_FAILED', { cause: value.error })
    const reading = { value: value.data, readbackHash, sources: ['value' as const] }
    if ('scope' in metric) {
      const { scope: _batch, ...fields } = metric
      if (dimensions?.success) facts.push({ ...fields, ...dimensions.data, ...reading })
    } else facts.push({ ...metric, ...reading })
  }
  return facts
}

function extensionEvidence(value: unknown, binding: WorkflowExtensionBinding,
  params: Record<string, unknown>, itemKey: string | undefined):
  WorkflowEvidence & Pick<WorkflowNodeResult, 'outputPorts' | 'verifiedFacts'> {
  const parsed = extensionReceipt.safeParse(value)
  if (!parsed.success) throw new WorkflowExecutionError('TOOL_FAILED')
  const { extension_id, snapshot_id, manifest_sha256, image, files } = parsed.data
  if (extension_id !== binding.extension_id || snapshot_id !== binding.snapshot_id ||
    manifest_sha256 !== binding.manifest_sha256 || image !== binding.image_profile) {
    throw new WorkflowExecutionError('APPROVAL_DIGEST_MISMATCH')
  }
  const { output_dir, output_path } = params
  const artifacts = files.flatMap(({ path, sha256, size_bytes }) =>
    (typeof output_dir === 'string' && path.startsWith(output_dir + '/') || path === output_path)
      ? [{ path, sha256, sizeBytes: size_bytes }] : [])
  const receiptDigest = canonicalHash(value)
  const item = itemKey === undefined ? {} : { itemKey }
  const artifactRefs = artifacts.map(artifact => ({ ...artifact, kind: 'artifact_ref', receiptDigest, ...item }))
  const [artifact] = artifactRefs
  return {
    verified: true, sources: ['value'], verifiedFacts: readMetricFacts(parsed.data.value, itemKey), artifacts, receiptDigests: [receiptDigest],
    outputPorts: {
      files: artifactRefs,
      ...(artifact && artifactRefs.length === 1 && { artifact_ref: artifact }),
      receipt_ref: { kind: 'receipt_ref', receiptDigest, extension_id, snapshot_id, manifest_sha256, ...item },
    },
  }
}

const processingDigest = z.string().regex(/^[a-f0-9]{64}$/u)
const processingReadback = z.object({ crs: z.string().min(1), layer: z.string().min(1), featureCount: z.int().nonnegative() })
const processingFile = z.object({ sha256: processingDigest, sizeBytes: z.int().positive() })
const processingPath = z.string().refine(portableExtensionPath)
const processingOutput = z.union([
  processingReadback.extend({ ...processingFile.shape, path: processingPath, mode: z.literal('single').optional(), files: z.never().optional() }),
  z.object({ path: processingPath, mode: z.literal('directory'), sizeBytes: z.int().positive(),
    files: z.array(z.object({ relative_path: processingPath, sha256: processingDigest, bytes: z.int().positive(),
      format: z.literal('gpkg'), readback: processingReadback })).min(1).max(128) }),
])
const processingReceipt = z.object({
  tool: z.literal(qgisProcessingTool), success: z.literal(true), algorithmId: qgisProcessingKind,
  callId: z.string(), sessionId: z.string(), extension_id: z.string(), snapshot_id: processingDigest,
  manifest_sha256: processingDigest, assetSnapshotDigest: processingDigest, artifact_kind: qgisProcessingKind,
  artifact_sha256: processingDigest, recipeSha256: processingDigest, recipeId: z.null(), parametersHash: processingDigest,
  backend: z.object({ providerId: z.literal('qgis-processing'), identity: processingDigest, schemaHash: processingDigest }),
  qc: z.object({ status: z.literal('PASS') }), scientificValidation: z.literal('UNVERIFIED'),
  input: z.object({ path: processingPath, layer: z.string(), sha256: processingDigest }), output: processingOutput,
})

function processingEvidence(value: unknown, binding: WorkflowExtensionBinding, params: Record<string, unknown>,
  { sessionId, callId }: WorkflowFactContext, itemKey: string | undefined):
  WorkflowEvidence & Pick<WorkflowNodeResult, 'outputPorts' | 'qgisProcessing' | 'verifiedFacts'> {
  const parsed = processingReceipt.safeParse(value)
  if (!parsed.success) throw new WorkflowExecutionError('TOOL_FAILED')
  const row = parsed.data
  const { extension_id, snapshot_id, manifest_sha256, kind } = binding
  if (row.extension_id !== extension_id || row.snapshot_id !== snapshot_id || row.assetSnapshotDigest !== snapshot_id ||
    row.manifest_sha256 !== manifest_sha256 || row.artifact_kind !== kind || row.algorithmId !== kind) {
    throw new WorkflowExecutionError('APPROVAL_DIGEST_MISMATCH')
  }
  const { input, output } = row
  if (row.sessionId !== sessionId || row.callId !== callId || row.artifact_sha256 !== row.recipeSha256 ||
    input.path !== params.input || input.layer !== params.layer || output.path !== params.output) {
    throw new WorkflowExecutionError('TOOL_FAILED')
  }
  const files = output.mode === 'directory' ? output.files.map(({ relative_path, sha256, bytes, readback }) =>
    ({ path: `${output.path}/${relative_path}`, sha256, sizeBytes: bytes, ...readback })) : [output]
  if (new Set(files.map(file => file.path.toLowerCase())).size !== files.length ||
    files.some(file => !/\.gpkg$/iu.test(file.path)) || files.reduce((size, file) => size + file.sizeBytes, 0) !== output.sizeBytes) {
    throw new WorkflowExecutionError('TOOL_FAILED')
  }
  const outputs = files.map(({ path, crs, layer, featureCount }) => ({ path, crs, layer, featureCount }))
  const artifacts = files.map(({ path, sha256, sizeBytes, crs, layer, featureCount }) => ({
    path, sha256, sizeBytes, crs, layer, metadata: { featureCount },
  }))
  const receiptDigest = canonicalHash(value)
  const item = itemKey === undefined ? {} : { itemKey }
  const refs = artifacts.map(artifact => ({ ...artifact, kind: 'artifact_ref', receiptDigest, ...item }))
  const [single] = refs
  return {
    verified: true, sources: ['value'], verifiedFacts: [], artifacts, receiptDigests: [receiptDigest],
    qgisProcessing: { artifactSha256: row.artifact_sha256, outputs },
    outputPorts: {
      output: output.mode === 'directory' ? null : single ?? null, files: refs,
      receipt_ref: { kind: 'receipt_ref', receiptDigest, extension_id, snapshot_id, manifest_sha256, artifact_kind: kind, ...item },
    },
  }
}

async function readNativeEvidence(ctx: Context, agent: Agent, value: unknown, context: WorkflowFactContext,
  plugin: string, ramMiB: number, signal: AbortSignal) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return
  const file = nativeReceiptReadbackFile(value as Record<string, unknown>, {
    tool: context.toolName, plugin, callId: context.callId, sessionId: context.sessionId,
  })
  return readEvidenceFile(ctx, agent, file, ramMiB, signal)
}

async function readEvidenceFile(ctx: Context, agent: Agent, file: { path: string; maxBytes: number } | undefined,
  ramMiB: number, signal: AbortSignal) {
  const fs = ctx.get('fs') as ReadbackFilesystem | undefined
  const cwd = agent.session.header.cwd
  if (!file || !fs || cwd === undefined || file.maxBytes > ramMiB * 1024 * 1024) return
  try {
    const root = await fs.resolve(cwd, { signal })
    const rootPath = fs.processPath(root)
    const target = await fs.resolve(file.path, { cwd: rootPath, signal })
    const uri = fs.fileUrl(root).replace(/\/$/u, '') + '/' + file.path.split('/').map(encodeURIComponent).join('/')
    if (!fs.contains(root, target) || new URL(fs.fileUrl(target)).pathname !== new URL(uri).pathname) return
    const before = await fs.lstat(file.path, { cwd: rootPath }, signal)
    if (before?.type !== 'file') return
    const data = await fs.readBytes(target, signal, file.maxBytes)
    const after = await fs.stat(target, signal)
    if (after?.type === 'file' && after.version === before.version && after.size === data.byteLength) return data
  } catch (_unavailable) {
    // Missing or unreadable supplemental evidence yields an explicit unverified result.
    signal.throwIfAborted()
  }
}

const validationRecord = z.object({
  dataset: processingDigest, split: processingDigest, unit: metricText, scheme: z.literal('spatial_block'),
  metrics: z.looseObject({ rmse: z.number().nonnegative(), mae: z.number().nonnegative(), bias: z.number() }),
})

async function interpolationFacts(ctx: Context, agent: Agent, payload: z.output<typeof extensionJsonObject>,
  directory: unknown, ramMiB: number, signal: AbortSignal) {
  if (typeof directory !== 'string' || !portableExtensionPath(directory) || payload.validation !== directory + '/validation.json')
    throw new WorkflowExecutionError('TOOL_FAILED')
  const bytes = await readEvidenceFile(ctx, agent, { path: payload.validation, maxBytes: 2 ** 20 }, ramMiB, signal)
  signal.throwIfAborted()
  if (!bytes || createHash('sha256').update(bytes).digest('hex') !== payload.validationSha256)
    throw new WorkflowExecutionError('TOOL_FAILED')
  const record = validationRecord.parse(JSON.parse(Buffer.from(bytes).toString('utf8')))
  const cv = z.object({ unit: metricText, metrics: validationRecord.shape.metrics }).parse(payload.cv)
  const metrics = z.array(extensionMetric).length(3).parse(payload.metricFacts)
  const names = new Set(['bias', 'mae', 'rmse'])
  if (record.unit !== cv.unit || !isDeepStrictEqual(record.metrics, cv.metrics) ||
    metrics.some(m => !names.delete(m.name) || m.sourceField !== 'cv.metrics.' + m.name || m.unit !== record.unit
      || m.dataset !== record.dataset || m.split !== record.split)) throw new WorkflowExecutionError('TOOL_FAILED')
  return readMetricFacts(payload, undefined, payload.validationSha256)
}

async function dispatch(ctx: Context, agent: Agent, request: WorkflowNodeRequest, callId: ToolCallId,
  signal: AbortSignal, extensions?: WorkflowExtensionConfig): Promise<WorkflowNodeResult> {
  signal.throwIfAborted()
  const { checkDeploymentApproval } = request
  if (checkDeploymentApproval?.() === false) throw new WorkflowExecutionError('APPROVAL_DIGEST_MISMATCH')
  const { invocation, contract, params, bindings, node } = prepare(request, extensions)
  const { toolName, nodeFingerprint, assetSnapshotDigest } = invocation
  const processing = toolName === qgisProcessingTool && invocation.extensionBinding !== undefined
  const capability = gisCapability(toolName)
  const pluginId = capability?.id ?? workflowExtensionTool(toolName, params)?.pluginId
  const activation = ctx.get('gisPluginActivation') as Activation | undefined
  if (!pluginId || !activation?.workflowAdmission) throw new WorkflowExecutionError('UNADMITTED_PLUGIN')
  const modelSelection = agent.model.current()
  if (!modelSelection) throw new WorkflowExecutionError('SESSION_UNAVAILABLE')
  const resolved = await ctx.tools.resolve({ agent, modelSelection, signal })
    .catch((cause: unknown) => { throw new WorkflowExecutionError('ACTIVATION_DENIED', { cause }) })
  try {
    const tool = ctx.tools.executable(toolName, agent, resolved)
    if (!tool) throw new WorkflowExecutionError('UNADMITTED_PLUGIN')
    let effectiveParams = invocation.extensionBinding ? extensionArguments(node, bindings, extensions) : params
    const args = invocation.extensionBinding ? JSON.stringify(effectiveParams) : toolArguments(toolName, params, bindings, tool.parameters)
    let builtinFormat: string | undefined
    if (toolName === 'gis_format_decode' && !invocation.extensionBinding) {
      effectiveParams = extensionJsonObject.parse(JSON.parse(args))
      builtinFormat = builtinScientificDecodeFormat(effectiveParams)
      if (!builtinFormat) throw new WorkflowExecutionError('APPROVAL_DIGEST_MISMATCH')
    }
    const active = await activation.workflowAdmission(agent, pluginId, toolName, resolved, signal)
      .catch((cause: unknown) => { throw new WorkflowExecutionError('ACTIVATION_DENIED', { cause }) })
    if (!active?.()) throw new WorkflowExecutionError('ACTIVATION_DENIED')
    let grant: AbortSignal | undefined
    const admission = { checked: false, activationDenied: false, approvalDenied: false }
    // The pipeline calls recheck immediately before its final guard pass. A missing
    // workbench, a revoked route or an unloaded preset cannot authorize a body.
    const toolSet: ResolvedToolSet = Object.freeze({
      ...resolved,
      gisWorkflow: Object.freeze({
        ...invocation, pluginId, sideEffects: contract.sideEffects, authScope: contract.authScope,
        inputPorts: Object.freeze(contract.inputs.map(port => port.name)),
        confirmPolicy(lifetime: AbortSignal) { grant = lifetime },
      }),
      async recheck(name: string, control: AbortSignal) {
        admission.activationDenied = name !== toolName
          || (resolved.recheck !== undefined && !await resolved.recheck(name, control)) || !active()
        admission.approvalDenied = checkDeploymentApproval?.() === false
        admission.checked = grant?.aborted === false && !admission.activationDenied && !admission.approvalDenied
        return admission.checked
      },
    })
    let imageDigest: string | undefined
    const { results } = await withWorkflowSandbox({
      ...(invocation.expectedInputs && { expectedInputs: invocation.expectedInputs }),
      budget: invocation.budget, runId: invocation.runId, signal, ...(request.beforeCommit && { beforeCommit: request.beforeCommit }),
      onInputSnapshot(root, path, sha256, sizeBytes) {
        if (request.onInputSnapshot && root === agent.session.header.cwd) request.onInputSnapshot(path, sha256, sizeBytes)
      },
      onImageDigest: (digest) => { imageDigest = digest },
    }, () => ctx.tools.execute({
      agent, signal, toolSet, maxParallelToolCalls: 1,
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: args }],
    }))
    signal.throwIfAborted()
    const [reply] = results
    if (admission.approvalDenied) throw new WorkflowExecutionError('APPROVAL_DIGEST_MISMATCH')
    if (!admission.checked) {
      if (admission.activationDenied || !active()) throw new WorkflowExecutionError('ACTIVATION_DENIED')
      throw new WorkflowExecutionError('POLICY_DENIED')
    }
    if (results.length !== 1 || reply?.callId !== callId) throw new WorkflowExecutionError('TOOL_FAILED')
    if (reply.result.isError) {
      const { error } = reply.result
      const code = error.info?.code
      if (code !== undefined && isWorkflowHardFault(code)) {
        throw new WorkflowExecutionError(code, { cause: error })
      }
      throw new WorkflowExecutionError('TOOL_FAILED', { cause: error })
    }
    const { value } = reply.result
    const image = imageDigest === undefined ? {} : { imageDigest }
    if (invocation.extensionBinding) {
      const evidence = processing
        ? processingEvidence(value, invocation.extensionBinding, effectiveParams,
          { toolName, sessionId: agent.session.id, callId }, invocation.itemKey)
        : extensionEvidence(value, invocation.extensionBinding, effectiveParams, invocation.itemKey)
      return { callId, nodeFingerprint, value, ...image, ...evidence }
    }
    if (builtinFormat) {
      const evidence = builtinDecodeEvidence(value, builtinFormat, effectiveParams, invocation.itemKey)
      return { callId, nodeFingerprint, value, ...image, ...evidence }
    }
    const code = value && typeof value === 'object' && !Array.isArray(value) ? batchResultCode(toolName, value) : undefined
    if (code !== undefined && isWorkflowHardFault(code)) throw new WorkflowExecutionError(code)
    const cwd = agent.session.header.cwd
    const reprojectOutput = toolName === 'vector.reproject' && cwd !== undefined && typeof params.output === 'string'
      ? { absolutePath: resolve(cwd, params.output), relativePath: params.output } : undefined
    const factContext = { toolName, sessionId: agent.session.id, callId, assetSnapshotDigest, ...(reprojectOutput && { reprojectOutput }) }
    const nativeReadback = await readNativeEvidence(ctx, agent, value, factContext, pluginId, invocation.budget.maxRamMiB, signal)
    signal.throwIfAborted()
    const evidence = extractVerifiedFacts(reply.result, { ...factContext, ...(nativeReadback && { nativeReadback }) })
    if (code) throw new WorkflowExecutionError('TOOL_FAILED')
    if (toolName === 'spatial.interpolate' && evidence.verified && value && typeof value === 'object'
      && !Array.isArray(value) && value.metricFacts !== undefined) {
      const metrics = await interpolationFacts(ctx, agent, value, params.outputDir, invocation.budget.maxRamMiB, signal)
      return { callId, nodeFingerprint, value, ...image, ...evidence, verifiedFacts: [...evidence.verifiedFacts, ...metrics] }
    }
    const projected = reprojectOutput && evidence.artifacts.find(file => file.path === reprojectOutput.relativePath)
    const outputPorts = projected && { output: { path: projected.path, sha256: projected.sha256,
      ...(projected.crs !== undefined && { crs: projected.crs }), ...(projected.layer !== undefined && { layer: projected.layer }) } }
    return { callId, nodeFingerprint, value, ...image, ...evidence, ...(outputPorts && { outputPorts }) }
  } finally {
    resolved.dispose()
  }
}

function logId(value: string | undefined) {
  return value && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/u.test(value) && !/^(?:sk-|bearer-|ghp_)/iu.test(value) ? value : null
}

/**
 * Claim genuine idle time synchronously and record a sanitized terminal outcome.
 * @param ctx - Planning service context.
 * @param agent - Live owner of the Session.
 * @param request - Node and exact incoming bindings.
 * @param signal - Caller and service lifetime cancellation.
 * @param extensions - Trusted store and signing key settings.
 * @returns Native value and recomputed evidence after all tool work settles.
 */
export async function runWorkflowNode(ctx: Context, agent: Agent, request: WorkflowNodeRequest,
  signal: AbortSignal, extensions?: WorkflowExtensionConfig): Promise<WorkflowNodeResult> {
  const start = performance.now()
  const callId = ToolCallId(randomUUID())
  const { compiled, nodeId, runId } = request
  const plan = compiled.nodePlans.find(item => item.node.nodeId === nodeId)
  const { workflowId, revision, assetSnapshotDigest } = compiled.workflow
  const toolName = plan?.node.kind === 'tool' ? plan.node.toolName : undefined
  let outcome: WorkflowNodeResult | undefined
  let failure: WorkflowExecutionError | undefined
  try {
    if (ctx.agents.get(agent.id) !== agent) throw new WorkflowExecutionError('SESSION_UNAVAILABLE')
    let activity: Promise<WorkflowNodeResult>
    try {
      activity = agent.runMaintenance(async (lease) => {
        const control = AbortSignal.any([signal, lease])
        try {
          return await ctx.agents.withInitiator(agent, () => dispatch(ctx, agent, request, callId, control, extensions))
        } catch (cause) {
          if (control.aborted) throw new WorkflowExecutionError('CANCELLED', { cause })
          throw cause
        }
      })
    } catch (cause) {
      throw new WorkflowExecutionError('SESSION_BUSY', { cause })
    }
    outcome = await activity
    return outcome
  } catch (cause) {
    failure = cause instanceof WorkflowExecutionError ? cause : new WorkflowExecutionError('TOOL_FAILED', { cause })
    throw failure
  } finally {
    try {
      ctx.logger('gis.workflow.node').info({
        workflowId: logId(workflowId), runId: logId(runId), nodeId: logId(nodeId), revision,
        toolName: logId(toolName), callId, sessionId: logId(agent.session.id),
        nodeFingerprint: logId(plan?.nodeFingerprint), assetSnapshotDigest: logId(assetSnapshotDigest),
        durationMs: performance.now() - start,
        status: failure?.code ?? (outcome?.verified ? 'SUCCEEDED' : 'UNVERIFIED'),
        verifiedFacts: outcome?.verifiedFacts.map(fact => Object.fromEntries(Object.entries(fact).map(([key, value]) =>
          [key, typeof value === 'string' ? redactWorkflowText(value) : structuredClone(value)]))) ?? [],
        receiptDigests: [...outcome?.receiptDigests ?? []],
      })
    } catch (cause) {
      if (!failure || (!isWorkflowHardFault(failure.code) && failure.code !== 'UNADMITTED_PLUGIN')) {
        throw new WorkflowExecutionError('LOG_FAILED', { cause })
      }
    }
  }
}
