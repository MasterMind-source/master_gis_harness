/** Owns the bounded COLMAP CPU match database recipe. */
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
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import profile from './backend-profile.json' with { type: 'json' }

export const name = 'gis-ext-colmap'
export const inject = ['tools', 'sessions', 'sandboxPolicy', 'subprocess']
const tool = 'ext.colmap.match_database'
const recipe = 'match_database_cpu_v1'
const app = dirname(fileURLToPath(import.meta.url))
const limits = profile.limits
const safeId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u
const jpegRef = /^assets\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,74}\.jpe?g$/iu
const digest = /^[a-f0-9]{64}$/u
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const jsonBytes = (value: object) => Buffer.from(JSON.stringify(value, null, 2) + '\n')
const canonical = (path: string) => isAbsolute(path) && path === resolve(path) && path !== '/'
const within = (parent: string, child: string) => {
  const rel = relative(parent, child)
  return !rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
}
const real = (path: string) => realpath(path).catch(() => undefined)
const sameIdentity = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameInput = (a: BigIntStats, b: BigIntStats) => sameIdentity(a, b)
  && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
const errorText = {
  BACKEND_UNAVAILABLE: 'Provision the pinned Linux CPU wheels and CPython 3.14.',
  BACKEND_FAILED: 'The isolated CPU COLMAP worker failed.',
  PATH_DENIED: 'Use an approved image set in the writable Session workspace.',
  INVALID_REQUEST: 'Choose a registered image set and a new output name.',
  INVALID_IMAGE: 'Provide bounded 8-bit regular JPEG images.',
  CAMERA_DIMENSIONS_MISMATCH: 'Configure the original pixel dimensions of every image for the fixed PINHOLE camera.',
  INPUT_CHANGED: 'Restore the approved input file revisions before retrying.',
  INSUFFICIENT_MATCHES: 'COLMAP did not verify an image pair with at least 15 inliers.',
  LIMIT_EXCEEDED: 'The image or database exceeded the fixed CPU recipe limits.',
  OUTPUT_CONFLICT: 'Choose an unused output name.',
  OUTPUT_QC_FAILED: 'The database or receipt did not pass readback checks.',
  BUSY: 'Wait for the active COLMAP call to finish.',
  TIMEOUT: 'The CPU match database deadline expired before publication.',
  CANCELLED: 'The CPU match database call stopped before publication.',
  OUTCOME_UNKNOWN: 'The worker exit or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
const workerErrors = ['BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'INVALID_IMAGE', 'CAMERA_DIMENSIONS_MISMATCH',
  'INSUFFICIENT_MATCHES', 'OUTPUT_QC_FAILED'] as const
class ColmapError extends Error {
  constructor(readonly code: keyof typeof errorText, detail?: string) {
    super(code + ': ' + errorText[code] + (detail ? ' ' + detail : ''))
  }
}
const fail = (code: keyof typeof errorText): never => { throw new ColmapError(code) }

const camera = z.strictObject({
  width: z.number().int().positive().max(8192), height: z.number().int().positive().max(8192),
  fx: z.number().finite().positive().max(100_000), fy: z.number().finite().positive().max(100_000),
  cx: z.number().finite().nonnegative(), cy: z.number().finite().nonnegative(),
}).refine(c => c.width * c.height <= limits.maxImagePixels && c.cx < c.width && c.cy < c.height)
const image = z.strictObject({ path: z.string().regex(jpegRef), sha256: z.string().regex(digest) })
const dataset = z.strictObject({
  id: z.string().regex(safeId),
  source: z.string().min(1).max(500).regex(/^[^\p{Cc}]+$/u),
  license: z.string().min(1).max(100).regex(/^[^\p{Cc}]+$/u),
  camera,
  images: z.array(image).min(limits.minImages).max(limits.maxImages),
}).refine(item => new Set(item.images.map(row => row.path)).size === item.images.length
  && new Set(item.images.map(row => row.sha256)).size === item.images.length)
const configSpec = z.strictObject({
  workspaceRoot: z.string().refine(canonical), runtimeRoot: z.string().refine(canonical),
  datasets: z.array(dataset).min(1).max(64),
}).refine(config => !within(config.workspaceRoot, config.runtimeRoot) && !within(config.runtimeRoot, config.workspaceRoot)
  && new Set(config.datasets.map(item => item.id)).size === config.datasets.length)

/** Deployment roots and operator-approved sets with explicit pixel intrinsics. */
export type Config = z.infer<typeof configSpec>
export const Config: schema<Config> = schema.object({
  workspaceRoot: schema.string().required(), runtimeRoot: schema.string().required(),
  datasets: schema.array(schema.object({
    id: schema.string().required(), source: schema.string().required(), license: schema.string().required(),
    camera: schema.object({
      width: schema.number().required(), height: schema.number().required(),
      fx: schema.number().required(), fy: schema.number().required(),
      cx: schema.number().required(), cy: schema.number().required(),
    }).required(),
    images: schema.array(schema.object({ path: schema.string().required(), sha256: schema.string().required() })).required(),
  })).required(),
})
const workerReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), build: z.string().min(1).max(200), sqlite: z.string().regex(/^\d+\.\d+\.\d+$/u) }),
  z.strictObject({ status: z.literal('error'), code: z.enum(workerErrors) }),
  z.strictObject({ status: z.literal('ok'), images: z.array(z.strictObject({
    name: z.string().regex(/^frame-\d{3}\.jpg$/u), keypoints: z.number().int().nonnegative().max(6000),
  })).min(limits.minImages).max(limits.maxImages), verified_pairs: z.number().int().positive().max(15),
  inliers: z.number().int().min(15).max(90_000) }),
])

