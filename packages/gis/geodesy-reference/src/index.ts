/** Evaluate a verified GEOID18 subgrid with explicit frame and height semantics. */
import { SandboxError, pinnedPath, runStaged, publishArtifacts } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-session'

import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import schema from '@deepseek-ai/schemastery'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { canonicalRegistry, ProfileError, profileFields, profileSelection, selectProfile } from './profiles.ts'
import profile from './backend-profile.json' with { type: 'json' }

export const name = 'gis-geodesy-reference'
export const inject = ['tools', 'sessions', 'sandboxPolicy']
const tool = 'geodesy.reference.geoid18_height'
const app = dirname(fileURLToPath(import.meta.url))
const { limits, source } = profile
const sourcePattern = /^assets\/(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\/){0,5}[A-Za-z0-9][A-Za-z0-9_-]{0,79}\.bin$/u
const runPattern = /^runs\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const jsonBytes = (value: object) => Buffer.from(JSON.stringify(value) + '\n')
const real = (path: string) => realpath(path).catch(() => undefined)
const sameInode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameFile = (a: BigIntStats, b: BigIntStats) => sameInode(a, b)
  && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

const messages = {
  INVALID_PROFILE: 'Select a dataset profile with valid adapter fields.',
  ASSET_SNAPSHOT_DRIFT: 'Use a verified dataset profile and its exact digest.',
  BACKEND_UNAVAILABLE: 'Provide the pinned local CPython and Bubblewrap runtime.',
  BACKEND_FAILED: 'The isolated GEOID18 evaluator failed.',
  PATH_DENIED: 'Use an authorized GEOID18 grid and a writable Session runs directory.',
  INVALID_REQUEST: 'Supply the approved grid, signed degree coordinates, metre height and a new runs directory.',
  FRAME_MISMATCH: 'Use the frame, epoch and vertical datum declared by the selected profile.',
  INPUT_CHANGED: 'Restore the corrected NOAA grid with its approved SHA-256.',
  GRID_FORMAT: 'Use the corrected native little-endian NOAA GEOID18 CONUS grid 4.',
  GRID_COVERAGE: 'The point must be within the supported interior spline window of the authorized grid.',
  GRID_NODATA: 'The interpolation window contains an invalid grid value.',
  BUDGET_EXCEEDED: 'The source grid exceeds the declared resource budget.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The staged height report failed readback.',
  BUSY: 'Wait for the active operation to finish.',
  TIMEOUT: 'The operation deadline expired before publication.',
  CANCELLED: 'The operation stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
type ErrorCode = keyof typeof messages
class GeodesyReferenceError extends Error {
  constructor(readonly code: ErrorCode, detail?: string) {
    super(code + ': ' + messages[code] + (detail ? ' ' + detail : ''))
  }
}
function fail(code: ErrorCode): never { throw new GeodesyReferenceError(code) }

const approval = z.strictObject({ path: z.string().regex(sourcePattern), sha256: z.string().regex(/^[a-f0-9]{64}$/u) })
const configSpec = z.strictObject({
  assetRegistryRoot: z.string().refine(canonicalRegistry).optional(),
  workspaceRoot: z.string().refine(path => isAbsolute(path) && path === resolve(path) && path !== '/'),
  inputs: z.array(approval).min(1).max(32),
}).refine(config => new Set(config.inputs.map(value => value.path)).size === config.inputs.length
  && (config.assetRegistryRoot !== undefined || config.inputs.every(value => value.sha256 === source.sha256
    && basename(value.path) === 'g2018u4.bin')))

/** Approves read-only references to the corrected NOAA GEOID18 CONUS grid 4. */
export type Config = z.infer<typeof configSpec>
export const Config = schema.object({
  assetRegistryRoot: schema.string(),
  workspaceRoot: schema.string().required(),
  inputs: schema.array(schema.object({ path: schema.string().required(), sha256: schema.string().required() })).required(),
})
const requestSpec = z.strictObject({
  ...profileSelection,
  input: z.string().regex(sourcePattern), output: z.string().regex(runPattern),
  latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180),
  ellipsoidHeightM: z.number().min(-12000).max(100000),
  frame: z.string().max(60), coordinateEpoch: z.number(), verticalDatum: z.string().max(40),
})
type Request = z.infer<typeof requestSpec>
const workerReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), python: z.literal(profile.python) }),
  z.strictObject({ status: z.literal('error'), code: z.enum([
    'INVALID_PROFILE', 'ASSET_SNAPSHOT_DRIFT', 'BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'GRID_FORMAT', 'GRID_COVERAGE', 'GRID_NODATA', 'FRAME_MISMATCH',
  ]) }),
  z.strictObject({ status: z.literal('ok'), matched: z.literal(1) }),
])
const resultSpec = z.strictObject({
  rows: z.tuple([z.strictObject({ geoidHeightM: z.number().min(-150).max(150) })]),
})
type Backend = { python: string }

