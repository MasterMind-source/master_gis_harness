/** Prepare a reference mask from authorized categorical labels. */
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

export const name = 'gis-rs-classification'
export const inject = ['tools', 'sessions', 'sandboxPolicy', 'subprocess']
const tool = 'raster.reference_mask.prepare'
const version = '0.2.0'
const recipe = 'gdal_reference_mask_v1'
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
  BACKEND_FAILED: 'The isolated reference-mask worker failed.',
  PATH_DENIED: 'Use the approved GeoTIFF and a writable Session runs directory.',
  INVALID_REQUEST: 'Use DECLARED_GEOTIFF_REFERENCE with an approved inputRaster and new outputDir.',
  DECLARATION_INVALID: 'Use the approved versioned label declaration for this exact input raster.',
  CLASS_MAP_INVALID: 'Use disjoint source codes and declared target class codes in range.',
  CLASS_VALUE_UNDECLARED: 'Explicitly map or declare unknown every unmasked input class.',
  CLASS_SCHEMA_MISMATCH: 'Use labels with the same class schema, codes and labels.',
  GRID_MISMATCH: 'Use aligned rasters with the same CRS, dimensions, transform, and pixel registration.',
  REGION_INVALID: 'Use disjoint, uniquely named windows bound to the approved inputs.',
  REGION_OUTSIDE: 'Keep comparison windows inside the raster grid.',
  NODATA_MISMATCH: 'Match the declaration sourceNoData to the GeoTIFF.',
  INPUT_CHANGED: 'Restore the approved GeoTIFF and declaration revisions.',
  INVALID_RASTER: 'Use a self-contained classic GeoTIFF.',
  UNSUPPORTED_GRID: 'Use a north-up geographic degree or projected metre grid.',
  BAND_INVALID: 'Use one unscaled Byte, UInt16, or Int16 categorical band with supported GDAL validity.',
  BUDGET_EXCEEDED: 'Use inputs within the configured byte and pixel limits.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The reference mask, class schema or receipt failed local readback.',
  BUSY: 'Wait for the active reference mask operation to finish.',
  TIMEOUT: 'The operation deadline expired before publication.',
  CANCELLED: 'The reference mask operation stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
class ReferenceMaskError extends Error {
  constructor(readonly code: keyof typeof errors, detail?: string) {
    super(code + ': ' + errors[code] + (detail ? ' ' + detail : ''))
  }
}
const fail = (code: keyof typeof errors): never => { throw new ReferenceMaskError(code) }

const sourceType = 'DECLARED_GEOTIFF_REFERENCE'
const safeRaster = /^assets\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.[tT][iI][fF](?:[fF])?$/u
const safeDeclaration = /^assets\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.json$/u
const safeRun = /^runs\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u
const label = z.string().min(1).max(500).refine(value => value === value.trim() && !/\p{Cc}/u.test(value))
const requestSpec = z.strictObject({
  inputRaster: z.string().regex(safeRaster), outputDir: z.string().regex(safeRun), sourceType: z.literal(sourceType),
})
type Request = z.infer<typeof requestSpec>
const digestDeclaration = z.strictObject({ path: z.string().regex(safeDeclaration), sha256: z.string().regex(digest) })
const assetSpec = z.strictObject({
  path: z.string().regex(safeRaster), sha256: z.string().regex(digest), declaration: digestDeclaration,
})
const caseId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u)
const agreementCase = z.strictObject({
  id: caseId, reference: assetSpec, candidate: assetSpec, regions: digestDeclaration,
})
const configSpec = z.strictObject({
  workspaceRoot: z.string().refine(canonical), assets: z.array(assetSpec).max(64),
  agreementCases: z.array(agreementCase).max(32).nullish(),
}).refine((config) => {
  const cases = config.agreementCases ?? []
  return config.assets.length + cases.length > 0
    && new Set(config.assets.map(asset => asset.path)).size === config.assets.length
    && new Set(cases.map(entry => entry.id)).size === cases.length
})

/** Approve reference preparation inputs and optional pixel agreement cases. */
export interface Config {
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Input assets available to this deployment. */
  assets: Array<z.infer<typeof assetSpec>>
  /** Registered cases for checking agreement between engines. */
  agreementCases?: Array<z.infer<typeof agreementCase>> | null
}
const declarationConfig = schema.object({ path: schema.string().required(), sha256: schema.string().required() }).required()
const assetConfig = schema.object({
  path: schema.string().required(), sha256: schema.string().required(), declaration: declarationConfig,
}).required()
export const Config: schema<Config> = schema.object({
  workspaceRoot: schema.string().required(),
  assets: schema.array(assetConfig).required(),
  agreementCases: schema.array(schema.object({
    id: schema.string().required(), reference: assetConfig, candidate: assetConfig, regions: declarationConfig,
  })),
})

