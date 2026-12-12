import type { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import profile from './backend-profile.json' with { type: 'json' }
import { parameters, pluginId, toolName, type FileRef, type FitRequest } from './contract.ts'
import type { Config } from './index.ts'

const app = dirname(fileURLToPath(import.meta.url))
const limits = profile.limits
const appFiles = ['backend.py', 'backend-profile.json'] as const
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const json = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n')
const codeText = {
  INVALID_SCHEMA: 'Supply the declared regression request and versioned JSON files.',
  PATH_DENIED: 'Use regular files under the authorized Session assets directory and a writable runs directory.',
  FILE_HASH_CHANGED: 'Use the approved SHA-256 and unchanged input bytes.',
  RESOURCE_LIMIT: 'Reduce the input or result to the approved byte budget.',
  RESOURCE_OR_SAMPLE_LIMIT: 'Use a supported matrix with more rows than parameters.',
  MISSING_OR_INVALID_VALUE: 'Provide a rectangular matrix of bounded finite numbers and a complete numeric response.',
  CONSTANT_RESPONSE: 'Use a response with observed variation.',
  UNSUPPORTED_ENCODING: 'Use numeric_identity feature columns.',
  ENCODING_UNVERIFIED: 'Supply a completed regression-encoding/1 receipt matching the feature map.',
  ASSUMPTIONS_UNVERIFIED: 'Supply a completed regression-assumptions/1 receipt matching the declaration.',
  UNSUPPORTED_SAMPLING: 'Use cross-sectional observations or declare the sampling structure unknown.',
  RANK_DEFICIENT: 'Provide a full-rank design with the built-in intercept.',
  ILL_CONDITIONED: 'Review the scaling and collinearity of the predeclared design.',
  HC3_UNSTABLE: 'Review leverage, residual variance and covariance stability.',
  BACKEND_UNVERIFIED: 'Use the approved statsmodels runtime and matching distribution versions.',
  BACKEND_WARNING: 'The worker reported a numerical warning.',
  BACKEND_FAILED: 'The isolated statsmodels worker failed.',
  QC_FAILED: 'The fit or its artifacts failed readback checks.',
  OUTPUT_CONFLICT: 'Choose an unused output name.',
  CANCELLED: 'The call stopped before publication.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
  TIMEOUT: 'The regression exceeded its wall-clock limit.',
  OUTCOME_UNKNOWN: 'Inspect the retained attempt before retrying.',
  BUSY: 'Wait for the active regression to finish.',
} as const

type Code = keyof typeof codeText
class RegressionError extends Error {
  constructor(readonly code: Code, receipt?: string) {
    super(code + ': ' + codeText[code] + (receipt ? ' ' + receipt : ''))
  }
}
function fail(code: Code): never { throw new RegressionError(code) }

const digest = z.string().regex(/^[0-9a-f]{64}$/u)
const fileRef = z.strictObject({
  ref: z.string().max(240).regex(/^assets\/(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\/){0,5}[A-Za-z0-9][A-Za-z0-9_.-]{0,74}\.json$/u),
  sha256: digest,
})
const number = z.number()
const identity = z.strictObject({
  variant: z.literal(profile.variant), python: z.literal(profile.python),
  distributions: z.record(z.string(), z.string()), blas_sha256: z.record(z.string(), digest),
  libc: z.tuple([z.string(), z.string()]), recipe: z.literal(profile.recipe),
})
const field = z.strictObject({
  name: z.string(), unit: z.string(), encoding: z.literal('numeric_identity'), source_field: z.string(),
  levels: z.tuple([]), reference_level: z.null(),
})
const coefficient = z.strictObject({
  name: z.string(), backend_index: z.number().int(), estimate: number,
  standard_error: number.nullable(), raw_p: number.nullable(), adjusted_p: number.nullable(),
  ci: z.tuple([number, number]).nullable(), unit: z.string(),
})
const results = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), backend: identity, probe_slope: number }),
  z.strictObject({ status: z.literal('error'), code: z.enum(Object.keys(codeText) as [Code, ...Code[]]) }),
  z.strictObject({
    status: z.literal('ok'), backend: identity,
    ids: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/u)).max(limits.rows),
    fitted: z.array(number).max(limits.rows), residuals: z.array(number).max(limits.rows),
    coefficients: z.array(coefficient).max(limits.columns + 1),
    covariance: z.array(z.array(number).max(limits.columns + 1)).max(limits.columns + 1).nullable(),
    metrics: z.strictObject({ ols_r2: number, loglik: number, aic: number, bic: number }),
    qc: z.strictObject({
      rank: z.number().int(), rank_threshold: number, singular_values: z.array(number),
      standardized_singular_values: z.array(number), condition: number, standardized_condition: number,
      max_leverage: number, max_reconstruction_error: number,
    }),
    inference_eligible: z.boolean(), inference_gates: z.array(z.string()),
    features: z.array(field).max(limits.columns),
    units: z.strictObject({ response: z.string(), sampling: z.string(), observation_window: z.string(), response_name: z.string() }),
  }),
])

