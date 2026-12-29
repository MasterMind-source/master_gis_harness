/** Match one reflectance spectrum to a library on its declared wavelength grid. */
import { publishArtifacts, SandboxError } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'
import schema from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { setImmediate as yieldToHost } from 'node:timers/promises'
import { TextDecoder } from 'node:util'
import { z } from 'zod'
import { profileBandMask } from './profile-spec.ts'
import { builtinSettings, canonicalRegistry, ProfileError, profileFields, profileSelection, selectProfile, verifyProfile } from './profiles.ts'

export const name = 'gis-rs-hyperspectral'
export const inject = ['tools', 'sessions', 'sandboxPolicy']
const tool = 'spectral.match_angle'
const recipe = 'sam_shared_bands_v1'
const limits = { inputBytes: 4 * 1024 * 1024, receiptBytes: 512 * 1024, bands: 512, references: 256, top: 10, timeoutMs: 10000 }
const safeInput = /^assets\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.json$/u
const safeOutput = /^runs\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}\.json$/u
const digest = /^[a-f0-9]{64}$/u
const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/u)
const label = z.string().min(1).max(400).refine(value => value === value.trim() && !/\p{Cc}/u.test(value))
const canonical = (path: string) => isAbsolute(path) && path === resolve(path) && path !== '/'
const real = (path: string) => realpath(path).catch(() => undefined)
const hash = (value: Uint8Array) => createHash('sha256').update(value).digest('hex')
const sameIdentity = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameInput = (a: BigIntStats, b: BigIntStats) => sameIdentity(a, b)
  && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

const errors = {
  BACKEND_UNAVAILABLE: 'Use a Linux DSH host with procfs and a local workspace that supports exclusive renames.',
  INVALID_CONFIG: 'Configure a canonical workspace and unique approved spectrum paths and hashes.',
  PATH_DENIED: 'Use an approved spectrum file and a writable Session runs directory.',
  INVALID_REQUEST: 'Use an approved spectrum JSON, top from 1 to 10 and a new runs/name.json.',
  INPUT_CHANGED: 'Restore the approved spectrum file revision before retrying.',
  INVALID_INPUT: 'Use a versioned reflectance file with increasing wavelengths and band-aligned spectra.',
  INSUFFICIENT_BANDS: 'Provide at least three nonmissing query values on enabled bands.',
  ZERO_QUERY: 'Provide a query with nonzero reflectance on at least one retained band.',
  NO_COMPARABLE_REFERENCE: 'Provide a nonzero reference with values on every retained band.',
  BUDGET_EXCEEDED: 'Keep the spectrum input and receipt within their byte limits.',
  OUTPUT_CONFLICT: 'Choose an unused runs/name.json.',
  OUTPUT_FAILED: 'The spectrum receipt could not be safely written and verified.',
  BUSY: 'Wait for the active match to finish.',
  CANCELLED: 'The spectrum match stopped before publication.',
  TIMEOUT: 'The operation deadline expired before publication.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
  OUTCOME_UNKNOWN: 'Receipt publication could not be verified. Inspect the workspace before retrying.',
} as const
class MatchError extends Error {
  constructor(readonly code: keyof typeof errors, detail?: string) {
    super(code + ': ' + errors[code] + (detail ? ' ' + detail : ''))
  }
}
const fail = (code: keyof typeof errors): never => { throw new MatchError(code) }
const errno = (error: unknown) => (error as NodeJS.ErrnoException).code

const configSpec = z.strictObject({
  assetRegistryRoot: z.string().refine(canonicalRegistry).optional(),
  workspaceRoot: z.string().refine(canonical),
  inputs: z.array(z.strictObject({ path: z.string().regex(safeInput), sha256: z.string().regex(digest) })).min(1).max(32),
}).refine(config => new Set(config.inputs.map(entry => entry.path)).size === config.inputs.length)

