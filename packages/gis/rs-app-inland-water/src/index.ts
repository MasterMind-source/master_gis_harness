/** Estimate point chlorophyll-a from approved inland water reflectance. */
import { SandboxError, pinnedPath, runStaged, publishArtifacts } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'
import schema from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-sandbox-policy'

import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { canonicalRegistry, checkProfileReply, ProfileError, profileFields, selectProfile, type SelectedProfile } from './profiles.ts'

export const name = 'gis-rs-app-inland-water'
export const inject = ['tools', 'sessions', 'sandboxPolicy']
const tool = 'inland_water.chlorophyll.two_band'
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
  BACKEND_FAILED: 'The isolated chlorophyll worker failed.',
  PATH_DENIED: 'Use an approved inland water declaration and a writable Session runs directory.',
  INVALID_REQUEST: 'Supply an approved declaration and a new Session runs directory.',
  DECLARATION_INVALID: 'Bind approved point Rrs at 665 and 709 nm and its quality fields to the source CSV.',
  INPUT_CHANGED: 'Restore the approved input revisions.',
  CSV_FORMAT: 'Provide the specified point reflectance CSV header and complete rows.',
  SAMPLE_ID_INVALID: 'Use unique sample IDs with up to 64 supported ASCII characters.',
  RRS_VALUE_INVALID: 'Use blank for missing reflectance or a bounded finite numeric value in sr-1.',
  QC_VALUE_INVALID: 'Supply suspect and flagged as 0, 1 or blank for unknown.',
  BUDGET_EXCEEDED: 'Use a smaller approved sample set.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The chlorophyll output or summary failed local readback.',
  BUSY: 'Wait for the active operation to finish.',
  TIMEOUT: 'The operation deadline expired before publication.',
  CANCELLED: 'The operation stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const

class InlandWaterError extends Error {
  constructor(readonly code: keyof typeof errors, detail?: string) {
    super(code + ': ' + errors[code] + (detail ? ' ' + detail : ''))
  }
}
const fail = (code: keyof typeof errors): never => { throw new InlandWaterError(code) }

const safeCsv = /^assets\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.csv$/u
const safeDeclaration = /^assets\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.json$/u
const safeRun = /^runs\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u
const requestSpec = z.strictObject({ input: z.string().regex(safeDeclaration), output: z.string().regex(safeRun) })
type Request = z.infer<typeof requestSpec>
const hash = z.string().regex(digest)
const csvSpec = z.strictObject({ path: z.string().regex(safeCsv), sha256: hash })
const approvedSpec = z.strictObject({
  declaration: z.strictObject({ path: z.string().regex(safeDeclaration), sha256: hash }),
  data: csvSpec,
})
const configSpec = z.strictObject({
  assetRegistryRoot: z.string().refine(canonicalRegistry).optional(),
  workspaceRoot: z.string().refine(canonical), inputs: z.array(approvedSpec).min(1).max(32),
}).refine(config => new Set(config.inputs.map(entry => entry.declaration.path)).size === config.inputs.length)

/** Each approval binds a point spectral declaration and CSV to an exact workspace path and digest. */
export type Config = Omit<z.infer<typeof configSpec>, 'assetRegistryRoot'> & {
  /** Registry directory for installed dataset profiles. Omit for the builtin profile. */
  assetRegistryRoot?: string
}
const fileConfig = schema.object({ path: schema.string().required(), sha256: schema.string().required() }).required()
export const Config: schema<Config> = schema.object({
  assetRegistryRoot: schema.string(),
  workspaceRoot: schema.string().required(),
  inputs: schema.array(schema.object({ declaration: fileConfig, data: fileConfig })).required(),
})
const label = z.string().min(1).max(400).refine(value => value === value.trim() && !/\p{Cc}/u.test(value))
const workerErrors = ['BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'CSV_FORMAT', 'SAMPLE_ID_INVALID',
  'RRS_VALUE_INVALID', 'QC_VALUE_INVALID', 'BUDGET_EXCEEDED', 'OUTPUT_QC_FAILED'] as const
