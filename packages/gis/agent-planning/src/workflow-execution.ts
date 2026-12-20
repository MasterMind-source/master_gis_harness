/** Host-only workflow calls under the Agent's exclusive between-turn lease. */
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { batchResultCode, gisCapability, nativeReceiptReadbackFile } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { withWorkflowSandbox, type WorkflowSandboxContext } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import type { ResolvedToolSet, ToolExecutionSuccess } from '@deepseek-ai/dsh-tools'
import { compileGisWorkflowV2, type CompiledGisWorkflowV2, type WorkflowBudget } from './workflow-v2.ts'
import { lookupWorkflowToolContract, type WorkflowToolContract } from './workflow-contracts.ts'
import { extractVerifiedFacts, type WorkflowEvidence, type WorkflowFactContext } from './verified-facts.ts'
import { isWorkflowHardFault, WorkflowExecutionError } from './workflow-error.ts'

/** One compiled node. The scheduler supplies only values for the declared incoming ports. */
export interface WorkflowNodeRequest {
  readonly compiled: CompiledGisWorkflowV2
  readonly nodeId: string
  readonly runId: string
  readonly beforeCommit?: WorkflowSandboxContext['beforeCommit']
  readonly bindings?: Readonly<Record<string, ToolExecutionSuccess['value']>>
}

