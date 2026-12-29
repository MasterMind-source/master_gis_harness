/** Decode approved Landsat surface temperature and uncertainty windows. */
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
import { dirname, isAbsolute, join, resolve, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { canonicalRegistry, ProfileError, profileFields, profileSelection, selectProfile } from './profiles.ts'
import profile from './backend-profile.json' with { type: 'json' }

export const name = 'gis-rs-thermal'
export const inject = ['tools', 'sessions', 'sandboxPolicy']
const tool = 'raster.thermal.decode_surface_temperature'
const recipe = profile.algorithm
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
  INVALID_PROFILE: 'Select a dataset profile with valid adapter fields.',
  ASSET_SNAPSHOT_DRIFT: 'Use a verified dataset profile and its exact digest.',
  BACKEND_UNAVAILABLE: 'Provide the pinned Fedora GDAL, PROJ, NumPy and CPython runtime.',
  BACKEND_FAILED: 'The isolated Landsat thermal decoder failed.',
  PATH_DENIED: 'Use approved Landsat inputs and a writable Session runs directory.',
  INVALID_REQUEST: 'Use an approved declaration, K or C, a centikelvin limit and a new runs directory.',
  DECLARATION_INVALID: 'Use a versioned Landsat temperature declaration with the approved asset hashes and window.',
  INPUT_CHANGED: 'Restore the approved input revisions.',
  INVALID_METADATA: 'Use the original Landsat Collection 2 MTL JSON.',
  INVALID_RASTER: 'Use self-contained classic GeoTIFF inputs.',
  UNSUPPORTED_PRODUCT: 'Use a Landsat 8 Collection 2 Level-2 L2SP product.',
  INVALID_CALIBRATION: 'Restore the official ST_B10 scale, offset and DN limits in the MTL.',
  UNSUPPORTED_GRID: 'Use the original north-up, 30 metre WGS 84 northern UTM pixel-point grid.',
  GRID_MISMATCH: 'Use aligned Landsat ST_B10, ST_QA and QA_PIXEL matching the MTL grid.',
  WINDOW_OUTSIDE: 'Use an approved window within the source extent.',
  BAND_MISMATCH: 'Use the approved product MTL, ST_B10, ST_QA and QA_PIXEL asset names.',
  BAND_INVALID: 'Use the original single-band encodings, scaling and fill conventions.',
  NO_VALID_PIXELS: 'Use a window with at least one clear temperature value within the uncertainty limit.',
  BUDGET_EXCEEDED: 'Use a source and output window within the raster limits.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The temperature, uncertainty or receipt failed local readback.',
  BUSY: 'Wait for the active thermal decode to finish.',
  TIMEOUT: 'The operation deadline expired before publication.',
  CANCELLED: 'The operation stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
class ThermalError extends Error {
  constructor(readonly code: keyof typeof errors, detail?: string) {
    super(code + ': ' + errors[code] + (detail ? ' ' + detail : ''))
  }
}
const fail = (code: keyof typeof errors): never => { throw new ThermalError(code) }

const safeRaster = /^assets\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.[tT][iI][fF](?:[fF])?$/u
const safeDeclaration = /^assets\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.json$/u
const safeRun = /^runs\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u
const label = z.string().min(1).max(400).refine(value => value === value.trim() && !/\p{Cc}/u.test(value))
const units = z.enum(['K', 'C'])
const requestSpec = z.strictObject({
  ...profileSelection,
  input: z.string().regex(safeDeclaration), unit: units, output: z.string().regex(safeRun),
  maxUncertaintyCentiK: z.number().int().min(0).max(32767),
})
type Request = z.infer<typeof requestSpec>
const raster = z.strictObject({ path: z.string().regex(safeRaster), sha256: z.string().regex(digest) })
const metadata = z.strictObject({ path: z.string().regex(safeDeclaration), sha256: z.string().regex(digest) })
const sources = { temperature: raster, uncertainty: raster, quality: raster, metadata }
const distinct = (roles: { path: string }[]) => new Set(roles.map(role => role.path)).size === roles.length
const approvedSpec = z.strictObject({ declaration: metadata, ...sources })
  .refine(value => distinct(Object.values(value)))
const configSpec = z.strictObject({
  assetRegistryRoot: z.string().refine(canonicalRegistry).optional(),
  workspaceRoot: z.string().refine(canonical), inputs: z.array(approvedSpec).min(1).max(32),
}).refine(config => new Set(config.inputs.map(entry => entry.declaration.path)).size === config.inputs.length)

/** Approve exact declaration, MTL and encoded raster bytes in a single DSH workspace. */
export type Config = z.infer<typeof configSpec>
const fileConfig = schema.object({ path: schema.string().required(), sha256: schema.string().required() }).required()
export const Config = schema.object({
  assetRegistryRoot: schema.string(),
  workspaceRoot: schema.string().required(),
  inputs: schema.array(schema.object({ declaration: fileConfig, temperature: fileConfig, uncertainty: fileConfig,
    quality: fileConfig, metadata: fileConfig })).required(),
})
const dimension = z.number().int().min(1).max(limits.maxDimension)
const sourceDimension = z.number().int().min(2).max(limits.maxSourceDimension)
const offset = z.number().int().min(0).max(limits.maxSourceDimension - 1)
const declarationSpec = z.strictObject({
  schema_id: z.literal('gis-harness/landsat-temperature-input@1.0'),
  product_family: z.literal('LANDSAT_8_C2_L2SP'), source: label, license: label,
  window: z.strictObject({ column: offset, row: offset, width: dimension, height: dimension }),
  ...sources,
}).refine(value => distinct([value.temperature, value.uncertainty, value.quality, value.metadata]))

const workerErrors = ['INVALID_PROFILE', 'ASSET_SNAPSHOT_DRIFT',
  'BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'INVALID_METADATA', 'INVALID_RASTER', 'UNSUPPORTED_PRODUCT',
  'INVALID_CALIBRATION', 'UNSUPPORTED_GRID', 'GRID_MISMATCH', 'WINDOW_OUTSIDE', 'BAND_MISMATCH', 'BAND_INVALID',
  'NO_VALID_PIXELS', 'BUDGET_EXCEEDED', 'OUTPUT_QC_FAILED'] as const
const coordinate = z.number().min(-1e9).max(1e9)
const count = z.number().int().min(0).max(limits.maxPixels)
const temperature = z.number().min(-125).max(373)
const uncertainty = z.number().min(0).max(328)
const workerReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), build: z.literal('GDAL 3.11.5 / PROJ 9.6.2 / NumPy 2.3.5') }),
  z.strictObject({ status: z.literal('error'), code: z.enum(workerErrors) }),
  z.strictObject({
    status: z.literal('ok'), product: z.string().regex(/^LC08_L2SP_\d{6}_\d{8}_\d{8}_02_T[12]$/u),
    acquired: z.iso.datetime(), producerAlgorithm: z.string().regex(/^st_\d+\.\d+\.\d+$/u),
    epsg: z.number().int().min(32601).max(32660),
    dimensions: z.tuple([dimension, dimension]), sourceDimensions: z.tuple([sourceDimension, sourceDimension]),
    geotransform: z.tuple([coordinate, z.literal(30), z.literal(0), coordinate, z.literal(0), z.literal(-30)]),
    pixelRegistration: z.literal('Point'), counts: z.strictObject({
      valid: count.min(1), pixelFill: count, pixelFlagged: count, pixelNotClear: count,
      temperatureMissing: count, uncertaintyUnavailable: count, uncertaintyAboveLimit: count,
    }),
    temperatureRange: z.tuple([temperature, temperature]), uncertaintyRange: z.tuple([uncertainty, uncertainty]),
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
    const stdout = await runStaged({ worker: join(app, 'backend.py'), root: join(stage, 'input'),
      output: join(stage, 'output'), probe, stdoutBytes: 8192 }, signal)
    const value: unknown = JSON.parse(stdout)
    const validated = workerReply.safeParse(value)
    if (!validated.success) return fail('OUTPUT_QC_FAILED')
    if (validated.data.status === 'error') return fail(validated.data.code)
    return validated.data
  }

  private async stage() {
    const stage = await mkdtemp(join(tmpdir(), 'gis-rs-thermal-'))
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
    await rm(path, { recursive: true, force: true }).catch(() => { this.ctx.logger.warn('Could not clear private thermal staging') })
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
    const call = this.convert(request, exec, backend)
    this.pending = call
    try { return await call } finally { delete this.pending }
  }

  private async convert(request: Request, exec: ToolRunContext, backend: { build: string }) {
    const root = this.config.workspaceRoot
    const session = exec.agent?.session
    if (!session || exec.agent.id !== session.id || session.header.cwd !== root) return fail('PATH_DENIED')
    const authorize = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== root || policy.mode === 'read-only') fail('PATH_DENIED')
    }
    authorize()
    const approvedInput = this.config.inputs.find(entry => entry.declaration.path === request.input)
    if (!approvedInput) return fail('PATH_DENIED')
    const output = request.output.slice('runs/'.length)
    const parent = join(root, 'runs')
    const approvedOutput = await stat(parent)
    if (!approvedOutput?.isDirectory() || await real(parent) !== parent) return fail('PATH_DENIED')
    if (await stat(join(parent, output))) return fail('OUTPUT_CONFLICT')
    const timeout = AbortSignal.timeout(limits.timeoutMs)
    const signal = AbortSignal.any([exec.signal, this.lifetime.signal, timeout])
    const stage = await this.stage()
    try {
      const selection = await selectProfile(request, this.config.assetRegistryRoot, signal)
      await selection.stage(join(stage, 'input'))
      const started = new Date().toISOString()
      const inputDir = join(stage, 'input')
      const declarationPath = join(inputDir, 'source.json')
      const declarationInput = await snapshot(root, approvedInput.declaration, limits.maxDeclarationBytes, declarationPath, signal)
      const declaration = await this.declaration(declarationPath, signal)
      const inputs = [{ ...declarationInput, role: 'declaration' }]
      const files: Record<string, string> = {}
      for (const role of ['temperature', 'uncertainty', 'quality', 'metadata'] as const) {
        const approved = approvedInput[role]
        if (declaration[role].path !== approved.path || declaration[role].sha256 !== approved.sha256) {
          return fail('DECLARATION_INVALID')
        }
        const isMetadata = role === 'metadata'
        const file = role + (isMetadata ? '.json' : '.tif')
        const input = await snapshot(root, approved, isMetadata ? limits.maxMetadataBytes : limits.maxRasterBytes,
          join(inputDir, file), signal)
        inputs.push({ ...input, role })
        files[role] = basename(approved.path)
      }
      const { unit, maxUncertaintyCentiK } = request
      const { window } = declaration
      await writeFile(join(inputDir, 'request.json'), jsonBytes({ unit, maxUncertaintyCentiK, window, files }),
        { flag: 'wx', mode: 0o400, signal })
      const result = await this.worker(stage, signal)
      if (result.status !== 'ok') return fail('OUTPUT_QC_FAILED')
      const { status: _status, dimensions, sourceDimensions, counts, temperatureRange, uncertaintyRange, ...identity } = result
      const pixels = window.width * window.height
      if (pixels > limits.maxPixels || dimensions[0] !== window.width || dimensions[1] !== window.height
        || sourceDimensions[0] * sourceDimensions[1] > limits.maxSourcePixels
        || window.column + window.width > sourceDimensions[0] || window.row + window.height > sourceDimensions[1]
        || temperatureRange[0] > temperatureRange[1] || uncertaintyRange[0] > uncertaintyRange[1]
        || uncertaintyRange[1] > maxUncertaintyCentiK / 100 + 0.00002
        || Object.values(counts).reduce((a, b) => a + b, 0) !== pixels) return fail('OUTPUT_QC_FAILED')
      const directory = join(stage, 'output')
      const names = (await readdir(directory)).sort()
      if (names.length !== 2 || names[0] !== 'temperature.tif' || names[1] !== 'uncertainty.tif') return fail('OUTPUT_QC_FAILED')
      const temperatureRaster = await this.tiffBytes(directory, 'temperature.tif', signal)
      const uncertaintyRaster = await this.tiffBytes(directory, 'uncertainty.tif', signal)
      const summary = {
        schema_id: 'gis-harness/landsat-temperature-result@1.0', status: 'SUCCEEDED', recipe_id: recipe,
        call_id: String(exec.callId), session_id: String(session.id),
        ...identity, quantity: selection.settings.quantity.replaceAll('-', '_').toUpperCase(), sensor: 'LANDSAT_8_OLI_TIRS', band: 'ST_B10',
        temperatureUnit: unit === 'C' ? 'degC' : 'K', uncertaintyUnit: 'K', maxUncertaintyCentiK,
        window, dimensions, sourceDimensions, coordinateAxisOrder: 'easting,northing', coordinateUnit: 'metre',
        dtype: 'Float32', noData: 'NaN', pixels, counts, temperatureRange, uncertaintyRange,
        returned: pixels, truncated: false,
        temperatureRaster: request.output + '/temperature.tif', uncertaintyRaster: request.output + '/uncertainty.tif',
        receiptRef: request.output + '/receipt.json', scienceStatus: 'UNVERIFIED',
      } as const
      const products = { 'temperature.tif': temperatureRaster, 'uncertainty.tif': uncertaintyRaster, 'summary.json': jsonBytes(summary) }
      const receipt = jsonBytes({
        ...summary, schema_id: 'gis-harness/landsat-temperature-receipt@1.0', plugin: name, plugin_version: '0.1.0', tool,
        parameters: request, declaration, ...selection.evidence, qualityPolicy: 'QA_PIXEL_FILL_FLAGS_CLEAR_THEN_ST_AND_ST_QA',
        formulas: { temperatureScale: selection.settings.temperatureScale, kelvinOffset: selection.settings.kelvinOffset,
          celsiusSubtraction: 273.15, uncertaintyScale: selection.settings.uncertaintyScale },
        ...(selection.evidence && { sensorProfile: selection.settings }),
        ...(selection.settings.quantity !== 'surface-temperature' && { uncertaintyInterpretation: 'SOURCE_QA_NOT_PROPAGATED' }),
        inputs: inputs.map(({ ref, sha256, bytes, role }) => ({ ref, sha256, bytes, role })),
        backend: { ...backend, variant: profile.variant, proj_database_sha256: profile.projDatabaseSha256 },
        execution: { state: 'completed', exitCode: 0, started_at: started, verified_at: new Date().toISOString(),
          task_id: process.env.GIS_TASK_ID ?? null, run_id: process.env.GIS_TASK_RUN_ID ?? null,
          attempt_id: process.env.GIS_TASK_ATTEMPT_ID ?? null, limits, threads: 1 },
        qc: { structural: 'PASS', gdalReadback: 'PASS', counts: 'PASS', science: 'UNVERIFIED' },
        outputs: Object.fromEntries(Object.entries(products).map(([file, bytes]) => [file, { sha256: sha(bytes), bytes: bytes.length }])),
      })
      const sources = inputs
      await this.publish(parent, approvedOutput, output, { ...products, 'receipt.json': receipt }, signal, async () => {
        authorize()
        for (const source of sources) {
          const current = await stat(source.path)
          if (!current || !sameInput(current, source.entry) || await real(source.path) !== source.path) fail('INPUT_CHANGED')
        }
      })
      if (signal.aborted) throw new ThermalError('OUTPUT_COMMITTED', summary.receiptRef)
      return summary
    } catch (error) {
      if (SandboxError.requiresInspection(error)) {
        this.uncertain = true
        throw error
      }
      if (error instanceof SandboxError && (error.code !== 'CANCELLED' || !signal.aborted)) throw error
      if (error instanceof ThermalError || error instanceof ProfileError) throw error
      if (signal.aborted) return fail(timeout.aborted && !exec.signal.aborted && !this.lifetime.signal.aborted ? 'TIMEOUT' : 'CANCELLED')
      return fail('OUTPUT_QC_FAILED')
    } finally {
      if (!this.uncertain) await this.remove(stage)
    }
  }

  private async tiffBytes(directory: string, name: string, signal: AbortSignal) {
    const path = join(directory, name)
    const entry = await stat(path)
    if (!entry?.isFile() || entry.nlink !== 1n || entry.size < 4n || entry.size > limits.maxRasterOutputBytes) {
      return fail('OUTPUT_QC_FAILED')
    }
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

/**
 * Probe the pinned local backend before registration. Disposal awaits pending worker exit.
 * @param ctx - Native DSH services required by the adapter.
 * @param config Deployment workspace and file approvals.
 * @returns A promise that resolves after registration or rejects invalid deployment or backend readiness.
 */
export async function apply(ctx: Context, config: Config) {

  const verified = configSpec.safeParse(config)
  if (!verified.success) return fail('INVALID_REQUEST')
  const runner = new Runner(ctx, verified.data)
  const backend = await runner.preflight()
  const registration = defineTool({
    name: tool,
    description: 'Decode an approved Landsat 8 surface temperature window and its uncertainty on the native grid. Uses the declared uncertainty limit and clear-pixel flags.',
    parameters: {
      ...profileFields,
      input: { type: 'string', required: true, description: 'Approved Landsat thermal declaration JSON under assets' },
      unit: { type: 'string', required: true, enum: ['K', 'C'], description: 'Surface temperature unit. Uncertainty stays in kelvins' },
      maxUncertaintyCentiK: { type: 'integer', required: true, description: 'Inclusive ST_QA limit in hundredths of a kelvin (0 to 32767)' },
      output: { type: 'string', required: true, description: 'A new runs/name in the Session workspace' },
    },
    output: { schema: { type: 'object', additionalProperties: true },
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
