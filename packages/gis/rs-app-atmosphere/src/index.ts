/** Summarize one UTC day of approved AERONET 500 nm observations. */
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
import { canonicalRegistry, checkProfileReply, ProfileError, profileFields, selectProfile, type SelectedProfile } from './profiles.ts'

export const name = 'gis-rs-app-atmosphere'
export const inject = ['tools', 'sessions', 'sandboxPolicy']
const tool = 'atmosphere.aeronet.daily_aod500'
const app = dirname(fileURLToPath(import.meta.url))
const sourcePattern = /^assets\/(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\/){0,5}[A-Za-z0-9][A-Za-z0-9_.-]{0,119}\.csv$/u
const runPattern = /^runs\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const jsonBytes = (value: object) => Buffer.from(JSON.stringify(value) + '\n')
const real = (path: string) => realpath(path).catch(() => undefined)
const sameInode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameFile = (a: BigIntStats, b: BigIntStats) => sameInode(a, b)
  && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

const messages = {
  BACKEND_UNAVAILABLE: 'Provide the pinned local CPython runtime.',
  BACKEND_FAILED: 'The isolated AERONET CSV reader failed.',
  PATH_DENIED: 'Use an approved AERONET observation file and a writable Session runs directory.',
  INVALID_REQUEST: 'Supply an approved Level 2.0 all-points CSV, UTC day and new runs directory.',
  DAY_OUTSIDE_APPROVAL: 'Select a UTC day inside the approved download period.',
  INPUT_CHANGED: 'Restore the file with its deployment-approved SHA-256.',
  INPUT_FORMAT: 'Use the original AERONET all-points CSV with complete UTC timestamps and instrument IDs.',
  PRODUCT_MISMATCH: 'Use AERONET Version 3 solar direct-sun Level 2.0 all-points observations.',
  SITE_MISMATCH: 'Use observations from the approved AERONET site.',
  DUPLICATE_OBSERVATION: 'Each UTC timestamp and instrument pair must occur once.',
  VALUE_OUT_OF_RANGE: 'Supply bounded numeric optical depth or the documented missing value.',
  BUDGET_EXCEEDED: 'The input or daily sample exceeds the declared resource budget.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The staged daily results failed readback.',
  BUSY: 'Wait for the active operation to finish.',
  TIMEOUT: 'The operation deadline expired before publication.',
  CANCELLED: 'The operation stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
type ErrorCode = keyof typeof messages
class AtmosphereError extends Error {
  constructor(readonly code: ErrorCode, detail?: string) {
    super(code + ': ' + messages[code] + (detail ? ' ' + detail : ''))
  }
}
function fail(code: ErrorCode): never { throw new AtmosphereError(code) }

const hashSpec = z.string().regex(/^[a-f0-9]{64}$/u)
const daySpec = z.iso.date().refine(value => value >= '1993-01-01')
const approval = z.strictObject({
  path: z.string().regex(sourcePattern), sha256: hashSpec,
  site: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/u), start: daySpec, end: daySpec,
}).refine(value => value.start <= value.end && Date.parse(value.end) - Date.parse(value.start) <= 31 * 86_400_000)
const configSpec = z.strictObject({
  assetRegistryRoot: z.string().refine(canonicalRegistry).optional(),
  workspaceRoot: z.string().refine(path => isAbsolute(path) && path === resolve(path) && path !== '/'),
  inputs: z.array(approval).min(1).max(32),
}).refine(config => new Set(config.inputs.map(value => value.path)).size === config.inputs.length)