async function stat(path: string) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function snapshot(root: string, approved: z.infer<typeof image>, budget: number, signal: AbortSignal) {
  signal.throwIfAborted()
  const path = join(root, approved.path)
  const entry = await stat(path)
  if (!entry?.isFile() || entry.nlink !== 1n || await real(path) !== path) return fail('PATH_DENIED')
  if (entry.size < 1n || entry.size > budget) return fail('LIMIT_EXCEEDED')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => fail('PATH_DENIED'))
  try {
    if (await real('/proc/self/fd/' + file.fd) !== path || !sameInput(entry, await file.stat({ bigint: true }))) {
      return fail('INPUT_CHANGED')
    }
    const buffer = Buffer.alloc(Number(entry.size) + 1)
    let size = 0
    while (size < buffer.length) {
      signal.throwIfAborted()
      const { bytesRead } = await file.read(buffer, size, buffer.length - size, size)
      if (bytesRead === 0) break
      size += bytesRead
    }
    const body = buffer.subarray(0, size)
    if (size !== Number(entry.size) || !sameInput(entry, await file.stat({ bigint: true })) || sha(body) !== approved.sha256) {
      return fail('INPUT_CHANGED')
    }
    return { path, entry, body }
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
    const { runtimeRoot } = this.config
    if (await real(runtimeRoot) !== runtimeRoot || !(await stat(runtimeRoot))?.isDirectory()) {
      return fail('BACKEND_UNAVAILABLE')
    }
    for (const wheel of profile.wheels) {
      const path = join(runtimeRoot, wheel.filename)
      const info = await stat(path)
      if (!info?.isFile() || info.size !== BigInt(wheel.bytes) || await real(path) !== path) return fail('BACKEND_UNAVAILABLE')
    }
    const reply = await this.local([
      '/usr/bin/bwrap', '--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib64', '/lib64', '--symlink', 'usr/lib', '/lib',
      '--dev', '/dev', '--proc', '/proc', '--size', String(limits.privateTmpBytes), '--tmpfs', '/tmp',
      '--ro-bind', runtimeRoot, '/wheels', '--ro-bind', join(stage, 'input'), '/input',
      '--bind', join(stage, 'output'), '/output',
      '--ro-bind', join(app, 'backend.py'), '/backend.py',
      '--ro-bind', join(app, 'backend-profile.json'), '/backend-profile.json',
      '--clearenv', '--setenv', 'HOME', '/tmp', '--setenv', 'LC_ALL', 'C.UTF-8',
      '--setenv', 'OMP_NUM_THREADS', '1', '--setenv', 'OPENBLAS_NUM_THREADS', '1',
      '--chdir', '/tmp', '/usr/bin/python3', '-I', '-S', '-B', '/backend.py', ...(probe ? ['--probe'] : []),
    ], stage, signal)
    if (reply.code !== 0) return fail('BACKEND_FAILED')
    const validated = workerReply.safeParse(JSON.parse(reply.text))
    if (!validated.success) return fail('OUTPUT_QC_FAILED')
    if (validated.data.status === 'error') return fail(validated.data.code)
    return validated.data
  }

  private async stage() {
    const stage = await mkdtemp(join(tmpdir(), 'gis-ext-colmap-'))
    try {
      await mkdir(join(stage, 'input', 'images'), { recursive: true, mode: 0o700 })
      await mkdir(join(stage, 'output'), { mode: 0o700 })
      return stage
    } catch (error) {
      await this.remove(stage)
      throw error
    }
  }

  private async remove(path: string) {
    await rm(path, { recursive: true, force: true }).catch(() => this.ctx.logger.warn('Could not clear private COLMAP staging'))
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

  async execute(datasetRef: string, outputName: string, exec: ToolRunContext, backend: { build: string, sqlite: string }) {
    if (this.uncertain) return fail('OUTCOME_UNKNOWN')
    if (this.pending) return fail('BUSY')
    const call = this.inspect(datasetRef, outputName, exec, backend)
    this.pending = call
    try { return await call } finally { delete this.pending }
  }

  private async inspect(datasetRef: string, outputName: string, exec: ToolRunContext, backend: { build: string, sqlite: string }) {
    const root = this.config.workspaceRoot
    const session = exec.agent?.session
    if (!session || exec.agent?.id !== session.id || session.header.cwd !== root) return fail('PATH_DENIED')
    const authorize = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== root || policy.mode === 'read-only') fail('PATH_DENIED')
    }
    authorize()
    if (!safeId.test(outputName)) return fail('INVALID_REQUEST')
    const dataset = this.config.datasets.find(item => item.id === datasetRef)
    if (!dataset) return fail('PATH_DENIED')
    const parent = join(root, 'runs')
    const approved = await stat(parent)
    if (!approved?.isDirectory() || await real(parent) !== parent) return fail('PATH_DENIED')
    if (await stat(join(parent, outputName))) return fail('OUTPUT_CONFLICT')
    const timeout = AbortSignal.timeout(limits.timeoutMs)
    const signal = AbortSignal.any([exec.signal, this.lifetime.signal, timeout])
    const stage = await this.stage()
    try {
      const snapshots: { path: string, entry: BigIntStats, ref: string, sha256: string, name: string, bytes: number }[] = []
      let budget = limits.maxInputBytes
      for (const [i, image] of dataset.images.entries()) {
        const { path, entry, body } = await snapshot(root, image, Math.min(budget, limits.maxImageBytes), signal)
        const name = 'frame-' + String(i + 1).padStart(3, '0') + '.jpg'
        await writeFile(join(stage, 'input', 'images', name), body, { flag: 'wx', mode: 0o400, signal })
        budget -= body.length
        snapshots.push({ path, entry, ref: image.path, sha256: image.sha256, name, bytes: body.length })
      }
      await writeFile(join(stage, 'input', 'request.json'), jsonBytes({ camera: dataset.camera }), { flag: 'wx', mode: 0o400, signal })
      const started = new Date().toISOString()
      const result = await this.worker(stage, signal)
      if (result.status !== 'ok' || result.images.length !== snapshots.length
        || result.images.some((row, i) => row.name !== snapshots[i]?.name)
        || result.verified_pairs > snapshots.length * (snapshots.length - 1) / 2) return fail('OUTPUT_QC_FAILED')
      const directory = join(stage, 'output')
      const database = join(directory, 'matches.db')
      const info = await stat(database)
      if (!info?.isFile() || info.nlink !== 1n || info.size > limits.maxDatabaseBytes
        || (await readdir(directory)).join() !== 'matches.db') return fail('OUTPUT_QC_FAILED')
      const bytes = await readFile(database, { signal })
      if (bytes.length !== Number(info.size) || bytes.subarray(0, 16).toString() !== 'SQLite format 3\0') return fail('OUTPUT_QC_FAILED')
      const dest = 'runs/' + outputName
      const summary = {
        schema_id: 'gis-harness/colmap-match-result@1.0', status: 'SUCCEEDED', recipe_id: recipe,
        dataset_ref: dataset.id, session_id: String(session.id), call_id: String(exec.callId),
        colmap_version: profile.version, device: 'CPU', image_count: snapshots.length, camera_count: 1,
        keypoints: result.images.reduce((sum, row) => sum + row.keypoints, 0),
        verified_pairs: result.verified_pairs, inliers: result.inliers, coordinates: 'IMAGE_PIXELS',
        database_ref: dest + '/matches.db', receipt_ref: dest + '/receipt.json', scientific_validation: 'UNVERIFIED',
      } as const
      const inventory = jsonBytes({ ...summary, images: result.images })
      const receipt = jsonBytes({
        ...summary, schema_id: 'gis-harness/colmap-match-receipt@1.0', plugin: name, plugin_version: '0.1.0', tool,
        source: dataset.source, license: dataset.license, camera: { model: 'PINHOLE', ...dataset.camera },
        inputs: snapshots.map(({ ref, sha256, name, bytes }) => ({ ref, sha256, name, bytes })),
        backend: { ...backend, variant: profile.variant, revision: profile.revision,
          wheels: profile.wheels.map(({ filename, sha256 }) => ({ filename, sha256 })) },
        execution: { started_at: started, verified_at: new Date().toISOString(), limits, threads: 1, seed: 0 },
        qc: { structural: 'PASS', scientific: 'UNVERIFIED', pose_priors_removed: true },
        outputs: { 'matches.db': { sha256: sha(bytes), bytes: bytes.length },
          'summary.json': { sha256: sha(inventory), bytes: inventory.length } },
      })
      await this.publish(parent, approved, outputName, { 'matches.db': bytes, 'summary.json': inventory, 'receipt.json': receipt },
        signal, async () => {
          authorize()
          for (const input of snapshots) {
            const current = await stat(input.path)
            if (!current || !sameInput(current, input.entry) || await real(input.path) !== input.path) fail('INPUT_CHANGED')
          }
        })
      if (exec.signal.aborted) throw new ColmapError('OUTPUT_COMMITTED', summary.receipt_ref)
      return summary
    } catch (error) {
      if (error instanceof ColmapError) throw error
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
    const held = '/proc/' + process.pid + '/fd/' + root.fd
    let stage: string | undefined
    try {
      if (!sameIdentity(await root.stat({ bigint: true }), approved) || await real(held) !== parent) return fail('PATH_DENIED')
      stage = await mkdtemp(join(held, '.gis-ext-colmap-'))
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
        if (error instanceof ColmapError && error.code === 'OUTPUT_CONFLICT') throw error
      }
      this.uncertain = true
      return fail('OUTCOME_UNKNOWN')
    } finally {
      if (stage && !this.uncertain) await this.remove(stage)
      await root.close()
    }
  }
}

/** Probe the pinned CPU backend before registering the tool, and await worker exit on disposal. */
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
    description: 'Build a verified COLMAP CPU SIFT match database for a registered JPEG set with fixed PINHOLE intrinsics.',
    parameters: {
      dataset_ref: { type: 'string', required: true, description: 'Operator-approved JPEG set and camera configuration' },
      output_name: { type: 'string', required: true, description: 'An unused directory name under Session runs' },
    },
    output: { schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute(args, exec) {
      if (Object.keys(args).length !== 2) return fail('INVALID_REQUEST')
      return runner.execute(args.dataset_ref, args.output_name, exec, backend)
    },
  })
  ctx.effect(() => {
    const unregister = ctx.tools.register(registration)
    return async () => { unregister(); await runner.dispose() }
  })
}
