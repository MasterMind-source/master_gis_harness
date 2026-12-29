/** Bracket corn planting and emergence from approved USDA NASS reports. */
import { SandboxError, pinnedPath, runStaged, publishArtifacts } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'
import schema from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-sandbox-policy'

import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import builtin from './backend-profile.json' with { type: 'json' }
import { canonicalRegistry, checkProfileReply, ProfileError, profileFields, selectProfile, type SelectedProfile } from './profiles.ts'

export const name = 'gis-rs-app-agriculture'
export const inject = ['tools', 'sessions', 'sandboxPolicy']
const tool = 'agriculture.nass.corn_calendar'
const app = dirname(fileURLToPath(import.meta.url))
const digest = /^[a-f0-9]{64}$/u
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const jsonBytes = (value: object) => Buffer.from(JSON.stringify(value, null, 2) + '\n')
const canonical = (path: string) => isAbsolute(path) && path === resolve(path) && path !== '/'
const real = (path: string) => realpath(path).catch(() => undefined)
const sameIdentity = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameInput = (a: BigIntStats, b: BigIntStats) => sameIdentity(a, b)
  && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

const errors = {
  BACKEND_UNAVAILABLE: 'Provide the pinned local CPython runtime.',
  BACKEND_FAILED: 'The isolated Crop Progress worker failed.',
  PATH_DENIED: 'Use an approved Crop Progress declaration and a writable Session runs directory.',
  INVALID_REQUEST: 'Use an approved declaration, supported US state and whole-percent cutoff from 1 to 100.',
  DECLARATION_INVALID: 'Use a versioned declaration binding each ordered release to the approved file and hash.',
  INPUT_CHANGED: 'Restore the approved input revisions.',
  REPORT_FORMAT: 'Use the supported national Crop Progress text layout with both corn tables.',
  STATE_ROW_INVALID: 'Provide exactly one complete row for the selected state in each table.',
  PERCENT_INVALID: 'Use published percentages, documented zero or documented unavailable values.',
  RELEASE_MISMATCH: 'Match the declaration date to the date printed in the source release.',
  REPORT_PERIOD: 'Use distinct, ordered Sunday observations from the declared season.',
  REVISION_CONFLICT: 'Reconcile a mismatch between adjacent releases before calculating a milestone.',
  PROGRESS_REGRESSION: 'Review a decrease in the cumulative reported stage percentages.',
  STAGE_INCONSISTENT: 'Review a report with emergence exceeding planting.',
  BUDGET_EXCEEDED: 'Use a smaller approved data series.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The crop progress observations or milestones failed local readback.',
  BUSY: 'Wait for the active operation to finish.',
  TIMEOUT: 'The operation deadline expired before publication.',
  CANCELLED: 'The operation stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
class CropProgressError extends Error {
  constructor(readonly code: keyof typeof errors, detail?: string) {
    super(code + ': ' + errors[code] + (detail ? ' ' + detail : ''))
  }
}
const fail = (code: keyof typeof errors): never => { throw new CropProgressError(code) }

const safeReport = /^assets\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.txt$/u
const safeDeclaration = /^assets\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.json$/u
const safeRun = /^runs\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u
const hash = z.string().regex(digest)
const reportSpec = z.strictObject({ path: z.string().regex(safeReport), sha256: hash })
const distinctPaths = (input: { path: string }[]) => input.length === new Set(input.map(item => item.path)).size
const approvedSpec = z.strictObject({
  declaration: z.strictObject({ path: z.string().regex(safeDeclaration), sha256: hash }),
  reports: z.array(reportSpec).min(2).max(builtin.limits.maxReports).refine(distinctPaths),
})
const configSpec = z.strictObject({
  assetRegistryRoot: z.string().refine(canonicalRegistry).optional(),
  workspaceRoot: z.string().refine(canonical), inputs: z.array(approvedSpec).min(1).max(32),
}).refine(config => distinctPaths(config.inputs.map(entry => entry.declaration)))

/** Approved declarations and reports are bound to exact paths and digests in one Session workspace. */
export type Config = Omit<z.infer<typeof configSpec>, 'assetRegistryRoot'> & {
  /** Registry directory for installed dataset profiles. Omit for the builtin profile. */
  assetRegistryRoot?: string
}
const fileConfig = schema.object({ path: schema.string().required(), sha256: schema.string().required() }).required()
export const Config: schema<Config> = schema.object({
  assetRegistryRoot: schema.string(),
  workspaceRoot: schema.string().required(),
  inputs: schema.array(schema.object({ declaration: fileConfig, reports: schema.array(fileConfig).required() })).required(),
})
const day = z.iso.date()
const label = z.string().min(1).max(400).refine(value => value === value.trim() && !/\p{Cc}/u.test(value))

const workerErrors = ['BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'REPORT_FORMAT', 'STATE_ROW_INVALID',
  'PERCENT_INVALID', 'RELEASE_MISMATCH', 'REPORT_PERIOD', 'REVISION_CONFLICT', 'PROGRESS_REGRESSION',
  'STAGE_INCONSISTENT', 'BUDGET_EXCEEDED', 'OUTPUT_QC_FAILED'] as const
const percent = z.number().int().min(0).max(100).nullable()
const observationSpec = z.strictObject({
  weekEnding: day, releasedOn: day, plantedPercent: percent, emergedPercent: percent,
  previousPlantedPercent: percent, previousEmergedPercent: percent,
})

async function stat(path: string) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function snapshot(root: string, approved: { path: string; sha256: string }, budget: number, destination: string,
  signal: AbortSignal) {
  signal.throwIfAborted()
  const path = join(root, approved.path)
  const entry = await stat(path)
  if (!entry?.isFile() || entry.nlink !== 1n || await real(path) !== path) return fail('PATH_DENIED')
  if (entry.size < 1n || entry.size > budget) return fail('BUDGET_EXCEEDED')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => fail('PATH_DENIED'))
  try {
    if (await pinnedPath(file, path) !== path || !sameInput(entry, await file.stat({ bigint: true }))) {
      return fail('INPUT_CHANGED')
    }
    const output = await open(destination, 'wx', 0o400)
    try {
      const hash = createHash('sha256')
      const expected = Number(entry.size)
      const buffer = Buffer.alloc(Math.min(1024 * 1024, expected + 1))
      let total = 0
      while (total <= expected) {
        signal.throwIfAborted()
        const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, expected + 1 - total), total)
        if (!bytesRead) break
        if (total + bytesRead > expected) return fail('INPUT_CHANGED')
        hash.update(buffer.subarray(0, bytesRead))
        for (let cursor = 0; cursor < bytesRead;) {
          signal.throwIfAborted()
          const { bytesWritten } = await output.write(buffer, cursor, bytesRead - cursor, total + cursor)
          if (!bytesWritten) return fail('OUTPUT_QC_FAILED')
          cursor += bytesWritten
        }
        total += bytesRead
      }
      if (total !== expected || hash.digest('hex') !== approved.sha256 ||
          !sameInput(entry, await file.stat({ bigint: true }))) return fail('INPUT_CHANGED')
      return { path, entry, ref: approved.path, sha256: approved.sha256, bytes: expected }
    } finally { await output.close() }
  } finally { await file.close() }
}

