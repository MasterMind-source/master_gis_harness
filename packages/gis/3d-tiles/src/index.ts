/** Register local 3D Tiles closure and bounds validation in native DSH. */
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
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import profile from './backend-profile.json' with { type: 'json' }

/** Canonical plugin identity and native loader name. */
export const name = 'gis-3d-tiles'
/** Native services required for authorized 3D Tiles validation and managed execution. */
export const inject = ['tools', 'sessions', 'sandboxPolicy', 'subprocess']
const tool = 'three_d.tiles.validate'
const app = dirname(fileURLToPath(import.meta.url))
const { limits } = profile
const sourcePattern = /^assets\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/tileset\.json$/u
const uriPattern = /^(?:[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/){0,4}[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.glb$/u
const runPattern = /^runs\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u
const hashPattern = /^[a-f0-9]{64}$/u
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const jsonBytes = (value: object) => Buffer.from(JSON.stringify(value) + '\n')
const real = (path: string) => realpath(path).catch(() => undefined)
const sameInode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameFile = (a: BigIntStats, b: BigIntStats) => sameInode(a, b)
  && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

const messages = {
  BACKEND_UNAVAILABLE: 'Provision CPython 3.14 and the Linux sandbox on x64.',
  BACKEND_FAILED: 'The isolated 3D Tiles bounds worker failed.',
  PATH_DENIED: 'Use a deployment-approved tileset and a writable Session runs directory.',
  INVALID_REQUEST: 'Provide the approved local tileset, revision, supported profile and a new runs directory.',
  REVISION_MISMATCH: 'Use the exact deployment-approved bundle revision.',
  INPUT_CHANGED: 'Restore the approved file SHA-256 and identity.',
  INVALID_JSON: 'Provide bounded UTF-8 JSON with unique keys and finite numbers.',
  UNSUPPORTED_TILESET: 'Use 3D Tiles 1.1 with an explicit REPLACE tree, empty parents and single-content leaves.',
  UNSUPPORTED_BOX: 'Use finite axis-aligned boxes with three positive half lengths.',
  UNSUPPORTED_TRANSFORM: 'Use local translation-only tile transforms and a supported static glTF node transform.',
  INVALID_GEOMETRIC_ERROR: 'Use finite nonincreasing geometric errors, with zero at leaves.',
  UNSUPPORTED_CONTENT: 'Use one local embedded GLB reference per leaf.',
  CLOSURE_MISMATCH: 'Use each deployment-approved GLB exactly once and no additional resources.',
  INVALID_GLB: 'Provide a GLB with valid binary structure and triangle position and index accessors.',
  UNSUPPORTED_GLB: 'Use supported static embedded triangle glTF without resources, extensions or textures.',
  BOUNDS_MISMATCH: 'Check that each decoded content bound fits its tile and each child box fits its parent.',
  BUDGET_EXCEEDED: 'Keep the local bundle within the published size, tree and geometry limits.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The staged validation report failed readback.',
  BUSY: 'Wait for the active validation to finish.',
  TIMEOUT: 'The validation deadline expired before publication.',
  CANCELLED: 'The validation stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit, cleanup or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
type ErrorCode = keyof typeof messages
class TilesError extends Error {
  constructor(readonly code: ErrorCode, detail?: string) {
    super(code + ': ' + messages[code] + (detail ? ' ' + detail : ''))
  }
}
function fail(code: ErrorCode): never { throw new TilesError(code) }

const absolutePath = z.string().refine(path => isAbsolute(path) && path === resolve(path) && path !== '/')
const metadata = z.string().trim().min(1).max(240)
const digest = z.string().regex(hashPattern)
const approvedContent = z.strictObject({ uri: z.string().regex(uriPattern), sha256: digest })
const approval = z.strictObject({
  path: z.string().regex(sourcePattern), sha256: digest,
  contents: z.array(approvedContent).min(1).max(limits.maxContents),
  source: metadata, sourceVersion: metadata, terms: metadata, frameId: metadata,
}).refine(entry => new Set(entry.contents.map(file => file.uri.toLowerCase())).size === entry.contents.length)
const configSpec = z.strictObject({
  workspaceRoot: absolutePath, inputs: z.array(approval).min(1).max(32),
}).refine(config => new Set(config.inputs.map(item => item.path.toLowerCase())).size === config.inputs.length)

/** Deployment approvals for the complete local URI and hash closure. */
export type Config = z.infer<typeof configSpec>
/** Native loader deployment schema. */
export const Config: schema<Config> = schema.object({
  workspaceRoot: schema.string().required(),
  inputs: schema.array(schema.object({
    path: schema.string().required(), sha256: schema.string().required(),
    contents: schema.array(schema.object({ uri: schema.string().required(), sha256: schema.string().required() })).required(),
    source: schema.string().required(), sourceVersion: schema.string().required(),
    terms: schema.string().required(), frameId: schema.string().required(),
  })).required(),
})
const requestSpec = z.strictObject({
  schema_version: z.literal('1'), tileset_ref: z.string().regex(sourcePattern),
  tileset_revision: digest, profile: z.literal(profile.id), output_dir: z.string().regex(runPattern),
})
type Request = z.infer<typeof requestSpec>
const counts = z.strictObject({
  tiles: z.int().min(1).max(limits.maxTiles), contents: z.int().min(1).max(limits.maxContents),
  vertices: z.int().min(1).max(limits.maxVertices), triangles: z.int().min(1).max(limits.maxTriangles),
  maxDepth: z.int().min(0).max(limits.maxDepth), maxBoundsOverrunM: z.number().min(0).max(limits.boundsToleranceM),
})
const coordinate = z.number().min(-3 * limits.maxAbsCoordinateM).max(3 * limits.maxAbsCoordinateM)
const point = z.tuple([coordinate, coordinate, coordinate])
const contentReport = z.strictObject({
  uri: z.string().regex(uriPattern), depth: z.int().min(0).max(limits.maxDepth),
  vertices: z.int().min(1).max(limits.maxVertices), triangles: z.int().min(1).max(limits.maxTriangles),
  minM: point, maxM: point,
}).refine(item => item.minM.every((v, i) => v <= (item.maxM[i] ?? -Infinity)))
const reportSpec = z.strictObject({ counts, contents: z.array(contentReport).min(1).max(limits.maxContents) })
const identity = { python: z.string().regex(/^3\.14\.\d+$/u), version: z.literal(profile.version) }
const workerReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), ...identity }),
  z.strictObject({ status: z.literal('error'), code: z.enum([
    'BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'INVALID_JSON', 'UNSUPPORTED_TILESET', 'UNSUPPORTED_BOX',
    'UNSUPPORTED_TRANSFORM', 'INVALID_GEOMETRIC_ERROR', 'UNSUPPORTED_CONTENT', 'CLOSURE_MISMATCH',
    'INVALID_GLB', 'UNSUPPORTED_GLB', 'BOUNDS_MISMATCH', 'BUDGET_EXCEEDED',
  ]) }),
  z.strictObject({ status: z.literal('ok'), ...identity, counts }),
])

