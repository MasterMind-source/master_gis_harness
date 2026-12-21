/** Compile GIS workflow intent and compare canonical node identities across revisions. */
import { compileWorkflowBatch, workflowBatchSlot, type CompiledWorkflowBatch, type BatchOutputOwners } from './workflow-batch.ts'
import { canonicalHash, compare } from './canonical.ts'
import {
  lookupWorkflowToolContract, workflowExtensionIdField, workflowExtensionTool, workflowToolContractSchema, type WorkflowToolContract,
} from './workflow-contracts.ts'
import { gisResourceBudget } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { failWorkflow, resolveWorkflowPorts, type WorkflowPortValue } from './workflow-ports.ts'
import {
  gisWorkflowV2Schema, WorkflowValidationError, type GisWorkflowV2,
  type WorkflowEdgeV2, type WorkflowNodeV2, type WorkflowExtensionBinding,
} from './workflow-schema.ts'
import type { WorkflowApprovalDigests, WorkflowInvalidationReason, WorkflowNodeInvalidation } from './workflow-types.ts'
import { freezeWorkflowExtension } from './workflow-extension.ts'
import type { WorkflowExtensionConfig } from './workflow-extension-store.ts'

export {
  gisWorkflowV2Schema, workflowExtensionBindingSchema, WorkflowValidationError, type GisWorkflowV2, type WorkflowBudget,
  type WorkflowDiagnostic, type WorkflowEdgeV2, type WorkflowNodeV2, type WorkflowExtensionBinding, type WorkflowReduceNode,
} from './workflow-schema.ts'
export {
  resolveWorkflowContent, type WorkflowContent, type WorkflowContentOptions, type WorkflowExpectedInput,
} from './workflow-content.ts'
export { compareWorkflowKeys, workflowBatchSlot } from './workflow-batch.ts'
export type { WorkflowBatchManifest, CompiledWorkflowBatch, CompiledWorkflowSample } from './workflow-batch.ts'
export type { WorkflowExtensionConfig } from './workflow-extension-store.ts'
export type { WorkflowPortValue } from './workflow-ports.ts'
export type { WorkflowApprovalDigests, WorkflowInvalidationReason, WorkflowNodeInvalidation } from './workflow-types.ts'

/** Optional trusted declarations for tools beyond the reviewed catalog. */
export interface WorkflowCompilerOptions {
  /** Resolve a declaration by exact name. Built-in contracts take precedence. */
  lookupToolContract?: (toolName: string) => unknown
  /** Trusted store and public key overrides. Missing settings use the Host environment. */
  extensions?: WorkflowExtensionConfig | undefined
  /** Require persisted snapshots and exact native arguments for every extension node. */
  requireFrozenExtensions?: boolean
  /** Reconstruct historical receipts from persisted bindings without consulting the live extension store. */
  historicalEvidence?: boolean
}

/** The single keyed scope whose checkpoints are collected for a reduce node's input edge. */
export interface CompiledWorkflowReduce {
  readonly fanOutNodeId: string
  readonly batchNodeId: string
}

/** A topologically ordered node with its validated bindings and reuse identity. */
export interface CompiledWorkflowNode {
  readonly node: WorkflowNodeV2
  /** Preflighted collection on an input node. Downstream fan-out locates it through its incoming edge. */
  readonly batch?: CompiledWorkflowBatch
  readonly workflowContract?: WorkflowToolContract
  readonly extensionBinding?: WorkflowExtensionBinding
  readonly incoming: readonly WorkflowEdgeV2[]
  /** Gather the source port's checkpoints across the input edge's fan-out scope. */
  readonly collect?: true
  /** Keyed fan-out and manifest selected for a reduce node. */
  readonly reduce?: CompiledWorkflowReduce
  readonly outputs: Readonly<Record<string, WorkflowPortValue>>
  readonly nodeFingerprint: string
}

/** Check whether a batch can bind an output path without overwriting an input.
 * @param plan - Compiled node with its reviewed tool declaration.
 * @param parameter - Native destination parameter.
 * @returns Whether the reviewed tool can receive the batch's rendered path.
 */
export function acceptsWorkflowOutputTarget(plan: CompiledWorkflowNode, parameter: string): boolean {
  const { node, workflowContract: contract } = plan
  return node.kind === 'tool' && contract?.sideEffects === 'workspace_write' && !contract.inputs.some(port => port.name === parameter) &&
    (contract.outputs.some(port => port.name === parameter) ||
      (/^output(?:$|[A-Z_])/u.test(parameter) && typeof node.params[parameter] === 'string') ||
      ((plan.extensionBinding !== undefined || node.toolName === 'gis_format_decode') &&
        (parameter === 'output_dir' || parameter === 'output_path')))
}