/** Execution-local output. Only the evidence summary enters the Host log. */
export interface WorkflowNodeResult extends WorkflowEvidence {
  callId: ToolCallId
  nodeFingerprint: string
  value: ToolExecutionSuccess['value']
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

interface ReadbackFilesystem {
  resolve(path: string, options: { cwd?: string; signal: AbortSignal }): Promise<object>
  processPath(target: object): string
  fileUrl(target: object): string
  contains(parent: object, child: object): boolean
  lstat(path: string, options: { cwd: string }, signal: AbortSignal): Promise<{ type: string; version: string } | undefined>
  readBytes(target: object, signal: AbortSignal, maxBytes: number): Promise<Uint8Array>
  stat(target: object, signal: AbortSignal): Promise<{ type: string; version: string; size?: number } | undefined>
}

function prepare({ compiled, nodeId, runId, bindings = {} }: WorkflowNodeRequest) {
  const plan = compiled.nodePlans.find(item => item.node.nodeId === nodeId)
  if (!plan || plan.node.kind !== 'tool' || plan.node.enabled === false ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(runId)) throw new WorkflowExecutionError('INVALID_NODE')
  const { toolName } = plan.node
  const contract = lookupWorkflowToolContract(toolName)
  if (!contract || !plan.workflowContract) throw new WorkflowExecutionError('UNDECLARED_WORKFLOW_CONTRACT')
  if (!isDeepStrictEqual(plan.workflowContract, contract)) throw new WorkflowExecutionError('INVALID_WORKFLOW_CONTRACT')
  let current: CompiledGisWorkflowV2
  try {
    current = compileGisWorkflowV2(compiled.workflow)
  } catch (cause) {
    throw new WorkflowExecutionError('INVALID_NODE', { cause })
  }
  const checked = current.nodePlans.find(item => item.node.nodeId === nodeId)
  if (!checked || !isDeepStrictEqual(checked, plan) || !isDeepStrictEqual(current.approvalDigests, compiled.approvalDigests)) {
    throw new WorkflowExecutionError('INVALID_NODE')
  }
  if (Object.keys(bindings).length !== checked.incoming.length ||
    checked.incoming.some(edge => !Object.hasOwn(bindings, edge.toPort) || bindings[edge.toPort] == null)) {
    throw new WorkflowExecutionError('INVALID_BINDINGS')
  }
  const { workflowId, revision, assetSnapshotDigest, budget } = current.workflow
  const invocation = {
    workflowId, runId, nodeId, revision, toolName, assetSnapshotDigest, budget,
    nodeFingerprint: checked.nodeFingerprint, resourceClass: contract.resourceClass,
  }
  const params = checked.node.params
  const args = toolName === 'gis.asset.rollback'
    ? { target: params.targetGeneration ?? params.targetDigest } : { ...params, ...bindings }
  return { invocation, contract, args: JSON.stringify(args) }
}

async function readNativeEvidence(ctx: Context, agent: Agent, value: unknown, context: WorkflowFactContext,
  plugin: string, ramMiB: number, signal: AbortSignal) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return
  const file = nativeReceiptReadbackFile(value as Record<string, unknown>, {
    tool: context.toolName, plugin, callId: context.callId, sessionId: context.sessionId,
  })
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

async function dispatch(ctx: Context, agent: Agent, request: WorkflowNodeRequest, callId: ToolCallId,
  signal: AbortSignal): Promise<WorkflowNodeResult> {
  signal.throwIfAborted()
  const { invocation, contract, args } = prepare(request)
  const { toolName, nodeFingerprint, assetSnapshotDigest } = invocation
  const capability = gisCapability(toolName)
  const activation = ctx.get('gisPluginActivation') as Activation | undefined
  if (!capability || !activation?.workflowAdmission) throw new WorkflowExecutionError('UNADMITTED_PLUGIN')
  const modelSelection = agent.model.current()
  if (!modelSelection) throw new WorkflowExecutionError('SESSION_UNAVAILABLE')
  const resolved = await ctx.tools.resolve({ agent, modelSelection, signal })
    .catch((cause: unknown) => { throw new WorkflowExecutionError('ACTIVATION_DENIED', { cause }) })
  try {
    if (!ctx.tools.executable(toolName, agent, resolved)) throw new WorkflowExecutionError('UNADMITTED_PLUGIN')
    const active = await activation.workflowAdmission(agent, capability.id, toolName, resolved, signal)
      .catch((cause: unknown) => { throw new WorkflowExecutionError('ACTIVATION_DENIED', { cause }) })
    if (!active?.()) throw new WorkflowExecutionError('ACTIVATION_DENIED')
    let grant: AbortSignal | undefined
    const admission = { checked: false, activationDenied: false }
    // The pipeline calls recheck immediately before its final guard pass. A missing
    // workbench, a revoked route or an unloaded preset cannot authorize a body.
    const toolSet: ResolvedToolSet = Object.freeze({
      ...resolved,
      gisWorkflow: Object.freeze({
        ...invocation, pluginId: capability.id, sideEffects: contract.sideEffects, authScope: contract.authScope,
        inputPorts: Object.freeze(contract.inputs.map(port => port.name)),
        confirmPolicy(lifetime: AbortSignal) { grant = lifetime },
      }),
      async recheck(name: string, control: AbortSignal) {
        admission.activationDenied = name !== toolName
          || (resolved.recheck !== undefined && !await resolved.recheck(name, control)) || !active()
        admission.checked = grant?.aborted === false && !admission.activationDenied
        return admission.checked
      },
    })
    const { results } = await withWorkflowSandbox({
      budget: invocation.budget, runId: invocation.runId, signal, ...(request.beforeCommit && { beforeCommit: request.beforeCommit }),
    }, () => ctx.tools.execute({
      agent, signal, toolSet, maxParallelToolCalls: 1,
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: args }],
    }))
    signal.throwIfAborted()
    const [reply] = results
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
    const code = value && typeof value === 'object' && !Array.isArray(value) ? batchResultCode(toolName, value) : undefined
    if (code !== undefined && isWorkflowHardFault(code)) throw new WorkflowExecutionError(code)
    const factContext = { toolName, sessionId: agent.session.id, callId, assetSnapshotDigest }
    const nativeReadback = await readNativeEvidence(ctx, agent, value, factContext, capability.id, invocation.budget.maxRamMiB, signal)
    signal.throwIfAborted()
    const evidence = extractVerifiedFacts(reply.result, { ...factContext, ...(nativeReadback && { nativeReadback }) })
    if (code) throw new WorkflowExecutionError('TOOL_FAILED')
    return { callId, nodeFingerprint, value, ...evidence }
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
 * @returns Native value and recomputed evidence after all tool work settles.
 */
export async function runWorkflowNode(ctx: Context, agent: Agent, request: WorkflowNodeRequest,
  signal: AbortSignal): Promise<WorkflowNodeResult> {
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
          return await ctx.agents.withInitiator(agent, () => dispatch(ctx, agent, request, callId, control))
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
        verifiedFacts: structuredClone(outcome?.verifiedFacts ?? []), receiptDigests: [...outcome?.receiptDigests ?? []],
      })
    } catch (cause) {
      if (!failure || (!isWorkflowHardFault(failure.code) && failure.code !== 'UNADMITTED_PLUGIN')) {
        throw new WorkflowExecutionError('LOG_FAILED', { cause })
      }
    }
  }
}
