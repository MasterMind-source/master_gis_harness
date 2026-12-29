/** Register the fixed-datum leveling adapter in a local DSH Session. */
import { withComposite } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { SandboxError, pinnedPath, usesOci, runStaged, publishArtifacts } from '@deepseek-ai/dsh-gis-sandbox-runner'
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
import profile from './backend-profile.json' with { type: 'json' }

import { governance, publicationEvidence, publicationFields, workflowContract } from './v8.ts'

export { workflowContract } from './v8.ts'

/** Canonical plugin identity and native loader name. */
export const name = 'gis-survey-adjustment'
/** Native host services required by the leveling adapter. */
export const inject = ['tools', 'sessions', 'sandboxPolicy']
const tool = workflowContract.toolName
const app = dirname(fileURLToPath(import.meta.url))
const { limits } = profile
const sourcePattern = /^assets\/(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\/){0,5}[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\.gkf$/u
const runPattern = /^runs\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u
const hashPattern = /^[a-f0-9]{64}$/u
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const jsonBytes = (value: object) => Buffer.from(JSON.stringify(value) + '\n')
const real = (path: string) => realpath(path).catch(() => undefined)
const sameInode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameFile = (a: BigIntStats, b: BigIntStats) => sameInode(a, b)
  && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

const messages = {
  BACKEND_UNAVAILABLE: 'Provide a hash-approved GNU Gama 2.33 executable and the local Linux sandbox runtime.',
  BACKEND_FAILED: 'The isolated GNU Gama worker failed.',
  PATH_DENIED: 'Use a deployment-approved GKF file and a writable runs directory in the active Session workspace.',
  INVALID_REQUEST: 'Provide an approved assets file and an unused runs directory.',
  INVALID_NETWORK: 'Use UTF-8 GKF with one group of height differences, an explicit a priori model and 95% confidence.',
  INVALID_WEIGHT: 'Declare positive observation standard deviations in millimetres or section lengths in kilometres with sigma-apr.',
  INSUFFICIENT_NETWORK: 'Supply a connected network with one fixed height and positive degrees of freedom.',
  INPUT_CHANGED: 'Restore the input file to its deployment-approved SHA-256.',
  BUDGET_EXCEEDED: 'Reduce the network to the published size limits.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The staged adjustment and receipt failed readback.',
  BUSY: 'Wait for the active adjustment to finish.',
  TIMEOUT: 'The operation deadline expired before publication.',
  CANCELLED: 'The adjustment stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit, cleanup or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
type ErrorCode = keyof typeof messages
class AdjustmentError extends Error {
  constructor(readonly code: ErrorCode, detail?: string) {
    super(code + ': ' + messages[code] + (detail ? ' ' + detail : ''))
  }
}
function fail(code: ErrorCode): never { throw new AdjustmentError(code) }

const absolutePath = z.string().refine(path => isAbsolute(path) && path === resolve(path) && path !== '/')
const metadata = z.string().trim().min(1).max(240)
const approval = z.strictObject({
  path: z.string().refine(path => sourcePattern.test(path.replace(/\.json$/, '.gkf'))),
  sha256: z.string().regex(hashPattern),
  source: metadata,
  sourceVersion: metadata,
  license: metadata,
  verticalDatum: metadata,
  heightType: z.enum(['LOCAL', 'ORTHOMETRIC']),
})
const configSpec = z.strictObject({
  workspaceRoot: absolutePath,
  backendPath: absolutePath,
  backendSha256: z.string().regex(hashPattern),
  inputs: z.array(approval).min(1).max(32),
}).refine(config => new Set(config.inputs.map(value => value.path)).size === config.inputs.length)

/** Deployment-owned executable, file approvals and declared vertical reference. */
export type Config = z.infer<typeof configSpec>
/** Native loader deployment schema. */
export const Config: schema<Config> = schema.object({
  workspaceRoot: schema.string().required(),
  backendPath: schema.string().required(),
  backendSha256: schema.string().required(),
  inputs: schema.array(schema.object({
    path: schema.string().required(),
    sha256: schema.string().required(),
    source: schema.string().required(),
    sourceVersion: schema.string().required(),
    license: schema.string().required(),
    verticalDatum: schema.string().required(),
    heightType: schema.union(['LOCAL', 'ORTHOMETRIC']).required(),
  })).required(),
})

const requestSpec = z.strictObject({ input: z.string().regex(sourcePattern), output: z.string().regex(runPattern) })
type Request = z.infer<typeof requestSpec>
const statistics = z.strictObject({
  pointCount: z.int().min(2).max(limits.maxPoints),
  fixedPointId: z.string().min(1).max(48),
  fixedHeightM: z.number().min(-12000).max(10000),
  observationCount: z.int().min(2).max(limits.maxObservations),
  unknownCount: z.int().positive(),
  degreesOfFreedom: z.int().positive(),
  datumDefect: z.literal(0),
  weightedSumSquares: z.number().nonnegative(),
  aprioriVarianceFactor: z.literal(1),
  aposterioriVarianceFactor: z.number().nonnegative(),
  sigma0PriorMm: z.number().positive(),
  sigma0PosteriorMm: z.number().nonnegative(),
  maxAbsResidualM: z.number().nonnegative(),
  globalTest: z.strictObject({
    confidence: z.literal(0.95),
    status: z.enum(['PASS', 'FAIL']),
    sigmaRatio: z.number().nonnegative(),
    lower: z.number().nonnegative(),
    upper: z.number().nonnegative(),
  }),
}).refine(value => value.pointCount === value.unknownCount + 1
  && value.observationCount === value.unknownCount + value.degreesOfFreedom)
const pointId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$/u)
const adjustmentSpec = z.strictObject({
  statistics,
  points: z.array(z.strictObject({
    id: pointId, heightM: z.number().min(-50000).max(50000), fixed: z.boolean(),
    priorStddevM: z.number().positive().nullable(),
  })).min(2).max(limits.maxPoints),
  observations: z.array(z.strictObject({
    index: z.int().positive(), from: pointId, to: pointId,
    observedM: z.number().min(-22000).max(22000), priorStddevM: z.number().min(1e-5).max(10),
    sourceDistanceKm: z.number().min(0.0001).max(1000).nullable(),
    weightModel: z.enum(['EXPLICIT_STDDEV', 'SIGMA0_SQRT_DISTANCE_KM']),
    adjustedM: z.number(), residualM: z.number(), adjustedStddevM: z.number().nonnegative(),
    absoluteStandardizedResidual: z.number().nonnegative().nullable(),
  })).min(2).max(limits.maxObservations),
  heightCovariance: z.strictObject({
    pointIds: z.array(pointId).min(1).max(limits.maxPoints - 1), scale: z.literal('APRIORI'),
    upperRowsM2: z.array(z.array(z.number()).min(1).max(limits.maxPoints - 1)).min(1).max(limits.maxPoints - 1),
  }),
})
const close = (a: number, b: number, absolute = 1e-8, relative = 2e-7) =>
  Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= Math.max(absolute, relative * Math.abs(b))

/**
 * Recompute observation residuals and validate the adjustment and covariance tables.
 * @param value - Parsed staged Gama adjustment artifact.
 * @returns Checked adjustment, or undefined on invalid or contradictory readback.
 */
export function checkAdjustment(value: unknown): z.output<typeof adjustmentSpec> | undefined {
  const parsed = adjustmentSpec.safeParse(value)
  if (!parsed.success) return
  const detail = parsed.data
  const { statistics: stats, points, observations, heightCovariance: cov } = detail
  const heights = new Map(points.map(point => [point.id, point]))
  const fixed = points.filter(point => point.fixed)
  const unknowns = points.filter(point => !point.fixed)
  if (heights.size !== points.length || points.length !== stats.pointCount
    || observations.length !== stats.observationCount || fixed.length !== 1
    || fixed[0]?.id !== stats.fixedPointId || fixed[0].heightM !== stats.fixedHeightM || fixed[0].priorStddevM !== null
    || cov.pointIds.length !== unknowns.length || cov.upperRowsM2.length !== unknowns.length
    || unknowns.some((point, i) => point.id !== cov.pointIds[i])) return
  for (const [i, row] of cov.upperRowsM2.entries()) {
    const diagonal = row[0]
    const prior = unknowns[i]?.priorStddevM
    if (row.length !== unknowns.length - i || diagonal === undefined || diagonal <= 0
      || prior === undefined || prior === null || !close(prior, Math.sqrt(diagonal))) return
    for (let j = 1; j < row.length; j++) {
      const bound = Math.sqrt(diagonal) * Math.sqrt(cov.upperRowsM2[i + j]?.[0] ?? NaN)
      if (!Number.isFinite(bound) || Math.abs(row[j] ?? NaN) > bound * (1 + 2e-7)) return
    }
  }
  const adjacent = new Map(points.map(point => [point.id, new Set<string>()]))
  let squares = 0
  let maxResidual = 0
  for (const [i, observation] of observations.entries()) {
    const from = heights.get(observation.from)
    const to = heights.get(observation.to)
    if (observation.index !== i + 1 || !from || !to || from === to) return
    const distance = observation.sourceDistanceKm
    if (distance === null ? observation.weightModel !== 'EXPLICIT_STDDEV'
      : observation.weightModel !== 'SIGMA0_SQRT_DISTANCE_KM'
        || !close(observation.priorStddevM, stats.sigma0PriorMm * Math.sqrt(distance) / 1000, 1e-12)) return
    const residual = observation.adjustedM - observation.observedM
    if (!close(observation.adjustedM, to.heightM - from.heightM, 1e-8, 0) || !close(observation.residualM, residual, 1e-12, 0)) return
    squares += (residual / observation.priorStddevM) ** 2
    maxResidual = Math.max(maxResidual, Math.abs(residual))
    // Both lookup maps are keyed by the same validated point IDs.
    const fromNeighbors = adjacent.get(from.id) as Set<string>
    const toNeighbors = adjacent.get(to.id) as Set<string>
    fromNeighbors.add(to.id)
    toNeighbors.add(from.id)
  }
  const reached = new Set([stats.fixedPointId])
  for (const id of reached) for (const neighbor of adjacent.get(id) as Set<string>) reached.add(neighbor)
  const ratio = stats.sigma0PosteriorMm / stats.sigma0PriorMm
  const global = stats.globalTest
  // Gama prints the global test ratio and both critical values to three decimal places.
  const printedTolerance = 5e-4 + Number.EPSILON * Math.max(1, Math.abs(ratio))
  if (reached.size !== points.length || !close(squares, stats.weightedSumSquares)
    || !close(maxResidual, stats.maxAbsResidualM, 1e-12, 0)
    || !close(stats.aposterioriVarianceFactor, stats.weightedSumSquares / stats.degreesOfFreedom)
    || !close(ratio ** 2, stats.aposterioriVarianceFactor)
    || global.lower > global.upper || !close(global.sigmaRatio, ratio, printedTolerance, 0)
    || (global.status === 'PASS' && (ratio < global.lower - printedTolerance || ratio > global.upper + printedTolerance))
    || (global.status === 'FAIL' && ratio > global.lower + printedTolerance && ratio < global.upper - printedTolerance)) return
  return detail
}

const runtimeIdentity = { python: z.string().regex(/^3\.\d+\.\d+$/u), version: z.literal(profile.version) }
const workerReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), ...runtimeIdentity }),
  z.strictObject({ status: z.literal('error'), code: z.enum([
    'BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'INVALID_NETWORK', 'INVALID_WEIGHT', 'INSUFFICIENT_NETWORK',
    'BUDGET_EXCEEDED', 'OUTPUT_QC_FAILED',
  ]) }),
  z.strictObject({ status: z.literal('ok'), ...runtimeIdentity, statistics }),
])

