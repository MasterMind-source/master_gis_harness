/** Serial GIS DAG execution through the owning Agent's guarded workflow bridge. */
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type GisAgentPlanning from '@deepseek-ai/dsh-gis-agent-planning'
import {
  acceptsWorkflowOutputTarget, isWorkflowHardFault, reduceWorkflowItems, WorkflowExecutionError, WorkflowValidationError,
  resolveWorkflowContent, workflowBatchSlot,
  type WorkflowHardFault, type WorkflowContent, type WorkflowExpectedInput,
  type CompiledGisWorkflowV2, type CompiledWorkflowNode, type WorkflowNodeResult, type WorkflowExtensionConfig,
} from '@deepseek-ai/dsh-gis-agent-planning'
import { z } from 'zod'
import {
  checkpointPorts, claimReceipt, persistReceipt, readReceipt, reductionFacts, WorkflowReceiptError, type ReceiptClaim,
} from './workflow-receipts.ts'
import {
  batchNodeFingerprint, batchPaths, batchSample, collectBatch, indexBatch, keyedBatchScopes,
  type BatchSample, type IndexedBatch, type Collection,
} from './workflow-runner-batch.ts'
import {
  classifiedWorkflowBusinessError, isWorkflowBusinessError, workflowBatchFailureCode,
  type WorkflowBatchPolicy, type WorkflowBusinessErrorCode,
} from './workflow-batch-errors.ts'
import { WorkflowRevMonitor } from './workflow-rev-monitor.ts'
import {
  GisWorkflowStore, WorkflowRunError, type ReadWorkflowDeployment, type WorkflowFence, type WorkflowRunId, type WorkflowSnapshot,
} from './workflow-store.ts'

type Value = WorkflowNodeResult['value']
type Ports = Record<string, Value>
type Sample = { index: number; last: boolean } & ({ item: Value; batch?: never } | { itemKey: string; batch: BatchSample })
type Task = { plan: CompiledWorkflowNode; sample?: Sample; outputTargets?: Record<string, string> }
type Claim = {
  bindings: Ports
  sampleId: string | null
  receipt: ReceiptClaim
  reduction?: Collection['reduction']
  admission: { checkDeploymentApproval: () => boolean }
}
type KeyedSample = Extract<Sample, { batch: BatchSample }>
const skipCode = z.object({ code: z.string().refine(isWorkflowBusinessError) })

const portValues = z.record(z.string(), z.json())
type Group = { stage: number; plans: CompiledWorkflowNode[]; batches: IndexedBatch[]; fanIds: string[] }

// Resolve dependencies before each lexically ordered node so imported step numbers retain call order.
function orderedPlans(compiled: CompiledGisWorkflowV2) {
  const remaining = new Map(compiled.nodePlans.map(plan => [plan.node.nodeId, plan]))
  const ordered: CompiledWorkflowNode[] = []
  const stack = [...remaining.keys()].sort().reverse()
  while (stack.length) {
    const id = stack.pop()
    if (id === undefined) break
    const plan = remaining.get(id)
    if (!plan) continue
    const parents = plan.incoming.map(edge => edge.fromNodeId).filter(key => remaining.has(key))
    if (parents.length) {
      stack.push(id, ...parents.reverse())
    } else {
      remaining.delete(id)
      ordered.push(plan)
    }
  }
  return ordered
}

function groups(compiled: CompiledGisWorkflowV2) {
  const indexed = new Map(compiled.nodePlans.flatMap(plan => plan.batch ? [[plan.node.nodeId, indexBatch(plan, plan.batch)]] : []))
  const fans = new Map<string, IndexedBatch>()
  const scopes = new Map<string, Group>()
  const reductions = new Map<string, CompiledWorkflowNode>()
  const groups = new Map<string, Group>()
  for (const plan of orderedPlans(compiled)) {
    const { nodeId, kind } = plan.node
    if (plan.reduce) reductions.set(nodeId, plan)
    // A collection starts a scalar stage after every key in its parent scope has settled.
    const parents = plan.incoming.map(edge => scopes.get(edge.fromNodeId))
    const stage = Math.max(0, ...parents.map(parent => parent?.stage ?? 0)) + (plan.collect ? 1 : 0)
    const upstream = new Set(plan.collect ? [] : parents.flatMap(parent => parent?.fanIds ?? []))
    if (kind === 'fan_out') {
      if (upstream.size) throw new WorkflowRunError('UNSUPPORTED_FAN_OUT')
      upstream.add(nodeId)
      const source = plan.incoming.find(edge => edge.toPort === 'input')
      const batch = source && indexed.get(source.fromNodeId)
      if (batch) fans.set(nodeId, batch)
    }
    const fanIds = [...upstream].sort()
    const key = [stage, ...fanIds].join(':')
    let group = groups.get(key)
    if (!group) {
      const sources = fanIds.map(id => fans.get(id))
      const batches = [...new Set(sources.filter(batch => batch !== undefined))]
      if (fanIds.length > 1 && sources.some(batch => batch === undefined)) throw new WorkflowRunError('UNSUPPORTED_FAN_OUT')
      const first = batches[0]
      if (first && batches.some(batch => batch.samples.size !== first.samples.size ||
        [...first.samples.keys()].some(itemKey => !batch.samples.has(itemKey)))) throw new WorkflowRunError('UNMATCHED_BATCH_KEY')
      group = { stage, plans: [], batches, fanIds }
      groups.set(key, group)
    }
    group.plans.push(plan)
    scopes.set(nodeId, group)
  }
  const destinations = new Map<string, { batch: IndexedBatch; slot: string; parameter: string }[]>()
  for (const batch of new Set(fans.values())) {
    const first = batch.samples.values().next().value
    if (!first) throw new WorkflowRunError('INVALID_BINDINGS')
    const consumers = compiled.nodePlans.filter(({ node }) => node.enabled !== false && scopes.get(node.nodeId)?.batches.includes(batch))
    for (const slot of Object.keys(first.outputs)) {
      const qualified = consumers.filter(plan => slot.startsWith(plan.node.nodeId + '-') &&
        acceptsWorkflowOutputTarget(plan, slot.slice(plan.node.nodeId.length + 1)))
      const candidates = qualified.length ? qualified : consumers.filter(plan => acceptsWorkflowOutputTarget(plan, slot))
      if (candidates.length > 1) throw new WorkflowRunError('AMBIGUOUS_BATCH_OUTPUT')
      const [plan] = candidates
      if (!plan) continue
      const { nodeId } = plan.node
      const parameter = qualified.length ? slot.slice(nodeId.length + 1) : slot
      const outputs = destinations.get(nodeId) ?? []
      if (outputs.some(output => output.parameter === parameter)) throw new WorkflowRunError('AMBIGUOUS_BATCH_OUTPUT')
      outputs.push({ batch, slot, parameter })
      destinations.set(nodeId, outputs)
    }
  }
  const ordered = [...groups.values()].sort((a, b) => a.stage - b.stage || a.fanIds.length - b.fanIds.length)
  return { scopes, groups: ordered, fans, destinations, reductions }
}

