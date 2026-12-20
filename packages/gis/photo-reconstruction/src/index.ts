/** Owns the bounded CPU preparation of posed photographs for MVS. */
import { SandboxError, pinnedPath, runStaged, publishArtifacts } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'
import schema from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-sandbox-policy'

import { defineTool, type ParameterPropertySpec, type ToolRunContext, type ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import profile from './backend-profile.json' with { type: 'json' }

export const name = 'gis-photo-reconstruction'
export const inject = ['tools', 'sessions', 'sandboxPolicy']
const tool = 'photo.prepare_mvs'

/** Ports for the operator-approved dataset and checked workspace publication. */
export const workflowContract = {
  toolName: tool, contractVersion: '1',
  inputs: [{ name: 'dataset_ref', dataType: 'approved-colmap-dataset', crsPolicy: 'not_spatial', unitPolicy: 'unitless', required: true }],
  outputs: [{ name: 'workspace_ref', dataType: 'colmap-mvs-workspace', crsPolicy: 'not_spatial', unitPolicy: 'unitless' }],
  sideEffects: 'workspace_write', authScope: 'workspace', resourceClass: 'photogrammetry', idempotent: false,
} as const

const recipe = 'colmap_mvs_preparation_v1'
const app = dirname(fileURLToPath(import.meta.url))
const limits = profile.limits
const safeId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u
const jpegRef = /^assets\/(?:[a-z0-9][a-z0-9_.-]{0,79}\/){0,5}[a-z0-9][a-z0-9_.-]{0,74}\.jpe?g$/iu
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
const modelFiles = { cameras: 'cameras.txt', images: 'images.txt', points3D: 'points3D.txt' } as const
const sparseFiles = ['cameras.txt', 'frames.txt', 'images.txt', 'points3D.txt', 'rigs.txt']
const jpegName = /^[a-z0-9][a-z0-9_.-]{0,74}\.jpe?g$/iu
const modelRef = /^assets\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){1,5}(?:cameras|images|points3D)\.txt$/u
const errorText = {
  BACKEND_UNAVAILABLE: 'Provision the pinned Linux CPU wheels and CPython 3.14.',
  BACKEND_FAILED: 'The isolated CPU COLMAP worker failed.',
  PATH_DENIED: 'Use an approved posed dataset in the writable Session workspace.',
  INVALID_REQUEST: 'Choose a registered posed dataset and a new output name.',
  INVALID_IMAGE: 'Provide bounded 8-bit JPEG images that match the model dimensions.',
  INVALID_MODEL: 'Provide a complete single-sensor COLMAP text model with valid poses and reciprocal tracks.',
  INPUT_CHANGED: 'Restore the approved input file revisions before retrying.',
  LIMIT_EXCEEDED: 'An input or generated workspace exceeded the recipe limits.',
  OUTPUT_CONFLICT: 'Choose an unused output name.',
  OUTPUT_QC_FAILED: 'The prepared workspace or receipt did not pass readback checks.',
  BUSY: 'Wait for the active preparation call to finish.',
  TIMEOUT: 'The CPU preparation deadline expired before publication.',
  CANCELLED: 'The CPU preparation call stopped before publication.',
  OUTCOME_UNKNOWN: 'The worker exit or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
const workerErrors = ['BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'INVALID_IMAGE', 'INVALID_MODEL',
  'LIMIT_EXCEEDED', 'OUTPUT_QC_FAILED'] as const
class ReconstructionError extends Error {
  constructor(readonly code: keyof typeof errorText, detail?: string) {
    super(code + ': ' + errorText[code] + (detail ? ' ' + detail : ''))
  }
}
const fail = (code: keyof typeof errorText): never => { throw new ReconstructionError(code) }

const image = z.strictObject({ path: z.string().regex(jpegRef), sha256: z.string().regex(digest) })
const modelFile = z.strictObject({ path: z.string().regex(modelRef), sha256: z.string().regex(digest) })
const sourceText = z.string().min(1).max(500).regex(/^[^\p{Cc}]+$/u)
const dataset = z.strictObject({
  id: z.string().regex(safeId),
  source: sourceText,
  license: sourceText,
  modelSource: sourceText,
  images: z.array(image).min(limits.minImages).max(limits.maxImages),
  model: z.strictObject({ cameras: modelFile, images: modelFile, points3D: modelFile }),
}).refine(item => new Set(item.images.map(row => basename(row.path).toLowerCase())).size === item.images.length
  && new Set(item.images.map(row => row.sha256)).size === item.images.length
  && (Object.keys(modelFiles) as (keyof typeof modelFiles)[]).every(key => basename(item.model[key].path) === modelFiles[key]))
const configSpec = z.strictObject({
  workspaceRoot: z.string().refine(canonical), runtimeRoot: z.string().refine(canonical),
  datasets: z.array(dataset).min(1).max(64),
}).refine(config => !within(config.workspaceRoot, config.runtimeRoot) && !within(config.runtimeRoot, config.workspaceRoot)
  && new Set(config.datasets.map(item => item.id)).size === config.datasets.length)

/** Deployment roots and operator-approved posed datasets. */
export type Config = z.infer<typeof configSpec>

const fileSchema = schema.object({ path: schema.string().required(), sha256: schema.string().required() }).required()

/** Configure pinned assets and an isolated Linux backend directory. */
export const Config: schema<Config> = schema.object({
  workspaceRoot: schema.string().required(), runtimeRoot: schema.string().required(),
  datasets: schema.array(schema.object({
    id: schema.string().required(), source: schema.string().required(), license: schema.string().required(),
    modelSource: schema.string().required(),
    images: schema.array(fileSchema).required(),
    model: schema.object({ cameras: fileSchema, images: fileSchema, points3D: fileSchema }).required(),
  })).required(),
})
const positiveInteger = z.number().int().positive()
const workerReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), build: z.string().min(1).max(200) }),
  z.strictObject({ status: z.literal('error'), code: z.enum(workerErrors) }),
  z.strictObject({
    status: z.literal('ok'),
    images: z.array(z.strictObject({
      name: z.string().regex(jpegName),
      input_camera_model: z.enum(['SIMPLE_RADIAL', 'PINHOLE']),
      input_width: positiveInteger.max(8192),
      input_height: positiveInteger.max(8192),
      width: positiveInteger.max(limits.maxDimension),
      height: positiveInteger.max(limits.maxDimension),
    })).min(limits.minImages).max(limits.maxImages),
    sparse_points: positiveInteger.max(limits.maxPoints),
    observations: positiveInteger.max(limits.maxObservations),
    remap_max_px: z.number().min(0).max(0.01),
  }),
])