/** Detached, immutable compilation result for a validated workflow. */
export interface CompiledGisWorkflowV2 {
  readonly workflow: GisWorkflowV2
  readonly order: readonly string[]
  readonly nodePlans: readonly CompiledWorkflowNode[]
  readonly approvalDigests: WorkflowApprovalDigests
}

type GraphNode = {
  node: WorkflowNodeV2
  incoming: Map<string, WorkflowEdgeV2>
  outgoing: WorkflowEdgeV2[]
}

function sortedBy<T>(values: readonly T[], key: (value: T) => string): T[] {
  return [...values].sort((a, b) => compare(key(a), key(b)))
}

function executionFields(node: WorkflowNodeV2) {
  return {
    kind: node.kind, enabled: node.enabled ?? true,
    declaredCrs: node.declaredCrs, declaredUnit: node.declaredUnit,
    ...(node.kind === 'tool' && node.extensionBinding && { extensionBinding: node.extensionBinding }),
  }
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) freeze(child)
  }
  return value
}

function orderGraph(workflow: GisWorkflowV2): GraphNode[] {
  const nodes = new Map<string, GraphNode>()
  for (const node of sortedBy(workflow.nodes, node => node.nodeId)) {
    if (nodes.has(node.nodeId)) failWorkflow(node, 'DUPLICATE_NODE_ID')
    nodes.set(node.nodeId, { node, incoming: new Map(), outgoing: [] })
  }
  const edgeIds = new Set<string>()
  for (const edge of sortedBy(workflow.edges, edge => edge.edgeId)) {
    const { edgeId } = edge
    if (edgeIds.has(edgeId)) throw new WorkflowValidationError({ code: 'DUPLICATE_EDGE_ID', edgeId })
    edgeIds.add(edgeId)
    const from = nodes.get(edge.fromNodeId)
    const to = nodes.get(edge.toNodeId)
    if (!from || !to) throw new WorkflowValidationError({ code: 'UNKNOWN_NODE', edgeId, nodeId: from ? edge.toNodeId : edge.fromNodeId })
    if (to.incoming.has(edge.toPort)) failWorkflow(to.node, 'DUPLICATE_INPUT_BINDING', { edgeId, port: edge.toPort })
    to.incoming.set(edge.toPort, edge)
    from.outgoing.push(edge)
  }
  const ready = [...nodes.values()].filter(node => node.incoming.size === 0).map(({ node }) => node.nodeId)
  const remaining = new Map([...nodes].map(([id, node]) => [id, node.incoming.size]))
  const order: GraphNode[] = []
  for (const id of ready) {
    const node = nodes.get(id)
    if (!node) throw new Error('Missing workflow node in topological ordering')
    order.push(node)
    for (const edge of node.outgoing) {
      const count = remaining.get(edge.toNodeId)
      if (count === undefined) throw new Error('Missing workflow edge destination in topological ordering')
      remaining.set(edge.toNodeId, count - 1)
      if (count === 1) ready.push(edge.toNodeId)
    }
  }
  if (order.length !== nodes.size) throw new WorkflowValidationError({ code: 'CYCLE_DETECTED' })
  return order
}

function resolveContract({ node, incoming, outgoing }: GraphNode, options: WorkflowCompilerOptions): WorkflowToolContract | undefined {
  if (node.kind !== 'tool') return
  const reviewed = lookupWorkflowToolContract(node.toolName, node.params)
  // Keep the persisted approval identity for existing literal-only extension calls.
  const extension = workflowExtensionTool(node.toolName, node.params)
  if (reviewed && (extension?.kind === 'operator' || extension?.kind === 'codec') &&
    !incoming.size && outgoing.every(edge => edge.fromPort === 'result')) {
    return { ...reviewed, contractVersion: '0.1.0', inputs: [], outputs: reviewed.outputs.filter(port => port.name === 'result') }
  }
  if (!reviewed && node.toolName === 'gis_ext_qgis_processing.run') {
    failWorkflow(node, 'INVALID_WORKFLOW', { path: 'params.algorithmId' })
  }
  const declared = reviewed ?? options.lookupToolContract?.(node.toolName)
  if (declared === undefined) failWorkflow(node, 'UNDECLARED_WORKFLOW_CONTRACT')
  const parsed = workflowToolContractSchema.safeParse(declared)
  if (!parsed.success) failWorkflow(node, 'INVALID_WORKFLOW_CONTRACT', { path: parsed.error.issues[0]?.path.join('.') ?? '' })
  if (parsed.data.toolName !== node.toolName) failWorkflow(node, 'INVALID_WORKFLOW_CONTRACT', { path: 'toolName' })
  return parsed.data
}

