/** Serial GIS DAG execution through the owning Agent's guarded workflow bridge. */
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type GisAgentPlanning from '@deepseek-ai/dsh-gis-agent-planning'
import {
  isWorkflowHardFault, WorkflowExecutionError, type WorkflowHardFault,
  type CompiledGisWorkflowV2, type CompiledWorkflowNode, type WorkflowNodeResult, type WorkflowExtensionConfig,
} from '@deepseek-ai/dsh-gis-agent-planning'
import { z } from 'zod'
import { claimReceipt, persistReceipt, type ReceiptClaim } from './workflow-receipts.ts'
import { acceptsOutputTarget, batchSample, indexBatch, type BatchSample, type IndexedBatch } from './workflow-runner-batch.ts'
import { WorkflowRevMonitor } from './workflow-rev-monitor.ts'
import { GisWorkflowStore, WorkflowRunError, type WorkflowFence, type WorkflowRunId, type WorkflowSnapshot } from './workflow-store.ts'

type Value = WorkflowNodeResult['value']
type Ports = Record<string, Value>
type Sample = { index: number; last: boolean } & ({ item: Value; batch?: never } | { itemKey: string; batch: BatchSample })
type Task = { plan: CompiledWorkflowNode; sample?: Sample; outputTargets?: Record<string, string> }
type Claim = { bindings: Ports; sampleId: string | null; receipt: ReceiptClaim }
const portValues = z.record(z.string(), z.json())
type Group = { plans: CompiledWorkflowNode[]; batches: IndexedBatch[]; fanIds: string[] }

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
  const indexed = new Map(compiled.nodePlans.flatMap(({ node, batch }) => batch ? [[node.nodeId, indexBatch(node.nodeId, batch)]] : []))
  const fans = new Map<string, IndexedBatch>()
  const scopes = new Map<string, Group>()
  const groups = new Map<string, Group>([['', { plans: [], batches: [], fanIds: [] }]])
  const collected: Group = { plans: [], batches: [], fanIds: [] }
  for (const plan of orderedPlans(compiled)) {
    const { nodeId, kind } = plan.node
    if (plan.collect) {
      collected.plans.push(plan)
      continue
    }
    const upstream = new Set(plan.incoming.flatMap(edge => scopes.get(edge.fromNodeId)?.fanIds ?? []))
    if (kind === 'fan_out') {
      if (upstream.size) throw new WorkflowRunError('UNSUPPORTED_FAN_OUT')
      upstream.add(nodeId)
      const source = plan.incoming.find(edge => edge.toPort === 'input')
      const batch = source && indexed.get(source.fromNodeId)
      if (batch) fans.set(nodeId, batch)
    }
    const fanIds = [...upstream].sort()
    const key = fanIds.join(':')
    let group = groups.get(key)
    if (!group) {
      const sources = fanIds.map(id => fans.get(id))
      const batches = [...new Set(sources.filter(batch => batch !== undefined))]
      if (fanIds.length > 1 && sources.some(batch => batch === undefined)) throw new WorkflowRunError('UNSUPPORTED_FAN_OUT')
      const first = batches[0]
      if (first && batches.some(batch => batch.samples.size !== first.samples.size ||
        [...first.samples.keys()].some(itemKey => !batch.samples.has(itemKey)))) throw new WorkflowRunError('UNMATCHED_BATCH_KEY')
      group = { plans: [], batches, fanIds }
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
        acceptsOutputTarget(plan, slot.slice(plan.node.nodeId.length + 1)))
      const candidates = qualified.length ? qualified : consumers.filter(plan => acceptsOutputTarget(plan, slot))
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
  return { scopes, groups: [...groups.values(), collected], fans, destinations }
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

  /** @param path - Host SQLite file.
   * @param agent - Live Session owner.
   * @param executeWorkflowNode - Bound planning service method.
   * @param extensions - Trusted store and signing key settings shared with the executor.
   */
  constructor(path: string, private readonly agent: Agent,
    private readonly executeWorkflowNode: GisAgentPlanning['executeWorkflowNode'], extensions?: WorkflowExtensionConfig) {
    super(path, extensions)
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
    const parentKeys = new Map<string, string[]>()
    for (const edge of plan.incoming) {
      const from = edge.fromNodeId
      const scope = schedule.scopes.get(from)
      if (plan.collect) {
        const rows = this.db.prepare(`SELECT s.item_key,s.outputs_json FROM workflow_samples s JOIN workflow_nodes n
          USING(run_id,node_id) WHERE s.run_id=? AND s.node_id=? AND n.state='completed' AND n.verified=1
          AND s.state='completed' ORDER BY s.sample_index`).all(runId, from)
        const ports = new Map(rows.map(row => [String(row.item_key), portValues.parse(JSON.parse(String(row.outputs_json)))]))
        const keys = [...(scope?.batches[0]?.samples.keys() ?? ports.keys())]
        if (!ports.size) throw new WorkflowRunError('NODE_NOT_READY')
        if (ports.size !== keys.length) throw new WorkflowRunError('UNMATCHED_BATCH_KEY')
        bindings[edge.toPort] = keys.map((key) => {
          const value = ports.get(key)?.[edge.fromPort]
          if (value == null) throw new WorkflowRunError(ports.has(key) ? 'INVALID_BINDINGS' : 'UNMATCHED_BATCH_KEY')
          return value
        })
        parentKeys.set(from, keys)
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
      parentKeys.set(from, [String(row.item_key)])
      if (plan.node.kind === 'fan_out') continue
      const value = portValues.parse(JSON.parse(String(row.outputs_json)))[edge.fromPort]
      if (value == null) throw new WorkflowRunError('INVALID_BINDINGS')
      const slots = schedule.fans.get(from)?.slots
      const port = plan.workflowContract?.inputs.find(port => port.name === edge.toPort)
      if (slots && port) {
        const names = Object.keys(slots)
        const operatorInputs = plan.extensionBinding?.kind === 'operator' && edge.toPort === 'inputs'
        const slot = operatorInputs ? undefined :
          Object.hasOwn(slots, edge.toPort) ? edge.toPort : names.length === 1 ? names[0] : undefined
        if (slot === undefined && port.dataType !== 'json') throw new WorkflowRunError('INVALID_BINDINGS')
        const selected = slot === undefined ? value : portValues.parse(value)[slot]
        if (selected == null) throw new WorkflowRunError('INVALID_BINDINGS')
        bindings[edge.toPort] = selected
      } else {
        bindings[edge.toPort] = value
      }
    }
    return { bindings, parentKeys }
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
        for (const { node } of selected) {
          const rows = this.db.prepare('SELECT item_key FROM workflow_samples WHERE run_id=? AND node_id=?').iterate(runId, node.nodeId)
          for (const row of rows) {
            if (!first.samples.has(String(row.item_key))) throw new WorkflowRunError('UNMATCHED_BATCH_KEY')
          }
        }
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

  private claim(runId: WorkflowRunId, fence: WorkflowFence, task: Task, schedule: Schedule) {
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
      if (row.state === 'completed' || row.state === 'skipped') return 'skip'
      if (row.state !== 'pending' && row.state !== 'dirty') throw new WorkflowRunError('NODE_NOT_READY')
      const now = Date.now()
      if (plan.node.enabled === false) {
        this.db.prepare("UPDATE workflow_nodes SET state='skipped',finished_at=? WHERE run_id=? AND node_id=?")
          .run(now, runId, nodeId)
        return 'skip'
      }
      let sampleId = null
      let itemKey = ''
      if (sample) {
        const prior = this.db.prepare(`SELECT sample_id,state,item_key FROM workflow_samples
          WHERE run_id=? AND node_id=? AND ${sample.batch ? 'item_key' : 'sample_index'}=?`)
          .get(runId, nodeId, sample.batch ? sample.itemKey : sample.index)
        if (prior?.state === 'completed') {
          if (sample.batch && plan.extensionBinding && !isDeepStrictEqual(
            this.getStepReceipt(runId, nodeId, sample.itemKey)?.metadata.extensionSnapshot, plan.extensionBinding)) {
            throw new WorkflowRunError('APPROVAL_DIGEST_MISMATCH')
          }
          return 'skip'
        }
        itemKey = sample.batch ? sample.itemKey : String(prior?.item_key ?? sample.index)
        sampleId = prior ? String(prior.sample_id) : randomUUID()
      }
      const { bindings, parentKeys } = this.bindings(runId, task, schedule)
      this.db.prepare(`UPDATE workflow_nodes SET state='running',attempt=attempt+1,started_at=coalesce(started_at,?)
        WHERE run_id=? AND node_id=?`).run(now, runId, nodeId)
      const parents = [...parentKeys].flatMap(([stepId, keys]) => keys.flatMap((key) => {
        const parent = this.getStepReceipt(runId, stepId, key)
        if (plan.collect && !parent) throw new WorkflowRunError('NODE_NOT_READY')
        // Older databases can resume without reconstructing an unobserved execution.
        return parent ? [parent] : []
      }))
      const receipt = claimReceipt(this.db, plan, {
        ...run, runId, bindings, itemKey, attempt: Number(row.attempt) + 1,
        ...(plan.collect && { collectedFrom: plan.incoming[0]?.fromNodeId }),
        ...(sample?.batch ? { batchInputDigest: sample.batch.inputDigest, outputTargets } : sample && { item: sample.item }),
      }, parents)
      if (sample && sampleId !== null) {
        this.db.prepare(`INSERT INTO workflow_samples
          (sample_id,run_id,node_id,sample_index,item_key,input_digest,state,params_json,started_at)
          VALUES(?,?,?,?,?,?,'running',?,?) ON CONFLICT(sample_id) DO UPDATE SET state='running',started_at=excluded.started_at,
          sample_index=excluded.sample_index,input_digest=excluded.input_digest,params_json=excluded.params_json`)
          .run(sampleId, runId, nodeId, sample.index, itemKey, sample.batch?.inputDigest ?? receipt.inputDigest,
            JSON.stringify(sample.batch ? { batch: sample.batch, bindings, outputTargets } : { item: sample.item, bindings }), now)
      }
      return { bindings, sampleId, receipt }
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
      const facts = JSON.stringify(result?.verifiedFacts ?? [])
      const values = JSON.stringify(ports)
      const digest = persistReceipt(this.db, claim.receipt, (result?.artifacts ?? []).map(({ path, sha256, sizeBytes }) =>
        ({ path, sha256, sizeBytes: sizeBytes ?? null, publicationState: 'reported' })), { ports, result })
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
      for (const task of this.tasks(runId, compiled, schedule, only)) {
        if (performance.now() >= deadline) throw new WorkflowRunError('BUDGET_EXCEEDED')
        const claim = this.claim(runId, fence, task, schedule)
        if (claim === 'stop') return this.getRunSnapshot(runId)
        if (claim === 'skip') continue
        startedAt = performance.now()
        const { plan, sample, outputTargets } = task
        const { node } = plan
        let result: WorkflowNodeResult | undefined
        let value: Value
        if (node.kind === 'tool') {
          const remaining = Math.ceil(deadline - performance.now())
          if (remaining <= 0) throw new WorkflowRunError('BUDGET_EXCEEDED')
          const timer = remaining <= 2_147_483_647 ? AbortSignal.timeout(remaining) : undefined
          const signal = timer ? AbortSignal.any([control.signal, timer]) : control.signal
          try {
            result = await this.executeWorkflowNode(this.agent, {
              compiled, runId, nodeId: node.nodeId, bindings: claim.bindings,
              ...(sample?.batch && { batch: { itemKey: sample.itemKey, outputTargets: outputTargets ?? {} } }),
              ...(plan.extensionBinding && { extensionSnapshot: plan.extensionBinding }),
              beforeCommit: ([first, ...sandboxSiblings]) => {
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
      this.approved(runId, fence, (run) => {
        if (run.state !== 'running') return
        const pending = this.db.prepare(`SELECT 1 FROM workflow_nodes WHERE run_id=?
          AND state NOT IN ('completed','skipped')`).get(runId)
        this.db.prepare('UPDATE workflow_runs SET state=? WHERE run_id=?').run(pending ? 'ready' : 'completed', runId)
      })
      return this.getRunSnapshot(runId)
    } catch (error) {
      const code = error instanceof WorkflowRunError || error instanceof WorkflowExecutionError ? error.code : 'EXECUTION_FAILED'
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
