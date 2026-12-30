import { SandboxError, pinnedPath, usesOci, publishArtifacts, runStaged } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'

import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { algorithmId, digest, backendFiles, fail, hashSyntax, noData, nodataPolicy, parameters, schemaHash, tool, workerReply, type Args } from './contract.ts'
import { hasRecipe, resolveRecipe, validRegistryRoot } from './recipes.ts'
import type { Config, Dataset } from './index.ts'

const worker = fileURLToPath(new URL('./backend.py', import.meta.url))
const sagaVersion = '9.8.0'
const maxOutputBytes = 8_388_608
const maxMemoryBytes = 1_073_741_824
const scratchBytes = 134_217_728
const cpuSeconds = 20
const rasterPath = /^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.tiff?$/u
const reportName = /^[A-Za-z][A-Za-z0-9_-]{0,79}$/u
const prefix = 'gis-ext-saga-gis-'
const keys = Object.keys(backendFiles)

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.nlink === b.nlink && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}

async function maybeStat(path: string): Promise<BigIntStats | undefined> {
  try {
    return await lstat(path, { bigint: true })
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

async function readPinned(path: string, maxBytes: number, signal: AbortSignal, expected: BigIntStats) {
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const current = await fd.stat({ bigint: true })
    if (!current.isFile() || current.nlink !== 1n || await pinnedPath(fd, path) !== path) fail('PATH_DENIED')
    if (!sameFile(expected, current)) fail('INPUT_CHANGED')
    if (current.size > maxBytes) fail('BUDGET_EXCEEDED')
    const data = Buffer.alloc(Number(current.size))
    for (let position = 0; position < data.length;) {
      signal.throwIfAborted()
      const { bytesRead } = await fd.read(data, position, Math.min(262_144, data.length - position), position)
      if (!bytesRead) fail('INPUT_CHANGED')
      position += bytesRead
    }
    if (!sameFile(current, await fd.stat({ bigint: true }))) fail('INPUT_CHANGED')
    return data
  } finally {
    await fd.close()
  }
}

function parseReply(text: string, code: 'BACKEND_UNAVAILABLE' | 'OUTPUT_QC_FAILED'): unknown {
  try {
    return JSON.parse(text)
  } catch {
    fail(code)
  }
}

/** Owns admission, one native foreground operation and its publication. */
export class SagaRunner {
  private readonly datasets = new Map<string, Dataset>()
  private readonly lifetime = new AbortController()
  private pending?: Promise<unknown>
  private recoveryRequired = false
  private usageSha256 = ''

  /** @param ctx - native DSH services. @param config - approved raster registry and deployment limits. */
  constructor(private readonly ctx: Context, private readonly config: Config) {
    const { workspaceRoot, datasets, backendRoot, backendHashes, maxInputBytes, maxCells, timeoutMs } = config

    if (!validRegistryRoot(config.assetRegistryRoot) || !isAbsolute(workspaceRoot) || resolve(workspaceRoot) !== workspaceRoot || workspaceRoot === '/' ||
      !isAbsolute(backendRoot) || resolve(backendRoot) !== backendRoot || backendRoot === '/' ||
      backendRoot === workspaceRoot || backendRoot.startsWith(workspaceRoot + '/') ||
      !datasets.length || datasets.length > 128 || Object.keys(backendHashes).length !== keys.length ||
      !keys.every(key => Object.hasOwn(backendHashes, key) && hashSyntax.test(backendHashes[key] ?? '')) ||
      ![maxInputBytes, maxCells, timeoutMs].every(n => Number.isSafeInteger(n) && n > 0) ||
      maxInputBytes > 16_777_216 || maxCells > 262_144 || timeoutMs > 30_000) fail('INVALID_ARGUMENT')
    for (const [name, hash] of Object.entries(config.recipeBackendHashes ?? {})) {
      if (!['ta_morphometry'].includes(name) || !hashSyntax.test(hash)) fail('BACKEND_UNAVAILABLE')
    }
    for (const dataset of datasets) {
      if (dataset.path.length > 512 || !rasterPath.test(dataset.path) || this.datasets.has(dataset.path) ||
        !hashSyntax.test(dataset.sha256) || !dataset.source.trim() || dataset.source.length > 512 ||
        /[\x00-\x1f\x7f]/u.test(dataset.source)) fail('INVALID_ARGUMENT')
      this.datasets.set(dataset.path, { ...dataset })
    }
  }

  /** Confirm the approved installation and module parameter usage before registering the tool.
   * @throws Installation or probe failure prevents registration. Sandbox errors retain their details.
   */
  async preflight(): Promise<void> {
    const root = this.config.workspaceRoot
    if (await realpath(root).catch(() => undefined) !== root || !(await lstat(root)).isDirectory()) fail('PATH_DENIED')
    const signal = AbortSignal.timeout(8000)
    try {
      await this.verifyInstallation(signal)
      const probe = await this.isolate(root, signal, true)
      if (probe.code !== 0) fail('BACKEND_UNAVAILABLE')
      const raw = parseReply(probe.stdout, 'BACKEND_UNAVAILABLE')
      if (!raw || typeof raw !== 'object' || !('status' in raw) || raw.status !== 'ready' ||
        !('saga' in raw) || raw.saga !== sagaVersion || !('gdal' in raw) || raw.gdal !== '3.11.5' ||
        !('usageSha256' in raw) || typeof raw.usageSha256 !== 'string' || !hashSyntax.test(raw.usageSha256)) fail('BACKEND_UNAVAILABLE')
      this.usageSha256 = raw.usageSha256
    } catch (error) {
      if (SandboxError.requiresInspection(error)) this.recoveryRequired = true
      throw error
    }
  }

  /** Abort active work and wait for process and publication settlement. */
  async dispose(): Promise<void> {
    this.lifetime.abort()
    await this.pending?.catch(() => undefined)
  }

  /** @param args - fixed recipe, input, radius and new output name. @param exec - native call context.
   * @returns The verified output and receipt references.
   * @throws Sandbox admission errors retain their retry guidance. Uncertain settlement requires inspection.
   */
  async execute(args: Args, exec: ToolRunContext) {
    if (this.recoveryRequired) fail('RECOVERY_REQUIRED')
    if (this.pending) fail('BUSY')
    const pending = this.filter(args, exec)
    this.pending = pending
    try { return await pending }
    finally { delete this.pending }
  }

  private async verifyInstallation(signal: AbortSignal) {
    if (usesOci()) return
    const root = this.config.backendRoot
    if (await realpath(root).catch(() => undefined) !== root) fail('BACKEND_UNAVAILABLE')
    await Promise.all(Object.entries(backendFiles).map(async ([name, relative]) => {
      const path = join(root, relative)
      const info = await maybeStat(path)
      if (!info?.isFile() || info.nlink !== 1n || await realpath(path).catch(() => undefined) !== path ||
        digest(await readPinned(path, 16_777_216, signal, info)) !== this.config.backendHashes[name]) fail('BACKEND_UNAVAILABLE')
    }))
  }

  private async filter(args: Args, exec: ToolRunContext) {
    if (Object.keys(args).some(key => !Object.hasOwn(parameters, key)) || !Object.is(args.algorithmId, algorithmId) ||
      !Object.is(args.nodataPolicy, nodataPolicy) || !Number.isSafeInteger(args.radiusCells) ||
      args.radiusCells < 1 || args.radiusCells > 5 || args.input.length > 512 ||
      !rasterPath.test(args.input) || !reportName.test(args.outputDir)) fail('INVALID_ARGUMENT')
    const workspace = this.config.workspaceRoot
    const session = exec.agent?.session
    if (!session || session.id !== exec.agent.id || session.header.cwd !== workspace) fail('PATH_DENIED')
    const checkAccess = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== workspace || policy.mode === 'read-only') fail('PATH_DENIED')
    }
    checkAccess()
    const dataset = this.datasets.get(args.input)
    if (!dataset) fail('PATH_DENIED')
    const startedAt = new Date().toISOString()
    const signal = AbortSignal.any([AbortSignal.timeout(this.config.timeoutMs), exec.signal, this.lifetime.signal])
    const original = join(workspace, dataset.path)
    const parent = join(workspace, 'runs')
    let scratch: string | undefined
    try {
      signal.throwIfAborted()
      const explicitRecipe = hasRecipe(args)
      const selected = await resolveRecipe(args, algorithmId, this.config.assetRegistryRoot, { radiusCells: args.radiusCells })
      const additionalFiles: Record<string, string> = {}
      if (selected.operation.dependency) {
        const module = selected.operation.dependency
        // The pinned v7 image contains only grid_filter. A native module hash cannot supply its binary.
        if (module === 'ta_morphometry' && usesOci('gis-oci-saga')) fail('BACKEND_UNAVAILABLE')
        additionalFiles['/saga/tools/lib' + module + '.so'] = this.config.recipeBackendHashes?.[module] ?? fail('BACKEND_UNAVAILABLE')
      }
      const recipeIdentity = explicitRecipe ? {
        recipeAlgorithm: selected.job.algorithm, assetSnapshotDigest: selected.job.assetSnapshotDigest,
      } : {}
      const stagedRecipeFiles = new Map<string, string | Buffer>([['recipes.json', selected.definitions]])
      if (selected.pack) {
        stagedRecipeFiles.set('snapshot.json', selected.pack.index)
        stagedRecipeFiles.set('recipe.json', selected.pack.bytes)
        stagedRecipeFiles.set('resolver.py', await readFile(selected.pack.python, { signal }))
      }
      const sourceStat = await maybeStat(original)
      const parentStat = await maybeStat(parent)
      if (!sourceStat?.isFile() || sourceStat.nlink !== 1n || await realpath(original).catch(() => undefined) !== original ||
        !parentStat?.isDirectory() || await realpath(parent).catch(() => undefined) !== parent) fail('PATH_DENIED')
      if (await maybeStat(join(parent, args.outputDir))) fail('OUTPUT_EXISTS')
      const source = await readPinned(original, this.config.maxInputBytes, signal, sourceStat)
      if (digest(source) !== dataset.sha256) fail('INPUT_CHANGED')
      await this.verifyInstallation(signal)
      scratch = await mkdtemp(join(tmpdir(), prefix))
      const result = join(scratch, 'filtered.tif')
      const request = JSON.stringify({ radiusCells: args.radiusCells, maxCells: this.config.maxCells, recipeJob: selected.job })
      await writeFile(join(scratch, 'source.tif'), source, { flag: 'wx', mode: 0o400, signal })
      await writeFile(join(scratch, 'request.json'), request, { flag: 'wx', mode: 0o400, signal })
      for (const [filename, contents] of stagedRecipeFiles) {
        await writeFile(join(scratch, filename), contents, { flag: 'wx', mode: 0o400, signal })
      }
      await writeFile(result, '', { flag: 'wx', mode: 0o600, signal })
      const resultBefore = await lstat(result, { bigint: true })
      const execution = await this.isolate(scratch, signal, false, result, additionalFiles)
      signal.throwIfAborted()
      if (execution.code !== 0) fail('PROCESS_FAILED')
      const parsed = workerReply.safeParse(parseReply(execution.stdout, 'OUTPUT_QC_FAILED'))
      if (!parsed.success) fail('OUTPUT_QC_FAILED')
      const reply = parsed.data
      if (reply.status === 'error') fail(reply.code)
      if (reply.assetSnapshotDigest !== selected.job.assetSnapshotDigest || reply.recipeAlgorithm !== selected.job.algorithm) {
        fail('ASSET_SNAPSHOT_DRIFT')
      }
      const resultStat = await lstat(result, { bigint: true })
      if (resultBefore.dev !== resultStat.dev || resultBefore.ino !== resultStat.ino ||
        (await readdir(scratch)).length !== 3 + stagedRecipeFiles.size
          || (selected.job.algorithm === algorithmId && reply.validCells > reply.sourceValidCells)
          || reply.validCells > reply.grid.rows * reply.grid.cols
          || reply.sourceValidCells > reply.grid.rows * reply.grid.cols ||
        reply.grid.rows * reply.grid.cols > this.config.maxCells) fail('OUTPUT_QC_FAILED')
      const raster = await readPinned(result, maxOutputBytes, signal, resultStat)
      if (reply.size !== raster.length || digest(raster) !== reply.hash) fail('OUTPUT_QC_FAILED')
      await rm(scratch, { recursive: true })
      scratch = undefined
      const summary = {
        success: true, tool, ...recipeIdentity, algorithmId: selected.job.algorithm,
        nodataPolicy: selected.job.algorithm === algorithmId ? nodataPolicy : 'ENGINE_NATIVE',
        radiusCells: typeof selected.job.values.radiusCells === 'number' ? selected.job.values.radiusCells : args.radiusCells,
        sessionId: String(session.id),
        callId: String(exec.callId),
        grid: reply.grid, validCells: reply.validCells, sourceValidCells: reply.sourceValidCells,
        valueUnit: reply.valueUnit, noData, qc: 'PASS', scientificValidation: 'UNVERIFIED',
      } as const
      const receipt = JSON.stringify({
        ...summary, schemaVersion: 1, plugin: 'gis-ext-saga-gis', pluginVersion: '0.1.0', variant: 'debian-saga-on-fedora43',
        backend: { saga: sagaVersion, packageRevision: '9.8.0+dfsg-1', gdal: reply.gdal, schemaHash,
          usageSha256: this.usageSha256, binaries: this.config.backendHashes },
        input: { ...dataset, sizeBytes: source.length, bandType: 'Float32', noData: reply.sourceNoData },
        parametersHash: digest(JSON.stringify(explicitRecipe ? [args, selected.job]
          : [algorithmId, args.input, args.radiusCells, nodataPolicy, args.outputDir])),
        processing: explicitRecipe && selected.job.algorithm !== algorithmId ? {
          algorithm: selected.job.algorithm, parameters: selected.job.values, region: 'source_grid', mask: 'engine_native',
        } : { region: 'source_grid', method: 'arithmetic_mean', kernel: 'circle',
          sourceCrsRestoredAfterGridReadback: true, edge: 'nodata', mask: 'complete_valid_circle' },
        ...(explicitRecipe && { recipeBinaries: additionalFiles }),
        ...(explicitRecipe && { recipeParameters: selected.job.values, recipeSha256: selected.job.recipeSha256,
          recipePack: args.recipePack, selectedRecipe: args.recipe }),
        limits: { inputBytes: this.config.maxInputBytes, cells: this.config.maxCells, wallMs: this.config.timeoutMs,
          memoryBytes: maxMemoryBytes, scratchBytes, cpuSeconds, outputBytes: maxOutputBytes, concurrency: 1 },
        execution: { startedAt, verifiedAt: new Date().toISOString(), exitCode: 0, processExitConfirmed: true },
        artifact: { path: 'filtered.tif', sizeBytes: raster.length, sha256: reply.hash, mediaType: 'image/tiff', bandType: 'Float32' },
      }, null, 2) + '\n'
      await this.publish(parent, parentStat, args.outputDir, raster, receipt, signal, async () => {
        checkAccess()
        const current = await maybeStat(original)
        if (!current || !sameFile(sourceStat, current) || await realpath(original).catch(() => undefined) !== original) fail('INPUT_CHANGED')
      })
      const folder = 'runs/' + args.outputDir
      return { ...summary, output: folder + '/filtered.tif', outputSha256: reply.hash,
        receipt: folder + '/receipt.json', receiptSha256: digest(receipt) }
    } catch (error) {
      if (SandboxError.requiresInspection(error)) {
        this.recoveryRequired = true
        throw error
      }
      if (this.recoveryRequired) fail('RECOVERY_REQUIRED')
      if (error instanceof SandboxError && (error.code !== 'CANCELLED' || !signal.aborted)) throw error
      if (signal.aborted) fail(exec.signal.aborted || this.lifetime.signal.aborted ? 'CANCELLED' : 'TIMEOUT')
      throw error
    } finally {
      if (scratch && !this.recoveryRequired) await rm(scratch, { recursive: true, force: true }).catch((error: unknown) => {
        this.ctx.logger.warn('Could not remove private SAGA scratch', error)
      })
    }
  }

  private async publish(parent: string, expected: BigIntStats, name: string, raster: Buffer, receipt: string,
    signal: AbortSignal, verify: () => Promise<void>) {
    await publishArtifacts(parent, name, { 'filtered.tif': raster, 'receipt.json': receipt }, signal, verify, expected)
  }

  private async isolate(cwd: string, signal: AbortSignal, probe: boolean, result?: string, additionalFiles: Record<string, string> = {}) {
    const stdout = await runStaged({ deployment: { kind: 'saga', root: this.config.backendRoot, files: [...Object.values(backendFiles), ...Object.keys(additionalFiles).map(file => file.slice('/saga/'.length))] },
      checks: { ...Object.fromEntries(Object.entries(backendFiles).map(([key, path]) => ['/saga/' + path, this.config.backendHashes[key] ?? fail('BACKEND_UNAVAILABLE')])), ...additionalFiles },
      root: cwd, worker, stdoutBytes: 8192, output: cwd, outputBytes: maxOutputBytes,
      ...(result && { reserved: result }), probe, image: 'gis-oci-saga' }, signal)
    return { code: 0, stdout }
  }

}
