/** Bracket snow retreat from approved daily IMS classifications. */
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

export const name = 'gis-rs-app-cryosphere'
export const inject = ['tools', 'sessions', 'sandboxPolicy']
const tool = 'cryosphere.ims.snow_retreat'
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
  BACKEND_UNAVAILABLE: 'Provide the pinned GDAL, PROJ and CPython runtime.',
  BACKEND_FAILED: 'The isolated IMS worker failed.',
  PATH_DENIED: 'Use an approved IMS declaration and a writable Session runs directory.',
  INVALID_REQUEST: 'Supply the declaration, zero-based grid row and column, and a clear-day count from 2 to 7.',
  DECLARATION_INVALID: 'Bind each IMS day, the 4 km GIS grid, its approved file and digest inside the declared window.',
  INPUT_CHANGED: 'Restore the approved input revisions.',
  INPUT_FORMAT: 'Use the gzip-compressed single-band USNIC IMS GeoTIFF.',
  GRID_MISMATCH: 'Use the original 6144 by 6144 IMS GIS grid, geotransform and projection.',
  DATE_MISMATCH: 'Match the approved product date to the IMS GeoTIFF document identity.',
  RASTER_ENCODING: 'Use unscaled byte IMS classes and the documented outside-coverage code.',
  CLASS_INVALID: 'Use the published IMS surface classes from 0 to 4 at the selected cell.',
  BUDGET_EXCEEDED: 'Use a smaller approved daily input.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The IMS observation or retreat output failed local readback.',
  BUSY: 'Wait for the active operation to finish.',
  TIMEOUT: 'The operation deadline expired before publication.',
  CANCELLED: 'The operation stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const

class CryosphereError extends Error {
  constructor(readonly code: keyof typeof errors, detail?: string) {
    super(code + ': ' + errors[code] + (detail ? ' ' + detail : ''))
  }
}
const fail = (code: keyof typeof errors): never => { throw new CryosphereError(code) }

const safeJson = /^assets\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.json$/u
const safeTiff = /^assets\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.tif\.gz$/u
const safeRun = /^runs\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u
const day = z.iso.date().refine(value => value >= '1997-02-04')
const dayMs = 86_400_000
const dayCount = (first: string, last: string) => (Date.parse(last) - Date.parse(first)) / dayMs + 1
const hash = z.string().regex(digest)
const tiffSpec = z.strictObject({ path: z.string().regex(safeTiff), sha256: hash })
const distinctPaths = (items: { path: string }[]) => new Set(items.map(item => item.path)).size === items.length
const approvedSpec = z.strictObject({
  declaration: z.strictObject({ path: z.string().regex(safeJson), sha256: hash }),
  rasters: z.array(tiffSpec).min(1).max(builtin.limits.maxDays).refine(distinctPaths),
})
const configSpec = z.strictObject({
  assetRegistryRoot: z.string().refine(canonicalRegistry).optional(),
  workspaceRoot: z.string().refine(canonical), inputs: z.array(approvedSpec).min(1).max(32),
}).refine(config => distinctPaths(config.inputs.map(entry => entry.declaration)))

/** Each approval binds a declaration and ordered original GeoTIFFs to exact paths and digests. */
export type Config = Omit<z.infer<typeof configSpec>, 'assetRegistryRoot'> & {
  /** Registry directory for installed dataset profiles. Omit for the builtin profile. */
  assetRegistryRoot?: string
}
const fileConfig = schema.object({ path: schema.string().required(), sha256: schema.string().required() }).required()
export const Config: schema<Config> = schema.object({
  assetRegistryRoot: schema.string(),
  workspaceRoot: schema.string().required(),
  inputs: schema.array(schema.object({ declaration: fileConfig, rasters: schema.array(fileConfig).required() })).required(),
})
const label = z.string().min(1).max(240).refine(value => value === value.trim() && !/\p{Cc}/u.test(value))
const declaredRaster = tiffSpec.extend({ date: day, source: z.url().max(400) })

const workerErrors = ['BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'INPUT_FORMAT', 'GRID_MISMATCH', 'DATE_MISMATCH',
  'RASTER_ENCODING', 'CLASS_INVALID', 'BUDGET_EXCEEDED', 'OUTPUT_QC_FAILED'] as const
