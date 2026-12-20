/** Owns fixed-grid mosaicking of approved orthoreferenced images. */
import { SandboxError, pinnedPath, runStaged, publishArtifacts } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'
import schema from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-sandbox-policy'

import { defineTool, type ParameterPropertySpec, type ToolRunContext, type ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import profile from './backend-profile.json' with { type: 'json' }

export const name = 'gis-photo-ortho'
export const inject = ['tools', 'sessions', 'sandboxPolicy']
const tool = 'photo.ortho_process'

/** Ports for the operator-approved dataset and checked workspace publication. */
export const workflowContract = {
  toolName: tool, contractVersion: '1',
  inputs: [{ name: 'dataset_ref', dataType: 'approved-ortho-dataset', crsPolicy: 'projected', unitPolicy: 'meter', required: true }],
  outputs: [{ name: 'mosaic_ref', dataType: 'raster', crsPolicy: 'same_as_input', unitPolicy: 'same_as_input', sameAsInput: 'dataset_ref' }],
  sideEffects: 'workspace_write', authScope: 'workspace', resourceClass: 'photogrammetry', idempotent: false,
} as const

const recipe = 'gdal_rgb_mosaic_v1'
const app = dirname(fileURLToPath(import.meta.url))
const limits = profile.limits
const safeId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u
const rasterRef = /^assets\/(?:[a-z0-9][a-z0-9_.-]{0,79}\/){0,5}[a-z0-9][a-z0-9_.-]{0,74}\.tiff?$/iu
const digest = /^[a-f0-9]{64}$/u
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const jsonBytes = (value: object) => Buffer.from(JSON.stringify(value, null, 2) + '\n')
const canonical = (path: string) => isAbsolute(path) && path === resolve(path) && path !== '/'
const real = (path: string) => realpath(path).catch(() => undefined)
const sameIdentity = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameInput = (a: BigIntStats, b: BigIntStats) => sameIdentity(a, b)
  && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
const errorText = {
  BACKEND_UNAVAILABLE: 'Provide the pinned Fedora 43 GDAL, PROJ and CPython runtime.',
  BACKEND_FAILED: 'The isolated GDAL mosaic worker failed.',
  PATH_DENIED: 'Use an approved orthoreferenced raster set in the writable Session workspace.',
  INVALID_REQUEST: 'Choose a registered raster set and a new output name.',
  UNSUPPORTED_MODE: 'Use MOSAIC_GEOREFERENCED for already orthoreferenced raster inputs.',
  INVALID_RASTER: 'Use affine north-up RGB or RGBA GeoTIFFs.',
  UNSUPPORTED_VALIDITY: 'Use byte RGB with all-valid pixels, or byte RGBA with binary alpha.',
  CRS_UNSUPPORTED: 'Choose a projected 2D metre EPSG code.',
  CRS_MISMATCH: 'All input rasters must use the declared target CRS.',
  NO_COVERAGE: 'Each approved input must cover at least one valid target pixel.',
  INPUT_CHANGED: 'Restore the approved inputs before retrying.',
  BUDGET_EXCEEDED: 'A raster exceeds the dimension, pixel or byte budget.',
  OUTPUT_CONFLICT: 'Choose an unused output name.',
  OUTPUT_QC_FAILED: 'The mosaic or receipt failed readback.',
  BUSY: 'Wait for the active ortho mosaic call to finish.',
  TIMEOUT: 'The CPU ortho mosaic deadline expired before publication.',
  CANCELLED: 'The CPU ortho mosaic call stopped before publication.',
  OUTCOME_UNKNOWN: 'The worker exit or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
class OrthoError extends Error {
  constructor(readonly code: keyof typeof errorText, detail?: string) {
    super(code + ': ' + errorText[code] + (detail ? ' ' + detail : ''))
  }
}
const fail = (code: keyof typeof errorText): never => { throw new OrthoError(code) }

const image = z.strictObject({ path: z.string().regex(rasterRef), sha256: z.string().regex(digest) })
const dimension = z.number().int().min(1).max(limits.maxDimension)
const origin = z.number().min(-30_000_000).max(30_000_000)
const grid = z.strictObject({
  epsg: z.number().int().positive().max(999999), origin: z.tuple([origin, origin]),
  pixelSize: z.number().min(0.01).max(1000), width: dimension, height: dimension,
}).refine(value => value.width * value.height <= limits.maxOutputPixels)
const dataset = z.strictObject({
  id: z.string().regex(safeId),
  source: z.string().min(1).max(500).regex(/^[^\p{Cc}]+$/u),
  license: z.string().min(1).max(100).regex(/^[^\p{Cc}]+$/u),
  grid,
  images: z.array(image).min(2).max(limits.maxRasters),
}).refine(item => new Set(item.images.map(row => row.path)).size === item.images.length)
const configSpec = z.strictObject({
  workspaceRoot: z.string().refine(canonical),
  datasets: z.array(dataset).min(1).max(64),
}).refine(config => new Set(config.datasets.map(item => item.id)).size === config.datasets.length)

/** Each approved set binds an output grid and the order of its input rasters. */
export type Config = z.input<typeof configSpec>
export const Config = schema.object({
  workspaceRoot: schema.string().required(),
  datasets: schema.array(schema.object({
    id: schema.string().required(), source: schema.string().required(), license: schema.string().required(),
    grid: schema.object({
      epsg: schema.number().required(), origin: schema.tuple([schema.number(),schema.number()]).required(),
      pixelSize: schema.number().required(), width: schema.number().required(), height: schema.number().required(),
    }).required(),
    images: schema.array(schema.object({ path: schema.string().required(), sha256: schema.string().required() })).required(),
  })).required(),
})
const workerErrors = ['BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'INVALID_RASTER', 'UNSUPPORTED_VALIDITY',
  'CRS_UNSUPPORTED', 'CRS_MISMATCH', 'NO_COVERAGE', 'BUDGET_EXCEEDED', 'OUTPUT_QC_FAILED'] as const
const pixelCount = z.number().int().min(0).max(limits.maxOutputPixels)
const dimensions = z.tuple([dimension,dimension])
const transform = z.array(z.number()).length(6)
const workerReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), build: z.literal('GDAL 3.11.5 / PROJ 9.6.2 / NumPy 2.3.5') }),
  z.strictObject({ status: z.literal('error'), code: z.enum(workerErrors) }),
  z.strictObject({ status: z.literal('ok'), dimensions, bounds: z.array(z.number()).length(4),
    raster_sha256: z.string().regex(digest),
    geotransform: transform, valid_pixels: pixelCount.positive(), uncovered_pixels: pixelCount, overlap_pixels: pixelCount,
    coverage_window: z.strictObject({
      column_offset: z.number().int().min(0).max(limits.maxDimension),
      row_offset: z.number().int().min(0).max(limits.maxDimension), width: dimension, height: dimension,
    }),
    uncovered_inside_window_pixels: pixelCount, uncovered_outside_window_pixels: pixelCount,
    tiles: z.array(z.strictObject({
      dimensions, geotransform: transform, alpha: z.boolean(), source_order: z.number().int().min(1).max(limits.maxRasters),
      valid_pixels: pixelCount.positive(), winner_pixels: pixelCount,
    })).min(2).max(limits.maxRasters),
  }),
])