const sourceCode = z.number().int().min(-32768).max(65535)
const classCode = z.number().int().min(1).max(254)
const declarationSpec = z.strictObject({
  schema_id: z.literal('gis-harness/reference-label-input@1.0'),
  raster_ref: z.string().regex(safeRaster), raster_sha256: z.string().regex(digest),
  source: label, sourceTime: label, sourceVersion: label, license: label, attribution: label,
  classSchema: z.strictObject({
    id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u),
    version: z.string().regex(/^\d{1,4}\.\d{1,4}\.\d{1,4}$/u),
  }),
  sourceNoData: sourceCode.nullable(),
  classes: z.array(z.strictObject({ code: classCode, label })).min(1).max(32),
  classMap: z.array(z.strictObject({ sourceValue: sourceCode, classCode })).min(1).max(64),
  unknownValues: z.array(sourceCode).max(64),
})
type Declaration = z.infer<typeof declarationSpec>

function verifyMap(declaration: Declaration) {
  const codes = new Set(declaration.classes.map(entry => entry.code))
  const labels = new Set(declaration.classes.map(entry => entry.label))
  const destination = new Set(declaration.classMap.map(entry => entry.classCode))
  const sources = [...declaration.classMap.map(entry => entry.sourceValue), ...declaration.unknownValues]
  if (declaration.sourceNoData !== null) sources.push(declaration.sourceNoData)
  if (codes.size !== declaration.classes.length || labels.size !== declaration.classes.length
    || destination.size !== codes.size || [...destination].some(code => !codes.has(code))
    || new Set(sources).size !== sources.length) fail('CLASS_MAP_INVALID')
}

const workerErrors = ['BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'INVALID_RASTER', 'UNSUPPORTED_GRID', 'BAND_INVALID',
  'NODATA_MISMATCH', 'CLASS_MAP_INVALID', 'CLASS_VALUE_UNDECLARED', 'GRID_MISMATCH', 'REGION_OUTSIDE', 'BUDGET_EXCEEDED', 'OUTPUT_QC_FAILED'] as const
const count = z.number().int().min(0).max(limits.maxPixels)
const dimension = z.number().int().min(1).max(limits.maxDimension)
const finite = z.number()
const workerReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), build: z.literal('GDAL 3.11.5 / PROJ 9.6.2 / NumPy 2.3.5') }),
  z.strictObject({ status: z.literal('error'), code: z.enum(workerErrors) }),
  z.strictObject({ status: z.literal('agreement') }),
  z.strictObject({ status: z.literal('ok'),
    dimensions: z.tuple([dimension, dimension]), pixelCount: count,
    geotransform: z.tuple([finite, finite.positive(), z.literal(0), finite, z.literal(0), finite.negative()]),
    crsWkt: z.string().min(1).max(2048), coordinateUnit: z.enum(['degree', 'metre']),
    pixelRegistration: z.enum(['Area', 'Point']), sourceDatatype: z.enum(['Byte', 'UInt16', 'Int16']),
    counts: z.strictObject({ mapped: count, unknown: count, sourceNoData: count, sourceMasked: count }),
    classCounts: z.array(z.strictObject({ code: classCode, pixels: count })).min(1).max(32),
  }),
])

const agreementTool = 'raster.classification.agreement'
const agreementRequest = z.strictObject({ caseRef: caseId, outputDir: z.string().regex(safeRun) })
type AgreementRequest = z.infer<typeof agreementRequest>
const portableRaster = new RegExp(
  String.raw`^(?:assets|runs)\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}`
  + String.raw`[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.[tT][iI][fF](?:[fF])?$`, 'u',
)
const preparedLabels = z.strictObject({
  schema_id: z.literal('gis-harness/reference-label-raster@1.0'),
  raster_ref: z.string().regex(portableRaster), raster_sha256: z.string().regex(digest),
  classSchema: declarationSpec.shape.classSchema, classes: declarationSpec.shape.classes,
  noData: z.literal(0), unknown: z.literal(255),
  source: label, sourceTime: label, sourceVersion: label, license: label, attribution: label,
  scientificValidation: z.literal('UNVERIFIED'),
}).refine(item => new Set(item.classes.map(entry => entry.code)).size === item.classes.length
  && new Set(item.classes.map(entry => entry.label)).size === item.classes.length)
