/** Partition approved NDVI into connected raster objects. */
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

export const name = 'gis-rs-segmentation'
export const inject = ['tools', 'sessions', 'sandboxPolicy', 'subprocess']
const tool = 'raster.segment_regions'
const recipe = 'gdal_ndvi_region_components_v1'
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
  BACKEND_FAILED: 'The isolated segmentation worker failed.',
  PATH_DENIED: 'Use the approved NDVI declaration and a writable Session runs directory.',
  INVALID_REQUEST: 'Use an approved declaration, 4 or 8 quantization levels and a new runs directory.',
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
  BUDGET_EXCEEDED: 'Use inputs within the raster and object-count limits.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The label raster, tables or receipt failed local readback.',
  BUSY: 'Wait for the active segmentation operation to finish.',
  TIMEOUT: 'The operation deadline expired before publication.',
  CANCELLED: 'The operation stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
class SegmentationError extends Error {
  constructor(readonly code: keyof typeof errors, detail?: string) {
    super(code + ': ' + errors[code] + (detail ? ' ' + detail : ''))
  }
}
const fail = (code: keyof typeof errors): never => { throw new SegmentationError(code) }

const safeRaster = /^assets\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.[tT][iI][fF](?:[fF])?$/u
const safeDeclaration = /^assets\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.json$/u
const safeRun = /^runs\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u
const label = z.string().min(1).max(400).refine(value => value === value.trim() && !/\p{Cc}/u.test(value))
const levels = z.union([z.literal(4), z.literal(8)])
const requestSpec = z.strictObject({
  input: z.string().regex(safeDeclaration), levels, output: z.string().regex(safeRun),
})
type Request = z.infer<typeof requestSpec>
const raster = z.strictObject({ path: z.string().regex(safeRaster), sha256: z.string().regex(digest) })
const approvedSpec = z.strictObject({
  declaration: z.strictObject({ path: z.string().regex(safeDeclaration), sha256: z.string().regex(digest) }),
  ndvi: raster, quality: raster,
}).refine(value => value.ndvi.path !== value.quality.path)
const configSpec = z.strictObject({
  workspaceRoot: z.string().refine(canonical), inputs: z.array(approvedSpec).min(1).max(32),
}).refine(config => new Set(config.inputs.map(entry => entry.declaration.path)).size === config.inputs.length)

