/** Register offline digital twin state projection in native DSH. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-session'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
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
export const name = 'gis-3d-digital-twin'
/** Native services required for authorized object state projection and managed execution. */
export const inject = ['tools', 'sessions', 'sandboxPolicy', 'subprocess']
const tool = 'three_d.twin.project_state'
const app = dirname(fileURLToPath(import.meta.url))
const { limits } = profile
const sourcePattern = /^assets\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/mapping\.json$/u
const runPattern = /^runs\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u
const hashPattern = /^[a-f0-9]{64}$/u
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const jsonBytes = (value: object) => Buffer.from(JSON.stringify(value) + '\n')
const real = (path: string) => realpath(path).catch(() => undefined)
const sameInode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameFile = (a: BigIntStats, b: BigIntStats) => sameInode(a, b)
  && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

const messages = {
  BACKEND_UNAVAILABLE: 'Provision CPython 3.14 and the Linux sandbox on x64.',
  BACKEND_FAILED: 'The isolated object state worker failed.',
  PATH_DENIED: 'Use a deployment-approved observation bundle and a writable Session runs directory.',
  INVALID_REQUEST: 'Provide the approved mapping, bundle revision, as-of timestamp and a new runs directory.',
  REVISION_MISMATCH: 'Use the exact deployment-approved bundle revision.',
  INPUT_CHANGED: 'Restore the approved file SHA-256 and identity.',
  INVALID_JSON: 'Provide bounded UTF-8 JSON with unique keys and finite values.',
  INVALID_MAPPING: 'Use the versioned numeric observation mapping and valid state bindings.',
  MAPPING_VERSION_MISMATCH: 'Restore the deployment-approved mapping version.',
  MAPPING_CONFLICT: 'Assign each stream and object/state key to exactly one binding.',
  INVALID_OBSERVATION: 'Use the closed numeric observation profile with expanded Datastream IDs.',
  UNMAPPED_STREAM: 'Map every stream in the input bundle with the approved mapping.',
  OBSERVATION_REFERENCE_MISMATCH: 'Use the exact unit and datum from the stream binding.',
  OBSERVATION_ID_CONFLICT: 'Resolve the conflicting payloads for an observation identity at the source.',
  INVALID_TIME: 'Use an explicit timestamp offset and a supported calendar instant.',
  INVALID_VALUE: 'Use a finite bounded numeric result with at most nine fractional places.',
  INVALID_QUALITY: 'Use VERIFIED, PROVISIONAL or REJECTED and the supported source flags.',
  BUDGET_EXCEEDED: 'Keep the mapping and batch within the published byte and record budgets.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The staged projection failed readback.',
  BUSY: 'Wait for the active projection to finish.',
  TIMEOUT: 'The projection deadline expired before publication.',
  CANCELLED: 'The projection stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit, cleanup or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
type ErrorCode = keyof typeof messages
class ProjectionError extends Error {
  constructor(readonly code: ErrorCode, detail?: string) {
    super(code + ': ' + messages[code] + (detail ? ' ' + detail : ''))
  }
}
function fail(code: ErrorCode): never { throw new ProjectionError(code) }

const absolutePath = z.string().refine(path => isAbsolute(path) && path === resolve(path) && path !== '/')
const metadata = z.string().trim().min(1).max(240)
const digest = z.string().regex(hashPattern)
const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/u)
const unit = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_./%-]{0,31}$/u)
const timestamp = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/u)
const utc = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u)
const approval = z.strictObject({
  mappingPath: z.string().regex(sourcePattern), mappingSha256: digest, observationsSha256: digest,
  mappingVersion: identifier, source: metadata, sourceVersion: metadata, terms: metadata,
})
const configSpec = z.strictObject({
  workspaceRoot: absolutePath, inputs: z.array(approval).min(1).max(32),
}).refine(config => new Set(config.inputs.map(item => item.mappingPath.toLowerCase())).size === config.inputs.length)