const text = { type: 'string', required: true } as const
const integer = { type: 'integer', required: true } as const
const number = { type: 'number', required: true } as const
const array = <const I extends ValueSchemaSpec>(items: I) => ({ type: 'array', required: true, items }) as const
const object = <const P extends Record<string, ParameterPropertySpec>>(properties: P) =>
  ({ type: 'object', additionalProperties: false, properties }) as const

const required = <const S extends ValueSchemaSpec>(spec: S) => ({ ...spec, required: true }) as const

const outputSchema = object({
  schema_id: text, status: { ...text, const: 'SUCCEEDED' }, recipe_id: { ...text, const: recipe },
  dataset_ref: text, session_id: text, call_id: text, receipt_ref: text,
  scientific_validation: { ...text, const: 'UNVERIFIED' },
  mode: { ...text, const: 'MOSAIC_GEOREFERENCED' }, gdal_version: text, crs: text, axis_order: text,
  unit: { ...text, const: 'metre' }, pixel_size: number, resampling: text, validity: text, overlap: text,
  dimensions: array({ type: 'integer' }), bounds: array({ type: 'number' }), geotransform: array({ type: 'number' }),
  valid_pixels: integer, uncovered_pixels: integer, overlap_pixels: integer,
  coverage_window: required(object({ column_offset: integer, row_offset: integer, width: integer, height: integer })),
  uncovered_inside_window_pixels: integer, uncovered_outside_window_pixels: integer,
  tiles: array(object({ dimensions: array({ type: 'integer' }), geotransform: array({ type: 'number' }), alpha: { type: 'boolean', required: true },
    source_order: integer, valid_pixels: integer, winner_pixels: integer })),
  mosaic_ref: text,
  evidence: required(object({
    receiptVersion: { ...text, const: 'gis.receipt.v2' },
    artifacts: array(object({ path: text, sha256: text, sizeBytes: integer })),
    verifiedFacts: array(object({ name: text, value: number, unit: text, definition: text,
      sourceField: text, formulaVersion: text, readbackHash: text })),
    deliveryCard: text,
  })),
})