/** Each approval binds the source declaration, NDVI and QA to exact hashes in one Session workspace. */
export type Config = z.infer<typeof configSpec>
const fileConfig = schema.object({ path: schema.string().required(), sha256: schema.string().required() }).required()
export const Config: schema<Config> = schema.object({
  workspaceRoot: schema.string().required(),
  inputs: schema.array(schema.object({ declaration: fileConfig, ndvi: fileConfig, quality: fileConfig })).required(),
})
const declarationSpec = z.strictObject({
  schema_id: z.literal('gis-harness/ndvi-region-input@1.0'),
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
    sourceCounts: z.strictObject({ eligible: count, qualityExcluded: count, qualityUnknown: count, invalidNDVI: count }),
    objectCount: z.number().int().min(1).max(limits.maxObjects),
    largestObjectPixels: count.min(1),
    adjacencyCount: z.number().int().min(0).max(limits.maxPixels * 2),
    sharedEdgeCount: z.number().int().min(0).max(limits.maxPixels * 2),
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
    const stage = await mkdtemp(join(tmpdir(), 'gis-rs-segmentation-'))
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
    await rm(path, { recursive: true, force: true }).catch(() => { this.ctx.logger.warn('Could not clear private segmentation staging') })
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
    const call = this.segment(request, exec, backend)
    this.pending = call
    try { return await call } finally { delete this.pending }
  }

  private async segment(request: Request, exec: ToolRunContext, backend: { build: string }) {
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
      await writeFile(join(inputDir, 'request.json'), jsonBytes({ levels: request.levels }),
        { flag: 'wx', mode: 0o400, signal })
      const result = await this.worker(stage, signal)
      if (result.status !== 'ok') return fail('OUTPUT_QC_FAILED')
      const { sourceCounts, objectCount, largestObjectPixels, adjacencyCount, sharedEdgeCount } = result
      const [width, height] = result.dimensions
      const assignedPixels = sourceCounts.eligible
      const inGridEdges = (width - 1) * height + (height - 1) * width
      if (width * height !== result.pixelCount || Object.values(sourceCounts).reduce((a, b) => a + b, 0) !== result.pixelCount
        || objectCount > assignedPixels || largestObjectPixels + objectCount - 1 > assignedPixels
        || largestObjectPixels * objectCount < assignedPixels || adjacencyCount > sharedEdgeCount
        || sharedEdgeCount > inGridEdges || Boolean(adjacencyCount) !== Boolean(sharedEdgeCount)) return fail('OUTPUT_QC_FAILED')
      const directory = join(stage, 'output')
      const expected = ['adjacency.csv', 'objects.csv', 'segments.tif']
      const actual = (await readdir(directory)).sort()
      if (actual.length !== expected.length || actual.some((file, index) => file !== expected[index])) return fail('OUTPUT_QC_FAILED')
      const segments = await this.tiffBytes(directory, 'segments.tif', signal)
      const objects = await this.csvBytes(directory, 'objects.csv', 'object_id,quantization_bin,pixel_count,first_row,first_column',
        objectCount, /^\d+,\d+,\d+,\d+,\d+$/u, signal)
      const adjacency = await this.csvBytes(directory, 'adjacency.csv', 'object_id_a,object_id_b,shared_edge_count',
        adjacencyCount, /^\d+,\d+,\d+$/u, signal)
      const { status: _status, ...gridAndCounts } = result
      const summary = {
        schema_id: 'gis-harness/ndvi-region-result@1.0', status: 'SUCCEEDED', recipe_id: recipe,
        call_id: String(exec.callId), session_id: String(session.id),
        acquired: declaration.acquired, sensor: declaration.sensor, product: declaration.product,
        method: 'QUANTIZED_NDVI_CONNECTED_REGIONS', sourceQuantity: 'NDVI', connectivity: 4,
        quantization: { levels: request.levels, minimum: -1, maximum: 1,
          interiorEdges: Array.from({ length: request.levels - 1 }, (_, index) => 2 * (index + 1) / request.levels - 1),
          upperEndpointIncluded: true, interval: 'lower inclusive, upper exclusive except the last bin' },
        idOrder: 'FIRST_CELL_ROW_MAJOR', idScope: 'PER_RESULT', adjacencyPolicy: 'SHARED_CELL_EDGES',
        noData: 0, assignedPixels, unassignedPixels: result.pixelCount - assignedPixels,
        axisOrder: 'easting,northing', coordinateUnit: 'metre', ...gridAndCounts,
        segmentRaster: request.output + '/segments.tif', objectsTable: request.output + '/objects.csv',
        adjacencyTable: request.output + '/adjacency.csv', receiptRef: request.output + '/receipt.json',
        alignmentStatus: declaration.alignmentStatus, pixelQualityEvidence: 'DECLARED_ONLY',
        scienceStatus: 'EXPLORATORY_ONLY',
      } as const
      const report = jsonBytes(summary)
      const products = { 'segments.tif': segments, 'objects.csv': objects, 'adjacency.csv': adjacency, 'summary.json': report }
      const receipt = jsonBytes({
        ...summary, schema_id: 'gis-harness/ndvi-region-receipt@1.0', plugin: name, plugin_version: '0.1.0', tool,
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
      if (signal.aborted) throw new SegmentationError('OUTPUT_COMMITTED', summary.receiptRef)
      return summary
    } catch (error) {
      if (error instanceof SegmentationError) throw error
      if (signal.aborted) return fail(timeout.aborted && !exec.signal.aborted && !this.lifetime.signal.aborted ? 'TIMEOUT' : 'CANCELLED')
      return fail('OUTPUT_QC_FAILED')
    } finally {
      if (!this.uncertain) await this.remove(stage)
    }
  }

  private async csvBytes(directory: string, file: string, header: string, count: number, rowFormat: RegExp, signal: AbortSignal) {
    const path = join(directory, file)
    const entry = await stat(path)
    if (!entry?.isFile() || entry.nlink !== 1n || entry.size > limits.maxCsvBytes) return fail('OUTPUT_QC_FAILED')
    const bytes = await readFile(path, { signal })
    const rows = bytes.toString('latin1').split('\n')
    if (bytes.length !== Number(entry.size) || rows.shift() !== header || rows.pop() !== ''
      || rows.length !== count || rows.some(row => !rowFormat.test(row))) return fail('OUTPUT_QC_FAILED')
    return bytes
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
    const root = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      .catch(() => fail('PATH_DENIED'))
    const held = '/proc/' + String(process.pid) + '/fd/' + String(root.fd)
    let stage: string | undefined
    try {
      if (!sameIdentity(await root.stat({ bigint: true }), approved) || await real(held) !== parent) return fail('PATH_DENIED')
      stage = await mkdtemp(join(held, '.gis-rs-segmentation-'))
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
        if (error instanceof SegmentationError && error.code === 'OUTPUT_CONFLICT') throw error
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
    description: 'Segment approved physical NDVI into four-connected regions of equal quantization bin. Returns run-local object IDs, object sizes and adjacency by shared cell edges.',
    parameters: {
      input: { type: 'string', required: true, description: 'Approved NDVI and quality declaration JSON under assets' },
      levels: { type: 'integer', required: true, enum: [4,8], description: 'Number of equal-width NDVI bins: 4 or 8' },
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
