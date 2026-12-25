/** GIS plan validation, revision impact and workflow execution for trusted Host consumers. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { gisRetryPolicyFor, type GisRetryPolicy } from '@deepseek-ai/dsh-gis-workbench-policy'
import {
  assertObjectJsonSchema, JsonSchemaError, projectToolSchema, validateJsonSchemaValue,
  TOOL_ABORTED, TOOL_ABORTED_BEFORE_DISPATCH,
  type ObjectJsonSchema, type ResolvedToolSet, type ToolCallResult, type ToolDefinition, type ToolExecutionSuccess,
} from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { canonicalHash, compare } from './canonical.ts'
import { runWorkflowNode, type WorkflowNodeRequest, type WorkflowNodeResult } from './workflow-execution.ts'
import { resolveWorkflowExtensionConfig, workflowExtensionConfigSchema, type WorkflowExtensionConfig } from './workflow-extension-store.ts'

export type { WorkflowInvocation, WorkflowNodeRequest, WorkflowNodeResult } from './workflow-execution.ts'
export { describeWorkflowParameters, type WorkflowParameterField } from './workflow-execution.ts'
export { planCapabilityGap, type GapPlanningGuidance, type GapPlanningInput, type GapPlanningTarget } from './gap-planning.ts'
export * from './workflow-error.ts'
export * from './workflow-dag-contract.ts'
export { SessionWorkflowDraftError, SessionWorkflowDrafts } from './workflow-session-draft.ts'
export * from './verified-facts.ts'
export * from './workflow-v2.ts'
export { exportWorkflowCsv, projectWorkflowCsvDraft, type WorkflowCsvDraft, type WorkflowCsvScan } from './workflow-csv.ts'
export {
  reportWorkflowValidation, WorkflowCsvDraftError, workflowDiagnosticField, workflowDiagnosticReport,
} from './workflow-diagnostics.ts'
export { describeWorkflowPorts } from './workflow-ports.ts'
export { lookupWorkflowToolContract, type WorkflowPortContract, type WorkflowToolContract } from './workflow-contracts.ts'
export { workflowReduceBusinessCode, workflowReduceParamsSchema, type WorkflowReduceParams } from './workflow-contracts.ts'
export { reduceWorkflowItems, WorkflowReduceError, type WorkflowReduceInput, type WorkflowReduceResult } from './workflow-reduce.ts'

const id = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u)
const field = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/u)
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/u)
const tool = z.strictObject({
  name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.:-]{0,127}$/u),
  schemaSha256: fingerprint,
})
const artifact = z.strictObject({ id, kind: id, sha256: fingerprint })
const source = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('artifact'), artifactId: id }),
  z.strictObject({ type: z.literal('step-output'), stepId: id, outputId: id }),
])
const binding = z.strictObject({ parameter: field, kind: id, from: source })
const literal = z.strictObject({
  parameter: field,
  value: z.union([z.string().max(256), z.number(), z.boolean(), z.null()]),
  unit: id.optional(),
}).refine(item => (typeof item.value === 'number') === (item.unit !== undefined))
const step = z.strictObject({
  id, tool, dependsOn: z.array(id).max(16).default([]),
  bindings: z.array(binding).max(12).default([]), literals: z.array(literal).max(12).default([]),
  outputs: z.array(z.strictObject({ id, kind: id })).min(1).max(8),
  completion: z.strictObject({
    receiptSchema: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.:/@-]{0,95}$/u),
    qc: z.array(id).min(1).max(8),
  }),
})
const draft = z.strictObject({
  schemaVersion: z.literal(1), planId: id, goal: z.string().min(1).max(256),
  artifacts: z.array(artifact).max(64).default([]), steps: z.array(step).min(1).max(32),
})

const version = z.string().min(1).max(128)
const evidence = z.strictObject({
  schemaVersion: z.literal(1), session: version, branch: version, planId: id, revision: fingerprint,
  steps: z.array(z.strictObject({
    id, toolVersion: version, runtimeVersion: version, schemaSha256: fingerprint,
    paramsSha256: fingerprint, qcSha256: fingerprint,
    status: z.enum(['PASS', 'FAILED', 'UNKNOWN', 'REVOKED', 'ROLLED_BACK']),
    outputs: z.array(z.strictObject({ id, sha256: fingerprint, readbackSha256: fingerprint.nullable() })).max(8),
  })).max(32),
})

function verifiedEvidence(value: unknown, graph: Graph, session: string, revision: string) {
  const parsed = evidence.safeParse(value)
  if (!parsed.success || parsed.data.session !== session || parsed.data.planId !== graph.plan.planId
    || parsed.data.revision !== revision) throw new PlanningError('STALE_REVISION')
  const rows = parsed.data.steps
  unique(rows.map(row => row.id))
  rows.sort((a, b) => compare(a.id, b.id))
  for (const row of rows) {
    const item = graph.byId.get(row.id)
    if (!item || row.outputs.some(output => !item.outputs.some(o => o.id === output.id))) {
      throw new PlanningError('UNKNOWN_REFERENCE', row.id)
    }
    unique(row.outputs.map(output => output.id), row.id)
    row.outputs.sort((a, b) => compare(a.id, b.id))
  }
  return parsed.data
}

/** Bounded plan intent. An artifact is a versioned reference supplied by the caller. */
export type PlanDraft = z.input<typeof draft>
type NormalizedPlan = z.output<typeof draft>
type Step = z.output<typeof step>

