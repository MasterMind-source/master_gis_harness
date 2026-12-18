/** Compute a fixed spectral index from declared, authorized reflectance. */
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

export const name = 'gis-rs-spectral'
export const inject = ['tools', 'sessions', 'sandboxPolicy', 'subprocess']
const tool = 'raster.spectral_index'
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
  BACKEND_FAILED: 'The isolated spectral index worker failed.',
  PATH_DENIED: 'Use the approved GeoTIFF and a writable Session runs directory.',
  INVALID_REQUEST: 'Request NDWI_MCFEETERS with green and nir or ndvi with red and nir and a new output.',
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
const safeRaster = /^assets\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.[tT][iI][fF](?:[fF])?$/u
const safeDeclaration = /^assets\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.json$/u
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
  assets: z.array(z.strictObject({
    path: z.string().regex(safeRaster), sha256: z.string().regex(digest),
    declaration: z.strictObject({ path: z.string().regex(safeDeclaration), sha256: z.string().regex(digest) }),
  })).min(1).max(64),
}).refine(config => new Set(config.assets.map(asset => asset.path)).size === config.assets.length)

/** Deployment approval binds the bytes of a GeoTIFF and its matching reflectance declaration. */
export type Config = z.infer<typeof configSpec>

export const Config: schema<Config> = schema.object({
  workspaceRoot: schema.string().required(),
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

async function stat(path: string) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function snapshot(root: string, approved: { path: string; sha256: string }, budget: number,
  destination: string, signal: AbortSignal) {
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
    const value: unknown = JSON.parse(reply.text)
    const validated = workerReply.safeParse(value)
    if (!validated.success) return fail('OUTPUT_QC_FAILED')
    if (validated.data.status === 'error') return fail(validated.data.code)
    return validated.data
  }

  private async stage() {
    const stage = await mkdtemp(join(tmpdir(), 'gis-rs-spectral-'))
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
    await rm(path, { recursive: true, force: true }).catch(() => { this.ctx.logger.warn('Could not clear private spectral index staging') })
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
    const asset = this.config.assets.find(item => item.path === request.input)
    if (!asset) return fail('PATH_DENIED')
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
      const declarationPath = join(inputDir, 'reflectance.json')
      const declared = await snapshot(root, asset.declaration, limits.maxDeclarationBytes, declarationPath, signal)
      const declaration = await this.declaration(declarationPath, signal)
      if (declaration.raster_ref !== asset.path || declaration.raster_sha256 !== asset.sha256) return fail('DECLARATION_INVALID')
      const ndvi = request.index === 'ndvi'
      const visibleBand = request.index === 'ndvi'
        ? ('red' in declaration.roles && declaration.roles.red.band === request.bandMap.red)
        : ('green' in declaration.roles && declaration.roles.green.band === request.bandMap.green)
      if (!visibleBand || declaration.roles.nir.band !== request.bandMap.nir) return fail('BAND_INVALID')
      const numeric = await snapshot(root, asset, limits.maxRasterBytes, join(inputDir, 'reflectance.tif'), signal)
      await writeFile(join(inputDir, 'request.json'), jsonBytes({ index: request.index, bandMap: request.bandMap }),
        { flag: 'wx', mode: 0o400, signal })
      const result = await this.worker(stage, signal)
      if (result.status !== 'ok') return fail('OUTPUT_QC_FAILED')
      const pixels = result.dimensions[0] * result.dimensions[1]
      const { valid, invalidInput, nearZeroDenominator, outsideNominal } = result.counts
      if (pixels !== result.pixelCount || valid + invalidInput + nearZeroDenominator !== pixels
        || outsideNominal > valid || Object.values(result.inputCounts).some(band =>
        band.valid + band.noData + band.nonfinite + band.masked !== pixels
          || band.outsideNominal > band.valid || valid + nearZeroDenominator > band.valid)
        || (valid ? result.minimum === null || result.maximum === null || result.minimum > result.maximum
          : result.minimum !== null || result.maximum !== null)) return fail('OUTPUT_QC_FAILED')
      const directory = join(stage, 'output')
      const filename = ndvi ? 'ndvi.tif' : 'ndwi.tif'
      const raster = join(directory, filename)
      const entry = await stat(raster)
      const products = await readdir(directory)
      if (products.length !== 1 || products[0] !== filename
        || !entry?.isFile() || entry.nlink !== 1n || entry.size < 4n || entry.size > limits.maxRasterOutputBytes) return fail('OUTPUT_QC_FAILED')
      const bytes = await readFile(raster, { signal })
      const magic = bytes.subarray(0, 4).toString('hex')
      if (bytes.length !== Number(entry.size) || (magic !== '49492a00' && magic !== '4d4d002a')) return fail('OUTPUT_QC_FAILED')
      const { status: _status, ...gridAndCounts } = result
      const summary = {
        schema_id: 'gis-harness/spectral-index-result@1.0', status: 'SUCCEEDED', recipe_id: ndvi ? 'gdal_ndvi_v1' : 'gdal_mcfeeters_ndwi_v1',
        call_id: String(exec.callId), session_id: String(session.id),
        index: request.index, formulaVersion: ndvi ? 'ndvi-v1' : formulaVersion,
        formula: ndvi ? '(nir - red) / (nir + red)' : '(green - nir) / (green + nir)',
        denominatorMinimum, axisOrder: 'easting,northing', coordinateUnit: 'metre',
        unit: '1', outputDatatype: 'Float32', outputNoData: 'NaN',
        roles: declaration.roles, ...gridAndCounts,
        indexRaster: request.output + '/' + filename, receiptRef: request.output + '/receipt.json',
        pixelQA: 'UNVERIFIED', scientificValidation: 'UNVERIFIED',
      } as const
      const report = jsonBytes(summary)
      const receipt = jsonBytes({
        ...summary, schema_id: 'gis-harness/spectral-index-receipt@1.0', plugin: name, plugin_version: '0.1.0', tool,
        parameters: request, declaration, inputs: [numeric, declared].map(({ ref, sha256, bytes }, index) =>
          ({ ref, sha256, bytes, role: index ? 'reflectance_declaration' : 'physical_reflectance' })),
        backend: { ...backend, variant: profile.variant, proj_database_sha256: profile.projDatabaseSha256 },
        execution: { state: 'completed', exitCode: 0, started_at: started, verified_at: new Date().toISOString(), limits, threads: 1 },
        qc: { structural: 'PASS', gdalReadback: 'PASS', counts: 'PASS', science: 'UNVERIFIED' },
        outputs: { [filename]: { sha256: sha(bytes), bytes: bytes.length },
          'summary.json': { sha256: sha(report), bytes: report.length } },
      })
      await this.publish(parent, approved, output, { [filename]: bytes, 'summary.json': report, 'receipt.json': receipt },
        signal, async () => {
          authorize()
          for (const input of [numeric, declared]) {
            const current = await stat(input.path)
            if (!current || !sameInput(current, input.entry) || await real(input.path) !== input.path) fail('INPUT_CHANGED')
          }
        })
      if (signal.aborted) throw new SpectralError('OUTPUT_COMMITTED', summary.receiptRef)
      return summary
    } catch (error) {
      if (error instanceof SpectralError) throw error
      if (signal.aborted) return fail(timeout.aborted && !exec.signal.aborted && !this.lifetime.signal.aborted ? 'TIMEOUT' : 'CANCELLED')
      return fail('OUTPUT_QC_FAILED')
    } finally {
      if (!this.uncertain) await this.remove(stage)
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

  private async publish(parent: string, approved: BigIntStats, output: string,
    products: Record<string, Buffer>, signal: AbortSignal, verify: () => Promise<void>) {
    const root = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      .catch(() => fail('PATH_DENIED'))
    const held = '/proc/' + String(process.pid) + '/fd/' + String(root.fd)
    let stage: string | undefined
    try {
      if (!sameIdentity(await root.stat({ bigint: true }), approved) || await real(held) !== parent) return fail('PATH_DENIED')
      stage = await mkdtemp(join(held, '.gis-rs-spectral-'))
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
        if (error instanceof SpectralError && error.code === 'OUTPUT_CONFLICT') throw error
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
    description: 'Compute NDVI or McFeeters NDWI from approved physical reflectance. Returns an index raster and a receipt.',
    parameters: {
      input: { type: 'string', required: true, description: 'Operator-approved physical reflectance GeoTIFF under assets' },
      index: { type: 'string', required: true, description: 'Use ndvi or NDWI_MCFEETERS' },
      bandMap: { type: 'object', required: true, additionalProperties: false, description: 'Approved one-based band indices by role',
        properties: { green: { type: 'number' }, red: { type: 'number' }, nir: { type: 'number', required: true } } },
      formulaVersion: { type: 'string', description: 'Required mcfeeters-1996-v1 for NDWI. Optional ndvi-v1 for NDVI.' },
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