const safeRealpath = (path: string) => realpath(path).catch(() => undefined)
const canonicalRoot = (path: string) => isAbsolute(path) && path === resolve(path) && path !== '/'
const contains = (parent: string, child: string) => {
  const rel = relative(parent, child)
  return !rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
}
const sameIdentity = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameBytes = (a: BigIntStats, b: BigIntStats) => sameIdentity(a, b) && a.nlink === b.nlink
  && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
async function statEntry(path: string) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function snapshot(workspace: string, value: unknown, limit: number, signal: AbortSignal) {
  signal.throwIfAborted()
  const parsed = fileRef.safeParse(value)
  if (!parsed.success) fail('PATH_DENIED')
  const ref = parsed.data
  const path = join(workspace, ref.ref)
  const entry = await statEntry(path)
  if (!entry?.isFile() || entry.nlink !== 1n || await safeRealpath(path) !== path) fail('PATH_DENIED')
  if (entry.size > limit) fail('RESOURCE_LIMIT')
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => fail('PATH_DENIED'))
  try {
    if (await safeRealpath('/proc/self/fd/' + fd.fd) !== path || !sameBytes(entry, await fd.stat({ bigint: true }))) fail('FILE_HASH_CHANGED')
    const bytes = Buffer.alloc(Number(entry.size) + 1)
    let size = 0
    while (size < bytes.length) {
      signal.throwIfAborted()
      const { bytesRead } = await fd.read(bytes, size, bytes.length - size, size)
      if (bytesRead === 0) break
      size += bytesRead
    }
    const body = bytes.subarray(0, size)
    if (size !== Number(entry.size) || !sameBytes(entry, await fd.stat({ bigint: true })) || sha(body) !== ref.sha256) fail('FILE_HASH_CHANGED')
    return { body, entry, path, ref: { ...ref, bytes: size } }
  } finally { await fd.close() }
}

function encodingRef(bytes: Uint8Array): FileRef {
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    return z.object({ encoding_receipt: fileRef }).parse(value).encoding_receipt
  } catch {
    fail('INVALID_SCHEMA')
  }
}

/** Own one worker at a time and publish all regression artifacts as one directory. */
export class RegressionRunner {
  private readonly shutdown = new AbortController()
  private pending?: Promise<unknown>
  private unknownExit = false
  private workerSha256 = ''

  constructor(private readonly ctx: Context, private readonly config: Config) {
    const { workspaceRoot, runtimeRoot, timeoutMs } = config
    if (process.platform !== 'linux' || process.arch !== 'x64'
      || !(ctx.subprocess instanceof LocalSubprocessRuntime)) fail('BACKEND_UNVERIFIED')
    if (!canonicalRoot(workspaceRoot) || !canonicalRoot(runtimeRoot)
      || contains(workspaceRoot, runtimeRoot) || contains(runtimeRoot, workspaceRoot)) fail('PATH_DENIED')
    if (!Number.isInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 15_000) fail('INVALID_SCHEMA')
  }