type Failure = 'INVALID_PLAN' | 'DUPLICATE_ID' | 'UNKNOWN_REFERENCE' | 'TYPE_MISMATCH'
  | 'DEPENDENCY_CYCLE' | 'SCOPE_REQUIRED' | 'STALE_REVISION' | 'PLANNING_UNAVAILABLE'
  | 'UNMATCHED_EXECUTION' | 'NO_AUTO_RETRY' | 'NONLOCAL_REVISION'

/** Graph admission or revision check failed before a plan result was produced. */
export class PlanningError extends Error {
  constructor(readonly code: Failure, readonly stepId?: string) {
    super(stepId ? code + ': ' + stepId : code)
    this.name = 'PlanningError'
  }
}

type BlockCode = 'NATIVE_ADMISSION_REQUIRED' | 'TOOL_NOT_ADMITTED' | 'SCHEMA_CHANGED'
  | 'SCHEMA_UNSUPPORTED' | 'MISSING_PARAMETER' | 'PARAMETER_MISMATCH' | 'DEPENDENCY_BLOCKED'

/** Condition preventing the proposed GIS steps from running. */
export interface PlanBlocker {
  code: BlockCode
  parameter?: string
  upstreamStepId?: string
}

/** Verified plan shape and scoped declaration checks for a single call. */
export interface PlanProposal {
  schemaVersion: 1
  planId: string
  revision: string
  status: 'READY_FOR_AGENT' | 'BLOCKED'
  order: string[]
  steps: { id: string; dependsOn: string[]; status: 'READY_FOR_AGENT' | 'BLOCKED'; blockers: PlanBlocker[] }[]
}

/** Structural impact. A preserved entry is only a candidate for independent evidence reuse. */
export interface PlanImpact {
  schemaVersion: 1
  planId: string
  previousRevision: string
  revision: string
  added: string[]
  removed: string[]
  changed: { id: string; reason: 'GOAL_CHANGED' | 'STEP_CHANGED' | 'INPUT_REVISION_CHANGED' }[]
  invalidated: string[]
  structurallyPreserved: string[]
}

/** Evidence-qualified revision impact, including direct integrity failures. */
export interface EvidenceImpact extends PlanImpact {
  evidenceRevision: string
  reasons: Record<string, string[]>
  verifiedReplacements: string[]
}

/** A settled native call attributed to one step of one plan revision. */
export type PlanExecutionObservation = Readonly<{
  stepId: string
  revision: string
  callId: ToolCallResult['callId']
} & ({
  status: 'completed'
  receipt: ToolExecutionSuccess['value']
} | {
  status: 'failed' | 'cancelled'
  error: Readonly<{ message: string; name?: string; code?: string }>
  retryPolicy: GisRetryPolicy
})>

type Graph = {
  plan: NormalizedPlan
  byId: Map<string, Step>
  inputs: Map<string, z.output<typeof artifact>>
  dependencies: Map<string, string[]>
  order: string[]
}

/**
 * Hash the native model-facing declaration for use as a versioned tool reference.
 * @param declaration - Tool declaration whose schema is hashed.
 * @returns SHA-256 digest of the declared tool schema.
 */
export function planningToolSchemaSha256(declaration: ReturnType<typeof projectToolSchema>): string {
  return canonicalHash(declaration)
}

function unique(keys: string[], stepId?: string): void {
  if (new Set(keys).size !== keys.length) throw new PlanningError('DUPLICATE_ID', stepId)
}

