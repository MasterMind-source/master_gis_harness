/** Bounded local execution, private snapshots, professional QC and exclusive publication. */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdtemp, open, realpath, unlink, rmdir, readdir, link } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema, type InferValue } from '@deepseek-ai/dsh-tools'
import { snapshotJsonValue } from '@deepseek-ai/dsh-util-values'
import { backendSchema, outputSchema } from './schema.ts'

const helper = fileURLToPath(new URL('./backend.py', import.meta.url))
/** Structured local refusal; tool execution preserves native throwing semantics. */
export class SpatialJoinError extends Error {
  /** @param code - stable refusal category. @param message - actionable bounded diagnostic. */
  constructor(readonly code: string, message: string) { super(`[${code}] ${message}`) }
}
function fail(code: string, message: string): never { throw new SpatialJoinError(code, message) }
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
function errorText(error: unknown): string { return error instanceof SpatialJoinError ? error.message : 'Local operation failed; inspect approved runtime and filesystem permissions' }

/** One active operation per instance; teardown aborts and joins the complete operation. */
export class SpatialJoinEngine {
  private operation: { controller: AbortController; done: Promise<void> } | undefined
  private disposed = false
  /** @param subprocess - Host local native provider. @param config - validated deployment choices. */
  constructor(private readonly subprocess: SubprocessRuntime, private readonly config: EngineConfig) {
    for (const path of [config.python, config.workspaceRoot]) {
      if (!isAbsolute(path)) fail('CONFIG', 'Runtime and workspace paths must be absolute')
    }
    if (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 1 || config.timeoutMs > 300000) {
      fail('CONFIG', 'timeoutMs must be 1..300000')
    }
    if (process.platform !== 'linux') fail('NOT_READY', 'Only Linux pinned directory semantics are verified')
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
  private async snapshot(root: string, value: string, maxBytes: number, signal: AbortSignal, file?: FileHandle): Promise<{
    sha256: string
    path: string
    dev:number
    ino:number
    ctimeMs:number
  }> {
    const path = await this.path(root, value)
    for (const suffix of ['-wal', '-shm', '-journal']) {
      try { await lstat(path + suffix); fail('INPUT_BUSY', 'Close GeoPackage writers before execution') }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
    const held = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const before = await held.stat()
      if (!before.isFile() || before.size < 1 || before.size > maxBytes) fail('RESOURCE_LIMIT', 'Snapshot must be a nonempty regular file within its configured byte budget')
      if (await realpath(`/proc/self/fd/${held.fd}`) !== path) fail('PATH_CHANGED', 'Input directory changed')
      const bytes = Buffer.alloc(65536), digest = createHash('sha256')
      let offset = 0
      while (offset < before.size) {
        signal.throwIfAborted()
        const { bytesRead } = await held.read(bytes, 0, Math.min(bytes.length, before.size - offset), offset)
        if (!bytesRead) fail('INPUT_CHANGED', 'Input shortened during snapshot')
        const chunk = bytes.subarray(0, bytesRead)
        digest.update(chunk)
        if (file) await file.writeFile(chunk)
        offset += bytesRead
      }
      const after = await held.stat(), named = await lstat(path)
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || named.dev !== before.dev || named.ino !== before.ino || await realpath(`/proc/self/fd/${held.fd}`) !== path) fail('INPUT_CHANGED', 'Input changed during snapshot')
      return { sha256:digest.digest('hex'), path, dev:before.dev, ino:before.ino, ctimeMs:before.ctimeMs }
    } finally { await held.close() }
  }
  private async run(request: ObjectValue, cwd: string, signal: AbortSignal): Promise<ObjectValue> {
    signal.throwIfAborted()
    let child: ReturnType<SubprocessRuntime['spawn']>
    try {
      child = this.subprocess.spawn({ argv: [this.config.python, '-I', '-B', helper], cwd,
        stdio: { stdin: { data: JSON.stringify({ ...request, maxFields: this.config.maxFields, maxFileBytes: this.config.maxFileBytes }) },
          stdout: { maxBytes: 1048576 }, stderr: { maxBytes: 16384 } },
        graceMs: 200, signal, env: { QT_QPA_PLATFORM:'offscreen', SQLITE_TMPDIR:cwd, PROJ_NETWORK: 'OFF', GDAL_PAM_ENABLED: 'NO', GDAL_DISABLE_READDIR_ON_OPEN: 'EMPTY_DIR', PYTHONNOUSERSITE: '1', PROJ_DATA: undefined, PROJ_LIB: undefined, PROJ_AUX_DB: undefined, OGR_SQLITE_LOAD_EXTENSIONS: undefined },
      })
    } catch (error) { fail('NOT_READY', `Configured local backend cannot start: ${errorText(error)}`) }
    try {
      let exit: Awaited<typeof child.done>
      try { exit = await child.done } catch { fail('NOT_READY', 'Configured local backend failed to start or complete; verify approved Python and osgeo installation') }
      if (!await child.waitForExit()) fail('OUTCOME_UNKNOWN', 'Managed process range has not stopped')
      signal.throwIfAborted()
      const out = child.collected.stdout?.readFrom(0), err = child.collected.stderr?.readFrom(0)
      if (!out || out.lossy || err?.lossy) fail('OUTPUT_LIMIT', 'Backend output exceeded its limit')
      let result: ObjectValue
      try { result = object(JSON.parse(out.text)) } catch (error) {
        fail('NOT_READY', `Backend returned no valid JSON; verify Python osgeo and PROJ installation: ${errorText(error)}`)
      }
      if (exit.exitCode !== 0 || result.error) {
        const error = result.error ? object(result.error) : {}
        fail(typeof error.code === 'string' ? error.code : 'NOT_READY', typeof error.message === 'string' ? error.message : 'Configured backend failed; verify osgeo and PROJ')
      }
      return result
    } finally { child.terminate(); if (!await child.waitForExit()) fail('OUTCOME_UNKNOWN', 'Cannot confirm backend exit; private resources retained for recovery') }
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
      const outputValue=value.output,output=await this.path(root,outputValue,true),cleanupWarnings:string[]=[]
      const outputParentIdentity = output ? await lstat(dirname(output)) : undefined
      const temporary = await mkdtemp(join(root, '.gis-spatial-join-'))
      let directory: FileHandle | undefined, delivery: FileHandle | undefined, identityChannel: FileHandle | undefined, published = false, publicationHash = ''
      const privateDirectory = await open(temporary, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      const privateIdentity = await privateDirectory.stat()
      const pinnedPrivate = `/proc/self/fd/${privateDirectory.fd}`
      const owned = new Map<string, { dev: number; ino: number }>()
      let operationError: unknown
      const assertPrivate = async () => {
        let named: Awaited<ReturnType<typeof lstat>>
        try { named = await lstat(temporary) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') fail('CLEANUP_OWNERSHIP', 'Temporary directory moved; original resources remain reachable only through the held directory descriptor; operator recovery required')
          throw error }
        const held = await privateDirectory.stat()
        if (!named.isDirectory() || named.isSymbolicLink() || named.dev !== privateIdentity.dev || named.ino !== privateIdentity.ino || held.dev !== privateIdentity.dev || held.ino !== privateIdentity.ino || await realpath(pinnedPrivate) !== temporary) fail('CLEANUP_OWNERSHIP', `Temporary directory moved or replaced; preserved resources at ${relative(root, temporary)}; operator inspection required`)
      }
      const remember = async (name: string, identity: { dev: number; ino: number }) => {
        await assertPrivate()
        const info = await lstat(join(pinnedPrivate, name))
        if (!info.isFile() || info.isSymbolicLink() || info.dev !== identity.dev || info.ino !== identity.ino) fail('CLEANUP_OWNERSHIP', `Unexpected or replaced temporary entry ${name}; resources preserved`)
        owned.set(name, identity)
      }
      const createOwned = async (name: string) => {
        await assertPrivate()
        const handle = await open(join(pinnedPrivate, name), 'wx+', 0o600)
        try {
          const identity = await handle.stat()
          await remember(name, identity)
          return handle
        } catch (error) { await handle.close(); throw error }
      }
      const snapshotTo = async (name: string, path: string, limit: number) => {
        const file = await createOwned(name)
        try {
          const result = await this.snapshot(root, path, limit, signal, file)
          await file.chmod(0o400)
          return result
        } finally { await file.close() }
      }
      try {
        const input = join(temporary, 'a.gpkg'), bInput = join(temporary, 'b.gpkg'), result = join(temporary, 'relations.gpkg'), copy = join(temporary, 'delivery.gpkg')
        await assertPrivate()
        if (typeof a.input !== 'string' || typeof a.layer !== 'string' || typeof b.input !== 'string' || typeof b.layer !== 'string') {
          fail('INPUT', 'Expected file and layer names for both inputs')
        }
        const source = await snapshotTo('a.gpkg',a.input,this.config.maxFileBytes)
        const second = await snapshotTo('b.gpkg',b.input,this.config.maxFileBytes)
        const verifySources = async () => {
          for (const previous of [source,second]) {
            const now = await this.snapshot(root,relative(root,previous.path),this.config.maxFileBytes,signal)
            if (now.dev!==previous.dev || now.ino!==previous.ino || now.ctimeMs!==previous.ctimeMs || now.sha256!==previous.sha256) {
              fail('INPUT_CHANGED','Source identity or content changed; no safe dependent operation')
            }
          }
        }
        identityChannel = await createOwned('creation-identity.json')
        const request = {
          ...args, action:'relate', a:{ ...a,input }, b:{ ...b,input:bInput }, output: result, budgets,
          identityChannel: `/proc/${process.pid}/fd/${identityChannel.fd}`,
        }
        let facts: InferValue<typeof backendSchema>
        try { facts = backendFacts(await this.run(request, temporary, signal)) } finally {
          await assertPrivate()
          const size = (await identityChannel.stat()).size
          if (size > 0) {
            if (size > 1024) fail('CLEANUP_OWNERSHIP', 'Invalid backend creation identity; resources preserved')
            const bytes = Buffer.alloc(size)
            await identityChannel.read(bytes, 0, size, 0)
            let identity: ObjectValue
            try { identity = object(JSON.parse(bytes.toString('utf8'))) } catch (error) {
              fail('CLEANUP_OWNERSHIP', `Unreadable backend creation identity: ${errorText(error)}; resources preserved`)
            }
            const { dev, ino } = identity
            if (typeof dev !== 'number' || typeof ino !== 'number' || !Number.isSafeInteger(dev) || !Number.isSafeInteger(ino) || dev < 0 || ino <= 0) fail('CLEANUP_OWNERSHIP', 'Invalid backend creation identity; resources preserved')
            await remember('relations.gpkg', { dev, ino })
          }
        }
        if (!output || !outputValue) fail('PATH', 'Missing output')
        if (!owned.has('relations.gpkg')) fail('CLEANUP_OWNERSHIP', 'Backend supplied no creation identity; resources preserved')
        const resultSnapshot = await snapshotTo('delivery.gpkg', relative(root, result), budgets.max_bytes)
        publicationHash = resultSnapshot.sha256
        const qcFacts = backendFacts(await this.run({ ...request, action: 'qc', output: copy }, temporary, signal))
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
        await verifySources()
        for (const [path,original] of [[input,source],[bInput,second]] as const) {
          const current = await this.snapshot(root,relative(root,path),this.config.maxFileBytes,signal)
          if (current.sha256 !== original.sha256) fail('INPUT_CHANGED','Private snapshot changed')
        }
        const heldDelivery = await open(copy, constants.O_RDONLY | constants.O_NOFOLLOW)
        delivery = heldDelivery
        const identity = await delivery.stat(), createdDelivery = owned.get('delivery.gpkg')
        if (!createdDelivery || identity.dev !== createdDelivery.dev || identity.ino !== createdDelivery.ino) fail('CLEANUP_OWNERSHIP', 'Delivery replaced after creation; resources preserved')
        const assertDelivery = async (path: string) => {
          const info = await lstat(path), held = await heldDelivery.stat()
          if (!info.isFile() || info.isSymbolicLink() || info.dev !== identity.dev || info.ino !== identity.ino || held.size !== identity.size || held.mtimeMs !== identity.mtimeMs || (await this.snapshot(root, relative(root, path), budgets.max_bytes, signal)).sha256 !== resultSnapshot.sha256) fail('OUTPUT_CHANGED', 'QC output changed')
        }
        await this.path(root, outputValue, true)
        directory = await open(dirname(output), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
        const pinned = `/proc/self/fd/${directory.fd}`
        const outputParent = await directory.stat()
        if (!outputParentIdentity || outputParent.dev !== outputParentIdentity.dev || outputParent.ino !== outputParentIdentity.ino || await realpath(pinned) !== dirname(output)) fail('PATH_CHANGED', 'Output parent changed')
        await assertDelivery(copy)
        signal.throwIfAborted()
        const verifiedReceipt = receipt({
          ...facts,
          callId:exec.callId, sessionId:exec.sessionId, cleanupWarnings,
          inputs:[
            { path:a.input,layer:a.layer,sha256:source.sha256 },
            { path:b.input,layer:b.layer,sha256:second.sha256 },
          ],
          output:{ ...facts.output,path:outputValue,sha256:publicationHash }, parameters:args, qc, schemaVersion:1, pluginVersion:'1.0.0',toolVersion:'1.0.0',variant:'qgis',
          execution:{ started,completed:new Date().toISOString(),taskId:process.env.GIS_TASK_ID ?? null,runId:process.env.GIS_TASK_RUN_ID ?? null,state:'completed',exitCode:0 },
        })
        signal.throwIfAborted()
        await link(copy, join(pinned, basename(output)))
        published = true
        if (await realpath(pinned) !== dirname(output)) fail('OUTCOME_UNKNOWN', 'Output directory moved during publication; verify destination before retry')
        await assertDelivery(output)
        signal.throwIfAborted()
        await verifySources()
        verifiedReceipt.execution.completed = new Date().toISOString()
        return verifiedReceipt
      } catch (error) {
        operationError = error
        if (published) throw new SpatialJoinError('OUTCOME_UNKNOWN', `${errorText(error)}; published output retained at ${outputValue} (sha256 ${publicationHash}); verify ownership and hashes before recovery`)
        throw error
      } finally {
        try {
          if (operationError instanceof SpatialJoinError && operationError.code === 'OUTCOME_UNKNOWN' && !published) fail('OUTCOME_UNKNOWN','Cannot confirm backend exit; private resources retained')
          await assertPrivate()
          const names = await readdir(pinnedPrivate)
          for (const name of names) {
            const info = await lstat(join(pinnedPrivate, name)), identity = owned.get(name)
            if (!identity || !info.isFile() || info.isSymbolicLink() || info.dev !== identity.dev || info.ino !== identity.ino) fail('CLEANUP_OWNERSHIP', `Unknown or replaced temporary entry ${name}; preserved ${relative(root, temporary)}; operator inspection required`)
          }
          for (const name of names) {
            await assertPrivate()
            const info = await lstat(join(pinnedPrivate, name)), identity = owned.get(name)
            if (!identity || !info.isFile() || info.isSymbolicLink() || info.dev !== identity.dev || info.ino !== identity.ino) fail('CLEANUP_OWNERSHIP', `Temporary entry changed: ${name}; resources preserved`)
            await unlink(join(pinnedPrivate, name))
          }
          await assertPrivate()
          await rmdir(temporary)
        } catch (error) {
          throw new SpatialJoinError(error instanceof SpatialJoinError ? error.code : 'CLEANUP_FAILED', `${operationError ? errorText(operationError) + '; ' : ''}cleanup refused or failed: ${errorText(error)}; resources require operator recovery`)
        } finally {
          await directory?.close(); await delivery?.close(); await identityChannel?.close(); await privateDirectory.close()
        }
      }
    }, budgets.deadline_ms)
  }
}
