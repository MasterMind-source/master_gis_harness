import type { Context } from '@deepseek-ai/cordis'
import { withSandbox, SandboxError } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import { digest, fail, pipeline, recipeId, schemaHash, toolName, type Args } from './contract.ts'
import type { Config, Dataset } from './index.ts'
import { inspectLas, verifyStats } from './las.ts'
import { admittedRequest, resolveRecipe, sameRecipe } from './recipes.ts'

const worker = fileURLToPath(new URL('./backend.py', import.meta.url))
const version = '2.9.3'
const maxMetadataBytes = 1_048_576
const maxRecipeOutputBytes = 32 * 2 ** 20
const recipeWorker = fileURLToPath(new URL('./recipe_snapshot.py', import.meta.url))
const maxMemoryBytes = 536_870_912
const digestPattern = /^[a-f0-9]{64}$/u
const relativeLas = /^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.las$/u
const workerResult = z.object({
  recipe: z.unknown().optional(),
  metadata: z.unknown().optional(),
  code: z.unknown().optional(),
})
/** Owns one local recipe call, scratch space, process lifetime and publication. */
export class PdalRunner {
  private readonly datasets = new Map<string, Dataset>()
  private readonly lifetime = new AbortController()
  private pending?: Promise<unknown>
  private recoveryRequired = false
  private driverSha256 = ''

  /** @param ctx - native host services. @param config - approved local deployment. */
  constructor(private readonly ctx: Context, private readonly config: Config) {
    const { workspaceRoot, datasets, binarySha256, librarySha256, maxInputBytes, maxPoints, timeoutMs } = config
    if (!isAbsolute(workspaceRoot) || resolve(workspaceRoot) !== workspaceRoot || workspaceRoot === '/' ||
      datasets.length < 1 || datasets.length > 128 || ![binarySha256, librarySha256].every(hash => digestPattern.test(hash)) ||
      ![maxInputBytes, maxPoints, timeoutMs].every(n => Number.isSafeInteger(n) && n > 0) ||
      maxInputBytes > 67_108_864 || maxPoints > 1_000_000 || timeoutMs > 30_000) fail('INVALID_ARGUMENT')
    for (const dataset of datasets) {
      if (dataset.path.length > 512 || !relativeLas.test(dataset.path) || this.datasets.has(dataset.path) ||
        !digestPattern.test(dataset.sha256) || !dataset.source.trim() ||
        dataset.source.length > 512 || /[\x00-\x1f\x7f]/u.test(dataset.source)) fail('INVALID_ARGUMENT')
      this.datasets.set(dataset.path, { ...dataset })
    }
  }

  /** Checks the approved installation in the execution sandbox and reports startup failures to the loader. */
  async preflight(): Promise<void> {
    const { workspaceRoot: root, binarySha256, librarySha256 } = this.config
    this.driverSha256 = await withSandbox({
      root, worker, resources: [recipeWorker], inputs: [], inputBytes: 1, outputBytes: maxMetadataBytes,
      memoryBytes: maxMemoryBytes, stdoutBytes: 65536 }, AbortSignal.timeout(this.config.timeoutMs), async (job) => {
      const reply = await job.run({ binarySha256, librarySha256, probe: true })
      let result: unknown
      try { result = JSON.parse(reply.stdout) }
      catch (_error) { fail('BACKEND_UNAVAILABLE') }
      if (!result || typeof result !== 'object' || !('version' in result) || !('drivers' in result)
        || typeof result.version !== 'string' || typeof result.drivers !== 'string'
        || !result.version.split('\n').some((line: string) => line.trim() === `pdal ${version} (git-version: Release)`)) fail('BACKEND_UNAVAILABLE')
      const names = new Set(result.drivers.split('\n').map((line: string) => line.trim().split(/\s+/u)[0]))
      if (!pipeline.pipeline.every(stage => names.has(stage.type))) fail('BACKEND_UNAVAILABLE')
      return digest(result.drivers)
    })
  }