type Schedule = ReturnType<typeof groups>

function outputs(compiled: CompiledGisWorkflowV2, plan: CompiledWorkflowNode, value: Value, resultPorts?: Ports): Ports {
  const result: Ports = {}
  for (const { fromNodeId, fromPort } of compiled.workflow.edges) {
    if (fromNodeId !== plan.node.nodeId) continue
    let port = value
    if (plan.node.kind === 'tool') {
      if (resultPorts && Object.hasOwn(resultPorts, fromPort)) {
        port = resultPorts[fromPort] ?? null
      } else if (value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, fromPort)) {
        port = value[fromPort] ?? null
      } else if (fromPort !== 'result' && typeof value === 'object') {
        throw new WorkflowRunError('INVALID_BINDINGS')
      }
    }
    if (port == null) throw new WorkflowRunError('INVALID_BINDINGS')
    result[fromPort] = port
  }
  return result
}

/** One serial driver per leased run. A paused run finishes its in-flight sample before resuming. */
export class GisWorkflowRunner extends GisWorkflowStore {
  private readonly active = new Map<string, AbortController>()
  private readonly businessSkips: ReadonlySet<WorkflowBusinessErrorCode>

  /** @param path - Host SQLite file.
   * @param agent - Live Session owner.
   * @param executeWorkflowNode - Bound planning service method.
   * @param extensions - Trusted store and signing key settings shared with the executor.
   * @param batchPolicy - Content read limits and business skip allowlist. Omission stops on any tool failure.
   * @param readDeployment - Active Host deployment. Omission uses the standalone ledger domain.
   */
  constructor(path: string, private readonly agent: Agent,
    private readonly executeWorkflowNode: GisAgentPlanning['executeWorkflowNode'], extensions?: WorkflowExtensionConfig,
    private readonly batchPolicy?: WorkflowBatchPolicy, readDeployment?: ReadWorkflowDeployment) {
    const codes = batchPolicy?.skipBusinessErrors ?? []
    if (codes.some(code => !isWorkflowBusinessError(code))) throw new Error('Invalid workflow business skip code')
    super(path, extensions, readDeployment)
    this.businessSkips = new Set(codes)
  }

  /**
   * Signal cancellation to the active dispatch for this run.
   * @param runId - Local dispatch to stop and drain during Host teardown.
   */
  abortDispatch(runId: WorkflowRunId): void {
    this.active.get(runId)?.abort()
  }

  override cancelRun(runId: WorkflowRunId, fence: WorkflowFence) {
    super.cancelRun(runId, fence)
    this.active.get(runId)?.abort()
  }

  override haltForHardFault(runId: WorkflowRunId, fence: WorkflowFence, code: WorkflowHardFault): boolean {
    const persisted = super.haltForHardFault(runId, fence, code)
    if (persisted) this.abortDispatch(runId)
    return persisted
  }

  private bindings(runId: WorkflowRunId, { plan, sample }: Task, schedule: Schedule) {
    const bindings: Ports = {}
    const parentKeys = new Map<string, string>()
    let collection: Collection | undefined
    for (const edge of plan.incoming) {
      const from = edge.fromNodeId
      const scope = schedule.scopes.get(from)
      if (plan.collect) {
        collection = collectBatch(this.db, runId, plan, scope?.batches ?? [])
        if (collection.skippedBatchItems.some(skip => !this.businessSkips.has(skip.code))) throw new WorkflowReceiptError()
        bindings[edge.toPort] = collection.values
        continue
      }
      const scoped = scope?.fanIds.length
      const keyed = scoped && sample?.batch
      const row = scoped
        ? this.db.prepare(`SELECT item_key,outputs_json FROM workflow_samples
          WHERE run_id=? AND node_id=? AND ${keyed ? 'item_key' : 'sample_index'}=? AND state='completed'`)
          .get(runId, from, sample?.batch ? sample.itemKey : sample?.index ?? -1)
        : this.db.prepare(`SELECT '' AS item_key,outputs_json FROM workflow_nodes
          WHERE run_id=? AND node_id=? AND state='completed' AND verified=1`).get(runId, edge.fromNodeId)
      if (!row) throw new WorkflowRunError(keyed ? 'UNMATCHED_BATCH_KEY' : 'NODE_NOT_READY')
      parentKeys.set(from, String(row.item_key))
      if (plan.node.kind === 'fan_out') continue
      const value = portValues.parse(JSON.parse(String(row.outputs_json)))[edge.fromPort]
      if (value === null && edge.fromPort === 'chart' && schedule.reductions.has(from)) {
        // Claim the consumer so its failure is recorded against that node before any tool dispatch.
        bindings[edge.toPort] = null
        continue
      }
      if (value == null) throw new WorkflowRunError('INVALID_BINDINGS')
      const slots = schedule.fans.get(from)?.slots
      const port = plan.workflowContract?.inputs.find(port => port.name === edge.toPort)
      if (slots && port) {
        const slot = workflowBatchSlot(plan.node, port, slots)
        const selected = slot === undefined ? value : portValues.parse(value)[slot]
        if (selected == null) throw new WorkflowRunError('INVALID_BINDINGS')
        bindings[edge.toPort] = selected
      } else {
        bindings[edge.toPort] = value
      }
    }
    return { bindings, parentKeys, collection }
  }

