/** Combine approved SoilGrids SOC concentrations on their native grid. */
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

export const name = 'gis-rs-app-soil'
export const inject = ['tools', 'sessions', 'sandboxPolicy', 'subprocess']
const tool = 'soil.soilgrids.soc_depth_mean'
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
  BACKEND_UNAVAILABLE: 'Provide the pinned Linux GDAL, PROJ, NumPy and CPython runtime.',
  BACKEND_FAILED: 'The isolated SoilGrids worker failed.',
  PATH_DENIED: 'Use an approved SoilGrids SOC declaration and a writable Session runs directory.',
  INVALID_REQUEST: 'Use an approved declaration and a bounded native pixel window.',
  DECLARATION_INVALID: 'Bind the three SoilGrids mean depth files to their approved paths, units and hashes.',
  INPUT_CHANGED: 'Restore the approved input revisions.',
  INVALID_RASTER: 'Use a self-contained GeoTIFF or BigTIFF.',
  GRID_INVALID: 'Use the native SoilGrids 250 metre Interrupted Goode Homolosine grid.',
  GRID_MISMATCH: 'Use three layers with the declared identical dimensions, origin and CRS.',
  BAND_INVALID: 'Use one unscaled signed Int16 concentration band with NoData -32768 and its implicit mask.',
  WINDOW_OUTSIDE: 'Keep the entire pixel window inside the original common tile.',
  NO_COMPLETE_PROFILE: 'Choose a window containing at least one pixel with all three depth intervals.',
  VALUE_INVALID: 'Use nonnegative concentration codes up to 10000 dg/kg and the declared NoData sentinel.',
  BUDGET_EXCEEDED: 'Use a smaller approved layer tile.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The concentration raster or coverage statistics failed local readback.',
  BUSY: 'Wait for the active operation to finish.',
  TIMEOUT: 'The operation deadline expired before publication.',
  CANCELLED: 'The operation stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
class SoilError extends Error {
  constructor(readonly code: keyof typeof errors, detail?: string) {
    super(code + ': ' + errors[code] + (detail ? ' ' + detail : ''))
  }
}
const fail = (code: keyof typeof errors): never => { throw new SoilError(code) }

const safeRaster = /^assets\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.tif$/u
const safeDeclaration = /^assets\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.json$/u
const safeRun = /^runs\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u
const label = z.string().min(1).max(400).refine(value => value === value.trim() && !/\p{Cc}/u.test(value))
const position = z.number().int().min(0).max(limits.maxDimension - 1)
const dimension = z.number().int().min(1).max(limits.maxDimension)
const requestSpec = z.strictObject({
  input: z.string().regex(safeDeclaration), column: position, row: position, width: dimension, height: dimension,
  output: z.string().regex(safeRun),
})
type Request = z.infer<typeof requestSpec>
const hash = z.string().regex(digest)
const raster = z.strictObject({ path: z.string().regex(safeRaster), sha256: hash })
const distinct = (entries: { path: string }[]) => new Set(entries.map(item => item.path)).size === entries.length
const approvedSpec = z.strictObject({
  declaration: z.strictObject({ path: z.string().regex(safeDeclaration), sha256: hash }),
  layers: z.array(raster).length(profile.layers.length).refine(distinct),
})
const configSpec = z.strictObject({
  workspaceRoot: z.string().refine(canonical), inputs: z.array(approvedSpec).min(1).max(32),
}).refine(config => distinct(config.inputs.map(entry => entry.declaration)))

