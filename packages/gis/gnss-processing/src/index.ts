/** Register the bounded GPS RINEX preflight in native DSH. */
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

/** Canonical plugin identity and native loader name. */
export const name = 'gis-gnss-processing'
/** Native tools, Session permission and bounded local process services. */
export const inject = ['tools', 'sessions', 'sandboxPolicy']
const tool = 'gnss.inspect_observation'
const app = dirname(fileURLToPath(import.meta.url))
const { limits } = profile
const sourcePattern = /^assets\/(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\/){0,5}[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\.(?:\d{2}o|obs)$/u
const hashPattern = /^[a-f0-9]{64}$/u
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const jsonBytes = (value: object) => Buffer.from(JSON.stringify(value) + '\n')
const real = (path: string) => realpath(path).catch(() => undefined)
const sameInode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameFile = (a: BigIntStats, b: BigIntStats) => sameInode(a, b)
  && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

const messages = {
  BACKEND_UNAVAILABLE: 'Provision the verified GeoRinex 1.16.2 runtime and the Linux sandbox.',
  BACKEND_FAILED: 'The isolated observation reader failed.',
  PATH_DENIED: 'Use a deployment-approved observation file and a writable Session runs directory.',
  INVALID_REQUEST: 'Provide an approved RINEX observation path and an epoch limit within the profile.',
  INPUT_CHANGED: 'Restore the approved observation file SHA-256.',
  INVALID_RINEX: 'Provide a complete ordered fixed-width observation structure.',
  UNSUPPORTED_RINEX: 'Use plain RINEX 2.11 GPS observations with explicitly declared GPS time.',
  BUDGET_EXCEEDED: 'Keep the input within the published byte and epoch bounds.',
  OUTPUT_CONFLICT: 'The Session already has an inspection for this call identity.',
  OUTPUT_QC_FAILED: 'The backend and framed records or staged artifacts disagreed.',
  BUSY: 'Wait for the active observation inspection to finish.',
  TIMEOUT: 'The inspection deadline expired before publication.',
  CANCELLED: 'The inspection stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit, cleanup or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
type ErrorCode = keyof typeof messages
class ObservationError extends Error {
  constructor(readonly code: ErrorCode, detail?: string) {
    super(code + ': ' + messages[code] + (detail ? ' ' + detail : ''))
  }
}
function fail(code: ErrorCode): never { throw new ObservationError(code) }

const absolutePath = z.string().refine(path => isAbsolute(path) && path === resolve(path) && path !== '/')
const metadata = z.string().trim().min(1).max(240)
const approval = z.strictObject({
  path: z.string().regex(sourcePattern),
  sha256: z.string().regex(hashPattern),
  source: metadata,
  sourceVersion: metadata,
  terms: metadata,
})
const configSpec = z.strictObject({
  workspaceRoot: absolutePath,
  runtimeRoot: absolutePath,
  inputs: z.array(approval).min(1).max(32),
}).refine(config => new Set(config.inputs.map(item => item.path)).size === config.inputs.length)

/** Deployment-controlled workspace, approved local files, and installed runtime directory. */
export type Config = z.infer<typeof configSpec>
/** Native loader deployment schema. */
export const Config: schema<Config> = schema.object({
  workspaceRoot: schema.string().required(),
  runtimeRoot: schema.string().required(),
  inputs: schema.array(schema.object({
    path: schema.string().required(),
    sha256: schema.string().required(),
    source: schema.string().required(),
    sourceVersion: schema.string().required(),
    terms: schema.string().required(),
  })).required(),
})

const epochCount = z.int().min(1).max(limits.maxEpochs)
const requestSpec = z.strictObject({ input_path: z.string().regex(sourcePattern), max_epochs: epochCount.optional() })
type Request = z.infer<typeof requestSpec>
const natural = z.int().nonnegative()
const timestamp = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}$/u)
const statistics = z.strictObject({
  station: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/u),
  rinexVersion: z.literal('2.11'),
  timeScale: z.literal('GPS'),
  firstEpochGps: timestamp,
  lastEpochGps: timestamp,
  declaredIntervalSeconds: z.number().positive().nullable(),
  epochsScanned: epochCount,
  complete: z.boolean(),
  totalEpochs: epochCount.nullable(),
  stopReason: z.enum(['EOF', 'EPOCH_LIMIT']),
  satellitesSeen: z.int().min(1).max(32),
  satelliteEpochs: natural,
  observationsPresent: natural,
  observationsMissing: natural,
  irregularIntervals: natural.nullable(),
  phaseLliFields: natural,
  phaseLossOfLockBit0: natural,
  powerFailureEpochs: natural,
  commentEvents: natural,
}).refine(value => value.firstEpochGps <= value.lastEpochGps
  && value.phaseLossOfLockBit0 <= value.phaseLliFields
  && value.epochsScanned <= value.satelliteEpochs
  && (value.complete
    ? value.totalEpochs === value.epochsScanned && value.stopReason === 'EOF'
    : value.totalEpochs === null && value.stopReason === 'EPOCH_LIMIT'))