  private *tasks(runId: WorkflowRunId, compiled: CompiledGisWorkflowV2, schedule: Schedule, only?: string): Generator<Task> {
    for (const { plans, batches, fanIds } of schedule.groups.values()) {
      const selected = only ? plans.filter(plan => plan.node.nodeId === only) : plans
      if (!selected.length) continue
      if (!fanIds.length) {
        for (const plan of selected) yield { plan }
        continue
      }
      const first = batches[0]
      if (first) {
        for (const [index, itemKey] of [...first.samples.keys()].entries()) {
          const batch = batchSample(batches, itemKey)
          const sample = { index, itemKey, batch, last: index === first.samples.size - 1 }
          for (const plan of selected) {
            const destinations = schedule.destinations.get(plan.node.nodeId)
            const outputTargets = destinations && Object.fromEntries(destinations.map(({ batch: source, slot, parameter }) => {
              const path = batch.sources[source.nodeId]?.outputs[slot]
              if (path === undefined) throw new WorkflowRunError('INVALID_BINDINGS')
              return [parameter, path]
            }))
            yield { plan, sample, ...(outputTargets && { outputTargets }) }
          }
        }
        continue
      }
      const fan = plans[0]
      if (!fan) throw new WorkflowRunError('NODE_NOT_READY')
      const source = fan.incoming.find(edge => edge.toPort === 'input')
      if (!source) throw new WorkflowRunError('INVALID_BINDINGS')
      const row = this.db.prepare(`SELECT outputs_json FROM workflow_nodes
        WHERE run_id=? AND node_id=? AND state='completed' AND verified=1`).get(runId, source.fromNodeId)
      if (!row) throw new WorkflowRunError('NODE_NOT_READY')
      const items = portValues.parse(JSON.parse(String(row.outputs_json)))[source.fromPort]
      if (!Array.isArray(items) || !items.length) throw new WorkflowRunError('INVALID_BINDINGS')
      if (items.length > compiled.workflow.budget.maxFanOutItems) throw new WorkflowRunError('BUDGET_EXCEEDED')
      for (const [index, item] of items.entries()) {
        for (const plan of selected) yield { plan, sample: { index, item, last: index === items.length - 1 } }
      }
    }
  }

  private reopenBatchNodes(runId: WorkflowRunId, scopes: ReturnType<typeof keyedBatchScopes>, only?: string) {
    const reopen = this.db.prepare(`UPDATE workflow_nodes SET state='pending',verified=0,finished_at=NULL
      WHERE run_id=? AND node_id=? AND state='completed'`)
    for (const nodeId of scopes.keys()) {
      if (only === undefined || nodeId === only) reopen.run(runId, nodeId)
    }
  }

  private skippedParent(runId: WorkflowRunId, plan: CompiledWorkflowNode, sample: KeyedSample) {
    for (const edge of plan.incoming) {
      const row = this.db.prepare(`SELECT error_json FROM workflow_samples WHERE run_id=? AND node_id=?
        AND item_key=? AND state='skipped_business_error'`).get(runId, edge.fromNodeId, sample.itemKey)
      if (row) return skipCode.parse(JSON.parse(String(row.error_json))).code
    }
  }

  private settleBatchNode(runId: WorkflowRunId, nodeId: string, last: boolean, now: number) {
    this.db.prepare(`UPDATE workflow_nodes SET state=?,finished_at=?,verified=?,outputs_json='{}',receipt_digest=NULL,
      verified_facts_json='[]' WHERE run_id=? AND node_id=?`)
      .run(last ? 'completed' : 'pending', last ? now : null, Number(last), runId, nodeId)
  }

  private markBusinessSkip(runId: WorkflowRunId, nodeId: string, sample: KeyedSample, sampleId: string,
    code: WorkflowBusinessErrorCode, now: number) {
    this.db.prepare(`UPDATE workflow_samples SET state='skipped_business_error',finished_at=?,error_json=?,
      input_digest=?,params_json=?,outputs_json='{}',verified_facts_json='[]',receipt_digest=NULL WHERE sample_id=?`)
      .run(now, JSON.stringify({ code, nodeId }), sample.batch.inputDigest, JSON.stringify({ batch: sample.batch }), sampleId)
    this.settleBatchNode(runId, nodeId, sample.last, now)
  }

