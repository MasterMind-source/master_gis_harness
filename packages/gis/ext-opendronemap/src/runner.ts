import type { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import profile from './backend-profile.json' with { type: 'json' }
import { parameters, pluginId, toolName, type InspectRequest } from './contract.ts'
import type { Config, Dataset } from './index.ts'

const app = dirname(fileURLToPath(import.meta.url))
const limits = profile.limits
const appFiles = ['backend.py', 'backend-profile.json'] as const
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const json = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n')
const codeText = {
  INVALID_DATASET: 'Choose an approved dataset with unique bounded JPEG images and valid attribution.',
  PATH_DENIED: 'Use an approved dataset in the writable Session workspace.',
  INPUT_CHANGED: 'Use the approved image revisions and unchanged source files.',
  INPUT_SELECTION_MISMATCH: 'Reconcile the selected JPEG paths and SHA-256 digests with the approved dataset before retrying.',
  LIMIT_EXCEEDED: 'Keep images, pixels and output within the configured budgets.',
  UNSUPPORTED_IMAGE: 'Use readable single-image RGB or grayscale JPEG files.',
  BACKEND_UNAVAILABLE: 'Use the provisioned OpenDroneMap 3.6.2 runtime matching the approved build.',
  BACKEND_FAILED: 'The isolated ODM dataset stage failed.',
  BACKEND_RESULT_MISMATCH: 'ODM did not accept exactly the approved images and dimensions.',
  QC_FAILED: 'The dataset inventory or receipt did not pass readback checks.',
  OUTPUT_CONFLICT: 'Choose an unused output name.',
  CANCELLED: 'The call stopped before publication.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
  TIMEOUT: 'The ODM dataset stage exceeded its wall-clock limit.',
  OUTCOME_UNKNOWN: 'Inspect the retained attempt before retrying.',
  BUSY: 'Wait for the active dataset inspection to finish.',
} as const

type Code = keyof typeof codeText
class DatasetError extends Error {
  constructor(readonly code: Code, receipt?: string) {
    super(code + ': ' + codeText[code] + (receipt ? ' ' + receipt : ''))
  }
}
function fail(code: Code): never { throw new DatasetError(code) }

const digest = /^[0-9a-f]{64}$/u
const datasetId = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u
const photoPath = /^assets\/(?:[a-z0-9][a-z0-9_.-]{0,79}\/){0,5}[a-z0-9][a-z0-9_.-]{0,74}\.jpe?g$/iu
const safeText = (value: string) => value.trim().length > 0 && value.length <= 512 && !/[\x00-\x1f\x7f]/u.test(value)
const results = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), version: z.literal(profile.version) }),
  z.strictObject({ status: z.literal('error'), code: z.enum(Object.keys(codeText) as [Code, ...Code[]]) }),
  z.strictObject({ status: z.literal('ok'), total_pixels: z.number().int().positive().max(limits.maxTotalPixels),
    images: z.array(z.strictObject({ name: z.string().regex(/^frame-[0-9]{3}\.jpg$/u),
      width: z.number().int().positive(), height: z.number().int().positive() })).min(limits.minImages).max(limits.maxImages) }),
])

const safeRealpath = (path: string) => realpath(path).catch(() => undefined)
const canonicalRoot = (path: string) => isAbsolute(path) && path === resolve(path) && path !== '/'
const contains = (parent: string, child: string) => {
  const rel = relative(parent, child)
  return !rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
}
const sameIdentity = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameBytes = (a: BigIntStats, b: BigIntStats) => sameIdentity(a, b) && a.nlink === b.nlink
  && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
