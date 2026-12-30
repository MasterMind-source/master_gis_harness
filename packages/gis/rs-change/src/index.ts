/** Measure signed NDVI differences for an authorized two-date pair. */
import { withComposite } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { SandboxError, pinnedPath, runStaged, publishArtifacts } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'
import schema from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-sandbox-policy'

import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { bindDecodedSource, rasterPath, rasterSource, type DecodedSources } from './decoded-source.ts'
import profile from './backend-profile.json' with { type: 'json' }
import { artifactReceipt, governance, outputSchema, pluginId, toolName as tool } from './v8.ts'

export const name = pluginId
export const inject = ['tools', 'sessions', 'sandboxPolicy']
const recipe = 'gdal_ndvi_delta_v1'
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
  BACKEND_FAILED: 'The isolated change worker failed.',
  PATH_DENIED: 'Use the approved before, after and mask set and a writable Session runs directory. Match the exact registered assets/, data/ or runs/ paths. A discovered copy or algebra output is not automatically approved.',
  INVALID_REQUEST: 'Use declared raster paths, signed thresholds within [-2, 2], and a new runs directory. Use registered assets/, data/ or runs/ GeoTIFFs and output runs/name without an extension.',
  DECLARATION_INVALID: 'Use a versioned NDVI pair declaration with both dates, asset hashes, and mask semantics.',
  INPUT_CHANGED: 'Restore the approved input revisions.',
  INVALID_RASTER: 'Use self-contained classic GeoTIFF inputs.',
  UNSUPPORTED_GRID: 'Use a declared north-up projected metre grid.',
  GRID_MISMATCH: 'Use identical input CRS, dimensions, affine transform and pixel registration.',
  BAND_INVALID: 'Use a single physical Float32 NDVI band with unit 1 and identity scaling per date.',
  MASK_SCHEMA_INVALID: 'Use one unscaled Byte mask band with NoData absent or 255.',
  MASK_VALUE_INVALID: 'Use comparison-mask values 0, 1 and 255.',
  NDVI_VALUE_INVALID: 'Use eligible NDVI observations within [-1, 1].',
  NO_VALID_PIXELS: 'Provide an approved mask and two inputs with at least one jointly valid pixel.',
  BUDGET_EXCEEDED: 'Use inputs within the configured byte and pixel limits.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The difference, classes or receipt failed local readback.',
  BUSY: 'Wait for the active change operation to finish.',
  TIMEOUT: 'The operation deadline expired before publication.',
  CANCELLED: 'The operation stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
class ChangeError extends Error {
  constructor(readonly code: keyof typeof errors, detail?: string) {
    super(code + ': ' + errors[code] + (detail ? ' ' + detail : ''))
  }
}
const fail = (code: keyof typeof errors): never => { throw new ChangeError(code) }

const safeRaster = /^(?:assets|data|runs)\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.[tT][iI][fF]{1,2}$/u
const safeDeclaration = /^(?:assets|data)\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.json$/u
const safeRun = /^runs\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u
const label = z.string().min(1).max(500).refine(value => value === value.trim() && !/\p{Cc}/u.test(value))
const requestSpec = z.strictObject({
  before: z.string().regex(safeRaster), after: z.string().regex(safeRaster), mask: z.string().regex(safeRaster),
  negative_threshold: z.number().min(-2).lt(0), positive_threshold: z.number().gt(0).max(2),
  output: z.string().regex(safeRun),
})
type Request = z.infer<typeof requestSpec>
const raster = z.strictObject({ path: z.string().regex(safeRaster), sha256: z.string().regex(digest) })
const pairSpec = z.strictObject({
  before: raster, after: raster, mask: raster,
  declaration: z.strictObject({ path: z.string().regex(safeDeclaration), sha256: z.string().regex(digest) }),
}).refine(pair => new Set([pair.before.path, pair.after.path, pair.mask.path]).size === 3)
const configSpec = z.strictObject({
  workspaceRoot: z.string().refine(canonical),
  memoryTierGiB: z.union([z.literal(1), z.literal(2), z.literal(4)]).nullish(),
  stagingBytes: z.int().positive().nullish(),
  pairs: z.array(pairSpec).min(1).max(32),
}).refine(config => new Set(config.pairs.map(pair => JSON.stringify([pair.before.path, pair.after.path,
  pair.mask.path]))).size === config.pairs.length)