/** Layer files and the declaration are bound to exact paths and digests in one Session workspace. */
export type Config = z.infer<typeof configSpec>
const fileConfig = schema.object({ path: schema.string().required(), sha256: schema.string().required() }).required()
export const Config: schema<Config> = schema.object({
  workspaceRoot: schema.string().required(),
  inputs: schema.array(schema.object({ declaration: fileConfig, layers: schema.array(fileConfig).required() })).required(),
})
const easting = z.number().min(-21000000).max(21000000)
const northing = z.number().min(-9000000).max(9000000)
const declarationSpec = z.strictObject({
  schema_id: z.literal('gis-harness/soilgrids-soc-input@1.0'),
  product: z.literal('SOILGRIDS250M_2_0_0'), property: z.literal('soc'),
  statistic: z.literal('mean'), inputUnit: z.literal('dg/kg'),
  attribution: label, license: z.literal('CC-BY-4.0'),
  tile: z.string().regex(/^tileSG-[0-9]{3}-[0-9]{3}_[1-4]-[1-4]$/u),
  grid: z.strictObject({ width: dimension, height: dimension, easting, northing }),
  layers: z.array(raster.extend({
    depth: z.enum(['0-5', '5-15', '15-30']), source: z.url().max(400).refine(value => /^(https:\/\/|urn:)/u.test(value)),
  })).length(profile.layers.length).refine(distinct),
}).refine(value => value.layers.every((layer, index) => layer.depth === (profile.layers[index] ?? fail('OUTPUT_QC_FAILED')).depth
  && layer.path.endsWith('/soc_' + layer.depth + 'cm_mean/' + value.tile + '.tif')))

const workerErrors = ['BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'INVALID_RASTER', 'GRID_INVALID', 'GRID_MISMATCH',
  'BAND_INVALID', 'WINDOW_OUTSIDE', 'NO_COMPLETE_PROFILE', 'VALUE_INVALID', 'OUTPUT_QC_FAILED'] as const
