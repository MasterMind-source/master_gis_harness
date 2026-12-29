/** Create a vegetation threshold proxy from authorized NDVI. */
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
import { canonicalRegistry, checkProfileReply, ProfileError, profileFields, selectProfile, type SelectedProfile } from './profiles.ts'

export const name = 'gis-rs-app-vegetation'
export const inject = ['tools', 'sessions', 'sandboxPolicy']
const tool = 'raster.forest_mask'
const recipe = 'gdal_ndvi_vegetation_proxy_v1'
const app = dirname(fileURLToPath(import.meta.url))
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
  BACKEND_FAILED: 'The isolated vegetation proxy worker failed.',
  PATH_DENIED: 'Use the approved NDVI declaration and a writable Session runs directory.',
  INVALID_REQUEST: 'Use an approved input, an explicit threshold within [-1, 1], its basis and a new runs directory.',
  DECLARATION_INVALID: 'Use a versioned physical NDVI declaration with the approved raster and QA hashes.',
  INPUT_CHANGED: 'Restore the approved input revisions.',
  INVALID_RASTER: 'Use self-contained classic GeoTIFF inputs.',
  UNSUPPORTED_GRID: 'Use a north-up projected metre grid.',
  GRID_MISMATCH: 'Use identical input dimensions, CRS, transform and pixel registration.',
  BAND_INVALID: 'Use one physical Float32 NDVI band with unit 1 and identity scaling.',
  MASK_SCHEMA_INVALID: 'Use one unscaled Byte QA band with NoData absent or 255.',
  MASK_VALUE_INVALID: 'Use QA values 0, 1 and 255.',
  NDVI_VALUE_INVALID: 'Use eligible NDVI values within [-1, 1].',
  NO_VALID_PIXELS: 'Provide at least one finite, quality-included NDVI pixel.',
  BUDGET_EXCEEDED: 'Use rasters within the configured byte and pixel limits.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The proxy mask or receipt failed local readback.',
  BUSY: 'Wait for the active vegetation proxy operation to finish.',
  TIMEOUT: 'The operation deadline expired before publication.',
  CANCELLED: 'The operation stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
class VegetationError extends Error {
  constructor(readonly code: keyof typeof errors, detail?: string) {
    super(code + ': ' + errors[code] + (detail ? ' ' + detail : ''))
  }
}
const fail = (code: keyof typeof errors): never => { throw new VegetationError(code) }

const safeRaster = /^assets\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.[tT][iI][fF](?:[fF])?$/u
const safeDeclaration = /^assets\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.json$/u
const safeRun = /^runs\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u
const label = z.string().min(1).max(400).refine(value => value === value.trim() && !/\p{Cc}/u.test(value))
const raster = z.strictObject({ path: z.string().regex(safeRaster), sha256: z.string().regex(digest) })
const approvedSpec = z.strictObject({
  declaration: z.strictObject({ path: z.string().regex(safeDeclaration), sha256: z.string().regex(digest) }),
  ndvi: raster, quality: raster,
}).refine(value => value.ndvi.path !== value.quality.path)
const configSpec = z.strictObject({
  assetRegistryRoot: z.string().refine(canonicalRegistry).optional(),
  workspaceRoot: z.string().refine(canonical), inputs: z.array(approvedSpec).min(1).max(32),
}).refine(config => new Set(config.inputs.map(entry => entry.declaration.path)).size === config.inputs.length)

/** Each approval binds the source declaration, NDVI and QA to exact hashes in one Session workspace. */
export type Config = Omit<z.infer<typeof configSpec>, 'assetRegistryRoot'> & {
  /** Registry directory for installed dataset profiles. Omit for the builtin profile. */
  assetRegistryRoot?: string
}
const fileConfig = schema.object({ path: schema.string().required(), sha256: schema.string().required() }).required()
export const Config: schema<Config> = schema.object({
  assetRegistryRoot: schema.string(),
  workspaceRoot: schema.string().required(),
  inputs: schema.array(schema.object({ declaration: fileConfig, ndvi: fileConfig, quality: fileConfig })).required(),
})
const declarationSpec = z.strictObject({
  schema_id: z.literal('gis-harness/vegetation-proxy-input@1.0'),
  quantity: z.literal('NDVI'), unit: z.literal('1'), encoding: z.literal('PHYSICAL_VALUES'),
  acquired: z.iso.datetime({ precision: 0 }), sensor: label, product: label, source: label, license: label, ndvi_method: label,
  alignmentStatus: z.literal('UNVERIFIED'),
  ndvi: raster,
  quality: z.strictObject({
    raster, source: label, encoding: z.literal('1_INCLUDE_0_EXCLUDE_255_UNKNOWN'),
  }),
}).refine(value => value.ndvi.path !== value.quality.raster.path)

