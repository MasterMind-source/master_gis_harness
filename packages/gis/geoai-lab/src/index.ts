/** Independent, per-invocation review for GeoAI CPU scripts. */
import { createHash, randomBytes } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import schema from '@deepseek-ai/schemastery'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { emitReceiptV2 } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { publishArtifacts, resolveSandboxBudget, SandboxError, withSandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { experimentSourceSpec, normalizeSource, sourceRequest } from './decoded-source.ts'
import { pixelRegression } from './driver-registry.ts'
import { approvedTrainer, metricsCapacity, type ApprovedTrainer, type TrainingRegistration } from './trainer.ts'
import { scienceFields, scienceParameters } from './science.ts'

/** Canonical plugin ID. */
export const name = 'gis-geoai-lab'
/** Session identity and writable policy are mandatory even after review. */
export const inject = ['tools', 'sessions', 'sandboxPolicy']

/** Trusted deployment settings. No configuration grants execution. */
export interface Config {
  /** Whole MiB for metrics.jsonl, 1 through 64, default 4. The overall script budget still applies. */
  metricsMiB?: number
  /** Absolute private workspace containing assets and runs, matching the writable Session root. */
  workspaceRoot: string
  /** Optional read-only Python dependencies outside the workspace. Omit to use the image environment. */
  depsRoot?: string
  /** Maximum combined size in bytes of the experiment inputs. */
  inputBytes: number
  /** Maximum publication size in bytes, including the script, manifest and receipt. */
  outputBytes: number
  /** Maximum worker standard output in bytes. The tool returns only the receipt. */
  stdoutBytes: number
  /** CPU worker address-space limit in bytes. */
  memoryBytes: number
  /** Experiment deadline in milliseconds, including preparation and publication. */
  timeoutMs: number
}

/** Set byte limits and a wall clock deadline for one experiment. */
export const Config: schema<Config> = schema.object({
  metricsMiB: schema.number().step(1).min(1).max(64).default(4),
  workspaceRoot: schema.string().required(),
  depsRoot: schema.string(),
  inputBytes: schema.number().required(),
  outputBytes: schema.number().required(),
  stdoutBytes: schema.number().required(),
  memoryBytes: schema.number().required(),
  timeoutMs: schema.number().required(),
})

const python = join(import.meta.dirname, '../python')
const resources = ['__init__', 'split', 'tiling', 'projection', 'stitch', 'evaluate', 'scaffold', 'vision', 'tabular']
  .map(module => join(python, 'gis_geoai_kit', module + '.py'))
const json = (value: object) => JSON.stringify(value) + '\n'
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const holdoutPaths = new Map<string, string>(
  pixelRegression.holdoutFiles.map(file => ['eval-holdout-' + file, 'holdout/' + file]))

const reviewSpec = z.strictObject({
  expId: z.string().regex(/^[A-Za-z0-9][\w-]{0,63}$/),
  script: z.string().min(1).refine(s => s.isWellFormed() && !s.includes('\0')),
  inputs: z.array(sourceRequest).max(64),
  ...scienceFields,
})

type ReviewInput = z.infer<typeof reviewSpec>
type PinnedReviewInput = Omit<ReviewInput, 'inputs'> & { inputs: Exclude<ReviewInput['inputs'][number], string>[] }
type Reference = ReturnType<typeof normalizeSource>
type Review = Omit<ReviewInput, 'inputs'> & { inputs: Reference[] }

type Grant = { nonce: string; approval: string }

type InactiveGrant = { readonly active: false; readonly capabilityTier: null; readonly scope: null; readonly expiresOn: null }

/** Current grant availability for a Session. Expiration follows existing grant lifecycles. */
export interface GeoaiGrantStatus {
  readonly geoai: InactiveGrant | {
    readonly active: true
    readonly capabilityTier: 'geoai_cpu'
    readonly scope: 'one-reviewed-run'
    readonly expiresOn: 'use-replacement-or-session-end'
  }
  readonly dev: InactiveGrant | {
    readonly active: true
    readonly capabilityTier: 'dev_authoring'
    readonly scope: 'session-workbench'
    readonly expiresOn: 'workbench-unload-or-session-end'
  }
}

const inactiveGrant = Object.freeze({ active: false, capabilityTier: null, scope: null, expiresOn: null } as const)

declare module '@deepseek-ai/cordis' {
  interface Context {
    gisGeoaiReview: {
      /** Read the pending CPU approval and live developer workbench status.
       * @param session - Live Session being inspected by its Host.
       * @returns Session-local grant state and lifecycle summaries. Reading never consumes a grant.
       */
      grantStatus(session: Session): GeoaiGrantStatus
      /**
       * Issue only after an independent human approval. Replaces this Session's pending grant.
       * @param session - Live writable Session.
       * @param request - Reviewed destination, exact script, input digests and sandbox options.
       * @returns A fresh nonce and single-use credential. Never persist this pair in configuration.
       */
      approveOnce(session: Session, request: PinnedReviewInput): Grant
      /** Bind the pinned trainer to its writable Session before running an approved experiment.
       * @param session - Live owner.
       * @param host - Trusted driver and watchdog settings.
       * @returns Host-only Session-bound trainer.
       */
      trainer(session: Session, host: Omit<Parameters<typeof approvedTrainer>[0], 'owner'>): ApprovedTrainer
    }
  }
}

const failures = {
  INVALID_METRICS: 'Use JSON lines with step, name and a finite numeric value.',
  INVALID_CONFIG: 'Configure canonical private directories and positive integer limits.',
  INVALID_REQUEST: 'Review the Python source, asset digests and experiment ID.',
  PATH_DENIED: 'Use the live Session in the approved writable workspace.',
  APPROVAL_REQUIRED: 'Obtain a new independent review for this Session and exact request.',
  BLOCKED_NO_HW_VRAM_ISOLATION: 'Free GPU scripts are prohibited. Use trusted Host approvedTrainer with --include-dev --authorize-geoai-dev and single-use approval. Never enable raw GPU passthrough.',
  CANCELLED: 'The CPU run stopped. Review the request again before retrying.',
  TIMEOUT: 'The CPU deadline expired. Reduce the workload and request another review.',
  INSPECTION_REQUIRED: 'Inspect the workspace and sandbox cleanup before reloading this plugin.',
}

class LabError extends Error {
  constructor(readonly code: keyof typeof failures, cause?: unknown) {
    super(code + ' — ' + failures[code], { cause })
  }
}

function parseReview(request: unknown, approved: readonly Reference[] = []): Review {
  const parsed = reviewSpec.safeParse(request)
  if (!parsed.success) throw new LabError('INVALID_REQUEST')
  return { ...parsed.data, inputs: parsed.data.inputs.map((input) => {
    if (typeof input !== 'string') return normalizeSource(input, ['geotiff', 'parquet', 'geoparquet'])
    const match = approved.find(reference => reference.path === input)
    if (!match) throw new LabError('APPROVAL_REQUIRED')
    return match
  }) }
}

/**
 * Register the trusted review service and one model-facing CPU tool.
 * @param ctx - Live Cordis services.
 * @param config - Operator-owned sandbox limits and workspace.
 * @returns Resolves after registration. Disposal invalidates grants and waits for running work.
 */
export async function apply(ctx: Context, config: Config) {
  const { workspaceRoot, depsRoot, inputBytes, outputBytes, memoryBytes, stdoutBytes, timeoutMs } = config
  const limit = metricsCapacity.safeParse(config.metricsMiB)
  if (!limit.success) throw new LabError('INVALID_CONFIG')
  const metricsMiB = limit.data
  if (![inputBytes, outputBytes, memoryBytes, stdoutBytes, timeoutMs].every(x => Number.isSafeInteger(x) && x > 0)
    || timeoutMs > 2 ** 31 - 1) throw new LabError('INVALID_CONFIG')
  for (const dir of depsRoot === undefined ? [workspaceRoot] : [workspaceRoot, depsRoot]) {
    if (!isAbsolute(dir) || dir === resolve(dir, '..') || await realpath(dir) !== dir
      || !(await lstat(dir)).isDirectory()) throw new LabError('INVALID_CONFIG')
  }
  if (depsRoot && ((workspaceRoot + sep).startsWith(depsRoot + sep)
    || (depsRoot + sep).startsWith(workspaceRoot + sep))) throw new LabError('INVALID_CONFIG')
  const pending = new WeakMap<Session, Grant & { binding: string; inputs: Reference[] }>()
  const active = new Set<Promise<unknown>>()
  const lifetime = new AbortController()
  let uncertain = false

  function liveSession(session: Session): boolean {
    return !lifetime.signal.aborted && ctx.sessions.get(session.id) === session
  }

  function canWriteWorkspace(session: Session, cwd: string): boolean {
    const policy = ctx.sandboxPolicy.resolve({ session })
    return policy.mode !== 'read-only' && policy.workspaceRoot === cwd
  }

  function authorize(session: Session) {
    if (uncertain) throw new LabError('INSPECTION_REQUIRED')
    if (!liveSession(session) || session.header.cwd !== workspaceRoot || !canWriteWorkspace(session, workspaceRoot)) {
      throw new LabError('PATH_DENIED')
    }
  }

  function binding(session: Session, nonce: string, request: Review) {
    return JSON.stringify([session.id, nonce, identity(request)])
  }

  ctx.inject(['schedule', 'sessionController'], (web) => {
    const batches = web.schedule.batches
    if (!batches) throw new LabError('INVALID_CONFIG')
    batches.watchTraining({ kind: 'sessions', metricsMiB }, { ctx: web })
  })

  ctx.provide('gisGeoaiReview', {
    grantStatus(session) {
      const cwd = session.header.cwd
      if (!liveSession(session) || cwd === undefined || !canWriteWorkspace(session, cwd)) {
        return { geoai: inactiveGrant, dev: inactiveGrant }
      }
      const agent = ctx.get('agents')?.get(session.id)
      const child = relative(workspaceRoot, cwd)
      const inWorkbench = child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child)
      const authoring = inWorkbench && agent?.session === session
        && ctx.root.get('tools')?.executable('gis_author_trial', agent) !== undefined
      return {
        geoai: cwd === workspaceRoot && !uncertain && pending.has(session)
          ? { active: true, capabilityTier: 'geoai_cpu', scope: 'one-reviewed-run', expiresOn: 'use-replacement-or-session-end' }
          : inactiveGrant,
        dev: authoring
          ? { active: true, capabilityTier: 'dev_authoring', scope: 'session-workbench', expiresOn: 'workbench-unload-or-session-end' }
          : inactiveGrant,
      }
    },
    trainer(session, host) {
      authorize(session)
      const trainer = approvedTrainer({ ...host, owner: { ctx, session } })
      return {
        async run(input, experimentId, signal) {
          authorize(session)
          const job = trainer.run(input, experimentId, AbortSignal.any([signal, lifetime.signal]))
          active.add(job)
          try { await job } finally { active.delete(job) }
        },
      }
    },
    approveOnce(session: Session, request: Review) {
      authorize(session)
      const reviewed = parseReview(request)
      const nonce = randomBytes(16).toString('hex')
      const approval = randomBytes(32).toString('hex')
      pending.set(session, { nonce, approval, binding: binding(session, nonce, reviewed), inputs: reviewed.inputs })
      return { nonce, approval }
    },
  })

  async function execute(args: Grant & { device: string; [key: string]: unknown }, exec: ToolRunContext) {
    if (args.device !== 'cpu') throw new LabError('BLOCKED_NO_HW_VRAM_ISOLATION')
    const session = exec.agent?.session
    if (!session || exec.agent.id !== session.id) throw new LabError('PATH_DENIED')
    authorize(session)
    const { device: _device, nonce, approval, ...raw } = args
    const grant = pending.get(session)
    if (!grant || grant.approval !== approval || grant.nonce !== nonce) throw new LabError('APPROVAL_REQUIRED')
    pending.delete(session)
    const request = parseReview(raw, grant.inputs)
    if (grant.binding !== binding(session, nonce, request)) throw new LabError('APPROVAL_REQUIRED')
    const deadline = AbortSignal.timeout(timeoutMs)
    const signal = AbortSignal.any([deadline, lifetime.signal, exec.signal])
    const monitor = ctx.get('gisTrainingMonitor')
    if (!monitor && ctx.get('sessionController')) throw new LabError('INVALID_CONFIG')
    const run = monitor?.registerTraining(session, 'cpu', 'reviewed_cpu')
    try {
      const receipt = await runExperiment(config, request, { sessionId: session.id, callId: String(exec.callId), nonce },
        signal, () => { authorize(session) }, metricsMiB, run)
      run?.publish(join(workspaceRoot, 'runs', request.expId))
      return receipt
    } catch (error) {
      run?.cancel()
      if (SandboxError.requiresInspection(error)) {
        uncertain = true
        throw error
      }
      if (error instanceof SandboxError && (error.code !== 'CANCELLED' || !signal.aborted)) throw error
      if (signal.aborted) throw new LabError(deadline.aborted ? 'TIMEOUT' : 'CANCELLED')
      throw error
    }
  }

  const text = { type: 'string', required: true } as const
  const tool = defineTool({
    name: 'geoai.run_python',
    description: 'Run one independently reviewed Python script offline on CPU. Write metrics.jsonl and flat eval- or '
      + 'checkpoints- files under /output. For approved experiment operators, call gis_extension_run_operator '
      + 'with capability_tag geoai.lab.',
    parameters: {
      expId: { ...text, description: 'Unused experiment name under runs.' },
      device: { ...text, description: 'Only cpu is permitted. GPU scripts are blocked (BLOCKED_NO_HW_VRAM_ISOLATION). Use trusted Host approvedTrainer for approved training.' },
      script: { ...text, description: 'Exact reviewed Python source.' },
      inputs: { type: 'array', required: true, items: experimentSourceSpec,
        description: 'Reviewed assets/ files or gis_format_decode references. A path alone reuses the SHA-256 from its review.' },
      ...scienceParameters,
      nonce: { ...text, description: 'Request nonce from the reviewer.' },
      approval: { ...text, description: 'One-use credential from the independent reviewer.' },
    },
    output: { schema: { type: 'object', additionalProperties: true },
      render: (_args, receipt) => [{ type: 'text', text: JSON.stringify(receipt) }] },
    async execute(args, exec) {
      const task = execute(args, exec)
      active.add(task)
      try { return await task } finally { active.delete(task) }
    },
  })
  ctx.effect(() => {
    const unregister = ctx.tools.register(tool)
    return async () => {
      unregister()
      lifetime.abort()
      await Promise.allSettled(active)
    }
  })
}