const classes = ['OUTSIDE_COVERAGE', 'OPEN_WATER', 'SNOW_FREE_LAND', 'SEA_OR_LAKE_ICE', 'SNOW_COVERED_LAND', 'MISSING_DAY'] as const
const observation = z.strictObject({
  date: day, rawCode: z.number().int().min(0).max(4).nullable(), class: z.enum(classes),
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

  const requestSpec = z.strictObject({
    input: z.string().regex(safeJson),
    row: z.number().int().min(0).max(profile.grid.height - 1),
    column: z.number().int().min(0).max(profile.grid.width - 1),
    minClearDays: z.number().int().min(2).max(7), output: z.string().regex(safeRun),
  })

  type Request = z.infer<typeof requestSpec>

  const declarationSpec = z.strictObject({
    schema_id: z.literal('gis-harness/ims-snow-retreat-input@1.0'), dataset: z.literal('G02156'),
    productVersion: z.literal('1.3'), gridId: z.literal(profile.grid.id),
    sourceKind: z.enum(['NOAA_NSIDC_IMS', 'CONTROL']), dateBasis: z.literal('IMS_PRODUCT_DATE'),
    windowStart: day, windowEnd: day, license: z.enum(['US_PUBLIC_DOMAIN', 'CC0-1.0']), attribution: label,
    rasters: z.array(declaredRaster).min(1).max(limits.maxDays).refine(distinctPaths),
  }).refine((value) => {
    const { windowStart, windowEnd, sourceKind, license, rasters } = value
    const days = dayCount(windowStart, windowEnd)
    if (days < 1 || days > limits.maxDays || license !== (sourceKind === 'NOAA_NSIDC_IMS' ? 'US_PUBLIC_DOMAIN' : 'CC0-1.0')) return false
    return rasters.every((item, index) => {
      if (item.date < windowStart || item.date > windowEnd
        || (index > 0 && item.date <= (rasters[index - 1] ?? fail('OUTPUT_QC_FAILED')).date)) return false
      if (sourceKind === 'CONTROL') return item.source.startsWith('urn:gis-harness:ims-control:')
      const year = item.date.slice(0, 4)
      const ordinal = String(dayCount(year + '-01-01', item.date)).padStart(3, '0')
      const filename = 'ims' + year + ordinal + '_4km_GIS_v1.3.tif.gz'
      return item.path.endsWith('/' + filename)
        && item.source === 'https://noaadata.apps.nsidc.org/NOAA/G02156/GIS/4km/' + year + '/' + filename
    })
  })

  const workerReply = z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('ready'), build: z.literal('GDAL 3.11.5 / PROJ 9.6.2 / CPython 3.14.5') }),
    z.strictObject({ status: z.literal('error'), code: z.enum(workerErrors) }),
    z.strictObject({ status: z.literal('ok'), bytes: z.number().int().positive().max(limits.maxProductBytes), sha256: hash }),
  ])

  const count = z.number().int().min(0).max(limits.maxDays)

  const retreatSpec = z.strictObject({
    status: z.enum(['BRACKETED', 'GAP_BOUNDED', 'LEFT_CENSORED', 'UNCONFIRMED', 'UNAVAILABLE']),
    afterSnowDate: day.nullable(), firstClearDate: day.nullable(), confirmedOnDate: day.nullable(), laterSnowDays: count.nullable(),
  })

  const productSpec = z.strictObject({
    observations: z.array(observation).min(1).max(limits.maxDays), counts: z.record(z.enum(classes), count), retreat: retreatSpec,
  })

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
      const stage = await mkdtemp(join(tmpdir(), 'gis-rs-app-cryosphere-'))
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
      await rm(path, { recursive: true, force: true }).catch(() => { this.ctx.logger.warn('Could not clear private IMS snow staging') })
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
        const { dataset, productVersion, gridId, dateBasis, windowStart, windowEnd, rasters } = declaration
        if (rasters.length !== approvedInput.rasters.length) return fail('DECLARATION_INVALID')
        const sources = [{ ...declarationInput, role: 'declaration' }]
        for (const [index, item] of rasters.entries()) {
          const approved = (approvedInput.rasters[index] ?? fail('OUTPUT_QC_FAILED'))
          if (item.path !== approved.path || item.sha256 !== approved.sha256) return fail('DECLARATION_INVALID')
          const source = await snapshot(root, approved, limits.maxInputBytes, join(inputDir, 'day-' + String(index) + '.tif.gz'), signal)
          sources.push({ ...source, role: item.date })
        }
        const { row, column, minClearDays } = request
        const days = rasters.map(item => item.date)
        await writeFile(join(inputDir, 'request.json'), jsonBytes({ row, column, minClearDays, windowStart, windowEnd, days }),
          { flag: 'wx', mode: 0o400, signal })
        const result = await this.worker(stage, signal)
        if (result.status !== 'ok') return fail('OUTPUT_QC_FAILED')
        const { bytes, payload } = await this.product(join(stage, 'output'), result, windowStart, windowEnd, days, minClearDays, signal)
        const { width, height, affine, crsWkt, crsWktSha256 } = profile.grid
        const center = {
          eastingM: affine[0] + (column + 0.5) * affine[1],
          northingM: affine[3] + (row + 0.5) * affine[5],
        }
        const summary = {
          schema_id: 'gis-harness/ims-snow-retreat-result@1.0', status: 'SUCCEEDED', recipe_id: recipe,
          call_id: String(exec.callId), session_id: String(session.id), dataset, productVersion, dateBasis,
          grid: { id: gridId, width, height, affine, crsWktSha256, axisOrder: 'EASTING_NORTHING' },
          cell: { row, column, center }, scope: 'PUBLISHED_IMS_GRID_CELL',
          windowStart, windowEnd, minClearDays, counts: payload.counts, retreat: payload.retreat,
          bracketConvention: 'AFTER_EXCLUSIVE_FIRST_CLEAR_INCLUSIVE',
          observationsRef: request.output + '/snow-observations.json', receiptRef: request.output + '/receipt.json',
          scienceStatus: 'UNVERIFIED',
        } as const
        const products = { 'snow-observations.json': bytes, 'summary.json': jsonBytes(summary) }
        const receipt = jsonBytes({
          ...summary, schema_id: 'gis-harness/ims-snow-retreat-receipt@1.0', plugin: name, plugin_version: '0.1.0', tool,
          ...(this.selection.evidence && { datasetProfile: this.selection.evidence }),
          parameters: request, declaration, crsWkt,
          inputs: sources.map(({ ref, sha256, bytes, role }) => ({ ref, sha256, bytes, role })),
          backend: { ...backend, variant: profile.variant, projDatabaseSha256: profile.projDatabaseSha256 },
          execution: { state: 'completed', exitCode: 0, started_at: started, verified_at: new Date().toISOString(),
            task_id: process.env.GIS_TASK_ID ?? null, run_id: process.env.GIS_TASK_RUN_ID ?? null,
            attempt_id: process.env.GIS_TASK_ATTEMPT_ID ?? null, limits, threads: 1 },
          qc: { structural: 'PASS', observationsReadback: 'PASS', confirmationRule: 'PASS', science: 'UNVERIFIED' },
          outputs: Object.fromEntries(Object.entries(products).map(([file, bytes]) => [file, { sha256: sha(bytes), bytes: bytes.length }])),
        })

        await this.publish(parent, approvedOutput, output, { ...products, 'receipt.json': receipt }, signal, async () => {
          authorize()
          for (const source of sources) {
            const current = await stat(source.path)
            if (!current || !sameInput(current, source.entry) || await real(source.path) !== source.path) fail('INPUT_CHANGED')
          }
        })
        if (signal.aborted) throw new CryosphereError('OUTPUT_COMMITTED', summary.receiptRef)
        return summary
      } catch (error) {
        if (SandboxError.requiresInspection(error)) {
          this.state.uncertain = true
          throw error
        }
        if (error instanceof SandboxError && (error.code !== 'CANCELLED' || !signal.aborted)) throw error
        if (error instanceof CryosphereError || error instanceof ProfileError) throw error
        if (signal.aborted) {
          const timedOut = timeout.aborted && !exec.signal.aborted && !this.state.lifetime.signal.aborted
          return fail(timedOut ? 'TIMEOUT' : 'CANCELLED')
        }
        return fail('OUTPUT_QC_FAILED')
      } finally {
        if (!this.state.uncertain) await this.remove(stage)
      }
    }

    private expectedRetreat(rows: z.infer<typeof observation>[], minimum: number): z.infer<typeof retreatSpec> {
      const start = rows.findIndex((_row, index) => {
        const run = rows.slice(index, index + minimum)
        return run.length === minimum && run.every(item => item.class === 'SNOW_FREE_LAND')
      })
      if (start < 0) {
        const available = rows.some(item => item.class === 'SNOW_COVERED_LAND' || item.class === 'SNOW_FREE_LAND')
        return { status: available ? 'UNCONFIRMED' : 'UNAVAILABLE', afterSnowDate: null,
          firstClearDate: null, confirmedOnDate: null, laterSnowDays: null }
      }
      const previous = rows.slice(0, start).findLastIndex(item => item.class === 'SNOW_COVERED_LAND')
      return {
        status: previous < 0 ? 'LEFT_CENSORED' : previous === start - 1 ? 'BRACKETED' : 'GAP_BOUNDED',
        afterSnowDate: rows[previous]?.date ?? null, firstClearDate: (rows[start] ?? fail('OUTPUT_QC_FAILED')).date,
        confirmedOnDate: (rows[start + minimum - 1] ?? fail('OUTPUT_QC_FAILED')).date,
        laterSnowDays: rows.slice(start + minimum).filter(item => item.class === 'SNOW_COVERED_LAND').length,
      }
    }

    private async product(directory: string, identity: { bytes: number; sha256: string }, windowStart: string, windowEnd: string,
      days: string[], minimum: number, signal: AbortSignal) {
      const files = await readdir(directory)
      if (files.length !== 1 || files[0] !== 'snow-observations.json') return fail('OUTPUT_QC_FAILED')
      const path = join(directory, files[0])
      const entry = await stat(path)
      if (!entry?.isFile() || entry.nlink !== 1n || Number(entry.size) !== identity.bytes) return fail('OUTPUT_QC_FAILED')
      const bytes = await readFile(path, { signal })
      if (bytes.length !== identity.bytes || sha(bytes) !== identity.sha256) return fail('OUTPUT_QC_FAILED')
      const parsed = productSpec.safeParse(JSON.parse(bytes.toString('utf8')))
      if (!parsed.success) return fail('OUTPUT_QC_FAILED')
      const payload = parsed.data
      const expectedDates = new Set(days)
      const counts = { OUTSIDE_COVERAGE: 0, OPEN_WATER: 0, SNOW_FREE_LAND: 0, SEA_OR_LAKE_ICE: 0, SNOW_COVERED_LAND: 0, MISSING_DAY: 0 }
      if (payload.observations.length !== dayCount(windowStart, windowEnd)) return fail('OUTPUT_QC_FAILED')
      for (const [index, item] of payload.observations.entries()) {
        const date = new Date(Date.parse(windowStart) + index * dayMs).toISOString().slice(0, 10)
        if (item.date !== date || expectedDates.has(date) !== (item.rawCode !== null)
          || item.class !== (item.rawCode === null ? 'MISSING_DAY' : classes[item.rawCode])) return fail('OUTPUT_QC_FAILED')
        counts[item.class] += 1
      }
      const expected = this.expectedRetreat(payload.observations, minimum)
      if (classes.some(label => payload.counts[label] !== counts[label])
        || (Object.keys(expected) as (keyof typeof expected)[]).some(key => payload.retreat[key] !== expected[key])) {
        return fail('OUTPUT_QC_FAILED')
      }
      return { bytes, payload }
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
    description: 'Bracket the first confirmed snow-cover retreat at one cell on an approved USNIC IMS 4 km daily ' +
      'series. Reports dates, classified days and a receipt.',
    parameters: {
      ...profileFields,
      input: { type: 'string', required: true, description: 'Approved IMS daily GeoTIFF declaration JSON under assets' },
      row: { type: 'integer', required: true, description: 'Zero-based IMS GIS grid row counted from the top' },
      column: { type: 'integer', required: true, description: 'Zero-based IMS GIS grid column counted from the left' },
      minClearDays: { type: 'integer', required: true, description: 'Consecutive snow-free land product days required, from 2 to 7' },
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
