/** Publish separate numeric validity and declared QA rasters. */
import type { Context } from '@deepseek-ai/cordis'
import schema from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import profile from './backend-profile.json' with { type: 'json' }

export const name = 'gis-rs-quality'
export const inject = ['tools', 'sessions', 'sandboxPolicy', 'subprocess']
const tool = 'raster.quality_mask'
const recipe = 'gdal_declared_quality_v1'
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
  BACKEND_FAILED: 'The isolated mask worker failed.',
  PATH_DENIED: 'Use approved assets and a writable Session runs directory.',
  INVALID_REQUEST: 'Use authorized GeoTIFF paths, distinct one-based bands, and a new runs directory.',
  QA_ENCODING_REQUIRED: 'Provide qaMask, its approved qaSource, and encoding 1_INCLUDE_0_EXCLUDE_255_UNKNOWN together.',
  QA_SCHEMA_INVALID: 'Use a single Byte QA band with identity scaling and NoData absent or 255.',
  QA_VALUE_INVALID: 'Use QA pixels with values 1, 0, or 255.',
  BAND_INVALID: 'Select real-valued numeric bands with embedded NoData or internal GDAL masks.',
  INVALID_RASTER: 'Use a self-contained classic GeoTIFF.',
  UNSUPPORTED_GRID: 'Use a declared north-up projected metre grid.',
  CRS_MISMATCH: 'Use identical input and QA coordinate reference systems.',
  GRID_MISMATCH: 'Use QA with the same dimensions, transform and pixel registration.',
  INPUT_CHANGED: 'Restore the approved input revisions before retrying.',
  BUDGET_EXCEEDED: 'Use inputs within the supported asset, raster and band-pixel limits.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'A mask, count or receipt failed local readback.',
  BUSY: 'Wait for the active mask operation to finish.',
  TIMEOUT: 'The operation deadline expired before publication.',
  CANCELLED: 'The mask operation stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
class QualityError extends Error {
  constructor(readonly code: keyof typeof errors, detail?: string) {
    super(code + ': ' + errors[code] + (detail ? ' ' + detail : ''))
  }
}
const fail = (code: keyof typeof errors): never => { throw new QualityError(code) }

const encoding = '1_INCLUDE_0_EXCLUDE_255_UNKNOWN'
const safeRaster = /^assets\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.[tT][iI][fF](?:[fF])?$/u
const safeRun = /^runs\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u
const label = z.string().min(1).max(500).refine(value => value === value.trim() && !/\p{Cc}/u.test(value))
const bandIndex = z.number().int().min(1).max(32)
const bands = z.array(bandIndex).min(1).max(8).refine(indices => new Set(indices).size === indices.length)
const asset = z.strictObject({
  path: z.string().regex(safeRaster), sha256: z.string().regex(digest),
  source: label, license: label, qaSource: label.nullish(),
})
const requestSpec = z.strictObject({
  input: z.string().regex(safeRaster), output: z.string().regex(safeRun), bands,
  qaMask: z.string().regex(safeRaster).optional(), qaEncoding: label.optional(), qaSource: label.optional(),
})
type Request = z.infer<typeof requestSpec>
const configSpec = z.strictObject({
  workspaceRoot: z.string().refine(canonical), assets: z.array(asset).min(1).max(64),
}).refine(config => new Set(config.assets.map(item => item.path)).size === config.assets.length)

/** Deployment inputs identify authorized files and bind the source label of each declared QA asset. */
export interface Config {
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Input assets available to this deployment. */
  assets: Array<{
    /** Path of the registered input. */
    path: string
    /** Expected SHA-256 digest of the input bytes. */
    sha256: string
    /** Origin recorded for this registration. */
    source: string
    /** Terms governing use of the asset. */
    license: string
    /** Qa source specified by the data provider. */
    qaSource?: string | null }>
}