  private invalidateDependents(runId: WorkflowRunId, compiled: CompiledGisWorkflowV2, nodeId: string, itemKey?: string) {
    const dependents = new Set([nodeId])
    const invalidateNode = this.db.prepare(`UPDATE workflow_nodes SET state='dirty',verified=0,
      finished_at=NULL,receipt_digest=NULL,outputs_json='{}',verified_facts_json='[]'
      WHERE run_id=? AND node_id=? AND state='completed'`)
    const invalidateSample = this.db.prepare(`UPDATE workflow_samples SET state='pending_reuse'
      WHERE run_id=? AND node_id=? AND (? IS NULL OR item_key=?) AND state='completed'`)
    for (const plan of compiled.nodePlans) {
      if (!plan.incoming.some(edge => dependents.has(edge.fromNodeId))) continue
      dependents.add(plan.node.nodeId)
      invalidateNode.run(runId, plan.node.nodeId)
      invalidateSample.run(runId, plan.node.nodeId, itemKey ?? null, itemKey ?? null)
    }
  }

  private claim(runId: WorkflowRunId, fence: WorkflowFence, task: Task, schedule: Schedule, single: boolean) {
    const { plan, sample, outputTargets } = task
    return this.approved(runId, fence, (run, checked) => {
      if (run.state === 'paused') return 'stop'
      if (run.publicationIntent) throw new WorkflowRunError('PUBLICATION_PENDING')
      if (run.state !== 'running') throw new WorkflowRunError('INVALID_STATE')
      const { nodeId } = plan.node
      if (plan.extensionBinding && !isDeepStrictEqual(plan.extensionBinding,
        checked.nodePlans.find(candidate => candidate.node.nodeId === nodeId)?.extensionBinding)) {
        throw new WorkflowRunError('APPROVAL_DIGEST_MISMATCH')
      }
      const row = this.db.prepare('SELECT state,node_fingerprint,attempt FROM workflow_nodes WHERE run_id=? AND node_id=?')
        .get(runId, nodeId)
      if (row?.node_fingerprint !== plan.nodeFingerprint) throw new WorkflowRunError('NODE_NOT_READY')
      if (row.state === 'skipped' || (row.state === 'completed' && !plan.collect)) return 'skip'
      if (row.state !== 'pending' && row.state !== 'dirty' && row.state !== 'completed') throw new WorkflowRunError('NODE_NOT_READY')
      const now = Date.now()
      if (plan.node.enabled === false) {
        this.db.prepare("UPDATE workflow_nodes SET state='skipped',finished_at=? WHERE run_id=? AND node_id=?")
          .run(now, runId, nodeId)
        return 'skip'
      }
      const prior = sample && this.db.prepare(`SELECT sample_id,state,item_key,input_digest,receipt_digest,outputs_json,
        verified_facts_json,error_json FROM workflow_samples WHERE run_id=? AND node_id=?
        AND ${sample.batch ? 'item_key' : 'sample_index'}=?`).get(runId, nodeId, sample.batch ? sample.itemKey : sample.index)
      if (prior?.state === 'completed' && !sample?.batch) return 'skip'
      const itemKey = sample?.batch ? sample.itemKey : sample ? String(prior?.item_key ?? sample.index) : ''
      const sampleId = sample ? String(prior?.sample_id ?? randomUUID()) : null
      if (sample?.batch && sampleId) {
        const skipped = this.skippedParent(runId, plan, sample) ??
          (prior?.state === 'skipped_business_error' && prior.input_digest === sample.batch.inputDigest
            ? skipCode.parse(JSON.parse(String(prior.error_json))).code : undefined)
        if (skipped && this.businessSkips.has(skipped)) {
          if (single && prior?.state === 'completed') this.invalidateDependents(runId, checked, nodeId, itemKey)
          this.markBusinessSkip(runId, nodeId, sample, sampleId, skipped, now)
          return 'skip'
        }
      }
      const { bindings, parentKeys, collection } = this.bindings(runId, task, schedule)
      const { skippedBatchItems = [], reduction } = collection ?? {}
      const fanSource = sample?.batch ? schedule.fans.get(nodeId) : undefined
      const collectSource = plan.collect && plan.incoming[0]?.fromNodeId
      const parents = collection?.parents ?? [...parentKeys].flatMap(([stepId, key]) => {
        if (stepId === fanSource?.nodeId) return []
        const parent = this.getStepReceipt(runId, stepId, key)
        const scope = schedule.scopes.get(stepId)
        if (!parent) {
          if (sample?.batch || scope?.stage) throw new WorkflowRunError('NODE_NOT_READY')
          return []
        }
        const upstream = schedule.reductions.get(stepId)
        if (single && upstream) {
          const source = upstream.incoming[0]?.fromNodeId
          this.verifyReduction(runId, upstream, schedule.scopes.get(source ?? '')?.batches ?? [], parent)
          if (parent.metadata.skippedBatchItems?.some(skip => !this.businessSkips.has(skip.code))) throw new WorkflowReceiptError()
        }
        return [parent]
      })
      const receipt = claimReceipt(this.db, plan, {
        ...run, runId, bindings, itemKey, attempt: Number(row.attempt) + 1,
        ...(collectSource && parents.length && { collectedFrom: collectSource }),
        ...(skippedBatchItems.length || reduction ? { skippedBatchItems } : {}),
        ...(reduction && { reductionDigest: reduction.inputDigest }),
        ...(sample?.batch ? {
          batchInputDigest: sample.batch.inputDigest, outputTargets,
          sampleFingerprint: batchNodeFingerprint(plan, run.assetSnapshotDigest, fanSource),
          ...(fanSource && { batchSource: fanSource.nodeId }),
        } : sample && { item: sample.item }),
      }, parents)
      if (row.state === 'completed') {
        const previous = this.getStepReceipt(runId, nodeId)
        if (previous?.inputDigest === receipt.inputDigest && previous.paramsDigest === receipt.paramsDigest &&
          previous.metadata.nodeFingerprint === plan.nodeFingerprint &&
          isDeepStrictEqual(previous.upstreamReceiptDigests, receipt.upstreamReceiptDigests) &&
          (!reduction || (previous.metadata.reduce &&
            isDeepStrictEqual(previous.metadata.skippedBatchItems, skippedBatchItems)))) return 'skip'
        this.invalidateDependents(runId, checked, nodeId)
      }
      if (sample?.batch && sampleId && prior?.input_digest === sample.batch.inputDigest &&
        (prior.state === 'completed' || prior.state === 'pending_reuse') && typeof prior.receipt_digest === 'string') {
        const raw = this.db.prepare('SELECT * FROM workflow_step_receipts WHERE receipt_digest=?').get(prior.receipt_digest)
        if (!raw) throw new WorkflowReceiptError()
        const previous = readReceipt(raw)
        if (previous.runId !== runId || previous.stepId !== nodeId || previous.itemKey !== itemKey ||
          previous.stepStatus !== 'completed' || previous.revision > run.revision) throw new WorkflowReceiptError()
        checkpointPorts(previous, prior.outputs_json, prior.verified_facts_json)
        const fingerprint = previous.metadata.sampleFingerprint ?? previous.metadata.nodeFingerprint
        const expected = previous.metadata.sampleFingerprint ? receipt.metadata.sampleFingerprint : receipt.metadata.nodeFingerprint
        const upstream = previous.metadata.sampleFingerprint || !fanSource ? receipt.upstreamReceiptDigests :
          [this.getStepReceipt(runId, fanSource.nodeId)?.receiptDigest]
        if (fingerprint === expected && !isDeepStrictEqual(previous.metadata.extensionSnapshot, receipt.metadata.extensionSnapshot)) {
          throw new WorkflowRunError('APPROVAL_DIGEST_MISMATCH')
        }
        if (fingerprint === expected && previous.inputDigest === receipt.inputDigest &&
          previous.metadata.batchInputDigest === sample.batch.inputDigest &&
          isDeepStrictEqual(previous.upstreamReceiptDigests, upstream)) {
          this.db.prepare('UPDATE workflow_samples SET state=\'completed\',params_json=? WHERE sample_id=?')
            .run(JSON.stringify({ batch: sample.batch, bindings, outputTargets, reused: true }), sampleId)
          this.settleBatchNode(runId, nodeId, sample.last, now)
          return 'skip'
        }
      }
      if (single && sample?.batch && prior?.state === 'completed') this.invalidateDependents(runId, checked, nodeId, itemKey)
      this.db.prepare(`UPDATE workflow_nodes SET state='running',verified=0,receipt_digest=NULL,outputs_json='{}',verified_facts_json='[]',
        attempt=attempt+1,started_at=coalesce(started_at,?) WHERE run_id=? AND node_id=?`).run(now, runId, nodeId)
      if (sample && sampleId !== null) {
        if (sample.batch && (prior?.state === 'completed' || prior?.state === 'pending_reuse')) {
          this.db.prepare('DELETE FROM workflow_artifacts WHERE sample_id=?').run(sampleId)
        }
        this.db.prepare(`INSERT INTO workflow_samples
          (sample_id,run_id,node_id,sample_index,item_key,input_digest,state,params_json,started_at)
          VALUES(?,?,?,?,?,?,'running',?,?) ON CONFLICT(sample_id) DO UPDATE SET state='running',started_at=excluded.started_at,
          sample_index=excluded.sample_index,input_digest=excluded.input_digest,params_json=excluded.params_json,
          finished_at=NULL,error_json=NULL,outputs_json='{}',verified_facts_json='[]',receipt_digest=NULL`)
          .run(sampleId, runId, nodeId, sample.index, itemKey, sample.batch?.inputDigest ?? receipt.inputDigest,
            JSON.stringify(sample.batch ? { batch: sample.batch, bindings, outputTargets } : { item: sample.item, bindings }), now)
      }
      const { approvalId } = run
      const admission = {
        checkDeploymentApproval: () => {
          const current = this.readRun(runId)
          return current.revision === fence.expectedRevision && current.leaseGeneration === fence.expectedLeaseGeneration &&
            (current.state === 'running' || current.state === 'paused') && current.approvalId === approvalId &&
            this.hasDeploymentApproval(approvalId)
        },
      }
      return { bindings, sampleId, receipt, reduction, admission }
    })
  }

