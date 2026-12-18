/** Register project-local two-dimensional setout in native DSH. */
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
export const name = 'gis-survey-engineering'
/** Native services required for authorized setout and managed execution. */
export const inject = ['tools', 'sessions', 'sandboxPolicy', 'subprocess']
const tool = 'survey.setout_points'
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
      '--setenv', 'QT_QPA_PLATFORM', 'offscreen', '--setenv', 'PROJ_NETWORK', 'OFF', '--chdir', '/tmp',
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
      throw new SetoutError('OUTCOME_UNKNOWN')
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
      const original = await snapshot(source, approved.sha256, join(stage, 'input/points.json'), signal)
      await writeFile(join(stage, 'input/approval.json'), jsonBytes({ crs: approved.crs, orientationRef: approved.orientationRef }),
        { flag: 'wx', mode: 0o400, signal })
      const reply = await this.worker(stage, signal)
      if (reply.status !== 'ok') return fail('OUTPUT_QC_FAILED')
      const reference = { crs: approved.crs, axisOrder: 'E_N', linearUnit: 'm', angleUnit: 'rad',
        angleConvention: 'clockwise_from_grid_north', distanceType: 'grid_horizontal' }
      const summary = {
        schema_id: 'gis-harness/survey-local-setout@1.0', profile: profile.id, reference,
        statistics: reply.statistics, scientificValidation: 'NOT_EVALUATED',
        setoutRef: request.output + '/setout.json', receiptRef: request.output + '/receipt.json',
      }
      const resultPath = join(stage, 'result/setout.json')
      const info = await stat(resultPath)
      if (!info?.isFile() || info.nlink !== 1n || info.size < 1n || info.size > limits.maxResultBytes) return fail('OUTPUT_QC_FAILED')
      const bytes = await readFile(resultPath, { signal })
      const decoded = z.object({ crs: localGrid, statistics, results: z.array(targetRecord).min(1).max(limits.maxTargets) })
        .safeParse(JSON.parse(bytes.toString()))
      if (!decoded.success || decoded.data.crs !== approved.crs || decoded.data.results.length !== reply.statistics.targetCount
        || !jsonBytes(decoded.data.statistics).equals(jsonBytes(reply.statistics))) return fail('OUTPUT_QC_FAILED')
      const products: Record<string, Buffer> = { 'summary.json': jsonBytes(summary), 'setout.json': bytes }
      products['receipt.json'] = jsonBytes({
        schema_id: 'gis-harness/survey-local-setout-receipt@1.0', plugin: name, pluginVersion: '0.1.0', tool,
        callId: String(exec.callId), sessionId: String(session.id), parameters: request,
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
      if (error instanceof SetoutError) throw error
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
        if (error instanceof SetoutError && error.code === 'OUTPUT_CONFLICT') throw error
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
 * Verify the QGIS geometry backend and register the known-station setout tool.
 * @param ctx Native DSH context with Session, sandbox policy, tools and subprocess services.
 * @param config Deployment-owned workspace and exact control and design file approvals.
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
    description: 'Compute horizontal grid distances and clockwise setout angles for an approved known-station LOCAL grid file. Returns a bounded summary and result and receipt references.',
    parameters: {
      input: { type: 'string', required: true, description: 'Deployment-approved local grid setout JSON file under assets' },
      output: { type: 'string', required: true, description: 'A new runs/name in the Session workspace' },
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