export const Config: schema<Config> = schema.object({
  workspaceRoot: schema.string().required(),
  assets: schema.array(schema.object({
    path: schema.string().required(), sha256: schema.string().required(),
    source: schema.string().required(), license: schema.string().required(), qaSource: schema.string(),
  })).required(),
})
const workerErrors = ['BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'INVALID_RASTER', 'BAND_INVALID', 'QA_SCHEMA_INVALID',
  'QA_VALUE_INVALID', 'UNSUPPORTED_GRID', 'CRS_MISMATCH', 'GRID_MISMATCH', 'BUDGET_EXCEEDED', 'OUTPUT_QC_FAILED'] as const
const count = z.number().int().min(0).max(limits.maxPixels)
const dimension = z.number().int().min(1).max(limits.maxDimension)
const finite = z.number()
const states = z.strictObject({ included: count, excluded: count, unknown: count })
const bandCounts = z.strictObject({
  band: bandIndex, datatype: z.enum(['Byte', 'UInt16', 'Int16', 'UInt32', 'Int32', 'Float32', 'Float64']),
  noDataValue: z.string().max(40).nullable(), maskFlags: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(8)]),
  valid: count, noData: count, nonfinite: count, masked: count, qaAmongNumericValid: states,
})
const workerReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), build: z.literal('GDAL 3.11.5 / PROJ 9.6.2 / NumPy 2.3.5') }),
  z.strictObject({ status: z.literal('error'), code: z.enum(workerErrors) }),
  z.strictObject({ status: z.literal('ok'),
    dimensions: z.tuple([dimension, dimension]), pixelCount: count,
    geotransform: z.tuple([finite, finite.positive(), z.literal(0), finite, z.literal(0), finite.negative()]),
    crsWkt: z.string().min(1).max(2048), pixelRegistration: z.enum(['Area', 'Point']),
    qualityCounts: states, bandCounts: z.array(bandCounts).min(1).max(8),
  }),
])