  private finishBusinessSkip(runId: WorkflowRunId, fence: WorkflowFence, nodeId: string, sample: KeyedSample,
    sampleId: string, code: WorkflowBusinessErrorCode, elapsed: number) {
    return this.approved(runId, fence, (run) => {
      if (run.publicationIntent) throw new WorkflowRunError('PUBLICATION_PENDING')
      if (run.state !== 'running' && run.state !== 'paused') throw new WorkflowRunError('INVALID_STATE')
      const active = this.db.prepare(`SELECT 1 FROM workflow_samples s JOIN workflow_nodes n USING(run_id,node_id)
        WHERE sample_id=? AND s.state='running' AND n.state='running'`).get(sampleId)
      if (!active) throw new WorkflowRunError('NODE_NOT_READY')
      this.db.prepare('UPDATE workflow_runs SET execution_ms=execution_ms+? WHERE run_id=?').run(elapsed, runId)
      this.markBusinessSkip(runId, nodeId, sample, sampleId, code, Date.now())
      return run.state === 'paused'
    })
  }

  private finish(runId: WorkflowRunId, fence: WorkflowFence, { plan, sample }: Task, claim: Claim, ports: Ports,
    elapsedMs: number, result?: WorkflowNodeResult) {
    return this.approved(runId, fence, (run) => {
      if (run.state !== 'running' && run.state !== 'paused') throw new WorkflowRunError('INVALID_STATE')
      if (run.publicationIntent) throw new WorkflowRunError('PUBLICATION_PENDING')
      const { nodeId } = plan.node
      const now = Date.now()
      this.db.prepare('UPDATE workflow_runs SET execution_ms=execution_ms+? WHERE run_id=?').run(elapsedMs, runId)
      const { reduce } = claim.receipt.metadata
      const verifiedFacts = reduce ? reductionFacts(reduce.outputs, reduce.parentMetric) : result?.verifiedFacts ?? []
      const facts = JSON.stringify(verifiedFacts)
      const values = JSON.stringify(ports)
      const digest = persistReceipt(this.db, claim.receipt, (result?.artifacts ?? []).map(({ path, sha256, sizeBytes }) =>
        ({ path, sha256, sizeBytes: sizeBytes ?? null, publicationState: 'reported' })), { ports, result, verifiedFacts })
      if (claim.sampleId) {
        const sampleWrite = this.db.prepare(`UPDATE workflow_samples SET state='completed',finished_at=?,verified_facts_json=?,
          outputs_json=?,receipt_digest=?
          WHERE sample_id=? AND state='running'`).run(now, facts, values, digest, claim.sampleId)
        if (sampleWrite.changes !== 1) throw new WorkflowRunError('NODE_NOT_READY')
      }
      for (const artifact of result?.artifacts ?? []) {
        const published = this.db.prepare(`UPDATE workflow_artifacts SET mime_type=?,metadata_json=?,updated_at=?
          WHERE run_id=? AND node_id=? AND sample_id IS ? AND revision=? AND lease_generation=?
          AND publication_state='published' AND artifact_path=? AND sha256=?`)
          .run(artifact.mediaType ?? null, JSON.stringify(artifact), now, runId, nodeId, claim.sampleId,
            run.revision, run.leaseGeneration, artifact.path, artifact.sha256)
        if (published.changes) continue
        this.db.prepare(`INSERT INTO workflow_artifacts(artifact_id,run_id,node_id,sample_id,artifact_path,sha256,mime_type,
          metadata_json,publication_state,revision,lease_generation,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,?,'reported',?,?,?,?)`).run(randomUUID(), runId, nodeId, claim.sampleId,
          artifact.path, artifact.sha256, artifact.mediaType ?? null, JSON.stringify(artifact),
          run.revision, run.leaseGeneration, now, now)
      }
      const done = !sample || sample.last
      const nodeWrite = this.db.prepare(`UPDATE workflow_nodes SET state=?,finished_at=?,verified=?,outputs_json=?,receipt_digest=?,
        verified_facts_json=? WHERE run_id=? AND node_id=? AND state='running'`)
        .run(done ? 'completed' : 'pending', done ? now : null, Number(done), sample ? '{}' : values,
          sample ? null : digest, sample ? '[]' : facts, runId, nodeId)
      if (nodeWrite.changes !== 1) throw new WorkflowRunError('NODE_NOT_READY')
      return run.state === 'paused'
    })
  }