const rowStatuses = ['ESTIMATED', 'QC_FLAGGED', 'QC_UNKNOWN', 'MISSING_RRS', 'NON_POSITIVE_RRS', 'NEGATIVE_ESTIMATE'] as const
const decimal = /^(?:0|[1-9][0-9]{0,25})\.[0-9]{6}$/u
const sampleId = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u
const scaled = (value: string) => BigInt(value.replace('.', ''))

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
  const [redNm, nirNm] = profile.model.wavelengthNm
  const tableColumns = `sample_id,status,ratio_${nirNm}_to_${redNm},estimated_chla_ug_l`

  const declarationSpec = z.strictObject({
    schema_id: z.literal('gis-harness/inland-water-point-rrs-input@1.0'),
    sourceKind: z.enum(['IN_SITU_HYPERSPECTRAL_POINT', 'CONTROL']), format: z.literal('RRS_POINT_CSV_V1'),
    sampleSet: label, dataset: label, waterBodyType: z.enum(['LAKE', 'RESERVOIR']),
    quantity: z.literal('ABOVE_WATER_RRS'), reflectanceUnit: z.literal('sr-1'),
    wavelengthsNm: z.tuple([z.literal(redNm), z.literal(nirNm)]), qualitySchema: z.literal('BINARY_SUSPECT_FLAGGED'),
    license: z.enum(['CC-BY-4.0', 'CC0-1.0']), attribution: label,
    source: z.url().max(400).refine(value => /^(https:\/\/|urn:)/u.test(value)), originalSha256: hash, data: csvSpec,
  })

  const limits = profile.limits

  const count = z.number().int().min(0).max(limits.maxRows)

  const resultSpec = z.strictObject({
    status: z.literal('ok'), sampleCount: count.min(1), counts: z.record(z.enum(rowStatuses), count),
    minEstimatedChlaUgL: z.string().regex(decimal).nullable(), maxEstimatedChlaUgL: z.string().regex(decimal).nullable(),
    table: z.strictObject({ bytes: z.number().int().positive().max(limits.maxTableBytes), sha256: hash }),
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
      const stage = await mkdtemp(join(tmpdir(), 'gis-rs-app-inland-water-'))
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
      await rm(path, { recursive: true, force: true }).catch(() => { this.ctx.logger.warn('Could not clear private inland water staging') })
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
        const { data, sampleSet, dataset, waterBodyType, quantity, reflectanceUnit, wavelengthsNm, qualitySchema } = declaration
        if (data.path !== approvedInput.data.path || data.sha256 !== approvedInput.data.sha256) return fail('DECLARATION_INVALID')
        const csvInput = await snapshot(root, approvedInput.data, limits.maxInputBytes, join(inputDir, 'data.csv'), signal)
        const sources = [{ ...declarationInput, role: 'declaration' }, { ...csvInput, role: 'reflectance-csv' }]
        const result = await this.worker(stage, signal)
        if (result.status !== 'ok') return fail('OUTPUT_QC_FAILED')
        const csv = await this.csvBytes(join(stage, 'output'), result, signal)
        const { sampleCount, counts, minEstimatedChlaUgL, maxEstimatedChlaUgL } = result
        const summary = {
          schema_id: 'gis-harness/inland-water-chlorophyll-result@1.0', status: 'SUCCEEDED', recipe_id: recipe,
          call_id: String(exec.callId), session_id: String(session.id), sampleSet, dataset, waterBodyType,
          quantity, reflectanceUnit, wavelengthsNm, qualitySchema, scope: 'POINT_MODEL_ESTIMATE',
          model: profile.model, sampleCount, counts, estimateUnit: 'ug/L', minEstimatedChlaUgL, maxEstimatedChlaUgL,
          observationsRef: request.output + '/chlorophyll.csv', receiptRef: request.output + '/receipt.json',
          scienceStatus: 'UNVERIFIED',
        } as const
        const products = { 'chlorophyll.csv': csv, 'summary.json': jsonBytes(summary) }
        const receipt = jsonBytes({
          ...summary, schema_id: 'gis-harness/inland-water-chlorophyll-receipt@1.0', plugin: name, plugin_version: '0.1.0', tool,
          ...(this.selection.evidence && { datasetProfile: this.selection.evidence }),
          parameters: request, declaration,
          inputs: sources.map(({ ref, sha256, bytes, role }) => ({ ref, sha256, bytes, role })),
          backend: { ...backend, variant: profile.variant },
          execution: { state: 'completed', exitCode: 0, started_at: started, verified_at: new Date().toISOString(),
            task_id: process.env.GIS_TASK_ID ?? null, run_id: process.env.GIS_TASK_RUN_ID ?? null,
            attempt_id: process.env.GIS_TASK_ATTEMPT_ID ?? null, limits, threads: 1 },
          qc: { structural: 'PASS', csvReadback: 'PASS', countsAndRange: 'PASS', science: 'UNVERIFIED' },
          outputs: Object.fromEntries(Object.entries(products).map(([file, bytes]) => [file, { sha256: sha(bytes), bytes: bytes.length }])),
        })

        await this.publish(parent, approvedOutput, output, { ...products, 'receipt.json': receipt }, signal, async () => {
          authorize()
          for (const source of sources) {
            const current = await stat(source.path)
            if (!current || !sameInput(current, source.entry) || await real(source.path) !== source.path) fail('INPUT_CHANGED')
          }
        })
        if (signal.aborted) throw new InlandWaterError('OUTPUT_COMMITTED', summary.receiptRef)
        return summary
      } catch (error) {
        if (SandboxError.requiresInspection(error)) {
          this.state.uncertain = true
          throw error
        }
        if (error instanceof SandboxError && (error.code !== 'CANCELLED' || !signal.aborted)) throw error
        if (error instanceof InlandWaterError || error instanceof ProfileError) throw error
        if (signal.aborted) {
          const timedOut = timeout.aborted && !exec.signal.aborted && !this.state.lifetime.signal.aborted
          return fail(timedOut ? 'TIMEOUT' : 'CANCELLED')
        }
        return fail('OUTPUT_QC_FAILED')
      } finally {
        if (!this.state.uncertain) await this.remove(stage)
      }
    }

    private async csvBytes(directory: string, result: z.infer<typeof resultSpec>, signal: AbortSignal) {
      const files = await readdir(directory)
      if (files.length !== 1 || files[0] !== 'chlorophyll.csv') return fail('OUTPUT_QC_FAILED')
      const path = join(directory, 'chlorophyll.csv')
      const entry = await stat(path)
      if (!entry?.isFile() || entry.nlink !== 1n || Number(entry.size) !== result.table.bytes) return fail('OUTPUT_QC_FAILED')
      const bytes = await readFile(path, { signal })
      if (bytes.length !== result.table.bytes || sha(bytes) !== result.table.sha256) return fail('OUTPUT_QC_FAILED')
      const [header, ...lines] = bytes.toString('utf8').split('\n')
      if (header !== tableColumns || lines.pop() !== '' || lines.length !== result.sampleCount) return fail('OUTPUT_QC_FAILED')
      const counts = { ESTIMATED: 0, QC_FLAGGED: 0, QC_UNKNOWN: 0, MISSING_RRS: 0, NON_POSITIVE_RRS: 0, NEGATIVE_ESTIMATE: 0 }
      const samples = new Set<string>()
      let minimum: string | null = null
      let maximum: string | null = null
      for (const line of lines) {
        signal.throwIfAborted()
        const [id, label, ratio, estimate, extra] = line.split(',')
        const status = rowStatuses.find(value => value === label)
        if (!id || !sampleId.test(id) || samples.has(id) || !status || ratio === undefined
          || estimate === undefined || extra !== undefined) return fail('OUTPUT_QC_FAILED')
        samples.add(id)
        counts[status] += 1
        const hasEstimate = status === 'ESTIMATED'
        const hasRatio = hasEstimate || status === 'NEGATIVE_ESTIMATE'
        if ((hasRatio ? !decimal.test(ratio) : ratio !== '') || (hasEstimate ? !decimal.test(estimate) : estimate !== '')) {
          return fail('OUTPUT_QC_FAILED')
        }
        if (hasEstimate) {
          if (minimum === null || scaled(estimate) < scaled(minimum)) minimum = estimate
          if (maximum === null || scaled(estimate) > scaled(maximum)) maximum = estimate
        }
      }
      if (rowStatuses.some(status => counts[status] !== result.counts[status])
        || minimum !== result.minEstimatedChlaUgL || maximum !== result.maxEstimatedChlaUgL) return fail('OUTPUT_QC_FAILED')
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

  return { Runner }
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
    description: 'Estimate point chlorophyll-a in lake or reservoir spectra using a fixed published Funil two-band fit. ' +
      'Reports quality coverage, an estimate range and receipt references.',
    parameters: {
      ...profileFields,
      input: { type: 'string', required: true, description: 'Approved inland water point reflectance declaration JSON under assets' },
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