const workerErrors = ['BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'INVALID_RASTER', 'UNSUPPORTED_GRID',
  'GRID_MISMATCH', 'BAND_INVALID', 'MASK_SCHEMA_INVALID', 'MASK_VALUE_INVALID', 'NDVI_VALUE_INVALID',
  'NO_VALID_PIXELS', 'BUDGET_EXCEEDED', 'OUTPUT_QC_FAILED'] as const
const finite = z.number()
const ndvi = z.number().min(-1).max(1)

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

interface OperationState {
  lifetime: AbortController
  pending?: Promise<unknown>
  uncertain: boolean
}

function createAdapter(profile: SelectedProfile['profile']) {
  const limits = profile.limits

  const threshold = z.number().min(profile.minThreshold ?? -1).max(profile.maxThreshold ?? 1)
  const requestSpec = z.strictObject({
    input: z.string().regex(safeDeclaration), threshold, threshold_basis: label, output: z.string().regex(safeRun),
  })
  type Request = z.infer<typeof requestSpec>

  const count = z.number().int().min(0).max(limits.maxPixels)

  const dimension = z.number().int().min(1).max(limits.maxDimension)

  const workerReply = z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('ready'), build: z.literal('GDAL 3.11.5 / PROJ 9.6.2 / NumPy 2.3.5') }),
    z.strictObject({ status: z.literal('error'), code: z.enum(workerErrors) }),
    z.strictObject({ status: z.literal('ok'),
      dimensions: z.tuple([dimension, dimension]), pixelCount: count,
      geotransform: z.tuple([finite, finite.positive(), z.literal(0), finite, z.literal(0), finite.negative()]),
      crsWkt: z.string().min(1).max(2048), pixelRegistration: z.enum(['Area', 'Point']),
      counts: z.strictObject({ matched: count, belowThreshold: count, qualityExcluded: count, qualityUnknown: count, invalidNDVI: count }),
      ndviRange: z.tuple([ndvi, ndvi]),
    }),
  ])

  class Runner {
    constructor(private readonly ctx: Context, private readonly config: Omit<Config, 'assetRegistryRoot'>,
      private readonly selection: SelectedProfile, private readonly state: OperationState) {}

    private async worker(stage: string, signal: AbortSignal, probe = false) {
      await this.selection.stage(join(stage, 'input'), signal)
      const stdout = await runStaged({ worker: join(app, 'backend.py'), root: join(stage, 'input'),
        output: join(stage, 'output'), args: probe ? ['--probe'] : [], request: this.selection.ticket,
        stdoutBytes: 8192 }, signal)
      const value: unknown = JSON.parse(stdout)
      checkProfileReply(value)
      const validated = workerReply.safeParse(value)
      if (!validated.success) return fail('OUTPUT_QC_FAILED')
      if (validated.data.status === 'error') return fail(validated.data.code)
      return validated.data
    }

    private async stage() {
      const stage = await mkdtemp(join(tmpdir(), 'gis-rs-app-vegetation-'))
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
      await rm(path, { recursive: true, force: true }).catch(() => {
        this.ctx.logger.warn('Could not clear private vegetation proxy staging')
      })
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
        if (!this.state.uncertain) await this.remove(stage)
      }
    }

    async execute(request: Request, exec: ToolRunContext, backend: { build: string }) {
      const root = this.config.workspaceRoot
      const session = exec.agent?.session
      if (!session || exec.agent.id !== session.id || session.header.cwd !== root) return fail('PATH_DENIED')
      const authorize = () => {
        const policy = this.ctx.sandboxPolicy.resolve({ session })
        if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== root || policy.mode === 'read-only') {
          fail('PATH_DENIED')
        }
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
      const signal = AbortSignal.any([exec.signal, this.state.lifetime.signal, timeout])
      const stage = await this.stage()
      try {
        const started = new Date().toISOString()
        const inputDir = join(stage, 'input')
        const declarationPath = join(inputDir, 'source.json')
        const declarationInput = await snapshot(root, approvedInput.declaration, limits.maxDeclarationBytes, declarationPath, signal)
        const declaration = await this.declaration(declarationPath, signal)
        const references = { ndvi: declaration.ndvi, quality: declaration.quality.raster }
        const roles = ['ndvi', 'quality'] as const
        for (const role of roles) {
          if (references[role].path !== approvedInput[role].path || references[role].sha256 !== approvedInput[role].sha256) {
            return fail('DECLARATION_INVALID')
          }
        }
        const sources = [{ ...declarationInput, role: 'declaration' }]
        for (const role of roles) {
          const input = await snapshot(root, approvedInput[role], limits.maxRasterBytes, join(inputDir, role + '.tif'), signal)
          sources.push({ ...input, role })
        }
        await writeFile(join(inputDir, 'request.json'), jsonBytes({ threshold: request.threshold }),
          { flag: 'wx', mode: 0o400, signal })
        const result = await this.worker(stage, signal)
        if (result.status !== 'ok') return fail('OUTPUT_QC_FAILED')
        const { counts, ndviRange } = result
        const evaluatedPixels = counts.matched + counts.belowThreshold
        const unassessedPixels = counts.qualityExcluded + counts.qualityUnknown + counts.invalidNDVI
        if (!evaluatedPixels || evaluatedPixels + unassessedPixels !== result.pixelCount
          || result.dimensions[0] * result.dimensions[1] !== result.pixelCount
          || ndviRange[0] > ndviRange[1] || (counts.matched > 0) !== (ndviRange[1] >= request.threshold)
          || (counts.belowThreshold > 0) !== (ndviRange[0] < request.threshold)) return fail('OUTPUT_QC_FAILED')
        const directory = join(stage, 'output')
        const mask = 'forest-mask.tif'
        const actual = await readdir(directory)
        if (actual.length !== 1 || actual[0] !== mask) return fail('OUTPUT_QC_FAILED')
        const rasterBytes = await this.tiffBytes(directory, mask, signal)
        const { status: _status, ...gridAndCounts } = result
        const summary = {
          schema_id: 'gis-harness/vegetation-proxy-result@1.0', status: 'SUCCEEDED', recipe_id: recipe,
          call_id: String(exec.callId), session_id: String(session.id),
          acquired: declaration.acquired, sensor: declaration.sensor, product: declaration.product,
          semantic: 'VEGETATION_PROXY', quantity: 'NDVI', unit: '1',
          threshold: request.threshold, thresholdBasis: request.threshold_basis, comparison: 'NDVI >= threshold',
          evaluatedPixels, unassessedPixels, fractionOfEvaluated: counts.matched / evaluatedPixels,
          codes: { belowThreshold: 0, matched: 1, unassessed: 255 }, noData: 255,
          axisOrder: 'easting,northing', coordinateUnit: 'metre', ...gridAndCounts,
          maskRaster: request.output + '/' + mask, receiptRef: request.output + '/receipt.json',
          alignmentStatus: declaration.alignmentStatus, pixelQualityEvidence: 'DECLARED_ONLY',
          scienceStatus: 'EXPLORATORY_ONLY', forestGroundTruth: 'UNVERIFIED',
        } as const
        const report = jsonBytes(summary)
        const products = { [mask]: rasterBytes, 'summary.json': report }
        const receipt = jsonBytes({
          ...summary, schema_id: 'gis-harness/vegetation-proxy-receipt@1.0', plugin: name, plugin_version: '0.1.0', tool,
          ...(this.selection.evidence && { datasetProfile: this.selection.evidence }),
          parameters: request, declaration,
          inputs: sources.map(({ ref, sha256, bytes, role }) => ({ ref, sha256, bytes, role })),
          backend: { ...backend, variant: profile.variant, proj_database_sha256: profile.projDatabaseSha256 },
          execution: { state: 'completed', exitCode: 0, started_at: started, verified_at: new Date().toISOString(), limits, threads: 1 },
          qc: { structural: 'PASS', gdalReadback: 'PASS', counts: 'PASS', science: 'UNVERIFIED' },
          outputs: Object.fromEntries(Object.entries(products).map(([file, bytes]) => [file, { sha256: sha(bytes), bytes: bytes.length }])),
        })
        await this.publish(parent, approvedOutput, output, { ...products, 'receipt.json': receipt }, signal, async () => {
          authorize()
          for (const source of sources) {
            const current = await stat(source.path)
            if (!current || !sameInput(current, source.entry) || await real(source.path) !== source.path) fail('INPUT_CHANGED')
          }
        })
        if (signal.aborted) throw new VegetationError('OUTPUT_COMMITTED', summary.receiptRef)
        return summary
      } catch (error) {
        if (SandboxError.requiresInspection(error)) {
          this.state.uncertain = true
          throw error
        }
        if (error instanceof SandboxError && (error.code !== 'CANCELLED' || !signal.aborted)) throw error
        if (error instanceof VegetationError || error instanceof ProfileError) throw error
        if (signal.aborted) {
          const timedOut = timeout.aborted && !exec.signal.aborted && !this.state.lifetime.signal.aborted
          return fail(timedOut ? 'TIMEOUT' : 'CANCELLED')
        }
        return fail('OUTPUT_QC_FAILED')
      } finally {
        if (!this.state.uncertain) await this.remove(stage)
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

  return { requestSpec, Runner }
}

/**
 * Probe the pinned local backend before registration. Disposal awaits pending worker exit.
 * @param ctx - Native DSH services required by the adapter.
 * @param config Deployment workspace and file approvals.
 * @returns A promise that resolves after registration or rejects invalid configuration or backend readiness.
 */
export async function apply(ctx: Context, config: Config) {
  const verified = configSpec.safeParse(config)
  if (!verified.success) return fail('INVALID_REQUEST')
  const state: OperationState = { lifetime: new AbortController(), uncertain: false }
  const { data: approvedConfig } = verified
  const defaults = await selectProfile({}, undefined, state.lifetime.signal)
  const baseline = createAdapter(defaults.profile)
  const backend = await new baseline.Runner(ctx, approvedConfig, defaults, state).preflight()
  const registration = defineTool({
    name: tool,
    description: 'Create an exploratory vegetation proxy from approved physical NDVI and quality rasters. ' +
      'Marks eligible pixels at or above the explicit threshold with 1 and uses 255 for unassessed pixels.',
    parameters: {
      ...profileFields,
      input: { type: 'string', required: true, description: 'Approved NDVI and quality declaration JSON under assets' },
      threshold: { type: 'number', required: true, description: 'Inclusive NDVI cutoff within [-1, 1]' },
      threshold_basis: { type: 'string', required: true, description: 'Reason for selecting the cutoff for this input' },
      output: { type: 'string', required: true, description: 'A new runs/name in the Session workspace' },
    },
    output: { schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      if (state.uncertain) return fail('OUTCOME_UNKNOWN')
      if (state.pending) return fail('BUSY')
      const { profileId, profilePack, assetSnapshotDigest, ...parameters } = args
      const run = async () => {
        const signal = AbortSignal.any([exec.signal, state.lifetime.signal])
        const selection = await selectProfile({ profileId, profilePack, assetSnapshotDigest }, approvedConfig.assetRegistryRoot, signal)
        const adapter = createAdapter(selection.profile)
        const request = adapter.requestSpec.safeParse(parameters)
        if (!request.success) return fail('INVALID_REQUEST')
        return new adapter.Runner(ctx, approvedConfig, selection, state).execute(request.data, exec, backend)
      }
      const pending = run()
      state.pending = pending
      try { return await pending } finally { delete state.pending }
    },
  })
  ctx.effect(() => {
    const unregister = ctx.tools.register(registration)
    return async () => {
      unregister()
      state.lifetime.abort()
      await state.pending?.catch(() => undefined)
    }
  })
}
