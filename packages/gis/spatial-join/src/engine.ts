/** Bounded local execution, private snapshots, professional QC and exclusive publication. */
import { withSandbox, SandboxError } from '@deepseek-ai/dsh-gis-sandbox-runner'

import { lstat, realpath } from 'node:fs/promises'

import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema, type InferValue } from '@deepseek-ai/dsh-tools'
import { snapshotJsonValue } from '@deepseek-ai/dsh-util-values'
import { backendSchema, outputSchema } from './schema.ts'

const helper = fileURLToPath(new URL('./backend.py', import.meta.url))
/** Structured local refusal; tool execution preserves native throwing semantics. */
export class SpatialJoinError extends Error {
  /** @param code - Stable refusal category.
   * @param message - Actionable bounded diagnostic.
   * @param cause - Original sandbox refusal, if any.
   */
  constructor(readonly code: string, message: string, cause?: SandboxError) { super(`[${code}] ${message}`, { cause }) }
}
function fail(code: string, message: string): never { throw new SpatialJoinError(code, message) }
/** Explicit deployment paths, all owned by the Host rather than tool JSON. */
export interface EngineConfig {
  /** Sandbox-approved Python executable inside the worker environment. */
  python: string
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Maximum file bytes allowed by the deployment. */
  maxFileBytes: number
  /** Maximum output bytes allowed by the deployment. */
  maxOutputBytes: number
  /** Maximum features allowed by the deployment. */
  maxFeatures: number
  /** Maximum fields allowed by the deployment. */
  maxFields: number
  /** Maximum pairs allowed by the deployment. */
  maxPairs: number
  /** Maximum candidates allowed by the deployment. */
  maxCandidates: number
  /** Maximum output rows allowed by the deployment. */
  maxOutputRows: number
  /** Execution deadline in milliseconds. */
  timeoutMs: number
}
/** Host-issued Session authorization and execution identity. */
export interface ExecutionContext { workspaceRoot: string; sessionId: string; callId: string; signal: AbortSignal }
/** Native result JSON, validated at the external process boundary. */
type ObjectValue = { [key: string]: import('@deepseek-ai/dsh-util-values').JsonValue }
function object(value: unknown): ObjectValue {
  if (snapshotJsonValue(value) === undefined || !value || typeof value !== 'object' || Array.isArray(value)) fail('NOT_READY', 'Backend did not return a JSON object')
  return value as ObjectValue
}
function childObject(value: ObjectValue, key: string): ObjectValue { return object(value[key]) }
/** Receipt inferred from the same schema used by the native Tool pipeline. */
export type Receipt = InferValue<typeof outputSchema>
const backendJsonSchema = valueSchemaSpecToJsonSchema(backendSchema)
const receiptJsonSchema = valueSchemaSpecToJsonSchema(outputSchema)
function backendFacts(value: ObjectValue): InferValue<typeof backendSchema> {
  if (validateJsonSchemaValue(backendJsonSchema, value).length) fail('BACKEND_RECEIPT', 'Backend receipt does not satisfy required fields')
  return value as InferValue<typeof backendSchema>
}
function receipt(value: ObjectValue): Receipt {
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > 196608) fail('OUTPUT_LIMIT', 'Complete receipt exceeds 192 KiB')
  if (validateJsonSchemaValue(receiptJsonSchema, value).length) fail('BACKEND_RECEIPT', 'Complete receipt does not satisfy required fields')
  return value as Receipt
}
function inside(root: string, path: string): boolean { return path === root || path.startsWith(root + sep) }