async function stat(path: string) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function snapshot(root: string, approved: z.infer<typeof image>, budget: number, signal: AbortSignal) {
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
    const buffer = Buffer.alloc(Number(entry.size) + 1)
    let size = 0
    while (size < buffer.length) {
      signal.throwIfAborted()
      const { bytesRead } = await file.read(buffer, size, buffer.length - size, size)
      if (bytesRead === 0) break
      size += bytesRead
    }
    const body = buffer.subarray(0, size)
    if (size !== Number(entry.size) || !sameInput(entry, await file.stat({ bigint: true })) || sha(body) !== approved.sha256) {
      return fail('INPUT_CHANGED')
    }
    return { path, entry, body }
  } finally { await file.close() }
}

class Runner {
  private readonly lifetime = new AbortController()
  private pending?: Promise<unknown>
  private uncertain = false

  constructor(private readonly ctx: Context, private readonly config: Config) {}

  private async worker(stage: string, signal: AbortSignal, probe = false) {
    const stdout = await runStaged({
      governance: { workload: workflowContract.resourceClass, cpuThreads: 1 }, worker: join(app, 'backend.py'), root: join(stage, 'input'),
      output: join(stage, 'output'), probe, stdoutBytes: 8192 }, signal)
    const validated = workerReply.safeParse(JSON.parse(stdout))
    if (!validated.success) return fail('OUTPUT_QC_FAILED')
    if (validated.data.status === 'error') return fail(validated.data.code)
    return validated.data
  }

  private async stage() {
    const stage = await mkdtemp(join(tmpdir(), 'gis-photo-ortho-'))
    try {
      await mkdir(join(stage, 'input', 'images'), { recursive: true, mode: 0o700 })
      await mkdir(join(stage, 'output'), { mode: 0o700 })
      return stage
    } catch (error) {
      await this.remove(stage)
      throw error
    }
  }