const count = z.number().int().min(0).max(limits.maxDimension ** 2)
const concentration = z.number().min(0).max(1000)
const resultSpec = z.strictObject({
  status: z.literal('ok'),
  geotransform: z.tuple([easting, z.literal(250), z.literal(0), northing, z.literal(0), z.literal(-250)]),
  sourceWkt: z.string().min(100).max(3000),
  supportCounts: z.tuple([count, count, count, count.min(1)]),
  layerValidPixels: z.tuple([count, count, count]),
  minimumGramsPerKg: concentration, maximumGramsPerKg: concentration, meanGramsPerKg: concentration,
})
const workerReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), build: z.literal('GDAL 3.11.5 / PROJ 9.6.2 / NumPy 2.3.5') }),
  z.strictObject({ status: z.literal('error'), code: z.enum(workerErrors) }),
  resultSpec,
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
      '--setenv', 'GDAL_CONFIG_FILE', '/dev/null', '--setenv', 'GDAL_DRIVER_PATH', 'disable', '--setenv', 'GTIFF_FORCE_RGBA', 'NO',
      '--setenv', 'OMP_NUM_THREADS', '1', '--setenv', 'OPENBLAS_NUM_THREADS', '1',
      '--chdir', '/tmp', '/usr/bin/python3', '-I', '-S', '-B', '/backend.py', ...(probe ? ['--probe'] : []),
    ], stage, signal)
    if (reply.code !== 0) return fail('BACKEND_FAILED')
    let value: unknown
    try { value = JSON.parse(reply.text) } catch { return fail('OUTPUT_QC_FAILED') }
    const validated = workerReply.safeParse(value)
    if (!validated.success) return fail('OUTPUT_QC_FAILED')
    if (validated.data.status === 'error') return fail(validated.data.code)
    return validated.data
  }

  private async stage() {
    const stage = await mkdtemp(join(tmpdir(), 'gis-rs-app-soil-'))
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
    await rm(path, { recursive: true, force: true }).catch(() => { this.ctx.logger.warn('Could not clear private soil staging') })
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
    const call = this.extract(request, exec, backend)
    this.pending = call
    try { return await call } finally { delete this.pending }
  }

  private async extract(request: Request, exec: ToolRunContext, backend: { build: string }) {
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
      const started = new Date().toISOString()
      const inputDir = join(stage, 'input')
      const declarationPath = join(inputDir, 'source.json')
      const declarationInput = await snapshot(root, approvedInput.declaration, limits.maxDeclarationBytes, declarationPath, signal)
      const declaration = await this.declaration(declarationPath, signal)
      const { layers, property, product, tile, grid, attribution, inputUnit, statistic } = declaration
      const sources = [{ ...declarationInput, role: 'declaration' }]
      for (const [index, layer] of layers.entries()) {
        const approved = (approvedInput.layers[index] ?? fail('OUTPUT_QC_FAILED'))
        if (layer.path !== approved.path || layer.sha256 !== approved.sha256) return fail('DECLARATION_INVALID')
        const source = await snapshot(root, approved, limits.maxInputBytes, join(inputDir, 'layer-' + String(index) + '.tif'), signal)
        sources.push({ ...source, role: 'soc-' + layer.depth + 'cm' })
      }
      const { column, row, width, height } = request
      const window = { column, row, width, height }
      await writeFile(join(inputDir, 'request.json'), jsonBytes({ tile, grid, window, attribution }),
        { flag: 'wx', mode: 0o400, signal })
      const result = await this.worker(stage, signal)
      if (result.status !== 'ok') return fail('OUTPUT_QC_FAILED')
      const pixels = width * height
      this.validateStats(result, pixels, grid.easting + 250 * column, grid.northing - 250 * row)
      const directory = join(stage, 'output')
      const files = await readdir(directory)
      if (files.length !== 1 || files[0] !== 'soc_0-30cm_mean.tif') return fail('OUTPUT_QC_FAILED')
      const image = await this.rasterBytes(directory, signal)
      const { status: _status, sourceWkt, ...data } = result
      const completePixels = data.supportCounts[3]
      const summary = {
        schema_id: 'gis-harness/soilgrids-soc-result@1.0', status: 'SUCCEEDED', recipe_id: recipe,
        call_id: String(exec.callId), session_id: String(session.id), product, property, statistic, tile, window, ...data,
        coordinateReference: 'IGH_WGS84_ELLIPSOID', axisOrder: 'easting,northing', coordinateUnit: 'metre',
        pixelRegistration: 'Area', depthStartCm: 0, depthEndCm: 30,
        layerThicknessCm: profile.layers.map(layer => layer.thicknessCm), inputUnit, outputUnit: 'g/kg',
        weighting: 'THICKNESS_ONLY', evidenceType: 'MODELED_CONCENTRATION', pixels, completePixels,
        noDataPixels: pixels - completePixels, completeFraction: completePixels / pixels,
        sourceNoDataValue: -32768, outputNoDataValue: -9999,
        rasterRef: request.output + '/soc_0-30cm_mean.tif', receiptRef: request.output + '/receipt.json',
        scienceStatus: 'UNVERIFIED',
      } as const
      const products = { 'soc_0-30cm_mean.tif': image, 'summary.json': jsonBytes(summary) }
      const receipt = jsonBytes({
        ...summary, schema_id: 'gis-harness/soilgrids-soc-receipt@1.0', plugin: name, plugin_version: '0.1.0', tool,
        parameters: request, declaration, sourceWkt, supportRule: 'ALL_THREE_LAYERS',
        inputs: sources.map(({ ref, sha256, bytes, role }) => ({ ref, sha256, bytes, role })),
        backend: { ...backend, variant: profile.variant, proj_database_sha256: profile.projDatabaseSha256 },
        execution: { state: 'completed', exitCode: 0, started_at: started, verified_at: new Date().toISOString(),
          task_id: process.env.GIS_TASK_ID ?? null, run_id: process.env.GIS_TASK_RUN_ID ?? null,
          attempt_id: process.env.GIS_TASK_ATTEMPT_ID ?? null, limits, threads: 1 },
        qc: { structural: 'PASS', rasterReadback: 'PASS', conservation: 'PASS', science: 'UNVERIFIED' },
        outputs: Object.fromEntries(Object.entries(products).map(([file, bytes]) => [file, { sha256: sha(bytes), bytes: bytes.length }])),
      })

      await this.publish(parent, approvedOutput, output, { ...products, 'receipt.json': receipt }, signal, async () => {
        authorize()
        for (const source of sources) {
          const current = await stat(source.path)
          if (!current || !sameInput(current, source.entry) || await real(source.path) !== source.path) fail('INPUT_CHANGED')
        }
      })
      if (signal.aborted) throw new SoilError('OUTPUT_COMMITTED', summary.receiptRef)
      return summary
    } catch (error) {
      if (error instanceof SoilError) throw error
      if (signal.aborted) return fail(timeout.aborted && !exec.signal.aborted && !this.lifetime.signal.aborted ? 'TIMEOUT' : 'CANCELLED')
      return fail('OUTPUT_QC_FAILED')
    } finally {
      if (!this.uncertain) await this.remove(stage)
    }
  }

  private validateStats(result: z.infer<typeof resultSpec>, pixels: number, easting: number, northing: number) {
    const { supportCounts, layerValidPixels, minimumGramsPerKg, maximumGramsPerKg, meanGramsPerKg, geotransform } = result
    const rounding = 4 * Number.EPSILON * Math.max(1, maximumGramsPerKg)
    if (supportCounts.reduce((sum, count) => sum + count, 0) !== pixels
      || supportCounts.reduce((sum, count, layers) => sum + count * layers, 0) !== layerValidPixels.reduce((sum, count) => sum + count, 0)
      || layerValidPixels.some(count => count > pixels || count < supportCounts[3])
      || geotransform[0] !== easting || geotransform[3] !== northing
      || meanGramsPerKg < minimumGramsPerKg - rounding || meanGramsPerKg > maximumGramsPerKg + rounding) {
      return fail('OUTPUT_QC_FAILED')
    }
  }

  private async rasterBytes(directory: string, signal: AbortSignal) {
    const path = join(directory, 'soc_0-30cm_mean.tif')
    const entry = await stat(path)
    if (!entry?.isFile() || entry.nlink !== 1n || entry.size > limits.maxRasterOutputBytes) return fail('OUTPUT_QC_FAILED')
    const bytes = await readFile(path, { signal })
    if (bytes.length !== Number(entry.size) || bytes.length < 8 || bytes.readUInt32LE(0) !== 0x002a4949) {
      return fail('OUTPUT_QC_FAILED')
    }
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
    const root = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      .catch(() => fail('PATH_DENIED'))
    const held = '/proc/' + String(process.pid) + '/fd/' + String(root.fd)
    let stage: string | undefined
    try {
      if (!sameIdentity(await root.stat({ bigint: true }), approved) || await real(held) !== parent) return fail('PATH_DENIED')
      stage = await mkdtemp(join(held, '.gis-rs-app-soil-'))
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
        if (error instanceof SoilError && error.code === 'OUTPUT_CONFLICT') throw error
      }
      this.uncertain = true
      return fail('OUTCOME_UNKNOWN')
    } finally {
      if (stage && !this.uncertain) await this.remove(stage)
      await root.close()
    }
  }
}

/**
 * Probe the pinned local backend before registration. Disposal awaits pending worker exit.
 * @param ctx Native DSH context with Session, policy, tools and subprocess services.
 * @param config Deployment workspace and file approvals.
 * @returns A promise that resolves after registration or rejects invalid deployment or backend readiness.
 */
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
    description: 'Combine three approved SoilGrids 2.0 mean SOC layers into a native 0–30 cm thickness-weighted concentration with complete-depth support.',
    parameters: {
      input: { type: 'string', required: true, description: 'Approved SoilGrids SOC declaration JSON under assets' },
      column: { type: 'integer', required: true, description: 'Zero-based source column from the left' },
      row: { type: 'integer', required: true, description: 'Zero-based source row from the top' },
      width: { type: 'integer', required: true, description: 'Window width from 1 to 450 native pixels' },
      height: { type: 'integer', required: true, description: 'Window height from 1 to 450 native pixels' },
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