  async preflight() {
    for (const root of [this.config.workspaceRoot, this.config.runtimeRoot]) {
      if (await safeRealpath(root) !== root || !(await statEntry(root))?.isDirectory()) fail('PATH_DENIED')
    }
    await Promise.all(['/usr/bin/bwrap', '/usr/bin/python3', '/usr/bin/mv']
      .map(binary => this.ctx.subprocess.resolveExecutable(binary)))
    this.workerSha256 = sha(await readFile(join(app, 'backend.py')))
    const stage = await mkdtemp(join(tmpdir(), 'gis-stat-regression-'))
    try {
      const reply = await this.worker(stage, AbortSignal.timeout(this.config.timeoutMs), true)
      if (reply.status !== 'ready' || Math.abs(reply.probe_slope - 0.9) >= 1e-12) fail('BACKEND_UNVERIFIED')
    } finally {
      if (!this.unknownExit) await this.remove(stage)
    }
  }

  async dispose() {
    this.shutdown.abort()
    await this.pending?.catch(() => undefined)
  }

  async execute(args: FitRequest, exec: ToolRunContext) {
    if (this.unknownExit) fail('OUTCOME_UNKNOWN')
    if (this.pending) fail('BUSY')
    const pending = this.fit(args, exec)
    this.pending = pending
    try {
      const result = await pending
      if (exec.signal.aborted) throw new RegressionError('OUTPUT_COMMITTED', result.receipt_ref)
      return result
    } finally { delete this.pending }
  }

