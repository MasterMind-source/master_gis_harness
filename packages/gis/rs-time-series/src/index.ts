/** Summarize an authorized NDVI series on its native grid. */
import { SandboxError, pinnedPath, runStaged, publishArtifacts } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'
import schema from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-sandbox-policy'

import { defineTool, validateArgs, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { bindDecodedSource, rasterPath, rasterSource, type DecodedSources, type RasterSource } from './decoded-source.ts'
import profile from './backend-profile.json' with { type: 'json' }
import { artifactReceipt, governance, outputSchema, pluginId, toolName as tool } from './v8.ts'

export const name = pluginId
export const inject = ['tools', 'sessions', 'sandboxPolicy']
const recipe = 'gdal_ndvi_series_ols_v1'
const app = dirname(fileURLToPath(import.meta.url))
const limits = profile.limits
const digest = /^[a-f0-9]{64}$/u
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const jsonBytes = (value: object) => Buffer.from(JSON.stringify(value, null, 2) + '\n')
const canonical = (path: string) => isAbsolute(path) && path === resolve(path) && path !== '/'
const real = (path: string) => realpath(path).catch(() => undefined)
const sameIdentity = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameInput = (a: BigIntStats, b: BigIntStats) => sameIdentity(a, b)
  && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

const errors = {
  BACKEND_UNAVAILABLE: 'Provide the pinned Fedora GDAL, NumPy, PROJ and CPython runtime.',
  BACKEND_FAILED: 'The isolated time series worker failed.',
  PATH_DENIED: 'Use an approved series declaration and a writable Session runs directory.',
  INVALID_REQUEST: 'Provide an approved series reference, an observation minimum of 3 to 8 and a new runs directory.',
  DECLARATION_INVALID: 'Use a versioned NDVI series declaration with unique UTC times, source history and approved asset hashes.',
  INPUT_CHANGED: 'Restore the approved input revisions.',
  INVALID_RASTER: 'Use self-contained classic GeoTIFF inputs.',
  UNSUPPORTED_GRID: 'Use a north-up projected metre grid.',
  GRID_MISMATCH: 'Use identical dimensions, CRS, affine transform and pixel registration for all assets.',
  BAND_INVALID: 'Use a single physical Float32 NDVI band with unit 1 and identity scaling per date.',
  MASK_SCHEMA_INVALID: 'Use one unscaled Byte mask band with NoData absent or 255.',
  MASK_VALUE_INVALID: 'Use mask values 0, 1 and 255.',
  NDVI_VALUE_INVALID: 'Use eligible NDVI values within [-1, 1].',
  BUDGET_EXCEEDED: 'Use rasters within the configured byte and pixel limits.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The result rasters or receipt failed local readback.',
  BUSY: 'Wait for the active time series operation to finish.',
  TIMEOUT: 'The operation deadline expired before publication.',
  CANCELLED: 'The operation stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
class SeriesError extends Error {
  constructor(readonly code: keyof typeof errors, detail?: string) {
    super(code + ': ' + errors[code] + (detail ? ' ' + detail : ''))
  }
}
const fail = (code: keyof typeof errors): never => { throw new SeriesError(code) }

const safeRaster = /^(?:assets|runs)\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.[tT][iI][fF](?:[fF])?$/u
const safeDeclaration = /^assets\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.json$/u
const safeRun = /^runs\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u
const label = z.string().min(1).max(500).refine(value => value === value.trim() && !/\p{Cc}/u.test(value))
const observationMinimum = z.number().int().min(3).max(8)
const requestSpec = z.strictObject({
  series_ref: z.string().regex(safeDeclaration),
  min_observations: observationMinimum,
  output: z.string().regex(safeRun),
})
type Request = z.infer<typeof requestSpec>
const raster = z.strictObject({ path: z.string().regex(safeRaster), sha256: z.string().regex(digest) })
const approvedSpec = z.strictObject({
  declaration: z.strictObject({ path: z.string().regex(safeDeclaration), sha256: z.string().regex(digest) }),
  rasters: z.array(raster).min(6).max(16),
}).refine(series => new Set(series.rasters.map(file => file.path)).size === series.rasters.length)
const configSpec = z.strictObject({
  workspaceRoot: z.string().refine(canonical),
  memoryTierGiB: z.union([z.literal(1), z.literal(2), z.literal(4)]).nullish(),
  stagingBytes: z.int().positive().nullish(),
  series: z.array(approvedSpec).min(1).max(16),
}).refine(config => new Set(config.series.map(series => series.declaration.path)).size === config.series.length)

/** Each authorization binds a manifest and its exact per-epoch rasters in one Session workspace. */
export type Config = z.infer<typeof configSpec>
const fileConfig = schema.object({ path: schema.string().required(), sha256: schema.string().required() }).required()
export const Config = schema.object({
  workspaceRoot: schema.string().required(),
  memoryTierGiB: schema.union([schema.const(1), schema.const(2), schema.const(4)]),
  stagingBytes: schema.number().step(1).min(1),
  series: schema.array(schema.object({ declaration: fileConfig, rasters: schema.array(fileConfig).required() })).required(),
})
const epochRaster = z.union([
  raster, z.custom<RasterSource>(source => validateArgs({ source: rasterSource }, { source }).length === 0),
])
const declarationSpec = z.strictObject({
  schema_id: z.literal('gis-harness/ndvi-series-input@1.0'),
  quantity: z.literal('NDVI'), unit: z.literal('1'), encoding: z.literal('PHYSICAL_VALUES'),
  mask_encoding: z.literal('1_INCLUDE_0_EXCLUDE_255_UNKNOWN'),
  ndvi_method: label, alignmentStatus: z.literal('UNVERIFIED'),
  epochs: z.array(z.strictObject({
    acquired: z.iso.datetime({ precision: 0 }),
    source: label, license: label, mask_source: label, ndvi: epochRaster, mask: epochRaster,
  })).min(3).max(8),
}).refine(value => new Set(value.epochs.map(epoch => epoch.acquired)).size === value.epochs.length)

const workerErrors = ['BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'INVALID_RASTER', 'UNSUPPORTED_GRID',
  'GRID_MISMATCH', 'BAND_INVALID', 'MASK_SCHEMA_INVALID', 'MASK_VALUE_INVALID', 'NDVI_VALUE_INVALID', 'DECLARATION_INVALID',
  'BUDGET_EXCEEDED', 'OUTPUT_QC_FAILED'] as const
const count = z.number().int().min(0).max(limits.maxPixels)
const dimension = z.number().int().min(1).max(limits.maxDimension)
const finite = z.number()
const workerReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), build: z.literal('GDAL 3.11.5 / PROJ 9.6.2 / NumPy 2.3.5') }),
  z.strictObject({ status: z.literal('error'), code: z.enum(workerErrors) }),
  z.strictObject({ status: z.literal('ok'),
    dimensions: z.tuple([dimension, dimension]), pixelCount: count,
    geotransform: z.tuple([finite, finite.positive(), z.literal(0), finite, z.literal(0), finite.negative()]),
    crsWkt: z.string().min(1).max(2048), pixelRegistration: z.enum(['Area', 'Point']),
    observationHistogram: z.array(count).min(4).max(9),
    dateCounts: z.array(z.strictObject({
      valid: count, maskExcluded: count, maskUnknown: count, invalidInput: count,
    })).min(3).max(8),
    fitPixels: count, insufficientPixels: count,
    slopeRange: z.tuple([finite, finite]).nullable(),
  }),
])

