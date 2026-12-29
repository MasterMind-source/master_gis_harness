/** Summarize the published MTBS training severity strata. */
import { SandboxError, pinnedPath, runStaged, publishArtifacts } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-session'

import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import schema from '@deepseek-ai/schemastery'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import builtin from './backend-profile.json' with { type: 'json' }
import { canonicalRegistry, checkProfileReply, ProfileError, profileFields, selectProfile, type SelectedProfile } from './profiles.ts'

export const name = 'gis-rs-app-wildfire'
export const inject = ['tools', 'sessions', 'sandboxPolicy']
const tool = 'wildfire.mtbs.severity_area'
const app = dirname(fileURLToPath(import.meta.url))
const builtinSourcePattern = /^assets\/(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\/){0,5}Habitat_Management_2024\.zip$/u
const sourcePattern = /^assets\/(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\/){0,5}[A-Za-z0-9][A-Za-z0-9_.-]{0,119}\.zip$/u
const runPattern = /^runs\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const jsonBytes = (value: object) => Buffer.from(JSON.stringify(value) + '\n')
const real = (path: string) => realpath(path).catch(() => undefined)
const sameInode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameFile = (a: BigIntStats, b: BigIntStats) => sameInode(a, b)
  && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

const messages = {
  BACKEND_UNAVAILABLE: 'Provide the pinned local GDAL, PROJ, GEOS and CPython runtime.',
  BACKEND_FAILED: 'The isolated MTBS geodatabase reader failed.',
  PATH_DENIED: 'Use an authorized archive and a writable Session runs directory.',
  INVALID_REQUEST: 'Supply an approved training archive, Vista or Aspen, and a new runs directory.',
  INPUT_CHANGED: 'Restore the published training archive with its approved SHA-256.',
  INPUT_FORMAT: 'Use the original USGS MTBS 2024 training archive.',
  PRODUCT_MISMATCH: 'The fire layer or its original class schema does not match the source profile.',
  CRS_MISMATCH: 'The training layer must use the pinned NAD83(HARN) UTM grid.',
  AREA_QC_FAILED: 'A projected polygon area differs from the source attribute or is invalid.',
  BUDGET_EXCEEDED: 'The archive or layer exceeds the declared resource budget.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The staged summary failed readback.',
  BUSY: 'Wait for the active operation to finish.',
  TIMEOUT: 'The operation deadline expired before publication.',
  CANCELLED: 'The operation stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
type ErrorCode = keyof typeof messages
class WildfireError extends Error {
  constructor(readonly code: ErrorCode, detail?: string) {
    super(code + ': ' + messages[code] + (detail ? ' ' + detail : ''))
  }
}
function fail(code: ErrorCode): never { throw new WildfireError(code) }

const approval = z.strictObject({ path: z.string().regex(sourcePattern), sha256: z.string().regex(/^[a-f0-9]{64}$/u) })
const configSpec = z.strictObject({
  assetRegistryRoot: z.string().refine(canonicalRegistry).optional(),
  workspaceRoot: z.string().refine(path => isAbsolute(path) && path === resolve(path) && path !== '/'),
  inputs: z.array(approval).min(1).max(32),
}).refine(config => new Set(config.inputs.map(value => value.path)).size === config.inputs.length
  && (config.assetRegistryRoot !== undefined || config.inputs.every(input => builtinSourcePattern.test(input.path)
    && input.sha256 === builtin.source.sha256)))

/** Approves local copies of the pinned public USGS training archive. */
export type Config = Omit<z.infer<typeof configSpec>, 'assetRegistryRoot'> & {
  /** Registry directory for installed dataset profiles. Omit for the builtin profile. */
  assetRegistryRoot?: string
}
export const Config: schema<Config> = schema.object({
  assetRegistryRoot: schema.string(),
  workspaceRoot: schema.string().required(),
  inputs: schema.array(schema.object({ path: schema.string().required(), sha256: schema.string().required() })).required(),
})
const classes = ['Unburned', 'Low', 'Moderate/Low', 'Moderate/High', 'High'] as const
type Backend = { python: string; gdal: string; proj: string; geos: string }

async function stat(path: string) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

interface OperationState {
  lifetime: AbortController
  pending?: Promise<unknown>
  uncertain: boolean
}

function createAdapter(profile: SelectedProfile['profile']) {
  const { limits, source } = profile

  const fireSpec = z.enum(Object.keys(profile.fires))

  const requestSpec = z.strictObject({ input: z.string().regex(sourcePattern), fire: fireSpec, output: z.string().regex(runPattern) })

  type Request = z.infer<typeof requestSpec>

  const positiveArea = z.number().positive().max(profile.maxAreaM2)

  const rowSpec = z.strictObject({
    severity: z.enum(classes), featureCount: z.number().int().min(1).max(limits.maxFeatures),
    publishedAreaM2: positiveArea, geometryAreaM2: positiveArea, maxFeatureDifferenceM2: z.number().min(0).max(profile.featureToleranceM2),
  })

  const workerReply = z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('ready'), python: z.literal(profile.python), gdal: z.literal(profile.gdal),
      proj: z.literal(profile.proj), geos: z.literal(profile.geos) }),
    z.strictObject({ status: z.literal('error'), code: z.enum([
      'BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'BUDGET_EXCEEDED', 'INPUT_FORMAT', 'PRODUCT_MISMATCH',
      'CRS_MISMATCH', 'AREA_QC_FAILED',
    ]) }),
    z.strictObject({ status: z.literal('ok'), rows: z.array(rowSpec).length(classes.length) }),
  ])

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
    constructor(private readonly ctx: Context, private readonly config: Omit<Config, 'assetRegistryRoot'>,
      private readonly selection: SelectedProfile, private readonly state: OperationState) {}

    private async worker(stage: string, signal: AbortSignal, probe = false) {
      await this.selection.stage(join(stage, 'input'), signal)
      const stdout = await runStaged({ worker: join(app, 'backend.py'), root: join(stage, 'input'),
        args: probe ? ['--probe'] : [], request: this.selection.ticket,
        stdoutBytes: limits.maxReplyBytes }, signal)
      let value: unknown
      try { value = JSON.parse(stdout) } catch { return fail('OUTPUT_QC_FAILED') }
      checkProfileReply(value)
      const parsed = workerReply.safeParse(value)
      if (!parsed.success) return fail('OUTPUT_QC_FAILED')
      if (parsed.data.status === 'error') return fail(parsed.data.code)
      return parsed.data
    }

    private async stage() {
      const stage = await mkdtemp(join(tmpdir(), name + '-'))
      try {
        await mkdir(join(stage, 'input'), { mode: 0o700 })
        return stage
      } catch (error) {
        await this.remove(stage)
        throw error
      }
    }

    private async remove(path: string) {
      await rm(path, { recursive: true, force: true }).catch(() => { this.ctx.logger.warn('Could not clear MTBS wildfire staging') })
    }

    async preflight() {
      const root = this.config.workspaceRoot
      if (await real(root) !== root || !(await stat(root))?.isDirectory()) return fail('PATH_DENIED')

      const stage = await this.stage()
      try {
        const reply = await this.worker(stage, AbortSignal.timeout(limits.timeoutMs), true)
        if (reply.status !== 'ready') return fail('BACKEND_UNAVAILABLE')
        return { python: reply.python, gdal: reply.gdal, proj: reply.proj, geos: reply.geos }
      } finally {
        if (!this.state.uncertain) await this.remove(stage)
      }
    }

    async execute(request: Request, exec: ToolRunContext, backend: Backend) {
      const root = this.config.workspaceRoot
      const session = exec.agent?.session
      if (!session || exec.agent.id !== session.id || session.header.cwd !== root) return fail('PATH_DENIED')
      const authorize = () => {
        const policy = this.ctx.sandboxPolicy.resolve({ session })
        if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== root || policy.mode === 'read-only') {
          fail('PATH_DENIED')
        }
      }
      authorize()
      const approved = this.config.inputs.find(entry => entry.path === request.input)
      if (!approved || approved.sha256 !== source.sha256
        || (this.selection.ticket.builtin && !builtinSourcePattern.test(approved.path))) return fail('PATH_DENIED')
      const { layer, year, featureCount } = (profile.fires[request.fire] ?? fail('INVALID_REQUEST'))
      const parent = join(root, 'runs')
      const target = basename(request.output)
      const parentIdentity = await stat(parent)
      if (!parentIdentity?.isDirectory() || await real(parent) !== parent) return fail('PATH_DENIED')
      if (await stat(join(parent, target))) return fail('OUTPUT_CONFLICT')
      const timeout = AbortSignal.timeout(limits.timeoutMs)
      const signal = AbortSignal.any([timeout, exec.signal, this.state.lifetime.signal])
      const stage = await this.stage()
      try {
        const startedAt = new Date().toISOString()
        const sourcePath = join(root, approved.path)
        const entry = await snapshot(sourcePath, approved.sha256, join(stage, 'input', 'training.zip'), signal)
        if (Number(entry.size) !== source.bytes) return fail('INPUT_CHANGED')
        await writeFile(join(stage, 'input', 'request.json'), jsonBytes({ fire: request.fire }), { flag: 'wx', mode: 0o400, signal })
        const reply = await this.worker(stage, signal)
        if (reply.status !== 'ok' || reply.rows.some((row, index) => row.severity !== classes[index])
          || reply.rows.reduce((sum, row) => sum + row.featureCount, 0) !== featureCount) return fail('OUTPUT_QC_FAILED')
        const summary = {
          schema_id: 'gis-harness/mtbs-training-severity-area@1.0',
          dataset: this.selection.ticket.builtin ? 'USGS MTBS Habitat Management 2024' : source.attribution,
          fire: request.fire, year, layer, sourceCrs: profile.crs,
          areaUnit: 'm2', featureCount, classes: reply.rows,
          totalPublishedAreaM2: reply.rows.reduce((sum, row) => sum + row.publishedAreaM2, 0),
          summaryRef: request.output + '/summary.json', receiptRef: request.output + '/receipt.json',
          scienceStatus: 'UNVERIFIED',
        }
        const bytes = jsonBytes(summary)
        const receipt = jsonBytes({
          schema_id: 'gis-harness/mtbs-training-severity-receipt@1.0', plugin: name, pluginVersion: '0.1.0', tool,
          ...(this.selection.evidence && { datasetProfile: this.selection.evidence }),
          callId: String(exec.callId), sessionId: String(session.id), parameters: request,
          input: { ...source, ref: approved.path, crs: profile.crs, database: profile.database, layer },
          method: { id: 'mtbs-training-vector-area@1.0', sourceField: 'SHAPE_Area', classField: 'Severity',
            geometry: 'Projected polygon and interior ring area in source CRS', featureToleranceM2: profile.featureToleranceM2 },
          backend: { ...backend, driver: 'OpenFileGDB', variant: profile.variant, projDatabaseSha256: profile.projDatabaseSha256 },
          execution: { state: 'completed', exitCode: 0, startedAt, verifiedAt: new Date().toISOString(), limits,
            taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null,
            attemptId: process.env.GIS_TASK_ATTEMPT_ID ?? null },
          qc: { engineering: 'PASS', geometryAttribute: 'PASS', scientific: 'UNVERIFIED' },
          limitations: ['The five labels are specific to these training layers',
            'Areas represent sums of projected feature areas and may count overlapping features more than once',
            'Field severity, biomass impacts and fire recovery require separate validation'],
          outputs: { 'summary.json': { bytes: bytes.length, sha256: sha(bytes) } },
        })
        await this.publish(parent, parentIdentity, target, { 'summary.json': bytes, 'receipt.json': receipt }, signal, async () => {
          authorize()
          const current = await stat(sourcePath)
          if (!current || !sameFile(current, entry) || await real(sourcePath) !== sourcePath) fail('INPUT_CHANGED')
        })
        if (signal.aborted) throw new WildfireError('OUTPUT_COMMITTED', summary.receiptRef)
        return summary
      } catch (error) {
        if (SandboxError.requiresInspection(error)) {
          this.state.uncertain = true
          throw error
        }
        if (error instanceof SandboxError && (error.code !== 'CANCELLED' || !signal.aborted)) throw error
        if (error instanceof WildfireError || error instanceof ProfileError) throw error
        if (signal.aborted) {
          const timedOut = timeout.aborted && !exec.signal.aborted && !this.state.lifetime.signal.aborted
          return fail(timedOut ? 'TIMEOUT' : 'CANCELLED')
        }
        return fail('OUTPUT_QC_FAILED')
      } finally {
        if (!this.state.uncertain) await this.remove(stage)
      }
    }

    private async publish(parent: string, approved: BigIntStats, output: string, products: Record<string, Buffer>,
      signal: AbortSignal, verify: () => Promise<void>) {
      await publishArtifacts(parent, output, products, signal, verify, approved)
    }
  }

  return { requestSpec, Runner }
}