const regionOffset = z.number().int().min(0).max(limits.maxDimension - 1)
const regionSpec = z.strictObject({ id: caseId, column: regionOffset, row: regionOffset, width: dimension, height: dimension })
const regionsSpec = z.strictObject({
  schema_id: z.literal('gis-harness/label-agreement-regions@1.0'),
  reference_sha256: z.string().regex(digest), candidate_sha256: z.string().regex(digest),
  regions: z.array(regionSpec).min(1).max(limits.maxRegions),
})
type Region = z.infer<typeof regionSpec>
const comparisonGrid = z.strictObject({
  dimensions: z.tuple([dimension, dimension]),
  geotransform: z.tuple([finite, finite.positive(), z.literal(0), finite, z.literal(0), finite.negative()]),
  crsWkt: z.string().min(1).max(2048), coordinateUnit: z.enum(['degree', 'metre']), pixelRegistration: z.enum(['Area', 'Point']),
})
const matricesSpec = z.strictObject({
  grid: comparisonGrid,
  regions: z.array(z.strictObject({ id: caseId, excludedNoData: count, excludedUnknown: count,
    matrix: z.array(z.array(count).min(1).max(32)).min(1).max(32) })).min(1).max(limits.maxRegions),
})

function overlapping(regions: Region[]) {
  return regions.some((left, index) => regions.slice(index + 1).some(right =>
    left.id === right.id || (left.column < right.column + right.width && right.column < left.column + left.width
      && left.row < right.row + right.height && right.row < left.row + left.height)))
}

function matrixStats(matrix: number[][], excludedNoData: number, excludedUnknown: number) {
  let paired = 0
  let matching = 0
  for (const [row, cells] of matrix.entries()) {
    matching += (cells[row] ?? fail('OUTPUT_QC_FAILED'))
    paired += cells.reduce((sum, value) => sum + value, 0)
  }
  return { paired, matching, different: paired - matching, excludedNoData, excludedUnknown,
    agreement: paired ? matching / paired : null }
}

function summarizeMatrices(result: z.infer<typeof matricesSpec>, regions: Region[], labels: Array<{ code: number; label: string }>) {
  const size = labels.length
  const overallMatrix = Array.from({ length: size }, () => Array<number>(size).fill(0))
  let missing = 0
  let unknown = 0
  if (result.regions.length !== regions.length) return fail('OUTPUT_QC_FAILED')
  const details = result.regions.map(({ id, matrix, excludedNoData, excludedUnknown }, index) => {
    const region = (regions[index] ?? fail('OUTPUT_QC_FAILED'))
    if (id !== region.id || matrix.length !== size || matrix.some(row => row.length !== size)) return fail('OUTPUT_QC_FAILED')
    const stats = matrixStats(matrix, excludedNoData, excludedUnknown)
    if (stats.paired + excludedNoData + excludedUnknown !== region.width * region.height) return fail('OUTPUT_QC_FAILED')
    missing += excludedNoData
    unknown += excludedUnknown
    for (const [row, values] of matrix.entries()) {
      const totals = overallMatrix[row] ?? fail('BACKEND_FAILED')
      for (const [column, value] of values.entries()) totals[column] = (totals[column] ?? fail('BACKEND_FAILED')) + value
    }
    return { ...region, ...stats, matrix }
  })
  const byClass = labels.map(({ code }, index) => {
    const referencePixels = (overallMatrix[index] ?? fail('OUTPUT_QC_FAILED')).reduce((sum, value) => sum + value, 0)
    const candidatePixels = overallMatrix.reduce((sum, row) => sum + (row[index] ?? fail('OUTPUT_QC_FAILED')), 0)
    const matching = overallMatrix[index]?.[index] ?? fail('BACKEND_FAILED')
    return { code, referencePixels, candidatePixels, matching,
      referenceAgreement: referencePixels ? matching / referencePixels : null,
      candidateAgreement: candidatePixels ? matching / candidatePixels : null }
  })
  return { overall: matrixStats(overallMatrix, missing, unknown), overallMatrix, regions: details, byClass }
}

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