async function stat(path: string) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function snapshot(root: string, approved: { path: string; sha256: string }, budget: number, destination: string,
  signal: AbortSignal) {
  signal.throwIfAborted()
  const path = join(root, approved.path)
  const entry = await stat(path)
  if (!entry?.isFile() || entry.nlink !== 1n || await real(path) !== path) return fail('PATH_DENIED')
  if (entry.size < 1n || entry.size > budget) return fail('BUDGET_EXCEEDED')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => fail('PATH_DENIED'))
  try {
    if (await pinnedPath(file, path) !== path || !sameInput(entry, await file.stat({ bigint: true }))) {
      return fail('INPUT_CHANGED')
    }
    const output = await open(destination, 'wx', 0o400)
    try {
      const hash = createHash('sha256')
      const expected = Number(entry.size)
      const buffer = Buffer.alloc(Math.min(1024 * 1024, expected + 1))
      let total = 0
      while (total <= expected) {
        signal.throwIfAborted()
        const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, expected + 1 - total), total)
        if (!bytesRead) break
        if (total + bytesRead > expected) return fail('INPUT_CHANGED')
        hash.update(buffer.subarray(0, bytesRead))
        for (let cursor = 0; cursor < bytesRead;) {
          signal.throwIfAborted()
          const { bytesWritten } = await output.write(buffer, cursor, bytesRead - cursor, total + cursor)
          if (!bytesWritten) return fail('OUTPUT_QC_FAILED')
          cursor += bytesWritten
        }
        total += bytesRead
      }
      if (total !== expected || hash.digest('hex') !== approved.sha256 ||
          !sameInput(entry, await file.stat({ bigint: true }))) return fail('INPUT_CHANGED')
      return { path, entry, ref: approved.path, sha256: approved.sha256, bytes: expected }
    } finally { await output.close() }
  } finally { await file.close() }
}