async function statEntry(path: string) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function snapshot(workspace: string, ref: { ref: string; sha256: string }, limit: number, signal: AbortSignal) {
  signal.throwIfAborted()
  const path = join(workspace, ref.ref)
  const entry = await statEntry(path)
  if (!entry?.isFile() || entry.nlink !== 1n || await safeRealpath(path) !== path) fail('PATH_DENIED')
  if (entry.size > limit) fail('LIMIT_EXCEEDED')
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => fail('PATH_DENIED'))
  try {
    if (await safeRealpath('/proc/self/fd/' + String(fd.fd)) !== path || !sameBytes(entry, await fd.stat({ bigint: true }))) fail('INPUT_CHANGED')
    const bytes = Buffer.alloc(Number(entry.size) + 1)
    let size = 0
    while (size < bytes.length) {
      signal.throwIfAborted()
      const { bytesRead } = await fd.read(bytes, size, bytes.length - size, size)
      if (bytesRead === 0) break
      size += bytesRead
    }
    const body = bytes.subarray(0, size)
    if (size !== Number(entry.size) || !sameBytes(entry, await fd.stat({ bigint: true })) || sha(body) !== ref.sha256) fail('INPUT_CHANGED')
    return { body, entry, path, ref: { ...ref, bytes: size } }
  } finally { await fd.close() }
}

const stagedName = (i: number) => 'frame-' + String(i + 1).padStart(3, '0') + '.jpg'

/** Execute one dataset stage at a time and publish one inventory and receipt directory. */
export class DatasetRunner {
  private readonly datasets = new Map<string, Dataset>()
  private readonly shutdown = new AbortController()
  private pending?: Promise<unknown>
  private unknownExit = false
  private workerSha256 = ''