type OutputScope = {
  root: string
  stage: string
  signal: AbortSignal
  sessionId: string
  started: string
  commit: (products: Record<string, Buffer>, inputs: Array<Awaited<ReturnType<typeof snapshot>>>, receiptRef: string) => Promise<void>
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

  private async worker(stage: string, signal: AbortSignal, mode: 'probe' | 'agreement' | 'prepare' = 'prepare') {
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
      '--chdir', '/tmp', '/usr/bin/python3', '-I', '-S', '-B', '/backend.py', ...(mode === 'prepare' ? [] : ['--' + mode]),
    ], stage, signal)
    if (reply.code !== 0) return fail('BACKEND_FAILED')
    const value: unknown = JSON.parse(reply.text)
    const validated = workerReply.safeParse(value)
    if (!validated.success) return fail('OUTPUT_QC_FAILED')
    if (validated.data.status === 'error') return fail(validated.data.code)
    return validated.data
  }

  private async stage() {
    const stage = await mkdtemp(join(tmpdir(), 'gis-rs-classification-'))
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
    await rm(path, { recursive: true, force: true }).catch(() => { this.ctx.logger.warn('Could not clear private reference mask staging') })
  }

  async preflight() {
    if (await real(this.config.workspaceRoot) !== this.config.workspaceRoot
      || !(await stat(this.config.workspaceRoot))?.isDirectory()) return fail('PATH_DENIED')
    await Promise.all(['/usr/bin/bwrap', '/usr/bin/mv'].map(path => this.ctx.subprocess.resolveExecutable(path)))
    const stage = await this.stage()
    try {
      const reply = await this.worker(stage, AbortSignal.timeout(limits.timeoutMs), 'probe')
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
    return this.runOutput(request.outputDir, exec,
      () => this.config.assets.find(item => item.path === request.inputRaster) ?? fail('PATH_DENIED'),
      async (asset, { root, stage, signal, sessionId, started, commit }) => {
        const inputDir = join(stage, 'input')
        const declarationPath = join(inputDir, 'labels.json')
        const declared = await snapshot(root, asset.declaration, limits.maxDeclarationBytes, declarationPath, signal)
        const declaration = await this.declaration(declarationPath, signal)
        if (declaration.raster_ref !== asset.path || declaration.raster_sha256 !== asset.sha256) return fail('DECLARATION_INVALID')
        verifyMap(declaration)
        const numeric = await snapshot(root, asset, limits.maxRasterBytes, join(inputDir, 'classes.tif'), signal)
        const result = await this.worker(stage, signal)
        if (result.status !== 'ok') return fail('OUTPUT_QC_FAILED')
        const pixels = result.dimensions[0] * result.dimensions[1]
        const { mapped, unknown, sourceNoData, sourceMasked } = result.counts
        if (pixels !== result.pixelCount || mapped + unknown + sourceNoData + sourceMasked !== pixels
          || result.classCounts.length !== declaration.classes.length
          || result.classCounts.some((entry, index) => entry.code !== declaration.classes[index]?.code)
          || result.classCounts.reduce((total, entry) => total + entry.pixels, 0) !== mapped) return fail('OUTPUT_QC_FAILED')
        const directory = join(stage, 'output')
        const raster = join(directory, 'reference-mask.tif')
        const entry = await stat(raster)
        const products = await readdir(directory)
        if (products.length !== 1 || products[0] !== 'reference-mask.tif'
          || !entry?.isFile() || entry.nlink !== 1n || entry.size < 4n || entry.size > limits.maxRasterOutputBytes) return fail('OUTPUT_QC_FAILED')
        const bytes = await readFile(raster, { signal })
        const magic = bytes.subarray(0, 4).toString('hex')
        if (bytes.length !== Number(entry.size) || (magic !== '49492a00' && magic !== '4d4d002a')) return fail('OUTPUT_QC_FAILED')
        const { status: _status, ...gridAndCounts } = result
        const summary = {
          schema_id: 'gis-harness/reference-mask-result@1.0', status: 'SUCCEEDED', recipe_id: recipe,
          call_id: String(exec.callId), session_id: sessionId,
          sourceType, classSchema: declaration.classSchema,
          axisOrder: result.coordinateUnit === 'degree' ? 'longitude,latitude' : 'easting,northing',
          outputDatatype: 'Byte', outputNoData: 0, outputUnknown: 255, ...gridAndCounts,
          referenceMask: request.outputDir + '/reference-mask.tif', classLabelsRef: request.outputDir + '/classes.json',
          receiptRef: request.outputDir + '/receipt.json',
          labelsEvidence: 'DECLARED_REFERENCE', scientificValidation: 'UNVERIFIED',
        } as const
        const rasterHash = sha(bytes)
        const labels = jsonBytes({
          schema_id: 'gis-harness/reference-label-raster@1.0', raster_ref: summary.referenceMask, raster_sha256: rasterHash,
          classSchema: declaration.classSchema, classes: declaration.classes, noData: 0, unknown: 255,
          source: declaration.source, sourceTime: declaration.sourceTime, sourceVersion: declaration.sourceVersion,
          license: declaration.license, attribution: declaration.attribution, scientificValidation: 'UNVERIFIED',
        })
        const report = jsonBytes(summary)
        const receipt = jsonBytes({
          ...summary, schema_id: 'gis-harness/reference-mask-receipt@1.0', plugin: name, plugin_version: version, tool,
          parameters: request, declaration,
          inputs: [numeric, declared].map(({ ref, sha256, bytes }, index) =>
            ({ ref, sha256, bytes, role: index ? 'label_declaration' : 'source_class_raster' })),
          backend: { ...backend, variant: profile.variant, proj_database_sha256: profile.projDatabaseSha256 },
          execution: { state: 'completed', exitCode: 0, started_at: started, verified_at: new Date().toISOString(), limits, threads: 1 },
          qc: { structural: 'PASS', gdalReadback: 'PASS', counts: 'PASS', sourceLabels: 'DECLARED_REFERENCE', science: 'UNVERIFIED' },
          outputs: { 'reference-mask.tif': { sha256: rasterHash, bytes: bytes.length },
            'classes.json': { sha256: sha(labels), bytes: labels.length },
            'summary.json': { sha256: sha(report), bytes: report.length } },
        })
        await commit({ 'reference-mask.tif': bytes, 'classes.json': labels, 'summary.json': report, 'receipt.json': receipt },
          [numeric, declared], summary.receiptRef)
        return summary
      })
  }

  private async declaration(path: string, signal: AbortSignal) {
    const parsed = declarationSpec.safeParse(await this.readJson(path, signal, 'DECLARATION_INVALID'))
    if (!parsed.success) return fail('DECLARATION_INVALID')
    return parsed.data
  }

  private async runOutput<Input, Result>(outputDir: string, exec: ToolRunContext, select: () => Input,
    operation: (input: Input, scope: OutputScope) => Promise<Result>) {
    if (this.uncertain) return fail('OUTCOME_UNKNOWN')
    if (this.pending) return fail('BUSY')
    const call = this.transaction(outputDir, exec, select, operation)
    this.pending = call
    try { return await call } finally { delete this.pending }
  }

  private async transaction<Input, Result>(outputDir: string, exec: ToolRunContext, select: () => Input,
    operation: (input: Input, scope: OutputScope) => Promise<Result>) {
    const root = this.config.workspaceRoot
    const session = exec.agent?.session
    if (!session || exec.agent.id !== session.id || session.header.cwd !== root) return fail('PATH_DENIED')
    const authorize = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== root || policy.mode === 'read-only') fail('PATH_DENIED')
    }
    authorize()
    const input = select()
    const output = outputDir.slice('runs/'.length)
    const parent = join(root, 'runs')
    const approved = await stat(parent)
    if (!approved?.isDirectory() || await real(parent) !== parent) return fail('PATH_DENIED')
    if (await stat(join(parent, output))) return fail('OUTPUT_CONFLICT')
    const timeout = AbortSignal.timeout(limits.timeoutMs)
    const signal = AbortSignal.any([exec.signal, this.lifetime.signal, timeout])
    const stage = await this.stage()
    const commit: OutputScope['commit'] = async (products, inputs, receiptRef) => {
      await this.publish(parent, approved, output, products, signal, async () => {
        authorize()
        for (const input of inputs) {
          const current = await stat(input.path)
          if (!current || !sameInput(current, input.entry) || await real(input.path) !== input.path) fail('INPUT_CHANGED')
        }
      })
      if (signal.aborted) throw new ReferenceMaskError('OUTPUT_COMMITTED', receiptRef)
    }
    try {
      return await operation(input, { root, stage, signal, sessionId: String(session.id), started: new Date().toISOString(), commit })
    } catch (error) {
      if (error instanceof ReferenceMaskError) throw error
      if (signal.aborted) return fail(timeout.aborted && !exec.signal.aborted && !this.lifetime.signal.aborted ? 'TIMEOUT' : 'CANCELLED')
      return fail('OUTPUT_QC_FAILED')
    } finally {
      if (!this.uncertain) await this.remove(stage)
    }
  }

  private async readJson(path: string, signal: AbortSignal, error: 'DECLARATION_INVALID' | 'REGION_INVALID' | 'OUTPUT_QC_FAILED'): Promise<unknown> {
    const text = await readFile(path, { encoding: 'utf8', signal })
    try { return JSON.parse(text) } catch { return fail(error) }
  }

  async executeAgreement(request: AgreementRequest, exec: ToolRunContext, backend: { build: string }) {
    return this.runOutput(request.outputDir, exec, () => {
      const entry = this.config.agreementCases?.find(item => item.id === request.caseRef)
      return entry ?? fail('PATH_DENIED')
    }, async (entry, scope) => {
      const { root, stage, signal, started, sessionId, commit } = scope
      const inputDir = join(stage, 'input')
      const inputs: Array<Awaited<ReturnType<typeof snapshot>> & { role: string }> = []
      const authorizeLabels = async (asset: z.infer<typeof assetSpec>, role: 'reference' | 'candidate') => {
        const labelPath = join(inputDir, role + '.json')
        inputs.push({ ...await snapshot(root, asset.declaration, limits.maxDeclarationBytes, labelPath, signal),
          role: role + '_labels' })
        const labels = preparedLabels.safeParse(await this.readJson(labelPath, signal, 'DECLARATION_INVALID'))
        if (!labels.success || labels.data.raster_sha256 !== asset.sha256) return fail('DECLARATION_INVALID')
        return labels.data
      }
      const reference = await authorizeLabels(entry.reference, 'reference')
      const candidate = await authorizeLabels(entry.candidate, 'candidate')
      const labels = [...reference.classes].sort((a, b) => a.code - b.code)
      const compareCodes = new Map(candidate.classes.map(({ code, label }) => [code, label]))
      if (reference.classSchema.id !== candidate.classSchema.id || reference.classSchema.version !== candidate.classSchema.version
        || labels.length !== compareCodes.size || labels.some(({ code, label }) => compareCodes.get(code) !== label)) {
        return fail('CLASS_SCHEMA_MISMATCH')
      }
      const regionsPath = join(inputDir, 'regions.json')
      inputs.push({ ...await snapshot(root, entry.regions, limits.maxDeclarationBytes, regionsPath, signal), role: 'regions' })
      const windows = regionsSpec.safeParse(await this.readJson(regionsPath, signal, 'REGION_INVALID'))
      if (!windows.success || windows.data.reference_sha256 !== entry.reference.sha256
        || windows.data.candidate_sha256 !== entry.candidate.sha256 || overlapping(windows.data.regions)
        || windows.data.regions.reduce((pixels, region) => pixels + region.width * region.height, 0) > limits.maxPixels) {
        return fail('REGION_INVALID')
      }
      const regions = windows.data.regions
      for (const [role, asset] of [['reference', entry.reference], ['candidate', entry.candidate]] as const) {
        inputs.push({ ...await snapshot(root, asset, limits.maxRasterBytes, join(inputDir, role + '.tif'), signal),
          role: role + '_raster' })
      }
      await writeFile(join(inputDir, 'comparison.json'), jsonBytes({ codes: labels.map(entry => entry.code), regions }),
        { flag: 'wx', mode: 0o400, signal })
      const status = await this.worker(stage, signal, 'agreement')
      if (status.status !== 'agreement') return fail('OUTPUT_QC_FAILED')
      const directory = join(stage, 'output')
      const matrixPath = join(directory, 'matrices.json')
      const info = await stat(matrixPath)
      const files = await readdir(directory)
      if (files.length !== 1 || files[0] !== 'matrices.json' || !info?.isFile() || info.nlink !== 1n
        || info.size < 1n || info.size > limits.maxMatrixBytes) return fail('OUTPUT_QC_FAILED')
      const result = matricesSpec.safeParse(await this.readJson(matrixPath, signal, 'OUTPUT_QC_FAILED'))
      if (!result.success) return fail('OUTPUT_QC_FAILED')
      const [width, height] = result.data.grid.dimensions
      if (regions.some(region => region.column + region.width > width || region.row + region.height > height)) return fail('OUTPUT_QC_FAILED')
      const scores = summarizeMatrices(result.data, regions, labels)
      const summary = {
        schema_id: 'gis-harness/label-agreement-result@1.0', status: 'SUCCEEDED',
        recipe_id: 'gdal_label_agreement_v1', session_id: sessionId, call_id: String(exec.callId),
        caseRef: request.caseRef, referenceTime: reference.sourceTime, candidateTime: candidate.sourceTime,
        referenceVersion: reference.sourceVersion, candidateVersion: candidate.sourceVersion,
        classSchema: reference.classSchema, grid: result.data.grid, overall: scores.overall,
        regions: scores.regions.map(({ matrix: _matrix, ...region }) => region),
        agreementRef: request.outputDir + '/agreement.json', receiptRef: request.outputDir + '/receipt.json',
        evidence: 'DECLARED_LABEL_AGREEMENT', trainingIndependence: 'UNVERIFIED', scientificValidation: 'UNVERIFIED',
      } as const
      const report = jsonBytes(summary)
      const detail = jsonBytes({
        ...summary, schema_id: 'gis-harness/label-agreement-matrices@1.0',
        matrixAxes: { rows: 'reference', columns: 'candidate' },
        matrixLabels: labels, matrix: scores.overallMatrix, regions: scores.regions, byClass: scores.byClass,
      })
      const receipt = jsonBytes({
        ...summary, schema_id: 'gis-harness/label-agreement-receipt@1.0', plugin: name, plugin_version: version, tool: agreementTool,
        parameters: request, reference, candidate, regionDeclaration: windows.data,
        inputs: inputs.map(({ ref, sha256, bytes, role }) => ({ ref, sha256, bytes, role })),
        backend: { ...backend, variant: profile.variant, proj_database_sha256: profile.projDatabaseSha256 },
        execution: { state: 'completed', exitCode: 0, started_at: started, verified_at: new Date().toISOString(), limits, threads: 1 },
        qc: { structural: 'PASS', gridAndCounts: 'PASS', science: 'UNVERIFIED' },
        outputs: { 'agreement.json': { sha256: sha(detail), bytes: detail.length },
          'summary.json': { sha256: sha(report), bytes: report.length } },
      })
      await commit({ 'agreement.json': detail, 'summary.json': report, 'receipt.json': receipt }, inputs, summary.receiptRef)
      return summary
    })
  }

  private async publish(parent: string, approved: BigIntStats, output: string,
    products: Record<string, Buffer>, signal: AbortSignal, verify: () => Promise<void>) {
    const root = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      .catch(() => fail('PATH_DENIED'))
    const held = '/proc/' + String(process.pid) + '/fd/' + String(root.fd)
    let stage: string | undefined
    try {
      if (!sameIdentity(await root.stat({ bigint: true }), approved) || await real(held) !== parent) return fail('PATH_DENIED')
      stage = await mkdtemp(join(held, '.gis-rs-classification-'))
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
        if (error instanceof ReferenceMaskError && error.code === 'OUTPUT_CONFLICT') throw error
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
    description: 'Remap approved categorical reference labels into a declared class schema. Keeps unknown and NoData distinct.',
    parameters: {
      inputRaster: { type: 'string', required: true, description: 'Operator-approved categorical GeoTIFF under assets' },
      sourceType: { type: 'string', required: true, description: 'Use DECLARED_GEOTIFF_REFERENCE' },
      outputDir: { type: 'string', required: true, description: 'A new runs/name in the Session workspace' },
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
    const unregister = verified.data.assets.length ? ctx.tools.register(registration) : undefined
    return async () => { unregister?.(); await runner.dispose() }
  })
  if (verified.data.agreementCases?.length) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: agreementTool,
      description: 'Compare approved same-grid label rasters within declared disjoint windows. Reports label agreement and confusion matrices.',
      parameters: {
        caseRef: { type: 'string', required: true, description: 'Operator-approved comparison case' },
        outputDir: { type: 'string', required: true, description: 'A new runs/name in the Session workspace' },
      },
      output: { schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute(args, exec) {
        const request = agreementRequest.safeParse(args)
        if (!request.success) return fail('INVALID_REQUEST')
        return runner.executeAgreement(request.data, exec, backend)
      },
    })))
  }
}