class Runner {
  private readonly lifetime = new AbortController()
  private pending?: Promise<unknown>
  private uncertain = false

  constructor(private readonly ctx: Context, private readonly config: Config) {}

  private async worker(stage: string, signal: AbortSignal, probe = false) {
    const { memoryTierGiB, stagingBytes } = this.config
    const stdout = await runStaged({
      ...(memoryTierGiB != null && { memoryTierGiB }),
      ...(stagingBytes != null && { stagingBytes }), governance, memoryBytes: limits.addressSpaceBytes,
      outputBytes: 3 * limits.maxRasterOutputBytes, worker: join(app, 'backend.py'), root: join(stage, 'input'),
      output: join(stage, 'output'), probe, stdoutBytes: 8192 }, signal)
    const value: unknown = JSON.parse(stdout)
    const validated = workerReply.safeParse(value)
    if (!validated.success) return fail('OUTPUT_QC_FAILED')
    if (validated.data.status === 'error') return fail(validated.data.code)
    return validated.data
  }

  private async stage() {
    const stage = await mkdtemp(join(tmpdir(), 'gis-rs-time-series-'))
    try {
      await mkdir(join(stage, 'input'), { mode: 0o700 })
      await mkdir(join(stage, 'output'), { mode: 0o700 })
      return stage
    } catch (error) {
      await this.remove(stage)
      throw error
    }
  }

  private async remove(path: string) {
    await rm(path, { recursive: true, force: true }).catch(() => { this.ctx.logger.warn('Could not clear private time series staging') })
  }

  async preflight() {
    if (await real(this.config.workspaceRoot) !== this.config.workspaceRoot
      || !(await stat(this.config.workspaceRoot))?.isDirectory()) return fail('PATH_DENIED')

    const stage = await this.stage()
    try {
      const reply = await this.worker(stage, AbortSignal.timeout(limits.timeoutMs), true)
      if (reply.status !== 'ready') return fail('BACKEND_UNAVAILABLE')
      return reply
    } finally {
      if (!this.uncertain) await this.remove(stage)
    }
  }

  async dispose() {
    this.lifetime.abort()
    await this.pending?.catch(() => undefined)
  }