  private async remove(path: string) {
    await rm(path, { recursive: true, force: true }).catch(() => { this.ctx.logger.warn('Could not clear private ortho mosaic staging') })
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

  async execute(datasetRef: string, outputName: string, exec: ToolRunContext, backend: { build: string }) {
    if (this.uncertain) return fail('OUTCOME_UNKNOWN')
    if (this.pending) return fail('BUSY')
    const call = this.inspect(datasetRef, outputName, exec, backend)
    this.pending = call
    try { return await call } finally { delete this.pending }
  }

  private async inspect(datasetRef: string, outputName: string, exec: ToolRunContext, backend: { build: string }) {
    const root = this.config.workspaceRoot
    const session = exec.agent?.session
    if (!session || exec.agent.id !== session.id || session.header.cwd !== root) return fail('PATH_DENIED')
    const authorize = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== root || policy.mode === 'read-only') fail('PATH_DENIED')
    }
    authorize()
    if (!safeId.test(outputName)) return fail('INVALID_REQUEST')
    const dataset = this.config.datasets.find(item => item.id === datasetRef)
    if (!dataset) return fail('PATH_DENIED')
    const parent = join(root, 'runs')
    const approved = await stat(parent)
    if (!approved?.isDirectory() || await real(parent) !== parent) return fail('PATH_DENIED')
    if (await stat(join(parent, outputName))) return fail('OUTPUT_CONFLICT')
    const timeout = AbortSignal.timeout(limits.timeoutMs)
    const signal = AbortSignal.any([exec.signal, this.lifetime.signal, timeout])
    const stage = await this.stage()
    try {
      const snapshots: { path: string; entry: BigIntStats; ref: string; sha256: string; name: string; bytes: number }[] = []
      let budget = limits.maxInputBytes
      for (const [i, image] of dataset.images.entries()) {
        const { path, entry, body } = await snapshot(root, image, Math.min(budget, limits.maxRasterBytes), signal)
        const name = 'tile-' + String(i + 1) + '.tif'
        await writeFile(join(stage, 'input', 'images', name), body, { flag: 'wx', mode: 0o400, signal })
        budget -= body.length
        snapshots.push({ path, entry, ref: image.path, sha256: image.sha256, name, bytes: body.length })
      }
      await writeFile(join(stage, 'input', 'request.json'), jsonBytes({ grid: dataset.grid, count: snapshots.length }),
        { flag: 'wx', mode: 0o400, signal })
      const started = new Date().toISOString()
      const result = await this.worker(stage, signal)
      const { width, height, origin: [west, north], pixelSize } = dataset.grid
      const expectedTransform = [west, pixelSize, 0, north, 0, -pixelSize]
      const expectedBounds = [west, north - pixelSize * height, west + pixelSize * width, north]
      if (result.status !== 'ok') return fail('OUTPUT_QC_FAILED')
      const { coverage_window: window, uncovered_inside_window_pixels: inside, uncovered_outside_window_pixels: outside } = result
      if (window.column_offset + window.width > width || window.row_offset + window.height > height
        || inside + outside !== result.uncovered_pixels || window.width * window.height !== result.valid_pixels + inside
        || result.tiles.length !== snapshots.length
        || result.dimensions[0] !== width || result.dimensions[1] !== height
        || result.valid_pixels + result.uncovered_pixels !== width * height || result.overlap_pixels > result.valid_pixels
        || result.tiles.reduce((sum, tile) => sum + tile.winner_pixels, 0) !== result.valid_pixels
        || result.tiles.some((tile, i) => tile.source_order !== i + 1 || tile.winner_pixels > tile.valid_pixels)
        || result.geotransform.some((value, i) => value !== expectedTransform[i])
        || result.bounds.some((value, i) => value !== expectedBounds[i])) return fail('OUTPUT_QC_FAILED')
      const directory = join(stage, 'output')
      const product = join(directory, 'mosaic.tif')
      const info = await stat(product)
      if (!info?.isFile() || info.nlink !== 1n || info.size > limits.maxRasterOutputBytes
        || (await readdir(directory)).join() !== 'mosaic.tif') return fail('OUTPUT_QC_FAILED')
      const bytes = await readFile(product, { signal })
      const header = bytes.subarray(0, 4).toString('hex')
      if (bytes.length !== Number(info.size) || sha(bytes) !== result.raster_sha256
        || (header !== '49492a00' && header !== '4d4d002a')) return fail('OUTPUT_QC_FAILED')
      const { status: _workerStatus, raster_sha256: rasterHash, ...quality } = result
      const dest = 'runs/' + outputName
      const summary = {
        schema_id: 'gis-harness/ortho-mosaic-result@1.0', status: 'SUCCEEDED', recipe_id: recipe,
        mode: 'MOSAIC_GEOREFERENCED', dataset_ref: dataset.id, session_id: String(session.id), call_id: String(exec.callId),
        gdal_version: profile.gdal, crs: 'EPSG:' + String(dataset.grid.epsg), axis_order: 'easting,northing', unit: 'metre',
        pixel_size: pixelSize, resampling: 'nearest', validity: 'binary_alpha', overlap: 'last_valid_input',
        ...quality, mosaic_ref: dest + '/mosaic.tif', receipt_ref: dest + '/receipt.json', scientific_validation: 'UNVERIFIED',
      } as const
      const artifacts = [{ path: summary.mosaic_ref, sha256: rasterHash, sizeBytes: bytes.length }]
      const readbackHash = sha(jsonBytes([summary, artifacts]))
      const verifiedFacts = [
        { name: 'valid_pixels', value: quality.valid_pixels, sourceField: 'valid_pixels', definition: 'Covered cells read from the GeoTIFF alpha band' },
        { name: 'uncovered_pixels', value: quality.uncovered_pixels, sourceField: 'uncovered_pixels', definition: 'Uncovered cells read from the GeoTIFF alpha band' },
        { name: 'overlap_pixels', value: quality.overlap_pixels, sourceField: 'overlap_pixels', definition: 'Cells covered by at least two input tiles' },
      ].map(fact => ({ ...fact, unit: 'pixels', formulaVersion: '1', readbackHash }))
      const evidence = { receiptVersion: 'gis.receipt.v2', artifacts, verifiedFacts,
        deliveryCard: verifiedFacts.map(f => `${f.name}=${f.value} ${f.unit} (${f.definition})`).join('\n') } as const
      const report = jsonBytes({ ...summary, evidence })
      const receipt = jsonBytes({
        ...summary, evidence, schema_id: 'gis-harness/ortho-mosaic-receipt@1.0', plugin: name, plugin_version: '0.1.1', tool,
        source: dataset.source, license: dataset.license,
        inputs: snapshots.map(({ ref, sha256, name, bytes }) => ({ ref, sha256, name, bytes })),
        backend: { ...backend, variant: profile.variant, proj_database_sha256: profile.projDatabaseSha256 },
        execution: { started_at: started, verified_at: new Date().toISOString(), limits, threads: 1 },
        qc: { structural: 'PASS', scientific: 'UNVERIFIED', independent_checkpoints: 'UNAVAILABLE' },
        outputs: { 'mosaic.tif': { sha256: sha(bytes), bytes: bytes.length },
          'summary.json': { sha256: sha(report), bytes: report.length } },
      })
      await this.publish(parent, approved, outputName, { 'mosaic.tif': bytes, 'summary.json': report, 'receipt.json': receipt },
        signal, async () => {
          authorize()
          for (const input of snapshots) {
            const current = await stat(input.path)
            if (!current || !sameInput(current, input.entry) || await real(input.path) !== input.path) fail('INPUT_CHANGED')
          }
        })
      if (exec.signal.aborted) throw new OrthoError('OUTPUT_COMMITTED', summary.receipt_ref)
      return { ...summary, evidence }
    } catch (error) {
      if (SandboxError.requiresInspection(error)) {
        this.uncertain = true
        throw error
      }
      if (error instanceof SandboxError) throw error
      if (error instanceof OrthoError) throw error
      if (signal.aborted) return fail(timeout.aborted && !exec.signal.aborted && !this.lifetime.signal.aborted ? 'TIMEOUT' : 'CANCELLED')
      return fail('OUTPUT_QC_FAILED')
    } finally {
      if (!this.uncertain) await this.remove(stage)
    }
  }

  private async publish(parent: string, approved: BigIntStats, output: string,
    products: Record<string, Buffer>, signal: AbortSignal, verify: () => Promise<void>) {
    await publishArtifacts(parent, output, products, signal, verify, approved)
  }
}