/**
 * Compile a deterministic DAG with declared ports and authenticate any extension snapshots.
 * @param input - Decoded version 2 workflow JSON.
 * @param options - Trusted contract lookup and extension store settings.
 * @returns A validated plan and approval digests. Throws WorkflowValidationError on refusal.
 */
export function compileGisWorkflowV2(input: unknown, options: WorkflowCompilerOptions = {}): CompiledGisWorkflowV2 {
  const parsed = gisWorkflowV2Schema.safeParse(input)
  if (!parsed.success) {
    throw new WorkflowValidationError({ code: 'INVALID_WORKFLOW', path: parsed.error.issues[0]?.path.join('.') ?? '' })
  }
  const workflow = parsed.data
  if (workflow.nodes.length > workflow.budget.maxNodes) {
    throw new WorkflowValidationError({ code: 'BUDGET_EXCEEDED', path: 'budget.maxNodes' })
  }

  const plans = new Map<string, CompiledWorkflowNode>()
  const targets: BatchOutputOwners = new Map()
  const fanOutScopes = new Map<string, ReadonlySet<string>>()
  const keyedFans = new Map<string, string>()
  for (const graph of orderGraph(workflow)) {
    const { node, incoming, outgoing } = graph
    if (node.kind === 'tool') {
      if (options.historicalEvidence) {
        const kind = workflowExtensionTool(node.toolName, node.params)?.kind
        const binding = node.extensionBinding
        if (kind !== binding?.kind || binding && (node.params.snapshot_id !== binding.snapshot_id ||
          node.params.expected_manifest_sha256 !== binding.manifest_sha256 ||
          node.params[workflowExtensionIdField(binding.kind)] !== binding.extension_id)) {
          failWorkflow(node, 'EXTENSION_MANIFEST_MISMATCH', { path: 'extensionBinding' })
        }
      } else {
        freezeWorkflowExtension(node, options.extensions, options.requireFrozenExtensions === true, incoming.has('input_path'))
      }
      if (node.extensionBinding?.kind === 'operator' && incoming.has('input') &&
        (incoming.has('inputs') || Object.hasOwn(node.params, 'inputs'))) {
        failWorkflow(node, 'DUPLICATE_INPUT_BINDING', { port: 'inputs' })
      }
    }
    const contract = resolveContract(graph, options)
    const resource = node.kind === 'tool' ? gisResourceBudget(node.toolName) : undefined
    if (resource && node.enabled !== false && resource.cpuThreads > workflow.budget.maxCpuThreads) {
      failWorkflow(node, 'BUDGET_EXCEEDED', { path: 'budget.maxCpuThreads' })
    }
    if (node.kind === 'tool' && (node.toolName === 'gis.asset.rollback' || node.toolName === 'gis.asset.activate')) {
      if (workflow.assetSnapshotDigest === 'none') failWorkflow(node, 'INVALID_WORKFLOW', { path: 'assetSnapshotDigest' })
      if (node.toolName === 'gis.asset.rollback') {
        const { targetGeneration, targetDigest } = node.params
        const generation = typeof targetGeneration === 'number' && Number.isSafeInteger(targetGeneration) && targetGeneration >= 0
        const digest = typeof targetDigest === 'string' && /^[a-f0-9]{64}$/u.test(targetDigest)
        if (Object.keys(node.params).length !== 1 || (!generation && !digest)) {
          failWorkflow(node, 'INVALID_WORKFLOW', { path: 'params.targetGeneration' })
        }
      } else if (typeof node.params.selector !== 'string' || !/^[a-f0-9]{64}$/u.test(node.params.selector)) {
        failWorkflow(node, 'PACK_DIGEST_REQUIRED', { path: 'params.selector' })
      }
    }
    if (node.kind === 'tool' && node.toolName === 'map.statistics.chart') {
      const has = (key: string) => incoming.has(key) || Object.hasOwn(node.params, key)
      const source = node.params.source
      if (Object.hasOwn(node.params, 'sourcePath') &&
        (typeof node.params.sourcePath !== 'string' || !node.params.sourcePath)) {
        failWorkflow(node, 'INVALID_WORKFLOW', { path: 'params.sourcePath' })
      }
      if (has('chart') === has('source') || (has('sourcePath') &&
        (incoming.has('source') || source === null || typeof source !== 'object' || Array.isArray(source)
          || typeof source.type !== 'string' || Object.hasOwn(source, 'path')))) {
        failWorkflow(node, 'INVALID_WORKFLOW', { path: 'params.source' })
      }
    }
    const input = incoming.get('input')
    const source = input && plans.get(input.fromNodeId)?.outputs[input.fromPort]
    const inputScope = input && fanOutScopes.get(input.fromNodeId)
    let reduce: CompiledWorkflowReduce | undefined
    if (node.kind === 'reduce' && input) {
      const [fanOutNodeId] = inputScope ?? []
      const batchNodeId = fanOutNodeId === undefined ? undefined : keyedFans.get(fanOutNodeId)
      if (incoming.size !== 1 || inputScope?.size !== 1 || fanOutNodeId === undefined || batchNodeId === undefined) {
        failWorkflow(node, 'INVALID_WORKFLOW', { port: 'input', edgeId: input.edgeId })
      }
      reduce = { fanOutNodeId, batchNodeId }
    }
    const collect = reduce !== undefined || (node.kind === 'output' && source && inputScope?.size
      && !source.dataType.endsWith('[]') && node.params.dataType === source.dataType + '[]')
    if (!collect) {
      const scope = new Set([...incoming.values()].flatMap(edge => [...(fanOutScopes.get(edge.fromNodeId) ?? [])]))
      if (node.kind === 'fan_out') {
        scope.add(node.nodeId)
        if (input && plans.get(input.fromNodeId)?.batch) keyedFans.set(node.nodeId, input.fromNodeId)
      }
      if (scope.size) fanOutScopes.set(node.nodeId, scope)
    }
    const outputs = resolveWorkflowPorts(node, contract, incoming, outgoing, (edge) => {
      const value = plans.get(edge.fromNodeId)?.outputs[edge.fromPort]
      return value && collect ? { ...value, dataType: value.dataType + '[]' } : value
    })
    if (contract && !options.historicalEvidence) {
      for (const port of contract.inputs) {
        const edge = incoming.get(port.name)
        const fan = edge && plans.get(edge.fromNodeId)
        if (fan?.node.kind !== 'fan_out') continue
        const collection = fan.incoming[0]
        const batch = collection && plans.get(collection.fromNodeId)?.batch
        if (batch) workflowBatchSlot(node, port, batch.slots)
      }
    }
    const batch = compileWorkflowBatch(node, workflow.budget.maxFanOutItems, targets)
    const bindings = [...incoming.values()]
    const upstream = bindings.map((edge) => {
      const plan = plans.get(edge.fromNodeId)
      if (!plan) throw new Error('Missing upstream workflow fingerprint')
      return [edge, plan.nodeFingerprint]
    })
    const nodeFingerprint = canonicalHash({
      ...executionFields(node), contract, params: node.params, assetSnapshotDigest: workflow.assetSnapshotDigest, upstream,
    })
    plans.set(node.nodeId, {
      node, ...(batch && { batch }), ...(contract ? { workflowContract: contract } : {}), incoming: bindings,
      ...(collect && { collect: true }), ...(reduce && { reduce }),
      ...(node.kind === 'tool' && node.extensionBinding && { extensionBinding: node.extensionBinding }),
      outputs: Object.fromEntries(outputs), nodeFingerprint,
    })
  }
  const nodePlans = [...plans.values()]
  const nodes = sortedBy(nodePlans, plan => plan.node.nodeId).map(({ node, workflowContract }) => ({
    nodeId: node.nodeId, ...executionFields(node), contract: workflowContract,
    ...(node.kind === 'reduce' && { reduce: node.params }),
  }))
  return freeze({
    workflow, order: [...plans.keys()], nodePlans,
    approvalDigests: {
      graphDigest: canonicalHash({ nodes, edges: sortedBy(workflow.edges, edge => edge.edgeId) }),
      paramsDigest: computeParamsDigest(workflow),
      assetSnapshotDigest: workflow.assetSnapshotDigest,
      budgetDigest: computeBudgetDigest(workflow),
    },
  })
}

