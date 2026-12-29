/** Register RTKLIB positioning and export recipes in a local DSH Session. */
import { SandboxError, pinnedPath, usesOci, runStaged, publishArtifacts } from '@deepseek-ai/dsh-gis-sandbox-runner'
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
import profile from './backend-profile.json' with { type: 'json' }
import { admittedRequest, recipeFields, resolveRecipe, sameRecipe } from './recipes.ts'

/** Canonical plugin identity and native loader name. */
export const name = 'gis-ext-rtklib'
/** Native host services required by the RTKLIB provider. */
export const inject = ['tools', 'sessions', 'sandboxPolicy']
const tool = 'ext.rtklib.submit'
const app = dirname(fileURLToPath(import.meta.url))
const { limits } = profile
const runPattern = /^runs\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u
const hashPattern = /^[a-f0-9]{64}$/u
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const jsonBytes = (value: object) => Buffer.from(JSON.stringify(value) + '\n')
const real = (path: string) => realpath(path).catch(() => undefined)
const sameInode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameFile = (a: BigIntStats, b: BigIntStats) => sameInode(a, b)
  && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

const messages = {
  ASSET_SNAPSHOT_DRIFT: 'Choose an available immutable recipe snapshot.',
  CAPABILITY_NOT_APPROVED: 'Choose a declared RTKLIB recipe.',
  INVALID_PARAMETERS: 'Use bounded parameters declared by the RTKLIB recipe.',
  BACKEND_UNAVAILABLE: 'Provide the pinned RTKLIB 2.4.3 b34 executable and the local Linux sandbox runtime.',
  BACKEND_FAILED: 'The isolated RTKLIB worker failed.',
  PATH_DENIED: 'Use a deployment-approved observation and navigation pair and a writable Session runs directory.',
  INVALID_REQUEST: 'Provide an approved dataset ID and an unused runs directory.',
  INPUT_CHANGED: 'Restore the approved observation and navigation file SHA-256 values.',
  INVALID_RINEX: 'Provide complete fixed-width RINEX observation and navigation records with valid epoch and station fields.',
  UNSUPPORTED_RINEX: 'Use plain GPS RINEX 2.10 OBS and NAV, explicit GPST and a C1 pseudorange.',
  NO_VALID_SOLUTION: 'RTKLIB did not return a valid GPS single-point solution for the supplied pair.',
  BUDGET_EXCEEDED: 'Reduce the input bytes, observation epochs or navigation records to the published limits.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The staged solution or receipt failed readback.',
  BUSY: 'Wait for the active solution to finish.',
  TIMEOUT: 'The operation deadline expired before publication.',
  CANCELLED: 'The RTKLIB operation stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit, cleanup or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
type ErrorCode = keyof typeof messages
class RtklibError extends Error {
  constructor(readonly code: ErrorCode, detail?: string) {
    super(code + ': ' + messages[code] + (detail ? ' ' + detail : ''))
  }
}
function fail(code: ErrorCode): never { throw new RtklibError(code) }

const absolutePath = z.string().refine(path => isAbsolute(path) && path === resolve(path) && path !== '/')
const metadata = z.string().trim().min(1).max(240)
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/u)
const assets = /^assets\/(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\/){0,5}[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\.\d{2}[on]$/u
const fileSpec = z.strictObject({ path: z.string().regex(assets), sha256: z.string().regex(hashPattern) })
const datasetSpec = z.strictObject({
  id,
  station: id,
  observation: fileSpec.refine(value => value.path.endsWith('o')),
  baseObservation: fileSpec.refine(value => value.path.endsWith('o')).optional(),
  navigation: fileSpec.refine(value => value.path.endsWith('n')),
  source: metadata,
  sourceVersion: metadata,
  terms: metadata,
})
const configSpec = z.strictObject({
  assetRegistryRoot: absolutePath.optional(),
  workspaceRoot: absolutePath,
  backendPath: absolutePath,
  datasets: z.array(datasetSpec).min(1).max(32),
}).refine(config => new Set(config.datasets.map(value => value.id)).size === config.datasets.length)

/** Deployment-approved local RINEX pairs and path to the fixed RTKLIB build. */
export type Config = z.infer<typeof configSpec>
const fileConfig = schema.object({ path: schema.string().required(), sha256: schema.string().required() })

/** Native loader deployment schema. */
export const Config = schema.object({
  assetRegistryRoot: schema.string(),
  workspaceRoot: schema.string().required(),
  backendPath: schema.string().required(),
  datasets: schema.array(schema.object({
    id: schema.string().required(),
    station: schema.string().required(),
    observation: fileConfig.required(),
    baseObservation: fileConfig,
    navigation: fileConfig.required(),
    source: schema.string().required(),
    sourceVersion: schema.string().required(),
    terms: schema.string().required(),
  })).required(),
})
const requestSpec = z.strictObject({ dataset: id, output: z.string().regex(runPattern),
  recipeId: z.string().optional(), assetSnapshotDigest: z.string().optional(),
  parameters: z.record(z.string(), z.unknown()).optional() })
type Request = z.infer<typeof requestSpec>
const epoch = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}$/u)
const metres = z.number().min(-7e6).max(7e6)
const count = z.int().min(0).max(limits.maxEpochs)
const sats = z.int().min(4).max(12)
const statistics = z.strictObject({
  station: id,
  observedEpochs: count,
  solvedEpochs: count,
  unsolvedEpochs: count,
  navigationRecords: z.int().min(1).max(limits.maxNavigationRecords),
  firstObservedGpst: epoch,
  lastObservedGpst: epoch,
  firstSolutionGpst: epoch,
  lastSolutionGpst: epoch,
  minimumUsedSatellites: sats,
  maximumUsedSatellites: sats,
  maximumEpochShiftSeconds: z.number().min(0).max(0.05),
  firstEcefM: z.tuple([metres,metres,metres]),
}).refine(value => value.solvedEpochs > 0
  && value.solvedEpochs + value.unsolvedEpochs === value.observedEpochs
  && value.minimumUsedSatellites <= value.maximumUsedSatellites
  && value.firstObservedGpst <= value.lastObservedGpst
  && value.firstSolutionGpst <= value.lastSolutionGpst)
