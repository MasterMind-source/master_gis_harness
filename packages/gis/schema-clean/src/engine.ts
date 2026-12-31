/** Bounded local execution, private snapshots, professional QC and exclusive publication. */
import { withSandbox, SandboxError } from '@deepseek-ai/dsh-gis-sandbox-runner'

import { lstat, realpath } from 'node:fs/promises'

import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const helper = fileURLToPath(new URL('./backend.py', import.meta.url))
/** Structured local refusal; tool execution preserves native throwing semantics. */
export class SchemaCleanError extends Error {
  /** @param code - stable refusal category. @param message - actionable bounded diagnostic. */
  constructor(readonly code: string, message: string) { super(`[${code}] ${message}`) }
}
function fail(code: string, message: string): never { throw new SchemaCleanError(code, message) }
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
function validName(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,62}$/.test(value) && !/^(gpkg|sqlite)_/i.test(value)
}
function checkProjection(fields: unknown, limit: number): void {
  if (!Array.isArray(fields) || fields.length < 1 || fields.length > limit) {
    fail('SCHEMA', `keepFields requires 1..${limit} spatial field names`)
  }
  const seen = new Set<string>()
  for (const field of fields) {
    if (!validName(field)) fail('SCHEMA', 'keepFields requires simple, non-reserved field names of up to 63 characters')
    if (seen.has(field.toLowerCase())) fail('FIELD_CONFLICT', 'keepFields names must be unique ignoring case')
    seen.add(field.toLowerCase())
  }
}

const matchRateFields = ['totalFeatures', 'matchedFeatures', 'validObservations', 'unmatchedFeatures',
  'matchedNullFeatures', 'noDataFeatures', 'extraTableRows'] as const