function identity(request: Review) {
  const { expId, script, inputs, image, memoryTierGiB, stagingBytes } = request
  return { expId, scriptSha256: digest(script), inputs, image, memoryTierGiB, stagingBytes }
}

const metric = z.strictObject({
  step: z.int().nonnegative(),
  name: z.string().regex(/^[a-zA-Z][\w.-]{0,63}$/),
  value: z.number(),
})

function checkMetrics(data: Buffer) {
  try {
    const rows = new TextDecoder('utf-8', { fatal: true }).decode(data).replace(/\n$/, '').split('\n')
    for (const row of rows) {
      if (row.length > 512 || row.includes('\\') || row.split('"').length !== 9) throw new LabError('INVALID_METRICS')
      metric.parse(JSON.parse(row))
    }
    return rows.length
  } catch (error) {
    throw new LabError('INVALID_METRICS', error)
  }
}

async function runExperiment(config: Config, request: Review,
  invocation: { sessionId: string; callId: string; nonce: string }, signal: AbortSignal, authorize: () => void,
  metricsMiB: number, run?: TrainingRegistration) {
  const { workspaceRoot: root, inputBytes, outputBytes, memoryBytes, stdoutBytes } = config
  const parent = await lstat(root, { bigint: true })
  if (!parent.isDirectory()) throw new SandboxError('PATH_DENIED')
  const inputs = request.inputs.map(({ path, sha256 }) => ({
    path, sha256, name: path, maxBytes: inputBytes, sameMount: true, exactBytes: true,
  }))
  const decodedSources = request.inputs.filter(entry => 'artifact_kind' in entry)
  const { memoryTierGiB, stagingBytes } = request
  const parquet = request.inputs.some(entry => /\.(?:geo)?parquet$/iu.test(entry.path))
  const image = request.image ?? (parquet ? 'sci' : 'gis-oci-cpu')
  if (parquet && image !== 'sci') throw new LabError('INVALID_REQUEST')
  const budget = { memoryBytes, ...(memoryTierGiB !== undefined && { memoryTierGiB }),
    ...(stagingBytes !== undefined && { stagingBytes }) }
  const limits = resolveSandboxBudget(budget)
  const products: Record<string, Buffer | string> = {
    'scripts/experiment.py': request.script,
    'config/request.json': json({ ...identity(request), ...invocation, device: 'cpu', ...(image === 'sci' && { image }) }),
  }
  await withSandbox({
    root, worker: join(python, 'backend.py'), resources, inputs, inputBytes, outputBytes, ...budget, stdoutBytes, image,
    ...(image !== 'sci' && config.depsRoot ? { deployment: { kind: 'deps', root: config.depsRoot } } : {}),
  }, signal, async (job) => {
    run?.stage(await realpath(job.output))
    await job.prepare('experiment.py', request.script)
    authorize()
    const { outputs } = await job.run({
      memoryBytes: limits.memoryBytes,
      decodedSources: decodedSources.map(({ path, artifact_kind }) => ({ path, artifact_kind })),
    })
    if ((outputs['metrics.jsonl']?.bytes ?? 0) > metricsMiB * 2 ** 20) throw new LabError('INVALID_METRICS')
    await job.readback()
    for (const [name, file] of Object.entries(outputs)) {
      const match = /^(eval|checkpoints)-([\w-][\w.-]*)$/.exec(name)
      if (name !== 'metrics.jsonl' && !match) throw new SandboxError('OUTPUT_QC_FAILED')
      const data = await readFile(join(job.output, name), { signal })
      if (data.length !== file.bytes || digest(data) !== file.sha256) throw new SandboxError('OUTPUT_CHANGED')
      products[holdoutPaths.get(name) ?? (match ? name.replace('-', '/') : name)] = data
    }
  })

  const metrics = products['metrics.jsonl']
  const metricRows = Buffer.isBuffer(metrics) ? checkMetrics(metrics) : 0
  if (!metrics) products['metrics.jsonl'] = json({ step: 0, name: 'completed', value: 1 })
  for (const dir of ['eval', 'checkpoints']) {
    if (!Object.keys(products).some(path => path.startsWith(dir + '/'))) products[dir + '/index.json'] = '[]\n'
  }
  const path = 'runs/' + request.expId
  const files = Object.entries(products).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([file, bytes]) =>
    ({ path: path + '/' + file, sha256: digest(bytes), sizeBytes: Buffer.byteLength(bytes) }))
  const manifest = json({ files, scriptMetricRows: metricRows })
  products['manifest.json'] = manifest
  const output = { path: path + '/manifest.json', sha256: digest(manifest),
    sizeBytes: Buffer.byteLength(manifest), mediaType: 'application/json' }
  const base = {
    success: true, sessionId: invocation.sessionId, callId: invocation.callId,
    tool: 'geoai.run_python', plugin: name, pluginVersion: '0.1.0', output,
    qc: { status: 'PASSED', readbackPassed: true }, execution: { state: 'completed', exitCode: 0 },
  }
  const readback = { fileCount: files.length, scriptMetricRows: metricRows }
  const receipt = { ...emitReceiptV2({ ...base, readback }),
    ...(image === 'sci' && { image }), ...(decodedSources.length ? { decodedSources } : {}) }
  products['receipt.json'] = json(receipt)
  if (Object.values(products).reduce((sum, bytes) => sum + Buffer.byteLength(bytes), 0) > outputBytes) {
    throw new SandboxError('BUDGET_EXCEEDED')
  }
  await publishArtifacts(root, path, products, signal, authorize, parent)
  return receipt
}
