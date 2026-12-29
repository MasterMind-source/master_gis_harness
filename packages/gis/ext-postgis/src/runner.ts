import { SandboxError, withSandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { publishArtifacts } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'

import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { type BigIntStats } from 'node:fs'
import { lstat, realpath, writeFile } from 'node:fs/promises'

import { basename, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  digest, fail, hashSyntax, isRecipeError, parameters, queryId, recipeSchemaHash, reference, schemaHash, srid, tool, workerReply, type Args,
} from './contract.ts'
import type { Config } from './index.ts'
import { recipeResources, resolveRecipe, validRegistryRoot, type ResolvedSelection } from './recipes.ts'

const worker = fileURLToPath(new URL('./backend.py', import.meta.url))

const outputName = /^[A-Za-z][A-Za-z0-9_-]{0,79}$/u
const socketName = /^\.s\.PGSQL\.([0-9]{1,5})$/u
const timeoutCode = 'TIMEOUT'
const cancelCode = 'CANCELLED'

async function maybeStat(path: string) {
  try {
    return await lstat(path, { bigint: true })
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

function sameInode(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino
}

/** Owns the approved socket, one read-only PostgreSQL operation and atomic publication. */
export class PostgisRunner {
  private readonly lifetime = new AbortController()
  private readonly port: number
  private socket: BigIntStats | undefined
  private identity?: { backend: { postgres: number; postgis: string; driver: string; libpq: number }; templateHash: string }
  private pending?: Promise<unknown>
  private recoveryRequired = false

  /** @param ctx - native DSH services. @param config - trusted socket, relation and dataset identity. */
  constructor(private readonly ctx: Context, private readonly config: Config) {
    const { workspaceRoot, socketPath, connectionRef, datasetRef, datasetRevision, datasetSha256, relationOid, timeoutMs } = config
    const port = Number(socketName.exec(basename(socketPath))?.[1])

    const peer = /^container:[0-9a-f]{64}\/\.s\.PGSQL\.\d+$/u.test(socketPath)
    if (!validRegistryRoot(config.assetRegistryRoot) || !isAbsolute(workspaceRoot) ||
      resolve(workspaceRoot) !== workspaceRoot || workspaceRoot === '/' ||
      (!peer && (!isAbsolute(socketPath) || resolve(socketPath) !== socketPath || socketPath.startsWith(workspaceRoot + '/'))) ||
      !Number.isSafeInteger(port) || port < 1 || port > 65_535 ||
      ![connectionRef, datasetRef, datasetRevision].every(value => reference.test(value)) ||
      !hashSyntax.test(datasetSha256) || !Number.isSafeInteger(relationOid) || relationOid < 1 || relationOid > 4_294_967_295 ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 12_000) fail('INVALID_ARGUMENT')
    this.port = port
  }

  /** Confirm database, role, file scope and point snapshot before registering the tool. */
  async preflight() {
    const root = this.config.workspaceRoot
    if (await realpath(root).catch(() => undefined) !== root || !(await lstat(root)).isDirectory()) fail('PATH_DENIED')
    try {

      this.socket = await this.verifySocket()
      const probe = await this.runJob({ mode: 'probe' }, AbortSignal.timeout(7000))
      if (probe.status !== 'ready') fail('BACKEND_UNAVAILABLE')
      this.identity = { backend: probe.backend, templateHash: probe.templateHash }
    } catch (error) {
      if (SandboxError.requiresInspection(error)) {
        this.recoveryRequired = true
        throw error
      }
      if (error instanceof SandboxError || isRecipeError(error)) throw error
      fail('BACKEND_UNAVAILABLE')
    }
  }

  /** Abort ongoing work and await transaction and publication settlement. */
  async dispose() {
    this.lifetime.abort()
    await this.pending?.catch(() => undefined)
  }

  /** @param args - the bounded point query. @param exec - native runtime call context.
   * @returns Verified point IDs and same-call artifact references.
   * Broker refusal before query admission retains its capacity report. Unverified remote settlement locks further calls.
   * A settled publication failure reports PUBLICATION_FAILED with its cause. */
  async execute(args: Args, exec: ToolRunContext) {
    if (this.recoveryRequired) fail('RECOVERY_REQUIRED')
    if (this.pending) fail('BUSY')
    const pending = this.query(args, exec)
    this.pending = pending
    try { return await pending }
    finally { delete this.pending }
  }

  private async verifySocket() {
    const path = this.config.socketPath
    if (path.startsWith('container:')) return undefined
    const current = await maybeStat(path)
    if (!current?.isSocket() || await realpath(path).catch(() => undefined) !== path ||
      (this.socket && !sameInode(current, this.socket))) fail('BACKEND_UNAVAILABLE')
    return current
  }

  private async query(args: Args, exec: ToolRunContext) {
    const [east, north] = args.center
    if (Object.keys(args).some(key => !Object.hasOwn(parameters, key)) ||
      !Object.is(args.queryId, queryId) || !Object.is(args.srid, srid) || !reference.test(args.datasetRef) ||
      args.center.length !== 2 || typeof east !== 'number' || typeof north !== 'number' ||
      !Number.isFinite(east) || !Number.isFinite(north) || east < 100_000 || east > 900_000 || north < 0 || north > 10_000_000 ||
      !Number.isFinite(args.radiusM) || args.radiusM <= 0 || args.radiusM > 10_000 ||
      !Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > 1000 || !outputName.test(args.output)) fail('INVALID_ARGUMENT')
    if (args.datasetRef !== this.config.datasetRef) fail('DATASET_NOT_APPROVED')
    const root = this.config.workspaceRoot
    const session = exec.agent?.session
    if (!session || session.id !== exec.agent.id || session.header.cwd !== root) fail('PATH_DENIED')
    const checkAccess = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== root || policy.mode === 'read-only') fail('PATH_DENIED')
    }
    checkAccess()
    const identity = this.identity
    if (!identity) fail('BACKEND_UNAVAILABLE')
    const parent = join(root, 'runs')
    const parentInfo = await maybeStat(parent)
    if (!parentInfo?.isDirectory() || await realpath(parent).catch(() => undefined) !== parent) fail('PATH_DENIED')
    if (await maybeStat(join(parent, args.output))) fail('OUTPUT_EXISTS')
    const startedAt = new Date().toISOString()
    const signal = AbortSignal.any([AbortSignal.timeout(this.config.timeoutMs), exec.signal, this.lifetime.signal])
    const interrupted = () => exec.signal.aborted || this.lifetime.signal.aborted ? cancelCode : timeoutCode
    if (isAborted(signal)) fail(interrupted())
    const recipe = await resolveRecipe(args, this.config.assetRegistryRoot)
    if (isAborted(signal)) fail(interrupted())
    const reply = await this.runJob({ mode: 'query', center: args.center, radiusM: args.radiusM, limit: args.limit }, signal, recipe)
    if (reply.status === 'error') {
      if (reply.code === 'REMOTE_STATE_UNKNOWN') this.recoveryRequired = true
      fail(reply.code === 'CANCELLED' ? interrupted() : reply.code)
    }
    if (isAborted(signal)) fail(interrupted())
    if (reply.status !== 'ok' || reply.ids.length > args.limit || reply.ids.length > reply.checkedPoints ||
      (reply.truncated && (reply.ids.length !== args.limit || reply.checkedPoints <= args.limit))) fail('OUTPUT_QC_FAILED')
    if (recipe ? reply.recipe?.recipeAlgorithm !== recipe.job.recipeAlgorithm
      || reply.recipe.assetSnapshotDigest !== recipe.job.assetSnapshotDigest || reply.recipe.recipeSha256 !== recipe.job.recipeSha256
      : reply.recipe !== undefined) fail('OUTPUT_QC_FAILED')
    const nearest = recipe?.job.recipeAlgorithm === 'points_nearest_v1'
    if (new Set(reply.ids).size !== reply.ids.length) fail('OUTPUT_QC_FAILED')
    let last = -(1n << 63n) - 1n
    for (const id of reply.ids) {
      const number = BigInt(id)
      if ((!nearest && number <= last) || number < -(1n << 63n) || number >= 1n << 63n) fail('OUTPUT_QC_FAILED')
      last = number
    }
    const recipeIdentity = reply.recipe && {
      recipeAlgorithm: reply.recipe.recipeAlgorithm, assetSnapshotDigest: reply.recipe.assetSnapshotDigest,
      recipeSha256: reply.recipe.recipeSha256,
    }
    const summary = {
      success: true, tool, queryId, sessionId: String(session.id), callId: String(exec.callId),
      connectionRef: this.config.connectionRef, datasetRef: args.datasetRef, datasetRevision: this.config.datasetRevision,
      srid, unit: 'm', matchedIds: reply.ids, returnedCount: reply.ids.length, truncated: reply.truncated,
      checkedPoints: reply.checkedPoints, qc: 'PASS', scientificValidation: 'UNVERIFIED',
      ...recipeIdentity,
    } as const
    const matches = JSON.stringify({
      schemaVersion: 1, matchedIds: summary.matchedIds, returnedCount: summary.returnedCount, truncated: summary.truncated,
    }, null, 2) + '\n'
    const outputSha256 = digest(matches)
    const receipt = JSON.stringify({
      ...summary, schemaVersion: 1, plugin: 'gis-ext-postgis', pluginVersion: '0.1.0', variant: 'local-unix-peer-fedora43',
      backend: identity.backend, schemaHash: recipe ? recipeSchemaHash : schemaHash,
      templateHash: reply.recipe?.templateHash ?? identity.templateHash, relationOid: this.config.relationOid,
      orderedPointsSha256: this.config.datasetSha256,
      parametersHash: digest(JSON.stringify([queryId, args.datasetRef, srid, args.center, args.radiusM, args.limit,
        ...(recipe ? [recipe.job] : [])])),
      snapshot: { isolation: 'REPEATABLE READ READ ONLY', startedAt, completedAt: new Date().toISOString(), rollbackConfirmed: true },
      limits: { wallMs: this.config.timeoutMs, statementMs: 3000, lockMs: 1800, points: 10_000, ids: 1000, concurrency: 1 },
      artifact: { path: 'matches.json', sha256: outputSha256, sizeBytes: Buffer.byteLength(matches), mediaType: 'application/json' },
    }, null, 2) + '\n'
    try {
      await this.publish(parent, parentInfo, args.output, matches, receipt, signal, checkAccess)
    } catch (error) {
      if (SandboxError.requiresInspection(error)) {
        this.recoveryRequired = true
        throw error
      }
      if (error instanceof SandboxError && error.diagnostic) throw error
      if (!(error instanceof SandboxError) && isRecipeError(error)) throw error
      const capacityRefused = SandboxError.isResourceBusy(error)
      if (!capacityRefused && isAborted(signal)) fail(interrupted())
      const detail = capacityRefused ? 'Broker capacity was unavailable for artifact publication. Check active leases.'
        : 'The artifacts could not be published. Check the output directory and host.'
      throw Object.assign(new Error('PUBLICATION_FAILED: The query completed. ' + detail,
        { cause: error }), { code: 'PUBLICATION_FAILED', retryable: false })
    }
    const folder = 'runs/' + args.output
    return { ...summary, output: folder + '/matches.json', outputSha256,
      receipt: folder + '/receipt.json', receiptSha256: digest(receipt) }
  }

  private async runJob(job: object, signal: AbortSignal, recipe?: ResolvedSelection) {
    await this.verifySocket()
    signal.throwIfAborted()
    const pack = recipe?.pack
    const operation = { admitted: false }
    try {
      return await withSandbox({
        root: this.config.workspaceRoot, worker, inputs: [], outputBytes: 1048576,
        inputBytes: 65536 + (pack ? pack.index.length + pack.bytes.length : 0),
        ...(recipe && { resources: [...recipeResources, ...(pack ? [pack.python] : [])] }),
        stdoutBytes: 65536, memoryBytes: 536870912, postgis: { socket: this.config.socketPath, port: this.port },
      }, AbortSignal.timeout(17000), async (task) => {
        operation.admitted = true
        await task.prepare('request.json', JSON.stringify({
          ...job, port: this.port, relationOid: this.config.relationOid,
          datasetRevision: this.config.datasetRevision, datasetSha256: this.config.datasetSha256,
          ...(recipe && { selection: recipe.selection, recipeJob: recipe.job }),
        }))
        if (pack) {
          await task.prepare('snapshot.json', pack.index)
          await task.prepare('recipe.json', pack.bytes)
        }
        const path = join(task.input, '..', 'app', 'cancel')
        await writeFile(path, '0', { flag: 'wx', mode: 0o600 })
        let pending: Promise<boolean> | undefined
        const cancel = () => { pending = writeFile(path, '1', { flag: 'r+' }).then(() => true, () => false) }
        signal.addEventListener('abort', cancel, { once: true })
        try {
          if (signal.aborted) cancel()
          const reply = workerReply.parse(JSON.parse((await task.run({})).stdout))
          await this.verifySocket()
          return reply
        } finally {
          signal.removeEventListener('abort', cancel)
          if (pending && !await pending) fail('REMOTE_STATE_UNKNOWN')
        }
      })
    } catch (error) {
      if (!operation.admitted && SandboxError.isResourceBusy(error)) throw error
      this.recoveryRequired = true
      if (error instanceof SandboxError && error.diagnostic) throw error
      return fail('REMOTE_STATE_UNKNOWN')
    }
  }

  private async publish(parent: string, expected: BigIntStats, name: string, matches: string, receipt: string,
    signal: AbortSignal, verify: () => void) {
    await publishArtifacts(parent, name, { 'matches.json': matches, 'receipt.json': receipt }, signal, verify, expected)
  }

}

function isAborted(signal: AbortSignal): boolean { return signal.aborted }
