/** Compute a fixed spectral index from declared, authorized reflectance. */
import type { Context } from '@deepseek-ai/cordis'
import schema from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { withSandbox, SandboxError, type Sandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { bindDecodedSource, rasterPath, rasterSource, type DecodedSources } from './decoded-source.ts'
import profile from './backend-profile.json' with { type: 'json' }
import { artifactReceipt, governance, outputSchema, pluginId, toolName as tool } from './v8.ts'

export const name = pluginId
export const inject = ['tools', 'sessions', 'sandboxPolicy']
const app = dirname(fileURLToPath(import.meta.url))
const limits = profile.limits
const digest = /^[a-f0-9]{64}$/u
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const jsonBytes = (value: object) => Buffer.from(JSON.stringify(value, null, 2) + '\n')
const canonical = (path: string) => isAbsolute(path) && path === resolve(path) && path !== '/'
const errors = {
  BACKEND_UNAVAILABLE: 'Provide the pinned Fedora GDAL, NumPy, PROJ and CPython runtime.',
  BACKEND_FAILED: 'The isolated spectral index worker failed.',
  PATH_DENIED: 'Use the approved GeoTIFF and a writable Session runs directory. Match the exact registered assets/, data/ or runs/ paths. A discovered copy or algebra output is not automatically approved.',
  INVALID_REQUEST: 'Request NDWI_MCFEETERS with green and nir or ndvi with red and nir and a new output. Use registered assets/, data/ or runs/ GeoTIFFs and output runs/name without an extension.',
  DECLARATION_INVALID: 'Use the approved versioned surface reflectance declaration for this exact GeoTIFF.',
  INPUT_CHANGED: 'Restore the approved GeoTIFF and declaration revisions.',
  INVALID_RASTER: 'Use a self-contained classic GeoTIFF.',
  UNSUPPORTED_GRID: 'Use a declared north-up projected metre grid.',
  UNIT_INVALID: 'Use physical Float32 reflectance with unit 1 and no pending scale or offset.',
  BAND_INVALID: 'Use the exact declared visible and nir roles and their supported GDAL masks.',
  BUDGET_EXCEEDED: 'Use an input within the configured byte and pixel limits.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The index or receipt failed local readback.',
  BUSY: 'Wait for the active spectral index operation to finish.',
  TIMEOUT: 'The operation deadline expired before publication.',
  CANCELLED: 'The spectral index operation stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
class SpectralError extends Error {
  constructor(readonly code: keyof typeof errors, detail?: string) {
    super(code + ': ' + errors[code] + (detail ? ' ' + detail : ''))
  }
}
const fail = (code: keyof typeof errors): never => { throw new SpectralError(code) }

const indexName = 'NDWI_MCFEETERS'
const formulaVersion = 'mcfeeters-1996-v1'
const denominatorMinimum = 1e-6
const safeRaster = /^(?:assets|data|runs)\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.[tT][iI][fF]{1,2}$/u
const safeDeclaration = /^(?:assets|data)\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.json$/u
const safeRun = /^runs\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u
const label = z.string().min(1).max(500).refine(value => value === value.trim() && !/\p{Cc}/u.test(value))
const bandIndex = z.number().int().min(1).max(32)
const requestPaths = { input: z.string().regex(safeRaster), output: z.string().regex(safeRun) }
const requestSpec = z.discriminatedUnion('index', [
  z.strictObject({ ...requestPaths, index: z.literal(indexName), formulaVersion: z.literal(formulaVersion),
    bandMap: z.strictObject({ green: bandIndex, nir: bandIndex }).refine(value => value.green !== value.nir) }),
  z.strictObject({ ...requestPaths, index: z.literal('ndvi'), formulaVersion: z.literal('ndvi-v1').optional(),
    bandMap: z.strictObject({ red: bandIndex, nir: bandIndex }).refine(value => value.red !== value.nir) }),
])
type Request = z.infer<typeof requestSpec>
const configSpec = z.strictObject({
  workspaceRoot: z.string().refine(canonical),
  memoryTierGiB: z.union([z.literal(1), z.literal(2), z.literal(4)]).nullish(),
  stagingBytes: z.int().positive().nullish(),
  assets: z.array(z.strictObject({
    path: z.string().regex(safeRaster), sha256: z.string().regex(digest),
    declaration: z.strictObject({ path: z.string().regex(safeDeclaration), sha256: z.string().regex(digest) }),
  })).min(1).max(64),
}).refine(config => new Set(config.assets.map(asset => asset.path)).size === config.assets.length)

/** Deployment approval binds the bytes of a GeoTIFF and its matching reflectance declaration. */
export type Config = z.infer<typeof configSpec>

export const Config = schema.object({
  workspaceRoot: schema.string().required(),
  memoryTierGiB: schema.union([schema.const(1), schema.const(2), schema.const(4)]),
  stagingBytes: schema.number().step(1).min(1),
  assets: schema.array(schema.object({
    path: schema.string().required(), sha256: schema.string().required(),
    declaration: schema.object({ path: schema.string().required(), sha256: schema.string().required() }).required(),
  })).required(),
})
const wavelengths = (min: number, max: number) => {
  const nm = z.number().min(min).max(max)
  return z.tuple([nm, nm]).refine(([low, high]) => low < high)
}
const declarationSpec = z.strictObject({
  schema_id: z.literal('gis-harness/surface-reflectance-input@1.0'),
  raster_ref: z.string().regex(safeRaster), raster_sha256: z.string().regex(digest),
  quantity: z.literal('SURFACE_REFLECTANCE'), unit: z.literal('1'),
  encoding: z.literal('PHYSICAL_VALUES'), pixel_qa: z.literal('UNVERIFIED'),
  source: label, license: label, sensor: label,
  roles: z.union([
    z.strictObject({
      green: z.strictObject({ band: bandIndex, wavelengths_nm: wavelengths(500,600) }),
      nir: z.strictObject({ band: bandIndex, wavelengths_nm: wavelengths(750,1000) }),
    }).refine(roles => roles.green.band !== roles.nir.band),
    z.strictObject({
      red: z.strictObject({ band: bandIndex, wavelengths_nm: wavelengths(600,700) }),
      nir: z.strictObject({ band: bandIndex, wavelengths_nm: wavelengths(750,1000) }),
    }).refine(roles => roles.red.band !== roles.nir.band),
  ]),
})
const workerErrors = ['BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'INVALID_RASTER', 'UNSUPPORTED_GRID',
  'UNIT_INVALID', 'BAND_INVALID', 'BUDGET_EXCEEDED', 'OUTPUT_QC_FAILED'] as const
const count = z.number().int().min(0).max(limits.maxPixels)
const dimension = z.number().int().min(1).max(limits.maxDimension)
const finite = z.number()
const inputCounts = z.strictObject({ valid: count, noData: count, nonfinite: count, masked: count, outsideNominal: count })
const workerReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), build: z.literal('GDAL 3.11.5 / PROJ 9.6.2 / NumPy 2.3.5') }),
  z.strictObject({ status: z.literal('error'), code: z.enum(workerErrors) }),
  z.strictObject({ status: z.literal('ok'),
    dimensions: z.tuple([dimension, dimension]), pixelCount: count,
    geotransform: z.tuple([finite, finite.positive(), z.literal(0), finite, z.literal(0), finite.negative()]),
    crsWkt: z.string().min(1).max(2048), pixelRegistration: z.enum(['Area', 'Point']),
    counts: z.strictObject({ valid: count, invalidInput: count, nearZeroDenominator: count, outsideNominal: count }),
    inputCounts: z.union([z.strictObject({ green: inputCounts, nir: inputCounts }),
      z.strictObject({ red: inputCounts, nir: inputCounts })]),
    minimum: finite.nullable(), maximum: finite.nullable(),
  }),
])