/** Approve exact bytes for each spectrum file in a single DSH workspace. */
export type Config = z.infer<typeof configSpec>
export const Config = schema.object({
  assetRegistryRoot: schema.string(),
  workspaceRoot: schema.string().required(),
  inputs: schema.array(schema.object({ path: schema.string().required(), sha256: schema.string().required() })).required(),
})
const requestSpec = z.strictObject({
  ...profileSelection,
  input: z.string().regex(safeInput), top: z.number().int().min(1).max(limits.top), output: z.string().regex(safeOutput),
})
type Request = z.infer<typeof requestSpec>
const reflectance = z.array(z.number().min(0).max(2).nullable()).min(3).max(limits.bands)
const sample = z.strictObject({ id: identifier, label, source: label, values: reflectance })
const inputSpec = z.strictObject({
  schema_id: z.literal('gis-harness/reflectance-library-input@1.0'),
  grid_id: identifier, sensor: label, product: label, license: label,
  wavelength_unit: z.literal('nm'), reflectance_unit: z.literal('1'),
  bands: z.array(z.strictObject({
    center_nm: z.number().min(100).max(25000), fwhm_nm: z.number().positive().max(200), bad: z.boolean(),
  })).min(3).max(limits.bands),
  query: sample, references: z.array(sample).min(1).max(limits.references),
}).refine((value) => {
  const count = value.bands.length
  const samples = [value.query, ...value.references]
  return samples.every(item => item.values.length === count)
    && new Set(samples.map(item => item.id)).size === samples.length
    && value.bands.every((band, index) => index === 0 || band.center_nm > (value.bands[index - 1]?.center_nm ?? Infinity))
})
type Input = z.infer<typeof inputSpec>

async function stat(path: string) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) {
    if (errno(error) === 'ENOENT') return undefined
    throw error
  }
}

async function readApproved(path: string, approved: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const entry = await stat(path)
  if (!entry?.isFile() || entry.nlink !== 1n || await real(path) !== path) return fail('PATH_DENIED')
  if (entry.size < 1n || entry.size > limits.inputBytes) return fail('BUDGET_EXCEEDED')
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => fail('PATH_DENIED'))
  try {
    if (await real('/proc/self/fd/' + String(handle.fd)) !== path || !sameInput(entry, await handle.stat({ bigint: true }))) {
      return fail('INPUT_CHANGED')
    }
    const bytes = Buffer.alloc(Number(entry.size) + 1)
    let length = 0
    while (length < bytes.length) {
      signal.throwIfAborted()
      const read = await handle.read(bytes, length, bytes.length - length, length)
      if (read.bytesRead === 0) break
      length += read.bytesRead
    }
    const payload = bytes.subarray(0, length)
    if (length !== Number(entry.size) || hash(payload) !== approved || !sameInput(entry, await handle.stat({ bigint: true }))) {
      return fail('INPUT_CHANGED')
    }
    let decoded: unknown
    try { decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload)) }
    catch { return fail('INVALID_INPUT') }
    const input = inputSpec.safeParse(decoded)
    if (!input.success) return fail('INVALID_INPUT')
    return { document: input.data, entry, bytes: length }
  } finally {
    await handle.close()
  }
}

function unitVector(values: number[]) {
  const peak = Math.max(...values)
  if (peak === 0) return undefined
  const scaled = values.map(value => value / peak)
  const norm = Math.hypot(...scaled)
  return scaled.map(value => value / norm)
}

function spectralAngle(left: number[], right: number[]) {
  let difference = 0
  let sum = 0
  for (const [index, x] of left.entries()) {
    const y = right[index] ?? fail('INVALID_INPUT')
    difference += (x - y) ** 2
    sum += (x + y) ** 2
  }
  return 2 * Math.atan2(Math.sqrt(difference), Math.sqrt(sum))
}