  private async fit(args: FitRequest, exec: ToolRunContext) {
    const { workspaceRoot, timeoutMs } = this.config
    const session = exec.agent?.session
    if (!session || exec.agent?.id !== session.id || session.header.cwd !== workspaceRoot) fail('PATH_DENIED')
    const verifyAccess = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== workspaceRoot
        || policy.mode === 'read-only') fail('PATH_DENIED')
    }
    verifyAccess()
    if (Object.keys(args).some(key => !Object.hasOwn(parameters, key))
      || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(args.output_name)
      || !(args.alpha > 0 && args.alpha < 1)) fail('INVALID_SCHEMA')
    const parent = join(workspaceRoot, 'runs')
    const approved = await statEntry(parent)
    if (!approved?.isDirectory() || await safeRealpath(parent) !== parent) fail('PATH_DENIED')
    if (await statEntry(join(parent, args.output_name))) fail('OUTPUT_CONFLICT')
    const signal = AbortSignal.any([exec.signal, this.shutdown.signal, AbortSignal.timeout(timeoutMs)])
    const started = new Date().toISOString()
    const stage = await mkdtemp(join(tmpdir(), 'gis-stat-regression-'))
    try {
      const { evidence: evidenceRef, ...assumptions } = args.assumptions
      const data = await snapshot(workspaceRoot, args.data, limits.inputBytes, signal)
      const encoding = await snapshot(workspaceRoot, encodingRef(data.body), limits.evidenceBytes, signal)
      const evidence = await snapshot(workspaceRoot, evidenceRef, limits.evidenceBytes, signal)
      const files = { 'data.json': data.body, 'encoding.json': encoding.body, 'evidence.json': evidence.body,
        'request.json': json({ assumptions, alpha: args.alpha }) }
      for (const [name, bytes] of Object.entries(files)) {
        await writeFile(join(stage, name), bytes, { flag: 'wx', mode: 0o400, signal })
      }
      const reply = await this.worker(stage, signal)
      if (reply.status !== 'ok') fail('QC_FAILED')
      const { ids, coefficients, fitted, residuals, features, inference_eligible, covariance } = reply
      const n = ids.length
      const p = features.length
      if (fitted.length !== n || residuals.length !== n || n <= p + 1
        || coefficients.length !== p + 1 || reply.qc.rank !== p + 1
        || coefficients.some((c, index) => c.backend_index !== index
          || c.name !== (index === 0 ? 'intercept' : features[index - 1]?.name)
          || [c.standard_error, c.raw_p, c.adjusted_p, c.ci].some(value => (value !== null) !== inference_eligible))
        || (covariance !== null) !== inference_eligible
        || (covariance && (covariance.length !== p + 1 || covariance.some(row => row.length !== p + 1)))) fail('QC_FAILED')

      const dir = 'runs/' + args.output_name
      const call = { status: 'completed', model: 'ols_hc3', call_id: String(exec.callId), session_id: String(session.id) } as const
      const inputs = { data: data.ref, encoding: encoding.ref, assumptions: evidence.ref }
      const backend = { name: 'statsmodels', version: reply.backend.distributions.statsmodels,
        ...reply.backend, worker_sha256: this.workerSha256, profile_sha256: sha(await readFile(join(app, 'backend-profile.json'))) }
      const limitations = [
        'In-sample fit of conditional associations. Out-of-sample validation was not run.',
        'HC3 permits heteroskedasticity. Spatial, temporal and clustered errors require a different model.',
        'Assumptions and encoding are declarations. Scientific validity remains unverified.',
        'Holm controls this model’s intercept and slopes only. Confidence intervals are pointwise.',
      ]
      const qc = { engineering: 'PASS', numerical: 'PASS', scientific: 'UNVERIFIED',
        input_identity: 'PASS', encoding: 'DECLARED_WITH_RECEIPT', ...reply.qc }
      const summary = {
        schema_id: 'regression-result/1', ...call, n, p, ols_r2: reply.metrics.ols_r2, inference_eligible,
        fit_ref: dir + '/fit.json', receipt_ref: dir + '/manifest.json', scientific_validation: 'UNVERIFIED',
      } as const
      const products = {
        'fit.json': json({ ...summary, backend, inputs, features, units: reply.units, assumptions,
          inference_gates: reply.inference_gates, weights: null, alpha: args.alpha, multiple_testing: args.multiple_testing,
          metrics: { ...reply.metrics, spreg_pseudo_r2: null }, out_of_sample_validation: 'NOT_RUN',
          coefficient_ref: dir + '/coefficients.json', fitted_ref: dir + '/fitted.csv', qc_ref: dir + '/qc.json', limitations }),
        'coefficients.json': json({ schema_id: 'regression-coefficients/1', coefficients, covariance, inference_eligible,
          inference_gates: reply.inference_gates, alpha: args.alpha, family_size: p + 1, adjustment: args.multiple_testing }),
        'fitted.csv': Buffer.from('id,fitted,residual\n' + ids.map((id, i) => [id, fitted[i], residuals[i]].join(',')).join('\n') + '\n'),
        'qc.json': json({ schema_id: 'regression-qc/1', ...qc }),
      }
      const receipt = json({
        schema_id: 'regression-manifest/1', ...call, tool: toolName, plugin: pluginId, plugin_version: '0.1.0',
        backend, inputs, request_sha256: sha(json(args)), units: reply.units, n, p, returned: n, truncated: false,
        execution: { state: 'completed', exit_code: 0, started_at: started, verified_at: new Date().toISOString(),
          timeout_ms: timeoutMs, limits },
        outputs: Object.fromEntries(Object.entries(products).map(([name, bytes]) => [name, { sha256: sha(bytes), bytes: bytes.length }])),
        qc, limitations,
      })
      await this.publish(parent, approved, args.output_name, { ...products, 'manifest.json': receipt }, signal, async () => {
        verifyAccess()
        for (const input of [data, encoding, evidence]) {
          const current = await statEntry(input.path)
          if (!current || !sameBytes(current, input.entry) || await safeRealpath(input.path) !== input.path) fail('FILE_HASH_CHANGED')
        }
      })
      return summary
    } catch (error) {
      if (this.unknownExit) fail('OUTCOME_UNKNOWN')
      if (signal.aborted) fail(exec.signal.aborted || this.shutdown.signal.aborted ? 'CANCELLED' : 'TIMEOUT')
      if (error instanceof RegressionError) throw error
      fail('QC_FAILED')
    } finally {
      if (!this.unknownExit) await this.remove(stage)
    }
  }

  private async remove(path: string) {
    await rm(path, { recursive: true, force: true }).catch(() => {
      this.ctx.logger.warn('Regression could not remove private staging')
    })
  }

  private async publish(parent: string, approved: BigIntStats, output: string,
    products: Record<string, Buffer>, signal: AbortSignal, verify: () => Promise<void>) {
    let remaining = limits.outputBytes
    const root = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    const held = `/proc/${process.pid}/fd/${root.fd}`
    let staged: string | undefined
    try {
      if (!sameIdentity(await root.stat({ bigint: true }), approved) || await safeRealpath(held) !== parent) fail('PATH_DENIED')
      staged = await mkdtemp(join(held, '.gis-stat-regression-'))
      const directory = (await statEntry(staged))!
      for (const [name, bytes] of Object.entries(products)) {
        remaining -= bytes.length
        if (remaining < 0) fail('RESOURCE_LIMIT')
        const path = join(staged, name)
        await writeFile(path, bytes, { flag: 'wx', mode: 0o600, signal })
        if (!(await readFile(path, { signal })).equals(bytes)) fail('QC_FAILED')
      }
      const target = join(held, output)
      await verify()
      if (await safeRealpath(held) !== parent) fail('PATH_DENIED')
      if (await statEntry(target)) fail('OUTPUT_CONFLICT')
      signal.throwIfAborted()
      // Wait for the exclusive rename once it has started, even if the call is cancelled.
      try {
        const done = await this.runLocal(['/usr/bin/mv', '--no-copy', '--update=none-fail', '-T', '--', staged, target],
          parent, AbortSignal.timeout(this.config.timeoutMs))
        const placed = await statEntry(target)
        if (done.exitCode === 0 && placed?.isDirectory() && sameIdentity(directory, placed)
          && await safeRealpath(held) === parent) return
        if (done.exitCode !== 0 && placed && !sameIdentity(directory, placed)) fail('OUTPUT_CONFLICT')
      } catch (error) {
        if (error instanceof RegressionError && error.code === 'OUTPUT_CONFLICT') throw error
      }
      this.unknownExit = true
      fail('OUTCOME_UNKNOWN')
    } finally {
      if (staged && !this.unknownExit) await this.remove(staged)
      await root.close()
    }
  }

  private async worker(stage: string, signal: AbortSignal, probe = false) {
    const runtime = this.config.runtimeRoot
    if (await safeRealpath(runtime) !== runtime || !(await statEntry(runtime))?.isDirectory()) fail('BACKEND_UNVERIFIED')
    const argv = [
      '/usr/bin/bwrap', '--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      '--dev', '/dev', '--proc', '/proc', '--dir', '/app', '--ro-bind', stage, '/input', '--ro-bind', runtime, '/runtime',
      ...appFiles.flatMap(name => ['--ro-bind', join(app, name), '/app/' + name]),
      '--clearenv', '--setenv', 'LC_ALL', 'C', '--setenv', 'OPENBLAS_NUM_THREADS', '1', '--setenv', 'OMP_NUM_THREADS', '1',
      '--chdir', '/input', '/usr/bin/python3', '-I', '-S', '-B', '/app/backend.py', ...(probe ? ['--probe'] : []),
    ]
    const { exitCode, stdout } = await this.runLocal(argv, stage, signal)
    signal.throwIfAborted()
    if (exitCode !== 0) fail('BACKEND_FAILED')
    const reply = results.safeParse(JSON.parse(stdout))
    if (!reply.success) fail('QC_FAILED')
    if (reply.data.status === 'error') fail(reply.data.code)
    return reply.data
  }

  private async runLocal(argv: string[], cwd: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const handle = this.ctx.subprocess.spawn({ argv, cwd, signal, graceMs: 100, env: {},
      stdio: { stdin: 'ignore', stdout: { maxBytes: limits.stdoutBytes }, stderr: { maxBytes: 4096 } } })
    const [done, exited] = await Promise.allSettled([handle.done, handle.waitForExit()])
    if (exited.status !== 'fulfilled' || !exited.value) {
      handle.terminate()
      this.unknownExit = true
      fail('OUTCOME_UNKNOWN')
    }
    const stream = handle.collected.stdout?.readFrom(0)
    if (done.status !== 'fulfilled' || !stream || stream.lossy) {
      signal.throwIfAborted()
      fail('BACKEND_FAILED')
    }
    return { exitCode: done.value.exitCode, stdout: stream.text }
  }
}