  async execute(request: Request, exec: ToolRunContext, backend: { build: string }) {
    if (this.uncertain) return fail('OUTCOME_UNKNOWN')
    if (this.pending) return fail('BUSY')
    const call = this.summarize(request, exec, backend)
    this.pending = call
    try { return await call } finally { delete this.pending }
  }

  private async summarize(request: Request, exec: ToolRunContext, backend: { build: string }) {
    const root = this.config.workspaceRoot
    const session = exec.agent?.session
    if (!session || exec.agent.id !== session.id || session.header.cwd !== root) return fail('PATH_DENIED')
    const authorize = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== root || policy.mode === 'read-only') fail('PATH_DENIED')
    }
    authorize()
    const series = this.config.series.find(item => item.declaration.path === request.series_ref)
    if (!series) return fail('PATH_DENIED')
    const output = request.output.slice('runs/'.length)
    const parent = join(root, 'runs')
    const approved = await stat(parent)
    if (!approved?.isDirectory() || await real(parent) !== parent) return fail('PATH_DENIED')
    if (await stat(join(parent, output))) return fail('OUTPUT_CONFLICT')
    const timeout = AbortSignal.timeout(limits.timeoutMs)
    const signal = AbortSignal.any([exec.signal, this.lifetime.signal, timeout])
    const stage = await this.stage()
    try {
      const started = new Date().toISOString()
      const inputDir = join(stage, 'input')
      const declarationPath = join(inputDir, 'series.json')
      const declared = await snapshot(root, series.declaration, limits.maxDeclarationBytes, declarationPath, signal)
      const declaration = await this.declaration(declarationPath, signal)
      const epochs = declaration.epochs.toSorted((left, right) => Date.parse(left.acquired) - Date.parse(right.acquired))
      const dates = epochs.map(epoch => Date.parse(epoch.acquired))
      const timestamps = epochs.map(epoch => epoch.acquired)
      if (dates.some((date, index) => !Number.isFinite(date) || (date <= (dates[index - 1] ?? -Infinity)))) {
        return fail('DECLARATION_INVALID')
      }
      if (request.min_observations > epochs.length) return fail('INVALID_REQUEST')
      const allowed = new Map(series.rasters.map(file => [file.path, file.sha256]))
      if (allowed.size !== epochs.length * 2) return fail('DECLARATION_INVALID')
      const decodedSources: DecodedSources = []
      const used = new Set<string>()
      const inputs = []
      for (const [index, epoch] of epochs.entries()) {
        for (const role of ['ndvi', 'mask'] as const) {
          const source = epoch[role]
          const legacy = typeof source === 'object' && !('artifact_kind' in source) && !('value' in source)
          const path = legacy ? source.path : rasterPath(source, decodedSources)
          const sha256 = allowed.get(path)
          if (!sha256 || used.has(path) || (legacy && source.sha256 !== sha256)) return fail('DECLARATION_INVALID')
          used.add(path)
          bindDecodedSource({ path, sha256 }, decodedSources)
          const src = await snapshot(root, { path, sha256 }, limits.maxRasterBytes, join(inputDir, String(index) + '-' + role + '.tif'), signal)
          inputs.push({ ...src, role, acquired: epoch.acquired })
        }
      }
      const secondsPerYear = 31_556_952
      const elapsedSeconds = dates.map(date => (date - (dates[0] ?? fail('OUTPUT_QC_FAILED'))) / 1000)
      await writeFile(join(inputDir, 'request.json'), jsonBytes({ elapsedSeconds, secondsPerYear, minObservations: request.min_observations }),
        { flag: 'wx', mode: 0o400, signal })
      const result = await this.worker(stage, signal)
      if (result.status !== 'ok') return fail('OUTPUT_QC_FAILED')
      const { observationHistogram, dateCounts, fitPixels, insufficientPixels, slopeRange } = result
      const pixels = result.dimensions[0] * result.dimensions[1]
      const tally = (values: number[]) => values.reduce((total, value) => total + value, 0)
      if (pixels !== result.pixelCount || dateCounts.length !== epochs.length
        || observationHistogram.length !== epochs.length + 1 || tally(observationHistogram) !== pixels
        || tally(observationHistogram.slice(request.min_observations)) !== fitPixels || fitPixels + insufficientPixels !== pixels
        || dateCounts.some(date => tally(Object.values(date)) !== pixels)
        || tally(dateCounts.map(date => date.valid)) !== tally(observationHistogram.map((n, index) => n * index))
        || Boolean(slopeRange) !== (fitPixels > 0) || (slopeRange && slopeRange[0] > slopeRange[1])) return fail('OUTPUT_QC_FAILED')
      const directory = join(stage, 'output')
      const names = ['count.tif', 'median.tif', 'slope.tif'] as const
      const actual = (await readdir(directory)).sort()
      if (actual.length !== names.length || names.some((name, index) => actual[index] !== name)) return fail('OUTPUT_QC_FAILED')
      const outputs = {
        'count.tif': await this.tiffBytes(directory, 'count.tif', signal),
        'median.tif': await this.tiffBytes(directory, 'median.tif', signal),
        'slope.tif': await this.tiffBytes(directory, 'slope.tif', signal),
      }
      const { status: _status, dateCounts: _dateCounts, ...gridAndCounts } = result
      const summary = {
        schema_id: 'gis-harness/ndvi-series-result@1.0', status: 'SUCCEEDED', recipe_id: recipe,
        ...(decodedSources.length > 0 && { decodedSources }),
        call_id: String(exec.callId), session_id: String(session.id),
        timestamps, minObservations: request.min_observations, secondsPerYear,
        ndviUnit: '1', slopeUnit: '1/year', slopeMethod: 'OLS_WITH_INTERCEPT_ON_ELAPSED_UTC',
        axisOrder: 'easting,northing', coordinateUnit: 'metre', ...gridAndCounts,
        dateCounts: dateCounts.map((counts, index) => ({ acquired: (timestamps[index] ?? fail('OUTPUT_QC_FAILED')), ...counts })),
        countRaster: request.output + '/count.tif', medianRaster: request.output + '/median.tif',
        slopeRaster: request.output + '/slope.tif', receiptRef: request.output + '/receipt.json', fittedNoData: 'NaN',
        alignmentStatus: 'UNVERIFIED', pixelQualityEvidence: 'DECLARED_ONLY', scienceStatus: 'EXPLORATORY_ONLY',
      } as const
      const evidence = artifactReceipt(summary, summary.slopeRaster, outputs['slope.tif'],
        [['fitPixels', fitPixels, 'pixels', 'Finite annual NDVI slopes', 'fitPixels'],
          ['insufficientPixels', insufficientPixels, 'pixels', 'Missing annual NDVI slopes', 'insufficientPixels']])
      const value = { ...summary, ...evidence }
      const report = jsonBytes(value)
      const sources = [...inputs, { ...declared, role: 'declaration', acquired: null }]
      const receipt = jsonBytes({
        ...value, schema_id: 'gis-harness/ndvi-series-receipt@1.0', plugin: name, plugin_version: '0.1.0', tool,
        parameters: request, declaration,
        inputs: sources.map(({ ref, sha256, bytes, role, acquired }) => ({ ref, sha256, bytes, role, acquired })),
        backend: { ...backend, variant: profile.variant, proj_database_sha256: profile.projDatabaseSha256 },
        execution: { state: 'completed', exitCode: 0, started_at: started, verified_at: new Date().toISOString(), limits, threads: 1 },
        qc: { structural: 'PASS', gdalReadback: 'PASS', counts: 'PASS', science: 'UNVERIFIED' },
        outputs: Object.fromEntries(Object.entries({ ...outputs, 'summary.json': report })
          .map(([name, bytes]) => [name, { sha256: sha(bytes), bytes: bytes.length }])),
      })
      await this.publish(parent, approved, output, { ...outputs, 'summary.json': report, 'receipt.json': receipt },
        signal, async () => {
          authorize()
          for (const source of sources) {
            const current = await stat(source.path)
            if (!current || !sameInput(current, source.entry) || await real(source.path) !== source.path) fail('INPUT_CHANGED')
          }
        })
      if (signal.aborted) throw new SeriesError('OUTPUT_COMMITTED', summary.receiptRef)
      return value
    } catch (error) {
      if (SandboxError.requiresInspection(error)) {
        this.uncertain = true
        throw error
      }
      if (error instanceof SandboxError && (error.code !== 'CANCELLED' || !signal.aborted)) throw error
      if (error instanceof SeriesError || (error instanceof Error && 'code' in error
        && ['INVALID_ARTIFACT_KIND', 'INVALID_DECODED_ARTIFACT', 'INPUT_CHANGED'].includes(String(error.code)))) throw error
      if (signal.aborted) return fail(timeout.aborted && !exec.signal.aborted && !this.lifetime.signal.aborted ? 'TIMEOUT' : 'CANCELLED')
      return fail('OUTPUT_QC_FAILED')
    } finally {
      if (!this.uncertain) await this.remove(stage)
    }
  }

  private async tiffBytes(directory: string, name: string, signal: AbortSignal) {
    const path = join(directory, name)
    const entry = await stat(path)
    if (!entry?.isFile() || entry.nlink !== 1n || entry.size < 4n || entry.size > limits.maxRasterOutputBytes) return fail('OUTPUT_QC_FAILED')
    const bytes = await readFile(path, { signal })
    const magic = bytes.subarray(0, 4).toString('hex')
    if (bytes.length !== Number(entry.size) || (magic !== '49492a00' && magic !== '4d4d002a')) return fail('OUTPUT_QC_FAILED')
    return bytes
  }

  private async declaration(path: string, signal: AbortSignal) {
    const text = await readFile(path, { encoding: 'utf8', signal })
    let value: unknown
    try { value = JSON.parse(text) } catch { return fail('DECLARATION_INVALID') }
    const parsed = declarationSpec.safeParse(value)
    if (!parsed.success) return fail('DECLARATION_INVALID')
    return parsed.data
  }

  private async publish(parent: string, approved: BigIntStats, output: string,
    products: Record<string, Buffer>, signal: AbortSignal, verify: () => Promise<void>) {
    await publishArtifacts(parent, output, products, signal, verify, approved)
  }
}