const sumStates = (counts: z.infer<typeof states>) => counts.included + counts.excluded + counts.unknown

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
    if (await real('/proc/self/fd/' + String(file.fd)) !== path || !sameInput(entry, await file.stat({ bigint: true }))) {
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

  constructor(private readonly ctx: Context, private readonly config: z.infer<typeof configSpec>) {}

  private async local(argv: string[], cwd: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const handle = this.ctx.subprocess.spawn({ argv, cwd, signal, graceMs: 100, env: {},
      stdio: { stdin: 'ignore', stdout: { maxBytes: 8192 }, stderr: { maxBytes: 8192 } } })
    const [done, exited] = await Promise.allSettled([handle.done, handle.waitForExit()])
    if (exited.status !== 'fulfilled' || !exited.value) {
      handle.terminate()
      this.uncertain = true
      return fail('OUTCOME_UNKNOWN')
    }
    signal.throwIfAborted()
    const out = handle.collected.stdout?.readFrom(0)
    if (done.status !== 'fulfilled' || !out || out.lossy) return fail('BACKEND_FAILED')
    return { code: done.value.exitCode, text: out.text }
  }

  private async worker(stage: string, signal: AbortSignal, probe = false) {
    const reply = await this.local([
      '/usr/bin/bwrap', '--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib64', '/lib64', '--symlink', 'usr/lib', '/lib',
      '--dev', '/dev', '--proc', '/proc', '--size', String(32_000_000), '--tmpfs', '/tmp',
      '--ro-bind', join(stage, 'input'), '/input',
      '--bind', join(stage, 'output'), '/output',
      '--ro-bind', join(app, 'backend.py'), '/backend.py',
      '--ro-bind', join(app, 'backend-profile.json'), '/backend-profile.json',
      '--clearenv', '--setenv', 'HOME', '/tmp', '--setenv', 'LC_ALL', 'C.UTF-8',
      '--setenv', 'PROJ_NETWORK', 'OFF', '--setenv', 'PROJ_DATA', '/usr/share/proj',
      '--setenv', 'GDAL_PAM_ENABLED', 'NO', '--setenv', 'GDAL_DISABLE_READDIR_ON_OPEN', 'EMPTY_DIR',
      '--setenv', 'GDAL_CONFIG_FILE', '/dev/null', '--setenv', 'GDAL_DRIVER_PATH', 'disable',
      '--setenv', 'OMP_NUM_THREADS', '1', '--setenv', 'OPENBLAS_NUM_THREADS', '1',
      '--chdir', '/tmp', '/usr/bin/python3', '-I', '-S', '-B', '/backend.py', ...(probe ? ['--probe'] : []),
    ], stage, signal)
    if (reply.code !== 0) return fail('BACKEND_FAILED')
    const value: unknown = JSON.parse(reply.text)
    const validated = workerReply.safeParse(value)
    if (!validated.success) return fail('OUTPUT_QC_FAILED')
    if (validated.data.status === 'error') return fail(validated.data.code)
    return validated.data
  }

  private async stage() {
    const stage = await mkdtemp(join(tmpdir(), 'gis-rs-quality-'))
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
    await rm(path, { recursive: true, force: true }).catch(() => { this.ctx.logger.warn('Could not clear private quality mask staging') })
  }

  async preflight() {
    if (await real(this.config.workspaceRoot) !== this.config.workspaceRoot
      || !(await stat(this.config.workspaceRoot))?.isDirectory()) return fail('PATH_DENIED')
    await Promise.all(['/usr/bin/bwrap', '/usr/bin/mv'].map(path => this.ctx.subprocess.resolveExecutable(path)))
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
    const call = this.inspect(request, exec, backend)
    this.pending = call
    try { return await call } finally { delete this.pending }
  }

  private async inspect(request: Request, exec: ToolRunContext, backend: { build: string }) {
    const root = this.config.workspaceRoot
    const session = exec.agent?.session
    if (!session || exec.agent.id !== session.id || session.header.cwd !== root) return fail('PATH_DENIED')
    const authorize = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== root || policy.mode === 'read-only') fail('PATH_DENIED')
    }
    authorize()
    const numeric = this.config.assets.find(item => item.path === request.input && item.qaSource == null)
    if (!numeric) return fail('PATH_DENIED')
    if (request.qaMask ? request.qaEncoding !== encoding || !request.qaSource :
      request.qaEncoding !== undefined || request.qaSource !== undefined) return fail('QA_ENCODING_REQUIRED')
    const qa = this.config.assets.find(item => item.path === request.qaMask)
    if (request.qaMask && !qa?.qaSource) return fail('PATH_DENIED')
    if (qa && qa.qaSource !== request.qaSource) return fail('QA_ENCODING_REQUIRED')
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
      const snapshots = [{
        ...await snapshot(root, numeric, limits.maxRasterBytes, join(inputDir, 'numeric.tif'), signal),
        role: 'numeric_source', source: numeric.source, license: numeric.license,
      }]
      if (qa) snapshots.push({
        ...await snapshot(root, qa, limits.maxRasterBytes, join(inputDir, 'quality.tif'), signal),
        role: 'quality_mask', source: qa.source, license: qa.license,
      })
      await writeFile(join(inputDir, 'request.json'), jsonBytes({ bands: request.bands, hasQuality: Boolean(qa) }),
        { flag: 'wx', mode: 0o400, signal })
      const result = await this.worker(stage, signal)
      if (result.status !== 'ok') return fail('OUTPUT_QC_FAILED')
      const pixels = result.dimensions[0] * result.dimensions[1]
      if (pixels !== result.pixelCount || pixels * request.bands.length > limits.maxBandPixels
        || sumStates(result.qualityCounts) !== pixels || (!qa && result.qualityCounts.unknown !== pixels)
        || result.bandCounts.length !== request.bands.length || result.bandCounts.some((band, index) =>
        band.band !== request.bands[index] || band.valid + band.noData + band.nonfinite + band.masked !== pixels
          || sumStates(band.qaAmongNumericValid) !== band.valid
          || band.qaAmongNumericValid.included > result.qualityCounts.included
          || band.qaAmongNumericValid.excluded > result.qualityCounts.excluded
          || band.qaAmongNumericValid.unknown > result.qualityCounts.unknown)) return fail('OUTPUT_QC_FAILED')
      const directory = join(stage, 'output')
      const products = ['numeric-valid.tif', 'quality-state.tif'] as const
      const actual = (await readdir(directory)).sort()
      if (actual.length !== products.length || products.some((name, index) => actual[index] !== name)) return fail('OUTPUT_QC_FAILED')
      const numericMask = await this.maskBytes(directory, products[0], signal)
      const qualityMask = await this.maskBytes(directory, products[1], signal)
      const { status: _status, ...gridAndCounts } = result
      const numericValidityPrecedence = ['NODATA', 'NONFINITE', 'MASKED', 'VALID']
      const summary = {
        schema_id: 'gis-harness/quality-mask-result@1.0', status: 'SUCCEEDED', recipe_id: recipe,
        call_id: String(exec.callId), session_id: String(session.id), ...gridAndCounts,
        axisOrder: 'easting,northing', coordinateUnit: 'metre',
        numericValidMask: request.output + '/numeric-valid.tif', qualityStateMask: request.output + '/quality-state.tif',
        receiptRef: request.output + '/receipt.json',
        qualityEvidence: qa ? 'DECLARED_ONLY' : 'NO_QA_UNKNOWN',
        qaEncoding: qa ? encoding : null, qaSource: qa?.qaSource ?? null, scientificValidation: 'UNVERIFIED',
        numericValidityPrecedence,
      } as const
      const report = jsonBytes(summary)
      const outputFiles = { 'numeric-valid.tif': numericMask, 'quality-state.tif': qualityMask, 'summary.json': report }
      const receipt = jsonBytes({
        ...summary, schema_id: 'gis-harness/quality-mask-receipt@1.0', plugin: name, plugin_version: '0.1.0', tool,
        parameters: request, inputs: snapshots.map(({ ref, sha256, bytes, role, source, license }) =>
          ({ ref, sha256, bytes, role, source, license })),
        backend: { ...backend, variant: profile.variant, proj_database_sha256: profile.projDatabaseSha256 },
        execution: { state: 'completed', exitCode: 0, started_at: started, verified_at: new Date().toISOString(), limits, threads: 1 },
        qc: { structural: 'PASS', gdalReadback: 'PASS', counts: 'PASS', science: 'UNVERIFIED' },
        outputs: Object.fromEntries(Object.entries(outputFiles).map(([name, bytes]) => [name, { sha256: sha(bytes),
          bytes: bytes.length }])),
      })
      await this.publish(parent, approved, output, { ...outputFiles, 'receipt.json': receipt }, signal, async () => {
        authorize()
        for (const input of snapshots) {
          const current = await stat(input.path)
          if (!current || !sameInput(current, input.entry) || await real(input.path) !== input.path) fail('INPUT_CHANGED')
        }
      })
      if (signal.aborted) throw new QualityError('OUTPUT_COMMITTED', summary.receiptRef)
      return summary
    } catch (error) {
      if (error instanceof QualityError) throw error
      if (signal.aborted) return fail(timeout.aborted && !exec.signal.aborted && !this.lifetime.signal.aborted ? 'TIMEOUT' : 'CANCELLED')
      return fail('OUTPUT_QC_FAILED')
    } finally {
      if (!this.uncertain) await this.remove(stage)
    }
  }

  private async maskBytes(directory: string, name: string, signal: AbortSignal) {
    const path = join(directory, name)
    const info = await stat(path)
    if (!info?.isFile() || info.nlink !== 1n || info.size < 4n || info.size > limits.maxRasterOutputBytes) return fail('OUTPUT_QC_FAILED')
    const bytes = await readFile(path, { signal })
    const magic = bytes.subarray(0, 4).toString('hex')
    if (bytes.length !== Number(info.size) || (magic !== '49492a00' && magic !== '4d4d002a')) return fail('OUTPUT_QC_FAILED')
    return bytes
  }

  private async publish(parent: string, approved: BigIntStats, output: string,
    products: Record<string, Buffer>, signal: AbortSignal, verify: () => Promise<void>) {
    const root = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      .catch(() => fail('PATH_DENIED'))
    const held = '/proc/' + String(process.pid) + '/fd/' + String(root.fd)
    let stage: string | undefined
    try {
      if (!sameIdentity(await root.stat({ bigint: true }), approved) || await real(held) !== parent) return fail('PATH_DENIED')
      stage = await mkdtemp(join(held, '.gis-rs-quality-'))
      const staged = await stat(stage)
      if (!staged) return fail('OUTPUT_QC_FAILED')
      for (const [name, bytes] of Object.entries(products)) {
        const file = join(stage, name)
        await writeFile(file, bytes, { flag: 'wx', mode: 0o600, signal })
        if (!(await readFile(file, { signal })).equals(bytes)) return fail('OUTPUT_QC_FAILED')
      }
      const target = join(held, output)
      await verify()
      if (await real(held) !== parent) return fail('PATH_DENIED')
      if (await stat(target)) return fail('OUTPUT_CONFLICT')
      signal.throwIfAborted()
      // Once exclusive rename starts, wait for its result before settling cancellation.
      try {
        const result = await this.local(['/usr/bin/mv', '--no-copy', '--update=none-fail', '-T', '--', stage, target],
          parent, AbortSignal.timeout(limits.timeoutMs))
        const atTarget = await stat(target)
        if (result.code === 0 && atTarget?.isDirectory() && sameIdentity(staged, atTarget) && await real(held) === parent) return
        if (result.code !== 0 && atTarget && !sameIdentity(staged, atTarget)) return fail('OUTPUT_CONFLICT')
      } catch (error) {
        if (error instanceof QualityError && error.code === 'OUTPUT_CONFLICT') throw error
      }
      this.uncertain = true
      return fail('OUTCOME_UNKNOWN')
    } finally {
      if (stage && !this.uncertain) await this.remove(stage)
      await root.close()
    }
  }
}

