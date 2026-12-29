/** Summarize approved GHSL built-up surface on its published equal-area grid. */
import { SandboxError, pinnedPath, runStaged, publishArtifacts } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-session'

import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import schema from '@deepseek-ai/schemastery'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import builtin from './backend-profile.json' with { type: 'json' }
import { canonicalRegistry, checkProfileReply, ProfileError, profileFields, selectProfile, type SelectedProfile } from './profiles.ts'

export const name = 'gis-rs-app-urban'
export const inject = ['tools', 'sessions', 'sandboxPolicy']
const tool = 'urban.ghsl.built_surface'
const app = dirname(fileURLToPath(import.meta.url))
const productName = 'GHS_BUILT_S_E2020_GLOBE_R2023A_54009_1000'
const attribution = 'Pesaresi and Politis, European Commission Joint Research Centre, GHS-BUILT-S R2023A, ' +
  'doi:10.2905/9F06F36F-4B11-47EC-ABB0-4F8B7B1D72EA'
const sourcePattern = new RegExp(
  String.raw`^assets\/(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\/){0,5}`
  + String.raw`GHS_BUILT_S_E2020_GLOBE_R2023A_54009_1000_V1_0_(R(?:[1-9]|1[0-8])_C(?:[1-9]|[12][0-9]|3[0-6]))\.tif$`, 'u',
)
const runPattern = /^runs\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const jsonBytes = (value: object) => Buffer.from(JSON.stringify(value) + '\n')
const real = (path: string) => realpath(path).catch(() => undefined)
const sameInode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameFile = (a: BigIntStats, b: BigIntStats) => sameInode(a, b)
  && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

