/** Bounded local execution, private snapshots, professional QC and exclusive publication. */
import { withSandbox, SandboxError } from '@deepseek-ai/dsh-gis-sandbox-runner'

import { lstat, realpath } from 'node:fs/promises'

import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isJsonValue } from '@deepseek-ai/dsh-util-values'

const helper = fileURLToPath(new URL('./backend.py', import.meta.url))
/** Structured local refusal; tool execution preserves native throwing semantics. */
export class OverlayError extends Error {
  /** @param code - stable refusal category. @param message - actionable bounded diagnostic. */
  constructor(readonly code: string, message: string) { super(`[${code}] ${message}`) }
}
function fail(code: string, message: string): never { throw new OverlayError(code, message) }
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
  /** Execution deadline in milliseconds. */
  timeoutMs: number
  /** Prefix of the approved QGIS installation. */
  qgisPrefix: string
  /** Required qgis version. */
  qgisVersion: string
  /** GDAL version required by the deployment. */
  gdalVersion: string
  /** Required geos version. */
  geosVersion: string
  /** Maximum comparisons allowed by the deployment. */
  maxComparisons: number
  /** Absolute area difference allowed by quality checks. */
  qcAbsoluteAreaTolerance: number
  /** Relative area difference allowed by quality checks. */
  qcRelativeAreaTolerance: number
}
/** Host-issued Session authorization and execution identity. */
export interface ExecutionContext { workspaceRoot: string; sessionId: string; callId: string; signal: AbortSignal }
/** Native result JSON, validated at the external process boundary. */
type ObjectValue = { [key: string]: import('@deepseek-ai/dsh-util-values').JsonValue }
function object(value: unknown): ObjectValue {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !isJsonValue(value)) fail('NOT_READY', 'Backend did not return a JSON object')
  return value as ObjectValue
}
function childObject(value: ObjectValue, key: string): ObjectValue { return object(value[key]) }
function inside(root: string, path: string): boolean { return path === root || path.startsWith(root + sep) }