async function rankSpectra(input: Input, settings: typeof builtinSettings, signal: AbortSignal) {
  const { normalizedDifference } = settings
  const mask = profileBandMask(input.bands, settings)
  if (!mask) return fail('INVALID_INPUT')
  if (normalizedDifference.length !== 0 && (normalizedDifference.length !== 2
    || normalizedDifference[0] === normalizedDifference[1]
    || normalizedDifference.some(band => band > input.bands.length))) return fail('INVALID_INPUT')
  const retained: number[] = []
  let badBands = 0
  let queryMissingBands = 0
  for (const [index, bad] of mask.entries()) {
    if (bad) badBands++
    else if (input.query.values[index] === null) queryMissingBands++
    else retained.push(index)
  }
  if (retained.length < settings.minSharedBands) return fail('INSUFFICIENT_BANDS')
  const unitQuery = unitVector(retained.map(index => input.query.values[index] ?? fail('INVALID_INPUT')))
  if (!unitQuery) return fail('ZERO_QUERY')
  const ranked: { id: string; angleRad: number }[] = []
  const rejected: { id: string; reason: 'MISSING_BANDS' | 'ZERO_NORM' }[] = []
  for (const [index, reference] of input.references.entries()) {
    if (index % 8 === 0) await yieldToHost(undefined, { signal })
    const values = retained.map(channel => reference.values[channel] ?? null)
    if (values.some(value => value === null)) {
      rejected.push({ id: reference.id, reason: 'MISSING_BANDS' })
      continue
    }
    const unitReference = unitVector(values.map(value => value ?? fail('INVALID_INPUT')))
    if (!unitReference) {
      rejected.push({ id: reference.id, reason: 'ZERO_NORM' })
      continue
    }
    ranked.push({ id: reference.id, angleRad: spectralAngle(unitQuery, unitReference) })
  }
  if (!ranked.length) return fail('NO_COMPARABLE_REFERENCE')
  ranked.sort((a, b) => a.angleRad - b.angleRad || (a.id < b.id ? -1 : 1))
  const [positiveBand, negativeBand] = normalizedDifference
  let queryIndex
  if (positiveBand !== undefined && negativeBand !== undefined) {
    const a = positiveBand - 1
    const b = negativeBand - 1
    const left = input.query.values[a]
    const right = input.query.values[b]
    const usable = retained.includes(a) && retained.includes(b) && typeof left === 'number' && typeof right === 'number' && left + right > 0
    queryIndex = { positiveBand, negativeBand, value: usable ? (left - right) / (left + right) : null }
  }
  return { ranked, rejected, retained, badBands, queryMissingBands, queryIndex }
}

class Runner {
  private readonly lifetime = new AbortController()
  private pending?: Promise<unknown>

  constructor(private readonly ctx: Context, private readonly config: Config) {}

  async dispose() {
    this.lifetime.abort()
    await this.pending?.catch(() => undefined)
  }

  async execute(request: Request, exec: ToolRunContext) {
    if (this.pending) return fail('BUSY')
    const call = this.match(request, exec)
    this.pending = call
    try { return await call } finally { delete this.pending }
  }