const messages = {
  BACKEND_UNAVAILABLE: 'Provide the pinned local GDAL, PROJ and CPython runtime.',
  BACKEND_FAILED: 'The isolated GeoTIFF reader failed.',
  PATH_DENIED: 'Use an approved GHSL tile and a writable Session runs directory.',
  INVALID_REQUEST: 'Supply an approved tile, an integer pixel window of at most 16384 cells, and a new runs directory.',
  INPUT_CHANGED: 'Restore the tile with its deployment-approved SHA-256.',
  INPUT_FORMAT: 'Supply the published single-band GHS-BUILT-S GeoTIFF.',
  GRID_MISMATCH: 'Use the approved native Mollweide tile grid and PixelIsArea transform.',
  RASTER_ENCODING: 'Use unscaled UInt32 square metres and the documented GHSL NoData code.',
  VALUE_OUT_OF_RANGE: 'A covered cell must contain from 0 to 1000000 square metres.',
  WINDOW_OUTSIDE_TILE: 'Keep all requested cells within the approved tile.',
  BUDGET_EXCEEDED: 'The input exceeds the declared resource budget.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The staged cells or products failed readback.',
  BUSY: 'Wait for the active operation to finish.',
  TIMEOUT: 'The operation deadline expired before publication.',
  CANCELLED: 'The operation stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
type ErrorCode = keyof typeof messages
class UrbanError extends Error {
  constructor(readonly code: ErrorCode, detail?: string) {
    super(code + ': ' + messages[code] + (detail ? ' ' + detail : ''))
  }
}
function fail(code: ErrorCode): never { throw new UrbanError(code) }

const hashSpec = z.string().regex(/^[a-f0-9]{64}$/u)
const side = z.number().int().min(1).max(builtin.limits.maxTileSide)
const grid = z.strictObject({
  originX: z.number().int().min(-18_041_000).max(18_041_000),
  originY: z.number().int().min(-9_000_000).max(9_000_000),
  width: side, height: side,
})
const input = z.strictObject({ path: z.string().regex(sourcePattern), sha256: hashSpec, grid })
const configSpec = z.strictObject({
  assetRegistryRoot: z.string().refine(canonicalRegistry).optional(),
  workspaceRoot: z.string().refine(path => isAbsolute(path) && path === resolve(path) && path !== '/'),
  inputs: z.array(input).min(1).max(32),
}).refine(config => new Set(config.inputs.map(value => value.path)).size === config.inputs.length
  && (config.assetRegistryRoot !== undefined || config.inputs.every(({ grid }) =>
    grid.originX % builtin.resolutionM === 0 && grid.originY % builtin.resolutionM === 0)))

/** Each approved tile binds a published file name, SHA-256 and original grid to a Session workspace. */
export type Config = Omit<z.infer<typeof configSpec>, 'assetRegistryRoot'> & {
  /** Registry directory for installed dataset profiles. Omit for the builtin profile. */
  assetRegistryRoot?: string
}
export const Config: schema<Config> = schema.object({
  assetRegistryRoot: schema.string(),
  workspaceRoot: schema.string().required(),
  inputs: schema.array(schema.object({
    path: schema.string().required(),
    sha256: schema.string().required(),
    grid: schema.object({
      originX: schema.number().required(), originY: schema.number().required(),
      width: schema.number().required(), height: schema.number().required(),
    }).required(),
  })).required(),
})

async function stat(path: string) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

interface OperationState {
  lifetime: AbortController
  pending?: Promise<unknown>
  uncertain: boolean
}

function createAdapter(profile: SelectedProfile['profile']) {
  const { limits, resolutionM, maxCellM2 } = profile

  const requestSpec = z.strictObject({
    input: z.string().regex(sourcePattern),
    row: z.number().int().min(0).max(limits.maxTileSide - 1),
    column: z.number().int().min(0).max(limits.maxTileSide - 1),
    width: side.max(limits.maxTileSide), height: side.max(limits.maxTileSide),
    output: z.string().regex(runPattern),
  }).refine(value => value.width * value.height <= limits.maxWindowCells)

  type Request = z.infer<typeof requestSpec>

  const workerReply = z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('ready'), gdal: z.literal(profile.gdal), proj: z.literal(profile.proj),
      python: z.literal(profile.python) }),
    z.strictObject({ status: z.literal('error'), code: z.enum([
      'BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'BUDGET_EXCEEDED', 'INPUT_FORMAT', 'GRID_MISMATCH',
      'RASTER_ENCODING', 'WINDOW_OUTSIDE_TILE', 'VALUE_OUT_OF_RANGE',
    ]) }),
    z.strictObject({ status: z.literal('ok'), bytes: z.number().int().positive().max(limits.maxProductBytes), sha256: hashSpec }),
  ])

  type Backend = Omit<Extract<z.infer<typeof workerReply>, { status: 'ready' }>, 'status'>

  const cellsSpec = z.array(z.number().int().min(0).max(maxCellM2).nullable()).max(limits.maxWindowCells)

  async function snapshot(path: string, approved: z.infer<typeof input>, target: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const entry = await stat(path)
    if (!entry?.isFile() || entry.nlink !== 1n || await real(path) !== path) return fail('PATH_DENIED')
    if (entry.size < 1n || entry.size > limits.maxInputBytes) return fail('BUDGET_EXCEEDED')
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch(() => fail('PATH_DENIED'))
    try {
      if (await pinnedPath(file, path) !== path || !sameFile(entry, await file.stat({ bigint: true }))) {
        return fail('INPUT_CHANGED')
      }
      const bytes = Buffer.alloc(Number(entry.size))
      for (let cursor = 0; cursor < bytes.length;) {
        signal.throwIfAborted()
        const { bytesRead } = await file.read(bytes, cursor, Math.min(bytes.length - cursor, 1024 * 1024), cursor)
        if (!bytesRead) return fail('INPUT_CHANGED')
        cursor += bytesRead
      }
      if (sha(bytes) !== approved.sha256 || !sameFile(entry, await file.stat({ bigint: true }))) return fail('INPUT_CHANGED')
      await writeFile(target, bytes, { flag: 'wx', mode: 0o400, signal })
      return entry
    } finally { await file.close() }
  }

  class Runner {
    constructor(private readonly ctx: Context, private readonly config: Omit<Config, 'assetRegistryRoot'>,
      private readonly selection: SelectedProfile, private readonly state: OperationState) {}

    private async worker(stage: string, signal: AbortSignal, probe = false) {
      await this.selection.stage(join(stage, 'input'), signal)
      const stdout = await runStaged({ worker: join(app, 'backend.py'), root: join(stage, 'input'),
        output: join(stage, 'output'), args: probe ? ['--probe'] : [], request: this.selection.ticket,
        stdoutBytes: 8192 }, signal)
      let value: unknown
      try { value = JSON.parse(stdout) } catch { return fail('OUTPUT_QC_FAILED') }
      checkProfileReply(value)
      const parsed = workerReply.safeParse(value)
      if (!parsed.success) return fail('OUTPUT_QC_FAILED')
      if (parsed.data.status === 'error') return fail(parsed.data.code)
      return parsed.data
    }

    private async stage() {
      const stage = await mkdtemp(join(tmpdir(), name + '-'))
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
      await rm(path, { recursive: true, force: true }).catch(() => { this.ctx.logger.warn('Could not clear GHSL staging') })
    }

    async preflight() {
      const root = this.config.workspaceRoot
      if (await real(root) !== root || !(await stat(root))?.isDirectory()) return fail('PATH_DENIED')

      const stage = await this.stage()
      try {
        const reply = await this.worker(stage, AbortSignal.timeout(limits.timeoutMs), true)
        if (reply.status !== 'ready') return fail('BACKEND_UNAVAILABLE')
        return { gdal: reply.gdal, proj: reply.proj, python: reply.python }
      } finally {
        if (!this.state.uncertain) await this.remove(stage)
      }
    }

    async execute(request: Request, exec: ToolRunContext, backend: Backend) {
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
      const approved = this.config.inputs.find(entry => entry.path === request.input)
      if (!approved) return fail('PATH_DENIED')
      if (approved.grid.originX % resolutionM || approved.grid.originY % resolutionM
        || approved.grid.width > limits.maxTileSide || approved.grid.height > limits.maxTileSide) return fail('GRID_MISMATCH')
      const { row, column, width, height } = request
      const { originX, originY } = approved.grid
      if (column + width > approved.grid.width || row + height > approved.grid.height) return fail('WINDOW_OUTSIDE_TILE')
      const parent = join(root, 'runs')
      const target = basename(request.output)
      const parentIdentity = await stat(parent)
      if (!parentIdentity?.isDirectory() || await real(parent) !== parent) return fail('PATH_DENIED')
      if (await stat(join(parent, target))) return fail('OUTPUT_CONFLICT')
      const timeout = AbortSignal.timeout(limits.timeoutMs)
      const signal = AbortSignal.any([timeout, exec.signal, this.state.lifetime.signal])
      const stage = await this.stage()
      try {
        const startedAt = new Date().toISOString()
        const sourcePath = join(root, approved.path)
        const entry = await snapshot(sourcePath, approved, join(stage, 'input', 'source.tif'), signal)
        const window = { row, column, width, height }
        await writeFile(join(stage, 'input', 'request.json'), jsonBytes({ grid: approved.grid, window }),
          { flag: 'wx', mode: 0o400, signal })
        const reply = await this.worker(stage, signal)
        if (reply.status !== 'ok') return fail('OUTPUT_QC_FAILED')
        const cells = await this.readCells(join(stage, 'output'), reply, width * height, signal)
        let validCells = 0
        let zeroCells = 0
        let built = 0
        for (const cell of cells) {
          if (cell === null) continue
          validCells += 1
          if (cell === 0) zeroCells += 1
          built += cell
        }
        const validAreaM2 = validCells * maxCellM2
        const cellCount = cells.length
        const grid = {
          crs: profile.crs, axisOrder: 'EASTING_NORTHING', horizontalUnit: 'm', pixelInterpretation: 'AREA',
          transform: [originX + column * resolutionM, resolutionM, 0, originY - row * resolutionM, 0, -resolutionM],
          cellAreaM2: maxCellM2,
        }
        const summary = {
          schema_id: 'gis-harness/ghsl-built-surface-result@1.0',
          status: validCells ? 'SUMMARIZED' : 'NO_COVERAGE',
          dataset: 'GHS-BUILT-S', release: 'R2023A', version: '1.0', epoch: 2020,
          component: 'TOTAL_BUILT_UP', tile: basename(approved.path, '.tif').slice((productName + '_V1_0_').length),
          cellCount, validCells, missingCells: cellCount - validCells, zeroCells,
          windowAreaM2: cellCount * maxCellM2, validAreaM2,
          builtAreaM2: validCells ? built : null, builtFractionOfValidArea: validCells ? built / validAreaM2 : null,
          coverageFraction: validCells / cellCount,
          cellsRef: request.output + '/built-surface.json', receiptRef: request.output + '/receipt.json',
          scienceStatus: 'UNVERIFIED',
        }
        const cellsProduct = {
          schema_id: 'gis-harness/ghsl-built-surface-cells@1.0', tile: summary.tile, epoch: summary.epoch, grid, window,
          cellOrder: 'ROW_MAJOR_TOP_LEFT', unit: 'm2', nodata: null, cells,
        }
        const products = { 'built-surface.json': jsonBytes(cellsProduct), 'summary.json': jsonBytes(summary) }
        const archive = basename(approved.path, '.tif') + '.zip'
        const receipt = jsonBytes({
          ...summary, schema_id: 'gis-harness/ghsl-built-surface-receipt@1.0', plugin: name, pluginVersion: '0.1.0', tool,
          ...(this.selection.evidence && { datasetProfile: this.selection.evidence }),
          callId: String(exec.callId), sessionId: String(session.id), parameters: request, grid,
          input: {
            ref: approved.path, sha256: approved.sha256, bytes: Number(entry.size), tileGrid: approved.grid,
            url: 'https://jeodpp.jrc.ec.europa.eu/ftp/jrc-opendata/GHSL/GHS_BUILT_S_GLOBE_R2023A/' + productName + '/V1-0/tiles/' + archive,
            attribution, license: 'https://creativecommons.org/licenses/by/4.0/', member: basename(approved.path),
            rawEncoding: 'UInt32', sourceNoData: profile.nodata,
          },
          backend: { ...backend, variant: profile.variant, projDatabaseSha256: profile.projDatabaseSha256, driver: 'GTiff' },
          execution: { state: 'completed', exitCode: 0, startedAt, verifiedAt: new Date().toISOString(), limits,
            taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null,
            attemptId: process.env.GIS_TASK_ATTEMPT_ID ?? null },
          qc: { engineering: 'PASS', cellsReadback: 'PASS', numeric: 'UNVERIFIED', scientific: 'UNVERIFIED' },
          method: 'Window subset and integer sum of published built-up square metres. ' +
            'Missing cells are excluded from the fraction denominator.',
          limitations: [
            'Source 2020 epoch is a model estimate', 'Window is a rectangle of whole cells',
            'Scientific accuracy requires independent reference data',
          ],
          outputs: Object.fromEntries(Object.entries(products).map(([file, bytes]) => [file, { bytes: bytes.length, sha256: sha(bytes) }])),
        })
        await this.publish(parent, parentIdentity, target, { ...products, 'receipt.json': receipt }, signal, async () => {
          authorize()
          const current = await stat(sourcePath)
          if (!current || !sameFile(current, entry) || await real(sourcePath) !== sourcePath) fail('INPUT_CHANGED')
        })
        if (signal.aborted) throw new UrbanError('OUTPUT_COMMITTED', summary.receiptRef)
        return summary
      } catch (error) {
        if (SandboxError.requiresInspection(error)) {
          this.state.uncertain = true
          throw error
        }
        if (error instanceof SandboxError && (error.code !== 'CANCELLED' || !signal.aborted)) throw error
        if (error instanceof UrbanError || error instanceof ProfileError) throw error
        if (signal.aborted) {
          const timedOut = timeout.aborted && !exec.signal.aborted && !this.state.lifetime.signal.aborted
          return fail(timedOut ? 'TIMEOUT' : 'CANCELLED')
        }
        return fail('OUTPUT_QC_FAILED')
      } finally {
        if (!this.state.uncertain) await this.remove(stage)
      }
    }

    private async readCells(directory: string, identity: { bytes: number; sha256: string }, count: number, signal: AbortSignal) {
      const files = await readdir(directory)
      if (files.length !== 1 || files[0] !== 'cells.json') return fail('OUTPUT_QC_FAILED')
      const path = join(directory, 'cells.json')
      const entry = await stat(path)
      if (!entry?.isFile() || entry.nlink !== 1n || Number(entry.size) !== identity.bytes) return fail('OUTPUT_QC_FAILED')
      const bytes = await readFile(path, { signal })
      if (bytes.length !== identity.bytes || sha(bytes) !== identity.sha256) return fail('OUTPUT_QC_FAILED')
      const result = cellsSpec.safeParse(JSON.parse(bytes.toString('utf8')))
      if (!result.success || result.data.length !== count) return fail('OUTPUT_QC_FAILED')
      return result.data
    }

    private async publish(parent: string, approved: BigIntStats, output: string, products: Record<string, Buffer>,
      signal: AbortSignal, verify: () => Promise<void>) {
      await publishArtifacts(parent, output, products, signal, verify, approved)
    }
  }

  return { requestSpec, Runner }
}

/**
 * Probe the pinned GeoTIFF reader and register one tool. Disposal awaits the current operation.
 * @param ctx - Native DSH services required by the adapter.
 * @param config Deployment workspace and pinned tile approvals.
 * @returns A promise that resolves after registration or rejects an invalid deployment.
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
    description: 'Summarize 2020 GHSL total built-up square metres in a native 1 km tile window. Reports built fraction ' +
      'among valid cells, coverage and a receipt.',
    parameters: {
      ...profileFields,
      input: { type: 'string', required: true, description: 'Approved GHS-BUILT-S 2020 tile GeoTIFF under assets' },
      row: { type: 'integer', required: true, description: 'Zero-based top row of the window within this tile' },
      column: { type: 'integer', required: true, description: 'Zero-based left column of the window within this tile' },
      width: { type: 'integer', required: true, description: 'Window width in cells, at most 16384 cells across the complete window' },
      height: { type: 'integer', required: true, description: 'Window height in cells' },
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