interface OperationState {
  lifetime: AbortController
  pending?: Promise<unknown>
  uncertain: boolean
}

function createAdapter(profile: SelectedProfile['profile']) {
  const recipe = profile.algorithm

  const limits = profile.limits

  const states = Object.keys(profile.states)

  const requestSpec = z.strictObject({
    input: z.string().regex(safeDeclaration), state: z.enum(states),
    thresholdPercent: z.number().int().min(1).max(100), output: z.string().regex(safeRun),
  })

  type Request = z.infer<typeof requestSpec>

  const reportCount = z.number().int().min(0).max(limits.maxReports)

  const declarationSpec = z.strictObject({
    schema_id: z.literal('gis-harness/nass-corn-progress-input@1.0'), publisher: z.literal('USDA_NASS'),
    product: z.literal('CROP_PROGRESS'), seasonYear: z.number().int().min(2000).max(2100),
    license: z.enum(['US_PUBLIC_DOMAIN', 'CC0-1.0']), attribution: label,
    reports: z.array(reportSpec.extend({
      releasedOn: day, source: z.url().max(400).refine(value => /^(https:\/\/|urn:)/u.test(value)),
    })).min(2).max(limits.maxReports).refine(distinctPaths),
  }).refine(value => value.reports.every((report, index) => index === 0
    || (value.reports[index - 1] ?? fail('OUTPUT_QC_FAILED')).releasedOn < report.releasedOn))

  const milestoneSpec = z.strictObject({
    status: z.enum(['BRACKETED', 'GAP_BOUNDED', 'LEFT_CENSORED', 'RIGHT_CENSORED', 'UNAVAILABLE']),
    afterWeekEnding: day.nullable(), afterPercent: percent, byWeekEnding: day.nullable(), byPercent: percent,
    intervalDays: z.number().int().min(7).max(364).nullable(), observedWeeks: reportCount, unavailableWeeks: reportCount,
  })

  const resultSpec = z.strictObject({
    status: z.literal('ok'), observations: z.array(observationSpec).min(2).max(limits.maxReports),
    milestones: z.strictObject({ planted: milestoneSpec, emerged: milestoneSpec }),
    missingReportWeeks: z.number().int().min(0).max(52), revisionChecks: z.number().int().min(0).max(2 * (limits.maxReports - 1)),
  })

  const workerReply = z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('ready'), build: z.literal('CPython 3.14.5 standard library') }),
    z.strictObject({ status: z.literal('error'), code: z.enum(workerErrors) }),
    resultSpec,
  ])

  class Runner {
    constructor(private readonly ctx: Context, private readonly config: Omit<Config, 'assetRegistryRoot'>,
      private readonly selection: SelectedProfile, private readonly state: OperationState) {}

    private async worker(stage: string, signal: AbortSignal, probe = false) {
      await this.selection.stage(join(stage, 'input'), signal)
      const stdout = await runStaged({ worker: join(app, 'backend.py'), root: join(stage, 'input'),
        output: join(stage, 'output'), args: probe ? ['--probe'] : [], request: this.selection.ticket,
        stdoutBytes: 8192 }, signal)
      let value: unknown
      try { value = JSON.parse(stdout) } catch { return fail('OUTPUT_QC_FAILED') }
      checkProfileReply(value)
      const validated = workerReply.safeParse(value)
      if (!validated.success) return fail('OUTPUT_QC_FAILED')
      if (validated.data.status === 'error') return fail(validated.data.code)
      return validated.data
    }

    private async stage() {
      const stage = await mkdtemp(join(tmpdir(), 'gis-rs-app-agriculture-'))
      try {
        await mkdir(join(stage, 'input'), { mode: 0o700 })
        await mkdir(join(stage, 'output'), { mode: 0o700 })
        return stage
      } catch (error) {
        await this.remove(stage)
        throw error
      }
    }

    private async remove(path: string) {
      await rm(path, { recursive: true, force: true }).catch(() => {
        this.ctx.logger.warn('Could not clear private crop progress staging')
      })
    }

    async preflight() {
      if (await real(this.config.workspaceRoot) !== this.config.workspaceRoot
        || !(await stat(this.config.workspaceRoot))?.isDirectory()) return fail('PATH_DENIED')

      const stage = await this.stage()
      try {
        const reply = await this.worker(stage, AbortSignal.timeout(limits.timeoutMs), true)
        if (reply.status !== 'ready') return fail('BACKEND_UNAVAILABLE')
        return reply
      } finally {
        if (!this.state.uncertain) await this.remove(stage)
      }
    }

    async execute(request: Request, exec: ToolRunContext, backend: { build: string }) {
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
      const approvedInput = this.config.inputs.find(entry => entry.declaration.path === request.input)
      if (!approvedInput) return fail('PATH_DENIED')
      const output = request.output.slice('runs/'.length)
      const parent = join(root, 'runs')
      const approvedOutput = await stat(parent)
      if (!approvedOutput?.isDirectory() || await real(parent) !== parent) return fail('PATH_DENIED')
      if (await stat(join(parent, output))) return fail('OUTPUT_CONFLICT')
      const timeout = AbortSignal.timeout(limits.timeoutMs)
      const signal = AbortSignal.any([exec.signal, this.state.lifetime.signal, timeout])
      const stage = await this.stage()
      try {
        const started = new Date().toISOString()
        const inputDir = join(stage, 'input')
        const declarationPath = join(inputDir, 'source.json')
        const declarationInput = await snapshot(root, approvedInput.declaration, limits.maxDeclarationBytes, declarationPath, signal)
        const declaration = await this.declaration(declarationPath, signal)
        const { reports, seasonYear, product, publisher } = declaration
        if (reports.length !== approvedInput.reports.length) return fail('DECLARATION_INVALID')
        const sources = [{ ...declarationInput, role: 'declaration' }]
        for (const [index, report] of reports.entries()) {
          const approved = (approvedInput.reports[index] ?? fail('OUTPUT_QC_FAILED'))
          if (report.path !== approved.path || report.sha256 !== approved.sha256) return fail('DECLARATION_INVALID')
          const source = await snapshot(root, approved, limits.maxInputBytes, join(inputDir, 'report-' + String(index) + '.txt'), signal)
          sources.push({ ...source, role: 'report-' + String(index) })
        }
        const { state, thresholdPercent } = request
        const releasedOn = reports.map(report => report.releasedOn)
        await writeFile(join(inputDir, 'request.json'), jsonBytes({ state, thresholdPercent, seasonYear, releasedOn }),
          { flag: 'wx', mode: 0o400, signal })
        const result = await this.worker(stage, signal)
        if (result.status !== 'ok') return fail('OUTPUT_QC_FAILED')
        this.validateMilestones(result, releasedOn, thresholdPercent)
        const directory = join(stage, 'output')
        const files = await readdir(directory)
        if (files.length !== 1 || files[0] !== 'observations.csv') return fail('OUTPUT_QC_FAILED')
        const csv = await this.csvBytes(directory, result.observations, signal)
        const { observations, milestones, missingReportWeeks, revisionChecks } = result
        const summary = {
          schema_id: 'gis-harness/nass-corn-calendar-result@1.0', status: 'SUCCEEDED', recipe_id: recipe,
          call_id: String(exec.callId), session_id: String(session.id), publisher, product, crop: 'CORN',
          seasonYear, state, region: 'US-' + state, thresholdPercent, comparison: 'GREATER_THAN_OR_EQUAL',
          scope: 'STATE_WEEKLY_REPORTED_PROGRESS', intervalConvention: 'AFTER_EXCLUSIVE_BY_INCLUSIVE',
          observationSource: 'CURRENT_WEEK_AS_PUBLISHED', reportCount: observations.length,
          firstWeekEnding: (observations[0] ?? fail('OUTPUT_QC_FAILED')).weekEnding,
          lastWeekEnding: (observations.at(-1) ?? fail('OUTPUT_QC_FAILED')).weekEnding,
          missingReportWeeks, revisionChecks, milestones,
          observationsRef: request.output + '/observations.csv', receiptRef: request.output + '/receipt.json',
          scienceStatus: 'UNVERIFIED',
        } as const
        const products = { 'observations.csv': csv, 'summary.json': jsonBytes(summary) }
        const receipt = jsonBytes({
          ...summary, schema_id: 'gis-harness/nass-corn-calendar-receipt@1.0', plugin: name, plugin_version: '0.1.0', tool,
          ...(this.selection.evidence && { datasetProfile: this.selection.evidence }),
          parameters: request, declaration, observations,
          inputs: sources.map(({ ref, sha256, bytes, role }) => ({ ref, sha256, bytes, role })),
          backend: { ...backend, variant: profile.variant },
          execution: { state: 'completed', exitCode: 0, started_at: started, verified_at: new Date().toISOString(),
            task_id: process.env.GIS_TASK_ID ?? null, run_id: process.env.GIS_TASK_RUN_ID ?? null,
            attempt_id: process.env.GIS_TASK_ATTEMPT_ID ?? null, limits, threads: 1 },
          qc: { structural: 'PASS', csvReadback: 'PASS', milestoneBounds: 'PASS', science: 'UNVERIFIED' },
          outputs: Object.fromEntries(Object.entries(products).map(([file, bytes]) => [file, { sha256: sha(bytes), bytes: bytes.length }])),
        })

        await this.publish(parent, approvedOutput, output, { ...products, 'receipt.json': receipt }, signal, async () => {
          authorize()
          for (const source of sources) {
            const current = await stat(source.path)
            if (!current || !sameInput(current, source.entry) || await real(source.path) !== source.path) fail('INPUT_CHANGED')
          }
        })
        if (signal.aborted) throw new CropProgressError('OUTPUT_COMMITTED', summary.receiptRef)
        return summary
      } catch (error) {
        if (SandboxError.requiresInspection(error)) {
          this.state.uncertain = true
          throw error
        }
        if (error instanceof SandboxError && (error.code !== 'CANCELLED' || !signal.aborted)) throw error
        if (error instanceof CropProgressError || error instanceof ProfileError) throw error
        if (signal.aborted) {
          const timedOut = timeout.aborted && !exec.signal.aborted && !this.state.lifetime.signal.aborted
          return fail(timedOut ? 'TIMEOUT' : 'CANCELLED')
        }
        return fail('OUTPUT_QC_FAILED')
      } finally {
        if (!this.state.uncertain) await this.remove(stage)
      }
    }

    private validateMilestones(result: z.infer<typeof resultSpec>, releasedOn: string[], threshold: number) {
      const { observations, milestones } = result
      const firstWeek = (observations[0] ?? fail('OUTPUT_QC_FAILED')).weekEnding
      const lastWeek = (observations.at(-1) ?? fail('OUTPUT_QC_FAILED')).weekEnding
      const days = (earlier: string, later: string) => (Date.parse(later) - Date.parse(earlier)) / 86_400_000
      if (observations.length !== releasedOn.length || observations.some((row, index) => row.releasedOn !== releasedOn[index]
        || new Date(row.weekEnding).getUTCDay() !== 0
        || days(row.weekEnding, row.releasedOn) < 1 || days(row.weekEnding, row.releasedOn) > 3
        || (index > 0 && row.weekEnding <= (observations[index - 1] ?? fail('OUTPUT_QC_FAILED')).weekEnding))
        || result.missingReportWeeks !== days(firstWeek, lastWeek) / 7 + 1 - releasedOn.length) {
        return fail('OUTPUT_QC_FAILED')
      }
      for (const stage of ['planted', 'emerged'] as const) {
        const report = milestones[stage]
        const column = (stage + 'Percent') as 'plantedPercent' | 'emergedPercent'
        const observed = observations.filter(row => row[column] !== null)
        const crossing = observed.findIndex(row => (row[column] ?? fail('OUTPUT_QC_FAILED')) >= threshold)
        const first = crossing < 0 ? undefined : observed[crossing]
        const last = crossing < 0 ? observed.at(-1) : observed[crossing - 1]
        const interval = first && last ? days(last.weekEnding, first.weekEnding) : null
        const status = !observed.length ? 'UNAVAILABLE' : crossing < 0 ? 'RIGHT_CENSORED' : crossing === 0
          ? 'LEFT_CENSORED' : interval === 7 ? 'BRACKETED' : 'GAP_BOUNDED'
        if (report.status !== status || report.observedWeeks !== observed.length
          || report.unavailableWeeks !== observations.length - observed.length || report.intervalDays !== interval
          || report.afterWeekEnding !== (last?.weekEnding ?? null) || report.afterPercent !== (last?.[column] ?? null)
          || report.byWeekEnding !== (first?.weekEnding ?? null) || report.byPercent !== (first?.[column] ?? null)) {
          return fail('OUTPUT_QC_FAILED')
        }
      }
    }

    private async csvBytes(directory: string, observations: z.infer<typeof observationSpec>[], signal: AbortSignal) {
      const path = join(directory, 'observations.csv')
      const entry = await stat(path)
      if (!entry?.isFile() || entry.nlink !== 1n || entry.size > limits.maxTableBytes) return fail('OUTPUT_QC_FAILED')
      const bytes = await readFile(path, { signal })
      const columns = [
        'weekEnding', 'releasedOn', 'plantedPercent', 'emergedPercent', 'previousPlantedPercent', 'previousEmergedPercent',
      ] as const
      const expected = [columns.join(','), ...observations.map(row => columns.map(column => row[column] ?? '').join(','))].join('\n') + '\n'
      if (bytes.length !== Number(entry.size) || !bytes.equals(Buffer.from(expected))) return fail('OUTPUT_QC_FAILED')
      return bytes
    }

    private async declaration(path: string, signal: AbortSignal) {
      const text = await readFile(path, { encoding: 'utf8', signal })
      let value: unknown
      try { value = JSON.parse(text) } catch { return fail('DECLARATION_INVALID') }
      const parsed = declarationSpec.safeParse(value)
      if (!parsed.success) return fail('DECLARATION_INVALID')
      return parsed.data
    }

    private async publish(parent: string, approved: BigIntStats, output: string,
      products: Record<string, Buffer>, signal: AbortSignal, verify: () => Promise<void>) {
      await publishArtifacts(parent, output, products, signal, verify, approved)
    }
  }

  return { requestSpec, Runner }
}

/**
 * Probe the pinned local backend before registration. Disposal awaits pending worker exit.
 * @param ctx - Native DSH services required by the adapter.
 * @param config Deployment workspace and file approvals.
 * @returns A promise that resolves after registration or rejects invalid deployment or backend readiness.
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
    description: 'Bracket observed USDA NASS corn planting and emergence thresholds from authorized weekly releases. ' +
      'Returns dates, published percentages and receipt references.',
    parameters: {
      ...profileFields,
      input: { type: 'string', required: true, description: 'Approved USDA NASS corn progress declaration JSON under assets' },
      state: {
        type: 'string', required: true, description: 'Two-letter US state from the national corn tables',
        ...(approvedConfig.assetRegistryRoot === undefined && { enum: Object.keys(defaults.profile.states) }),
      },
      thresholdPercent: { type: 'integer', required: true, description: 'Inclusive whole-percent cutoff from 1 to 100 for both stages' },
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
