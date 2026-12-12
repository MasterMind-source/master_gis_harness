/** Decode a Landsat surface reflectance window through a pinned GDAL worker. */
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
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import profile from './backend-profile.json' with { type: 'json' }

export const name = 'gis-rs-radiometry'
export const inject = ['tools', 'sessions', 'sandboxPolicy', 'subprocess']
const tool = 'raster.radiometry.decode_surface_reflectance'
const recipe = 'landsat8_c2_sr_window_v1'
const app = dirname(fileURLToPath(import.meta.url))
const limits = profile.limits
const safeId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u
const digest = /^[a-f0-9]{64}$/u
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const jsonBytes = (value: object) => Buffer.from(JSON.stringify(value, null, 2) + '\n')
const canonical = (path: string) => isAbsolute(path) && path === resolve(path) && path !== '/'
const real = (path: string) => realpath(path).catch(() => undefined)
const sameIdentity = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameInput = (a: BigIntStats, b: BigIntStats) => sameIdentity(a, b)
  && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
const errors = {
  BACKEND_UNAVAILABLE: 'Provide the pinned Fedora 43 GDAL, PROJ and CPython runtime.',
  BACKEND_FAILED: 'The isolated reflectance decoder failed.',
  PATH_DENIED: 'Use an approved Landsat band in the writable Session workspace.',
  INVALID_REQUEST: 'Choose a registered band window and a new output name.',
  INVALID_METADATA: 'Restore the authorized USGS Landsat MTL JSON fields.',
  UNSUPPORTED_PRODUCT: 'Use Landsat 8 OLI/TIRS Collection 2 Level-2 L2SP or L2SR metadata.',
  BAND_MISMATCH: 'Use the B4 red or B5 near-infrared GeoTIFF identified by the approved MTL.',
  INVALID_CALIBRATION: 'Restore the Landsat Collection 2 reflectance scale, offset and encoded datatype.',
  INVALID_RASTER: 'Provide an encoded single-band UInt16 GeoTIFF.',
  UNSUPPORTED_GRID: 'Use a north-up Landsat 30 metre WGS 84 northern UTM grid.',
  GRID_MISMATCH: 'Restore the raster dimensions, CRS and native grid specified by the approved MTL.',
  WINDOW_OUTSIDE: 'Choose a deployment window inside the source image.',
  UNSUPPORTED_VALIDITY: 'Use the Landsat zero fill convention and no additional validity mask.',
  INPUT_CHANGED: 'Restore the approved raster and MTL revisions before retrying.',
  BUDGET_EXCEEDED: 'The input scene or approved output window exceeds the byte or pixel budget.',
  OUTPUT_CONFLICT: 'Choose an unused output name.',
  OUTPUT_QC_FAILED: 'The output GeoTIFF or receipt failed local readback.',
  BUSY: 'Wait for the active reflectance call to finish.',
  TIMEOUT: 'The decode deadline expired before publication.',
  CANCELLED: 'The decode call stopped before publication.',
  OUTCOME_UNKNOWN: 'The worker exit or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
class RadiometryError extends Error {
  constructor(readonly code: keyof typeof errors, detail?: string) {
    super(code + ': ' + errors[code] + (detail ? ' ' + detail : ''))
  }
}
const fail = (code: keyof typeof errors): never => { throw new RadiometryError(code) }

async function stat(path: string) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

const safeRaster = /^assets\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.TIF$/u
const safeMetadata = /^assets\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.json$/u
const approvedRaster = z.strictObject({ path: z.string().regex(safeRaster), sha256: z.string().regex(digest) })
const approvedMetadata = z.strictObject({ path: z.string().regex(safeMetadata), sha256: z.string().regex(digest) })
const dimension = z.number().int().min(1).max(limits.maxDimension)
const offset = z.number().int().min(0).max(limits.maxSourceDimension - 1)
const windowSpec = z.strictObject({ column: offset, row: offset, width: dimension, height: dimension })
  .refine(value => value.width * value.height <= limits.maxOutputPixels)
const dataset = z.strictObject({
  id: z.string().regex(safeId), band: z.union([z.literal(4), z.literal(5)]),
  source: z.string().min(1).max(500).regex(/^[^\p{Cc}]+$/u),
  license: z.string().min(1).max(160).regex(/^[^\p{Cc}]+$/u),
  raster: approvedRaster, metadata: approvedMetadata, window: windowSpec,
})
const configSpec = z.strictObject({
  workspaceRoot: z.string().refine(canonical),
  datasets: z.array(dataset).min(1).max(64),
}).refine(config => new Set(config.datasets.map(item => item.id)).size === config.datasets.length)

/** Each authorized dataset binds the original band, raw MTL and exact pixel window. */
export type Config = z.infer<typeof configSpec>
const fileConfig = schema.object({ path: schema.string().required(), sha256: schema.string().required() }).required()

/** Configure a canonical workspace with band and MTL paths and digests. */
export const Config: schema<Config> = schema.object({
  workspaceRoot: schema.string().required(),
  datasets: schema.array(schema.object({
    id: schema.string().required(), band: schema.union([schema.const(4), schema.const(5)]).required(),
    source: schema.string().required(), license: schema.string().required(), raster: fileConfig, metadata: fileConfig,
    window: schema.object({ column: schema.number().required(), row: schema.number().required(),
      width: schema.number().required(), height: schema.number().required() }).required(),
  })).required(),
})
const workerErrors = ['BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'INVALID_METADATA', 'UNSUPPORTED_PRODUCT',
  'INVALID_CALIBRATION', 'BAND_MISMATCH', 'UNSUPPORTED_GRID', 'GRID_MISMATCH', 'INVALID_RASTER',
  'WINDOW_OUTSIDE', 'UNSUPPORTED_VALIDITY', 'BUDGET_EXCEEDED', 'OUTPUT_QC_FAILED'] as const
const pixelCount = z.number().int().min(0).max(limits.maxOutputPixels)
const transform = z.tuple([z.number().finite(), z.literal(30), z.literal(0), z.number().finite(), z.literal(0), z.literal(-30)])
const sourceDim = z.number().int().min(2).max(limits.maxSourceDimension)
const workerReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), build: z.literal('GDAL 3.11.5 / PROJ 9.6.2 / NumPy 2.3.5') }),
  z.strictObject({ status: z.literal('error'), code: z.enum(workerErrors) }),
  z.strictObject({ status: z.literal('ok'),
    product_id: z.string().regex(/^LC08_(?:L2SP|L2SR)_\d{6}_\d{8}_\d{8}_02_T[12]$/u),
    level: z.enum(['L2SP','L2SR']), epsg: z.number().int().min(32601).max(32660),
    band: z.union([z.literal(4), z.literal(5)]), acquired_utc: z.iso.datetime(),
    source_dimensions: z.tuple([sourceDim,sourceDim]), source_geotransform: transform,
    dimensions: z.tuple([dimension,dimension]), geotransform: transform, pixel_registration: z.enum(['Area','Point']),
    valid_pixels: pixelCount, fill_pixels: pixelCount, negative_pixels: pixelCount, above_one_pixels: pixelCount,
    minimum: z.number().finite().nullable(), maximum: z.number().finite().nullable(),
  }),
])