function bundleRevision(approval: Config['inputs'][number]) {
  const files = approval.contents.map(file => [file.uri, file.sha256] as const).sort(([a], [b]) => a < b ? -1 : 1)
  return sha(jsonBytes([approval.sha256, ...files]))
}

async function stat(path: string) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function snapshot(path: string, expectedHash: string, target: string, maxBytes: number, signal: AbortSignal) {
  signal.throwIfAborted()
  const entry = await stat(path)
  if (!entry?.isFile() || entry.nlink !== 1n || await real(path) !== path) return fail('PATH_DENIED')
  if (entry.size < 1n || entry.size > maxBytes) return fail('BUDGET_EXCEEDED')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => fail('PATH_DENIED'))
  try {
    if (await real('/proc/self/fd/' + String(file.fd)) !== path || !sameFile(entry, await file.stat({ bigint: true }))) return fail('INPUT_CHANGED')
    const size = Number(entry.size)
    const bytes = Buffer.alloc(Math.min(65_536, size))
    const hash = createHash('sha256')
    const out = await open(target, 'wx', 0o400)
    try {
      for (let cursor = 0; cursor < size;) {
        signal.throwIfAborted()
        const { bytesRead } = await file.read(bytes, 0, Math.min(bytes.length, size - cursor), cursor)
        if (!bytesRead) return fail('INPUT_CHANGED')
        const chunk = bytes.subarray(0, bytesRead)
        hash.update(chunk)
        await out.writeFile(chunk, { signal })
        cursor += bytesRead
      }
    } finally { await out.close() }
    if (hash.digest('hex') !== expectedHash || !sameFile(entry, await file.stat({ bigint: true }))) return fail('INPUT_CHANGED')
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
      '--chdir', '/tmp',
      '/usr/bin/python3', '-I', '-B', '/backend.py', ...(probe ? ['--probe'] : []),
    ], stage, signal)
    if (reply.code !== 0) return fail(probe ? 'BACKEND_UNAVAILABLE' : 'BACKEND_FAILED')
    const checked = workerReply.safeParse(JSON.parse(reply.text))
    if (!checked.success) return fail('OUTPUT_QC_FAILED')
    if (checked.data.status === 'error') return fail(checked.data.code)
    return checked.data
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
    try { await rm(path, { recursive: true, force: true }) }
    catch (_error) {
      this.uncertain = true
      throw new TilesError('OUTCOME_UNKNOWN')
    }
  }

  async preflight() {
    const root = this.config.workspaceRoot
    if (await real(root) !== root || !(await stat(root))?.isDirectory()) return fail('PATH_DENIED')
    await Promise.all(['/usr/bin/bwrap', '/usr/bin/mv', '/usr/bin/python3'].map(path => this.ctx.subprocess.resolveExecutable(path)))
    const stage = await this.stage()
    try {
      const reply = await this.worker(stage, AbortSignal.timeout(limits.timeoutMs), true)
      if (reply.status !== 'ready') return fail('BACKEND_UNAVAILABLE')
    } finally {
      if (!this.uncertain) await this.remove(stage)
    }
  }

  async dispose() {
    this.lifetime.abort()
    await this.pending?.catch(() => undefined)
  }

  async execute(request: Request, exec: ToolRunContext) {
    if (this.uncertain) return fail('OUTCOME_UNKNOWN')
    if (this.pending) return fail('BUSY')
    const call = this.validate(request, exec)
    this.pending = call
    try { return await call } finally { delete this.pending }
  }

  private async validate(request: Request, exec: ToolRunContext) {
    const root = this.config.workspaceRoot
    const session = exec.agent?.session
    if (!session || exec.agent.id !== session.id || session.header.cwd !== root) return fail('PATH_DENIED')
    const authorize = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== root || policy.mode === 'read-only') fail('PATH_DENIED')
    }
    authorize()
    const approved = this.config.inputs.find(entry => entry.path === request.tileset_ref)
    if (!approved) return fail('PATH_DENIED')
    if (bundleRevision(approved) !== request.tileset_revision) return fail('REVISION_MISMATCH')
    const parent = join(root, 'runs')
    const target = request.output_dir.slice('runs/'.length)
    const parentIdentity = await stat(parent)
    if (!parentIdentity?.isDirectory() || await real(parent) !== parent) return fail('PATH_DENIED')
    if (await stat(join(parent, target))) return fail('OUTPUT_CONFLICT')
    const timeout = AbortSignal.timeout(limits.timeoutMs)
    const signal = AbortSignal.any([timeout, exec.signal, this.lifetime.signal])
    const stage = await this.stage()
    try {
      const startedAt = new Date().toISOString()
      const source = join(root, approved.path)
      const inputRoot = join(stage, 'input')
      const original = await snapshot(source, approved.sha256, join(inputRoot, 'tileset.json'), limits.maxTilesetBytes, signal)
      const snapped = [{ source, stat: original }]
      const contents = []
      let totalBytes = Number(original.size)
      for (const file of approved.contents) {
        const input = join(dirname(source), file.uri)
        const target = join(inputRoot, file.uri)
        await mkdir(dirname(target), { recursive: true, mode: 0o700 })
        const stat = await snapshot(input, file.sha256, target, Math.min(limits.maxInputBytes, limits.maxBundleBytes - totalBytes), signal)
        snapped.push({ source: input, stat })
        totalBytes += Number(stat.size)
        contents.push({ ...file, bytes: Number(stat.size) })
      }
      await writeFile(join(inputRoot, 'approved.json'), jsonBytes(contents.map(file => file.uri)), { flag: 'wx', mode: 0o400, signal })
      const reply = await this.worker(stage, signal)
      if (reply.status !== 'ok') return fail('OUTPUT_QC_FAILED')
      const resultPath = join(stage, 'result/report.json')
      const info = await stat(resultPath)
      if (!info?.isFile() || info.nlink !== 1n || info.size < 1n || info.size > limits.maxResultBytes) return fail('OUTPUT_QC_FAILED')
      const bytes = await readFile(resultPath, { signal })
      const decoded = reportSpec.safeParse(JSON.parse(bytes.toString('utf8')))
      if (!decoded.success || !jsonBytes(decoded.data.counts).equals(jsonBytes(reply.counts))) return fail('OUTPUT_QC_FAILED')
      const checked = decoded.data.contents
      const seen = new Set(checked.map(file => file.uri))
      if (seen.size !== contents.length || checked.length !== reply.counts.contents ||
        !contents.every(file => seen.has(file.uri)) ||
        checked.reduce((total, file) => total + file.vertices, 0) !== reply.counts.vertices ||
        checked.reduce((total, file) => total + file.triangles, 0) !== reply.counts.triangles ||
        Math.max(...checked.map(file => file.depth)) !== reply.counts.maxDepth) return fail('OUTPUT_QC_FAILED')
      const placement = { frameId: approved.frameId, kind: 'LOCAL_UNREFERENCED', unit: 'm', tileUp: 'Z' }
      const qc = { closure: 'PASS', bounds: 'PASS', fullFormatConformance: 'NOT_EVALUATED',
        sourceEquivalence: 'NOT_EVALUATED', measurementAccuracy: 'NOT_EVALUATED' }
      const summary = {
        schema_version: '1', ok: true, tool, call_id: String(exec.callId), session_id: String(session.id),
        profile: profile.id, tileset_revision: request.tileset_revision, counts: { ...reply.counts, bytes: totalBytes },
        placement, qc, artifact_ref: request.output_dir + '/report.json', receipt_ref: request.output_dir + '/receipt.json',
      }
      const report = { schema_id: 'gis-harness/3d-tiles-local-bounds-report@1.0', placement, qc, ...decoded.data }
      const products: Record<string, Buffer> = { 'summary.json': jsonBytes(summary), 'report.json': jsonBytes(report) }
      products['receipt.json'] = jsonBytes({
        schema_id: 'gis-harness/3d-tiles-local-bounds-receipt@1.0', plugin: name, pluginVersion: '0.1.0', tool,
        callId: String(exec.callId), sessionId: String(session.id), parameters: request,
        input: { ...approved, contents, bytes: totalBytes, tilesetBytes: Number(original.size), revision: request.tileset_revision },
        placement, backend: { name: profile.name, version: reply.version, variant: profile.variant, python: reply.python },
        method: { positions: 'GLB float32 positions, static node transform, then Y-up to Z-up',
          bounds: 'axis-aligned tile box, declared local translations, and decoded content extrema',
          toleranceM: limits.boundsToleranceM },
        qc, execution: { state: 'completed', exitCode: 0, startedAt, verifiedAt: new Date().toISOString(), limits,
          taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null,
          attemptId: process.env.GIS_TASK_ATTEMPT_ID ?? null },
        outputs: Object.fromEntries(Object.entries(products).map(([file, data]) => [file, { bytes: data.length, sha256: sha(data) }])),
      })
      await this.publish(parent, parentIdentity, target, products, signal, async () => {
        authorize()
        for (const file of snapped) {
          const current = await stat(file.source)
          if (!current || !sameFile(current, file.stat) || await real(file.source) !== file.source) fail('INPUT_CHANGED')
        }
      })
      if (signal.aborted) throw new TilesError('OUTPUT_COMMITTED', summary.receipt_ref)
      return summary
    } catch (error) {
      if (error instanceof TilesError) throw error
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
        if (error instanceof TilesError && error.code === 'OUTPUT_CONFLICT') throw error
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
 * Verify the isolated backend and register local 3D Tiles validation.
 * @param ctx Native DSH context with Session, sandbox policy, tools and subprocess services.
 * @param config Deployment-owned workspace and approved tileset content source history.
 * @returns A promise that resolves after registration or rejects an invalid deployment.
 */
export async function apply(ctx: Context, config: Config) {
  if (process.platform !== 'linux' || process.arch !== 'x64' || !(ctx.subprocess instanceof LocalSubprocessRuntime)) return fail('BACKEND_UNAVAILABLE')
  const verified = configSpec.safeParse(config)
  if (!verified.success) return fail('INVALID_REQUEST')
  const runner = new Runner(ctx, verified.data)
  await runner.preflight()
  const registration = defineTool({
    name: tool,
    description: 'Check local explicit 3D Tiles 1.1 GLB closure and boxes only. No tiling, rendering or full conformance check.',
    parameters: {
      schema_version: { type: 'string', required: true, description: 'Request schema version 1' },
      tileset_ref: { type: 'string', required: true, description: 'Deployment-approved assets/name/tileset.json' },
      tileset_revision: { type: 'string', required: true, description: 'Exact approved lowercase bundle SHA-256 revision' },
      profile: { type: 'string', required: true, description: 'Use explicit_local_glb_bounds_v1' },
      output_dir: { type: 'string', required: true, description: 'A new runs/name in the Session workspace' },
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
