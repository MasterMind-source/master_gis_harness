/** Filter a pinned report inventory while preserving location accuracy. */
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

export const name = 'gis-rs-app-geohazard'
export const inject = ['tools', 'sessions', 'sandboxPolicy', 'subprocess']
const tool = 'geohazard.landslide.inventory'
const app = dirname(fileURLToPath(import.meta.url))
const { limits, source } = profile
const sourcePattern = /^assets\/(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\/){0,5}Global_Landslide_Catalog_Export_rows\.csv$/u
const runPattern = /^runs\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const jsonBytes = (value: object) => Buffer.from(JSON.stringify(value) + '\n')
const real = (path: string) => realpath(path).catch(() => undefined)
const sameInode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameFile = (a: BigIntStats, b: BigIntStats) => sameInode(a, b)
  && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

const messages = {
  BACKEND_UNAVAILABLE: 'Provide the pinned local CPython and Bubblewrap runtime.',
  BACKEND_FAILED: 'The isolated NASA catalog reader failed.',
  PATH_DENIED: 'Use an authorized catalog and a writable Session runs directory.',
  INVALID_REQUEST: 'Supply the authorized catalog, valid bounds and dates, and a new runs directory.',
  INPUT_CHANGED: 'Restore the published NASA export with its approved SHA-256.',
  INPUT_FORMAT: 'Use the original NASA Global Landslide Catalog CSV export.',
  BUDGET_EXCEEDED: 'The catalog exceeds the declared resource budget.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The staged inventory failed readback.',
  BUSY: 'Wait for the active operation to finish.',
  TIMEOUT: 'The operation deadline expired before publication.',
  CANCELLED: 'The operation stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
type ErrorCode = keyof typeof messages
class GeohazardError extends Error {
  constructor(readonly code: ErrorCode, detail?: string) {
    super(code + ': ' + messages[code] + (detail ? ' ' + detail : ''))
  }
}
function fail(code: ErrorCode): never { throw new GeohazardError(code) }

const approval = z.strictObject({ path: z.string().regex(sourcePattern), sha256: z.literal(source.sha256) })
const configSpec = z.strictObject({
  workspaceRoot: z.string().refine(path => isAbsolute(path) && path === resolve(path) && path !== '/'),
  inputs: z.array(approval).min(1).max(32),
}).refine(config => new Set(config.inputs.map(value => value.path)).size === config.inputs.length)

/** Approves local copies of the pinned NASA public catalog export. */
export type Config = z.infer<typeof configSpec>
export const Config: schema<Config> = schema.object({
  workspaceRoot: schema.string().required(),
  inputs: schema.array(schema.object({ path: schema.string().required(), sha256: schema.string().required() })).required(),
})
const longitude = z.number().min(-180).max(180)
const latitude = z.number().min(-90).max(90)
const requestSpec = z.strictObject({
  input: z.string().regex(sourcePattern), output: z.string().regex(runPattern),
  west: longitude, east: longitude, south: latitude, north: latitude,
  startDate: z.iso.date(), endDate: z.iso.date(),
}).refine(args => args.west !== args.east && !(args.west === 180 && args.east === -180)
   && args.south < args.north && args.startDate <= args.endDate)
type Request = z.infer<typeof requestSpec>
const labelSpec = z.string().regex(/^[a-z0-9_]{1,36}$/u).nullable()
const recordSpec = z.strictObject({
  id: z.number().int().positive(), date: z.iso.date(), lon: longitude, lat: latitude,
  category: labelSpec, trigger: labelSpec, locationAccuracy: labelSpec,
})
type InventoryRecord = z.infer<typeof recordSpec>
const workerReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), python: z.literal(profile.python) }),
  z.strictObject({ status: z.literal('error'), code: z.enum(['BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'BUDGET_EXCEEDED', 'INPUT_FORMAT']) }),
  z.strictObject({ status: z.literal('ok'), matched: z.number().int().min(0).max(limits.maxRecords) }),
])
const resultSpec = z.strictObject({ sourceRows: z.literal(source.rows), rows: z.array(recordSpec).max(limits.maxRecords) })
type Backend = { python: string }

function contains(request: Request, row: InventoryRecord) {
  const { west, east, south, north, startDate, endDate } = request
  const matchesLon = west < east ? row.lon >= west && row.lon <= east : row.lon >= west || row.lon <= east
  return matchesLon && row.lat >= south && row.lat <= north && row.date >= startDate && row.date <= endDate
}

function groups(rows: InventoryRecord[], field: 'category' | 'trigger' | 'locationAccuracy') {
  const counts = new Map<string | null, number>()
  for (const row of rows) counts.set(row[field], (counts.get(row[field]) ?? 0) + 1)
  return [...counts.entries()].sort(([a], [b]) => (a ?? '').localeCompare(b ?? '', 'en'))
    .map(([value, count]) => ({ value, count }))
}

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
      '--dev', '/dev', '--proc', '/proc', '--size', '16000000', '--tmpfs', '/tmp',
      '--ro-bind', join(stage, 'input'), '/input', '--bind', join(stage, 'result'), '/result',
      '--ro-bind', join(app, 'backend.py'), '/backend.py', '--ro-bind', join(app, 'backend-profile.json'), '/backend-profile.json',
      '--clearenv', '--setenv', 'HOME', '/tmp', '--setenv', 'LC_ALL', 'C.UTF-8',
      '--chdir', '/tmp', '/usr/bin/python3', '-I', '-S', '-B', '/backend.py', ...(probe ? ['--probe'] : []),
    ], stage, signal)
    if (reply.code !== 0) return fail('BACKEND_FAILED')
    let value: unknown
    try { value = JSON.parse(reply.text) } catch { return fail('OUTPUT_QC_FAILED') }
    const parsed = workerReply.safeParse(value)
    if (!parsed.success) return fail('OUTPUT_QC_FAILED')
    if (parsed.data.status === 'error') return fail(parsed.data.code)
    if (parsed.data.status === 'ready') return parsed.data
    const resultPath = join(stage, 'result', 'records.json')
    const info = await stat(resultPath)
    if (!info?.isFile() || info.nlink !== 1n || info.size > limits.maxResultBytes || await real(resultPath) !== resultPath) {
      return fail('OUTPUT_QC_FAILED')
    }
    const records: unknown = JSON.parse(await readFile(resultPath, { encoding: 'utf8', signal }))
    const result = resultSpec.safeParse(records)
    if (!result.success || result.data.rows.length !== parsed.data.matched) return fail('OUTPUT_QC_FAILED')
    return { status: 'ok' as const, ...result.data }
  }

  private async stage() {
    const stage = await mkdtemp(join(tmpdir(), name + '-'))
    try {
      await mkdir(join(stage, 'input'), { mode: 0o700 })
      await mkdir(join(stage, 'result'), { mode: 0o700 })
      return stage
    } catch (error) {
      await this.remove(stage)
      throw error
    }
  }

  private async remove(path: string) {
    await rm(path, { recursive: true, force: true }).catch(() => { this.ctx.logger.warn('Could not clear landslide catalog staging') })
  }

  async preflight() {
    const root = this.config.workspaceRoot
    if (await real(root) !== root || !(await stat(root))?.isDirectory()) return fail('PATH_DENIED')
    await Promise.all(['/usr/bin/bwrap', '/usr/bin/mv'].map(path => this.ctx.subprocess.resolveExecutable(path)))
    const stage = await this.stage()
    try {
      const reply = await this.worker(stage, AbortSignal.timeout(limits.timeoutMs), true)
      if (reply.status !== 'ready') return fail('BACKEND_UNAVAILABLE')
      return { python: reply.python }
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
      const entry = await snapshot(sourcePath, approved.sha256, join(stage, 'input', 'catalog.csv'), signal)
      if (Number(entry.size) !== source.bytes) return fail('INPUT_CHANGED')
      const { input, output, ...query } = request
      await writeFile(join(stage, 'input', 'request.json'), jsonBytes(query), { flag: 'wx', mode: 0o400, signal })
      const reply = await this.worker(stage, signal)
      if (reply.status !== 'ok' || reply.rows.length > reply.sourceRows
        || reply.rows.some((row, index) => !contains(request, row) || (reply.rows[index - 1]?.id ?? 0) >= row.id)) {
        return fail('OUTPUT_QC_FAILED')
      }
      const summary = {
        schema_id: 'gis-harness/nasa-glc-inventory@1.0',
        dataset: 'NASA Global Landslide Catalog', sourceVersion: source.version, crs: source.crs, query,
        sourceRecords: reply.sourceRows, matchedRecords: reply.rows.length,
        categories: groups(reply.rows, 'category'), triggers: groups(reply.rows, 'trigger'),
        locationAccuracy: groups(reply.rows, 'locationAccuracy'), status: reply.rows.length ? 'MATCHED' : 'NO_MATCHES',
        inventoryRef: output + '/inventory.geojson', summaryRef: output + '/summary.json',
        receiptRef: output + '/receipt.json', scienceStatus: 'UNVERIFIED',
      }
      const inventory = { type: 'FeatureCollection', features: reply.rows.map(row => ({
        type: 'Feature', id: row.id, geometry: { type: 'Point', coordinates: [row.lon, row.lat] },
        properties: { eventDate: row.date, category: row.category, trigger: row.trigger, locationAccuracy: row.locationAccuracy },
      })) }
      const products = { 'summary.json': jsonBytes(summary), 'inventory.geojson': jsonBytes(inventory) }
      const receipt = jsonBytes({
        schema_id: 'gis-harness/nasa-glc-inventory-receipt@1.0', plugin: name, pluginVersion: '0.1.0', tool,
        callId: String(exec.callId), sessionId: String(session.id), parameters: request,
        input: { ...source, ref: input },
        method: { id: 'nasa-glc-point-and-calendar-filter@1.0', spatial: 'Inclusive stored point in CRS84 bounds',
          temporal: 'Inclusive source calendar date, with no time-zone inference',
          accuracy: 'Original categorical accuracy is retained and does not buffer the stored point' },
        backend: { ...backend, variant: profile.variant, reader: 'CPython csv' },
        execution: { state: 'completed', exitCode: 0, startedAt, verifiedAt: new Date().toISOString(), limits,
          taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null,
          attemptId: process.env.GIS_TASK_ATTEMPT_ID ?? null },
        qc: { engineering: 'PASS', scientific: 'UNVERIFIED' },
        limitations: ['Reported points and counts are subject to coverage and reporting bias',
          'Absence of a catalog row gives no evidence of hazard absence', 'Inventory screening provides no hazard forecast'],
        outputs: Object.fromEntries(Object.entries(products).map(([file, bytes]) => [file, { bytes: bytes.length, sha256: sha(bytes) }])),
      })
      await this.publish(parent, parentIdentity, target, { ...products, 'receipt.json': receipt }, signal, async () => {
        authorize()
        const current = await stat(sourcePath)
        if (!current || !sameFile(current, entry) || await real(sourcePath) !== sourcePath) fail('INPUT_CHANGED')
      })
      if (signal.aborted) throw new GeohazardError('OUTPUT_COMMITTED', summary.receiptRef)
      return summary
    } catch (error) {
      if (error instanceof GeohazardError) throw error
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
        if (error instanceof GeohazardError && error.code === 'OUTPUT_CONFLICT') throw error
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
 * Probe the pinned CSV reader and register one tool. Disposal awaits the current operation.
 * @param ctx Native DSH context with Session, policy, tools and subprocess services.
 * @param config Deployment workspace and catalog approvals.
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
    description: 'Filter reported NASA landslides by WGS 84 bounds and event dates, retaining reported location accuracy and a receipt.',
    parameters: {
      input: { type: 'string', required: true, description: 'Approved original NASA Global Landslide Catalog CSV under assets' },
      west: { type: 'number', required: true, description: 'West longitude in degrees' },
      south: { type: 'number', required: true, description: 'South latitude in degrees' },
      east: { type: 'number', required: true, description: 'East longitude in degrees, below west for antimeridian bounds' },
      north: { type: 'number', required: true, description: 'North latitude in degrees' },
      startDate: { type: 'string', required: true, description: 'First inclusive event date, YYYY-MM-DD' },
      endDate: { type: 'string', required: true, description: 'Last inclusive event date, YYYY-MM-DD' },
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