/** Deployment approval for mapping and observations with exact source history and version. */
export type Config = z.infer<typeof configSpec>
/** Native loader deployment schema. */
export const Config: schema<Config> = schema.object({
  workspaceRoot: schema.string().required(),
  inputs: schema.array(schema.object({
    mappingPath: schema.string().required(), mappingSha256: schema.string().required(),
    observationsSha256: schema.string().required(), mappingVersion: schema.string().required(),
    source: schema.string().required(), sourceVersion: schema.string().required(), terms: schema.string().required(),
  })).required(),
})
const requestSpec = z.strictObject({
  schema_version: z.literal('1'), mapping_ref: z.string().regex(sourcePattern),
  bundle_revision: digest, as_of: timestamp, output_dir: z.string().regex(runPattern),
})
type Request = z.infer<typeof requestSpec>
const stateCount = z.int().min(0).max(limits.maxBindings)
const eventCount = z.int().min(0).max(limits.maxEvents)
const counts = z.strictObject({
  objects: stateCount, states: stateCount, current: stateCount, stale: stateCount, missing: stateCount, conflicts: stateCount,
  inputEvents: eventCount, uniqueEvents: eventCount, duplicateEvents: eventCount, futureEvents: eventCount,
  excludedQualityEvents: eventCount, eligibleEvents: eventCount,
}).refine(value => value.objects >= 1 && value.objects <= value.states &&
  value.current + value.stale + value.missing + value.conflicts === value.states &&
  value.inputEvents === value.uniqueEvents + value.duplicateEvents &&
  value.uniqueEvents === value.futureEvents + value.excludedQualityEvents + value.eligibleEvents)
const selectedObservation = z.strictObject({
  id: identifier, phenomenonTime: utc, resultDecimal: z.string().regex(/^-?\d{1,10}(?:\.\d{1,9})?$/u),
  qualityCode: z.literal('VERIFIED'), sourceFlags: z.string().regex(/^\d(?:,\d){0,11}$/u).nullable(),
  ageMicros: z.int().min(0), agreeingObservations: z.int().min(1).max(limits.maxEvents),
})
const conflict = z.strictObject({
  phenomenonTime: utc, observationCount: z.int().min(2).max(limits.maxEvents),
  sampleObservationIds: z.array(identifier).min(2).max(limits.maxConflictSample),
}).refine(value => value.sampleObservationIds.length === Math.min(limits.maxConflictSample, value.observationCount))
const binding = {
  streamId: identifier, objectId: identifier, stateKey: identifier, unit, datum: identifier,
  maxAgeSeconds: z.int().min(1).max(limits.maxFreshnessSeconds),
}
const state = z.discriminatedUnion('status', [
  z.strictObject({ ...binding, status: z.literal('CURRENT'), observation: selectedObservation, conflict: z.null() }),
  z.strictObject({ ...binding, status: z.literal('STALE'), observation: selectedObservation, conflict: z.null() }),
  z.strictObject({ ...binding, status: z.literal('MISSING'), observation: z.null(), conflict: z.null() }),
  z.strictObject({ ...binding, status: z.literal('CONFLICT'), observation: z.null(), conflict }),
])
const projectionSpec = z.strictObject({ asOf: utc, mappingVersion: identifier, counts,
  states: z.array(state).min(1).max(limits.maxBindings) })
const identity = { python: z.string().regex(/^3\.14\.\d+$/u), version: z.literal(profile.version) }
const workerReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), ...identity }),
  z.strictObject({ status: z.literal('error'), code: z.enum([
    'BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'INVALID_JSON', 'INVALID_MAPPING', 'MAPPING_VERSION_MISMATCH',
    'MAPPING_CONFLICT', 'INVALID_OBSERVATION', 'UNMAPPED_STREAM', 'OBSERVATION_REFERENCE_MISMATCH',
    'OBSERVATION_ID_CONFLICT', 'INVALID_TIME', 'INVALID_VALUE', 'INVALID_QUALITY', 'BUDGET_EXCEEDED',
  ]) }),
  z.strictObject({ status: z.literal('ok'), ...identity, asOf: utc, counts }),
])