async function snapshot(root: string, approved: { path: string, sha256: string }, budget: number, destination: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const path = join(root, approved.path)
  const entry = await stat(path)
  if (!entry?.isFile() || entry.nlink !== 1n || await real(path) !== path) return fail('PATH_DENIED')
  if (entry.size < 1n || entry.size > budget) return fail('BUDGET_EXCEEDED')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => fail('PATH_DENIED'))
  try {
    if (await real('/proc/self/fd/' + file.fd) !== path || !sameInput(entry, await file.stat({ bigint: true }))) {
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
    const validated = workerReply.safeParse(JSON.parse(reply.text))
    if (!validated.success) return fail('OUTPUT_QC_FAILED')
    if (validated.data.status === 'error') return fail(validated.data.code)
    return validated.data
  }

  private async stage() {
    const stage = await mkdtemp(join(tmpdir(), 'gis-rs-radiometry-'))
    try {
      await mkdir(join(stage, 'input'), { recursive: true, mode: 0o700 })
      await mkdir(join(stage, 'output'), { mode: 0o700 })
      return stage
    } catch (error) {
      await this.remove(stage)
      throw error
    }
  }

  private async remove(path: string) {
    await rm(path, { recursive: true, force: true }).catch(() => this.ctx.logger.warn('Could not clear private reflectance staging'))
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
    if (!session || exec.agent?.id !== session.id || session.header.cwd !== root) return fail('PATH_DENIED')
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
      const started = new Date().toISOString()
      const snapshots = [
        await snapshot(root, dataset.metadata, limits.maxMetadataBytes, join(stage,'input','source.json'), signal),
        await snapshot(root, dataset.raster, limits.maxRasterBytes, join(stage,'input','encoded.tif'), signal),
      ]
      const window = dataset.window
      await writeFile(join(stage, 'input', 'request.json'), jsonBytes({ window, band: dataset.band, asset_name: basename(dataset.raster.path) }),
        { flag: 'wx', mode: 0o400, signal })
      const result = await this.worker(stage, signal)
      if (result.status !== 'ok' || result.band !== dataset.band) return fail('OUTPUT_QC_FAILED')
      const [sw,sh] = result.source_dimensions
      const [west,pixelSize,,north] = result.source_geotransform
      const expectedTransform = [west+window.column*pixelSize,pixelSize,0,north-window.row*pixelSize,0,-pixelSize]
      if (window.column + window.width > sw || window.row + window.height > sh ||
          result.dimensions[0] !== window.width || result.dimensions[1] !== window.height ||
          result.geotransform.some((value,index) => value !== expectedTransform[index]) ||
          result.valid_pixels + result.fill_pixels !== window.width*window.height ||
          result.negative_pixels + result.above_one_pixels > result.valid_pixels ||
          (result.valid_pixels > 0
            ? result.minimum === null || result.maximum === null || result.minimum > result.maximum
            : result.minimum !== null || result.maximum !== null)) return fail('OUTPUT_QC_FAILED')
      const directory = join(stage, 'output')
      const product = join(directory, 'reflectance.tif')
      const info = await stat(product)
      if (!info?.isFile() || info.nlink !== 1n || info.size > limits.maxRasterOutputBytes
          || (await readdir(directory)).join() !== 'reflectance.tif') return fail('OUTPUT_QC_FAILED')
      const bytes = await readFile(product, { signal })
      const header = bytes.subarray(0,4).toString('hex')
      if (bytes.length !== Number(info.size) || (header !== '49492a00' && header !== '4d4d002a')) return fail('OUTPUT_QC_FAILED')
      const { status: _workerStatus, ...quality } = result
      const dest = 'runs/' + outputName
      const summary = {
        schema_id: 'gis-harness/landsat-sr-decode-result@1.0', status: 'SUCCEEDED', recipe_id: recipe,
        dataset_ref: dataset.id, session_id: String(session.id), call_id: String(exec.callId),
        window, crs: 'EPSG:' + String(result.epsg), axis_order: 'easting,northing', coordinate_unit: 'metre',
        value_kind: 'SURFACE_REFLECTANCE', value_unit: '1', output_datatype: 'Float32',
        scale: 0.0000275, offset: -0.2, source_fill_dn: 0, output_nodata: 'NaN', pixel_qa: 'NONE_APPLIED',
        ...quality, reflectance_ref: dest + '/reflectance.tif', receipt_ref: dest + '/receipt.json',
        scientific_validation: 'UNVERIFIED',
      } as const
      const report = jsonBytes(summary)
      const receipt = jsonBytes({
        ...summary, schema_id: 'gis-harness/landsat-sr-decode-receipt@1.0', plugin: name, plugin_version: '0.1.0', tool,
        source: dataset.source, license: dataset.license,
        inputs: snapshots.map(({ ref, sha256, bytes }, index) => ({ role: index ? 'encoded_band' : 'original_mtl', ref, sha256, bytes })),
        backend: { ...backend, variant: profile.variant, proj_database_sha256: profile.projDatabaseSha256 },
        execution: { state: 'completed', exitCode: 0, started_at: started, verified_at: new Date().toISOString(), limits, threads: 1 },
        qc: { structural: 'PASS', arithmetic_readback: 'PASS', pixel_qa: 'NONE_APPLIED', scientific: 'UNVERIFIED' },
        outputs: { 'reflectance.tif': { sha256: sha(bytes), bytes: bytes.length },
          'summary.json': { sha256: sha(report), bytes: report.length } },
      })
      await this.publish(parent, approved, outputName, { 'reflectance.tif': bytes, 'summary.json': report, 'receipt.json': receipt },
        signal, async () => {
          authorize()
          for (const input of snapshots) {
            const current = await stat(input.path)
            if (!current || !sameInput(current, input.entry) || await real(input.path) !== input.path) fail('INPUT_CHANGED')
          }
        })
      if (signal.aborted) throw new RadiometryError('OUTPUT_COMMITTED', summary.receipt_ref)
      return summary
    } catch (error) {
      if (error instanceof RadiometryError) throw error
      if (signal.aborted) return fail(timeout.aborted && !exec.signal.aborted && !this.lifetime.signal.aborted ? 'TIMEOUT' : 'CANCELLED')
      return fail('OUTPUT_QC_FAILED')
    } finally {
      if (!this.uncertain) await this.remove(stage)
    }
  }

  private async publish(parent: string, approved: BigIntStats, output: string,
    products: Record<string, Buffer>, signal: AbortSignal, verify: () => Promise<void>) {
    const root = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      .catch(() => fail('PATH_DENIED'))
    const held = '/proc/' + process.pid + '/fd/' + root.fd
    let stage: string | undefined
    try {
      if (!sameIdentity(await root.stat({ bigint: true }), approved) || await real(held) !== parent) return fail('PATH_DENIED')
      stage = await mkdtemp(join(held, '.gis-rs-radiometry-'))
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
        if (error instanceof RadiometryError && error.code === 'OUTPUT_CONFLICT') throw error
      }
      this.uncertain = true
      return fail('OUTCOME_UNKNOWN')
    } finally {
      if (stage && !this.uncertain) await this.remove(stage)
      await root.close()
    }
  }
}

/** Probe the pinned native backend before registering the tool, and await worker exit on disposal. */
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
    description: 'Decode an approved Landsat 8 red or near-infrared window to Float32 surface reflectance. Reports zero fill and values outside the nominal range.',
    parameters: {
      dataset_ref: { type: 'string', required: true, description: 'Operator-approved Landsat band, MTL and pixel window' },
      output_name: { type: 'string', required: true, description: 'An unused directory name under Session runs' },
    },
    output: { schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute(args, exec) {
      if (Object.keys(args).length !== 2) return fail('INVALID_REQUEST')
      return runner.execute(args.dataset_ref, args.output_name, exec, backend)
    },
  })
  ctx.effect(() => {
    const unregister = ctx.tools.register(registration)
    return async () => { unregister(); await runner.dispose() }
  })
}