  constructor(private readonly ctx: Context, private readonly config: Config) {
    const { workspaceRoot, runtimeRoot, datasets, timeoutMs } = config
    if (process.platform !== 'linux' || process.arch !== 'x64'
      || !(ctx.subprocess instanceof LocalSubprocessRuntime)) fail('BACKEND_UNAVAILABLE')
    if (!canonicalRoot(workspaceRoot) || !canonicalRoot(runtimeRoot)
      || contains(workspaceRoot, runtimeRoot) || contains(runtimeRoot, workspaceRoot)) fail('PATH_DENIED')
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 30_000
      || datasets.length < 1 || datasets.length > 64) fail('INVALID_DATASET')
    for (const dataset of datasets) {
      if (!datasetId.test(dataset.id) || this.datasets.has(dataset.id) || !safeText(dataset.source) || !safeText(dataset.license)
        || dataset.images.length < limits.minImages || dataset.images.length > limits.maxImages
        || dataset.images.some(image => !photoPath.test(image.path) || !digest.test(image.sha256))
        || new Set(dataset.images.map(image => image.path)).size !== dataset.images.length
        || new Set(dataset.images.map(image => image.sha256)).size !== dataset.images.length) fail('INVALID_DATASET')
      this.datasets.set(dataset.id, { ...dataset, images: dataset.images.map(image => ({ ...image })) })
    }
  }

  async preflight() {
    const { workspaceRoot } = this.config
    if (await safeRealpath(workspaceRoot) !== workspaceRoot || !(await statEntry(workspaceRoot))?.isDirectory()) fail('PATH_DENIED')
    await this.verifyRuntime()
    await Promise.all(['/usr/bin/bwrap', '/usr/bin/mv'].map(binary => this.ctx.subprocess.resolveExecutable(binary)))
    this.workerSha256 = sha(await readFile(join(app, 'backend.py')))
    const stage = await mkdtemp(join(tmpdir(), 'gis-ext-opendronemap-'))
    try {
      const reply = await this.worker(stage, AbortSignal.timeout(this.config.timeoutMs), true)
      if (reply.status !== 'ready') fail('BACKEND_UNAVAILABLE')
    } finally {
      if (!this.unknownExit) await this.remove(stage)
    }
  }

  async dispose() {
    this.shutdown.abort()
    await this.pending?.catch(() => undefined)
  }

  async execute(args: InspectRequest, exec: ToolRunContext) {
    if (this.unknownExit) fail('OUTCOME_UNKNOWN')
    if (this.pending) fail('BUSY')
    const pending = this.inspect(args, exec)
    this.pending = pending
    try {
      const result = await pending
      if (exec.signal.aborted) throw new DatasetError('OUTPUT_COMMITTED', result.receipt_ref)
      return result
    } finally { delete this.pending }
  }

  private async inspect(args: InspectRequest, exec: ToolRunContext) {
    const { workspaceRoot, timeoutMs } = this.config
    const session = exec.agent?.session
    if (!session || exec.agent.id !== session.id || session.header.cwd !== workspaceRoot) fail('PATH_DENIED')
    const verifyAccess = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== workspaceRoot
        || policy.mode === 'read-only') fail('PATH_DENIED')
    }
    verifyAccess()
    if (Object.keys(args).some(key => !Object.hasOwn(parameters, key))
      || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(args.output_name)) fail('INVALID_DATASET')
    const dataset = this.datasets.get(args.dataset_ref)
    if (!dataset) fail('PATH_DENIED')
    if (args.expected_inputs !== undefined) {
      const expected = args.expected_inputs
      if (expected.length !== dataset.images.length) fail('INPUT_SELECTION_MISMATCH')
      const expectedHashes = new Map(expected.map(({ path, sha256 }) => [path, sha256]))
      if (expectedHashes.size !== expected.length || dataset.images.some(image => expectedHashes.get(image.path) !== image.sha256)) {
        fail('INPUT_SELECTION_MISMATCH')
      }
    }
    const parent = join(workspaceRoot, 'runs')
    const approved = await statEntry(parent)
    if (!approved?.isDirectory() || await safeRealpath(parent) !== parent) fail('PATH_DENIED')
    if (await statEntry(join(parent, args.output_name))) fail('OUTPUT_CONFLICT')
    const signal = AbortSignal.any([exec.signal, this.shutdown.signal, AbortSignal.timeout(timeoutMs)])
    const started = new Date().toISOString()
    const stage = await mkdtemp(join(tmpdir(), 'gis-ext-opendronemap-'))
    try {
      await mkdir(join(stage, 'images'), { mode: 0o700 })
      const inputs: { path: string; entry: BigIntStats; ref: string; sha256: string; bytes: number; name: string }[] = []
      let remaining = limits.maxInputBytes
      for (const [i, image] of dataset.images.entries()) {
        const input = await snapshot(workspaceRoot, { ref: image.path, sha256: image.sha256 },
          Math.min(remaining, limits.maxImageBytes), signal)
        const name = stagedName(i)
        await writeFile(join(stage, 'images', name), input.body, { mode: 0o400, flag: 'wx', signal })
        remaining -= input.body.length
        inputs.push({ path: input.path, entry: input.entry, ...input.ref, name })
      }
      const reply = await this.worker(stage, signal)
      if (reply.status !== 'ok' || reply.images.length !== inputs.length
        || reply.images.some((image, i) => image.name !== inputs[i]?.name || image.width * image.height > limits.maxImagePixels)
        || reply.total_pixels !== reply.images.reduce((sum, image) => sum + image.width * image.height, 0)) fail('BACKEND_RESULT_MISMATCH')
      const dir = 'runs/' + args.output_name
      const backend = {
        name: 'OpenDroneMap', version: profile.version, revision: profile.revision, image_digest: profile.image_digest,
        variant: profile.variant, worker_sha256: this.workerSha256,
        profile_sha256: sha(await readFile(join(app, 'backend-profile.json'))),
      }
      const summary = {
        schema_id: 'gis-harness/odm-dataset-result@1.0', status: 'SUCCEEDED', operation: 'dataset',
        call_id: String(exec.callId), session_id: String(session.id), dataset_ref: dataset.id,
        odm_version: profile.version, image_count: inputs.length, total_pixels: reply.total_pixels,
        dataset_artifact_ref: dir + '/dataset.json', receipt_ref: dir + '/receipt.json', scientific_validation: 'UNVERIFIED',
      } as const
      const products = {
        'dataset.json': json({ ...summary, images: reply.images, qc: { structural: 'PASS', scientific: 'UNVERIFIED' } }),
      }
      const receipt = json({
        schema_id: 'gis-harness/odm-dataset-receipt@1.0', plugin: pluginId, plugin_version: '0.2.0', tool: toolName,
        operation: 'dataset', call_id: summary.call_id, session_id: summary.session_id, dataset_ref: dataset.id,
        source: dataset.source, license: dataset.license, inputs: inputs.map(({ ref, sha256, bytes, name }) => ({ ref, sha256,
          bytes, name })),
        backend, returned: inputs.length, truncated: false,
        execution: { state: 'completed', exit_code: 0, started_at: started, verified_at: new Date().toISOString(),
          timeout_ms: timeoutMs, limits, argv: ['--project-path', '/tmp/datasets', 'survey', '--end-with', 'dataset', '--max-concurrency', '1'] },
        outputs: Object.fromEntries(Object.entries(products).map(([name, bytes]) => [name, { sha256: sha(bytes), bytes: bytes.length }])),
      })
      await this.publish(parent, approved, args.output_name, { ...products, 'receipt.json': receipt }, signal, async () => {
        verifyAccess()
        for (const input of inputs) {
          const current = await statEntry(input.path)
          if (!current || !sameBytes(current, input.entry) || await safeRealpath(input.path) !== input.path) fail('INPUT_CHANGED')
        }
      })
      return summary
    } catch (error) {
      if (this.unknownExit) fail('OUTCOME_UNKNOWN')
      if (signal.aborted) fail(exec.signal.aborted || this.shutdown.signal.aborted ? 'CANCELLED' : 'TIMEOUT')
      if (error instanceof DatasetError) throw error
      fail('QC_FAILED')
    } finally {
      if (!this.unknownExit) await this.remove(stage)
    }
  }

  private async remove(path: string) {
    await rm(path, { recursive: true, force: true }).catch(() => {
      this.ctx.logger.warn('ODM dataset inspection could not remove private staging')
    })
  }

  private async publish(parent: string, approved: BigIntStats, output: string,
    products: Record<string, Buffer>, signal: AbortSignal, verify: () => Promise<void>) {
    let remaining = limits.outputBytes
    const root = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    const held = `/proc/${process.pid}/fd/${root.fd}`
    let staged: string | undefined
    try {
      if (!sameIdentity(await root.stat({ bigint: true }), approved) || await safeRealpath(held) !== parent) fail('PATH_DENIED')
      staged = await mkdtemp(join(held, '.gis-ext-opendronemap-'))
      const directory = await statEntry(staged) ?? fail('BACKEND_RESULT_MISMATCH')
      for (const [name, bytes] of Object.entries(products)) {
        remaining -= bytes.length
        if (remaining < 0) fail('LIMIT_EXCEEDED')
        const path = join(staged, name)
        await writeFile(path, bytes, { flag: 'wx', mode: 0o600, signal })
        if (!(await readFile(path, { signal })).equals(bytes)) fail('QC_FAILED')
      }
      const target = join(held, output)
      await verify()
      if (await safeRealpath(held) !== parent) fail('PATH_DENIED')
      if (await statEntry(target)) fail('OUTPUT_CONFLICT')
      signal.throwIfAborted()
      // Wait for the exclusive rename once it has started, even if the call is cancelled.
      try {
        const done = await this.runLocal(['/usr/bin/mv', '--no-copy', '--update=none-fail', '-T', '--', staged, target],
          parent, AbortSignal.timeout(this.config.timeoutMs))
        const placed = await statEntry(target)
        if (done.exitCode === 0 && placed?.isDirectory() && sameIdentity(directory, placed)
          && await safeRealpath(held) === parent) return
        if (done.exitCode !== 0 && placed && !sameIdentity(directory, placed)) fail('OUTPUT_CONFLICT')
      } catch (error) {
        if (error instanceof DatasetError && error.code === 'OUTPUT_CONFLICT') throw error
      }
      this.unknownExit = true
      fail('OUTCOME_UNKNOWN')
    } finally {
      if (staged && !this.unknownExit) await this.remove(staged)
      await root.close()
    }
  }

  private async verifyRuntime() {
    const runtime = this.config.runtimeRoot
    if (await safeRealpath(runtime) !== runtime || !(await statEntry(runtime))?.isDirectory()) fail('BACKEND_UNAVAILABLE')
    for (const [name, expected] of Object.entries(profile.runtime_files)) {
      const path = join(runtime, name)
      if (await safeRealpath(path) !== path || !(await statEntry(path))?.isFile()
        || sha(await readFile(path)) !== expected) fail('BACKEND_UNAVAILABLE')
    }
  }

  private async worker(stage: string, signal: AbortSignal, probe = false) {
    await this.verifyRuntime()
    const argv = [
      '/usr/bin/bwrap', '--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
      '--ro-bind', this.config.runtimeRoot, '/', '--dev', '/dev', '--proc', '/proc',
      '--size', String(limits.tmpBytes), '--tmpfs', '/tmp',
      '--size', String(limits.scratchBytes), '--tmpfs', '/tmp/datasets', '--dir', '/tmp/adapter',
      '--ro-bind', stage, '/tmp/inputs',
      ...appFiles.flatMap(name => ['--ro-bind', join(app, name), '/tmp/adapter/' + name]),
      '--clearenv', '--setenv', 'LC_ALL', 'C.UTF-8', '--setenv', 'HOME', '/tmp',
      '--setenv', 'PATH', '/code/venv/bin:/usr/local/bin:/usr/bin:/bin',
      '--setenv', 'PYTHONPATH', '/code/SuperBuild/install/local/lib/python3.12/dist-packages:/code/SuperBuild/install/lib/python3.12/dist-packages:/code/SuperBuild/install/bin/opensfm',
      '--setenv', 'LD_LIBRARY_PATH', '/code/SuperBuild/install/lib',
      '--setenv', 'PDAL_DRIVER_PATH', '/code/SuperBuild/install/bin',
      '--setenv', 'OPENBLAS_NUM_THREADS', '1', '--setenv', 'OMP_NUM_THREADS', '1', '--setenv', 'MKL_NUM_THREADS', '1',
      '--chdir', '/code', '/code/venv/bin/python3', '-I', '-B', '/tmp/adapter/backend.py', ...(probe ? ['--probe'] : []),
    ]
    const { exitCode, stdout } = await this.runLocal(argv, stage, signal)
    signal.throwIfAborted()
    if (exitCode !== 0) fail('BACKEND_FAILED')
    const reply = results.safeParse(JSON.parse(stdout))
    if (!reply.success) fail('QC_FAILED')
    if (reply.data.status === 'error') fail(reply.data.code)
    return reply.data
  }

  private async runLocal(argv: string[], cwd: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const handle = this.ctx.subprocess.spawn({ argv, cwd, signal, graceMs: 100, env: {},
      stdio: { stdin: 'ignore', stdout: { maxBytes: limits.stdoutBytes }, stderr: { maxBytes: 4096 } } })
    const [done, exited] = await Promise.allSettled([handle.done, handle.waitForExit()])
    if (exited.status !== 'fulfilled' || !exited.value) {
      handle.terminate()
      this.unknownExit = true
      fail('OUTCOME_UNKNOWN')
    }
    const stream = handle.collected.stdout?.readFrom(0)
    if (done.status !== 'fulfilled' || !stream || stream.lossy) {
      signal.throwIfAborted()
      fail('BACKEND_FAILED')
    }
    return { exitCode: done.value.exitCode, stdout: stream.text }
  }
}