/** One active operation per instance; teardown aborts and joins the complete operation. */
export class SchemaCleanEngine {
  private operation: { controller: AbortController; done: Promise<void> } | undefined
  private disposed = false
  /** @param config - Validated deployment choices. */
  constructor(private readonly config: EngineConfig) {
    for (const path of [config.python, config.workspaceRoot]) if (!isAbsolute(path)) fail('CONFIG', 'Runtime, database and workspace paths must be absolute')
    if (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 1 || config.timeoutMs > 300000) fail('CONFIG', 'timeoutMs must be 1..300000')

    for (const key of ['maxFileBytes', 'maxOutputBytes', 'maxFeatures', 'maxFields'] as const) if (!Number.isSafeInteger(config[key]) || config[key] < 1 || config[key] > (key === 'maxFields' ? 128 : key === 'maxFeatures' ? 100000 : 64 * 1024 * 1024)) fail('CONFIG', 'Positive budgets within package ceilings required')
  }
  /** Abort active work and retain provider/resources until its cleanup has settled. */
  async dispose(): Promise<void> {
    this.disposed = true
    this.operation?.controller.abort(new SchemaCleanError('CANCELLED', 'SchemaClean plugin stopped'))
    await this.operation?.done
  }
  private async execute<T>(exec: ExecutionContext, action: (root: string, signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.disposed) fail('NOT_READY', 'SchemaClean plugin stopped')
    if (this.operation) fail('BUSY', 'Another schema-clean operation is active')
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
      if (error instanceof SandboxError) {
        if (error.code === 'CRS_MISSING') {
          error.message += ' Use GeoJSON or GeoPackage with a source CRS. schema.crs only validates an existing CRS. Supply CSV attributes via table or join.'
        }
        if (error.code === 'FIELD_MISSING') {
          error.message += error.diagnostic?.phase === 'input'
            ? ' Use exact existing raw CSV headers as columnAliases keys.'
            : ' Check exact field names. If using keepFields, include every referenced spatial field and the spatial join key.'
        }
        if (error.code === 'FIELD_CONFLICT' && error.diagnostic?.phase === 'input' && error.diagnostic.reason === 'DUPLICATE') {
          error.message += ' CSV column names must be unique ignoring case after applying columnAliases.'
        }
        throw error
      }
      if (error instanceof SchemaCleanError && ['CLEANUP_OWNERSHIP', 'CLEANUP_FAILED', 'PUBLICATION_UNKNOWN'].includes(error.code)) throw error
      if (signal.aborted) fail(deadline.aborted && !exec.signal.aborted && !controller.signal.aborted ? 'TIMEOUT' : 'CANCELLED', 'GIS operation stopped; managed process and cleanup joined')
      if (error instanceof SchemaCleanError) throw error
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
  private async path(root: string, value: string, role: 'spatial' | 'table' | 'output'): Promise<string> {
    const output = role === 'output'
    const suffix = { table: /\.csv$/i, output: /\.gpkg$/i, spatial: /\.(?:gpkg|geojson)$/i }[role]
    if (typeof value !== 'string' || !value || value.length > 1024 || isAbsolute(value) || /[\\:\0|]/.test(value) || value.split('/').some(p => !p || p === '.' || p === '..') || !suffix.test(value)) fail('PATH', 'Use plain Session-relative paths without traversal. Supply .geojson or .gpkg geometry, .csv attributes and a new .gpkg output.')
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
   * Validate a private snapshot or clean attributes and publish after complete readback.
   * @param args - closed JSON parameters.
   * @param exec - Host-issued Session root, identities and cancellation.
   * @returns native receipt with explicit parameters, versions, execution identity, hashes, and readback-verified join counts when joined.
   */
  private async operationCall(args: ObjectValue, exec: ExecutionContext, cleaning: boolean): Promise<ObjectValue> {
    return this.execute(exec, async (root, signal) => {
      const required = cleaning ? ['input','output','fieldMap','valueRules','onInvalid'] : ['input','schema']
      const optional = ['layer', 'keepFields', 'columnAliases', ...(cleaning ? ['outputLayer', 'join', 'joinMode'] : ['table'])]
      if (Object.hasOwn(args, 'keepFields')) checkProjection(args.keepFields, this.config.maxFields)
      if (!required.every(key => Object.hasOwn(args, key))
        || Object.keys(args).some(key => !required.includes(key) && !optional.includes(key))
        || JSON.stringify(args).length > 131072) fail('SCHEMA', 'Strict bounded tool parameters required')
      if (typeof args.input !== 'string' || cleaning && typeof args.output !== 'string') fail('PATH', 'Relative input and output required')
      const { input } = args
      const geojson = /\.geojson$/i.test(input)
      if ((!geojson || Object.hasOwn(args, 'layer')) && !validName(args.layer)) fail('LAYER', 'Use a simple layer name. Only single-layer GeoJSON allows omission.')
      await this.path(root, input, 'spatial')
      const stem = basename(input).replace(/\.geojson$/i, '')
      const sourceName = geojson ? (validName(stem) ? stem : 'source') + '.geojson' : 'source.gpkg'
      const spec = args.join
      if (spec !== undefined && (!spec || typeof spec !== 'object' || Array.isArray(spec) || typeof spec.input !== 'string')) {
        fail('SCHEMA', 'join requires a CSV input and explicit keys')
      }
      const table = spec?.input ?? args.table
      if (table !== undefined && typeof table !== 'string') fail('SCHEMA', 'Expected a CSV path')
      if (Object.hasOwn(args, 'joinMode') && (!spec || (args.joinMode !== 'strict' && args.joinMode !== 'left'))) {
        fail('SCHEMA', 'joinMode requires join and must be strict or left')
      }
      if (Object.hasOwn(args, 'columnAliases') && !table) fail('SCHEMA', 'columnAliases requires a CSV table or join')
      if (table !== undefined) await this.path(root, table, 'table')
      const started = new Date().toISOString(), outputValue = cleaning ? args.output as string : undefined
      if (outputValue !== undefined) await this.path(root, outputValue, 'output')
      const cleanupWarnings: string[] = []
      const { maxFileBytes, maxOutputBytes } = this.config
      return withSandbox({
        governance: { workload: 'vector_heavy', cpuThreads: 1 },
        root, worker: helper, inputs: [{ path: input, name: sourceName, maxBytes: maxFileBytes },
          ...(table ? [{ path: table, name: 'table.csv', maxBytes: maxFileBytes }] : [])],
        inputBytes: maxFileBytes * 3, outputBytes: maxOutputBytes, stdoutBytes: 1048576,
        ...(outputValue && { destination: { path: outputValue, directory: false, files: ['result.gpkg'] } }),
      }, signal, async (job) => {
        const source = job.inputs[sourceName] ?? fail('QC_FAILED', 'Missing staged spatial input')

        const request = { ...args, input: '/input/' + sourceName, mode: cleaning ? 'clean' : 'validate', output: '/output/result.gpkg', outputLimit: this.config.maxOutputBytes }
        const payload = { ...request, maxFields: this.config.maxFields, maxFeatures: this.config.maxFeatures }
        const first = await job.run(payload)
        const facts = object(JSON.parse(first.stdout))
        const layer = childObject(facts, cleaning ? 'input' : 'source').layer
        if (!validName(layer)) fail('QC_FAILED', 'Invalid resolved spatial layer')
        if (table) facts.table = { path: table, sha256: job.inputs['table.csv']?.sourceSha256 ?? fail('QC_FAILED', 'Missing staged CSV') }
        if (!cleaning) {
          if (facts.success !== true || facts.tool !== 'dataset.schema_validate' || (facts.validationStatus !== 'passed' && facts.validationStatus !== 'failed')) fail('QC', 'Invalid validation result')
          return { ...facts, callId: exec.callId, sessionId: exec.sessionId,
            source: { path: input, layer, sha256: source.sourceSha256 }, cleanupWarnings,
            parameters: args, schemaVersion: 1, pluginVersion: '0.2.2-rc.1', toolVersion: '0.2.2-rc.1',
            execution: { started, completed: new Date().toISOString(),
              taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null } }
        }
        if (!outputValue || facts.success !== true || facts.tool !== 'dataset.attributes.clean') fail('QC', 'Invalid cleaning result')
        const resultSnapshot = first.outputs['result.gpkg']
        if (!resultSnapshot) fail('QC_FAILED', 'Missing staged GeoPackage')
        const qcFacts = object(JSON.parse((await job.run({ ...payload, layer, mode: 'qc' })).stdout))
        if (childObject(qcFacts, 'input').layer !== layer) fail('QC_FAILED', 'Readback resolved a different source layer')

        const qc = childObject(qcFacts, 'qc')
        if (qc.readbackPassed !== true || qc.fieldSchemaMatches !== true || qc.featureCountMatches !== true || qc.geometryPreserved !== true) fail('QC_FAILED', 'Full OGR readback QC failed')
        if (spec) {
          const matchRate = childObject(facts, 'matchRate')
          const readback = childObject(qcFacts, 'matchRate')
          if (matchRate.totalFeatures !== qc.sourceFeatures || matchRateFields.some((field) => {
            const count = matchRate[field]
            return typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || count !== readback[field]
          })) fail('QC_FAILED', 'Join match counts differ on independent readback')
          qc.matchRateMatches = true
        }
        return { ...facts, callId: exec.callId, sessionId: exec.sessionId, cleanupWarnings,
          input: { path: input, layer, sha256: source.sourceSha256 },
          output: { ...childObject(facts, 'output'), path: outputValue, sha256: resultSnapshot.sha256 },
          parameters: args, qc, schemaVersion: 1, pluginVersion: '0.2.2-rc.1', toolVersion: '0.2.2-rc.1',
          execution: { started, completed: new Date().toISOString(),
            taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null } }
      })
    })
  }
  /** @param args - Strict validation JSON. @param exec - Host Session identity. @returns Read-only report or structured refusal. */
  schemaValidate(args: Record<string, unknown>, exec: ExecutionContext): Promise<ObjectValue> {
    return this.operationCall(object(args), exec, false)
  }
  /** @param args - Explicit cleaning JSON. @param exec - Host Session identity.
   * @returns Audited new output or refusal; uncertain publication is retained for recovery. */
  attributesClean(args: Record<string, unknown>, exec: ExecutionContext): Promise<ObjectValue> {
    return this.operationCall(object(args), exec, true)
  }

}
