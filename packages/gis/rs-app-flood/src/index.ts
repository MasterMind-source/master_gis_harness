/** Sum distinct CEMS flood thematic classes and report original polygon quality. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-session'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import schema from '@deepseek-ai/schemastery'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import profile from './backend-profile.json' with { type: 'json' }

export const name = 'gis-rs-app-flood'
export const inject = ['tools', 'sessions', 'sandboxPolicy', 'subprocess']
const tool = 'flood.cems.delineation_area'
const app = dirname(fileURLToPath(import.meta.url))
const { limits } = profile
const sourcePattern = new RegExp(
  String.raw`^assets\/(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\/){0,5}`
  + String.raw`(EMSR[0-9]{3,5})_(AOI[0-9]{2,3})_(DEL_(?:PRODUCT|MONIT[0-9]{2}))_observedEventA_(v[1-9][0-9]{0,3})\.json$`, 'u',
)
const runPattern = /^runs\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const jsonBytes = (value: object) => Buffer.from(JSON.stringify(value) + '\n')
const real = (path: string) => realpath(path).catch(() => undefined)
const sameInode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameFile = (a: BigIntStats, b: BigIntStats) => sameInode(a, b)
  && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

const messages = {
  BACKEND_UNAVAILABLE: 'Provide the pinned local GDAL, PROJ, GEOS and CPython runtime.',
  BACKEND_FAILED: 'The isolated CEMS geometry reader failed.',
  PATH_DENIED: 'Use an approved CEMS observed-event layer and a writable Session runs directory.',
  INVALID_REQUEST: 'Supply an approved DEL observedEventA JSON path and a new runs directory.',
  INPUT_CHANGED: 'Restore the observed-event layer with its deployment-approved SHA-256.',
  INPUT_FORMAT: 'Use the original CEMS FeatureCollection JSON.',
  PRODUCT_MISMATCH: 'Use the named CEMS DEL observedEventA flood layer.',
  CRS_MISMATCH: 'Use the explicit CRS84 longitude-latitude source.',
  CLASS_MISMATCH: 'The supported classes are Flooded area and Flood trace.',
  GEOMETRY_FORMAT: 'Use bounded, closed, 2D polygons with an unambiguous longitude range.',
  AREA_FORMAT: 'The original per-feature area must be finite nonnegative hectares, with at most six decimal places.',
  BUDGET_EXCEEDED: 'The polygon input exceeds the declared resource budget.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The staged feature inventory failed readback.',
  BUSY: 'Wait for the active operation to finish.',
  TIMEOUT: 'The operation deadline expired before publication.',
  CANCELLED: 'The operation stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
type ErrorCode = keyof typeof messages
class FloodError extends Error {
  constructor(readonly code: ErrorCode, detail?: string) {
    super(code + ': ' + messages[code] + (detail ? ' ' + detail : ''))
  }
}
function fail(code: ErrorCode): never { throw new FloodError(code) }

const hashSpec = z.string().regex(/^[a-f0-9]{64}$/u)
const approval = z.strictObject({
  path: z.string().regex(sourcePattern), sha256: hashSpec,
  acquisitions: z.array(z.strictObject({
    sensor: z.string().min(1).max(100).regex(/^[\x20-\x7e]+$/u), acquiredAt: z.iso.datetime(),
  })).min(1).max(16),
})
const configSpec = z.strictObject({
  workspaceRoot: z.string().refine(path => isAbsolute(path) && path === resolve(path) && path !== '/'),
  inputs: z.array(approval).min(1).max(32),
}).refine(config => new Set(config.inputs.map(value => value.path)).size === config.inputs.length)

/** Approves a CEMS source digest and its documented observation times for the Session workspace. */
export type Config = z.infer<typeof configSpec>
export const Config: schema<Config> = schema.object({
  workspaceRoot: schema.string().required(),
  inputs: schema.array(schema.object({
    path: schema.string().required(), sha256: schema.string().required(),
    acquisitions: schema.array(schema.object({ sensor: schema.string().required(), acquiredAt: schema.string().required() })).required(),
  })).required(),
})
const requestSpec = z.strictObject({ input: z.string().regex(sourcePattern), output: z.string().regex(runPattern) })
type Request = z.infer<typeof requestSpec>
const classes = ['FLOODED_AREA', 'FLOOD_TRACE'] as const
const rowSpec = z.tuple([
  z.enum(classes), z.number().int().min(0).max(profile.maxAreaUnits), z.number().positive().nullable(),
])
const workerReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), python: z.literal(profile.python), gdal: z.literal(profile.gdal),
    proj: z.literal(profile.proj), geos: z.literal(profile.geos) }),
  z.strictObject({ status: z.literal('error'), code: z.enum([
    'BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'BUDGET_EXCEEDED', 'INPUT_FORMAT', 'PRODUCT_MISMATCH',
    'CRS_MISMATCH', 'CLASS_MISMATCH', 'GEOMETRY_FORMAT', 'AREA_FORMAT',
  ]) }),
  z.strictObject({ status: z.literal('ok'), rows: z.array(rowSpec).max(limits.maxFeatures),
    vertices: z.number().int().min(0).max(limits.maxVertices) }),
])
type Backend = { python: string; gdal: string; proj: string; geos: string }