/** Probe the local backend before registering the tool. Disposal awaits pending worker exit. */
export async function apply(ctx: Context, config: Config) {
  if (process.platform !== 'linux' || process.arch !== 'x64' || !(ctx.subprocess instanceof LocalSubprocessRuntime)) {
    return fail('BACKEND_UNAVAILABLE')
  }
  const verified = configSpec.safeParse(config)
  if (!verified.success) return fail('INVALID_REQUEST')
  const runner = new Runner(ctx, verified.data)
  const backend = await runner.preflight()
  const registration = defineTool({
    name: tool,
    description: 'Write separate numeric-valid and three-state quality masks for approved GeoTIFF bands. Quality is unknown without an approved QA mask.',
    parameters: {
      input: { type: 'string', required: true, description: 'Operator-approved numeric GeoTIFF under assets' },
      output: { type: 'string', required: true, description: 'A new runs/name in the Session workspace' },
      bands: { type: 'array', items: { type: 'number' }, required: true, description: 'Distinct one-based source bands in output order' },
      qaMask: { type: 'string', description: 'Optional approved same-grid Byte QA GeoTIFF under assets' },
      qaEncoding: { type: 'string', description: 'Use 1_INCLUDE_0_EXCLUDE_255_UNKNOWN when supplying qaMask' },
      qaSource: { type: 'string', description: 'Exact operator-approved source label for qaMask' },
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