  private async verifyInputs(files: readonly WorkflowContent[], deadline: number, signal: AbortSignal) {
    const workspaceRoot = this.agent.session.header.cwd
    if (!workspaceRoot) throw new WorkflowRunError('INVALID_BINDINGS')
    const policy = this.batchPolicy?.content
    const timeoutMs = Math.min(policy?.timeoutMs ?? 60_000, Math.ceil(deadline - performance.now()))
    try {
      const measured = await resolveWorkflowContent(files.map(file => file.path), { ...policy, workspaceRoot, timeoutMs, signal })
      for (const file of files) {
        const actual = measured.get(file.path)
        if (!actual || actual.kind !== file.kind || actual.sha256 !== file.sha256 || actual.sizeBytes !== file.sizeBytes) {
          throw new WorkflowRunError('APPROVAL_DIGEST_MISMATCH')
        }
      }
      return measured
    } catch (error) {
      if (signal.aborted) throw new WorkflowExecutionError('CANCELLED', { cause: error })
      if (!(error instanceof WorkflowValidationError)) throw error
      throw new WorkflowRunError(error.code === 'BUDGET_EXCEEDED' ? error.code : 'APPROVAL_DIGEST_MISMATCH')
    }
  }

  private async drive(runId: WorkflowRunId, observed: WorkflowFence, resume: boolean, only?: string): Promise<WorkflowSnapshot> {
    const fence = { ...observed }
    if (resume && !this.active.has(runId)) this.reconcilePublicationIntents(runId, fence)
    const { compiled, deadline } = this.approved(runId, fence, (run, current) => {
      if (run.publicationIntent) throw new WorkflowRunError('PUBLICATION_PENDING')
      if (this.active.has(runId) || (run.state !== 'ready' && !(resume && run.state === 'paused')) ||
        this.db.prepare("SELECT 1 FROM workflow_nodes WHERE run_id=? AND state='running'").get(runId)) {
        throw new WorkflowRunError('INVALID_STATE')
      }
      if (only !== undefined) {
        const plan = current.nodePlans.find(p => p.node.nodeId === only)
        if (!plan || plan.incoming.some(edge => !this.db.prepare(`SELECT 1 FROM workflow_nodes
          WHERE run_id=? AND node_id=? AND state='completed'`).get(runId, edge.fromNodeId))) {
          throw new WorkflowRunError('NODE_NOT_READY')
        }
      }
      const remainingMs = current.workflow.budget.maxWallClockSec * 1_000 - run.executionMs
      if (remainingMs <= 0) throw new WorkflowRunError('BUDGET_EXCEEDED')
      this.db.prepare("UPDATE workflow_runs SET state='running' WHERE run_id=?").run(runId)
      return { compiled: current, deadline: performance.now() + remainingMs }
    })
    const control = new AbortController()
    this.active.set(runId, control)
    let diagnostic: string | undefined
    let startedAt: number | undefined
    const elapsed = () => startedAt === undefined ? 0 : Math.ceil(performance.now() - startedAt)
    try {
      const schedule = groups(compiled)
      const files = compiled.nodePlans.flatMap(({ batch }) => {
        if (batch && !batch.content && batchPaths(batch).length) throw new WorkflowRunError('APPROVAL_DIGEST_MISMATCH')
        return batch?.content ?? []
      })
      const expected = new Map<string, WorkflowExpectedInput>()
      if (files.length) {
        startedAt = performance.now()
        for (const [path, file] of await this.verifyInputs(files, deadline, control.signal)) expected.set(path, file)
      }
      const verified = new Set(expected.keys())
      this.approved(runId, fence, () => {
        if (startedAt !== undefined) {
          this.db.prepare('UPDATE workflow_runs SET execution_ms=execution_ms+? WHERE run_id=?').run(elapsed(), runId)
          startedAt = undefined
        }
        const scopes = keyedBatchScopes(compiled)
        this.prepareBatchSamples(runId, scopes)
        this.reopenBatchNodes(runId, scopes, only)
      })
      for (const task of this.tasks(runId, compiled, schedule, only)) {
        if (performance.now() >= deadline) throw new WorkflowRunError('BUDGET_EXCEEDED')
        const inputs = task.sample?.batch ? Object.values(task.sample.batch.sources).flatMap(source =>
          Object.entries(source.inputs).flatMap(([port, path]) => {
            const file = source.slots[port]?.type === 'path' && expected.get(path)
            return file ? [file] : []
          })) : []
        // A previous asynchronous tool may have replaced a later sample before its checkpoint is claimed.
        const stale = (task.plan.collect ? files : inputs).filter(file => !verified.has(file.path))
        if (stale.length && (task.plan.collect
          ? this.db.prepare("SELECT 1 FROM workflow_nodes WHERE run_id=? AND node_id=? AND state='completed'")
            .get(runId, task.plan.node.nodeId)
          : this.db.prepare(`SELECT 1 FROM workflow_samples WHERE run_id=?
            AND node_id=? AND item_key=? AND state IN ('completed','pending_reuse','skipped_business_error')`)
            .get(runId, task.plan.node.nodeId, task.sample?.batch ? task.sample.itemKey : ''))) {
          startedAt = performance.now()
          await this.verifyInputs(stale, deadline, control.signal)
          verified.clear()
          for (const file of stale) verified.add(file.path)
          this.write(runId, fence, () => {
            this.db.prepare('UPDATE workflow_runs SET execution_ms=execution_ms+? WHERE run_id=?').run(elapsed(), runId)
          })
          startedAt = undefined
        }
        const claim = this.claim(runId, fence, task, schedule, only !== undefined)
        if (claim === 'stop') return this.getRunSnapshot(runId)
        if (claim === 'skip') continue
        startedAt = performance.now()
        const { plan, sample, outputTargets } = task
        const { node } = plan
        if (Object.values(claim.bindings).includes(null)) throw new WorkflowRunError('UNAVAILABLE_INPUT')
        let result: WorkflowNodeResult | undefined
        let value: Value
        if (node.kind === 'reduce') {
          if (!claim.reduction) throw new WorkflowRunError('INVALID_BINDINGS')
          const { source, input } = claim.reduction
          const ports = reduceWorkflowItems(node.params, input)
          claim.receipt.metadata.reduce = { ...source, outputs: ports }
          const paused = this.finish(runId, fence, task, claim, ports, elapsed())
          startedAt = undefined
          if (paused) return this.getRunSnapshot(runId)
          continue
        }
        if (node.kind === 'tool') {
          const remaining = Math.ceil(deadline - performance.now())
          if (remaining <= 0) throw new WorkflowRunError('BUDGET_EXCEEDED')
          const timer = remaining <= 2_147_483_647 ? AbortSignal.timeout(remaining) : undefined
          const signal = timer ? AbortSignal.any([control.signal, timer]) : control.signal
          const publication = { started: false }
          const expectedInputs = Object.freeze(Object.fromEntries(inputs.map(file => [file.path, file])))
          verified.clear()
          try {
            result = await this.executeWorkflowNode(this.agent, {
              compiled, runId, nodeId: node.nodeId, bindings: claim.bindings,
              ...claim.admission,
              ...(sample?.batch && { batch: { itemKey: sample.itemKey, outputTargets: outputTargets ?? {}, expectedInputs } }),
              ...(plan.extensionBinding && { extensionSnapshot: plan.extensionBinding }),
              onInputSnapshot(path, sha256, sizeBytes) {
                for (const file of inputs) {
                  const member = file.members && path.startsWith(file.path + '/')
                  const pin = member ? file.members[path.slice(file.path.length + 1)] : file.path === path ? file : undefined
                  if (member && !pin || pin && (pin.sha256 !== sha256 || pin.sizeBytes !== sizeBytes)) {
                    throw new WorkflowRunError('APPROVAL_DIGEST_MISMATCH')
                  }
                  if (pin) return
                }
                const files = claim.receipt.metadata.inputFiles ??= []
                const prior = files.find(file => file.path === path)
                if (prior && (prior.sha256 !== sha256 || prior.sizeBytes !== sizeBytes)) throw new WorkflowReceiptError()
                if (!prior) files.push({ path, sha256, sizeBytes, evidence: 'recorded-at-execution' })
              },
              beforeCommit: ([first, ...sandboxSiblings]) => {
                publication.started = true
                if (!first) throw new WorkflowRunError('PUBLICATION_CONFLICT')
                if (outputTargets && ![first, ...sandboxSiblings].some(({ artifactPath }) =>
                  Object.values(outputTargets).some(path => artifactPath === path || artifactPath.startsWith(path + '/')))) {
                  throw new WorkflowRunError('PUBLICATION_CONFLICT')
                }
                const id = this.recordPublicationIntent(runId, {
                  ...fence, ...first, nodeId: node.nodeId, sandboxSiblings,
                  ...(claim.sampleId && { sampleId: claim.sampleId }),
                })
                return () => { this.confirmPublication(runId, fence, id, claim.receipt) }
              },
            }, signal)
          } catch (error) {
            if (timer?.aborted && error instanceof WorkflowExecutionError && error.code === 'CANCELLED' && !control.signal.aborted) {
              throw new WorkflowRunError('BUDGET_EXCEEDED')
            }
            const code = classifiedWorkflowBusinessError(error)
            if (sample?.batch && claim.sampleId && !publication.started && !signal.aborted && code && this.businessSkips.has(code)) {
              const paused = this.finishBusinessSkip(runId, fence, node.nodeId, sample, claim.sampleId, code, elapsed())
              startedAt = undefined
              if (paused) return this.getRunSnapshot(runId)
              continue
            }
            throw error
          }
          if (!result.verified || result.nodeFingerprint !== plan.nodeFingerprint) {
            diagnostic = result.diagnostic
            throw new WorkflowRunError('UNVERIFIED_RESULT')
          }
          value = result.value
        } else if (node.kind === 'input') {
          value = node.params.value ?? node.params.items ?? node.params.path ??
            (plan.batch ? plan.batch.samples.map(entry => ({ ...entry })) : null)
        } else if (node.kind === 'fan_out') {
          const source = schedule.fans.get(node.nodeId)
          value = sample?.batch ? (source && sample.batch.sources[source.nodeId]?.inputs) ?? null : sample?.item ?? null
        } else {
          value = claim.bindings.input ?? null
        }
        const paused = this.finish(runId, fence, task, claim, outputs(compiled, plan, value, result?.outputPorts), elapsed(), result)
        startedAt = undefined
        if (paused) return this.getRunSnapshot(runId)
      }
      this.approved(runId, fence, (run, current) => {
        if (run.state !== 'running') return
        const state = this.completedReceipts(runId, current) ? 'completed' : 'ready'
        this.db.prepare('UPDATE workflow_runs SET state=? WHERE run_id=?').run(state, runId)
      })
      return this.getRunSnapshot(runId)
    } catch (error) {
      const code = classifiedWorkflowBusinessError(error) ?? workflowBatchFailureCode(error) ??
        (error instanceof WorkflowRunError || error instanceof WorkflowExecutionError ? error.code : 'EXECUTION_FAILED')
      const fault = code === 'UNADMITTED_PLUGIN' ? 'ACTIVATION_DENIED' : code
      if (isWorkflowHardFault(fault)) {
        new WorkflowRevMonitor(this).review(runId, fence, { hardFault: fault })
      } else {
        this.write(runId, fence, (run) => {
          if (run.state !== 'running' && run.state !== 'paused') return
          this.db.prepare('UPDATE workflow_runs SET execution_ms=execution_ms+? WHERE run_id=?').run(elapsed(), runId)
          this.recordFailure(runId, code, false, diagnostic)
        })
      }
      throw error
    } finally {
      this.active.delete(runId)
    }
  }