const text = { type: 'string', required: true } as const
const integer = { type: 'integer', required: true } as const
const number = { type: 'number', required: true } as const
const array = <const I extends ValueSchemaSpec>(items: I) => ({ type: 'array', required: true, items }) as const
const object = <const P extends Record<string, ParameterPropertySpec>>(properties: P) =>
  ({ type: 'object', additionalProperties: false, properties }) as const

const required = <const S extends ValueSchemaSpec>(spec: S) => ({ ...spec, required: true }) as const

const outputSchema = object({
  schema_id: text, status: { ...text, const: 'SUCCEEDED' }, recipe_id: { ...text, const: recipe },
  dataset_ref: text, session_id: text, call_id: text, receipt_ref: text,
  scientific_validation: { ...text, const: 'UNVERIFIED' },
  colmap_version: text, device: { ...text, const: 'CPU' }, frame: { ...text, const: 'LOCAL_COLMAP_ARBITRARY_SCALE' },
  image_coordinates: { ...text, const: 'COLMAP_PIXELS' }, output_camera_model: { ...text, const: 'PINHOLE' },
  images: array(object({ name: text, input_camera_model: { ...text, enum: ['SIMPLE_RADIAL', 'PINHOLE'] },
    input_width: integer, input_height: integer, width: integer, height: integer })),
  image_count: integer, sparse_points: integer, observations: integer, remap_max_px: number,
  workspace_ref: text, downstream_dense_validation: { ...text, const: 'UNVERIFIED' },
  evidence: required(object({
    receiptVersion: { ...text, const: 'gis.receipt.v2' },
    artifacts: array(object({ path: text, sha256: text, sizeBytes: integer })),
    verifiedFacts: array(object({ name: text, value: number, unit: text, definition: text,
      sourceField: text, formulaVersion: text, readbackHash: text })),
    deliveryCard: text,
  })),
})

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
    if (await pinnedPath(file, path) !== path || !sameInput(entry, await file.stat({ bigint: true }))) {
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

  private async worker(stage: string, signal: AbortSignal, probe = false) {
    const stdout = await runStaged({
      governance: { workload: workflowContract.resourceClass, cpuThreads: 1 }, deployment: { kind: 'wheels', root: this.config.runtimeRoot },
      worker: join(app, 'backend.py'), root: join(stage, 'input'),
      output: join(stage, 'output'), probe, stdoutBytes: 8192 }, signal)
    const validated = workerReply.safeParse(JSON.parse(stdout))
    if (validated.success && validated.data.status === 'ready' && !probe) return fail('OUTPUT_QC_FAILED')
    if (!validated.success) return fail('OUTPUT_QC_FAILED')
    if (validated.data.status === 'error') return fail(validated.data.code)
    return validated.data
  }

  private async stage() {
    const stage = await mkdtemp(join(tmpdir(), 'gis-photo-reconstruction-'))
    try {
      await mkdir(join(stage, 'input', 'images'), { recursive: true, mode: 0o700 })
      await mkdir(join(stage, 'input', 'model'), { mode: 0o700 })
      await mkdir(join(stage, 'output'), { mode: 0o700 })
      return stage
    } catch (error) {
      await this.remove(stage)
      throw error
    }
  }

  private async remove(path: string) {
    await rm(path, { recursive: true, force: true }).catch(() => { this.ctx.logger.warn('Could not clear private COLMAP staging') })
  }

  async preflight() {
    if (await real(this.config.workspaceRoot) !== this.config.workspaceRoot
      || !(await stat(this.config.workspaceRoot))?.isDirectory()) return fail('PATH_DENIED')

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

  async execute(datasetRef: string, outputName: string, exec: ToolRunContext, backend: { build: string }) {
    if (this.uncertain) return fail('OUTCOME_UNKNOWN')
    if (this.pending) return fail('BUSY')
    const call = this.inspect(datasetRef, outputName, exec, backend)
    this.pending = call
    try { return await call } finally { delete this.pending }
  }

  private async inspect(datasetRef: string, outputName: string, exec: ToolRunContext, backend: { build: string }) {
    const root = this.config.workspaceRoot
    const session = exec.agent?.session
    if (!session || exec.agent.id !== session.id || session.header.cwd !== root) return fail('PATH_DENIED')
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
    const started = new Date().toISOString()
    try {
      const specifications = [
        ...dataset.images.map(input => ({ input, destination: 'images/' + basename(input.path), limit: limits.maxImageBytes })),
        ...Object.values(dataset.model).map(input => ({ input, destination: 'model/' + basename(input.path), limit: limits.maxModelFileBytes })),
      ]
      const snapshots: { path: string; entry: BigIntStats; ref: string; sha256: string; name: string; bytes: number }[] = []
      const names = dataset.images.map(input => basename(input.path)).sort()
      let budget = limits.maxInputBytes
      for (const { input, destination, limit } of specifications) {
        const { path, entry, body } = await snapshot(root, input, Math.min(budget, limit), signal)
        await writeFile(join(stage, 'input', destination), body, { flag: 'wx', mode: 0o400, signal })
        budget -= body.length
        snapshots.push({ path, entry, ref: input.path, sha256: input.sha256, name: destination, bytes: body.length })
      }
      const result = await this.worker(stage, signal)
      if (result.status !== 'ok' || result.images.map(row => row.name).join() !== names.join()
        || result.observations < 2 * result.sparse_points) return fail('OUTPUT_QC_FAILED')
      const directory = join(stage, 'output')
      const contents = { images: names, sparse: sparseFiles }
      const products: Record<string, Buffer> = {}
      let remaining = limits.maxOutputBytes
      const expected = Object.entries(contents).flatMap(([folder, files]) => files.map(file => folder + '-' + file))
      const actual = await readdir(directory)
      if (actual.length !== expected.length || !expected.every(file => actual.includes(file))) return fail('OUTPUT_QC_FAILED')
      for (const [folder, files] of Object.entries(contents)) {
        for (const file of files) {
          const ref = folder + '/' + file
          const item = join(directory, folder + '-' + file)
          const info = await stat(item)
          if (!info?.isFile() || info.nlink !== 1n || info.size <= 0n || info.size > remaining) return fail('OUTPUT_QC_FAILED')
          const bytes = await readFile(item, { signal })
          if (bytes.length !== Number(info.size)) return fail('OUTPUT_QC_FAILED')
          products[ref] = bytes
          remaining -= bytes.length
        }
      }
      const dest = 'runs/' + outputName
      const summary = {
        schema_id: 'gis-harness/mvs-preparation-result@1.0', status: 'SUCCEEDED', recipe_id: recipe,
        dataset_ref: dataset.id, session_id: String(session.id), call_id: String(exec.callId),
        colmap_version: profile.version, device: 'CPU', frame: 'LOCAL_COLMAP_ARBITRARY_SCALE',
        image_coordinates: 'COLMAP_PIXELS', output_camera_model: 'PINHOLE',
        images: result.images, image_count: result.images.length, sparse_points: result.sparse_points,
        observations: result.observations, remap_max_px: result.remap_max_px,
        workspace_ref: dest, receipt_ref: dest + '/receipt.json',
        scientific_validation: 'UNVERIFIED', downstream_dense_validation: 'UNVERIFIED',
      } as const
      const artifacts = Object.keys(products).sort().map((ref) => {
        const bytes = products[ref] as Buffer
        return { path: dest + '/' + ref, sha256: sha(bytes), sizeBytes: bytes.length }
      })
      const readbackHash = sha(jsonBytes([summary, artifacts]))
      const verifiedFacts = [
        { name: 'sparse_points', value: summary.sparse_points, unit: 'points', sourceField: 'sparse_points',
          definition: 'Sparse points preserved in the reopened COLMAP model' },
        { name: 'observations', value: summary.observations, unit: 'observations', sourceField: 'observations',
          definition: 'Reciprocal track observations preserved in the reopened model' },
        { name: 'maxRemapError', value: summary.remap_max_px, unit: 'pixel', sourceField: 'remap_max_px',
          definition: 'Largest linked-observation round-trip error in the original image coordinates' },
      ].map(fact => ({ ...fact, formulaVersion: '1', readbackHash }))
      const evidence = { receiptVersion: 'gis.receipt.v2', artifacts, verifiedFacts,
        deliveryCard: verifiedFacts.map(f => `${f.name}=${f.value} ${f.unit} (${f.definition})`).join('\n') } as const
      products['summary.json'] = jsonBytes({ ...summary, evidence })
      products['receipt.json'] = jsonBytes({
        ...summary, evidence, schema_id: 'gis-harness/mvs-preparation-receipt@1.0', plugin: name, plugin_version: '0.1.0', tool,
        source: dataset.source, license: dataset.license, model_source: dataset.modelSource, pose_convention: 'WORLD_TO_CAMERA',
        inputs: snapshots.map(({ ref, sha256, name, bytes }) => ({ ref, sha256, name, bytes })),
        backend: { ...backend, variant: profile.variant, revision: profile.revision,
          wheels: profile.wheels.map(({ filename, sha256 }) => ({ filename, sha256 })) },
        execution: { state: 'completed', exitCode: 0, started_at: started, verified_at: new Date().toISOString(), limits,
          threads: 1, blank_pixels: 0, interpolation: 'bilinear', jpeg_quality: 95 },
        qc: { structural: 'PASS', scientific: 'UNVERIFIED', poses_points_and_tracks_preserved: true },
        outputs: Object.fromEntries(Object.entries(products).map(([ref, bytes]) =>
          [ref, { sha256: sha(bytes), bytes: bytes.length }])),
      })
      await this.publish(parent, approved, outputName, products, signal, async () => {
        authorize()
        for (const input of snapshots) {
          const current = await stat(input.path)
          if (!current || !sameInput(current, input.entry) || await real(input.path) !== input.path) fail('INPUT_CHANGED')
        }
      })
      if (exec.signal.aborted) throw new ReconstructionError('OUTPUT_COMMITTED', summary.receipt_ref)
      return { ...summary, evidence }
    } catch (error) {
      if (SandboxError.requiresInspection(error)) {
        this.uncertain = true
        throw error
      }
      if (error instanceof SandboxError) throw error
      if (error instanceof ReconstructionError) throw error
      if (signal.aborted) return fail(timeout.aborted && !exec.signal.aborted && !this.lifetime.signal.aborted ? 'TIMEOUT' : 'CANCELLED')
      return fail('OUTPUT_QC_FAILED')
    } finally {
      if (!this.uncertain) await this.remove(stage)
    }
  }
  private async publish(parent: string, approved: BigIntStats, output: string,
    products: Record<string, Buffer>, signal: AbortSignal, verify: () => Promise<void>) {
    await publishArtifacts(parent, output, products, signal, verify, approved)
  }
}

/** Probe the pinned CPU backend before registering the tool, and await worker exit on disposal. */
export async function apply(ctx: Context, config: Config) {

  const verified = configSpec.safeParse(config)
  if (!verified.success) return fail('INVALID_REQUEST')
  const runner = new Runner(ctx, verified.data)
  const backend = await runner.preflight()
  const registration = defineTool({
    name: tool,
    description: 'Prepare undistorted pinhole images and a remapped COLMAP sparse model from approved posed photographs. The result is an input workspace. It records image dimensions before and after preparation and the downstream validation status.',
    parameters: {
      dataset_ref: { type: 'string', required: true, description: 'Operator-approved posed photographs and sparse model reference' },
      output_name: { type: 'string', required: true, description: 'An unused directory name under Session runs' },
    },
    output: { schema: outputSchema,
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