function buildGraph(input: unknown): Graph {
  const parsed = draft.safeParse(input)
  if (!parsed.success) throw new PlanningError('INVALID_PLAN')
  const plan = parsed.data
  unique(plan.steps.map(item => item.id))
  unique(plan.artifacts.map(item => item.id))
  plan.steps.sort((a, b) => compare(a.id, b.id))
  plan.artifacts.sort((a, b) => compare(a.id, b.id))
  const byId = new Map(plan.steps.map(item => [item.id, item]))
  const inputs = new Map(plan.artifacts.map(item => [item.id, item]))
  const dependencies = new Map<string, string[]>()
  for (const item of plan.steps) {
    unique([...item.bindings, ...item.literals].map(entry => entry.parameter), item.id)
    unique(item.outputs.map(entry => entry.id), item.id)
    unique(item.dependsOn, item.id)
    unique(item.completion.qc, item.id)
    item.bindings.sort((a, b) => compare(a.parameter, b.parameter))
    item.literals.sort((a, b) => compare(a.parameter, b.parameter))
    item.outputs.sort((a, b) => compare(a.id, b.id))
    item.dependsOn.sort(compare)
    item.completion.qc.sort(compare)
    const needs = new Set(item.dependsOn)
    for (const predecessor of needs) {
      if (!byId.has(predecessor)) throw new PlanningError('UNKNOWN_REFERENCE', item.id)
    }
    for (const binding of item.bindings) {
      const ref = binding.from
      const actual = ref.type === 'artifact'
        ? inputs.get(ref.artifactId)
        : byId.get(ref.stepId)?.outputs.find(output => output.id === ref.outputId)
      if (!actual) throw new PlanningError('UNKNOWN_REFERENCE', item.id)
      if (actual.kind !== binding.kind) throw new PlanningError('TYPE_MISMATCH', item.id)
      if (ref.type === 'step-output') needs.add(ref.stepId)
    }
    dependencies.set(item.id, [...needs].sort(compare))
  }

  const pending = new Set(byId.keys())
  const ordered = new Set<string>()
  while (pending.size > 0) {
    const ready = [...pending].find(id => dependencies.get(id)?.every(predecessor => ordered.has(predecessor)))
    if (ready === undefined) throw new PlanningError('DEPENDENCY_CYCLE')
    pending.delete(ready)
    ordered.add(ready)
  }
  return { plan, byId, inputs, dependencies, order: [...ordered] }
}

function compareDeclaration(item: Step, admitted: ToolDefinition | undefined): PlanBlocker[] {
  if (admitted === undefined) return [{ code:'TOOL_NOT_ADMITTED' }]
  const declaration = projectToolSchema(admitted, false)
  if (planningToolSchemaSha256(declaration) !== item.tool.schemaSha256) return [{ code:'SCHEMA_CHANGED' }]

  const parameters = declaration.parameters
  let object: ObjectJsonSchema
  try {
    assertObjectJsonSchema(parameters)
    object = parameters
  } catch (error) {
    if (error instanceof JsonSchemaError) return [{ code:'SCHEMA_UNSUPPORTED' }]
    throw error
  }
  const supplied = new Set([...item.bindings, ...item.literals].map(entry => entry.parameter))
  const properties = object.properties ?? {}
  const issues: PlanBlocker[] = []
  for (const parameter of [...object.required ?? []].sort(compare)) {
    if (!supplied.has(parameter)) issues.push({ code:'MISSING_PARAMETER',parameter })
  }
  for (const { parameter } of item.bindings) {
    const rule = Object.hasOwn(properties, parameter) ? properties[parameter] : undefined
    if (rule?.type !== 'string' || rule.enum !== undefined || rule.const !== undefined) {
      issues.push({ code:'PARAMETER_MISMATCH',parameter })
    }
  }
  for (const { parameter, value } of item.literals) {
    const rule = Object.hasOwn(properties, parameter) ? properties[parameter] : undefined
    if (!rule || validateJsonSchemaValue(rule, value, parameter).length > 0) {
      issues.push({ code:'PARAMETER_MISMATCH',parameter })
    }
  }
  return issues
}

function inputHash(item: Step, graph: Graph): string {
  return canonicalHash(item.bindings.flatMap(({ from }) => from.type === 'artifact' ? [graph.inputs.get(from.artifactId)] : []))
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host-only planning and guarded workflow execution. */
    gisAgentPlanning: GisAgentPlanning
  }
}