/** Approves an original AERONET file, SHA-256, site and UTC period in the Session workspace. */
export type Config = Omit<z.infer<typeof configSpec>, 'assetRegistryRoot'> & {
  /** Registry directory for installed dataset profiles. Omit for the builtin profile. */
  assetRegistryRoot?: string
}
export const Config: schema<Config> = schema.object({
  assetRegistryRoot: schema.string(),
  workspaceRoot: schema.string().required(),
  inputs: schema.array(schema.object({
    path: schema.string().required(), sha256: schema.string().required(), site: schema.string().required(),
    start: schema.string().required(), end: schema.string().required(),
  })).required(),
})
const requestSpec = z.strictObject({ input: z.string().regex(sourcePattern), day: daySpec, output: z.string().regex(runPattern) })
type Request = z.infer<typeof requestSpec>
type Backend = { python: string }

function sourceUrl(site: string, start: string, end: string) {
  const [year, month, day] = start.split('-')
  const [year2, month2, day2] = end.split('-')
  return 'https://aeronet.gsfc.nasa.gov/cgi-bin/print_web_data_v3?' + new URLSearchParams({
    site, year: (year ?? fail('OUTPUT_QC_FAILED')), month: String(Number(month)), day: String(Number(day)),
    year2: (year2 ?? fail('OUTPUT_QC_FAILED')), month2: String(Number(month2)), day2: String(Number(day2)),
    AOD20: '1', AVG: '10', if_no_html: '1',
  }).toString()
}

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
  const { limits } = profile

  const rowSpec = z.tuple([
    z.string().regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]$/u),
    z.number().int().min(1).max(999999),
    z.number().min(profile.minAod).max(profile.maxAod).nullable(),
  ])

  const workerReply = z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('ready'), python: z.literal(profile.python) }),
    z.strictObject({ status: z.literal('error'), code: z.enum([
      'BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'BUDGET_EXCEEDED', 'INPUT_FORMAT', 'PRODUCT_MISMATCH',
      'SITE_MISMATCH', 'DUPLICATE_OBSERVATION', 'VALUE_OUT_OF_RANGE',
    ]) }),
    z.strictObject({ status: z.literal('ok'), sourceRecords: z.number().int().min(0).max(limits.maxRecords),
      rows: z.array(rowSpec).max(limits.maxDailyRecords) }),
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
      await rm(path, { recursive: true, force: true }).catch(() => { this.ctx.logger.warn('Could not clear AERONET staging') })
    }

    async preflight() {
      const root = this.config.workspaceRoot
      if (await real(root) !== root || !(await stat(root))?.isDirectory()) return fail('PATH_DENIED')

      const stage = await this.stage()
      try {
        const reply = await this.worker(stage, AbortSignal.timeout(limits.timeoutMs), true)
        if (reply.status !== 'ready') return fail('BACKEND_UNAVAILABLE')
        return { python: reply.python }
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
      if (!approved) return fail('PATH_DENIED')
      const { site, start, end } = approved
      const { day } = request
      if (day < start || day > end) return fail('DAY_OUTSIDE_APPROVAL')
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
        const entry = await snapshot(sourcePath, approved.sha256, join(stage, 'input', 'aeronet.csv'), signal)
        await writeFile(join(stage, 'input', 'request.json'), jsonBytes({ site, start, end, day }), { flag: 'wx', mode: 0o400, signal })
        const reply = await this.worker(stage, signal)
        if (reply.status !== 'ok' || reply.rows.length > reply.sourceRecords) return fail('OUTPUT_QC_FAILED')
        const observations = reply.rows.map(([clock, instrument, aod]) => ({
          observedAt: day + 'T' + clock + 'Z', instrument, aod,
        }))
        const values = observations.flatMap(row => row.aod === null ? [] : [row.aod])
        const count = observations.length
        const valid = values.length
        const summary = {
          schema_id: 'gis-harness/aeronet-aod500-daily-result@1.0',
          status: valid ? 'SUMMARIZED' : count ? 'NO_VALID_500NM' : 'NO_OBSERVATIONS',
          dataset: 'AERONET', version: '3', product: 'SOLAR_DIRECT_SUN_AOD', qualityLevel: '2.0',
          site, day, timeBasis: 'UTC', wavelengthNm: 500, unit: '1',
          sourceRecords: reply.sourceRecords, observationCount: count, validCount: valid, missingCount: count - valid,
          meanAod: valid ? values.reduce((sum, value) => sum + value, 0) / valid : null,
          minAod: valid ? Math.min(...values) : null, maxAod: valid ? Math.max(...values) : null,
          observationsRef: request.output + '/aod500-observations.json', receiptRef: request.output + '/receipt.json',
          scienceStatus: 'UNVERIFIED',
        }
        const observationProduct = {
          schema_id: 'gis-harness/aeronet-aod500-observations@1.0', site, day, timeBasis: 'UTC', wavelengthNm: 500, unit: '1', observations,
        }
        const products = { 'aod500-observations.json': jsonBytes(observationProduct), 'summary.json': jsonBytes(summary) }
        const receipt = jsonBytes({
          ...summary, schema_id: 'gis-harness/aeronet-aod500-daily-receipt@1.0', plugin: name, pluginVersion: '0.1.0', tool,
          ...(this.selection.evidence && { datasetProfile: this.selection.evidence }),
          callId: String(exec.callId), sessionId: String(session.id), parameters: request,
          input: { ref: approved.path, sha256: approved.sha256, bytes: Number(entry.size), site, start, end,
            source: sourceUrl(site, start, end), level: '2.0', averaging: 'ALL_POINTS', license: 'PUBLIC_DOMAIN',
            acknowledgement: 'AERONET and the site principal investigators and maintainers',
            usagePolicy: 'https://aeronet.gsfc.nasa.gov/data_usage.html' },
          method: { id: 'aeronet-aod500-utc-arithmetic-mean@1.0', missing: profile.missingAod,
            acceptedRange: [profile.minAod, profile.maxAod],
            aggregation: 'Equal weight per valid observation', duplicateIdentity: 'UTC timestamp and instrument' },
          backend: { ...backend, variant: profile.variant },
          execution: { state: 'completed', exitCode: 0, startedAt, verifiedAt: new Date().toISOString(), limits,
            taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null,
            attemptId: process.env.GIS_TASK_ATTEMPT_ID ?? null },
          qc: { engineering: 'PASS', scientific: 'UNVERIFIED' },
          limitations: ['Site-based column optical depth', 'Only the retained observations receive weight',
            'Cloud gaps, retrieval error, time representativeness and spatial representativeness require separate assessment'],
          outputs: Object.fromEntries(Object.entries(products).map(([file, bytes]) => [file, { bytes: bytes.length, sha256: sha(bytes) }])),
        })
        await this.publish(parent, parentIdentity, target, { ...products, 'receipt.json': receipt }, signal, async () => {
          authorize()
          const current = await stat(sourcePath)
          if (!current || !sameFile(current, entry) || await real(sourcePath) !== sourcePath) fail('INPUT_CHANGED')
        })
        if (signal.aborted) throw new AtmosphereError('OUTPUT_COMMITTED', summary.receiptRef)
        return summary
      } catch (error) {
        if (SandboxError.requiresInspection(error)) {
          this.state.uncertain = true
          throw error
        }
        if (error instanceof SandboxError && (error.code !== 'CANCELLED' || !signal.aborted)) throw error
        if (error instanceof AtmosphereError || error instanceof ProfileError) throw error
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

  return { Runner }
}

/**
 * Probe the pinned AERONET reader and register one tool. Disposal awaits the current operation.
 * @param ctx - Native DSH services required by the adapter.
 * @param config Deployment workspace and pinned tile approvals.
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
    description: 'Summarize quality-assured AERONET 500 nm aerosol optical depth measurements for one UTC day. Reports ' +
      'valid and missing counts, mean, range and a receipt.',
    parameters: {
      ...profileFields,
      input: { type: 'string', required: true, description: 'Approved original AERONET V3 Level 2.0 all-points CSV under assets' },
      day: { type: 'string', required: true, description: 'Requested observation day in UTC as YYYY-MM-DD' },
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
        const request = requestSpec.safeParse(parameters)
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
