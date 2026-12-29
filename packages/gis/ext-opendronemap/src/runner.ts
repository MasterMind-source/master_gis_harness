import { SandboxError, pinnedPath, usesOci, runStaged, publishArtifacts } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'

import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import profile from './backend-profile.json' with { type: 'json' }
import { pluginId, toolName, type InspectRequest } from './contract.ts'
import type { Config, Dataset } from './index.ts'
import { admittedRequest, resolveRecipe, sameRecipe } from './recipes.ts'

const app = dirname(fileURLToPath(import.meta.url))
const limits = profile.limits
const { recipeCpuSeconds: _cpu, recipeFileBytes: _file, recipeOutputBytes: _output, ...legacyLimits } = limits

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const json = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n')
const codeText = {
  ASSET_SNAPSHOT_DRIFT: 'Choose an available immutable recipe snapshot.',
  CAPABILITY_NOT_APPROVED: 'Choose a declared OpenDroneMap recipe.',
  INVALID_PARAMETERS: 'Use bounded parameters declared by the OpenDroneMap recipe.',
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
const productsByRecipe = new Map([
  ['orthophoto', 'orthophoto.tif'], ['dsm', 'dsm.tif'], ['dtm', 'dtm.tif'], ['dense_pointcloud', 'pointcloud.laz'],
  ['textured_model', 'textured-model.zip'], ['quality_report', 'report.pdf'],
])
const results = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), version: z.literal(profile.version) }),
  z.strictObject({ status: z.literal('error'), code: z.enum(Object.keys(codeText) as [Code, ...Code[]]) }),
  z.strictObject({ status: z.literal('ok'), recipe: z.unknown(), argv: z.array(z.string().max(128)).max(20),
    total_pixels: z.number().int().positive().max(limits.maxTotalPixels),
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
    if (await pinnedPath(fd, path) !== path || !sameBytes(entry, await fd.stat({ bigint: true }))) fail('INPUT_CHANGED')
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
    const { workspaceRoot, runtimeRoot, datasets, timeoutMs, recipeTimeoutMs } = config

    if (!canonicalRoot(workspaceRoot) || !canonicalRoot(runtimeRoot)
      || contains(workspaceRoot, runtimeRoot) || contains(runtimeRoot, workspaceRoot)) fail('PATH_DENIED')
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 30_000
      || (recipeTimeoutMs !== undefined && (!Number.isSafeInteger(recipeTimeoutMs) || recipeTimeoutMs < 1000 || recipeTimeoutMs > 180_000))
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

    this.workerSha256 = sha(await readFile(join(app, 'backend.py')))
    const stage = await mkdtemp(join(tmpdir(), 'gis-ext-opendronemap-'))
    try {
      const reply = await this.worker(stage, AbortSignal.timeout(this.config.timeoutMs))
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
    if (!admittedRequest(args)) fail('INVALID_DATASET')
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
    const selected = await resolveRecipe(args, this.config.assetRegistryRoot)
    const operation = selected.identity.algorithm
    const wallMs = operation === 'dataset' ? timeoutMs : this.config.recipeTimeoutMs ?? timeoutMs
    const signal = AbortSignal.any([exec.signal, this.shutdown.signal, AbortSignal.timeout(wallMs)])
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
      const output = join(stage, 'output')
      await mkdir(output, { mode: 0o700 })
      for (const [file, data] of Object.entries(selected.files)) {
        await writeFile(join(stage, file), data, { flag: 'wx', mode: 0o400, signal })
      }
      const reply = await this.worker(stage, signal, selected)
      if (reply.status !== 'ok' || reply.images.length !== inputs.length
        || reply.images.some((image, i) => image.name !== inputs[i]?.name || image.width * image.height > limits.maxImagePixels)
        || reply.total_pixels !== reply.images.reduce((sum, image) => sum + image.width * image.height, 0)) fail('BACKEND_RESULT_MISMATCH')
      if (!sameRecipe(selected.identity, reply.recipe)) fail('ASSET_SNAPSHOT_DRIFT')
      const dir = 'runs/' + args.output_name
      const backend = {
        name: 'OpenDroneMap', version: profile.version, revision: profile.revision, image_digest: profile.image_digest,
        variant: profile.variant, worker_sha256: this.workerSha256,
        profile_sha256: sha(await readFile(join(app, 'backend-profile.json'))),
      }
      const artifact = productsByRecipe.get(operation)
      const returned = await readdir(output)
      if (artifact ? returned.length !== 1 || returned[0] !== artifact : returned.length > 0) fail('QC_FAILED')
      const summary = {
        ...(selected.legacy ? { schema_id: 'gis-harness/odm-dataset-result@1.0' as const, operation: 'dataset' as const }
          : { schema_id: 'gis-harness/odm-recipe-result@1.0' as const, operation, ...selected.identity,
            ...(artifact && { artifact_ref: dir + '/' + artifact }) }),
        status: 'SUCCEEDED',
        call_id: String(exec.callId), session_id: String(session.id), dataset_ref: dataset.id,
        odm_version: profile.version, image_count: inputs.length, total_pixels: reply.total_pixels,
        dataset_artifact_ref: dir + '/dataset.json', receipt_ref: dir + '/receipt.json', scientific_validation: 'UNVERIFIED',
      } as const
      const products: Record<string, Buffer> = {
        'dataset.json': json({ ...summary, images: reply.images, qc: { structural: 'PASS', scientific: 'UNVERIFIED' } }),
      }
      if (artifact) {
        const stat = await statEntry(join(output, artifact))
        if (!stat?.isFile() || stat.nlink !== 1n || stat.size < 1n || stat.size > limits.recipeFileBytes) fail('QC_FAILED')
        products[artifact] = await readFile(join(output, artifact), { signal })
      }
      const receipt = json({
        schema_id: selected.legacy ? 'gis-harness/odm-dataset-receipt@1.0' : 'gis-harness/odm-recipe-receipt@1.0', plugin: pluginId, plugin_version: '0.2.0', tool: toolName,
        operation, ...(!selected.legacy && { ...selected.identity, parameters: selected.job.parameters }),
        call_id: summary.call_id, session_id: summary.session_id, dataset_ref: dataset.id,
        source: dataset.source, license: dataset.license, inputs: inputs.map(({ ref, sha256, bytes, name }) => ({ ref, sha256,
          bytes, name })),
        backend, returned: inputs.length, truncated: false,
        execution: { state: 'completed', exit_code: 0, started_at: started, verified_at: new Date().toISOString(),
          timeout_ms: wallMs, limits: selected.legacy ? legacyLimits : limits, argv: reply.argv },
        outputs: Object.fromEntries(Object.entries(products).map(([name, bytes]) => [name, { sha256: sha(bytes), bytes: bytes.length, ...(!selected.legacy && { path: dir + '/' + name }) }])),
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
      if (SandboxError.requiresInspection(error)) {
        this.unknownExit = true
        throw error
      }
      if (this.unknownExit) fail('OUTCOME_UNKNOWN')
      if (error instanceof SandboxError && error.code !== 'CANCELLED') throw error
      if (signal.aborted) fail(exec.signal.aborted || this.shutdown.signal.aborted ? 'CANCELLED' : 'TIMEOUT')
      throw error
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
    const budget = Object.keys(products).length > 2 ? limits.recipeOutputBytes : limits.outputBytes
    if (Object.values(products).reduce((n, file) => n + file.length, 0) > budget) fail('QC_FAILED')
    await publishArtifacts(parent, output, products, signal, verify, approved)
  }

  private async verifyRuntime() {
    if (usesOci()) return
    const runtime = this.config.runtimeRoot
    if (await safeRealpath(runtime) !== runtime || !(await statEntry(runtime))?.isDirectory()) fail('BACKEND_UNAVAILABLE')
    for (const [name, expected] of Object.entries(profile.runtime_files)) {
      const path = join(runtime, name)
      if (await safeRealpath(path) !== path || !(await statEntry(path))?.isFile()
        || sha(await readFile(path)) !== expected) fail('BACKEND_UNAVAILABLE')
    }
  }

  private async worker(stage: string, signal: AbortSignal, selected?: Awaited<ReturnType<typeof resolveRecipe>>) {
    const stdout = await runStaged({ deployment: { kind: 'code', root: this.config.runtimeRoot },
      checks: Object.fromEntries(Object.entries(profile.runtime_files).map(([p, hash]) => ['/' + p, hash])),
      worker: join(app, 'backend.py'), root: stage,
      probe: selected === undefined, stdoutBytes: limits.stdoutBytes, cwd: 'input',
      ...(selected && { exclude: [join(stage, 'output')], output: join(stage, 'output'),
        outputBytes: selected.identity.algorithm === 'dataset' ? limits.outputBytes : limits.recipeOutputBytes,
        request: { recipe: selected.job } }) }, signal)
    signal.throwIfAborted()
    let json: unknown
    try { json = JSON.parse(stdout) }
    catch (_error) { fail('QC_FAILED') }
    const reply = results.safeParse(json)
    if (!reply.success) fail('QC_FAILED')
    if (reply.data.status === 'error') fail(reply.data.code)
    return reply.data
  }

}
