/** Evaluate content translation on approved same-grid raster bands. */
import type { Context } from '@deepseek-ai/cordis'
import schema from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import profile from './backend-profile.json' with { type: 'json' }

export const name = 'gis-rs-geometric'
export const inject = ['tools', 'sessions', 'sandboxPolicy', 'subprocess']
const tool = 'raster.registration.evaluate'
const recipe = 'gdal_gradient_translation_v1'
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
  BACKEND_UNAVAILABLE: 'Provide the pinned Fedora 43 GDAL, NumPy, PROJ and CPython runtime.',
  BACKEND_FAILED: 'The isolated registration diagnostic failed.',
  PATH_DENIED: 'Use approved GeoTIFF paths and a writable Session runs directory.',
  INVALID_REQUEST: 'Use two approved GeoTIFF paths, explicit band indices and a new runs directory.',
  BAND_INVALID: 'Use an approved band with a supported continuous sample type and calibration.',
  INVALID_RASTER: 'Provide a self-contained classic GeoTIFF at least 128 by 128 pixels.',
  UNSUPPORTED_GRID: 'Use a north-up two-dimensional projected metre grid with declared pixel registration.',
  GRID_MISMATCH: 'Use reference and target GeoTIFFs with identical shape, CRS, pixel registration and transform.',
  UNSUPPORTED_VALIDITY: 'Use embedded NoData or an all-valid band with finite samples.',
  INPUT_CHANGED: 'Restore the approved input revisions before retrying.',
  BUDGET_EXCEEDED: 'Use rasters within the configured byte and pixel budgets.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The diagnostic or receipt failed local readback.',
  BUSY: 'Wait for the active diagnostic to finish.',
  TIMEOUT: 'The diagnostic deadline expired before publication.',
  CANCELLED: 'The diagnostic stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
class RegistrationError extends Error {
  constructor(readonly code: keyof typeof errors, detail?: string) {
    super(code + ': ' + errors[code] + (detail ? ' ' + detail : ''))
  }
}
const fail = (code: keyof typeof errors): never => { throw new RegistrationError(code) }

const safeRaster = /^assets\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.[tT][iI][fF](?:[fF])?$/u
const safeRun = /^runs\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})$/u
const bandIndex = z.number().int().min(1).max(32)
const label = z.string().min(1).max(500).regex(/^[^\p{Cc}]+$/u)
const asset = z.strictObject({
  path: z.string().regex(safeRaster), sha256: z.string().regex(digest),
  band: bandIndex, source: label, license: label, quantity: label, unit: label,
})
const requestSpec = z.strictObject({
  reference: z.string().regex(safeRaster), target: z.string().regex(safeRaster),
  referenceBand: bandIndex, targetBand: bandIndex, output: z.string().regex(safeRun),
})
type Request = z.infer<typeof requestSpec>
const configSpec = z.strictObject({
  workspaceRoot: z.string().refine(canonical),
  assets: z.array(asset).min(1).max(64),
}).refine(config => new Set(config.assets.map(item => JSON.stringify([item.path, item.band]))).size === config.assets.length)

/** The deployment binds input paths and exact bytes to their approved bands. */
export type Config = z.infer<typeof configSpec>

export const Config: schema<Config> = schema.object({
  workspaceRoot: schema.string().required(),
  assets: schema.array(schema.object({
    path: schema.string().required(), sha256: schema.string().required(), band: schema.number().required(),
    source: schema.string().required(), license: schema.string().required(),
    quantity: schema.string().required(), unit: schema.string().required(),
  })).required(),
})
const method = {
  window_size_px: 32, search_radius_px: 8, min_peak: 0.60,
  min_margin: 0.025, max_window_deviation_px: 0.75,
} as const
const workerErrors = ['BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'BAND_INVALID', 'INVALID_RASTER',
  'UNSUPPORTED_GRID', 'GRID_MISMATCH', 'UNSUPPORTED_VALIDITY', 'BUDGET_EXCEEDED'] as const
const dimension = z.number().int().min(128).max(limits.maxDimension)
const number = z.number()
const coordinate = z.number().int().min(0).max(limits.maxDimension - 1)
const shift = z.number().min(-method.search_radius_px).max(method.search_radius_px)
const offset = z.tuple([shift, shift]).nullable()
const window = z.strictObject({
  center_px: z.tuple([coordinate, coordinate]),
  state: z.enum(['ACCEPTED', 'INSUFFICIENT_SUPPORT', 'LOW_TEXTURE', 'LOW_CORRELATION', 'AMBIGUOUS', 'SEARCH_BOUNDARY']),
  peak: z.number().min(-1).max(1).nullable(), margin: z.number().min(0).max(2).nullable(),
  integer_offset_px: z.tuple([shift.int(), shift.int()]).nullable(), candidate_offset_px: offset,
}).refine(value => value.state === 'ACCEPTED' ? value.candidate_offset_px !== null
  && value.integer_offset_px !== null && value.peak !== null && value.peak >= method.min_peak
  && value.margin !== null && value.margin >= method.min_margin : value.candidate_offset_px === null)
