/** Bounded local execution, private snapshots, professional QC and exclusive publication. */
import { GisHarnessError } from '@deepseek-ai/dsh-gis-workbench-policy'
import { SandboxError, withSandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { realpath } from 'node:fs/promises'
import { isAbsolute, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { InferValue } from '@deepseek-ai/dsh-tools'
import { outputSchema } from './schema.ts'

const ceilings = {
  maxFileBytes: 64 * 1024 * 1024, maxOutputBytes: 64 * 1024 * 1024,
  maxFeatures: 20_000, maxFields: 128, maxVertices: 100_000, maxTotalVertices: 2_000_000,
  maxMemoryBytes: 2_147_483_648, timeoutMs: 300_000,
}
const helper = fileURLToPath(new URL('./backend.py', import.meta.url))
/** Structured local refusal; tool execution preserves native throwing semantics. */
export class GeometryError extends GisHarnessError {
  /** @param code - stable refusal category. @param message - actionable bounded diagnostic. */
  constructor(code: string, message: string) { super(`[${code}] ${message}`, code) }
}
function fail(code: string, message: string): never { throw new GeometryError(code, message) }
/** Explicit deployment paths, all owned by the Host rather than tool JSON. */
export interface EngineConfig {
  /** Python executable for the configured worker. */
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
  /** Maximum vertices allowed by the deployment. */
  maxVertices: number
  /** Maximum total vertices allowed by the deployment. */
  maxTotalVertices: number
  /** Maximum memory bytes allowed by the deployment. */
  maxMemoryBytes: number
  /** Execution deadline in milliseconds. */
  timeoutMs: number
}
/** Host-issued Session authorization and execution identity. */
export interface ExecutionContext { workspaceRoot: string; sessionId: string; callId: string; signal: AbortSignal }
/** Native result JSON, validated at the external process boundary. */
type ObjectValue = { [key: string]: import('@deepseek-ai/dsh-util-values').JsonValue }
function object(value: unknown): ObjectValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('NOT_READY', 'Backend did not return a JSON object')
  return value as ObjectValue
}
function childObject(value: ObjectValue, key: string): ObjectValue { return object(value[key]) }
function inside(root: string, path: string): boolean { return path === root || path.startsWith(root + sep) }

/** One active call per tool per instance; teardown aborts and joins the complete operation. */
export class GeometryEngine {
  private readonly operations = new Map<string, { controller: AbortController; done: Promise<void> }>()
  private disposed = false
  /** @param config - validated deployment choices. */
  constructor(private readonly config: EngineConfig) {
    if (!isAbsolute(config.workspaceRoot)) fail('CONFIG', 'Runtime and workspace paths must be absolute')
    for (const key of Object.keys(ceilings) as (keyof typeof ceilings)[]) {
      if (!Number.isSafeInteger(config[key]) || config[key] < 1 || config[key] > ceilings[key]) {
        fail('CONFIG', `Invalid host budget ${key}`)
      }
    }
    if (config.maxMemoryBytes < 1_610_612_736) fail('CONFIG', 'QGIS requires at least 1536 MiB virtual-address budget')
  }
  /** Abort active work and retain provider/resources until its cleanup has settled. */
  async dispose(): Promise<void> {
    this.disposed = true
    for (const operation of this.operations.values()) operation.controller.abort(new GeometryError('CANCELLED', 'Geometry plugin stopped'))
    await Promise.all([...this.operations.values()].map(operation => operation.done))
  }
  private async execute<T>(tool: string, exec: ExecutionContext, action: (root: string, signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.disposed) fail('NOT_READY', 'Geometry plugin stopped')
    if (this.operations.has(tool)) fail('BUSY', 'Another call to this geometry tool is active')
    const controller = new AbortController()
    let settle!: () => void
    const done = new Promise<void>((resolve) => { settle = resolve })
    this.operations.set(tool, { controller, done })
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
      if (error instanceof SandboxError) {
        if (error.code === 'PATH_DENIED') fail('PATH', error.message)
        if (error.code !== 'CANCELLED' || !signal.aborted) throw error
      }
      if (error instanceof GeometryError && ['CLEANUP_OWNERSHIP', 'CLEANUP_FAILED', 'PUBLICATION_UNKNOWN'].includes(error.code)) throw error
      if (signal.aborted) fail(deadline.aborted && !exec.signal.aborted && !controller.signal.aborted ? 'TIMEOUT' : 'CANCELLED', 'GIS operation stopped; managed process and cleanup joined')
      if (error instanceof GeometryError) throw error
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST') fail('OUTPUT_EXISTS', 'Choose a new output; destination was created by another writer')
      if (['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM', 'ESTALE'].includes(code ?? '')) fail('PATH', 'Session path is missing, changed or inaccessible; verify input and existing parent directories')
      fail('NOT_READY', 'Local operation failed; verify approved runtime and filesystem permissions')
    } finally { this.operations.delete(tool); settle() }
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
   * Process a private snapshot and publish after complete readback.
   * @param args - closed JSON parameters.
   * @param operation - Fixed geometry operation.
   * @param exec - Host-issued Session root, identities and cancellation.
   * @returns Native receipt with parameters, versions, execution identity and input/output hashes.
   *   Closed sandbox refusals reject with their Host diagnostic.
   */
  private async operationCall(args: ObjectValue, exec: ExecutionContext, operation: string): Promise<InferValue<typeof outputSchema>> {
    return this.execute(operation, exec, async (root, signal) => {
      if (typeof args.layer !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,62}$/.test(args.layer)) fail('LAYER', 'A simple explicit layer name is required')
      const specific: Record<string, string[]> = { measure: ['measures','measurementMode','unit','includePerFeature'], simplify: ['tolerance','unit','preserveTopology'], repair: ['method','onTypeChange'], buffer: ['distance_m'] }
      const required = ['input','layer','output', ...(specific[operation] ?? [])]
      const allowed = operation === 'buffer' ? [...required, 'segments', 'quad_segs', 'dissolve'] : required
      const tool = operation === 'buffer' ? 'vector.buffer' : 'vector.geometry.' + operation
      if (!required.every(key => key in args) || Object.keys(args).some(key => !allowed.includes(key)) || JSON.stringify(args).length > 16384) fail('SCHEMA', 'Strict bounded tool parameters required')
      if (typeof args.input !== 'string' || typeof args.output !== 'string') fail('PATH', 'Relative input and output required')
      const started = new Date().toISOString()
      const { input, layer } = args
      this.path(root, input)
      const outputValue = args.output
      this.path(root, outputValue)
      const cleanupWarnings: string[] = []
      const { python, maxFileBytes, maxOutputBytes, maxFeatures, maxFields, maxVertices,
        maxTotalVertices, maxMemoryBytes, timeoutMs } = this.config
      return withSandbox({
        governance: { workload: 'vector_heavy', cpuThreads: 1 },
        root, worker: helper, python, memoryBytes: maxMemoryBytes,
        inputs: [{ path: args.input, name: 'source.gpkg', maxBytes: maxFileBytes }],
        inputBytes: maxFileBytes * 2, outputBytes: maxOutputBytes, stdoutBytes: 786432,
        destination: { path: outputValue, directory: false, files: ['result.gpkg'] },
      }, signal, async (job) => {
        const source = job.inputs['source.gpkg']
        if (!source) fail('INPUT_CHANGED', 'Missing GeoPackage snapshot')
        const request = { ...args, operation, input: '/input/source.gpkg', output: '/output/result.gpkg',
          outputLimit: maxOutputBytes, maxFields, maxFeatures, maxVertices, maxTotalVertices, maxMemoryBytes, timeoutMs }
        const first = await job.run({ ...request, mode: 'process' })
        const result = first.outputs['result.gpkg']
        if (!result) fail('QC_FAILED', 'Missing geometry output')
        const facts = object(JSON.parse(first.stdout))
        const qcFacts = object(JSON.parse((await job.run({ ...request, mode: 'qc' })).stdout))
        const qc = childObject(qcFacts, 'qc')
        if (qc.readbackPassed !== true || qc.fieldSchemaMatches !== true || qc.featureCountMatches !== true || (args.dissolve !== true && qc.attributesPreserved !== true) || qc.validGeometry !== true || qc.operationPassed !== true) fail('QC_FAILED', 'Full OGR readback QC failed')
        if (facts.success !== true || facts.tool !== tool) fail('QC', 'Invalid geometry result')
        const outputFacts = childObject(facts, 'output')
        if (outputFacts.layer !== layer || childObject(qcFacts, 'output').layer !== layer) fail('QC', 'Output layer disagrees with readback')
        childObject(facts, 'engine'); childObject(facts, 'report'); childObject(facts, 'input')
        if (Buffer.byteLength(JSON.stringify({ facts, qc, args, callId: exec.callId, sessionId: exec.sessionId, source: source.identity, output: outputValue })) > 983040) fail('OUTPUT_LIMIT', 'Complete receipt exceeds its bounded JSON budget')
        return { success: true, tool, engine: childObject(facts, 'engine'), report: childObject(facts, 'report'), callId: exec.callId, sessionId: exec.sessionId, cleanupWarnings,
          input: { ...childObject(facts, 'input'), path: input, layer, sha256: source.sourceSha256, identity: source.identity },
          output: { ...outputFacts, path: outputValue, sha256: result.sha256,
            identity: { device: result.device, inode: result.inode, byteSize: result.bytes } },
          parameters: args, qc, plugin: 'gis-vector-geometry', variant: 'qgis-ogr', schemaVersion: 1, pluginVersion: '0.2.2-rc.1', toolVersion: '0.2.2-rc.1',
          execution: { state: 'completed', exitCode: 0, started, completed: new Date().toISOString(),
            taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null },
        }
      })
    })
  }
  /**
   * Process one explicit GeoPackage layer into an independently verified new output.
   * @param operation - Fixed native geometry operation.
   * @param args - Closed JSON parameters.
   * @param exec - Host-issued Session identity and cancellation.
   * @returns Receipt with source and output hashes. Rejects with the sandbox diagnostic for
   *   worker refusals, broker admission failures, input locks and uncertain publication.
   */
  process(operation: 'measure' | 'simplify' | 'repair' | 'buffer', args: Record<string, unknown>, exec: ExecutionContext): Promise<InferValue<typeof outputSchema>> {
    return this.operationCall(object(args), exec, operation)
  }
}