  /** Abort the active call and await process and scratch settlement. */
  async dispose(): Promise<void> {
    this.lifetime.abort()
    await this.pending?.catch(() => undefined)
  }

  /** @param args - closed recipe parameters. @param exec - native Session and cancellation.
   * @returns Verified statistics or a version 2 recipe summary, with the immutable receipt reference.
   * Sandbox failures requiring inspection also block later calls. */
  async execute(args: Args, exec: ToolRunContext) {
    if (this.recoveryRequired) fail('RECOVERY_REQUIRED')
    if (this.pending) fail('BUSY')
    const pending = this.statistics(args, exec)
    this.pending = pending
    try {
      return await pending
    } finally {
      delete this.pending
    }
  }

  private async statistics(args: Args, exec: ToolRunContext) {
    if (!admittedRequest(args)) fail('INVALID_ARGUMENT')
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
    const deadline = AbortSignal.timeout(this.config.timeoutMs)
    const signal = AbortSignal.any([deadline, exec.signal, this.lifetime.signal])
    try {
      const selected = await resolveRecipe(args, this.config.assetRegistryRoot)
      const operation = selected.identity.algorithm
      const statsOnly = operation === recipeId || operation === 'las_metadata'
      const file = statsOnly ? 'statistics.json' : operation === 'las_dtm' || operation === 'las_dsm' ? 'surface.tif' : 'result.las'
      const budget = statsOnly ? maxMetadataBytes : maxRecipeOutputBytes
      const recipeBytes = Object.values(selected.files).reduce((size, data) => size + data.length, 0)
      const { maxInputBytes, binarySha256, librarySha256 } = this.config
      return await withSandbox({
        root: workspace, worker, resources: [recipeWorker], memoryBytes: maxMemoryBytes,
        inputs: [{ path: dataset.path, name: 'approved.las', maxBytes: maxInputBytes, sha256: dataset.sha256 }],
        inputBytes: 2 * maxInputBytes + 4096 + recipeBytes, outputBytes: budget, stdoutBytes: maxMetadataBytes + 4096,
        destination: { path: 'runs/' + args.output, directory: true, files: [file, 'receipt.json'] },
      }, signal, async (job) => {
        const bytes = await readFile(join(job.input, 'approved.las'), { signal })
        const las = await inspectLas(bytes, this.config.maxPoints, signal)
        await job.prepare('source.las', las.snapshot)
        for (const [name, data] of Object.entries(selected.files)) await job.prepare(name, data)
        const reply = await job.run({ binarySha256, librarySha256, probe: false,
          fileBytes: budget, recipe: selected.job })
        let json: unknown
        try { json = JSON.parse(reply.stdout) }
        catch (_error) { fail('OUTPUT_QC_FAILED') }
        const parsed = workerResult.safeParse(json)
        if (!parsed.success) fail('OUTPUT_QC_FAILED')
        const result = parsed.data
        if (result.code === 'BACKEND_UNAVAILABLE' || result.code === 'BUDGET_EXCEEDED' || result.code === 'PROCESS_FAILED'
          || result.code === 'ASSET_SNAPSHOT_DRIFT' || result.code === 'INVALID_PARAMETERS'
          || result.code === 'CAPABILITY_NOT_APPROVED' || result.code === 'FORMAT_UNSUPPORTED') fail(result.code)
        if (!sameRecipe(selected.identity, result.recipe)) fail('ASSET_SNAPSHOT_DRIFT')
        if (!selected.legacy) {
          const statistics = statsOnly ? verifyStats(result.metadata, las) : undefined
          if (statsOnly) {
            await job.artifact(file, JSON.stringify({ ...las.reference, pointCount: las.count, statistics,
              ...(operation === 'las_metadata' && { format: las.format, scales: las.scales, offsets: las.offsets }) }) + '\n')
          } else {
            const artifactInfo = reply.outputs[file]
            if (Object.keys(reply.outputs).length !== 1 || !artifactInfo) fail('OUTPUT_QC_FAILED')
            const product = await readFile(join(job.output, file), { signal })
            const valid = file === 'result.las' ? product.length >= 227 && product.toString('ascii', 0, 4) === 'LASF'
              && product.readUInt32LE(107) > 0 && product.readUInt32LE(107) <= las.count
              : ['49492a00', '4d4d002a'].includes(product.subarray(0, 4).toString('hex'))
            if (!valid || digest(product) !== artifactInfo.sha256) fail('OUTPUT_QC_FAILED')
            await job.readback()
          }
          const artifact = await readFile(join(job.output, file), { signal })
          const outputRef = `runs/${args.output}/${file}`
          const summary = { schemaVersion: 2 as const, success: true, tool: toolName,
            ...selected.identity, callId: String(exec.callId), sessionId: String(session.id), output: outputRef,
            scientificValidation: 'UNVERIFIED', ...(statistics && { statistics }) }
          const receipt = JSON.stringify({ ...summary, plugin: 'gis-ext-pdal', pluginVersion: '0.1.0', input: dataset,
            parameters: selected.job.parameters, backend: { name: 'PDAL', version, binarySha256, librarySha256 },
            outputs: { [file]: { path: outputRef, bytes: artifact.length, sha256: digest(artifact) } },
            execution: { startedAt, verifiedAt: new Date().toISOString(), processExitConfirmed: true },
            qc: 'PASS' }) + '\n'
          await job.artifact('receipt.json', receipt)
          checkAccess()
          return { ...summary, receipt: `runs/${args.output}/receipt.json`, receiptSha256: digest(receipt) }
        }
        const statistics = verifyStats(result.metadata, las)
        const summary = {
          success: true, tool: toolName, recipeId,
          callId: String(exec.callId), sessionId: String(session.id), pointCount: las.count,
          ...las.reference, statistics, qc: 'PASS', scientificValidation: 'UNVERIFIED',
        } as const
        const report = { schemaVersion: 1, ...summary }
        const stats = JSON.stringify(report, null, 2) + '\n'
        const receipt = JSON.stringify({
          ...report, plugin: 'gis-ext-pdal', pluginVersion: '0.1.0', variant: 'local-fedora43',
          backend: {
            name: 'PDAL', version, binarySha256: this.config.binarySha256, librarySha256: this.config.librarySha256,
            driverSha256: this.driverSha256, schemaHash, stream: true, snapshotSha256: digest(las.snapshot),
          },
          input: { ...dataset, sizeBytes: bytes.length, pointFormat: las.format, scales: las.scales, offsets: las.offsets, axes: ['easting', 'northing', 'source Z'], verticalReference: 'UNKNOWN' },
          parametersHash: digest(JSON.stringify([args.recipeId, args.input, args.output])),
          limits: { inputBytes: this.config.maxInputBytes, points: this.config.maxPoints, wallMs: this.config.timeoutMs,
            memoryBytes: maxMemoryBytes, metadataBytes: maxMetadataBytes, concurrency: 1 },
          execution: { startedAt, verifiedAt: new Date().toISOString(), exitCode: 0, processExitConfirmed: true },
          verification: { method: 'las-integer-sum-pdal-decimal-v1', comparedAxes: ['X', 'Y', 'Z'], count: las.count },
          artifact: { path: 'statistics.json', sizeBytes: Buffer.byteLength(stats), sha256: digest(stats), mediaType: 'application/json' },
        }, null, 2) + '\n'
        await job.artifact('statistics.json', stats)
        await job.artifact('receipt.json', receipt)
        checkAccess()
        return { ...summary, receipt: `runs/${args.output}/receipt.json`, receiptSha256: digest(receipt) }
      })
    } catch (error) {
      if (SandboxError.requiresInspection(error)) this.recoveryRequired = true
      if (error instanceof SandboxError && error.code !== 'CANCELLED') throw error
      if (signal.aborted) fail(exec.signal.aborted || this.lifetime.signal.aborted ? 'CANCELLED' : 'TIMEOUT')
      throw error
    }
  }
}