  /**
   * Begin serial dispatch of a ready workflow.
   * @param runId - Approved and leased run.
   * @param fence - Captured counters.
   * @returns Snapshot at completion or pause.
   */
  startRun(runId: WorkflowRunId, fence: WorkflowFence): Promise<WorkflowSnapshot> {
    return this.drive(runId, fence, false)
  }

  /**
   * Drive a ready or paused workflow until it stops.
   * @param runId - Ready or paused run.
   * @param fence - Captured counters.
   * @returns Snapshot after draining unfinished nodes and samples.
   */
  runToCompletion(runId: WorkflowRunId, fence: WorkflowFence): Promise<WorkflowSnapshot> {
    return this.drive(runId, fence, true)
  }

  /**
   * Continue a workflow from its durable checkpoints.
   * @param runId - Run to continue after the prior dispatch settles.
   * @param fence - Current counters.
   * @returns Snapshot at completion or the next pause.
   */
  resumeRun(runId: WorkflowRunId, fence: WorkflowFence): Promise<WorkflowSnapshot> {
    return this.runToCompletion(runId, fence)
  }

  /**
   * Dispatch only the selected node and its unfinished samples.
   * @param runId - Ready or paused run.
   * @param nodeId - Node with completed dependencies.
   * @param fence - Captured counters.
   * @returns Snapshot after the selected node's remaining samples.
   */
  runSingleNode(runId: WorkflowRunId, nodeId: string, fence: WorkflowFence): Promise<WorkflowSnapshot> {
    return this.drive(runId, fence, true, nodeId)
  }
}
