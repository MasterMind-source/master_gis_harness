/** Bounded local execution, private snapshots, professional QC and exclusive publication. */
import { GisHarnessError } from '@deepseek-ai/dsh-gis-workbench-policy'
import { SandboxError, withSandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { realpath } from 'node:fs/promises'
import { isAbsolute, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const LIMIT = 128 * 1024 * 1024
const ceilings = { maxFileBytes: LIMIT, maxFeatures: 100000, maxWkbBytes: 64 * 1024 * 1024 }
const helper = fileURLToPath(new URL('./backend.py', import.meta.url))
/** Structured local refusal; tool execution preserves native throwing semantics. */
export class CoordinateError extends GisHarnessError {
  /** @param code - stable refusal category. @param message - actionable bounded diagnostic. */
  constructor(code: string, message: string) { super(`[${code}] ${message}`, code) }
}
function fail(code: string, message: string): never { throw new CoordinateError(code, message) }
/** Explicit deployment paths, all owned by the Host rather than tool JSON. */
export interface EngineConfig {
  /** Python executable for the configured worker. */
  python: string
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Location of the approved PROJ database. */
  projDatabase: string
  /** Execution deadline in milliseconds. */
  timeoutMs: number
  /** Maximum bytes per input or delivered GeoPackage. */
  maxFileBytes?: number
  /** Maximum feature count accepted for reprojection. */
  maxFeatures?: number
  /** Maximum combined geometry size in well-known binary bytes. */
  maxWkbBytes?: number
}
/** Historical four-string tool input. */
export interface ReprojectRequest { input: string; layer: string; targetCrs: string; output: string }
/** Internal strict point request; no additional public Tool. */
export interface PointRequest { sourceCrs: string; targetCrs: string; axisOrder: string; points: number[][] }
/** Host-issued Session authorization and execution identity. */
export interface ExecutionContext { workspaceRoot: string; sessionId: string; callId: string; signal: AbortSignal }
/** Native result JSON, validated at the external process boundary. */
export type ObjectValue = { [key: string]: import('@deepseek-ai/dsh-util-values').JsonValue }
function object(value: unknown): ObjectValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('NOT_READY', 'Backend did not return a JSON object')
  return value as ObjectValue
}
function childObject(value: ObjectValue, key: string): ObjectValue { return object(value[key]) }
function inside(root: string, path: string): boolean { return path === root || path.startsWith(root + sep) }

/** One active operation per instance; teardown aborts and joins the complete operation. */
export class CoordinateEngine {
  private operation: { controller: AbortController; done: Promise<void> } | undefined
  private readonly limits: typeof ceilings
  private disposed = false
  /** @param config - validated deployment choices. */
  constructor(private readonly config: EngineConfig) {
    this.limits = { maxFileBytes: config.maxFileBytes ?? LIMIT,
      maxFeatures: config.maxFeatures ?? ceilings.maxFeatures,
      maxWkbBytes: config.maxWkbBytes ?? ceilings.maxWkbBytes }
    for (const key of Object.keys(ceilings) as (keyof typeof ceilings)[]) {
      const value = this.limits[key]
      if (!Number.isSafeInteger(value) || value < 1 || value > ceilings[key]) fail('CONFIG', 'Invalid ' + key)
    }
    if (!isAbsolute(config.workspaceRoot) || !config.projDatabase.startsWith('/usr/')) fail('CONFIG', 'Runtime, database and workspace paths must be absolute')
    if (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 1 || config.timeoutMs > 120000) fail('CONFIG', 'timeoutMs must be 1..120000')
  }
  /** Abort active work and retain provider/resources until its cleanup has settled. */
  async dispose(): Promise<void> {
    this.disposed = true
    this.operation?.controller.abort(new CoordinateError('CANCELLED', 'Coordinate plugin stopped'))
    await this.operation?.done
  }
  private async execute<T>(exec: ExecutionContext, action: (root: string, signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.disposed) fail('NOT_READY', 'Coordinate plugin stopped')
    if (this.operation) fail('BUSY', 'Another coordinate operation is active')
    const controller = new AbortController()
    let settle!: () => void
    const done = new Promise<void>((resolve) => { settle = resolve })
    this.operation = { controller, done }
    const deadline = AbortSignal.timeout(this.config.timeoutMs)
    const signal = AbortSignal.any([exec.signal, controller.signal, deadline])
    try {
      signal.throwIfAborted()
      if (!exec.workspaceRoot || !exec.sessionId || !exec.callId) fail('WORKSPACE', 'A native Session execution context is required')
      const workspace = await this.directory(this.config.workspaceRoot)
      const root = await this.directory(exec.workspaceRoot)
      if (!inside(workspace, root)) fail('WORKSPACE', 'Session workspace is outside GIS authorization')
      return await action(root, signal)
    } catch (error) {
      if (error instanceof SandboxError && (error.code !== 'CANCELLED' || !signal.aborted)) {
        if (error.code === 'PATH_DENIED') fail('PATH', error.message)
        throw error
      }
      if (error instanceof CoordinateError && ['CLEANUP_OWNERSHIP', 'CLEANUP_FAILED', 'PUBLICATION_UNKNOWN'].includes(error.code)) throw error
      if (isAborted(signal)) fail(deadline.aborted && !exec.signal.aborted && !controller.signal.aborted ? 'TIMEOUT' : 'CANCELLED', 'GIS operation stopped; managed process and cleanup joined')
      throw error
    } finally { this.operation = undefined; settle() }
  }
  private async directory(path: string): Promise<string> {
    if (!isAbsolute(path) || resolve(path) !== path || await realpath(path) !== path) fail('PATH', 'Root must be a canonical absolute directory without symlinks')
    return path
  }
  private path(root: string, value: string): string {
    if (typeof value !== 'string' || !value || value.length > 1024 || isAbsolute(value) || /[\\:\0|]/.test(value) || value.split('/').some(p => !p || p === '.' || p === '..') || !/\.gpkg$/i.test(value)) fail('PATH', 'Use a plain Session-relative .gpkg path without traversal')
    const full = resolve(root, value)
    if (!inside(root, full) || full === root) fail('PATH', 'Path escapes Session workspace')
    return full
  }
  /**
   * Reproject a bounded GPKG and publish a new file after complete readback QC.
   * @param args - four historical required strings.
   * @param exec - Host-issued Session root, identities and cancellation.
   * @returns compatible native result with input/output hashes and operation receipt.
   */
  async reproject(args: ReprojectRequest, exec: ExecutionContext): Promise<ObjectValue> {
    return this.execute(exec, async (root, signal) => {
      if (typeof args.layer !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,62}$/.test(args.layer)) fail('LAYER', 'A simple explicit layer name is required')
      if (!['EPSG:4326', 'EPSG:32618', 'EPSG:32654', 'EPSG:26918'].includes(args.targetCrs)) fail('CRS', 'Use EPSG:4326, EPSG:32618, EPSG:32654 or EPSG:26918')
      const started = new Date().toISOString()
      const input = this.path(root, args.input)
      const output = this.path(root, args.output)
      const cleanupWarnings: string[] = []
      const maxBytes = this.limits.maxFileBytes
      return withSandbox({
        governance: { workload: 'vector_heavy', cpuThreads: 1 },
        root, worker: helper, python: this.config.python,
        inputs: [{ path: args.input, name: 'source.gpkg', maxBytes }],
        inputBytes: maxBytes * 2, outputBytes: maxBytes, stdoutBytes: 1048576,
        destination: { path: args.output, directory: false, files: ['reproject.gpkg'] },
      }, signal, async (job) => {
        const source = job.inputs['source.gpkg']
        if (!source) fail('INPUT_CHANGED', 'Missing GeoPackage snapshot')
        const request = { limits: this.limits, database: this.config.projDatabase, input: '/input/source.gpkg',
          output: '/output/reproject.gpkg', layer: args.layer, targetCrs: args.targetCrs }
        const first = await job.run({ ...request, mode: 'vector' })
        const facts = object(JSON.parse(first.stdout))
        const result = first.outputs['reproject.gpkg']
        if (!result) fail('QC_FAILED', 'Missing reprojection output')
        const qc = childObject(object(JSON.parse((await job.run({ ...request, mode: 'qc' })).stdout)), 'qc')
        if (qc.passed !== true) fail('QC_FAILED', 'Full OGR readback QC failed')
        return { success: true, tool: 'vector.reproject', callId: exec.callId, sessionId: exec.sessionId, cleanupWarnings,
          input: { path: input, layer: args.layer, sha256: source.sourceSha256, ...childObject(facts, 'source') },
          output: { path: output, layer: 'reproject', crs: args.targetCrs, sha256: result.sha256 },
          parameters: { targetCrs: args.targetCrs, coordinateUnit: qc.coordinateUnit ?? null },
          engine: { status: 'ready', backend: 'OGR/OSR', operation: childObject(facts, 'operation'), accuracyMetres: facts.accuracyMetres ?? null, python: this.config.python }, qc,
          plugin: 'gis-coordinate', pluginVersion: '0.2.2-rc.1', variant: 'system-ogr', scientificStatus: 'UNVERIFIED',
          execution: { taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null, started, completed: new Date().toISOString(), exitCode: 0, state: 'completed' },
        }
      })
    })
  }
  /**
   * Transform 1..1000 strict 2D points without business files or an extra Tool.
   * @param request - exact CRS/axis/points fields; extra fields rejected.
   * @param exec - Host-issued Session authorization and cancellation.
   * @returns all transformed points with operation/database identity, or a failure without partial points.
   */
  async coordinateTransformPoints(request: PointRequest, exec: ExecutionContext): Promise<ObjectValue> {
    try {
      return await this.execute(exec, async (root, signal) => {
        if (!isRequestObject(request) || Object.keys(request).sort().join(',') !== 'axisOrder,points,sourceCrs,targetCrs' || request.axisOrder !== 'traditional_xy' || !Array.isArray(request.points) || request.points.length < 1 || request.points.length > 1000 || request.points.some(p => !Array.isArray(p) || p.length !== 2 || p.some(x => typeof x !== 'number' || !Number.isFinite(x)))) fail('INVALID_ARGUMENT', 'Require exactly sourceCrs,targetCrs,traditional_xy axisOrder and 1..1000 finite 2D points')
        const started = new Date().toISOString()
        const result = await withSandbox({
          root, worker: helper, python: this.config.python, inputs: [], inputBytes: 1,
          outputBytes: 1048576, stdoutBytes: 1048576,
        }, signal, async job => object(JSON.parse((await job.run({
          ...request, mode: 'points', database: this.config.projDatabase,
        })).stdout)))
        if (result.ok !== true || !Array.isArray(result.points) || result.points.length !== request.points.length) fail('QC_FAILED', 'Point backend result was incomplete')
        return { ...result, execution: { taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null,
          sessionId: exec.sessionId, callId: exec.callId, started, completed: new Date().toISOString() } }
      })
    } catch (error) {
      if (error instanceof SandboxError) {
        return { ok: false, error: { code: error.code, message: error.message, retryable: false } }
      }
      if (error instanceof CoordinateError) {
        const code = error.code === 'RANGE' ? 'INVALID_ARGUMENT' : error.code
        return { ok: false, error: { code, message: error.message, retryable: code === 'BUSY' } }
      }
      return { ok: false, error: { code: 'NOT_READY', message: 'Coordinate transformation failed.', retryable: false } }
    }
  }
}

function isAborted(signal: AbortSignal): boolean { return signal.aborted }

function isRequestObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null
}
