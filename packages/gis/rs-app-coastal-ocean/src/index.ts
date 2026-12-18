/** Compare acquisition tides from approved NOAA verified water levels. */
import type { Context } from '@deepseek-ai/cordis'
import schema from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import profile from './backend-profile.json' with { type: 'json' }

export const name = 'gis-rs-app-coastal-ocean'
export const inject = ['tools', 'sessions', 'sandboxPolicy', 'subprocess']
const tool = 'coastal_ocean.tide.compare'
const recipe = profile.algorithm
const app = dirname(fileURLToPath(import.meta.url))
const limits = profile.limits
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
  BACKEND_FAILED: 'The isolated coastal tide worker failed.',
  PATH_DENIED: 'Use an approved NOAA declaration and a writable Session runs directory.',
  INVALID_REQUEST: 'Supply two UTC instants, a whole-millimetre difference limit and a new runs directory.',
  DECLARATION_INVALID: 'Bind the approved NOAA water_level JSON, station, MLLW epoch, metric units and UTC.',
  INPUT_CHANGED: 'Restore the approved input revisions.',
  SOURCE_FORMAT: 'Provide a NOAA CO-OPS six-minute water level JSON with metadata and observations.',
  STATION_MISMATCH: 'Use a water level response for the station named in the approved declaration.',
  SERIES_TIME_INVALID: 'Use distinct ascending observations on the UTC six-minute grid.',
  WATER_LEVEL_INVALID: 'Use bounded finite water level values in metres, with blanks for missing values.',
  QUALITY_FORMAT: 'Use NOAA water level quality codes and four binary flags, or blanks for unknown.',
  BUDGET_EXCEEDED: 'Use a smaller approved gauge series.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The tide comparison failed local readback.',
  BUSY: 'Wait for the active operation to finish.',
  TIMEOUT: 'The operation deadline expired before publication.',
  CANCELLED: 'The operation stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const

class CoastalTideError extends Error {
  constructor(readonly code: keyof typeof errors, detail?: string) {
    super(code + ': ' + errors[code] + (detail ? ' ' + detail : ''))
  }
}
const fail = (code: keyof typeof errors): never => { throw new CoastalTideError(code) }