async function stat(path: string) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function snapshot(path: string, expectedHash: string, target: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const entry = await stat(path)
  if (!entry?.isFile() || entry.nlink !== 1n || await real(path) !== path) return fail('PATH_DENIED')
  if (entry.size < 1n || entry.size > limits.maxInputBytes) return fail('BUDGET_EXCEEDED')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => fail('PATH_DENIED'))
  try {
    if (await real('/proc/self/fd/' + String(file.fd)) !== path || !sameFile(entry, await file.stat({ bigint: true }))) {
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
  private readonly lifetime = new AbortController()
  private pending?: Promise<unknown>
  private uncertain = false

  constructor(private readonly ctx: Context, private readonly config: Config) {}

  private async local(argv: string[], cwd: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const handle = this.ctx.subprocess.spawn({ argv, cwd, signal, graceMs: 100, env: {},
      stdio: { stdin: 'ignore', stdout: { maxBytes: limits.maxReplyBytes }, stderr: { maxBytes: 8192 } } })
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
      '--dev', '/dev', '--proc', '/proc', '--size', '32000000', '--tmpfs', '/tmp',
      '--ro-bind', join(stage, 'input'), '/input',
      '--ro-bind', join(app, 'backend.py'), '/backend.py', '--ro-bind', join(app, 'backend-profile.json'), '/backend-profile.json',
      '--clearenv', '--setenv', 'HOME', '/tmp', '--setenv', 'LC_ALL', 'C.UTF-8',
      '--setenv', 'PROJ_NETWORK', 'OFF', '--setenv', 'PROJ_DATA', '/usr/share/proj',
      '--setenv', 'GDAL_CONFIG_FILE', '/dev/null', '--setenv', 'GDAL_DRIVER_PATH', 'disable',
      '--setenv', 'GDAL_PAM_ENABLED', 'NO', '--setenv', 'GDAL_DISABLE_READDIR_ON_OPEN', 'EMPTY_DIR',
      '--setenv', 'OMP_NUM_THREADS', '1', '--setenv', 'OPENBLAS_NUM_THREADS', '1',
      '--chdir', '/tmp', '/usr/bin/python3', '-I', '-S', '-B', '/backend.py', ...(probe ? ['--probe'] : []),
    ], stage, signal)
    if (reply.code !== 0) return fail('BACKEND_FAILED')
    let value: unknown
    try { value = JSON.parse(reply.text) } catch { return fail('OUTPUT_QC_FAILED') }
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
    await rm(path, { recursive: true, force: true }).catch(() => { this.ctx.logger.warn('Could not clear CEMS flood staging') })
  }

  async preflight() {
    const root = this.config.workspaceRoot
    if (await real(root) !== root || !(await stat(root))?.isDirectory()) return fail('PATH_DENIED')
    await Promise.all(['/usr/bin/bwrap', '/usr/bin/mv'].map(path => this.ctx.subprocess.resolveExecutable(path)))
    const stage = await this.stage()
    try {
      const reply = await this.worker(stage, AbortSignal.timeout(limits.timeoutMs), true)
      if (reply.status !== 'ready') return fail('BACKEND_UNAVAILABLE')
      return { python: reply.python, gdal: reply.gdal, proj: reply.proj, geos: reply.geos }
    } finally {
      if (!this.uncertain) await this.remove(stage)
    }
  }

  async dispose() {
    this.lifetime.abort()
    await this.pending?.catch(() => undefined)
  }

  async execute(request: Request, exec: ToolRunContext, backend: Backend) {
    if (this.uncertain) return fail('OUTCOME_UNKNOWN')
    if (this.pending) return fail('BUSY')
    const call = this.summarize(request, exec, backend)
    this.pending = call
    try { return await call } finally { delete this.pending }
  }

  private async summarize(request: Request, exec: ToolRunContext, backend: Backend) {
    const root = this.config.workspaceRoot
    const session = exec.agent?.session
    if (!session || exec.agent.id !== session.id || session.header.cwd !== root) return fail('PATH_DENIED')
    const authorize = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== root || policy.mode === 'read-only') fail('PATH_DENIED')
    }
    authorize()
    const approved = this.config.inputs.find(entry => entry.path === request.input)
    if (!approved) return fail('PATH_DENIED')
    const identity = sourcePattern.exec(approved.path)
    if (!identity) return fail('INVALID_REQUEST')
    const [, activation, aoi, product, version] = identity
    const source = basename(approved.path)
    const layer = basename(source, '.json')
    const parent = join(root, 'runs')
    const target = basename(request.output)
    const parentIdentity = await stat(parent)
    if (!parentIdentity?.isDirectory() || await real(parent) !== parent) return fail('PATH_DENIED')
    if (await stat(join(parent, target))) return fail('OUTPUT_CONFLICT')
    const timeout = AbortSignal.timeout(limits.timeoutMs)
    const signal = AbortSignal.any([timeout, exec.signal, this.lifetime.signal])
    const stage = await this.stage()
    try {
      const startedAt = new Date().toISOString()
      const sourcePath = join(root, approved.path)
      const entry = await snapshot(sourcePath, approved.sha256, join(stage, 'input', 'observed.json'), signal)
      await writeFile(join(stage, 'input', 'request.json'), jsonBytes({ layer }), { flag: 'wx', mode: 0o400, signal })
      const reply = await this.worker(stage, signal)
      if (reply.status !== 'ok') return fail('OUTPUT_QC_FAILED')
      const details = reply.rows.map(([classCode, publishedUnits, geometryAreaHa], featureIndex) => ({
        featureIndex, classCode, publishedAreaHa: publishedUnits / profile.sourceScale, geometryAreaHa,
      }))
      const summaries = classes.map((classCode) => {
        const rows = reply.rows.filter(row => row[0] === classCode)
        let publishedUnits = 0
        let geometryAreaHa = 0
        let invalidGeometryCount = 0
        for (const [, area, measured] of rows) {
          publishedUnits += area
          if (measured === null) invalidGeometryCount += 1
          else geometryAreaHa += measured
        }
        const validGeometryCount = rows.length - invalidGeometryCount
        return { classCode, featureCount: rows.length, publishedAreaHa: publishedUnits / profile.sourceScale,
          invalidGeometryCount, validGeometryCount, validGeometryAreaHa: validGeometryCount ? geometryAreaHa : null }
      })
      const [flooded, trace] = summaries
      const invalidGeometryCount = summaries.reduce((sum, item) => sum + item.invalidGeometryCount, 0)
      const summary = {
        schema_id: 'gis-harness/cems-flood-area-result@1.0',
        dataset: 'Copernicus EMS Rapid Mapping', activation: (activation ?? fail('OUTPUT_QC_FAILED')), aoi: (aoi ?? fail('OUTPUT_QC_FAILED')), product: (product ?? fail('OUTPUT_QC_FAILED')), version: (version ?? fail('OUTPUT_QC_FAILED')),
        status: !details.length ? 'NO_FEATURES' : invalidGeometryCount ? 'PARTIAL_GEOMETRY_QC' : 'CHECKED',
        areaUnit: 'ha', featureCount: details.length, invalidGeometryCount, vertices: reply.vertices,
        floodedAreaHa: (flooded ?? fail('OUTPUT_QC_FAILED')).publishedAreaHa, floodTraceAreaHa: (trace ?? fail('OUTPUT_QC_FAILED')).publishedAreaHa,
        classes: summaries, featuresRef: request.output + '/flood-features.json', receiptRef: request.output + '/receipt.json',
        scienceStatus: 'UNVERIFIED',
      }
      const featureReport = { schema_id: 'gis-harness/cems-flood-feature-qc@1.0', layer, areaUnit: 'ha',
        sourceCrs: profile.crs, axisOrder: 'LONGITUDE_LATITUDE', featureIndexBase: 0, features: details }
      const products = { 'flood-features.json': jsonBytes(featureReport), 'summary.json': jsonBytes(summary) }
      const receipt = jsonBytes({
        ...summary, schema_id: 'gis-harness/cems-flood-area-receipt@1.0', plugin: name, pluginVersion: '0.1.0', tool,
        callId: String(exec.callId), sessionId: String(session.id), parameters: request,
        input: { ref: approved.path, sha256: approved.sha256, bytes: Number(entry.size), crs: profile.crs, layer,
          url: 'https://rapidmapping-viewer.s3.eu-west-1.amazonaws.com/' + [activation,aoi,product,source].join('/'),
          terms: 'https://mapping.emergency.copernicus.eu/terms-and-conditions/',
          attribution: 'Copernicus Emergency Management Service (© European Union), ' + [activation,aoi,product,version].join(' '),
          acquisitions: approved.acquisitions },
        method: { id: 'cems-observed-event-class-sums@1.0', sourceField: 'area', classField: 'notation',
          geometry: 'WGS 84 geodesic area per valid feature', invalidGeometry: 'retain source attribute; exclude from geometry area' },
        backend: { ...backend, variant: profile.variant, projDatabaseSha256: profile.projDatabaseSha256 },
        execution: { state: 'completed', exitCode: 0, startedAt, verifiedAt: new Date().toISOString(), limits,
          taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null,
          attemptId: process.env.GIS_TASK_ATTEMPT_ID ?? null },
        qc: { engineering: 'PASS', scientific: 'UNVERIFIED' },
        limitations: ['Feature area sums preserve source classes and can include overlapping polygons',
          'There is no geometry repair or independent permanent-water overlay',
          'Area has no implied floodwater depth or exposure estimate'],
        outputs: Object.fromEntries(Object.entries(products).map(([file, bytes]) => [file, { bytes: bytes.length, sha256: sha(bytes) }])),
      })
      await this.publish(parent, parentIdentity, target, { ...products, 'receipt.json': receipt }, signal, async () => {
        authorize()
        const current = await stat(sourcePath)
        if (!current || !sameFile(current, entry) || await real(sourcePath) !== sourcePath) fail('INPUT_CHANGED')
      })
      if (signal.aborted) throw new FloodError('OUTPUT_COMMITTED', summary.receiptRef)
      return summary
    } catch (error) {
      if (error instanceof FloodError) throw error
      if (signal.aborted) return fail(timeout.aborted && !exec.signal.aborted && !this.lifetime.signal.aborted ? 'TIMEOUT' : 'CANCELLED')
      return fail('OUTPUT_QC_FAILED')
    } finally {
      if (!this.uncertain) await this.remove(stage)
    }
  }

  private async publish(parent: string, approved: BigIntStats, output: string, products: Record<string, Buffer>,
    signal: AbortSignal, verify: () => Promise<void>) {
    const root = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      .catch(() => fail('PATH_DENIED'))
    const held = '/proc/' + String(process.pid) + '/fd/' + String(root.fd)
    let stage: string | undefined
    try {
      if (!sameInode(await root.stat({ bigint: true }), approved) || await real(held) !== parent) return fail('PATH_DENIED')
      stage = await mkdtemp(join(held, '.' + name + '-'))
      const staged = await stat(stage)
      if (!staged) return fail('OUTPUT_QC_FAILED')
      for (const [file, bytes] of Object.entries(products)) {
        const path = join(stage, file)
        await writeFile(path, bytes, { flag: 'wx', mode: 0o600, signal })
        if (!(await readFile(path, { signal })).equals(bytes)) return fail('OUTPUT_QC_FAILED')
      }
      const target = join(held, output)
      await verify()
      if (await real(held) !== parent) return fail('PATH_DENIED')
      if (await stat(target)) return fail('OUTPUT_CONFLICT')
      signal.throwIfAborted()
      // Settle exclusive publication before reporting the outcome of a racing cancellation.
      try {
        const result = await this.local(['/usr/bin/mv', '--no-copy', '--update=none-fail', '-T', '--', stage, target],
          parent, AbortSignal.timeout(limits.timeoutMs))
        const atTarget = await stat(target)
        if (result.code === 0 && atTarget?.isDirectory() && sameInode(staged, atTarget) && await real(held) === parent) return
        if (result.code !== 0 && atTarget && !sameInode(staged, atTarget)) return fail('OUTPUT_CONFLICT')
      } catch (error) {
        if (error instanceof FloodError && error.code === 'OUTPUT_CONFLICT') throw error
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
 * Probe the pinned geometric reader and register one tool. Disposal awaits the current operation.
 * @param ctx Native DSH context with Session, policy, tools and subprocess services.
 * @param config Deployment workspace and pinned tile approvals.
 * @returns A promise that resolves after registration or rejects an invalid deployment.
 */
export async function apply(ctx: Context, config: Config) {
  if (process.platform !== 'linux' || process.arch !== 'x64' || !(ctx.subprocess instanceof LocalSubprocessRuntime)) return fail('BACKEND_UNAVAILABLE')
  const verified = configSpec.safeParse(config)
  if (!verified.success) return fail('INVALID_REQUEST')
  const runner = new Runner(ctx, verified.data)
  const backend = await runner.preflight()
  const registration = defineTool({
    name: tool,
    description: 'Summarize published Copernicus EMS flooded-area and flood-trace feature areas with geodesic quality checks and a receipt.',
    parameters: {
      input: { type: 'string', required: true, description: 'Approved Copernicus EMS DEL observedEventA GeoJSON under assets' },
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
