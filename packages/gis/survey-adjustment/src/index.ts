/** Register the fixed-datum leveling adapter in a local DSH Session. */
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
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import profile from './backend-profile.json' with { type: 'json' }

/** Canonical plugin identity and native loader name. */
export const name = 'gis-survey-adjustment'
/** Native host services required by the leveling adapter. */
export const inject = ['tools', 'sessions', 'sandboxPolicy', 'subprocess']
const tool = 'survey.adjust_network'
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
  path: z.string().regex(sourcePattern),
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
    if (await real('/proc/self/fd/' + String(file.fd)) !== path || !sameFile(entry, await file.stat({ bigint: true }))) return fail(changed)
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
    await snapshot(this.config.backendPath, this.config.backendSha256, join(stage, 'input/gama-local'), signal, true)
    const reply = await this.local([
      '/usr/bin/bwrap', '--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib64', '/lib64', '--symlink', 'usr/lib', '/lib',
      '--dev', '/dev', '--proc', '/proc', '--size', '16000000', '--tmpfs', '/tmp',
      '--ro-bind', join(stage, 'input'), '/input', '--bind', join(stage, 'result'), '/result',
      '--ro-bind', join(app, 'backend.py'), '/backend.py', '--ro-bind', join(app, 'backend-profile.json'), '/backend-profile.json',
      '--clearenv', '--setenv', 'HOME', '/tmp', '--setenv', 'LC_ALL', 'C.UTF-8',
      '--chdir', '/tmp', '/usr/bin/python3', '-I', '-S', '-B', '/backend.py', ...(probe ? ['--probe'] : []),
    ], stage, signal)
    if (reply.code !== 0) return fail(probe ? 'BACKEND_UNAVAILABLE' : 'BACKEND_FAILED')
    const parsed = workerReply.safeParse(JSON.parse(reply.text))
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
      const summary = {
        schema_id: 'gis-harness/leveling-adjustment@1.0', model: 'LEVELING', datumMode: 'SINGLE_FIXED_HEIGHT',
        reference, statistics: reply.statistics, scientificValidation: 'NOT_EVALUATED',
        adjustmentRef: request.output + '/adjustment.json', receiptRef: request.output + '/receipt.json',
      }
      const products: Record<string, Buffer> = { 'summary.json': jsonBytes(summary) }
      for (const artifact of ['normalized.gkf', 'gama.xml', 'adjustment.json']) {
        const path = join(stage, 'result', artifact)
        const info = await stat(path)
        if (!info?.isFile() || info.nlink !== 1n || info.size < 1n || info.size > limits.maxResultBytes) return fail('OUTPUT_QC_FAILED')
        products[artifact] = await readFile(path, { signal })
      }
      const adjustment = products['adjustment.json']
      if (!adjustment) return fail('OUTPUT_QC_FAILED')
      const decoded = z.object({ statistics }).safeParse(JSON.parse(adjustment.toString()))
      if (!decoded.success || !jsonBytes(decoded.data.statistics).equals(jsonBytes(reply.statistics))) return fail('OUTPUT_QC_FAILED')
      products['receipt.json'] = jsonBytes({
        schema_id: 'gis-harness/leveling-adjustment-receipt@1.0', plugin: name, pluginVersion: '0.1.0', tool,
        callId: String(exec.callId), sessionId: String(session.id), parameters: request,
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
      if (error instanceof AdjustmentError) throw error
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
        if (error instanceof AdjustmentError && error.code === 'OUTPUT_CONFLICT') throw error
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
 * Verify the pinned backend and register the leveling tool. Unload waits for active work to settle.
 * @param ctx Native DSH context with Session, policy, tools and subprocess services.
 * @param config Deployment-owned backend, workspace and network approvals.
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
    description: 'Adjust one authorized fixed-datum leveling network with GNU Gama. Returns counts, residual statistics and receipts, with detailed heights and covariance in the adjustment file.',
    parameters: {
      input: { type: 'string', required: true, description: 'Deployment-approved UTF-8 GKF leveling input under assets' },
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