/**
 * Hash graph wiring, execution declarations and reviewed tool contract versions.
 * @param workflow - Workflow to compile.
 * @param options - Trusted contract lookup and extension store settings.
 * @returns Graph SHA-256. Canvas coordinates and display names are excluded.
 */
export function computeGraphDigest(workflow: GisWorkflowV2, options?: WorkflowCompilerOptions): string {
  return compileGisWorkflowV2(workflow, options).approvalDigests.graphDigest
}

/**
 * Hash the canonical parameters keyed by node ID.
 * @param workflow - Typed workflow intent.
 * @returns Parameters SHA-256.
 */
export function computeParamsDigest(workflow: GisWorkflowV2): string {
  return canonicalHash(sortedBy(workflow.nodes, node => node.nodeId).map(({ nodeId, params }) => ({ nodeId, params })))
}

/**
 * Hash the workflow's declared resource limits.
 * @param workflow - Typed workflow intent.
 * @returns Budget SHA-256.
 */
export function computeBudgetDigest(workflow: GisWorkflowV2): string {
  return canonicalHash(workflow.budget)
}

/**
 * Compile the workflow and derive its approval identity.
 * @param workflow - Workflow to compile.
 * @param options - Trusted contract lookup and extension store settings.
 * @returns Canonical graph, parameters, pinned asset snapshot and budget identities.
 */