async function stat(path: string) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function snapshot(path: string, expectedHash: string, target: string, signal: AbortSignal) {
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
    if (sha(bytes) !== expectedHash || !sameFile(entry, await file.stat({ bigint: true }))) return fail('INPUT_CHANGED')
    await writeFile(target, bytes, { flag: 'wx', mode: 0o400, signal })
    return entry
  } finally { await file.close() }
}

class Runner {
  private readonly lifetime = new AbortController()
  private pending?: Promise<unknown>
  private uncertain = false

  constructor(private readonly ctx: Context, private readonly config: Config) {}

  private async worker(stage: string, signal: AbortSignal, probe = false) {
    const stdout = await runStaged({ worker: join(app, 'backend.py'), root: join(stage, 'input'),
      output: join(stage, 'result'), probe, stdoutBytes: limits.maxReplyBytes }, signal)
    let value: unknown
    try { value = JSON.parse(stdout) } catch { return fail('OUTPUT_QC_FAILED') }
    const parsed = workerReply.safeParse(value)
    if (!parsed.success) return fail('OUTPUT_QC_FAILED')
    if (parsed.data.status === 'error') return fail(parsed.data.code)
    if (parsed.data.status === 'ready') return parsed.data
    const resultPath = join(stage, 'result', 'records.json')
    const info = await stat(resultPath)
    if (!info?.isFile() || info.nlink !== 1n || info.size > limits.maxResultBytes || await real(resultPath) !== resultPath) {
      return fail('OUTPUT_QC_FAILED')
    }
    const records: unknown = JSON.parse(await readFile(resultPath, { encoding: 'utf8', signal }))
    const result = resultSpec.safeParse(records)
    // Both schemas fix the matched count and the result tuple length at one.
    if (!result.success) return fail('OUTPUT_QC_FAILED')
    return { status: 'ok' as const, ...result.data }
  }

  private async stage() {
    const stage = await mkdtemp(join(tmpdir(), name + '-'))
    try {
      await mkdir(join(stage, 'input'), { mode: 0o700 })
      await mkdir(join(stage, 'result'), { mode: 0o700 })
      return stage
    } catch (error) {
      await this.remove(stage)
      throw error
    }
  }

  private async remove(path: string) {
    await rm(path, { recursive: true, force: true }).catch(() => { this.ctx.logger.warn('Could not clear GEOID18 staging') })
  }

  async preflight() {
    const root = this.config.workspaceRoot
    if (await real(root) !== root || !(await stat(root))?.isDirectory()) return fail('PATH_DENIED')

    const stage = await this.stage()
    try {
      const reply = await this.worker(stage, AbortSignal.timeout(limits.timeoutMs), true)
      if (reply.status !== 'ready') return fail('BACKEND_UNAVAILABLE')
      return { python: reply.python }
    } finally {
      if (!this.uncertain) await this.remove(stage)
    }
  }

  async dispose() {
    this.lifetime.abort()
    await this.pending?.catch(() => undefined)
  }

