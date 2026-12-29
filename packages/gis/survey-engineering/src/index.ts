/** Register project-local two-dimensional setout in native DSH. */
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
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import profile from './backend-profile.json' with { type: 'json' }

import { governance, publicationEvidence, publicationFields, workflowContract } from './v8.ts'

export { workflowContract } from './v8.ts'

/** Canonical plugin identity and native loader name. */
export const name = 'gis-survey-engineering'
/** Native services required for authorized setout and managed execution. */
export const inject = ['tools', 'sessions', 'sandboxPolicy']
const tool = workflowContract.toolName
const app = dirname(fileURLToPath(import.meta.url))
const { limits } = profile
const sourcePattern = /^assets\/(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\/){0,5}[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\.setout\.json$/u
const runPattern = /^runs\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u
const hashPattern = /^[a-f0-9]{64}$/u
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const jsonBytes = (value: object) => Buffer.from(JSON.stringify(value) + '\n')
const real = (path: string) => realpath(path).catch(() => undefined)
const sameInode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameFile = (a: BigIntStats, b: BigIntStats) => sameInode(a, b)
  && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

const messages = {
  BACKEND_UNAVAILABLE: 'Provision the verified Fedora PyQGIS 3.44.12 backend and Linux sandbox.',
  BACKEND_FAILED: 'The isolated QGIS geometry worker failed.',
  PATH_DENIED: 'Use a deployment-approved setout file and a writable Session runs directory.',
  INVALID_REQUEST: 'Provide an approved setout path and a new runs directory.',
  INPUT_CHANGED: 'Restore the approved source file SHA-256.',
  INVALID_SCHEMA: 'Use the closed setout version 1 JSON fields and unique property names.',
  INVALID_REFERENCE: 'Use a metre-based LOCAL grid with E_N axes, grid north and horizontal grid distance.',
  DATASET_CONTEXT_MISMATCH: 'The file grid or orientation source differs from the deployment approval.',
  INVALID_COORDINATE: 'Provide finite eastings and northings within the published limits.',
  INVALID_ORIENTATION: 'Provide a normalized backsight azimuth and a supported angular tolerance in radians.',
  ORIENTATION_MISMATCH: 'The declared backsight azimuth and its coordinate-derived direction exceed the allowed tolerance.',
  DEGENERATE_STATION: 'Keep the station-to-backsight distance within the published range.',
  DUPLICATE_ID: 'Use distinct station, backsight and target IDs.',
  INVALID_TARGET_GEOMETRY: 'Keep each target within the published horizontal distance range.',
  BUDGET_EXCEEDED: 'Keep the input within the published byte and target limits.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The backend calculation or staged artifacts failed readback.',
  BUSY: 'Wait for the active setout calculation to finish.',
  TIMEOUT: 'The setout deadline expired before publication.',
  CANCELLED: 'The setout calculation stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit, cleanup or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
type ErrorCode = keyof typeof messages
class SetoutError extends Error {
  constructor(readonly code: ErrorCode, detail?: string) {
    super(code + ': ' + messages[code] + (detail ? ' ' + detail : ''))
  }
}
function fail(code: ErrorCode): never { throw new SetoutError(code) }

const absolutePath = z.string().refine(path => isAbsolute(path) && path === resolve(path) && path !== '/')
const metadata = z.string().trim().min(1).max(240)
const localGrid = z.string().regex(/^LOCAL:[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$/u)
const pointId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$/u)
const approval = z.strictObject({
  path: z.string().regex(sourcePattern), sha256: z.string().regex(hashPattern),
  crs: localGrid, orientationRef: metadata, controlApproval: metadata,
  source: metadata, sourceVersion: metadata, terms: metadata,
})
const configSpec = z.strictObject({
  workspaceRoot: absolutePath, inputs: z.array(approval).min(1).max(32),
}).refine(config => new Set(config.inputs.map(item => item.path)).size === config.inputs.length)

/** Deployment approvals for exact input files, control coordinates and orientation. */
export type Config = z.infer<typeof configSpec>
/** Native loader deployment schema. */
export const Config: schema<Config> = schema.object({
  workspaceRoot: schema.string().required(),
  inputs: schema.array(schema.object({
    path: schema.string().required(), sha256: schema.string().required(),
    crs: schema.string().required(), orientationRef: schema.string().required(), controlApproval: schema.string().required(),
    source: schema.string().required(), sourceVersion: schema.string().required(), terms: schema.string().required(),
  })).required(),
})
const requestSpec = z.strictObject({ input: z.string().regex(sourcePattern), output: z.string().regex(runPattern) })
type Request = z.infer<typeof requestSpec>
const position = z.number().min(-limits.maxCoordinateM).max(limits.maxCoordinateM)
const distance = z.number().min(limits.minSightM).max(limits.maxSightM)
const angle = z.number().min(0).lt(2 * Math.PI)
const targetRecord = z.strictObject({
  targetId: pointId, eastingM: position, northingM: position, distanceM: distance,
  azimuthRad: angle, relativeAngleRad: angle,
})
const statistics = z.strictObject({
  stationId: pointId, backsightId: pointId,
  targetCount: z.int().min(1).max(limits.maxTargets), backsightDistanceM: distance,
  declaredBacksightAzimuthRad: angle, derivedBacksightAzimuthRad: angle,
  backsightMismatchRad: z.number().min(0).max(Math.PI),
  backsightToleranceRad: z.number().min(1e-10).max(0.01),
  minDistanceM: distance, maxDistanceM: distance,
  maxReconstructionDifferenceM: z.number().min(0).max(limits.maxReconstructionDifferenceM),
  firstTarget: targetRecord,
}).refine(value => value.stationId !== value.backsightId
  && value.backsightMismatchRad <= value.backsightToleranceRad
  && value.minDistanceM <= value.firstTarget.distanceM
  && value.firstTarget.distanceM <= value.maxDistanceM)
const coordinate = { id: pointId, easting_m: position, northing_m: position }
const station = z.strictObject(coordinate)
const backsight = z.strictObject({ ...coordinate, azimuth_rad: angle })
const referenceSpec = {
  crs: localGrid, axisOrder: z.literal('E_N'), linearUnit: z.literal('m'), angleUnit: z.literal('rad'),
  angleConvention: z.literal('clockwise_from_grid_north'), distanceType: z.literal('grid_horizontal'),
}
const detailSpec = z.strictObject({
  ...referenceSpec, station, backsight, statistics, results: z.array(targetRecord).min(1).max(limits.maxTargets),
})
const designSpec = z.strictObject({
  schema_version: z.literal('1'), station, backsight, targets: z.array(station).min(1).max(limits.maxTargets),
  crs: localGrid, axis_order: z.literal('E_N'), linear_unit: z.literal('m'),
  angle_convention: z.literal('clockwise_from_grid_north'), distance_type: z.literal('grid_horizontal'),
  orientation_ref: metadata, backsight_tolerance_rad: z.number().min(1e-10).max(0.01),
})
const tau = 2 * Math.PI
const normalizeAngle = (radians: number) => {
  const value = radians < 0 ? radians + tau : radians
  return value === tau ? 0 : value
}
const angularDistance = (a: number, b: number) => Math.min(Math.abs(a - b), tau - Math.abs(a - b))

/**
 * Recompute setout geometry from the approved design and check every persisted row.
 * @param value - Parsed setout artifact.
 * @param source - Parsed approved design snapshot.
 * @param approved - Deployment-approved local grid and orientation reference.
 * @returns Checked setout rows and statistics, or undefined if they disagree.
 */
export function checkSetout(value: unknown, source: unknown, approved: { crs: string; orientationRef: string }):
  z.output<typeof detailSpec> | undefined {
  const parsed = detailSpec.safeParse(value)
  const design = designSpec.safeParse(source)
  if (!parsed.success || !design.success) return
  const detail = parsed.data
  const input = design.data
  const stats = detail.statistics
  const [firstTarget] = detail.results
  if (detail.crs !== approved.crs || input.crs !== approved.crs || input.orientation_ref !== approved.orientationRef
    || !jsonBytes(detail.station).equals(jsonBytes(input.station)) || !jsonBytes(detail.backsight).equals(jsonBytes(input.backsight))
    || stats.stationId !== input.station.id || stats.backsightId !== input.backsight.id
    || stats.backsightToleranceRad !== input.backsight_tolerance_rad
    || stats.declaredBacksightAzimuthRad !== input.backsight.azimuth_rad
    || detail.results.length !== input.targets.length || detail.results.length !== stats.targetCount
    || firstTarget === undefined || !jsonBytes(firstTarget).equals(jsonBytes(stats.firstTarget))) return
  const vector = (point: z.infer<typeof station>) => {
    const e = point.easting_m - input.station.easting_m
    const n = point.northing_m - input.station.northing_m
    return { distance: Math.hypot(e, n), azimuth: normalizeAngle(Math.atan2(e, n)) }
  }
  const baseline = vector(input.backsight)
  const angleTolerance = 1e-12
  const distanceTolerance = 1e-9
  if (Math.abs(baseline.distance - stats.backsightDistanceM) > distanceTolerance
    || angularDistance(baseline.azimuth, stats.derivedBacksightAzimuthRad) > angleTolerance
    || Math.abs(angularDistance(baseline.azimuth, input.backsight.azimuth_rad) - stats.backsightMismatchRad) > angleTolerance) return
  const ids = new Set([stats.stationId, stats.backsightId])
  let min = Infinity
  let max = 0
  let maxError = 0
  for (const [i, row] of detail.results.entries()) {
    const target = input.targets[i]
    if (target === undefined) return
    const expected = vector(target)
    if (row.targetId !== target.id || ids.has(row.targetId)
      || row.eastingM !== target.easting_m || row.northingM !== target.northing_m
      || Math.abs(row.distanceM - expected.distance) > distanceTolerance
      || angularDistance(row.azimuthRad, expected.azimuth) > angleTolerance
      || angularDistance(row.relativeAngleRad, normalizeAngle(expected.azimuth - input.backsight.azimuth_rad)) > angleTolerance) return
    ids.add(row.targetId)
    min = Math.min(min, row.distanceM)
    max = Math.max(max, row.distanceM)
    const reconstructedE = input.station.easting_m + row.distanceM * Math.sin(row.azimuthRad)
    const reconstructedN = input.station.northing_m + row.distanceM * Math.cos(row.azimuthRad)
    maxError = Math.max(maxError, Math.hypot(reconstructedE - row.eastingM, reconstructedN - row.northingM))
  }
  if (min !== stats.minDistanceM || max !== stats.maxDistanceM || maxError > limits.maxReconstructionDifferenceM
    || Math.abs(maxError - stats.maxReconstructionDifferenceM) > 5e-9) return
  return detail
}

const identity = { python: z.string().regex(/^3\.14\.\d+$/u), version: z.literal(profile.version) }
const workerReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), ...identity }),
  z.strictObject({ status: z.literal('error'), code: z.enum([
    'BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'INVALID_SCHEMA', 'INVALID_REFERENCE', 'DATASET_CONTEXT_MISMATCH',
    'INVALID_COORDINATE', 'INVALID_ORIENTATION', 'ORIENTATION_MISMATCH', 'DEGENERATE_STATION',
    'DUPLICATE_ID', 'INVALID_TARGET_GEOMETRY', 'BUDGET_EXCEEDED', 'OUTPUT_QC_FAILED',
  ]) }),
  z.strictObject({ status: z.literal('ok'), ...identity, statistics }),
])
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
    if (await pinnedPath(file, path) !== path || !sameFile(entry, await file.stat({ bigint: true }))) return fail('INPUT_CHANGED')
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
      output: join(stage, 'result'), probe, governance, memoryBytes: limits.maxMemoryBytes, stdoutBytes: limits.maxReplyBytes }, signal)
    const checked = workerReply.safeParse(JSON.parse(stdout))
    if (!checked.success) return fail('OUTPUT_QC_FAILED')
    if (checked.data.status === 'error') return fail(checked.data.code)
    return checked.data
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
    try { await rm(path, { recursive: true, force: true }) }
    catch (_publicationError) {
      this.uncertain = true
      throw new SetoutError('OUTCOME_UNKNOWN')
    }
  }

  async preflight() {
    const root = this.config.workspaceRoot
    if (await real(root) !== root || !(await stat(root))?.isDirectory()) return fail('PATH_DENIED')

    const stage = await this.stage()
    try {
      const reply = await this.worker(stage, AbortSignal.timeout(limits.timeoutMs), true)
      if (reply.status !== 'ready') return fail('BACKEND_UNAVAILABLE')
    } finally {
      if (!this.uncertain) await this.remove(stage)
    }
  }

  async dispose() {
    this.lifetime.abort()
    await this.pending?.catch(() => undefined)
  }

  async execute(request: Request, exec: ToolRunContext) {
    if (this.uncertain) return fail('OUTCOME_UNKNOWN')
    if (this.pending) return fail('BUSY')
    const call = this.setout(request, exec)
    this.pending = call
    try { return await call } finally { delete this.pending }
  }

  private async setout(request: Request, exec: ToolRunContext) {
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
    const parent = join(root, 'runs')
    const target = request.output.slice('runs/'.length)
    const parentIdentity = await stat(parent)
    if (!parentIdentity?.isDirectory() || await real(parent) !== parent) return fail('PATH_DENIED')
    if (await stat(join(parent, target))) return fail('OUTPUT_CONFLICT')
    const timeout = AbortSignal.timeout(limits.timeoutMs)
    const signal = AbortSignal.any([timeout, exec.signal, this.lifetime.signal])
    const stage = await this.stage()
    try {
      const startedAt = new Date().toISOString()
      const source = join(root, approved.path)
      const stagedInput = join(stage, 'input/points.json')
      const original = await snapshot(source, approved.sha256, stagedInput, signal)
      await writeFile(join(stage, 'input/approval.json'), jsonBytes({ crs: approved.crs, orientationRef: approved.orientationRef }),
        { flag: 'wx', mode: 0o400, signal })
      const reply = await this.worker(stage, signal)
      if (reply.status !== 'ok') return fail('OUTPUT_QC_FAILED')
      const reference = { crs: approved.crs, axisOrder: 'E_N', linearUnit: 'm', angleUnit: 'rad',
        angleConvention: 'clockwise_from_grid_north', distanceType: 'grid_horizontal' }
      const resultPath = join(stage, 'result/setout.json')
      const info = await stat(resultPath)
      if (!info?.isFile() || info.nlink !== 1n || info.size < 1n || info.size > limits.maxResultBytes) return fail('OUTPUT_QC_FAILED')
      const bytes = await readFile(resultPath, { signal })
      const design: unknown = JSON.parse(await readFile(stagedInput, { encoding: 'utf8', signal }))
      const decoded = checkSetout(JSON.parse(bytes.toString()), design, approved)
      if (!decoded || !jsonBytes(decoded.statistics).equals(jsonBytes(reply.statistics))) return fail('OUTPUT_QC_FAILED')
      const identity = { plugin: name, pluginVersion: '0.1.0' as const, tool: tool,
        callId: String(exec.callId), sessionId: String(session.id) } as const
      const setoutRef = request.output + '/setout.json'
      const evidence = publicationEvidence(setoutRef, bytes, [
        ['targets', decoded.statistics.targetCount, 'points', 'Checked setout target rows', 'statistics.targetCount'],
        ['shortestDistanceM', decoded.statistics.minDistanceM, 'm', 'Shortest horizontal grid distance', 'statistics.minDistanceM'],
        ['longestDistanceM', decoded.statistics.maxDistanceM, 'm', 'Longest horizontal grid distance', 'statistics.maxDistanceM'],
      ])
      const summary = {
        ...identity, ...evidence, success: true as const, execution: { state: 'completed' as const },
        qc: { status: 'PASSED' as const, readbackPassed: true as const },
        schema_id: 'gis-harness/survey-local-setout@1.0' as const, profile: profile.id, reference,
        statistics: decoded.statistics, scientificValidation: 'NOT_EVALUATED' as const,
        setoutRef, receiptRef: request.output + '/receipt.json',
      }
      const products: Record<string, Buffer> = { 'summary.json': jsonBytes(summary), 'setout.json': bytes }
      products['receipt.json'] = jsonBytes({
        schema_id: 'gis-harness/survey-local-setout-receipt@1.0', ...identity, ...evidence, parameters: request,
        input: { ...approved, bytes: Number(original.size), format: 'SET_OUT_JSON_V1' },
        reference,
        backend: { name: profile.name, version: reply.version, variant: profile.variant,
          python: reply.python, bindingSha256: profile.bindingSha256, coreSha256: profile.coreSha256 },
        method: { distance: 'QgsPointXY.distance', azimuth: 'QgsPointXY.azimuth converted to radians in [0, 2π)',
          relativeAngle: 'clockwise from the approved backsight', reconstruction: 'QgsPointXY.project' },
        execution: { state: 'completed', exitCode: 0, startedAt, verifiedAt: new Date().toISOString(), limits,
          taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null,
          attemptId: process.env.GIS_TASK_ATTEMPT_ID ?? null },
        qc: { engineering: 'PASS', orientationConsistency: 'PASS', numericalReconstruction: 'PASS',
          measurementAccuracy: 'NOT_EVALUATED' },
        outputs: Object.fromEntries(Object.entries(products).map(([file, contents]) => [file, { bytes: contents.length,
          sha256: sha(contents) }])),
      })
      await this.publish(parent, parentIdentity, target, products, signal, async () => {
        authorize()
        const current = await stat(source)
        if (!current || !sameFile(current, original) || await real(source) !== source) fail('INPUT_CHANGED')
      })
      if (signal.aborted) throw new SetoutError('OUTPUT_COMMITTED', summary.receiptRef)
      return summary
    } catch (error) {
      if (SandboxError.requiresInspection(error)) {
        this.uncertain = true
        throw error
      }
      if (error instanceof SandboxError && (error.code !== 'CANCELLED' || !signal.aborted)) throw error
      if (error instanceof SetoutError) throw error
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

const string = { type: 'string', required: true } as const
const number = { type: 'number', required: true } as const
const obj = { type: 'object', required: true, additionalProperties: false } as const
/** Native output schema for the checked publication. */
export const outputSchema = { type: 'object', additionalProperties: false, properties: {
  ...publicationFields,
  schema_id: { ...string, const: 'gis-harness/survey-local-setout@1.0' }, profile: string,
  scientificValidation: { ...string, const: 'NOT_EVALUATED' }, setoutRef: string, receiptRef: string,
  reference: { ...obj, properties: {
    crs: string, axisOrder: string, linearUnit: string, angleUnit: string, angleConvention: string, distanceType: string,
  } },
  statistics: { ...obj, properties: {
    stationId: string, backsightId: string, targetCount: { type: 'integer', required: true },
    backsightDistanceM: number, declaredBacksightAzimuthRad: number, derivedBacksightAzimuthRad: number,
    backsightMismatchRad: number, backsightToleranceRad: number, minDistanceM: number,
    maxDistanceM: number, maxReconstructionDifferenceM: number,
    firstTarget: { ...obj, properties: {
      targetId: string, eastingM: number, northingM: number, distanceM: number, azimuthRad: number, relativeAngleRad: number,
    } },
  } },
} } as const

/**
 * Verify the QGIS geometry backend and register the known-station setout tool.
 * @param ctx - Native DSH services required by the adapter.
 * @param config Deployment-owned workspace and exact control and design file approvals.
 * @returns A promise that resolves after registration or rejects an invalid deployment.
 */
export async function apply(ctx: Context, config: Config) {

  const verified = configSpec.safeParse(config)
  if (!verified.success) return fail('INVALID_REQUEST')
  const runner = new Runner(ctx, verified.data)
  await runner.preflight()
  const registration = defineTool({
    name: tool,
    description: 'Compute horizontal grid distances and clockwise setout angles for an approved known-station LOCAL grid file. Returns a bounded summary and result and receipt references.',
    parameters: {
      input: { type: 'string', required: true, description: 'Deployment-approved local grid setout JSON file under assets' },
      output: { type: 'string', required: true, description: 'A new runs/name in the Session workspace' },
    },
    output: { schema: outputSchema,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute(args, exec) {
      const request = requestSpec.safeParse(args)
      if (!request.success) return fail('INVALID_REQUEST')
      return runner.execute(request.data, exec)
    },
  })
  ctx.effect(() => {
    const unregister = ctx.tools.register(registration)
    return async () => { unregister(); await runner.dispose() }
  })
}
