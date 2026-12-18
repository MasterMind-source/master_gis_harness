/** Import verified static Maki symbols and record their source history. */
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

export const name = 'gis-map-assets'
export const inject = ['tools', 'sessions', 'sandboxPolicy', 'subprocess']
const tool = 'map.assets.import_maki'
const app = dirname(fileURLToPath(import.meta.url))
const { limits, source } = profile
const sourcePattern = /^assets\/(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\/){0,5}maki-8\.2\.0\.tgz$/u
const runPattern = /^runs\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u
const symbolName = z.string().regex(/^[a-z][A-Za-z0-9-]{0,79}$/u)
const hashSpec = z.string().regex(/^[a-f0-9]{64}$/u)
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const jsonBytes = (value: object) => Buffer.from(JSON.stringify(value) + '\n')
const real = (path: string) => realpath(path).catch(() => undefined)
const sameInode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameFile = (a: BigIntStats, b: BigIntStats) => sameInode(a, b)
  && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

const messages = {
  BACKEND_UNAVAILABLE: 'Provide the pinned local CPython and Bubblewrap runtime.',
  BACKEND_FAILED: 'The isolated Maki archive reader failed.',
  PATH_DENIED: 'Use an authorized Maki archive and a writable Session runs directory.',
  INVALID_REQUEST: 'Supply a Maki archive, distinct symbol identifiers when selecting symbols, and a new runs directory.',
  INPUT_CHANGED: 'Restore the published Maki archive with its approved SHA-256.',
  INPUT_FORMAT: 'Use the original Mapbox Maki NPM release archive.',
  LICENSE_MISMATCH: 'The published Maki version or CC0 license text does not match the approved release.',
  UNKNOWN_SYMBOL: 'Choose symbol names available in the pinned Maki release.',
  UNSAFE_SVG: 'The symbol does not match the static SVG path profile.',
  BUDGET_EXCEEDED: 'The archive or symbol exceeds the declared resource budget.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The staged assets failed readback.',
  BUSY: 'Wait for the active operation to finish.',
  TIMEOUT: 'The operation deadline expired before publication.',
  CANCELLED: 'The operation stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
type ErrorCode = keyof typeof messages
class MapAssetsError extends Error {
  constructor(readonly code: ErrorCode, detail?: string) {
    super(code + ': ' + messages[code] + (detail ? ' ' + detail : ''))
  }
}
function fail(code: ErrorCode): never { throw new MapAssetsError(code) }

const approval = z.strictObject({ path: z.string().regex(sourcePattern), sha256: z.literal(source.sha256) })
const configSpec = z.strictObject({
  workspaceRoot: z.string().refine(path => isAbsolute(path) && path === resolve(path) && path !== '/'),
  inputs: z.array(approval).min(1).max(32),
}).refine(config => new Set(config.inputs.map(value => value.path)).size === config.inputs.length)

/** Approves local copies of the pinned Maki release archive. */
export type Config = z.infer<typeof configSpec>
export const Config: schema<Config> = schema.object({
  workspaceRoot: schema.string().required(),
  inputs: schema.array(schema.object({ path: schema.string().required(), sha256: schema.string().required() })).required(),
})
const requestSpec = z.strictObject({
  input: z.string().regex(sourcePattern), output: z.string().regex(runPattern),
  symbols: z.array(symbolName).min(1).max(source.count).optional(),
}).refine(args => !args.symbols || new Set(args.symbols).size === args.symbols.length)
type Request = z.infer<typeof requestSpec>
const assetSpec = z.strictObject({
  id: symbolName, bytes: z.number().int().positive().max(limits.maxSvgBytes), sha256: hashSpec,
})
const workerReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), python: z.literal(profile.python) }),
  z.strictObject({ status: z.literal('error'), code: z.enum([
    'BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'BUDGET_EXCEEDED', 'INPUT_FORMAT', 'LICENSE_MISMATCH', 'UNKNOWN_SYMBOL', 'UNSAFE_SVG',
  ]) }),
  z.strictObject({ status: z.literal('ok'), matched: z.number().int().min(1).max(source.count) }),
])
const resultSpec = z.strictObject({ rows: z.array(assetSpec).min(1).max(source.count) })
type Backend = { python: string }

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
    await rm(path, { recursive: true, force: true }).catch(() => { this.ctx.logger.warn('Could not clear Maki staging') })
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
      const entry = await snapshot(sourcePath, approved.sha256, join(stage, 'input', 'maki.tgz'), signal)
      if (Number(entry.size) !== source.bytes) return fail('INPUT_CHANGED')
      const selection = request.symbols?.toSorted() ?? null
      await writeFile(join(stage, 'input', 'request.json'), jsonBytes({ symbols: selection }), { flag: 'wx', mode: 0o400, signal })
      const reply = await this.worker(stage, signal)
      if (reply.status !== 'ok' || reply.rows.length !== (selection?.length ?? source.count)) return fail('OUTPUT_QC_FAILED')
      if (reply.rows.some((row, index) => (reply.rows[index - 1]?.id ?? '') >= row.id
        || (selection && row.id !== selection[index]))) return fail('OUTPUT_QC_FAILED')

      const result = join(stage, 'result')
      const readProduct = async (filename: string, max: number, expected: string) => {
        const path = join(result, filename)
        const info = await stat(path)
        if (!info?.isFile() || info.nlink !== 1n || info.size > max || await real(path) !== path) return fail('OUTPUT_QC_FAILED')
        const bytes = await readFile(path, { signal })
        if (bytes.length !== Number(info.size) || sha(bytes) !== expected) return fail('OUTPUT_QC_FAILED')
        return bytes
      }
      const products: Record<string, Buffer> = {}
      for (const item of reply.rows) {
        const filename = item.id + '.svg'
        products[filename] = await readProduct(filename, limits.maxSvgBytes, item.sha256)
        if (products[filename].length !== item.bytes) return fail('OUTPUT_QC_FAILED')
      }
      products['LICENSE.txt'] = await readProduct('LICENSE.txt', limits.maxLicenseBytes, source.licenseSha256)

      const { output } = request
      const summary = {
        schema_id: 'gis-harness/maki-import-result@1.0', collection: source.package, version: source.version,
        license: source.license, availableSymbols: source.count, importedSymbols: reply.rows.length,
        symbols: reply.rows.map(row => row.id), width: source.width, height: source.height,
        manifestRef: output + '/manifest.json', licenseRef: output + '/LICENSE.txt', receiptRef: output + '/receipt.json',
        standardStatus: 'UNASSESSED',
      }
      products['manifest.json'] = jsonBytes({
        ...summary, schema_id: 'gis-harness/maki-asset-manifest@1.0',
        source: { ...source, ref: request.input },
        assets: reply.rows.map(row => ({
          ...row, ref: output + '/' + row.id + '.svg', sourceUri: source.sourceBase + row.id + '.svg',
          revision: source.revision, author: source.author, license: source.license, licenseRef: source.licenseRef,
          redistribution: source.redistribution, format: 'image/svg+xml', width: source.width, height: source.height,
          formatRef: 'https://www.w3.org/TR/SVG11/paths.html', standardRef: null, jurisdiction: null,
        })),
      })
      const receipt = jsonBytes({
        schema_id: 'gis-harness/maki-import-receipt@1.0', plugin: name, pluginVersion: '0.1.0', tool,
        callId: String(exec.callId), sessionId: String(session.id), parameters: request,
        input: { ...source, ref: request.input },
        method: { id: 'maki-8.2.0-static-path-svg@1.0', license: 'Pinned package metadata and license SHA-256',
          svg: 'SVG namespace, 15 px viewport, one static path, original bytes' },
        backend: { ...backend, variant: profile.variant, reader: 'CPython tarfile and XML' },
        execution: { state: 'completed', exitCode: 0, startedAt, verifiedAt: new Date().toISOString(), limits,
          taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null,
          attemptId: process.env.GIS_TASK_ATTEMPT_ID ?? null },
        qc: { engineering: 'PASS', statutoryStandard: 'UNASSESSED' },
        outputs: Object.fromEntries(Object.entries(products).map(([file, bytes]) => [file, { bytes: bytes.length, sha256: sha(bytes) }])),
      })
      await this.publish(parent, parentIdentity, target, { ...products, 'receipt.json': receipt }, signal, async () => {
        authorize()
        const current = await stat(sourcePath)
        if (!current || !sameFile(current, entry) || await real(sourcePath) !== sourcePath) fail('INPUT_CHANGED')
      })
      if (signal.aborted) throw new MapAssetsError('OUTPUT_COMMITTED', summary.receiptRef)
      return summary
    } catch (error) {
      if (error instanceof MapAssetsError) throw error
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
        if (error instanceof MapAssetsError && error.code === 'OUTPUT_CONFLICT') throw error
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
 * Probe the pinned SVG archive reader and register one tool. Disposal awaits the current operation.
 * @param ctx Native DSH context with Session, policy, tools and subprocess services.
 * @param config Deployment workspace and archive approvals.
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
    description: 'Import selected or all static SVG symbols from a verified Mapbox Maki 8.2.0 archive with a license and receipt.',
    parameters: {
      input: { type: 'string', required: true, description: 'Approved original Maki 8.2.0 NPM archive under assets' },
      symbols: { type: 'array', items: { type: 'string' }, description: 'Symbol identifiers without .svg. Omit to import the full collection' },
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