const runtime = {
  governance,
  worker: join(app, 'backend.py'), stdoutBytes: 8192, memoryBytes: limits.addressSpaceBytes,
  inputBytes: limits.maxRasterBytes + limits.maxDeclarationBytes + 8192,
  outputBytes: limits.maxRasterOutputBytes + 65536,
}

class Runner {
  private readonly lifetime = new AbortController()
  private pending?: Promise<unknown>
  private uncertain = false

  constructor(private readonly ctx: Context, private readonly config: Config) {}

  private async worker(job: Sandbox, probe = false) {
    await job.prepare('backend-profile.json', JSON.stringify(profile))
    const reply = await job.run({}, probe ? ['--probe'] : [])
    const value: unknown = JSON.parse(reply.stdout)
    const validated = workerReply.safeParse(value)
    if (!validated.success) return fail('OUTPUT_QC_FAILED')
    if (validated.data.status === 'error') return fail(validated.data.code)
    return { result: validated.data, outputs: reply.outputs }
  }

  async preflight() {
    return withSandbox({ ...runtime, root: this.config.workspaceRoot, inputs: [] },
      AbortSignal.timeout(limits.timeoutMs), async (job) => {
        const { result: reply } = await this.worker(job, true)
        if (reply.status !== 'ready') return fail('BACKEND_UNAVAILABLE')
        return reply
      })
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
    const asset = this.config.assets.find(item => item.path === request.input)
    if (!asset) return fail('PATH_DENIED')
    bindDecodedSource(asset, decodedSources)
    const timeout = AbortSignal.timeout(limits.timeoutMs)
    const signal = AbortSignal.any([exec.signal, this.lifetime.signal, timeout])
    const filename = request.index === 'ndvi' ? 'ndvi.tif' : 'ndwi.tif'
    try {
      const { memoryTierGiB, stagingBytes } = this.config
      const summary = await withSandbox({
        ...runtime, root,
        ...(memoryTierGiB != null && { memoryTierGiB }),
        ...(stagingBytes != null && { stagingBytes }),
        inputs: [
          { ...asset.declaration, name: 'reflectance.json', maxBytes: limits.maxDeclarationBytes },
          { path: asset.path, sha256: asset.sha256, name: 'reflectance.tif', maxBytes: limits.maxRasterBytes },
        ], destination: { path: request.output, directory: true, files: [filename, 'summary.json', 'receipt.json'] },
      }, signal, async (job) => {
        const started = new Date().toISOString()
        const metadata = job.inputs['reflectance.json']
        const rasterInput = job.inputs['reflectance.tif']
        if (!metadata || !rasterInput) return fail('INPUT_CHANGED')
        const declared = { ...metadata, ref: asset.declaration.path }
        const declaration = await this.declaration(join(job.input, 'reflectance.json'), signal)
        if (declaration.raster_ref !== asset.path || declaration.raster_sha256 !== asset.sha256) return fail('DECLARATION_INVALID')
        const ndvi = request.index === 'ndvi'
        const visibleBand = request.index === 'ndvi'
          ? ('red' in declaration.roles && declaration.roles.red.band === request.bandMap.red)
          : ('green' in declaration.roles && declaration.roles.green.band === request.bandMap.green)
        if (!visibleBand || declaration.roles.nir.band !== request.bandMap.nir) return fail('BAND_INVALID')
        const numeric = { ...rasterInput, ref: asset.path }
        await job.prepare('request.json', jsonBytes({ index: request.index, bandMap: request.bandMap }))
        const { result, outputs } = await this.worker(job)
        if (result.status !== 'ok') return fail('OUTPUT_QC_FAILED')
        const pixels = result.dimensions[0] * result.dimensions[1]
        const { valid, invalidInput, nearZeroDenominator, outsideNominal } = result.counts
        if ((ndvi ? !('red' in result.inputCounts) : !('green' in result.inputCounts))
          || pixels !== result.pixelCount || valid + invalidInput + nearZeroDenominator !== pixels
          || outsideNominal > valid || Object.values(result.inputCounts).some(band =>
          band.valid + band.noData + band.nonfinite + band.masked !== pixels
            || band.outsideNominal > band.valid || valid + nearZeroDenominator > band.valid)
          || (valid ? result.minimum === null || result.maximum === null || result.minimum > result.maximum
            : result.minimum !== null || result.maximum !== null)) return fail('OUTPUT_QC_FAILED')
        const raster = outputs[filename]
        if (!raster || Object.keys(outputs).length !== 1
          || raster.bytes < 4 || raster.bytes > limits.maxRasterOutputBytes) return fail('OUTPUT_QC_FAILED')
        await job.readback()
        job.signal.throwIfAborted()
        const file = await open(join(job.output, filename), constants.O_NOFOLLOW | constants.O_NONBLOCK)
        try {
          const entry = await file.stat()
          if (!entry.isFile() || entry.nlink !== 1 || entry.size !== raster.bytes
            || entry.dev !== raster.device || entry.ino !== raster.inode) return fail('OUTPUT_QC_FAILED')
          const header = Buffer.alloc(4)
          const { bytesRead } = await file.read(header, 0, header.length, 0)
          const magic = header.toString('hex')
          if (bytesRead !== header.length || (magic !== '49492a00' && magic !== '4d4d002a')) return fail('OUTPUT_QC_FAILED')
        } finally {
          await file.close()
        }
        const { status: _status, ...gridAndCounts } = result
        const summary = {
          schema_id: 'gis-harness/spectral-index-result@1.0', status: 'SUCCEEDED', recipe_id: ndvi ? 'gdal_ndvi_v1' : 'gdal_mcfeeters_ndwi_v1',
          ...(decodedSources.length > 0 && { decodedSources }),
          call_id: String(exec.callId), session_id: String(session.id),
          index: request.index, formulaVersion: ndvi ? 'ndvi-v1' : formulaVersion,
          formula: ndvi ? '(nir - red) / (nir + red)' : '(green - nir) / (green + nir)',
          denominatorMinimum, axisOrder: 'easting,northing', coordinateUnit: 'metre',
          unit: '1', outputDatatype: 'Float32', outputNoData: 'NaN',
          roles: declaration.roles, ...gridAndCounts,
          indexRaster: request.output + '/' + filename, receiptRef: request.output + '/receipt.json',
          pixelQA: 'UNVERIFIED', scientificValidation: 'UNVERIFIED',
        } as const
        const evidence = artifactReceipt(summary, summary.indexRaster, raster,
          [['validPixels', valid, 'pixels', 'Finite index values', 'counts.valid'],
            ['outsideNominal', outsideNominal, 'pixels', 'Stored index values outside [-1, 1]', 'counts.outsideNominal']])
        const value = { ...summary, ...evidence }
        const report = jsonBytes(value)
        const receipt = jsonBytes({
          ...value, schema_id: 'gis-harness/spectral-index-receipt@1.0', plugin: name, plugin_version: '0.1.0', tool,
          parameters: request, declaration, inputs: [numeric, declared].map(({ ref, sha256, bytes }, index) =>
            ({ ref, sha256, bytes, role: index ? 'reflectance_declaration' : 'physical_reflectance' })),
          backend: { ...backend, variant: profile.variant, proj_database_sha256: profile.projDatabaseSha256 },
          execution: { state: 'completed', exitCode: 0, started_at: started, verified_at: new Date().toISOString(), limits, threads: 1 },
          qc: { structural: 'PASS', gdalReadback: 'PASS', counts: 'PASS', science: 'UNVERIFIED' },
          outputs: { [filename]: { sha256: raster.sha256, bytes: raster.bytes },
            'summary.json': { sha256: sha(report), bytes: report.length } },
        })
        await job.artifact('summary.json', report)
        await job.artifact('receipt.json', receipt)
        authorize()
        return value
      })
      if (signal.aborted) throw new SpectralError('OUTPUT_COMMITTED', summary.receiptRef)
      return summary
    } catch (error) {
      if (SandboxError.requiresInspection(error)) this.uncertain = true
      if (error instanceof SandboxError && error.code === 'OUTPUT_EXISTS') return fail('OUTPUT_CONFLICT')
      if (error instanceof SandboxError && (error.code !== 'CANCELLED' || !signal.aborted)) throw error
      if (error instanceof SpectralError) throw error
      if (signal.aborted) return fail(timeout.aborted && !exec.signal.aborted && !this.lifetime.signal.aborted ? 'TIMEOUT' : 'CANCELLED')
      return fail('OUTPUT_QC_FAILED')
    }
  }