async function stat(path: string) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function snapshot(path: string, expectedHash: string, target: string, signal: AbortSignal, executable = false) {
  signal.throwIfAborted()
  const denied = executable ? 'BACKEND_UNAVAILABLE' : 'PATH_DENIED'
  const changed = executable ? 'BACKEND_UNAVAILABLE' : 'INPUT_CHANGED'
  const entry = await stat(path)
  const limit = executable ? limits.maxBinaryBytes : limits.maxInputBytes
  if (!entry?.isFile() || entry.nlink !== 1n || await real(path) !== path) return fail(denied)
  if (entry.size < 1n || entry.size > limit) return fail(executable ? denied : 'BUDGET_EXCEEDED')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => fail(denied))
  try {
    if (await pinnedPath(file, path) !== path || !sameFile(entry, await file.stat({ bigint: true }))) return fail(changed)
    const bytes = Buffer.alloc(Number(entry.size))
    for (let cursor = 0; cursor < bytes.length;) {
      signal.throwIfAborted()
      const { bytesRead } = await file.read(bytes, cursor, Math.min(bytes.length - cursor, 1024 * 1024), cursor)
      if (!bytesRead) return fail(changed)
      cursor += bytesRead
    }
    if (sha(bytes) !== expectedHash || !sameFile(entry, await file.stat({ bigint: true }))) return fail(changed)
    await writeFile(target, bytes, { flag: 'wx', mode: executable ? 0o500 : 0o400, signal })
    return entry
  } finally { await file.close() }
}