const status = z.enum(['PASS','WARN','UNKNOWN'])
const checks = z.strictObject({
  headerConsistency: status, epochSequence: status, missingObservations: status,
  intervalConsistency: status, lossOfLockIndicators: status,
})
const identity = { python: z.string().regex(/^3\.14\.\d+$/u), version: z.literal(profile.version) }
const workerReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), ...identity }),
  z.strictObject({ status: z.literal('error'), code: z.enum([
    'BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'INVALID_REQUEST', 'INVALID_RINEX',
    'UNSUPPORTED_RINEX', 'BUDGET_EXCEEDED', 'OUTPUT_QC_FAILED',
  ]) }),
  z.strictObject({ status: z.literal('ok'), ...identity, statistics, checks }),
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

  private async worker(stage: string, signal: AbortSignal, maximum?: number) {
    const stdout = await runStaged({ deployment: { kind: 'runtime', root: this.config.runtimeRoot },
      worker: join(app, 'backend.py'), root: join(stage, 'input'),
      output: join(stage, 'result'), args: [maximum === undefined ? '--probe' : String(maximum)], stdoutBytes: limits.maxReplyBytes }, signal)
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
      throw new ObservationError('OUTCOME_UNKNOWN')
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
    const call = this.inspect(request, exec)
    this.pending = call
    try { return await call } finally { delete this.pending }
  }

  private async inspect(request: Request, exec: ToolRunContext) {
    const root = this.config.workspaceRoot
    const session = exec.agent?.session
    if (!session || exec.agent.id !== session.id || session.header.cwd !== root) return fail('PATH_DENIED')
    const authorize = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== root || policy.mode === 'read-only') fail('PATH_DENIED')
    }
    authorize()
    const approved = this.config.inputs.find(entry => entry.path === request.input_path)
    if (!approved) return fail('PATH_DENIED')
    const parent = join(root, 'runs')
    const target = 'gnss-' + sha(jsonBytes([String(session.id), String(exec.callId)])).slice(0, 24)
    const output = 'runs/' + target
    const parentIdentity = await stat(parent)
    if (!parentIdentity?.isDirectory() || await real(parent) !== parent) return fail('PATH_DENIED')
    if (await stat(join(parent, target))) return fail('OUTPUT_CONFLICT')
    const timeout = AbortSignal.timeout(limits.timeoutMs)
    const signal = AbortSignal.any([timeout, exec.signal, this.lifetime.signal])
    const stage = await this.stage()
    try {
      const startedAt = new Date().toISOString()
      const source = join(root, approved.path)
      const original = await snapshot(source, approved.sha256, join(stage, 'input/source.21o'), signal)
      const maximum = request.max_epochs ?? limits.maxEpochs
      const reply = await this.worker(stage, signal, maximum)
      if (reply.status !== 'ok' || reply.statistics.epochsScanned > maximum
        || (!reply.statistics.complete && reply.statistics.epochsScanned !== maximum)) return fail('OUTPUT_QC_FAILED')
      const summary = {
        schema_id: 'gis-harness/gnss-observation-inspection@1.0', profile: profile.id,
        statistics: reply.statistics, checks: reply.checks, scientificValidation: 'NOT_EVALUATED',
        inspectionRef: output + '/inspection.json', receiptRef: output + '/receipt.json',
      }
      const resultPath = join(stage, 'result/inspection.json')
      const info = await stat(resultPath)
      if (!info?.isFile() || info.nlink !== 1n || info.size < 1n || info.size > limits.maxResultBytes) return fail('OUTPUT_QC_FAILED')
      const detail = await readFile(resultPath, { signal })
      const decoded = z.object({ statistics, checks }).safeParse(JSON.parse(detail.toString()))
      if (!decoded.success || !jsonBytes(decoded.data.statistics).equals(jsonBytes(reply.statistics))
        || !jsonBytes(decoded.data.checks).equals(jsonBytes(reply.checks))) return fail('OUTPUT_QC_FAILED')
      const products: Record<string, Buffer> = { 'summary.json': jsonBytes(summary), 'inspection.json': detail }
      products['receipt.json'] = jsonBytes({
        schema_id: 'gis-harness/gnss-observation-inspection-receipt@1.0', plugin: name, pluginVersion: '0.1.0', tool,
        callId: String(exec.callId), sessionId: String(session.id), parameters: { input_path: request.input_path, max_epochs: maximum },
        input: { ...approved, bytes: Number(original.size), format: 'RINEX 2.11 OBS', timeScale: 'GPS' },
        backend: { name: profile.name, version: reply.version, variant: profile.variant,
          python: reply.python, runtimeManifestSha256: profile.runtimeManifestSha256 },
        scope: { complete: reply.statistics.complete, scanned: reply.statistics.epochsScanned,
          totalEpochs: reply.statistics.totalEpochs, stopReason: reply.statistics.stopReason },
        method: { rowOpportunity: 'DECLARED_CODES_PER_TRACKED_SATELLITE_EPOCH', missingValues: 'BLANK_OR_NUMERIC_ZERO',
          lossOfLock: 'BIT_ZERO_ON_NONMISSING_CARRIER_PHASE_ONLY', timeConversion: 'NONE' },
        execution: { state: 'completed', exitCode: 0, startedAt, verifiedAt: new Date().toISOString(), limits,
          taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null,
          attemptId: process.env.GIS_TASK_ATTEMPT_ID ?? null },
        qc: { engineering: 'PASS', ...reply.checks, measurementAccuracy: 'NOT_EVALUATED' },
        outputs: Object.fromEntries(Object.entries(products).map(([file, bytes]) => [file, { bytes: bytes.length, sha256: sha(bytes) }])),
      })
      await this.publish(parent, parentIdentity, target, products, signal, async () => {
        authorize()
        const current = await stat(source)
        if (!current || !sameFile(current, original) || await real(source) !== source) fail('INPUT_CHANGED')
      })
      if (signal.aborted) throw new ObservationError('OUTPUT_COMMITTED', summary.receiptRef)
      return summary
    } catch (error) {
      if (SandboxError.requiresInspection(error)) {
        this.uncertain = true
        throw error
      }
      if (error instanceof ObservationError) throw error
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
 * Verify the isolated observation reader and register one bounded inspection tool.
 * @param ctx - Native DSH services required by the adapter.
 * @param config Deployment-owned runtime directory, workspace and RINEX source approvals.
 * @returns A promise that resolves after registration or rejects an invalid deployment.
 */
export async function apply(ctx: Context, config: Config) {

  const verified = configSpec.safeParse(config)
  if (!verified.success) return fail('INVALID_REQUEST')
  const runner = new Runner(ctx, verified.data)
  await runner.preflight()
  const registration = defineTool({
    name: tool,
    description: 'Inspect an approved RINEX 2.11 GPS observation file. Returns epoch coverage, missing observations, sampling intervals and loss-of-lock indicators with a receipt.',
    parameters: {
      input_path: { type: 'string', required: true, description: 'Deployment-approved RINEX observation file under assets' },
      max_epochs: { type: 'integer', description: 'Optional prefix limit from 1 through 4096 observation epochs' },
    },
    output: { schema: { type: 'object', additionalProperties: true },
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