/** One active operation per instance; teardown aborts and joins the complete operation. */
export class SpatialJoinEngine {
  private operation: { controller: AbortController; done: Promise<void> } | undefined
  private disposed = false
  /** @param config - Validated deployment choices. */
  constructor(private readonly config: EngineConfig) {
    for (const path of [config.python, config.workspaceRoot]) {
      if (!isAbsolute(path)) fail('CONFIG', 'Runtime and workspace paths must be absolute')
    }
    if (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 1 || config.timeoutMs > 300000) {
      fail('CONFIG', 'timeoutMs must be 1..300000')
    }

    const caps = { maxFileBytes: 128 << 20, maxOutputBytes: 128 << 20, maxFeatures: 100000, maxFields: 128,
      maxPairs: 1000000, maxCandidates: 1000000, maxOutputRows: 100000 }
    for (const key of Object.keys(caps) as (keyof typeof caps)[]) {
      if (!Number.isSafeInteger(config[key]) || config[key] < 1 || config[key] > caps[key]) {
        fail('CONFIG', 'Positive budgets within package ceilings required')
      }
    }
  }
  /** Abort active work and retain provider/resources until its cleanup has settled. */
  async dispose(): Promise<void> {
    this.disposed = true
    this.operation?.controller.abort(new SpatialJoinError('CANCELLED', 'SpatialJoin plugin stopped'))
    await this.operation?.done
  }
  private async execute<T>(
    exec: ExecutionContext,
    action: (root: string, signal: AbortSignal) => Promise<T>,
    timeoutMs=this.config.timeoutMs,
  ): Promise<T> {
    if (this.disposed) fail('NOT_READY', 'SpatialJoin plugin stopped')
    if (this.operation) fail('BUSY', 'Another spatial-join operation is active')
    const controller = new AbortController()
    let settle!: () => void
    const done = new Promise<void>((resolve) => { settle = resolve })
    this.operation = { controller, done }
    const deadline = AbortSignal.timeout(timeoutMs)
    const signal = AbortSignal.any([exec.signal, controller.signal, deadline])
    try {
      signal.throwIfAborted()
      if (!exec.workspaceRoot || !exec.sessionId || !exec.callId) fail('WORKSPACE', 'A native Session execution context is required')
      const workspace = await this.directory(this.config.workspaceRoot)
      const root = await this.directory(exec.workspaceRoot)
      if (!inside(workspace, root)) fail('WORKSPACE', 'Session workspace is outside GIS authorization')
      return await action(root, signal)
    } catch (error) {
      if (error instanceof SandboxError) {
        if (error.code === 'CRS_MISMATCH') {
          throw new SpatialJoinError(error.code, 'Reproject both inputs to a common CRS before running the spatial join.', error)
        }
        throw error
      }
      if (error instanceof SpatialJoinError && ['CLEANUP_OWNERSHIP', 'CLEANUP_FAILED', 'OUTCOME_UNKNOWN'].includes(error.code)) throw error
      if (signal.aborted) fail(deadline.aborted && !exec.signal.aborted && !controller.signal.aborted ? 'TIMEOUT' : 'CANCELLED', 'Spatial relation stopped; managed process and cleanup joined')
      if (error instanceof SpatialJoinError) throw error
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST') fail('OUTPUT_EXISTS', 'Choose a new output; destination was created by another writer')
      if (['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM', 'ESTALE'].includes(code ?? '')) fail('PATH', 'Session path is missing, changed or inaccessible; verify input and existing parent directories')
      fail('NOT_READY', 'Local operation failed; verify approved runtime and filesystem permissions')
    } finally { this.operation = undefined; settle() }
  }
  private async directory(path: string): Promise<string> {
    if (!isAbsolute(path) || resolve(path) !== path || await realpath(path) !== path) fail('PATH', 'Root must be a canonical absolute directory without symlinks')
    let cursor = parse(path).root
    for (const part of path.slice(cursor.length).split(sep).filter(Boolean)) {
      cursor = join(cursor, part)
      const info = await lstat(cursor)
      if (!info.isDirectory() || info.isSymbolicLink()) fail('PATH', 'Directory symlinks are forbidden')
    }
    return path
  }
  private async path(root: string, value: string, output = false): Promise<string> {
    if (typeof value !== 'string' || !value || value.length > 1024 || isAbsolute(value) || /[\\:\0|]/.test(value) || value.split('/').some(p => !p || p === '.' || p === '..') || !/\.gpkg$/i.test(value)) fail('PATH', 'Use a plain Session-relative .gpkg path without traversal')
    const full = resolve(root, value)
    if (!inside(root, full) || full === root) fail('PATH', 'Path escapes Session workspace')
    let cursor = root
    for (const component of relative(root, full).split(sep)) {
      cursor = join(cursor, component)
      try {
        const info = await lstat(cursor)
        if (info.isSymbolicLink()) fail('PATH', 'Symlink components are forbidden')
        if (cursor === full && output) fail('OUTPUT_EXISTS', 'Choose a new output; existing files are never overwritten')
        if (cursor !== full && !info.isDirectory()) fail('PATH', 'Parent must be a directory')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || cursor !== full || !output) throw error
      }
    }
    await this.directory(dirname(full))
    return full
  }
  /**
   * Preserve source identity, verify independent readback and exclusively publish one new GeoPackage.
   * @param args - Closed Tool JSON; mode-specific validation also runs inside the worker.
   * @param exec - Host Session authorization and live cancellation.
   * @returns Verified receipt; unknown effects retain their output for operator recovery.
   */
  relate(args: Record<string,unknown>, exec: ExecutionContext): Promise<Receipt> {
    const value = object(args)
    const requested = value.limits === undefined ? {} : object(value.limits)
    const ceilings = {
      max_input_features:this.config.maxFeatures,
      max_pairs:this.config.maxPairs,
      max_candidates:this.config.maxCandidates,
      max_output_rows:this.config.maxOutputRows,
      max_bytes:this.config.maxOutputBytes,
      deadline_ms:this.config.timeoutMs,
    }
    const budgets = { ...ceilings }
    for (const [key,limit] of Object.entries(requested)) {
      const budgetKey = Object.keys(ceilings).find((name): name is keyof typeof ceilings => name === key)
      if (!budgetKey || typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > ceilings[budgetKey]) {
        fail('RESOURCE_LIMIT','Caller budgets may only tighten Config')
      }
      budgets[budgetKey] = limit
    }
    return this.execute(exec, async (root,signal) => {
      const required = ['a','b','mode','predicate','output']
      const allowed = [...required,'join_type','b_fields','b_prefix','group_by','aggregates','limits']
      if (!required.every(k=>k in value) || Object.keys(value).some(k=>!allowed.includes(k)) || JSON.stringify(value).length>32768) fail('SCHEMA','Closed bounded spatial relation parameters required')
      const a=object(value.a),b=object(value.b)
      for (const side of [a,b]) if (Object.keys(side).sort().join(',')!=='input,layer' || typeof side.input!=='string' || typeof side.layer!=='string' || !/^[A-Za-z][A-Za-z0-9_]{0,62}$/.test(side.layer)) fail('SCHEMA','Explicit source input and safe layer required')
      if (typeof value.output!=='string') fail('PATH','Relative output required')
      const args=value
      const started=new Date().toISOString()
      const paths = [a.input as string, b.input as string]
      for (const path of paths) await this.path(root, path)
      const outputValue = value.output
      if (outputValue) await this.path(root, outputValue, true)
      const cleanupWarnings: string[] = []
      const { maxFileBytes, maxOutputBytes } = this.config
      return withSandbox({
        governance: { workload: 'vector_heavy', cpuThreads: 1 },
        root, worker: helper, python: this.config.python, inputs: paths.map((path, i) => ({ path, name: i ? 'other.gpkg' : 'source.gpkg', maxBytes: maxFileBytes })),
        inputBytes: maxFileBytes * 3, outputBytes: maxOutputBytes, stdoutBytes: 1048576,
        ...(outputValue && { destination: { path: outputValue, directory: false, files: ['result.gpkg'] } }),
      }, signal, async (job) => {
        const source = job.inputs['source.gpkg'] ?? fail('QC_FAILED', 'Missing staged source GeoPackage')
        const second = job.inputs['other.gpkg'] ?? fail('QC_FAILED', 'Missing staged other GeoPackage')
        const request = { ...args, action: 'relate', a: { ...a, input: '/input/source.gpkg' }, b: { ...b, input: '/input/other.gpkg' }, budgets, output: '/output/result.gpkg' }
        const payload = { ...request, maxFields: this.config.maxFields, maxFileBytes: this.config.maxFileBytes }
        const first = await job.run(payload)
        const facts = backendFacts(object(JSON.parse(first.stdout)))

        const resultSnapshot = first.outputs['result.gpkg']
        if (!resultSnapshot) fail('QC_FAILED', 'Missing staged GeoPackage')
        const qcFacts = backendFacts(object(JSON.parse((await job.run({ ...payload, action: 'qc' })).stdout)))
        if(JSON.stringify(childObject(qcFacts,'engine'))!==JSON.stringify(childObject(facts,'engine'))) fail('ENGINE_CHANGED','Backend versions changed during execution; repeat only after deployment verification')
        for (const f of [facts,qcFacts]) {
          const work = f.metrics.qc_candidate_work
          if (!Number.isSafeInteger(work) || work < f.metrics.pairs || work > budgets.max_candidates) {
            fail('BACKEND_RECEIPT','Invalid independent candidate count')
          }
          for (const n of [f.metrics.a,f.metrics.b,f.metrics.pairs,f.metrics.output_rows,f.metrics.candidate_work,f.qc.rows,f.output.featureCount]) if (!Number.isSafeInteger(n) || n < 0) fail('BACKEND_RECEIPT','Nonnegative safe receipt counts required')
          if (f.mode!==args.mode || f.predicate!==args.predicate || f.metrics.a>budgets.max_input_features || f.metrics.b>budgets.max_input_features || f.metrics.pairs>budgets.max_pairs || f.metrics.output_rows>budgets.max_output_rows || f.metrics.candidate_work>budgets.max_candidates || f.output.featureCount!==f.metrics.output_rows || f.qc.rows!==f.output.featureCount || f.schema.length>this.config.maxFields || f.field_mapping.length!==f.schema.length || f.schema.some((d,i)=>d.name!==f.field_mapping[i])) fail('BACKEND_RECEIPT','Backend facts disagree with request, budgets or field schema')
        }
        if (facts.metrics.candidate_work < facts.metrics.pairs || facts.metrics.qc_candidate_work !== qcFacts.metrics.qc_candidate_work ||
            facts.metrics.a !== qcFacts.metrics.a || facts.metrics.b !== qcFacts.metrics.b) {
          fail('BACKEND_RECEIPT','Independent candidate or source counts disagree')
        }
        if (facts.metrics.pairs!==qcFacts.metrics.pairs || facts.output.featureCount!==qcFacts.output.featureCount || JSON.stringify(facts.schema)!==JSON.stringify(qcFacts.schema) || JSON.stringify(facts.budgets)!==JSON.stringify(budgets) || JSON.stringify(qcFacts.budgets)!==JSON.stringify(budgets)) fail('BACKEND_RECEIPT','Independent backend receipts disagree')
        const qc = childObject(qcFacts, 'qc')
        if (qc.readbackPassed !== true || qc.fieldSchemaMatches !== true || qc.featureCountMatches !== true || qc.geometryPreserved !== true) fail('QC_FAILED', 'Full OGR readback QC failed')
        const publicationHash = resultSnapshot.sha256
        const verifiedReceipt = receipt({
          ...facts,
          callId:exec.callId, sessionId:exec.sessionId, cleanupWarnings,
          inputs:[
            { path:a.input as string,layer:a.layer as string,sha256:source.sourceSha256, snapshotSha256:source.sha256 },
            { path:b.input as string,layer:b.layer as string,sha256:second.sourceSha256, snapshotSha256:second.sha256 },
          ],
          output:{ ...facts.output,path:outputValue,sha256:publicationHash }, parameters:args, qc, schemaVersion:1, pluginVersion:'1.0.0',toolVersion:'1.0.0',variant:'qgis',
          execution:{ started,completed:new Date().toISOString(),taskId:process.env.GIS_TASK_ID ?? null,runId:process.env.GIS_TASK_RUN_ID ?? null,state:'completed',exitCode:0 },
        })
        return verifiedReceipt
      })
    }, budgets.deadline_ms)
  }
}