const safeJson = /^assets\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.json$/u
const safeRun = /^runs\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u
const utc = z.iso.datetime().regex(/^(?!0000)[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?Z$/u)
const requestSpec = z.strictObject({
  input: z.string().regex(safeJson), firstUtc: utc, secondUtc: utc,
  maxDeltaMm: z.number().int().min(0).max(100_000), output: z.string().regex(safeRun),
})
type Request = z.infer<typeof requestSpec>
const hash = z.string().regex(digest)
const gaugeSpec = z.strictObject({ path: z.string().regex(safeJson), sha256: hash })
const approvedSpec = z.strictObject({ declaration: gaugeSpec, data: gaugeSpec })
const configSpec = z.strictObject({
  workspaceRoot: z.string().refine(canonical), inputs: z.array(approvedSpec).min(1).max(32),
}).refine(config => new Set(config.inputs.map(entry => entry.declaration.path)).size === config.inputs.length
  && config.inputs.every(entry => entry.declaration.path !== entry.data.path))

/** Each approval binds a gauge declaration and original water-level response to exact paths and digests. */
export type Config = z.infer<typeof configSpec>
const fileConfig = schema.object({ path: schema.string().required(), sha256: schema.string().required() }).required()
export const Config: schema<Config> = schema.object({
  workspaceRoot: schema.string().required(),
  inputs: schema.array(schema.object({ declaration: fileConfig, data: fileConfig })).required(),
})
const label = z.string().min(1).max(120).refine(value => value === value.trim() && !/\p{Cc}/u.test(value))
const stationId = z.string().regex(/^[0-9]{7}$/u)
const declarationSpec = z.strictObject({
  schema_id: z.literal('gis-harness/coops-water-level-input@1.0'),
  sourceKind: z.enum(['NOAA_COOPS_DATA_API', 'CONTROL']), product: z.literal('water_level'),
  stationId, datum: z.literal('MLLW'), datumEpoch: z.string().regex(/^[0-9]{4}-[0-9]{4}$/u),
  intervalMinutes: z.literal(6), timeBasis: z.literal('UTC'), levelUnit: z.literal('m'),
  license: z.enum(['US_PUBLIC_DOMAIN', 'CC0-1.0']), attribution: label,
  source: z.url().max(600), data: gaugeSpec,
}).refine((value) => {
  const [first, last] = value.datumEpoch.split('-').map(Number)
  if ((last ?? fail('OUTPUT_QC_FAILED')) - (first ?? fail('OUTPUT_QC_FAILED')) !== 18) return false
  if (value.sourceKind === 'CONTROL') return value.license === 'CC0-1.0' && value.source.startsWith('urn:gis-harness:coastal-control:')
  const source = URL.parse(value.source)
  if (!source || value.license !== 'US_PUBLIC_DOMAIN' || source.origin !== 'https://api.tidesandcurrents.noaa.gov'
    || source.pathname !== '/api/prod/datagetter' || source.username || source.password || source.hash) return false
  const required = { product: value.product, station: value.stationId, datum: value.datum, units: 'metric', time_zone: 'gmt', format: 'json' }
  return Object.entries(required).every(([key, expected]) => {
    const actual = source.searchParams.getAll(key)
    return actual.length === 1 && actual[0] === expected
  })
})

const workerErrors = ['BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'SOURCE_FORMAT', 'STATION_MISMATCH',
  'SERIES_TIME_INVALID', 'WATER_LEVEL_INVALID', 'QUALITY_FORMAT', 'BUDGET_EXCEEDED', 'OUTPUT_QC_FAILED'] as const
const workerReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), build: z.literal('CPython 3.14.5 standard library') }),
  z.strictObject({ status: z.literal('error'), code: z.enum(workerErrors) }),
  z.strictObject({ status: z.literal('ok'), bytes: z.number().int().positive().max(limits.maxProductBytes), sha256: hash }),
])
const metres = z.string().regex(/^-?(?:0|[1-9][0-9]{0,3})\.[0-9]{6}$/u).refine(value => value !== '-0.000000')
const recordSpec = z.strictObject({
  utc, levelM: metres.nullable(), quality: z.enum(['v', 'p', '']), flags: z.string().regex(/^(?:(?:[01],){3}[01])?$/u),
})
const matchSpec = z.strictObject({
  utc, levelM: metres.nullable(),
  state: z.enum(['EXACT', 'INTERPOLATED', 'OUTSIDE_SERIES', 'GAP', 'QUALITY_REJECTED']),
  before: recordSpec.nullable(), after: recordSpec.nullable(),
})
const productSpec = z.strictObject({
  station: z.strictObject({ id: stationId, name: label, latitude: metres, longitude: metres }),
  observations: z.number().int().min(1).max(limits.maxRows), first: matchSpec, second: matchSpec,
  status: z.enum(['WITHIN_TOLERANCE', 'ABOVE_TOLERANCE', 'UNAVAILABLE']),
  signedDeltaM: metres.nullable(), absoluteDeltaM: metres.nullable(),
})
const intervalMicros = BigInt(profile.intervalMinutes) * 60_000_000n
const microMetres = (value: string) => BigInt(value.replace('.', ''))
const magnitude = (value: bigint) => value < 0n ? -value : value
function utcMicros(value: string) {
  const fraction = value.slice(19, -1).replace('.', '').padEnd(6, '0')
  return BigInt(Date.parse(value.slice(0, 19) + 'Z')) * 1000n + BigInt(fraction)
}
function formatWeighted(value: bigint) {
  const positive = magnitude(value)
  const rest = positive % intervalMicros
  let rounded = positive / intervalMicros
  if (2n * rest > intervalMicros || (2n * rest === intervalMicros && rounded % 2n !== 0n)) rounded += 1n
  const digits = rounded.toString().padStart(7, '0')
  return (value < 0n && rounded !== 0n ? '-' : '') + digits.slice(0, -6) + '.' + digits.slice(-6)
}
const eligible = (value: z.infer<typeof recordSpec>) => value.levelM !== null && value.quality === 'v' && value.flags === '0,0,0,0'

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
    if (await real('/proc/self/fd/' + String(file.fd)) !== path || !sameInput(entry, await file.stat({ bigint: true }))) {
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

class Runner {
  private readonly lifetime = new AbortController()
  private pending?: Promise<unknown>
  private uncertain = false

  constructor(private readonly ctx: Context, private readonly config: Config) {}

  private async local(argv: string[], cwd: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const handle = this.ctx.subprocess.spawn({ argv, cwd, signal, graceMs: 100, env: {},
      stdio: { stdin: 'ignore', stdout: { maxBytes: 8192 }, stderr: { maxBytes: 8192 } } })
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
      '--dev', '/dev', '--proc', '/proc', '--size', String(32_000_000), '--tmpfs', '/tmp',
      '--ro-bind', join(stage, 'input'), '/input',
      '--bind', join(stage, 'output'), '/output',
      '--ro-bind', join(app, 'backend.py'), '/backend.py',
      '--ro-bind', join(app, 'backend-profile.json'), '/backend-profile.json',
      '--clearenv', '--setenv', 'HOME', '/tmp', '--setenv', 'LC_ALL', 'C.UTF-8',
      '--chdir', '/tmp', '/usr/bin/python3', '-I', '-S', '-B', '/backend.py', ...(probe ? ['--probe'] : []),
    ], stage, signal)
    if (reply.code !== 0) return fail('BACKEND_FAILED')
    let value: unknown
    try { value = JSON.parse(reply.text) } catch { return fail('OUTPUT_QC_FAILED') }
    const validated = workerReply.safeParse(value)
    if (!validated.success) return fail('OUTPUT_QC_FAILED')
    if (validated.data.status === 'error') return fail(validated.data.code)
    return validated.data
  }

  private async stage() {
    const stage = await mkdtemp(join(tmpdir(), 'gis-rs-app-coastal-ocean-'))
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
    await rm(path, { recursive: true, force: true }).catch(() => { this.ctx.logger.warn('Could not clear private coastal tide staging') })
  }

  async preflight() {
    if (await real(this.config.workspaceRoot) !== this.config.workspaceRoot
      || !(await stat(this.config.workspaceRoot))?.isDirectory()) return fail('PATH_DENIED')
    await Promise.all(['/usr/bin/bwrap', '/usr/bin/mv'].map(path => this.ctx.subprocess.resolveExecutable(path)))
    const stage = await this.stage()
    try {
      const reply = await this.worker(stage, AbortSignal.timeout(limits.timeoutMs), true)
      if (reply.status !== 'ready') return fail('BACKEND_UNAVAILABLE')
      return reply
    } finally {
      if (!this.uncertain) await this.remove(stage)
    }
  }

  async dispose() {
    this.lifetime.abort()
    await this.pending?.catch(() => undefined)
  }

  async execute(request: Request, exec: ToolRunContext, backend: { build: string }) {
    if (this.uncertain) return fail('OUTCOME_UNKNOWN')
    if (this.pending) return fail('BUSY')
    const call = this.summarize(request, exec, backend)
    this.pending = call
    try { return await call } finally { delete this.pending }
  }

  private async summarize(request: Request, exec: ToolRunContext, backend: { build: string }) {
    const root = this.config.workspaceRoot
    const session = exec.agent?.session
    if (!session || exec.agent.id !== session.id || session.header.cwd !== root) return fail('PATH_DENIED')
    const authorize = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== root || policy.mode === 'read-only') fail('PATH_DENIED')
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
    const signal = AbortSignal.any([exec.signal, this.lifetime.signal, timeout])
    const stage = await this.stage()
    try {
      const started = new Date().toISOString()
      const inputDir = join(stage, 'input')
      const declarationPath = join(inputDir, 'source.json')
      const declarationInput = await snapshot(root, approvedInput.declaration, limits.maxDeclarationBytes, declarationPath, signal)
      const declaration = await this.declaration(declarationPath, signal)
      const { data, stationId, datum, datumEpoch, product, intervalMinutes, levelUnit, timeBasis } = declaration
      if (data.path !== approvedInput.data.path || data.sha256 !== approvedInput.data.sha256) return fail('DECLARATION_INVALID')
      const seriesInput = await snapshot(root, approvedInput.data, limits.maxInputBytes, join(inputDir, 'gauge.json'), signal)
      const sources = [{ ...declarationInput, role: 'declaration' }, { ...seriesInput, role: 'noaa-water-level-json' }]
      const { firstUtc, secondUtc, maxDeltaMm } = request
      await writeFile(join(inputDir, 'request.json'), jsonBytes({ stationId, firstUtc, secondUtc, maxDeltaMm }),
        { flag: 'wx', mode: 0o400, signal })
      const result = await this.worker(stage, signal)
      if (result.status !== 'ok') return fail('OUTPUT_QC_FAILED')
      const { bytes, payload } = await this.product(join(stage, 'output'), result, stationId, request, signal)
      const summary = {
        schema_id: 'gis-harness/coastal-tide-pair-result@1.0', status: 'SUCCEEDED', recipe_id: recipe,
        call_id: String(exec.callId), session_id: String(session.id), station: payload.station, product,
        datum, datumEpoch, intervalMinutes, levelUnit, timeBasis, scope: 'GAUGE_ONLY', sourceObservations: payload.observations,
        first: { utc: firstUtc, state: payload.first.state, levelM: payload.first.levelM },
        second: { utc: secondUtc, state: payload.second.state, levelM: payload.second.levelM },
        maxDeltaMm, comparison: 'ABSOLUTE_DELTA_AT_MOST_LIMIT', pairStatus: payload.status,
        signedDeltaM: payload.signedDeltaM, absoluteDeltaM: payload.absoluteDeltaM,
        matchesRef: request.output + '/tide-match.json', receiptRef: request.output + '/receipt.json',
        scienceStatus: 'UNVERIFIED',
      } as const
      const products = { 'tide-match.json': bytes, 'summary.json': jsonBytes(summary) }
      const receipt = jsonBytes({
        ...summary, schema_id: 'gis-harness/coastal-tide-pair-receipt@1.0', plugin: name, plugin_version: '0.1.0', tool,
        parameters: request, declaration,
        inputs: sources.map(({ ref, sha256, bytes, role }) => ({ ref, sha256, bytes, role })),
        backend: { ...backend, variant: profile.variant },
        execution: { state: 'completed', exitCode: 0, started_at: started, verified_at: new Date().toISOString(),
          task_id: process.env.GIS_TASK_ID ?? null, run_id: process.env.GIS_TASK_RUN_ID ?? null,
          attempt_id: process.env.GIS_TASK_ATTEMPT_ID ?? null, limits, threads: 1 },
        qc: { structural: 'PASS', matchReadback: 'PASS', exactComparison: 'PASS', science: 'UNVERIFIED' },
        outputs: Object.fromEntries(Object.entries(products).map(([file, bytes]) => [file, { sha256: sha(bytes), bytes: bytes.length }])),
      })

      await this.publish(parent, approvedOutput, output, { ...products, 'receipt.json': receipt }, signal, async () => {
        authorize()
        for (const source of sources) {
          const current = await stat(source.path)
          if (!current || !sameInput(current, source.entry) || await real(source.path) !== source.path) fail('INPUT_CHANGED')
        }
      })
      if (signal.aborted) throw new CoastalTideError('OUTPUT_COMMITTED', summary.receiptRef)
      return summary
    } catch (error) {
      if (error instanceof CoastalTideError) throw error
      if (signal.aborted) return fail(timeout.aborted && !exec.signal.aborted && !this.lifetime.signal.aborted ? 'TIMEOUT' : 'CANCELLED')
      return fail('OUTPUT_QC_FAILED')
    } finally {
      if (!this.uncertain) await this.remove(stage)
    }
  }

  private weighted(match: z.infer<typeof matchSpec>, requested: string) {
    const { before, after, levelM } = match
    if (match.utc !== requested) return fail('OUTPUT_QC_FAILED')
    const target = utcMicros(requested)
    const left = before && utcMicros(before.utc)
    const right = after && utcMicros(after.utc)
    if ((left !== null && (left > target || left % intervalMicros !== 0n))
      || (right !== null && (right < target || right % intervalMicros !== 0n))) return fail('OUTPUT_QC_FAILED')
    if (!before || !after || left === null || right === null) {
      if ((!before && !after) || left === target || right === target || match.state !== 'OUTSIDE_SERIES' || levelM !== null) {
        return fail('OUTPUT_QC_FAILED')
      }
      return null
    }
    const exact = left === right && left === target
    if (exact && (before.levelM !== after.levelM || before.quality !== after.quality || before.flags !== after.flags)) {
      return fail('OUTPUT_QC_FAILED')
    }
    if (!exact && (left >= target || right <= target)) return fail('OUTPUT_QC_FAILED')
    if (!exact && right - left !== intervalMicros) {
      if (match.state !== 'GAP' || levelM !== null) return fail('OUTPUT_QC_FAILED')
      return null
    }
    if (!eligible(before) || !eligible(after)) {
      if (match.state !== 'QUALITY_REJECTED' || levelM !== null) return fail('OUTPUT_QC_FAILED')
      return null
    }
    const elapsed = target - left
    const weighted = microMetres((before.levelM ?? fail('OUTPUT_QC_FAILED'))) * (intervalMicros - elapsed) + microMetres((after.levelM ?? fail('OUTPUT_QC_FAILED'))) * elapsed
    if (match.state !== (exact ? 'EXACT' : 'INTERPOLATED') || levelM !== formatWeighted(weighted)) return fail('OUTPUT_QC_FAILED')
    return weighted
  }

  private async product(directory: string, identity: { bytes: number; sha256: string }, station: string, request: Request,
    signal: AbortSignal) {
    const files = await readdir(directory)
    if (files.length !== 1 || files[0] !== 'tide-match.json') return fail('OUTPUT_QC_FAILED')
    const path = join(directory, files[0])
    const entry = await stat(path)
    if (!entry?.isFile() || entry.nlink !== 1n || Number(entry.size) !== identity.bytes) return fail('OUTPUT_QC_FAILED')
    const bytes = await readFile(path, { signal })
    if (bytes.length !== identity.bytes || sha(bytes) !== identity.sha256) return fail('OUTPUT_QC_FAILED')
    const parsed = productSpec.safeParse(JSON.parse(bytes.toString('utf8')))
    if (!parsed.success || parsed.data.station.id !== station) return fail('OUTPUT_QC_FAILED')
    const payload = parsed.data
    const first = this.weighted(payload.first, request.firstUtc)
    const second = this.weighted(payload.second, request.secondUtc)
    const delta = first === null || second === null ? null : second - first
    const status = delta === null ? 'UNAVAILABLE' : magnitude(delta) <= BigInt(request.maxDeltaMm) * 1000n * intervalMicros
      ? 'WITHIN_TOLERANCE' : 'ABOVE_TOLERANCE'
    if (payload.status !== status || payload.signedDeltaM !== (delta === null ? null : formatWeighted(delta))
      || payload.absoluteDeltaM !== (delta === null ? null : formatWeighted(magnitude(delta)))) return fail('OUTPUT_QC_FAILED')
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
    const root = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      .catch(() => fail('PATH_DENIED'))
    const held = '/proc/' + String(process.pid) + '/fd/' + String(root.fd)
    let stage: string | undefined
    try {
      if (!sameIdentity(await root.stat({ bigint: true }), approved) || await real(held) !== parent) return fail('PATH_DENIED')
      stage = await mkdtemp(join(held, '.gis-rs-app-coastal-ocean-'))
      const staged = await stat(stage)
      if (!staged) return fail('OUTPUT_QC_FAILED')
      for (const [name, bytes] of Object.entries(products)) {
        const file = join(stage, name)
        await writeFile(file, bytes, { flag: 'wx', mode: 0o600, signal })
        if (!(await readFile(file, { signal })).equals(bytes)) return fail('OUTPUT_QC_FAILED')
      }
      const target = join(held, output)
      await verify()
      if (await real(held) !== parent) return fail('PATH_DENIED')
      if (await stat(target)) return fail('OUTPUT_CONFLICT')
      signal.throwIfAborted()
      // Once exclusive rename starts, wait for its result before settling cancellation.
      try {
        const result = await this.local(['/usr/bin/mv', '--no-copy', '--update=none-fail', '-T', '--', stage, target],
          parent, AbortSignal.timeout(limits.timeoutMs))
        const atTarget = await stat(target)
        if (result.code === 0 && atTarget?.isDirectory() && sameIdentity(staged, atTarget) && await real(held) === parent) return
        if (result.code !== 0 && atTarget && !sameIdentity(staged, atTarget)) return fail('OUTPUT_CONFLICT')
      } catch (error) {
        if (error instanceof CoastalTideError && error.code === 'OUTPUT_CONFLICT') throw error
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
 * Probe the pinned local backend before registration. Disposal awaits pending worker exit.
 * @param ctx Native DSH context with Session, policy, tools and subprocess services.
 * @param config Deployment workspace and file approvals.
 * @returns A promise that resolves after registration or rejects invalid deployment or backend readiness.
 */
export async function apply(ctx: Context, config: Config) {
  if (process.platform !== 'linux' || process.arch !== 'x64' || !(ctx.subprocess instanceof LocalSubprocessRuntime)) {
    return fail('BACKEND_UNAVAILABLE')
  }
  const verified = configSpec.safeParse(config)
  if (!verified.success) return fail('INVALID_REQUEST')
  const runner = new Runner(ctx, verified.data)
  const backend = await runner.preflight()
  const registration = defineTool({
    name: tool,
    description: 'Compare the local gauge water levels for two coastal acquisition instants using approved NOAA CO-OPS observations. Reports temporal matches and a gauge-only difference.',
    parameters: {
      input: { type: 'string', required: true, description: 'Approved NOAA CO-OPS gauge declaration JSON under assets' },
      firstUtc: { type: 'string', required: true, description: 'First acquisition as an ISO UTC timestamp with Z and seconds' },
      secondUtc: { type: 'string', required: true, description: 'Second acquisition as an ISO UTC timestamp with Z and seconds' },
      maxDeltaMm: { type: 'integer', required: true, description: 'Inclusive absolute gauge difference limit in whole millimetres' },
      output: { type: 'string', required: true, description: 'A new runs/name in the Session workspace' },
    },


    output: { schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute(args, exec) {
      const request = requestSpec.safeParse(args)
      if (!request.success) return fail('INVALID_REQUEST')
      return runner.execute(request.data, exec, backend)
    },
  })
  ctx.effect(() => {
    const unregister = ctx.tools.register(registration)
    return async () => { unregister(); await runner.dispose() }
  })
}
