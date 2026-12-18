import type { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import cgal60 from './backend-cgal60.json' with { type: 'json' }
import backend from './backend-profile.json' with { type: 'json' }
import { capability, limitations, parameters, pluginId, toolName, type AnalyzeArgs } from './contract.ts'
import type { Config, Dataset, Frame } from './index.ts'

const app = dirname(fileURLToPath(import.meta.url))
const files = ['libSFCGAL.so.2.0.0', 'libgmpxx.so.4'] as const
const id = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u
const sha256 = /^[a-f0-9]{64}$/u
const maxInputBytes = 512
const maxOutputBytes = 16_384
const metricLimit = 1_000_000
const decimal = String.raw`(-?(?:0|[1-9]\d{0,6})(?:\.\d{1,9})?)`
const pointWkt = new RegExp(String.raw`^[ \t]*POINT[ \t]+Z[ \t]*\([ \t]*${decimal}[ \t]+${decimal}[ \t]+${decimal}[ \t]*\)[ \t]*(?:\r?\n)?$`, 'u')

const descriptions = {
  INVALID_ARGUMENT: 'Use two registered Point Z objects and an unused output name.',
  PATH_DENIED: 'Use approved assets and the exact writable Session workspace.',
  INPUT_CHANGED: 'The input identity or bytes differ from the registration.',
  UNSUPPORTED_GEOMETRY: 'Use one nonempty, finite metric POINT Z WKT record per input.',
  VERTICAL_REFERENCE_REQUIRED: 'Register a named vertical reference for the local metre frame.',
  CRS_MISMATCH: 'Use points registered in the same local XYZ metre frame.',
  BUDGET_EXCEEDED: 'The approved coordinate, byte or execution budget was exceeded.',
  BACKEND_CHANGED: 'Use the exact SFCGAL and dependency builds selected by the deployment.',
  BACKEND_FAILED: 'The isolated SFCGAL worker did not complete successfully.',
  QC_FAILED: 'The backend output did not pass structural or numerical verification.',
  CANCELLED: 'The call stopped before publication.',
  TIMEOUT: 'The SFCGAL call exceeded its wall-clock limit.',
  OUTPUT_EXISTS: 'Choose an unused output name.',
  RECOVERY_REQUIRED: 'Inspect the retained attempt before retrying.',
  BUSY: 'Wait for the active measurement to finish.',
} as const

type Code = keyof typeof descriptions
class AnalysisError extends Error {
  constructor(readonly code: Code) { super(code + ': ' + descriptions[code]) }
}
function fail(code: Code): never { throw new AnalysisError(code) }
const hash = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')
const json = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n')
const clean = (text: string) => text.trim().length > 0 && text.length <= 400 && !/[\x00-\x1f\x7f]/u.test(text)
const validPath = (path: string) => clean(path) && !/[:\\]/u.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..')
const canonicalRoot = (path: string) => isAbsolute(path) && path === resolve(path) && path !== '/'
const sameIdentity = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameBytes = (a: BigIntStats, b: BigIntStats) => sameIdentity(a, b) && a.nlink === b.nlink
  && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
const safeRealpath = (path: string) => realpath(path).catch(() => undefined)
async function statEntry(path: string) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function readPoint(bytes: Buffer): bigint[] {
  if (bytes.some(value => value > 127)) fail('UNSUPPORTED_GEOMETRY')
  const match = pointWkt.exec(bytes.toString('ascii'))
  if (!match || match[0].length !== bytes.length) fail('UNSUPPORTED_GEOMETRY')
  return match.slice(1).map((value) => {
    const [whole, fraction = ''] = value.replace(/^-/, '').split('.')
    const scale = 1_000_000_000n
    const magnitude = BigInt(whole ?? fail('UNSUPPORTED_GEOMETRY')) * scale + BigInt(fraction.padEnd(9, '0'))
    if (magnitude > BigInt(metricLimit) * scale) fail('BUDGET_EXCEEDED')
    return value.startsWith('-') ? -magnitude : magnitude
  })
}

async function snapshot(path: string, revision: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const entry = await statEntry(path)
  if (!entry?.isFile() || entry.nlink !== 1n || await safeRealpath(path) !== path) fail('PATH_DENIED')
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => fail('PATH_DENIED'))
  try {
    if (await safeRealpath('/proc/self/fd/' + String(fd.fd)) !== path || !sameBytes(entry, await fd.stat({ bigint: true }))) fail('INPUT_CHANGED')
    if (entry.size > maxInputBytes) fail('BUDGET_EXCEEDED')
    const bytes = Buffer.alloc(maxInputBytes + 1)
    let size = 0
    while (size < bytes.length) {
      signal.throwIfAborted()
      const { bytesRead } = await fd.read(bytes, size, bytes.length - size, size)
      if (bytesRead === 0) break
      size += bytesRead
    }
    const read = bytes.subarray(0, size)
    if (size !== Number(entry.size) || !sameBytes(entry, await fd.stat({ bigint: true })) || hash(read) !== revision) fail('INPUT_CHANGED')
    return { bytes: read, entry, coords: readPoint(read) }
  } finally { await fd.close() }
}

const replySchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready') }),
  z.strictObject({ status: z.literal('ok'), distance_m: z.number().nonnegative().max(2 * Math.sqrt(3) * metricLimit) }),
  z.strictObject({ status: z.literal('error'), code: z.enum([
    'BACKEND_CHANGED', 'BACKEND_FAILED', 'UNSUPPORTED_GEOMETRY', 'BUDGET_EXCEEDED', 'QC_FAILED',
  ]) }),
])

/** Run the fixed SFCGAL operation with native cancellation and exclusive publication. */
export class DistanceRunner {
  private readonly profile: typeof backend
  private readonly frames = new Map<string, Frame>()
  private readonly datasets = new Map<string, Dataset>()
  private readonly shutdown = new AbortController()
  private pending?: Promise<unknown>
  private unknownExit = false

  constructor(private readonly ctx: Context, private readonly config: Config) {
    const { workspaceRoot, runtimeRoot, frames, datasets, timeoutMs } = config
    if (process.platform !== 'linux' || process.arch !== 'x64'
      || !(ctx.subprocess instanceof LocalSubprocessRuntime)) fail('BACKEND_CHANGED')
    if (!canonicalRoot(workspaceRoot) || !canonicalRoot(runtimeRoot) || !Number.isInteger(timeoutMs)
      || timeoutMs < 500 || timeoutMs > 10_000 || frames.length < 1 || frames.length > 64
      || datasets.length < 1 || datasets.length > 128) fail('INVALID_ARGUMENT')
    const selected = config.runtimeProfile ?? 'fedora43'
    if (selected !== 'fedora43' && selected !== 'cgal60') fail('BACKEND_CHANGED')
    this.profile = selected === 'cgal60' ? cgal60 : backend
    const rel = relative(workspaceRoot, runtimeRoot)
    if (!rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))) fail('PATH_DENIED')
    for (const frame of frames) {
      if (!id.test(frame.id) || this.frames.has(frame.id) || !clean(frame.source)) fail('INVALID_ARGUMENT')
      if (!clean(frame.verticalReference)
        || /^(?:unknown|undefined|unspecified|none|null|n\/?a|未知|未指定)$/iu.test(frame.verticalReference.trim())) {
        fail('VERTICAL_REFERENCE_REQUIRED')
      }
      this.frames.set(frame.id, { ...frame })
    }
    for (const item of datasets) {
      if (!id.test(item.id) || !id.test(item.objectId) || this.datasets.has(item.id) || !this.frames.has(item.frameRef)
        || !sha256.test(item.revision) || !validPath(item.path) || !item.path.endsWith('.wkt') || !clean(item.source)) fail('INVALID_ARGUMENT')
      this.datasets.set(item.id, { ...item })
    }
  }

  async preflight() {
    for (const root of [this.config.workspaceRoot, this.config.runtimeRoot]) {
      if (await safeRealpath(root) !== root || !(await statEntry(root))?.isDirectory()) fail('PATH_DENIED')
    }
    await Promise.all(['/usr/bin/bwrap', '/usr/bin/python3', '/usr/bin/mv']
      .map(binary => this.ctx.subprocess.resolveExecutable(binary)))
    const stage = await mkdtemp(join(tmpdir(), 'gis-3d-analysis-'))
    try {
      const reply = await this.worker(stage, AbortSignal.timeout(this.config.timeoutMs), true)
      if (reply.status !== 'ready') fail('BACKEND_CHANGED')
    } finally {
      if (!this.unknownExit) await rm(stage, { recursive: true, force: true })
    }
  }

  async dispose() {
    this.shutdown.abort()
    await this.pending?.catch(() => undefined)
  }

  async execute(args: AnalyzeArgs, exec: ToolRunContext) {
    if (this.unknownExit) fail('RECOVERY_REQUIRED')
    if (this.pending) fail('BUSY')
    const pending = this.measure(args, exec)
    this.pending = pending
    try { return await pending }
    finally { delete this.pending }
  }

  private lookup(ref: AnalyzeArgs['model_a']) {
    const item = this.datasets.get(ref.dataset_ref)
    if (!item) fail('PATH_DENIED')
    if (item.revision !== ref.revision) fail('INPUT_CHANGED')
    if (ref.object_ids.length !== 1 || ref.object_ids[0] !== item.objectId) fail('INVALID_ARGUMENT')
    return item
  }

  private async measure(args: AnalyzeArgs, exec: ToolRunContext) {
    const { workspaceRoot, timeoutMs } = this.config
    const session = exec.agent?.session
    if (!session || exec.agent.id !== session.id || session.header.cwd !== workspaceRoot) fail('PATH_DENIED')
    const verifyAccess = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== workspaceRoot
        || policy.mode === 'read-only') fail('PATH_DENIED')
    }
    verifyAccess()
    if (Object.keys(args).some(key => !Object.hasOwn(parameters, key)) || !/^[A-Za-z][A-Za-z0-9_-]{0,79}$/u.test(args.output_dir)
      || !Number.isFinite(args.tolerance_m) || args.tolerance_m < 1e-9 || args.tolerance_m > 1e-3) fail('INVALID_ARGUMENT')
    const left = this.lookup(args.model_a)
    const right = this.lookup(args.model_b)
    const frame = this.frames.get(left.frameRef) ?? fail('CRS_MISMATCH')
    if (left.frameRef !== right.frameRef) fail('CRS_MISMATCH')
    const parent = join(workspaceRoot, 'runs')
    const approved = await statEntry(parent)
    if (!approved?.isDirectory() || await safeRealpath(parent) !== parent) fail('PATH_DENIED')
    if (await statEntry(join(parent, args.output_dir))) fail('OUTPUT_EXISTS')

    const signal = AbortSignal.any([exec.signal, this.shutdown.signal, AbortSignal.timeout(timeoutMs)])
    const started = new Date().toISOString()
    const stage = await mkdtemp(join(tmpdir(), 'gis-3d-analysis-'))
    try {
      const paths = [join(workspaceRoot, left.path), join(workspaceRoot, right.path)] as const
      const a = await snapshot(paths[0], left.revision, signal)
      const b = await snapshot(paths[1], right.revision, signal)
      await Promise.all([
        writeFile(join(stage, 'left.wkt'), a.bytes, { flag: 'wx', mode: 0o400, signal }),
        writeFile(join(stage, 'right.wkt'), b.bytes, { flag: 'wx', mode: 0o400, signal }),
      ])
      const reply = await this.worker(stage, signal, false)
      if (reply.status !== 'ok') fail('QC_FAILED')
      const result = { distance_m: reply.distance_m }
      // Check the C API result using integer nanometre differences. Publish only the backend's measured value.
      const delta = b.coords.map((coordinate, i) => Number(coordinate - (a.coords[i] ?? fail('QC_FAILED'))))
      const control = Math.hypot(...delta) / 1e9
      const error = Math.abs(result.distance_m - control)
      const allowed = Math.min(args.tolerance_m, Math.max(1e-15, control * Number.EPSILON * 4))
      if (error > allowed || (control === 0 && result.distance_m !== 0)) fail('QC_FAILED')
      const coordinates = { frame_ref: frame.id, kind: 'local', axis_order: 'XYZ', units: 'm',
        vertical_reference: frame.verticalReference, source: frame.source }
      const qc = { structural: 'PASS', numerical: 'PASS', scientific: 'UNVERIFIED' } as const
      const identity = { schema_version: '1', operation: 'distance_3d', call_id: String(exec.callId), session_id: String(session.id) } as const
      const resultFile = json({ ...identity, ...result, units: 'm' })
      const qcFile = json({ ...qc, delta_z_m: (delta[2] ?? fail('QC_FAILED')) / 1e9, error_m: error, allowed_error_m: allowed, tolerance_m: args.tolerance_m })
      const dir = 'runs/' + args.output_dir
      const inputs = [left, right].map(({ id, revision, objectId, source }, index) => ({
        id, sha256: revision, object_id: objectId, source, bytes: (index === 0 ? a : b).bytes.length, format: 'OGC-WKT-PointZ',
      }))
      const receipt = json({
        ...identity, plugin: pluginId, plugin_version: '0.1.0', tool: toolName, capability, backend: this.profile, coordinates, inputs,
        execution: { state: 'completed', exit_code: 0, started_at: started, verified_at: new Date().toISOString(),
          timeout_ms: timeoutMs, memory_bytes: 384 * 1024 * 1024, cpu_seconds: 2,
          max_input_bytes_per_point: maxInputBytes, max_output_bytes: maxOutputBytes, workers: 1 },
        outputs: { 'result.json': hash(resultFile), 'qc.json': hash(qcFile) }, qc, limitations,
      })
      await this.publish(parent, approved, args.output_dir, { 'result.json': resultFile, 'qc.json': qcFile, 'receipt.json': receipt }, signal, async () => {
        verifyAccess()
        for (const [i, value] of [a, b].entries()) {
          const path = paths[i] ?? fail('QC_FAILED')
          const current = await statEntry(path)
          if (!current || !sameBytes(current, value.entry) || await safeRealpath(path) !== path) fail('INPUT_CHANGED')
        }
      })
      return { ...identity, ok: true as const, output_artifact_ref: dir, result, qc, limitations: [...limitations], receipt_ref: dir + '/receipt.json' }
    } catch (error) {
      if (this.unknownExit) fail('RECOVERY_REQUIRED')
      if (signal.aborted) fail(exec.signal.aborted || this.shutdown.signal.aborted ? 'CANCELLED' : 'TIMEOUT')
      if (error instanceof AnalysisError) throw error
      fail('QC_FAILED')
    } finally {
      if (!this.unknownExit) await this.remove(stage)
    }
  }

  private async remove(path: string) {
    await rm(path, { recursive: true, force: true }).catch(() => {
      this.ctx.logger.warn('3D analysis could not remove private staging')
    })
  }

  private async publish(parent: string, approved: BigIntStats, output: string,
    data: Record<string, Buffer>, signal: AbortSignal, verify: () => Promise<void>) {
    let remaining = maxOutputBytes
    const root = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    const held = `/proc/${process.pid}/fd/${root.fd}`
    let staged: string | undefined
    try {
      if (!sameIdentity(await root.stat({ bigint: true }), approved) || await safeRealpath(held) !== parent) fail('PATH_DENIED')
      staged = await mkdtemp(join(held, '.gis-3d-analysis-'))
      const directory = await statEntry(staged) ?? fail('QC_FAILED')
      for (const [name, bytes] of Object.entries(data)) {
        remaining -= bytes.length
        if (remaining < 0) fail('BUDGET_EXCEEDED')
        const path = join(staged, name)
        await writeFile(path, bytes, { flag: 'wx', mode: 0o600, signal })
        if (!(await readFile(path, { signal })).equals(bytes)) fail('QC_FAILED')
      }
      const target = join(held, output)
      await verify()
      if (await safeRealpath(held) !== parent) fail('PATH_DENIED')
      if (await statEntry(target)) fail('OUTPUT_EXISTS')
      signal.throwIfAborted()
      // Once publication starts, settle its effect before reporting cancellation.
      try {
        const done = await this.runLocal(['/usr/bin/mv', '--no-copy', '--update=none-fail', '-T', '--', staged, target],
          parent, AbortSignal.timeout(this.config.timeoutMs))
        const placed = await statEntry(target)
        if (done.exitCode === 0 && placed?.isDirectory() && sameIdentity(directory, placed)
          && await safeRealpath(held) === parent) return
        if (done.exitCode !== 0 && placed && !sameIdentity(directory, placed)) fail('OUTPUT_EXISTS')
      } catch (error) {
        if (error instanceof AnalysisError && error.code === 'OUTPUT_EXISTS') throw error
      }
      this.unknownExit = true
      fail('RECOVERY_REQUIRED')
    } finally {
      if (staged && !this.unknownExit) await this.remove(staged)
      await root.close()
    }
  }

  private async worker(stage: string, signal: AbortSignal, probe: boolean) {
    for (const name of files) {
      const path = join(this.config.runtimeRoot, name)
      if (await safeRealpath(path) !== path || !(await statEntry(path))?.isFile()) fail('BACKEND_CHANGED')
    }
    const argv = [
      '/usr/bin/bwrap', '--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      '--dev', '/dev', '--proc', '/proc', '--dir', '/app', '--dir', '/approved', '--ro-bind', stage, '/input',
      '--ro-bind', join(app, 'backend.py'), '/app/backend.py',
      '--ro-bind', join(app, this.profile === cgal60 ? 'backend-cgal60.json' : 'backend-profile.json'), '/app/backend-profile.json',
      ...files.flatMap(name => ['--ro-bind', join(this.config.runtimeRoot, name), '/approved/' + name]),
      '--clearenv', '--setenv', 'LC_ALL', 'C', '--setenv', 'OMP_NUM_THREADS', '1', '--chdir', '/input',
      '/usr/bin/python3', '-I', '-S', '-B', '/app/backend.py', ...(probe ? ['--probe'] : []),
    ]
    const { exitCode, stdout } = await this.runLocal(argv, stage, signal)
    signal.throwIfAborted()
    if (exitCode !== 0) fail('BACKEND_FAILED')
    const parsed = replySchema.safeParse(JSON.parse(stdout))
    if (!parsed.success) fail('QC_FAILED')
    if (parsed.data.status === 'error') fail(parsed.data.code)
    return parsed.data
  }

  private async runLocal(argv: string[], cwd: string, signal: AbortSignal) {
    const handle = this.ctx.subprocess.spawn({ argv, cwd, signal, graceMs: 100, env: {},
      stdio: { stdin: 'ignore', stdout: { maxBytes: 2048 }, stderr: { maxBytes: 4096 } } })
    const [done, exited] = await Promise.allSettled([handle.done, handle.waitForExit()])
    if (exited.status !== 'fulfilled' || !exited.value) {
      handle.terminate()
      this.unknownExit = true
      fail('RECOVERY_REQUIRED')
    }
    const stream = handle.collected.stdout?.readFrom(0)
    if (done.status !== 'fulfilled' || !stream || stream.lossy) {
      signal.throwIfAborted()
      fail('BACKEND_FAILED')
    }
    return { exitCode: done.value.exitCode, stdout: stream.text }
  }
}