/**
 * Probe the pinned training geodatabase reader and register one tool. Disposal awaits the current operation.
 * @param ctx - Native DSH services required by the adapter.
 * @param config Deployment workspace and training archive approvals.
 * @returns A promise that resolves after registration or rejects an invalid deployment.
 */
export async function apply(ctx: Context, config: Config) {
  const verified = configSpec.safeParse(config)
  if (!verified.success) return fail('INVALID_REQUEST')
  const state: OperationState = { lifetime: new AbortController(), uncertain: false }
  const { data: approvedConfig } = verified
  const defaults = await selectProfile({}, undefined, state.lifetime.signal)
  const baseline = createAdapter(defaults.profile)
  const backend = await new baseline.Runner(ctx, approvedConfig, defaults, state).preflight()
  const registration = defineTool({
    name: tool,
    description: 'Report five published MTBS training severity class areas for the Vista or Aspen fire with projected ' +
      'geometry checks and a receipt.',
    parameters: {
      ...profileFields,
      input: { type: 'string', required: true, description: 'Approved USGS Habitat_Management_2024.zip under assets' },
      fire: {
        type: 'string', required: true, description: 'Training fire layer',
        ...(approvedConfig.assetRegistryRoot === undefined && { enum: Object.keys(defaults.profile.fires) }),
      },
      output: { type: 'string', required: true, description: 'A new runs/name in the Session workspace' },
    },
    output: { schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      if (state.uncertain) return fail('OUTCOME_UNKNOWN')
      if (state.pending) return fail('BUSY')
      const { profileId, profilePack, assetSnapshotDigest, ...parameters } = args
      const run = async () => {
        const signal = AbortSignal.any([exec.signal, state.lifetime.signal])
        const selection = await selectProfile({ profileId, profilePack, assetSnapshotDigest }, approvedConfig.assetRegistryRoot, signal)
        const adapter = createAdapter(selection.profile)
        const request = adapter.requestSpec.safeParse(parameters)
        if (!request.success) return fail('INVALID_REQUEST')
        return new adapter.Runner(ctx, approvedConfig, selection, state).execute(request.data, exec, backend)
      }
      const pending = run()
      state.pending = pending
      try { return await pending } finally { delete state.pending }
    },
  })
  ctx.effect(() => {
    const unregister = ctx.tools.register(registration)
    return async () => {
      unregister()
      state.lifetime.abort()
      await state.pending?.catch(() => undefined)
    }
  })
}