class Runner {
  private readonly lifetime = new AbortController()
  private pending?: Promise<unknown>
  private uncertain = false

  constructor(private readonly ctx: Context, private readonly config: Config) {}

  private async worker(stage: string, signal: AbortSignal, probe = false) {
    if (!usesOci()) await snapshot(this.config.backendPath, this.config.backendSha256, join(stage, 'input/gama-local'), signal, true)
    const stdout = await runStaged({ solver: 'gama-local', checks: { [usesOci() ? '/usr/bin/gama-local' : '/input/gama-local']: this.config.backendSha256 },
      worker: join(app, 'backend.py'), root: join(stage, 'input'),
      output: join(stage, 'result'), probe, governance, memoryBytes: limits.maxMemoryBytes, stdoutBytes: limits.maxReplyBytes }, signal)
    const parsed = workerReply.safeParse(JSON.parse(stdout))
    if (!parsed.success) return fail('OUTPUT_QC_FAILED')
    if (parsed.data.status === 'error') return fail(parsed.data.code)
    return parsed.data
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
      throw new AdjustmentError('OUTCOME_UNKNOWN')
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
    const call = this.adjust(request, exec)
    this.pending = call
    try { return await call } finally { delete this.pending }
  }

  private async adjust(request: Request, exec: ToolRunContext) {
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
    const target = basename(request.output)
    const parentIdentity = await stat(parent)
    if (!parentIdentity?.isDirectory() || await real(parent) !== parent) return fail('PATH_DENIED')
    if (await stat(join(parent, target))) return fail('OUTPUT_CONFLICT')
    const timeout = AbortSignal.timeout(limits.timeoutMs)
    const signal = AbortSignal.any([timeout, exec.signal, this.lifetime.signal])
    const stage = await this.stage()
    try {
      const startedAt = new Date().toISOString()
      const sourcePath = join(root, approved.path)
      const entry = await snapshot(sourcePath, approved.sha256, join(stage, 'input/network.gkf'), signal)
      const reply = await this.worker(stage, signal)
      if (reply.status !== 'ok') return fail('OUTPUT_QC_FAILED')
      const reference = { verticalDatum: approved.verticalDatum, heightType: approved.heightType, axis: 'H', unit: 'm' }
      const products: Record<string, Buffer> = {}
      for (const artifact of ['normalized.gkf', 'gama.xml', 'adjustment.json']) {
        const path = join(stage, 'result', artifact)
        const info = await stat(path)
        if (!info?.isFile() || info.nlink !== 1n || info.size < 1n || info.size > limits.maxResultBytes) return fail('OUTPUT_QC_FAILED')
        products[artifact] = await readFile(path, { signal })
      }
      const adjustment = products['adjustment.json']
      if (!adjustment) return fail('OUTPUT_QC_FAILED')
      const decoded = checkAdjustment(JSON.parse(adjustment.toString()))
      if (!decoded || !jsonBytes(decoded.statistics).equals(jsonBytes(reply.statistics))) return fail('OUTPUT_QC_FAILED')
      const identity = { plugin: name, pluginVersion: '0.1.0' as const, tool: tool,
        callId: String(exec.callId), sessionId: String(session.id) } as const
      const adjustmentRef = request.output + '/adjustment.json'
      products['adjustment.json'] = jsonBytes({ ...decoded, reference })
      const evidence = publicationEvidence(adjustmentRef, products['adjustment.json'], [
        ['points', decoded.statistics.pointCount, 'points', 'Checked leveling network points', 'statistics.pointCount'],
        ['degreesOfFreedom', decoded.statistics.degreesOfFreedom, '1', 'Observation count minus unknown height count', 'statistics.degreesOfFreedom'],
        ['maxAbsResidualM', decoded.statistics.maxAbsResidualM, 'm',
          'Largest absolute adjusted-minus-observed height difference', 'statistics.maxAbsResidualM'],
      ])
      const summary = {
        ...identity, ...evidence, success: true as const, execution: { state: 'completed' as const },
        qc: { status: 'PASSED' as const, readbackPassed: true as const },
        schema_id: 'gis-harness/leveling-adjustment@1.0' as const, model: 'LEVELING' as const, datumMode: 'SINGLE_FIXED_HEIGHT' as const,
        reference, statistics: decoded.statistics, scientificValidation: 'NOT_EVALUATED' as const,
        adjustmentRef, receiptRef: request.output + '/receipt.json',
      }
      products['summary.json'] = jsonBytes(summary)
      products['receipt.json'] = jsonBytes({
        schema_id: 'gis-harness/leveling-adjustment-receipt@1.0', ...identity, ...evidence, parameters: request,
        input: { ...approved, bytes: Number(entry.size), format: 'GKF' },
        backend: { name: profile.name, version: reply.version, variant: profile.variant, algorithm: profile.algorithm,
          executableSha256: this.config.backendSha256, python: reply.python },
        method: { observation: 'H_to - H_from', residual: 'adjusted minus observed', covarianceScale: 'APRIORI',
          observationCorrelation: 'INDEPENDENT', fixedHeight: 'HARD_CONSTRAINT', lengthWeight: 'sigma-apr * sqrt(distance_km)' },
        execution: { state: 'completed', exitCode: 0, startedAt, verifiedAt: new Date().toISOString(), limits,
          taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null,
          attemptId: process.env.GIS_TASK_ATTEMPT_ID ?? null },
        qc: { engineering: 'PASS', topology: 'CONNECTED_REDUNDANT', rank: 'FULL', observations: 'ALL_RETAINED',
          globalTest: reply.statistics.globalTest.status, measurementAccuracy: 'NOT_EVALUATED' },
        outputs: Object.fromEntries(Object.entries(products).map(([file, bytes]) => [file, { bytes: bytes.length, sha256: sha(bytes) }])),
      })
      await this.publish(parent, parentIdentity, target, products, signal, async () => {
        authorize()
        const current = await stat(sourcePath)
        if (!current || !sameFile(current, entry) || await real(sourcePath) !== sourcePath) fail('INPUT_CHANGED')
      })
      if (signal.aborted) throw new AdjustmentError('OUTPUT_COMMITTED', summary.receiptRef)
      return summary
    } catch (error) {
      if (SandboxError.requiresInspection(error)) {
        this.uncertain = true
        throw error
      }
      if (error instanceof SandboxError && (error.code !== 'CANCELLED' || !signal.aborted)) throw error
      if (error instanceof AdjustmentError) throw error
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
const integer = { type: 'integer', required: true } as const
const number = { type: 'number', required: true } as const
const obj = { type: 'object', required: true, additionalProperties: false } as const
/** Native output schema for the checked publication. */
export const outputSchema = { type: 'object', additionalProperties: false, properties: {
  ...publicationFields,
  schema_id: { ...string, const: 'gis-harness/leveling-adjustment@1.0' },
  model: { ...string, const: 'LEVELING' }, datumMode: { ...string, const: 'SINGLE_FIXED_HEIGHT' },
  scientificValidation: { ...string, const: 'NOT_EVALUATED' }, adjustmentRef: string, receiptRef: string,
  reference: { ...obj, properties: {
    verticalDatum: string, heightType: { ...string, enum: ['LOCAL', 'ORTHOMETRIC'] }, axis: string, unit: string,
  } },
  statistics: { ...obj, properties: {
    pointCount: integer, fixedPointId: string, fixedHeightM: number, observationCount: integer,
    unknownCount: integer, degreesOfFreedom: integer, datumDefect: integer, weightedSumSquares: number,
    aprioriVarianceFactor: number, aposterioriVarianceFactor: number, sigma0PriorMm: number,
    sigma0PosteriorMm: number, maxAbsResidualM: number,
    globalTest: { ...obj, properties: {
      confidence: number, status: { ...string, enum: ['PASS', 'FAIL'] }, sigmaRatio: number, lower: number, upper: number,
    } },
  } },
} } as const

/**
 * Verify the pinned backend and register the leveling tool. Unload waits for active work to settle.
 * @param ctx - Native DSH services required by the adapter.
 * @param config Deployment-owned backend, workspace and network approvals.
 * @returns A promise that resolves after registration or rejects an invalid deployment.
 */
export async function apply(ctx: Context, config: Config) {

  const verified = configSpec.safeParse(config)
  if (!verified.success) return fail('INVALID_REQUEST')
  const runner = new Runner(ctx, verified.data)
  await runner.preflight()
  const registration = withComposite(ctx, defineTool({
    name: tool,
    description: 'Adjust one authorized fixed-datum leveling network with GNU Gama. Returns counts, residual statistics and receipts, with detailed heights and covariance in the adjustment file.',
    parameters: {
      input: { type: 'string', required: true, description: 'Deployment-approved UTF-8 GKF leveling input under assets' },
      output: { type: 'string', required: true, description: 'A new runs/name in the Session workspace' },
    },
    output: { schema: outputSchema,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute(args, exec) {
      const request = requestSpec.safeParse(args)
      if (!request.success) return fail('INVALID_REQUEST')
      return runner.execute(request.data, exec)
    },
  }), import.meta.url,
  'One approved .json closed traverse with legs {eastM,northM,interiorDeg,riseM} to .json closure diagnostics. options {linearToleranceM,angularToleranceArcsec,elevationToleranceM}.', {
    workspaceRoot: config.workspaceRoot, maxFileBytes: limits.maxInputBytes,
    maxOutputBytes: limits.maxResultBytes, timeoutMs: limits.timeoutMs,
    outputRoot: 'runs',
    authorize: (exec, inputs) => {
      const approved = verified.data.inputs.find(a => a.path === inputs[0] && a.path.endsWith('.json'))
      if (approved && exec.agent && ctx.sessions.get(exec.agent.id) === exec.agent.session) return [approved.sha256]
    },
  })
  ctx.effect(() => {
    const unregister = ctx.tools.register(registration)
    return async () => { unregister(); await runner.dispose() }
  })
}