/** Probe the pinned native backend before registering the tool, and await worker exit on disposal. */
export async function apply(ctx: Context, config: Config) {

  const verified = configSpec.safeParse(config)
  if (!verified.success) return fail('INVALID_REQUEST')
  const runner = new Runner(ctx, verified.data)
  const backend = await runner.preflight()
  const registration = defineTool({
    name: tool,
    description: 'Mosaic approved georeferenced RGB rasters onto their declared grid, preserving coverage in alpha.',
    parameters: {
      dataset_ref: { type: 'string', required: true, description: 'Operator-approved raster sequence and destination grid' },
      output_name: { type: 'string', required: true, description: 'An unused directory name under Session runs' },
      mode: { type: 'string', required: true, enum: ['MOSAIC_GEOREFERENCED'], description: 'Use MOSAIC_GEOREFERENCED for existing orthoreferenced rasters.' },
    },
    output: { schema: outputSchema,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute(args, exec) {
      if (Object.keys(args).length !== 3) return fail('INVALID_REQUEST')
      if (!Object.is(args.mode, 'MOSAIC_GEOREFERENCED')) return fail('UNSUPPORTED_MODE')
      return runner.execute(args.dataset_ref, args.output_name, exec, backend)
    },
  })
  ctx.effect(() => {
    const unregister = ctx.tools.register(registration)
    return async () => { unregister(); await runner.dispose() }
  })
}