const band = z.strictObject({
  datatype: z.enum(['Byte', 'UInt16', 'Int16', 'Float32']),
  nodata: z.string().max(40).nullable(), scale: number.positive().nullable(), offset: number.nullable(),
})
const workerReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), build: z.literal('GDAL 3.11.5 / PROJ 9.6.2 / NumPy 2.3.5') }),
  z.strictObject({ status: z.literal('error'), code: z.enum(workerErrors) }),
  z.strictObject({ status: z.literal('ok'),
    diagnostic: z.enum(['CANDIDATE', 'INSUFFICIENT_WINDOWS', 'INCONSISTENT_WINDOWS']),
    dimensions: z.tuple([dimension, dimension]),
    geotransform: z.tuple([number, number.positive(), z.literal(0), number, z.literal(0), number.negative()]),
    crs_wkt: z.string().min(1).max(2048), pixel_registration: z.enum(['Area', 'Point']),
    bands: z.tuple([band, band]), windows: z.array(window).length(5),
    accepted_windows: z.number().int().min(0).max(5), candidate_offset_px: offset,
    max_window_deviation_px: number.nonnegative().nullable(),
  }).refine(result => result.accepted_windows === result.windows.filter(window => window.state === 'ACCEPTED').length
    && (result.diagnostic === 'CANDIDATE' ? result.candidate_offset_px !== null
      && result.accepted_windows >= 3 && result.max_window_deviation_px !== null
      && result.max_window_deviation_px <= method.max_window_deviation_px : result.candidate_offset_px === null)),
])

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
      '--ro-bind', join(app, 'backend.py'), '/backend.py',
      '--ro-bind', join(app, 'backend-profile.json'), '/backend-profile.json',
      '--clearenv', '--setenv', 'HOME', '/tmp', '--setenv', 'LC_ALL', 'C.UTF-8',
      '--setenv', 'PROJ_NETWORK', 'OFF', '--setenv', 'PROJ_DATA', '/usr/share/proj',
      '--setenv', 'GDAL_PAM_ENABLED', 'NO', '--setenv', 'GDAL_DISABLE_READDIR_ON_OPEN', 'EMPTY_DIR',
      '--setenv', 'GDAL_CONFIG_FILE', '/dev/null', '--setenv', 'GDAL_DRIVER_PATH', 'disable',
      '--setenv', 'OMP_NUM_THREADS', '1', '--setenv', 'OPENBLAS_NUM_THREADS', '1',
      '--chdir', '/tmp', '/usr/bin/python3', '-I', '-S', '-B', '/backend.py', ...(probe ? ['--probe'] : []),
    ], stage, signal)
    if (reply.code !== 0) return fail('BACKEND_FAILED')
    const value: unknown = JSON.parse(reply.text)
    const validated = workerReply.safeParse(value)
    if (!validated.success) return fail('OUTPUT_QC_FAILED')
    if (validated.data.status === 'error') return fail(validated.data.code)
    return validated.data
  }

  private async stage() {
    const stage = await mkdtemp(join(tmpdir(), 'gis-rs-geometric-'))
    try {
      await mkdir(join(stage, 'input'), { recursive: true, mode: 0o700 })
      return stage
    } catch (error) {
      await this.remove(stage)
      throw error
    }
  }

  private async remove(path: string) {
    await rm(path, { recursive: true, force: true }).catch(() => { this.ctx.logger.warn('Could not clear private registration staging') })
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
    const call = this.inspect(request, exec, backend)
    this.pending = call
    try { return await call } finally { delete this.pending }
  }

  private async inspect(request: Request, exec: ToolRunContext, backend: { build: string }) {
    const root = this.config.workspaceRoot
    const session = exec.agent?.session
    if (!session || exec.agent.id !== session.id || session.header.cwd !== root) return fail('PATH_DENIED')
    const authorize = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== root || policy.mode === 'read-only') fail('PATH_DENIED')
    }
    authorize()
    const reference = this.config.assets.find(item => item.path === request.reference && item.band === request.referenceBand)
    const target = this.config.assets.find(item => item.path === request.target && item.band === request.targetBand)
    if (!reference || !target) return fail('PATH_DENIED')
    const output = request.output.slice('runs/'.length)
    const parent = join(root, 'runs')
    const approved = await stat(parent)
    if (!approved?.isDirectory() || await real(parent) !== parent) return fail('PATH_DENIED')
    if (await stat(join(parent, output))) return fail('OUTPUT_CONFLICT')
    const timeout = AbortSignal.timeout(limits.timeoutMs)
    const signal = AbortSignal.any([exec.signal, this.lifetime.signal, timeout])
    const stage = await this.stage()
    try {
      const started = new Date().toISOString()
      const snapshots = [
        await snapshot(root, reference, limits.maxRasterBytes, join(stage, 'input', 'reference.tif'), signal),
        await snapshot(root, target, limits.maxRasterBytes, join(stage, 'input', 'target.tif'), signal),
      ]
      await writeFile(join(stage, 'input', 'request.json'),
        jsonBytes({ referenceBand: request.referenceBand, targetBand: request.targetBand }), { flag: 'wx', mode: 0o400, signal })
      const result = await this.worker(stage, signal)
      if (result.status !== 'ok') return fail('OUTPUT_QC_FAILED')
      const { status: _workerStatus, ...quality } = result
      const summary = {
        schema_id: 'gis-harness/registration-diagnostic-result@1.0', status: 'SUCCEEDED', recipe_id: recipe,
        session_id: String(session.id), call_id: String(exec.callId),
        axis_order: 'easting,northing', coordinate_unit: 'metre', offset_unit: 'pixel',
        offset_convention: 'target(x+dx,y+dy) corresponds to reference(x,y); x right, y down',
        method, ...quality, diagnostic_ref: request.output + '/diagnostic.json',
        receipt_ref: request.output + '/receipt.json',
        content_registration: 'UNVERIFIED', independent_registration_qc: 'UNVERIFIED',
      } as const
      const report = jsonBytes(summary)
      const receipt = jsonBytes({
        ...summary, schema_id: 'gis-harness/registration-diagnostic-receipt@1.0',
        plugin: name, plugin_version: '0.1.0', tool, parameters: request,
        inputs: snapshots.map(({ ref, sha256, bytes }, index) => {
          const asset = index ? target : reference
          return { role: index ? 'target' : 'reference', ref, sha256, bytes, band: asset.band,
            source: asset.source, license: asset.license, quantity: asset.quantity, unit: asset.unit }
        }),
        backend: { ...backend, variant: profile.variant, proj_database_sha256: profile.projDatabaseSha256 },
        execution: { state: 'completed', exitCode: 0, started_at: started, verified_at: new Date().toISOString(), limits, threads: 1 },
        qc: { structural: 'PASS', staged_readback: 'PASS', independent_registration_qc: 'UNVERIFIED', qa_applied: 'NODATA_ONLY' },
        outputs: { 'diagnostic.json': { sha256: sha(report), bytes: report.length } },
      })
      await this.publish(parent, approved, output, { 'diagnostic.json': report, 'receipt.json': receipt },
        signal, async () => {
          authorize()
          for (const input of snapshots) {
            const current = await stat(input.path)
            if (!current || !sameInput(current, input.entry) || await real(input.path) !== input.path) fail('INPUT_CHANGED')
          }
        })
      if (signal.aborted) throw new RegistrationError('OUTPUT_COMMITTED', summary.receipt_ref)
      return summary
    } catch (error) {
      if (error instanceof RegistrationError) throw error
      if (signal.aborted) return fail(timeout.aborted && !exec.signal.aborted && !this.lifetime.signal.aborted ? 'TIMEOUT' : 'CANCELLED')
      return fail('OUTPUT_QC_FAILED')
    } finally {
      if (!this.uncertain) await this.remove(stage)
    }
  }

  private async publish(parent: string, approved: BigIntStats, output: string,
    products: Record<string, Buffer>, signal: AbortSignal, verify: () => Promise<void>) {
    const root = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      .catch(() => fail('PATH_DENIED'))
    const held = '/proc/' + String(process.pid) + '/fd/' + String(root.fd)
    let stage: string | undefined
    try {
      if (!sameIdentity(await root.stat({ bigint: true }), approved) || await real(held) !== parent) return fail('PATH_DENIED')
      stage = await mkdtemp(join(held, '.gis-rs-geometric-'))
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
        if (error instanceof RegistrationError && error.code === 'OUTPUT_CONFLICT') throw error
      }
      this.uncertain = true
      return fail('OUTCOME_UNKNOWN')
    } finally {
      if (stage && !this.uncertain) await this.remove(stage)
      await root.close()
    }
  }
}


/** Verify the declared local backend before registering the native tool. */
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
    description: 'Evaluate content offsets between two approved same-grid GeoTIFF bands using five gradient windows. Reports a candidate shift in pixels or insufficient evidence. Produces diagnostics and a receipt.',
    parameters: {
      reference: { type: 'string', required: true, description: 'Operator-approved reference GeoTIFF under assets' },
      target: { type: 'string', required: true, description: 'Operator-approved target GeoTIFF under assets' },
      referenceBand: { type: 'number', required: true, description: 'One-based approved reference band index' },
      targetBand: { type: 'number', required: true, description: 'One-based approved target band index' },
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