const runtimeIdentity = { python: z.string().regex(/^3\.\d+\.\d+$/u), version: z.literal(profile.version) }
const workerReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), ...runtimeIdentity }),
  z.strictObject({ status: z.literal('error'), code: z.enum([
    'BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'INVALID_RINEX', 'UNSUPPORTED_RINEX',
    'NO_VALID_SOLUTION', 'BUDGET_EXCEEDED', 'OUTPUT_QC_FAILED',
    'ASSET_SNAPSHOT_DRIFT', 'CAPABILITY_NOT_APPROVED', 'INVALID_PARAMETERS',
  ]) }),
  z.strictObject({ status: z.literal('ok'), ...runtimeIdentity, statistics, recipe: z.unknown() }),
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

  private async worker(stage: string, signal: AbortSignal, selected?: Awaited<ReturnType<typeof resolveRecipe>>) {
    if (!usesOci()) await snapshot(this.config.backendPath, profile.executableSha256, join(stage, 'input/rnx2rtkp'), signal, true)
    const stdout = await runStaged({ solver: 'rnx2rtkp', checks: { [usesOci() ? '/usr/bin/rnx2rtkp' : '/input/rnx2rtkp']: profile.executableSha256 },
      worker: join(app, 'backend.py'), root: join(stage, 'input'),
      output: join(stage, 'result'), probe: selected === undefined, stdoutBytes: limits.maxReplyBytes,
      ...(selected && { request: { recipe: selected.job } }) }, signal)
    let reply: unknown
    try { reply = JSON.parse(stdout) }
    catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      return fail('OUTPUT_QC_FAILED')
    }
    const parsed = workerReply.safeParse(reply)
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
      throw new RtklibError('OUTCOME_UNKNOWN')
    }
  }

  async preflight() {
    const root = this.config.workspaceRoot
    if (await real(root) !== root || !(await stat(root))?.isDirectory()) return fail('PATH_DENIED')

    const stage = await this.stage()
    try {
      const reply = await this.worker(stage, AbortSignal.timeout(limits.timeoutMs))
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
    const call = this.position(request, exec)
    this.pending = call
    try { return await call } finally { delete this.pending }
  }

  private async position(request: Request, exec: ToolRunContext) {
    const root = this.config.workspaceRoot
    const session = exec.agent?.session
    if (!session || exec.agent.id !== session.id || session.header.cwd !== root) return fail('PATH_DENIED')
    const authorize = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== root || policy.mode === 'read-only') fail('PATH_DENIED')
    }
    authorize()
    const approved = this.config.datasets.find(entry => entry.id === request.dataset)
    if (!approved) return fail('PATH_DENIED')
    const parent = join(root, 'runs')
    const target = basename(request.output)
    const parentIdentity = await stat(parent)
    if (!parentIdentity?.isDirectory() || await real(parent) !== parent) return fail('PATH_DENIED')
    if (await stat(join(parent, target))) return fail('OUTPUT_CONFLICT')
    const selected = await resolveRecipe(request, this.config.assetRegistryRoot)
    const operation = selected.identity.algorithm
    const differential = operation === 'static' || operation === 'kinematic'
    if (differential && (!approved.baseObservation || approved.baseObservation.sha256 === approved.observation.sha256
      || approved.baseObservation.path === approved.observation.path)) return fail('INVALID_REQUEST')
    const timeout = AbortSignal.timeout(limits.timeoutMs)
    const signal = AbortSignal.any([timeout, exec.signal, this.lifetime.signal])
    const stage = await this.stage()
    try {
      const startedAt = new Date().toISOString()
      const input = async (file: z.infer<typeof fileSpec>, destination: string) => {
        const path = join(root, file.path)
        const identity = await snapshot(path, file.sha256, join(stage, 'input', destination), signal)
        return { path, identity, receipt: { ...file, bytes: Number(identity.size) } }
      }
      const obs = await input(approved.observation, 'rover.05o')
      const nav = await input(approved.navigation, 'broadcast.05n')
      const base = differential && approved.baseObservation ? await input(approved.baseObservation, 'base.05o') : undefined
      for (const [file, data] of Object.entries(selected.files)) {
        await writeFile(join(stage, 'input', file), data, { flag: 'wx', mode: 0o400, signal })
      }
      const reply = await this.worker(stage, signal, selected)
      if (reply.status !== 'ok' || reply.statistics.station !== approved.station) return fail('OUTPUT_QC_FAILED')
      if (!sameRecipe(selected.identity, reply.recipe)) return fail('ASSET_SNAPSHOT_DRIFT')
      const reference = { representation: 'ECEF_XYZ', axisOrder: ['X', 'Y', 'Z'], linearUnit: 'm',
        timeScale: 'GPST', broadcastSystem: 'GPS', frameRealization: 'UNVERIFIED',
        coordinateEpoch: null, antennaReferencePoint: 'UNVERIFIED' }
      const summary = {
        schema_id: selected.legacy ? 'gis-harness/rtklib-single@1.0' : 'gis-harness/rtklib-recipe@1.0',
        dataset: approved.id, profile: differential ? operation : profile.id,
        mode: differential ? operation.toUpperCase() : 'SINGLE', ...(!selected.legacy && selected.identity), frequency: 'L1', observationCode: 'C1',
        backendVersion: reply.version, reference, statistics: reply.statistics, scientificValidation: 'NOT_EVALUATED',
        positionsRef: request.output + '/positions.json', solutionRef: request.output + '/solution.pos',
        receiptRef: request.output + '/receipt.json',
        ...(operation === 'quality_summary' && { qualityRef: request.output + '/quality.json' }),
        ...(operation === 'kml_export' && { kmlRef: request.output + '/solution.kml' }),
      }
      const products: Record<string, Buffer> = { 'summary.json': jsonBytes(summary) }
      const artifacts = ['solution.pos', 'positions.json']
      if (differential) artifacts.push('recipe.conf')
      if (operation === 'quality_summary') artifacts.push('quality.json')
      if (operation === 'kml_export') artifacts.push('solution.kml')
      const actual = await readdir(join(stage, 'result'))
      if (actual.length !== artifacts.length || actual.some(file => !artifacts.includes(file))) return fail('OUTPUT_QC_FAILED')
      for (const artifact of artifacts) {
        const path = join(stage, 'result', artifact)
        const info = await stat(path)
        if (!info?.isFile() || info.nlink !== 1n || info.size < 1n || info.size > limits.maxResultBytes) return fail('OUTPUT_QC_FAILED')
        products[artifact] = await readFile(path, { signal })
      }
      const positions = products['positions.json']
      if (!positions) return fail('OUTPUT_QC_FAILED')
      const decoded = z.object({ statistics }).safeParse(JSON.parse(positions.toString()))
      if (!decoded.success || !jsonBytes(decoded.data.statistics).equals(jsonBytes(reply.statistics))) return fail('OUTPUT_QC_FAILED')
      const config = await readFile(join(app, 'gps-single.conf'), { signal })
      if (sha(config) !== profile.configSha256) return fail('BACKEND_UNAVAILABLE')
      if (!differential) products['gps-single.conf'] = config
      products['receipt.json'] = jsonBytes({
        schema_id: selected.legacy ? 'gis-harness/rtklib-single-receipt@1.0' : 'gis-harness/rtklib-recipe-receipt@1.0', plugin: name, pluginVersion: '0.1.0', tool,
        callId: String(exec.callId), sessionId: String(session.id),
        parameters: selected.legacy ? request : { ...request, ...selected.identity, parameters: selected.job.parameters },
        input: { station: approved.station, observation: obs.receipt, navigation: nav.receipt, ...(base && { baseObservation: base.receipt }), format: 'RINEX 2.10',
          source: approved.source, sourceVersion: approved.sourceVersion, terms: approved.terms },
        backend: { name: profile.name, version: reply.version, variant: profile.variant, commit: profile.commit,
          executableSha256: profile.executableSha256, configSha256: sha(products['recipe.conf'] ?? config), python: reply.python },
        method: { profile: summary.profile, ephemeris: 'BROADCAST', ionosphere: 'BROADCAST', troposphere: 'SAASTAMOINEN',
          elevationMaskDegrees: selected.job.parameters.elevation_deg ?? 15,
          ...(differential ? { solutionQualityCodes: [1, 2] } : { solutionQualityCode: 5 }), antennaCalibration: 'NONE' },
        execution: { state: 'completed', exitCode: 0, startedAt, verifiedAt: new Date().toISOString(), limits,
          taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null,
          attemptId: process.env.GIS_TASK_ATTEMPT_ID ?? null },
        qc: { engineering: 'PASS', noSolutionEpochs: reply.statistics.unsolvedEpochs, measurementAccuracy: 'NOT_EVALUATED' },
        outputs: Object.fromEntries(Object.entries(products).map(([file, bytes]) => [file, { bytes: bytes.length, sha256: sha(bytes), ...(!selected.legacy && { path: request.output + '/' + file }) }])),
      })
      await this.publish(parent, parentIdentity, target, products, signal, async () => {
        authorize()
        for (const source of base ? [obs, nav, base] : [obs, nav]) {
          const current = await stat(source.path)
          if (!current || !sameFile(current, source.identity) || await real(source.path) !== source.path) fail('INPUT_CHANGED')
        }
      })
      if (signal.aborted) throw new RtklibError('OUTPUT_COMMITTED', summary.receiptRef)
      return summary
    } catch (error) {
      if (SandboxError.requiresInspection(error)) {
        this.uncertain = true
        throw error
      }
      if (error instanceof SandboxError && (error.code !== 'CANCELLED' || !signal.aborted)) throw error
      if (error instanceof RtklibError) throw error
      if (signal.aborted) return fail(timeout.aborted && !exec.signal.aborted && !this.lifetime.signal.aborted ? 'TIMEOUT' : 'CANCELLED')
      throw error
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
 * Probe the approved RTKLIB build and register synchronous GPS positioning and exports.
 * @param ctx - Native DSH services required by the adapter.
 * @param config Deployment-owned workspace, backend path and RINEX pair approvals.
 * @returns Completion of the runtime probe and tool registration. The tool propagates sandbox refusals and runtime failures.
 */
export async function apply(ctx: Context, config: Config) {

  const verified = configSpec.safeParse(config)
  if (!verified.success) return fail('INVALID_REQUEST')
  const runner = new Runner(ctx, verified.data)
  await runner.preflight()
  const registration = defineTool({
    name: tool,
    description: 'Run a bounded offline RTKLIB positioning or solution export recipe on an approved GPS RINEX dataset.',
    parameters: {
      ...recipeFields,
      dataset: { type: 'string', required: true, description: 'Deployment-approved RINEX OBS and NAV pair ID' },
      output: { type: 'string', required: true, description: 'A new runs/name in the Session workspace' },
    },
    output: { schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute(args, exec) {
      if (!admittedRequest(args)) return fail('INVALID_REQUEST')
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