/** One active operation per instance; teardown aborts and joins the complete operation. */
export class OverlayEngine {
  private operation: { controller: AbortController; done: Promise<void> } | undefined
  private disposed = false
  /** @param config - Validated deployment choices. */
  constructor(private readonly config: EngineConfig) {
    for (const path of [config.python, config.workspaceRoot, config.qgisPrefix]) if (!isAbsolute(path)) fail('CONFIG', 'Runtime, QGIS prefix and workspace paths must be absolute')
    if (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 1 || config.timeoutMs > 300000) fail('CONFIG', 'timeoutMs must be 1..300000')
    if (!Number.isSafeInteger(config.maxComparisons) || config.maxComparisons < 1 || config.maxComparisons > 1000000) fail('CONFIG', 'maxComparisons must be 1..1000000')
    for (const value of [config.qcAbsoluteAreaTolerance, config.qcRelativeAreaTolerance]) if (!Number.isFinite(value) || value < 0 || value > 0.000001) fail('CONFIG', 'QC area tolerances must be explicit and between 0 and 1e-6')
    for (const value of [config.qgisVersion, config.gdalVersion, config.geosVersion]) if (typeof value !== 'string' || !value) fail('CONFIG', 'Approved runtime versions required')

    for (const key of ['maxFileBytes', 'maxOutputBytes', 'maxFeatures', 'maxFields'] as const) if (!Number.isSafeInteger(config[key]) || config[key] < 1 || config[key] > (key === 'maxFields' ? 128 : key === 'maxFeatures' ? 100000 : 64 * 1024 * 1024)) fail('CONFIG', 'Positive budgets within package ceilings required')
  }
  /** Abort active work and retain provider/resources until its cleanup has settled. */
  async dispose(): Promise<void> {
    this.disposed = true
    this.operation?.controller.abort(new OverlayError('CANCELLED', 'Overlay plugin stopped'))
    await this.operation?.done
  }
  private async execute<T>(exec: ExecutionContext, action: (root: string, signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.disposed) fail('NOT_READY', 'Overlay plugin stopped')
    if (this.operation) fail('BUSY', 'Another vector-overlay operation is active')
    const controller = new AbortController()
    let settle!: () => void
    const done = new Promise<void>((resolve) => { settle = resolve })
    this.operation = { controller, done }
    const deadline = AbortSignal.timeout(this.config.timeoutMs)
    const signal = AbortSignal.any([exec.signal, controller.signal, deadline])
    try {
      signal.throwIfAborted()
      if (!exec.workspaceRoot || !exec.sessionId || !exec.callId) fail('WORKSPACE', 'A native Session execution context is required')
      if (exec.sessionId.length > 256 || exec.callId.length > 256) fail('WORKSPACE', 'Native execution identities exceed receipt bounds')
      const workspace = await this.directory(this.config.workspaceRoot)
      const root = await this.directory(exec.workspaceRoot)
      if (!inside(workspace, root)) fail('WORKSPACE', 'Session workspace is outside GIS authorization')
      return await action(root, signal)
    } catch (error) {
      if (error instanceof SandboxError) throw error
      if (error instanceof OverlayError && ['CLEANUP_OWNERSHIP', 'CLEANUP_FAILED', 'PUBLICATION_UNKNOWN'].includes(error.code)) throw error
      if (signal.aborted) fail(deadline.aborted && !exec.signal.aborted && !controller.signal.aborted ? 'TIMEOUT' : 'CANCELLED', 'GIS operation stopped; managed process and cleanup joined')
      if (error instanceof OverlayError) throw error
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST') fail('OUTPUT_EXISTS', 'Choose a new output; destination was created by another writer')
      if (['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM', 'ESTALE'].includes(code ?? '')) fail('PATH', 'Session path is missing, changed or inaccessible; verify input and existing parent directories')
      fail('NOT_READY', 'Local operation failed; verify approved runtime and filesystem permissions')
    } finally { this.operation = undefined; settle() }
  }
  private async directory(path: string): Promise<string> {
    if (!isAbsolute(path) || resolve(path) !== path || await realpath(path) !== path) fail('PATH', 'Root must be a canonical absolute directory without symlinks')
    let cursor: string = sep
    for (const part of path.split(sep).filter(Boolean)) {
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
   * Run a fixed overlay and publish only after independent full readback.
   * @param operation - Fixed Tool-owned operation.
   * @param args - Closed five-string parameters.
   * @param exec - Host-issued workspace and cancellation.
   * @returns Audited new GeoPackage receipt.
   */
  async overlay(operation: string, args: Record<string, unknown>, exec: ExecutionContext): Promise<ObjectValue> {
    return this.execute(exec, async (root, signal) => {
      if (!['intersection','union','difference','erase'].includes(operation)) fail('PARAMETER', 'Unsupported operation')
      const required = ['input','layer','overlay','overlayLayer','output']
      if (Object.keys(args).length !== required.length || required.some(key => typeof args[key] !== 'string') || Buffer.byteLength(JSON.stringify(args), 'utf8') > 8192) fail('PARAMETER', 'Exactly five string parameters required')
      for (const key of ['layer','overlayLayer']) if (!/^[A-Za-z][A-Za-z0-9_]{0,62}$/.test(String(args[key]))) fail('LAYER', 'Explicit simple layer names required')
      const inputValue = args.input as string, overlayValue = args.overlay as string, outputValue = args.output as string
      const started = new Date().toISOString()
      const paths = [inputValue, overlayValue]
      for (const path of paths) await this.path(root, path)

      if (outputValue) await this.path(root, outputValue, true)
      const cleanupWarnings: string[] = []
      const { maxFileBytes, maxOutputBytes } = this.config
      return withSandbox({
        governance: { workload: 'vector_heavy', cpuThreads: 1 },
        root, worker: helper, inputs: paths.map((path, i) => ({ path, name: i ? 'other.gpkg' : 'source.gpkg', maxBytes: maxFileBytes })),
        inputBytes: maxFileBytes * 3, outputBytes: maxOutputBytes, stdoutBytes: 1048576,
        ...(outputValue && { destination: { path: outputValue, directory: false, files: ['result.gpkg'] } }),
      }, signal, async (job) => {
        const source = job.inputs['source.gpkg'] ?? fail('QC_FAILED', 'Missing staged source GeoPackage')
        const other = job.inputs['other.gpkg'] ?? fail('QC_FAILED', 'Missing staged other GeoPackage')
        const request = { ...args, input: '/input/source.gpkg', operation, mode: 'overlay', overlay: '/input/other.gpkg', output: '/output/result.gpkg', outputLimit: this.config.maxOutputBytes }
        const payload = { ...request, maxFields: this.config.maxFields,
          maxFeatures: this.config.maxFeatures, maxComparisons: this.config.maxComparisons, qgisPrefix: this.config.qgisPrefix,
          qgisVersion: this.config.qgisVersion, gdalVersion: this.config.gdalVersion, geosVersion: this.config.geosVersion,
          qcAbsoluteAreaTolerance: this.config.qcAbsoluteAreaTolerance, qcRelativeAreaTolerance: this.config.qcRelativeAreaTolerance }
        const first = await job.run(payload)
        const facts = object(JSON.parse(first.stdout))

        const resultSnapshot = first.outputs['result.gpkg']
        if (!resultSnapshot) fail('QC_FAILED', 'Missing staged GeoPackage')
        const qcFacts = object(JSON.parse((await job.run({ ...payload, mode: 'qc' })).stdout))
        const qc = childObject(qcFacts, 'qc')
        const factsOutput = childObject(facts, 'output'), qcOutput = childObject(qcFacts, 'output')
        const backend = childObject(facts, 'engine'), qcBackend = childObject(qcFacts, 'engine')
        if (facts.success !== true || qcFacts.success !== true || facts.tool !== `vector.overlay.${operation}` || qcFacts.tool !== facts.tool || factsOutput.layer !== 'overlay' || factsOutput.count !== qcOutput.count || qc.featureCount !== factsOutput.count || backend.qgisVersion !== this.config.qgisVersion || backend.gdalVersion !== this.config.gdalVersion || backend.geosVersion !== this.config.geosVersion || JSON.stringify(backend) !== JSON.stringify(qcBackend) || JSON.stringify(facts.inputA) !== JSON.stringify(qcFacts.inputA) || JSON.stringify(facts.inputB) !== JSON.stringify(qcFacts.inputB)) fail('QC_FAILED', 'Backend receipt does not match independent readback')
        if (qc.readbackPassed !== true || qc.attributesPreserved !== true || qc.geometryValid !== true || qc.operationCheck !== true) fail('QC_FAILED', 'Independent OGR overlay readback failed')
        const { inputA: _a, inputB: _b, ...receipt } = facts
        return { ...receipt, plugin: 'gis-vector-overlay', variant: 'qgis', callId: exec.callId, sessionId: exec.sessionId, cleanupWarnings,
          inputs: [{ path: inputValue, layer: args.layer as string, sha256: source.sourceSha256, ...childObject(facts, 'inputA') }, { path: overlayValue, layer: args.overlayLayer as string, sha256: other.sourceSha256, ...childObject(facts, 'inputB') }],
          output: { ...childObject(facts, 'output'), path: outputValue, sha256: resultSnapshot.sha256 },
          parameters: object(args), qc: { ...qc, inputHashesUnchanged: true }, schemaVersion: 1, pluginVersion: '0.2.2-rc.1', toolVersion: '0.2.2-rc.1',
          execution: { state: 'completed', exitCode: 0, childExitConfirmed: true, started, completed: new Date().toISOString(),
            taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null } }
      })
    })
  }
}