export function computeApprovalDigests(workflow: GisWorkflowV2, options?: WorkflowCompilerOptions): WorkflowApprovalDigests {
  return compileGisWorkflowV2(workflow, options).approvalDigests
}

/**
 * Compare two revisions of the same workflow and propagate changes through the next DAG.
 * @param previousWorkflow - Earlier intent or its compiled plan. Retain the compiled plan to detect contract version drift.
 * @param nextWorkflow - Current intent or its compiled plan.
 * @param completedFingerprints - Verified completions by node ID. Missing entries are dirty. Only with this evidence
 * can a previous revision that fails current compilation be compared by fingerprint alone.
 * @param options - Trusted compilation settings for any revision supplied as workflow JSON.
 * @returns Reuse decisions in deterministic topological order.
 */
export function computeDirtyNodes(previousWorkflow: GisWorkflowV2 | CompiledGisWorkflowV2,
  nextWorkflow: GisWorkflowV2 | CompiledGisWorkflowV2,
  completedFingerprints?: Readonly<Record<string, string>>, options?: WorkflowCompilerOptions): WorkflowNodeInvalidation[] {
  const next = 'nodePlans' in nextWorkflow ? nextWorkflow : compileGisWorkflowV2(nextWorkflow, options)
  const previous = 'nodePlans' in previousWorkflow ? previousWorkflow.workflow : previousWorkflow
  if (previous.workflowId !== next.workflow.workflowId) {
    throw new WorkflowValidationError({ code: 'WORKFLOW_ID_MISMATCH' })
  }
  if (next.workflow.revision < previous.revision) throw new WorkflowValidationError({ code: 'STALE_REVISION' })
  let previousPlans: readonly CompiledWorkflowNode[] | undefined
  try {
    previousPlans = 'nodePlans' in previousWorkflow ? previousWorkflow.nodePlans : compileGisWorkflowV2(previous, options).nodePlans
  } catch (error) {
    if (!(error instanceof WorkflowValidationError) || completedFingerprints === undefined) throw error
  }
  const previousNodes = previousPlans && new Map(previousPlans.map(plan => [plan.node.nodeId, plan]))
  const assetsChanged = previous.assetSnapshotDigest !== next.workflow.assetSnapshotDigest
  const dirty = new Set<string>()
  return next.nodePlans.map((plan) => {
    const { node, nodeFingerprint } = plan
    const { nodeId } = node
    const prior = previousNodes?.get(nodeId)
    const reasons: WorkflowInvalidationReason[] = []
    if (prior) {
      if (canonicalHash(prior.node.params) !== canonicalHash(node.params)) reasons.push('params_changed')
      if (canonicalHash([prior.workflowContract]) !== canonicalHash([plan.workflowContract])) reasons.push('contract_changed')
      if (canonicalHash(executionFields(prior.node)) !== canonicalHash(executionFields(node))) reasons.push('node_changed')
      if (canonicalHash(prior.incoming) !== canonicalHash(plan.incoming)) reasons.push('edge_changed')
    } else if (previousNodes) {
      reasons.push('node_added')
    }
    if (assetsChanged) reasons.push('asset_snapshot_changed')
    if (plan.incoming.some(edge => dirty.has(edge.fromNodeId))) reasons.push('upstream_dirty')
    if (completedFingerprints !== undefined) {
      if (!Object.hasOwn(completedFingerprints, nodeId)) reasons.push('completion_missing')
      else if (completedFingerprints[nodeId] !== nodeFingerprint) reasons.push('completion_mismatch')
    }
    if (reasons.length > 0) dirty.add(nodeId)
    return { nodeId, status: dirty.has(nodeId) ? 'dirty' : 'clean', nodeFingerprint, invalidationReasons: reasons }
  })
}