  async execute(request: Request, exec: ToolRunContext, backend: Backend) {
    if (this.uncertain) return fail('OUTCOME_UNKNOWN')
    if (this.pending) return fail('BUSY')
    const call = this.summarize(request, exec, backend)
    this.pending = call
    try { return await call } finally { delete this.pending }
  }

  private async summarize(request: Request, exec: ToolRunContext, backend: Backend) {
    const root = this.config.workspaceRoot
    const session = exec.agent?.session
    if (!session || exec.agent.id !== session.id || session.header.cwd !== root) return fail('PATH_DENIED')
    const authorize = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== root || policy.mode === 'read-only') fail('PATH_DENIED')
    }
    authorize()
    const approved = this.config.inputs.find(entry => entry.path === request.input)
    if (!approved) return fail('PATH_DENIED')
    const { frame, coordinateEpoch, verticalDatum, latitude, longitude, ellipsoidHeightM } = request
    const parent = join(root, 'runs')
    const target = basename(request.output)
    const parentIdentity = await stat(parent)
    if (!parentIdentity?.isDirectory() || await real(parent) !== parent) return fail('PATH_DENIED')
    if (await stat(join(parent, target))) return fail('OUTPUT_CONFLICT')
    const timeout = AbortSignal.timeout(limits.timeoutMs)
    const signal = AbortSignal.any([timeout, exec.signal, this.lifetime.signal])
    const stage = await this.stage()
    try {
      const selection = await selectProfile(request, this.config.assetRegistryRoot, signal)
      await selection.stage(join(stage, 'input'))
      const reference = selection.settings
      if (frame !== reference.frame || coordinateEpoch !== reference.coordinateEpoch || verticalDatum !== reference.verticalDatum) {
        return fail('FRAME_MISMATCH')
      }
      if (approved.sha256 !== reference.gridSha256
        || (!selection.evidence?.profilePack && basename(approved.path) !== 'g2018u4.bin')) return fail('INPUT_CHANGED')
      const expectedSize = 44 + 4 * reference.rows * reference.columns
      if (expectedSize > limits.maxInputBytes || reference.geoidScale === 0
        || reference.south + (reference.rows - 1) * reference.stepLat > 90
        || (reference.columns - 1) * reference.stepLon > 360) return fail('INVALID_PROFILE')
      const startedAt = new Date().toISOString()
      const sourcePath = join(root, approved.path)
      const entry = await snapshot(sourcePath, approved.sha256, join(stage, 'input', 'g2018u4.bin'), signal)
      if (Number(entry.size) !== expectedSize) return fail('INPUT_CHANGED')
      await writeFile(join(stage, 'input', 'request.json'), jsonBytes({ latitude, longitude, frame, coordinateEpoch, verticalDatum }), { flag: 'wx', mode: 0o400, signal })
      const reply = await this.worker(stage, signal)
      if (reply.status !== 'ok') return fail('OUTPUT_QC_FAILED')
      const [{ geoidHeightM }] = reply.rows
      const orthometricHeightM = ellipsoidHeightM - geoidHeightM
      const output = request.output
      const summary = {
        schema_id: 'gis-harness/geoid18-height@1.0', model: reference.model, grid: reference.grid,
        revision: reference.revision, frame, coordinateEpoch, verticalDatum, latitude, longitude, unit: source.unit,
        ellipsoidHeightM, geoidHeightM, orthometricHeightM, interpolation: 'NATURAL_SPLINE_6X6',
        datumApplicability: 'CALLER_DECLARED', uncertainty: 'NOT_EVALUATED',
        summaryRef: output + '/summary.json', receiptRef: output + '/receipt.json',
      }
      const data = jsonBytes(summary)
      const receipt = jsonBytes({
        schema_id: 'gis-harness/geoid18-height-receipt@1.0', plugin: name, pluginVersion: '0.1.0', tool,
        callId: String(exec.callId), sessionId: String(session.id), parameters: request,
        ...selection.evidence,
        input: selection.evidence?.profilePack
          ? { ref: approved.path, bytes: expectedSize, sha256: reference.gridSha256 }
          : { ...source, ref: approved.path },
        ...(selection.evidence?.profilePack && { referenceSpec: reference }),
        method: { id: selection.evidence?.profilePack ? 'declared-grid-interior-spline@1.0' : 'geoid18-conus4-interior-spline@1.0',
          sign: 'H = h - N',
          horizontal: 'Signed decimal degrees in ' + reference.frame + ', east-positive longitude',
          interpolation: 'Separable natural cubic spline on a complete interior 6 by 6 stencil',
          edge: 'No fallback, extrapolation or datum area certification' },
        backend: { ...backend, variant: profile.variant, decoder: 'CPython struct and local splines' },
        execution: { state: 'completed', exitCode: 0, startedAt, verifiedAt: new Date().toISOString(), limits,
          taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null,
          attemptId: process.env.GIS_TASK_ATTEMPT_ID ?? null },
        qc: { engineering: 'PASS', grid: 'COVERED_INTERIOR', scientific: 'NOT_EVALUATED' },
        limitations: ['The caller supplies the compatible frame, coordinate epoch and target vertical datum',
          'Uncertainty grids, other vertical datums, time propagation and surveyed control accuracy are outside the operation'],
        outputs: { 'summary.json': { bytes: data.length, sha256: sha(data) } },
      })
      await this.publish(parent, parentIdentity, target, { 'summary.json': data, 'receipt.json': receipt }, signal, async () => {
        authorize()
        const current = await stat(sourcePath)
        if (!current || !sameFile(current, entry) || await real(sourcePath) !== sourcePath) fail('INPUT_CHANGED')
      })
      if (signal.aborted) throw new GeodesyReferenceError('OUTPUT_COMMITTED', summary.receiptRef)
      return summary
    } catch (error) {
      if (SandboxError.requiresInspection(error)) {
        this.uncertain = true
        throw error
      }
      if (error instanceof SandboxError && (error.code !== 'CANCELLED' || !signal.aborted)) throw error
      if (error instanceof GeodesyReferenceError || error instanceof ProfileError) throw error
      if (signal.aborted) return fail(timeout.aborted && !exec.signal.aborted && !this.lifetime.signal.aborted ? 'TIMEOUT' : 'CANCELLED')
      return fail('OUTPUT_QC_FAILED')
    } finally {
      if (!this.uncertain) await this.remove(stage)
    }
  }

  private async publish(parent: string, approved: BigIntStats, output: string, products: Record<string, Buffer>,
    signal: AbortSignal, verify: () => Promise<void>) {
    await publishArtifacts(parent, output, products, signal, verify, approved)
  }
}