  private async declaration(path: string, signal: AbortSignal) {
    const text = await readFile(path, { encoding: 'utf8', signal })
    let value: unknown
    try { value = JSON.parse(text) } catch { return fail('DECLARATION_INVALID') }
    const parsed = declarationSpec.safeParse(value)
    if (!parsed.success) return fail('DECLARATION_INVALID')
    return parsed.data
  }
}

/** Probe the local backend before registering the tool. Disposal awaits pending worker exit. */
export async function apply(ctx: Context, config: Config) {
  const verified = configSpec.safeParse(config)
  if (!verified.success) return fail('INVALID_REQUEST')
  const runner = new Runner(ctx, verified.data)
  const backend = await runner.preflight()
  const registration = defineTool({
    name: tool,
    description: 'Compute NDVI or McFeeters NDWI from approved physical reflectance. Returns an index raster and a receipt.'
      + ' Use exact registered paths under assets/, data/ or runs/. Discovery does not authorize copies. Output runs/name is a new directory without an extension.'
      + ' For a custom algorithm, call gis_extension_run_operator with capability_tag "rs.spectral" or choose an approved extension_id for that tag.'
      + ' Forward snapshot_id when pinned, map artifact paths to inputs by alias, and pass the operator parameters in params.',
    parameters: {
      input: { ...rasterSource, description: 'Approved physical reflectance GeoTIFF path or decode receipt.' },
      index: { type: 'string', required: true, enum: ['ndvi', indexName], description: 'Spectral index to compute' },
      bandMap: { type: 'object', required: true, additionalProperties: false, description: 'Approved one-based band indices by role',
        properties: { green: { type: 'integer' }, red: { type: 'integer' }, nir: { type: 'integer', required: true } } },
      formulaVersion: { type: 'string', description: 'Required mcfeeters-1996-v1 for NDWI. Optional ndvi-v1 for NDVI.' },
      output: { type: 'string', required: true, description: 'A new runs/name in the Session workspace' },
    },
    output: { schema: outputSchema,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute(args, exec) {
      const decodedSources: DecodedSources = []
      const request = requestSpec.safeParse({
        ...args, input: rasterPath(args.input, decodedSources),
      })
      if (!request.success) return fail('INVALID_REQUEST')
      return runner.execute(request.data, exec, backend, decodedSources)
    },
  })
  ctx.effect(() => {
    const unregister = ctx.tools.register(registration)
    return async () => { unregister(); await runner.dispose() }
  })
}