function checkStates(projection: z.infer<typeof projectionSpec>) {
  const rows = projection.states
  const keys = new Set(rows.map(row => row.objectId + '/' + row.stateKey))
  if (keys.size !== rows.length || new Set(rows.map(row => row.streamId)).size !== rows.length) return false
  const { counts, asOf } = projection
  if (rows.length !== counts.states || new Set(rows.map(row => row.objectId)).size !== counts.objects) return false
  if (rows.filter(row => row.status === 'CURRENT').length !== counts.current ||
    rows.filter(row => row.status === 'STALE').length !== counts.stale ||
    rows.filter(row => row.status === 'MISSING').length !== counts.missing ||
    rows.filter(row => row.status === 'CONFLICT').length !== counts.conflicts) return false
  return rows.every((row) => {
    if (row.status === 'MISSING') return true
    if (row.status === 'CONFLICT') return row.conflict.phenomenonTime <= asOf
    if (row.observation.phenomenonTime > asOf) return false
    const fresh = row.observation.ageMicros <= row.maxAgeSeconds * 1_000_000
    return fresh === (row.status === 'CURRENT')
  })
}

async function stat(path: string) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function snapshot(path: string, expectedHash: string, target: string, maxBytes: number, signal: AbortSignal) {
  signal.throwIfAborted()
  const entry = await stat(path)
  if (!entry?.isFile() || entry.nlink !== 1n || await real(path) !== path) return fail('PATH_DENIED')
  if (entry.size < 1n || entry.size > maxBytes) return fail('BUDGET_EXCEEDED')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => fail('PATH_DENIED'))
  try {
    if (await real('/proc/self/fd/' + String(file.fd)) !== path || !sameFile(entry, await file.stat({ bigint: true }))) return fail('INPUT_CHANGED')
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

  private async local(argv: string[], cwd: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const handle = this.ctx.subprocess.spawn({ argv, cwd, signal, graceMs: 100, env: {},
      stdio: { stdin: 'ignore', stdout: { maxBytes: limits.maxReplyBytes }, stderr: { maxBytes: 8192 } } })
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
      '--dev', '/dev', '--proc', '/proc', '--size', '16000000', '--tmpfs', '/tmp',
      '--ro-bind', join(stage, 'input'), '/input', '--bind', join(stage, 'result'), '/result',
      '--ro-bind', join(app, 'backend.py'), '/backend.py', '--ro-bind', join(app, 'backend-profile.json'), '/backend-profile.json',
      '--clearenv', '--setenv', 'HOME', '/tmp', '--setenv', 'LC_ALL', 'C.UTF-8',
      '--chdir', '/tmp',
      '/usr/bin/python3', '-I', '-B', '/backend.py', ...(probe ? ['--probe'] : []),
    ], stage, signal)
    if (reply.code !== 0) return fail(probe ? 'BACKEND_UNAVAILABLE' : 'BACKEND_FAILED')
    const checked = workerReply.safeParse(JSON.parse(reply.text))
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
      throw new ProjectionError('OUTCOME_UNKNOWN')
    }
  }

  async preflight() {
    const root = this.config.workspaceRoot
    if (await real(root) !== root || !(await stat(root))?.isDirectory()) return fail('PATH_DENIED')
    await Promise.all(['/usr/bin/bwrap', '/usr/bin/mv', '/usr/bin/python3'].map(path => this.ctx.subprocess.resolveExecutable(path)))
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
    const call = this.project(request, exec)
    this.pending = call
    try { return await call } finally { delete this.pending }
  }

  private async project(request: Request, exec: ToolRunContext) {
    const root = this.config.workspaceRoot
    const session = exec.agent?.session
    if (!session || exec.agent.id !== session.id || session.header.cwd !== root) return fail('PATH_DENIED')
    const authorize = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== root || policy.mode === 'read-only') fail('PATH_DENIED')
    }
    authorize()
    const approved = this.config.inputs.find(entry => entry.mappingPath === request.mapping_ref)
    if (!approved) return fail('PATH_DENIED')
    if (sha(jsonBytes([approved.mappingSha256, approved.observationsSha256])) !== request.bundle_revision) return fail('REVISION_MISMATCH')
    const parent = join(root, 'runs')
    const target = request.output_dir.slice('runs/'.length)
    const parentIdentity = await stat(parent)
    if (!parentIdentity?.isDirectory() || await real(parent) !== parent) return fail('PATH_DENIED')
    if (await stat(join(parent, target))) return fail('OUTPUT_CONFLICT')
    const timeout = AbortSignal.timeout(limits.timeoutMs)
    const signal = AbortSignal.any([timeout, exec.signal, this.lifetime.signal])
    const stage = await this.stage()
    try {
      const startedAt = new Date().toISOString()
      const source = join(root, approved.mappingPath)
      const observationsPath = join(dirname(source), 'observations.json')
      const inputRoot = join(stage, 'input')
      const original = await snapshot(source, approved.mappingSha256, join(inputRoot, 'mapping.json'), limits.maxMappingBytes, signal)
      const observations = await snapshot(observationsPath, approved.observationsSha256, join(inputRoot, 'observations.json'),
        limits.maxObservationBytes, signal)
      const snapped = [{ path: source, stat: original }, { path: observationsPath, stat: observations }]
      await writeFile(join(inputRoot, 'request.json'), jsonBytes({ asOf: request.as_of, mappingVersion: approved.mappingVersion }),
        { flag: 'wx', mode: 0o400, signal })
      const reply = await this.worker(stage, signal)
      if (reply.status !== 'ok') return fail('OUTPUT_QC_FAILED')
      const resultPath = join(stage, 'result/projection.json')
      const info = await stat(resultPath)
      if (!info?.isFile() || info.nlink !== 1n || info.size < 1n || info.size > limits.maxOutputBytes) return fail('OUTPUT_QC_FAILED')
      const raw = await readFile(resultPath, { signal })
      const decoded = projectionSpec.safeParse(JSON.parse(raw.toString('utf8')))
      if (!decoded.success || !jsonBytes(decoded.data.counts).equals(jsonBytes(reply.counts)) ||
        decoded.data.asOf !== reply.asOf || decoded.data.mappingVersion !== approved.mappingVersion ||
        !checkStates(decoded.data)) return fail('OUTPUT_QC_FAILED')
      const qc = { projectionReadback: 'PASS', timeBasis: 'PHENOMENON_TIME', batchCompleteness: 'NOT_EVALUATED',
        physicalAccuracy: 'NOT_EVALUATED' }
      const callId = String(exec.callId)
      const sessionId = String(session.id)
      const projection = { schema_id: 'gis-harness/twin-object-state@1.0', profile: profile.id,
        bundleRevision: request.bundle_revision, ...decoded.data, qc }
      const summary = {
        schema_version: '1', ok: true, tool, call_id: callId, session_id: sessionId, profile: profile.id,
        bundle_revision: request.bundle_revision, asOf: reply.asOf, mappingVersion: approved.mappingVersion,
        counts: reply.counts, qc,
        projection_ref: request.output_dir + '/projection.json', receipt_ref: request.output_dir + '/receipt.json',
      }
      const products: Record<string, Buffer> = { 'projection.json': jsonBytes(projection), 'summary.json': jsonBytes(summary) }
      products['receipt.json'] = jsonBytes({
        schema_id: 'gis-harness/twin-object-state-receipt@1.0', plugin: name, pluginVersion: '0.1.0', tool, callId, sessionId,
        parameters: request, input: { ...approved, observationsPath: dirname(approved.mappingPath) + '/observations.json',
          mappingBytes: Number(original.size), observationsBytes: Number(observations.size), revision: request.bundle_revision },
        backend: { name: profile.name, version: reply.version, variant: profile.variant, python: reply.python },
        method: { selection: 'latest verified instant at or before asOf', duplicates: 'equal observation identity and normalized payload',
          conflicts: 'different values at the latest verified instant', freshness: 'asOf minus phenomenonTime' },
        qc, execution: { state: 'completed', exitCode: 0, startedAt, verifiedAt: new Date().toISOString(), limits,
          taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null,
          attemptId: process.env.GIS_TASK_ATTEMPT_ID ?? null },
        outputs: Object.fromEntries(Object.entries(products).map(([file, contents]) => [file, { bytes: contents.length,
          sha256: sha(contents) }])),
      })
      await this.publish(parent, parentIdentity, target, products, signal, async () => {
        authorize()
        for (const file of snapped) {
          const current = await stat(file.path)
          if (!current || !sameFile(current, file.stat) || await real(file.path) !== file.path) fail('INPUT_CHANGED')
        }
      })
      if (signal.aborted) throw new ProjectionError('OUTPUT_COMMITTED', summary.receipt_ref)
      return summary
    } catch (error) {
      if (error instanceof ProjectionError) throw error
      if (signal.aborted) return fail(timeout.aborted && !exec.signal.aborted && !this.lifetime.signal.aborted ? 'TIMEOUT' : 'CANCELLED')
      return fail('OUTPUT_QC_FAILED')
    } finally {
      if (!this.uncertain) await this.remove(stage)
    }
  }

  private async publish(parent: string, approved: BigIntStats, output: string, products: Record<string, Buffer>,
    signal: AbortSignal, verify: () => Promise<void>) {
    const root = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      .catch(() => fail('PATH_DENIED'))
    const held = '/proc/' + String(process.pid) + '/fd/' + String(root.fd)
    let stage: string | undefined
    try {
      if (!sameInode(await root.stat({ bigint: true }), approved) || await real(held) !== parent) return fail('PATH_DENIED')
      stage = await mkdtemp(join(held, '.' + name + '-'))
      const staged = await stat(stage)
      if (!staged) return fail('OUTPUT_QC_FAILED')
      for (const [file, bytes] of Object.entries(products)) {
        const path = join(stage, file)
        await writeFile(path, bytes, { flag: 'wx', mode: 0o600, signal })
        if (!(await readFile(path, { signal })).equals(bytes)) return fail('OUTPUT_QC_FAILED')
      }
      const target = join(held, output)
      await verify()
      if (await real(held) !== parent) return fail('PATH_DENIED')
      if (await stat(target)) return fail('OUTPUT_CONFLICT')
      signal.throwIfAborted()
      // Settle exclusive publication before reporting the outcome of a racing cancellation.
      try {
        const result = await this.local(['/usr/bin/mv', '--no-copy', '--update=none-fail', '-T', '--', stage, target],
          parent, AbortSignal.timeout(limits.timeoutMs))
        const atTarget = await stat(target)
        if (result.code === 0 && atTarget?.isDirectory() && sameInode(staged, atTarget) && await real(held) === parent) return
        if (result.code !== 0 && atTarget && !sameInode(staged, atTarget)) return fail('OUTPUT_CONFLICT')
      } catch (error) {
        if (error instanceof ProjectionError && error.code === 'OUTPUT_CONFLICT') throw error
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
 * Verify the isolated backend and register offline object state projection.
 * @param ctx Native DSH context with Session, sandbox policy, tools and subprocess services.
 * @param config Deployment-owned workspace and approved mapping and observation source history.
 * @returns A promise that resolves after registration or rejects an invalid deployment.
 */
export async function apply(ctx: Context, config: Config) {
  if (process.platform !== 'linux' || process.arch !== 'x64' || !(ctx.subprocess instanceof LocalSubprocessRuntime)) return fail('BACKEND_UNAVAILABLE')
  const verified = configSpec.safeParse(config)
  if (!verified.success) return fail('INVALID_REQUEST')
  const runner = new Runner(ctx, verified.data)
  await runner.preflight()
  const registration = defineTool({
    name: tool,
    description: 'Project the latest eligible observations onto approved object states at an explicit as-of event time. Reports freshness, missing states and conflicting readings.',
    parameters: {
      schema_version: { type: 'string', required: true, description: 'Request schema version 1' },
      mapping_ref: { type: 'string', required: true, description: 'Deployment-approved assets/name/mapping.json' },
      bundle_revision: { type: 'string', required: true, description: 'Exact approved lowercase mapping and observation bundle SHA-256 revision' },
      as_of: { type: 'string', required: true, description: 'Event-time cutoff as a UTC or explicit-offset RFC 3339 instant' },
      output_dir: { type: 'string', required: true, description: 'A new runs/name in the Session workspace' },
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