/** Trusted configuration for planning and workflow dispatch. */
interface Config {
  /** Store and signing trust for approved extension snapshots. */
  extensions?: WorkflowExtensionConfig | undefined
}

/** Validate plans, compare revisions and dispatch reviewed workflow nodes. */
export default class GisAgentPlanning extends Service {
  static inject = ['agents', 'tools']
  static Config = z.object({ extensions: workflowExtensionConfigSchema.optional() }).strict().default({})
  /** Store and signing trust shared with the workflow Host. */
  readonly extensions: ReturnType<typeof resolveWorkflowExtensionConfig>
  private readonly lifetime = new AbortController()
  private readonly running = new Set<Promise<WorkflowNodeResult>>()
  private readonly observations = new WeakMap<PlanExecutionObservation, Agent>()

  /** @param ctx - Planning scope. @param config - Trusted extension store overrides. */
  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'gisAgentPlanning')
    const extensions = resolveWorkflowExtensionConfig(config.extensions)
    this.extensions = extensions && Object.freeze(extensions)
    ctx.effect(() => async () => {
      this.lifetime.abort()
      await Promise.allSettled(this.running)
    }, 'drain GIS planning on unload')
  }

  /**
   * Execute one reviewed workflow node with the live Agent's scoped tools and workbench policy.
   * @param agent - Session owner, idle at acquisition.
   * @param request - Compiled graph, run and node identity, and incoming port values.
   * @param signal - Caller cancellation. Started work drains before lease release.
   * @returns Execution-local native value and evidence. Check verified before reuse.
   * @throws WorkflowExecutionError on refusal or failure. Effects may remain after dispatch.
   */
  async executeWorkflowNode(agent: Agent, request: WorkflowNodeRequest, signal: AbortSignal): Promise<WorkflowNodeResult> {
    const execution = runWorkflowNode(this.ctx, agent, request, AbortSignal.any([signal, this.lifetime.signal]), this.extensions)
    this.running.add(execution)
    try {
      return await execution
    } finally {
      this.running.delete(execution)
    }
  }

  private verifyCaller(agent: Agent, signal: AbortSignal): void {
    signal.throwIfAborted()
    if (this.lifetime.signal.aborted) throw new PlanningError('PLANNING_UNAVAILABLE')
    if (this.ctx.agents.get(agent.id) !== agent) throw new PlanningError('SCOPE_REQUIRED')
  }

  /**
   * Validate a graph and its proposed tool arguments against live step declarations.
   * @param agent - private reference to the live Agent.
   * @param toolSet - the native step admission, or undefined to return a blocked proposal.
   * @param input - a version 1 PlanDraft, validated at this boundary.
   * @param signal - caller cancellation.
   * @returns Topology and blockers. READY_FOR_AGENT indicates structural checks passed.
   */
  prepare(agent: Agent, toolSet: ResolvedToolSet | undefined, input: unknown, signal: AbortSignal): PlanProposal {
    this.verifyCaller(agent, signal)
    const graph = buildGraph(input)
    const approved = new Map<string, ToolDefinition>()
    if (toolSet) {
      const visible = new Map(this.ctx.tools.definitions(agent).map(item => [item.name, item]))
      for (const definition of this.ctx.tools.definitions(agent, toolSet)) {
        if (visible.get(definition.name) === definition) approved.set(definition.name, definition)
      }
    }
    const blocked = new Set<string>()
    const steps = graph.order.map((id) => {
      const item = graph.byId.get(id)
      const dependsOn = graph.dependencies.get(id)
      if (!item || !dependsOn) throw new PlanningError('UNKNOWN_REFERENCE', id)
      const blockers: PlanBlocker[] = toolSet
        ? compareDeclaration(item, approved.get(item.tool.name))
        : [{ code:'NATIVE_ADMISSION_REQUIRED' }]
      for (const predecessor of dependsOn) {
        if (blocked.has(predecessor)) blockers.push({ code:'DEPENDENCY_BLOCKED',upstreamStepId:predecessor })
      }
      if (blockers.length > 0) blocked.add(id)
      return { id, dependsOn, status: blockers.length > 0 ? 'BLOCKED' as const : 'READY_FOR_AGENT' as const, blockers }
    })
    signal.throwIfAborted()
    return { schemaVersion:1, planId:graph.plan.planId, revision:canonicalHash([agent.id, graph.plan]),
      status: blocked.size > 0 ? 'BLOCKED' : 'READY_FOR_AGENT', order:graph.order, steps }
  }

  /**
   * Record a settled native result supplied by the Host that dispatched the call.
   * @param agent - Owner of the execution and plan revision.
   * @param input - Exact draft used for dispatch.
   * @param revision - Digest from plan preparation.
   * @param stepId - Step the host dispatched.
   * @param call - Dispatched tool identity.
   * @param settled - Corresponding result from native execution.
   * @param signal - Cancellation of the observation request itself.
   * @returns An agent-scoped observation with a detached success receipt or classified failure.
   */
  observe(agent: Agent, input: unknown, revision: string, stepId: string,
    call: { id: ToolCallResult['callId']; name: string }, settled: ToolCallResult, signal: AbortSignal): PlanExecutionObservation {
    this.verifyCaller(agent, signal)
    const graph = buildGraph(input)
    if (canonicalHash([agent.id, graph.plan]) !== revision) throw new PlanningError('STALE_REVISION')
    if (graph.byId.get(stepId)?.tool.name !== call.name || call.id !== settled.callId) {
      throw new PlanningError('UNMATCHED_EXECUTION', stepId)
    }
    const { result, callId } = settled
    const identity = { stepId, revision, callId }
    let observation: PlanExecutionObservation
    if (result.isError) {
      const { info, message } = result.error
      const code = info?.code
      const cancelled = code === TOOL_ABORTED || code === TOOL_ABORTED_BEFORE_DISPATCH || code === 'CANCELLED'
      observation = Object.freeze({ ...identity, status: cancelled ? 'cancelled' : 'failed',
        error: Object.freeze({ message, ...(info && { name: info.name, code: info.code }) }),
        retryPolicy: gisRetryPolicyFor(code) })
    } else {
      observation = Object.freeze({ ...identity, status: 'completed', receipt: structuredClone(result.value) })
    }
    this.observations.set(observation, agent)
    return observation
  }

  /**
   * Review a correction to the failed step's inputs or arguments without dispatching it.
   * @param agent - Agent that owns the failure observation.
   * @param previous - Exact draft that produced the observation.
   * @param next - Proposed draft with a local correction.
   * @param observation - Settled result recorded by observe.
   * @param signal - Caller cancellation.
   * @returns The corrected step and transitively invalidated steps from compare.
   */
  replan(agent: Agent, previous: unknown, next: unknown, observation: PlanExecutionObservation, signal: AbortSignal): PlanImpact {
    this.verifyCaller(agent, signal)
    if (this.observations.get(observation) !== agent) throw new PlanningError('UNMATCHED_EXECUTION')
    if (observation.status !== 'failed' || observation.retryPolicy !== 'correct-input') {
      throw new PlanningError('NO_AUTO_RETRY', observation.stepId)
    }
    const impact = this.compare(agent, previous, next, observation.revision, signal)
    const [root] = impact.changed
    if (impact.added.length || impact.removed.length || impact.changed.length !== 1
      || root?.id !== observation.stepId || root.reason === 'GOAL_CHANGED') {
      throw new PlanningError('NONLOCAL_REVISION', observation.stepId)
    }
    return impact
  }

  /**
   * Review a proposed revision against the exact earlier draft and propagate structural impact.
   * @param agent - private reference to the live Agent.
   * @param previous - caller-retained version 1 PlanDraft.
   * @param next - revised version 1 PlanDraft with the same planId.
   * @param expectedPreviousRevision - matching fingerprint from prepare or compare.
   * @param signal - caller cancellation.
   * @returns A deterministic change set. Run prepare again to check the new step's admission.
   */
  compare(agent: Agent, previous: unknown, next: unknown, expectedPreviousRevision: string, signal: AbortSignal): PlanImpact {
    this.verifyCaller(agent, signal)
    const before = buildGraph(previous)
    const previousRevision = canonicalHash([agent.id, before.plan])
    if (previousRevision !== expectedPreviousRevision) throw new PlanningError('STALE_REVISION')
    const after = buildGraph(next)
    if (before.plan.planId !== after.plan.planId) throw new PlanningError('STALE_REVISION')
    const added: string[] = []
    const removed = before.order.filter(id => !after.byId.has(id))
    const changed: PlanImpact['changed'] = []
    const affected = new Set<string>()
    for (const id of after.order) {
      const old = before.byId.get(id)
      const item = after.byId.get(id)
      if (!item) throw new PlanningError('UNKNOWN_REFERENCE')
      if (old === undefined) {
        added.push(id)
        affected.add(id)
        continue
      }
      let reason: PlanImpact['changed'][number]['reason'] | undefined
      if (before.plan.goal !== after.plan.goal) reason = 'GOAL_CHANGED'
      else if (canonicalHash(old) !== canonicalHash(item)) reason = 'STEP_CHANGED'
      else if (inputHash(old,before) !== inputHash(item,after)) reason = 'INPUT_REVISION_CHANGED'
      if (reason) {
        changed.push({ id, reason })
        affected.add(id)
      } else if (after.dependencies.get(id)?.some(predecessor => affected.has(predecessor))) affected.add(id)
    }
    signal.throwIfAborted()
    return { schemaVersion:1, planId:after.plan.planId, previousRevision, revision:canonicalHash([agent.id, after.plan]),
      added, removed, changed, invalidated:after.order.filter(id => before.byId.has(id) && affected.has(id)),
      structurallyPreserved:after.order.filter(id => !affected.has(id)) }
  }

  /**
   * Bind a separately versioned, host-verified evidence set to one structural revision.
   * @param agent - owning live Agent.
   * @param input - version one plan.
   * @param records - host receipts and readback digests.
   * @param signal - caller cancellation.
   * @returns The immutable evidence fingerprint to retain outside the manifest.
   */
  evidenceRevision(agent: Agent, input: unknown, records: unknown, signal: AbortSignal): string {
    this.verifyCaller(agent, signal)
    const graph = buildGraph(input)
    return canonicalHash(verifiedEvidence(records, graph, agent.id, canonicalHash([agent.id, graph.plan])))
  }

  /**
   * Propagate version, integrity and permission changes through the dependency graph.
   * @param agent - owning live Agent.
   * @param previous - earlier plan draft.
   * @param next - revised plan draft.
   * @param proof - prior and current host observations plus independently held revision pins.
   * @param signal - caller cancellation.
   * @returns Structural impact, evidence reasons and affected steps in topological order.
   */
  compareEvidence(agent: Agent, previous: unknown, next: unknown, proof: {
    previous: unknown
    current: unknown
    revision: string
    evidenceRevision: string
    branch: string
  }, signal: AbortSignal): EvidenceImpact {
    const impact = this.compare(agent, previous, next, proof.revision, signal)
    const graph = buildGraph(next)
    const prior = verifiedEvidence(proof.previous, buildGraph(previous), agent.id, proof.revision)
    const current = verifiedEvidence(proof.current, graph, agent.id, impact.revision)
    if (proof.branch !== prior.branch || current.branch !== prior.branch || canonicalHash(prior) !== proof.evidenceRevision) {
      throw new PlanningError('STALE_REVISION')
    }
    const invalid = new Set([...impact.invalidated, ...impact.added])
    const replaced = new Set<string>()
    const reasons: Record<string, string[]> = {}
    for (const key of graph.order) {
      const item = graph.byId.get(key)
      if (!item) throw new PlanningError('UNKNOWN_REFERENCE')
      const old = prior.steps.find(row => row.id === key)
      const fresh = current.steps.find(row => row.id === key)
      const causes: string[] = []
      if (!old || !fresh) causes.push('MISSING_EVIDENCE')
      else {
        if (fresh.status !== 'PASS' || old.status !== 'PASS') causes.push('RECEIPT_UNTRUSTED')
        if (fresh.schemaSha256 !== item.tool.schemaSha256 || old.schemaSha256 !== fresh.schemaSha256
          || old.toolVersion !== fresh.toolVersion || old.runtimeVersion !== fresh.runtimeVersion
          || old.paramsSha256 !== fresh.paramsSha256 || old.qcSha256 !== fresh.qcSha256) causes.push('VERSION_CHANGED')
        if ([old, fresh].some(row => row.outputs.length !== item.outputs.length
          || row.outputs.some(output => output.sha256 !== output.readbackSha256))) causes.push('OUTPUT_UNTRUSTED')
        else if (canonicalHash(old.outputs) !== canonicalHash(fresh.outputs)) replaced.add(key)
      }
      if (graph.dependencies.get(key)?.some(parent => invalid.has(parent) || replaced.has(parent))) {
        causes.push('UPSTREAM_CHANGED')
      }
      if (causes.length) {
        reasons[key] = causes
        invalid.add(key)
      }
    }
    signal.throwIfAborted()
    return { ...impact, evidenceRevision: canonicalHash(current), reasons,
      verifiedReplacements: graph.order.filter(key => replaced.has(key) && !invalid.has(key)),
      invalidated: graph.order.filter(key => invalid.has(key)) }
  }
}