/**
 * Probe the pinned GEOID18 evaluator and register one tool. Disposal awaits the current operation.
 * @param ctx - Native DSH services required by the adapter.
 * @param config Deployment workspace and grid approvals.
 * @returns A promise that resolves after registration or rejects an invalid deployment.
 */
export async function apply(ctx: Context, config: Config) {

  const verified = configSpec.safeParse(config)
  if (!verified.success) return fail('INVALID_REQUEST')
  const runner = new Runner(ctx, verified.data)
  const backend = await runner.preflight()
  const registration = defineTool({
    name: tool,
    description: 'Evaluate NOAA GEOID18 CONUS grid 4 and derive model NAVD88 height from NAD83(2011) ellipsoid height at epoch 2010.0.',
    parameters: {
      ...profileFields,
      input: { type: 'string', required: true, description: 'Approved corrected NOAA GEOID18 CONUS grid 4 binary under assets' },
      latitude: { type: 'number', required: true, description: 'North-positive latitude in decimal degrees' },
      longitude: { type: 'number', required: true, description: 'East-positive signed longitude in decimal degrees' },
      ellipsoidHeightM: { type: 'number', required: true, description: 'NAD83(2011) ellipsoid height in metres' },
      frame: { type: 'string', required: true, description: 'Source frame NAD83(2011)' },
      coordinateEpoch: { type: 'number', required: true, description: 'Source coordinate epoch 2010.0' },
      verticalDatum: { type: 'string', required: true, description: 'Target vertical datum NAVD88' },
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