/** Each approved pair binds both epochs, the shared mask and its versioned declaration. */
export type Config = z.infer<typeof configSpec>
const fileConfig = schema.object({ path: schema.string().required(), sha256: schema.string().required() }).required()
export const Config = schema.object({
  workspaceRoot: schema.string().required(),
  memoryTierGiB: schema.union([schema.const(1), schema.const(2), schema.const(4)]),
  stagingBytes: schema.number().step(1).min(1),
  pairs: schema.array(schema.object({ before: fileConfig, after: fileConfig, mask: fileConfig, declaration: fileConfig })).required(),
})
const epochSpec = z.strictObject({
  raster_ref: z.string().regex(safeRaster), raster_sha256: z.string().regex(digest),
  acquired: z.iso.date(), source: label, license: label,
})
const declarationSpec = z.strictObject({
  schema_id: z.literal('gis-harness/two-date-ndvi-input@1.0'),
  quantity: z.literal('NDVI'), unit: z.literal('1'), encoding: z.literal('PHYSICAL_VALUES'),
  sensor: label, product: label, ndvi_method: label, alignmentStatus: z.literal('UNVERIFIED'),
  before: epochSpec, after: epochSpec,
  mask: z.strictObject({
    raster_ref: z.string().regex(safeRaster), raster_sha256: z.string().regex(digest),
    encoding: z.literal('1_INCLUDE_0_EXCLUDE_255_UNKNOWN'), source: label, license: label,
  }),
}).refine(value => value.before.acquired < value.after.acquired)
const workerErrors = ['BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'INVALID_RASTER', 'UNSUPPORTED_GRID',
  'GRID_MISMATCH', 'BAND_INVALID', 'MASK_SCHEMA_INVALID', 'MASK_VALUE_INVALID', 'NDVI_VALUE_INVALID',
  'NO_VALID_PIXELS', 'BUDGET_EXCEEDED', 'OUTPUT_QC_FAILED'] as const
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
    counts: z.strictObject({ negative: count, between: count, positive: count,
      valid: count, maskExcluded: count, maskUnknown: count, invalidInput: count }),
    minimum: finite.min(-2).max(2), maximum: finite.min(-2).max(2),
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
      outputBytes: 2 * limits.maxRasterOutputBytes, worker: join(app, 'backend.py'), root: join(stage, 'input'),
      output: join(stage, 'output'), probe, stdoutBytes: 8192 }, signal)
    const value: unknown = JSON.parse(stdout)
    const validated = workerReply.safeParse(value)
    if (!validated.success) return fail('OUTPUT_QC_FAILED')
    if (validated.data.status === 'error') return fail(validated.data.code)
    return validated.data
  }

  private async stage() {
    const stage = await mkdtemp(join(tmpdir(), 'gis-rs-change-'))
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
    await rm(path, { recursive: true, force: true }).catch(() => { this.ctx.logger.warn('Could not clear private change staging') })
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

  async execute(request: Request, exec: ToolRunContext, backend: { build: string }, decodedSources: DecodedSources) {
    if (this.uncertain) return fail('OUTCOME_UNKNOWN')
    if (this.pending) return fail('BUSY')
    const call = this.inspect(request, exec, backend, decodedSources)
    this.pending = call
    try { return await call } finally { delete this.pending }
  }

  private async inspect(request: Request, exec: ToolRunContext, backend: { build: string }, decodedSources: DecodedSources) {
    const root = this.config.workspaceRoot
    const session = exec.agent?.session
    if (!session || exec.agent.id !== session.id || session.header.cwd !== root) return fail('PATH_DENIED')
    const authorize = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== root || policy.mode === 'read-only') fail('PATH_DENIED')
    }
    authorize()
    const pair = this.config.pairs.find(item => item.before.path === request.before && item.after.path === request.after
      && item.mask.path === request.mask)
    if (!pair) return fail('PATH_DENIED')
    for (const file of [pair.before, pair.after, pair.mask]) bindDecodedSource(file, decodedSources)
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
      const declarationPath = join(inputDir, 'pair.json')
      const declared = await snapshot(root, pair.declaration, limits.maxDeclarationBytes, declarationPath, signal)
      const declaration = await this.declaration(declarationPath, signal)
      const roles = ['before', 'after', 'mask'] as const
      if (roles.some(role => declaration[role].raster_ref !== pair[role].path ||
        declaration[role].raster_sha256 !== pair[role].sha256)) return fail('DECLARATION_INVALID')
      const inputs = []
      for (const role of roles) {
        const source = await snapshot(root, pair[role], limits.maxRasterBytes, join(inputDir, role + '.tif'), signal)
        inputs.push({ ...source, role })
      }
      await writeFile(join(inputDir, 'request.json'),
        jsonBytes({ negative_threshold: request.negative_threshold, positive_threshold: request.positive_threshold }),
        { flag: 'wx', mode: 0o400, signal })
      const result = await this.worker(stage, signal)
      if (result.status !== 'ok') return fail('OUTPUT_QC_FAILED')
      const { valid, negative, between, positive, maskExcluded, maskUnknown, invalidInput } = result.counts
      const pixels = result.dimensions[0] * result.dimensions[1]
      const pixelAreaM2 = result.geotransform[1] * -result.geotransform[5]
      if (!valid || negative + between + positive !== valid || valid + maskExcluded + maskUnknown + invalidInput !== pixels
        || pixels !== result.pixelCount || result.minimum > result.maximum
        || !(pixelAreaM2 > 0) || !Number.isFinite(pixels * pixelAreaM2)) return fail('OUTPUT_QC_FAILED')
      const directory = join(stage, 'output')
      const names = ['change-class.tif', 'delta.tif'] as const
      const actual = (await readdir(directory)).sort()
      if (actual.length !== names.length || names.some((name, index) => actual[index] !== name)) return fail('OUTPUT_QC_FAILED')
      const outputs = {
        'change-class.tif': await this.tiffBytes(directory, names[0], signal),
        'delta.tif': await this.tiffBytes(directory, names[1], signal),
      }
      const { status: _status, ...gridAndCounts } = result
      const summary = {
        schema_id: 'gis-harness/ndvi-change-result@1.0', status: 'SUCCEEDED', recipe_id: recipe,
        ...(decodedSources.length > 0 && { decodedSources }),
        call_id: String(exec.callId), session_id: String(session.id),
        beforeDate: declaration.before.acquired, afterDate: declaration.after.acquired,
        deltaOperation: 'after-before', unit: '1',
        thresholds: { negative: request.negative_threshold, positive: request.positive_threshold,
          boundary: 'negative < lower; between lower inclusive and upper exclusive; positive >= upper' },
        axisOrder: 'easting,northing', coordinateUnit: 'metre', ...gridAndCounts, pixelAreaM2,
        mappedAreaM2: { negative: negative * pixelAreaM2, between: between * pixelAreaM2, positive: positive * pixelAreaM2 },
        deltaRaster: request.output + '/delta.tif', classRaster: request.output + '/change-class.tif',
        receiptRef: request.output + '/receipt.json', deltaNoData: 'NaN',
        classCodes: { excludedOrInvalid: 0, negative: 1, between: 2, positive: 3, unknown: 255 },
        alignmentStatus: 'UNVERIFIED', pixelQualityEvidence: 'DECLARED_ONLY', scienceStatus: 'EXPLORATORY_ONLY',
      } as const
      const evidence = artifactReceipt(summary, summary.deltaRaster, outputs['delta.tif'],
        [['validPixels', valid, 'pixels', 'Finite NDVI differences', 'counts.valid'],
          ['minimumDelta', result.minimum, '1', 'Smallest stored NDVI difference', 'minimum'],
          ['maximumDelta', result.maximum, '1', 'Largest stored NDVI difference', 'maximum']])
      const value = { ...summary, ...evidence }
      const report = jsonBytes(value)
      const sources = [...inputs, { ...declared, role: 'declaration' }]
      const receipt = jsonBytes({
        ...value, schema_id: 'gis-harness/ndvi-change-receipt@1.0', plugin: name, plugin_version: '0.1.0', tool,
        parameters: request, declaration,
        inputs: sources.map(({ ref, sha256, bytes, role }) => ({ ref, sha256, bytes, role })),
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
      if (signal.aborted) throw new ChangeError('OUTPUT_COMMITTED', summary.receiptRef)
      return value
    } catch (error) {
      if (SandboxError.requiresInspection(error)) {
        this.uncertain = true
        throw error
      }
      if (error instanceof SandboxError && (error.code !== 'CANCELLED' || !signal.aborted)) throw error
      if (error instanceof ChangeError) throw error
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

/** Probe the local backend before registering the tool. Disposal awaits pending worker exit. */
export async function apply(ctx: Context, config: Config) {

  const verified = configSpec.safeParse(config)
  if (!verified.success) return fail('INVALID_REQUEST')
  const runner = new Runner(ctx, verified.data)
  const backend = await runner.preflight()
  const native = defineTool({
    name: tool,
    description: 'For two-band red/NIR use only composite, with a .tif output. For single-band physical NDVI, subtract before from after for an approved pair of same-grid NDVI rasters. Applies the declared mask and two signed thresholds.'
      + ' Use exact registered paths under assets/, data/ or runs/. Discovery does not authorize copies. Only the single-band output runs/name is a new directory without an extension.'
      + ' For a custom algorithm, call gis_extension_run_operator with capability_tag "rs.change" or choose an approved extension_id for that tag.'
      + ' Forward snapshot_id when pinned, map artifact paths to inputs by alias, and pass the operator parameters in params.',
    parameters: {
      before: { ...rasterSource, description: 'Approved earlier NDVI GeoTIFF path or decode receipt.' },
      after: { ...rasterSource, description: 'Approved later NDVI GeoTIFF path or decode receipt.' },
      mask: { ...rasterSource, description: 'Approved 0, 1 and 255 comparison mask path or decode receipt.' },
      negative_threshold: { type: 'number', required: true, description: 'Differences strictly below this negative threshold use class 1' },
      positive_threshold: { type: 'number', required: true, description: 'Differences at or above this positive threshold use class 3' },
      output: { type: 'string', required: true, description: 'A new runs/name in the Session workspace' },
    },
    output: { schema: outputSchema,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute(args, exec) {
      const decodedSources: DecodedSources = []
      const request = requestSpec.safeParse({
        ...args,
        before: rasterPath(args.before, decodedSources),
        after: rasterPath(args.after, decodedSources),
        mask: rasterPath(args.mask, decodedSources),
      })
      if (!request.success) return fail('INVALID_REQUEST')
      return runner.execute(request.data, exec, backend, decodedSources)
    },
  })
  const { additionalProperties: _open, ...schema } = native.output.schema
  const registration = withComposite(ctx, { ...native, output: { ...native.output, schema } }, import.meta.url,
    'For NDVI transitions use composite.inputs in order [earlier red/NIR .tif, later red/NIR .tif, inclusion mask .tif, pinned band declaration .json]. Use registered paths including data/. Set composite.output to a new runs/name.tif file and composite.options to {threshold: number} in [-1,1] for low/high NDVI. Omit all top-level raster fields.', {
      recipeSchema: z.strictObject({
        inputs: z.array(z.string()).length(4),
        output: z.string().regex(/^runs\/.+\.tif$/u),
        options: z.strictObject({ threshold: z.number().min(-1).max(1) }),
      }),
      workspaceRoot: config.workspaceRoot, maxFileBytes: limits.maxRasterBytes, maxCells: limits.maxPixels,
      maxOutputBytes: limits.maxRasterOutputBytes, timeoutMs: limits.timeoutMs,
      outputRoot: 'runs',
      authorize: (exec, inputs) => {
        const pair = verified.data.pairs.find(p => p.before.path === inputs[0] && p.after.path === inputs[1]
          && p.mask.path === inputs[2] && p.declaration.path === inputs[3])
        if (pair && exec.agent && ctx.sessions.get(exec.agent.id) === exec.agent.session) {
          return [pair.before.sha256, pair.after.sha256, pair.mask.sha256, pair.declaration.sha256]
        }
      },
    })
  ctx.effect(() => {
    const unregister = ctx.tools.register(registration)
    return async () => { unregister(); await runner.dispose() }
  })
}