  private async match(request: Request, exec: ToolRunContext) {
    const root = this.config.workspaceRoot
    const session = exec.agent?.session
    if (!session || exec.agent.id !== session.id || session.header.cwd !== root) return fail('PATH_DENIED')
    const authorize = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== root || policy.mode === 'read-only') fail('PATH_DENIED')
    }
    authorize()
    const approved = this.config.inputs.find(input => input.path === request.input)
    if (!approved) return fail('PATH_DENIED')
    const target = join(root, request.output)
    const parent = dirname(target)
    const parentEntry = await stat(parent)
    if (!parentEntry?.isDirectory() || await real(parent) !== parent) return fail('PATH_DENIED')
    if (await stat(target)) return fail('OUTPUT_CONFLICT')
    const timeout = AbortSignal.timeout(limits.timeoutMs)
    const signal = AbortSignal.any([exec.signal, this.lifetime.signal, timeout])
    const started = new Date().toISOString()
    try {
      const selected = await selectProfile(request, this.config.assetRegistryRoot, signal)
      if (selected.evidence) await verifyProfile(selected, signal)
      const source = join(root, request.input)
      const { document, entry, bytes } = await readApproved(source, approved.sha256, signal)
      const { ranked, rejected, retained, badBands, queryMissingBands, queryIndex } =
        await rankSpectra(document, selected.settings, signal)
      const matches = ranked.slice(0, request.top)
      const summary = {
        schema_id: 'gis-harness/reflectance-angle-result@1.0', status: 'SUCCEEDED', recipe_id: recipe,
        session_id: String(session.id), call_id: String(exec.callId),
        product: document.product, sensor: document.sensor, gridId: document.grid_id, queryId: document.query.id,
        angleUnit: 'rad', reflectanceUnit: '1', wavelengthUnit: 'nm',
        inputBands: document.bands.length, bandsUsed: retained.length, badBands, queryMissingBands,
        references: document.references.length, referencesRejected: rejected.length,
        ...(queryIndex && { normalizedDifference: queryIndex }),
        total: ranked.length, returned: matches.length, truncated: ranked.length > matches.length, matches,
        receiptRef: request.output, scienceStatus: 'UNVERIFIED',
      } as const
      const receipt = Buffer.from(JSON.stringify({
        ...summary, schema_id: 'gis-harness/reflectance-angle-receipt@1.0', plugin: name, pluginVersion: '0.1.0', tool,
        parameters: request, ...selected.evidence, input: { ref: request.input, sha256: approved.sha256, bytes, license: document.license },
        bands: document.bands, retainedBandIndices: retained, ranked, rejected,
        records: [document.query, ...document.references].map(({ id, label, source }) => ({ id, label, source })),
        backend: { name: 'Node.js', version: process.version, variant: 'linux-local' },
        execution: { state: 'completed', exitCode: null, started_at: started, completed_at: new Date().toISOString(),
          task_id: process.env.GIS_TASK_ID ?? null, run_id: process.env.GIS_TASK_RUN_ID ?? null,
          attempt_id: process.env.GIS_TASK_ATTEMPT_ID ?? null, limits },
        qc: { science: 'UNVERIFIED' },
      }, null, 2) + '\n')
      if (receipt.length > limits.receiptBytes) return fail('BUDGET_EXCEEDED')
      await publishArtifacts(parent, request.output.slice('runs/'.length), receipt, signal, async () => {
        authorize()
        const current = await stat(source)
        if (!current || !sameInput(current, entry) || await real(source) !== source) fail('INPUT_CHANGED')
      }, parentEntry)
      if (signal.aborted) throw new MatchError('OUTPUT_COMMITTED', summary.receiptRef)
      return { ...summary, receiptSha256: hash(receipt) }
    } catch (error) {
      if (error instanceof MatchError || error instanceof ProfileError || SandboxError.requiresInspection(error)) throw error
      if (error instanceof SandboxError && error.code === 'OUTPUT_CONFLICT') return fail('OUTPUT_CONFLICT')
      if (error instanceof SandboxError && (error.code !== 'CANCELLED' || !signal.aborted)) throw error
      if (signal.aborted) return fail(timeout.aborted && !exec.signal.aborted && !this.lifetime.signal.aborted ? 'TIMEOUT' : 'CANCELLED')
      return fail('OUTPUT_FAILED')
    }
  }
}

/**
 * Register the bounded spectral-angle matcher in a configured local DSH workspace.
 * @param ctx Native Session, sandbox policy and tool context.
 * @param config Workspace and SHA-256 approvals.
 * @returns A promise that resolves when the tool has registered.
 */
export async function apply(ctx: Context, config: Config) {
  if (process.platform !== 'linux' || !await real('/proc/self/fd')) return fail('BACKEND_UNAVAILABLE')
  const verified = configSpec.safeParse(config)
  if (!verified.success) return fail('INVALID_CONFIG')
  if (await real(verified.data.workspaceRoot) !== verified.data.workspaceRoot
    || !(await stat(verified.data.workspaceRoot))?.isDirectory()) return fail('PATH_DENIED')
  const runner = new Runner(ctx, verified.data)
  const registration = defineTool({
    name: tool,
    description: 'Rank approved reference reflectance spectra by their angle to a query on the declared shared wavelength grid. Returns the top matches and a receipt.',
    parameters: {
      ...profileFields,
      input: { type: 'string', required: true, description: 'Approved reflectance library JSON under assets' },
      top: { type: 'integer', required: true, description: 'Number of leading comparable matches to return (1 to 10)' },
      output: { type: 'string', required: true, description: 'An unused runs/name.json receipt in the Session workspace' },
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