/** Probe the pinned local backend before registration. Disposal awaits pending worker exit. */
export async function apply(ctx: Context, config: Config) {

  const verified = configSpec.safeParse(config)
  if (!verified.success) return fail('INVALID_REQUEST')
  const runner = new Runner(ctx, verified.data)
  const backend = await runner.preflight()
  const registration = defineTool({
    name: tool,
    description: 'Compute per-pixel valid count, median NDVI and linear NDVI slope per year for an approved series of 3 to 8 same-grid dates. Uses the declared quality masks and UTC acquisition times.'
      + ' For a custom algorithm, call gis_extension_run_operator with capability_tag "rs.time_series" or choose an approved extension_id for that tag.'
      + ' Forward snapshot_id when pinned, map artifact paths to inputs by alias, and pass the operator parameters in params.',
    parameters: {
      series_ref: { type: 'string', required: true, description: 'Approved NDVI series JSON path under assets' },
      min_observations: { type: 'integer', required: true, description: 'Minimum valid observations for median and slope, from 3 through the number of dates' },
      output: { type: 'string', required: true, description: 'A new runs/name in the Session workspace' },
    },
    output: { schema: outputSchema,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute(args, exec) {
      const request = requestSpec.safeParse(args)
      if (!request.success) return fail('INVALID_REQUEST')
      return runner.execute(request.data, exec, backend)
    },
  })
  ctx.effect(() => {
    const unregister = ctx.tools.register(registration)
    return async () => { unregister(); await runner.dispose() }
  })
}
