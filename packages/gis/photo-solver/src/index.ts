/** Owns the bounded CPU two-image homography tie-point recipe. */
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
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import profile from './backend-profile.json' with { type: 'json' }

export const name = 'gis-photo-solver'
export const inject = ['tools', 'sessions', 'sandboxPolicy']
const tool = 'photo.match_features'

/** Ports for the operator-approved dataset and checked workspace publication. */
export const workflowContract = {
  toolName: tool, contractVersion: '1',
  inputs: [{ name: 'dataset_ref', dataType: 'approved-jpeg-pair', crsPolicy: 'not_spatial', unitPolicy: 'pixel', required: true }],
  outputs: [{ name: 'points_ref', dataType: 'image-tie-points', crsPolicy: 'not_spatial', unitPolicy: 'pixel' }],
  sideEffects: 'workspace_write', authScope: 'workspace', resourceClass: 'photogrammetry', idempotent: false,
} as const

const recipe = 'sift_homography_cpu_v1'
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
const errorText = {
  BACKEND_UNAVAILABLE: 'Provision the pinned Linux CPU wheels and CPython 3.14.',
  BACKEND_FAILED: 'The isolated CPU OpenCV worker failed.',
  PATH_DENIED: 'Use an approved image set in the writable Session workspace.',
  INVALID_REQUEST: 'Choose a registered image set and a new output name.',
  INVALID_IMAGE: 'Provide bounded 8-bit regular JPEG images.',
  GEOMETRY_UNDERDETERMINED: 'A finite invertible homography could not be estimated.',
  INPUT_CHANGED: 'Restore the approved input file revisions before retrying.',
  INSUFFICIENT_MATCHES: 'Need at least 16 symmetric inliers occupying four grid cells in each image.',
  LIMIT_EXCEEDED: 'The image or tie-point table exceeded the fixed CPU recipe limits.',
  OUTPUT_CONFLICT: 'Choose an unused output name.',
  OUTPUT_QC_FAILED: 'The tie points or receipt did not pass readback checks.',
  BUSY: 'Wait for the active photo-matching call to finish.',
  TIMEOUT: 'The CPU photo-matching deadline expired before publication.',
  CANCELLED: 'The CPU photo-matching call stopped before publication.',
  OUTCOME_UNKNOWN: 'The worker exit or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
class PhotoMatchError extends Error {
  constructor(readonly code: keyof typeof errorText, detail?: string) {
    super(code + ': ' + errorText[code] + (detail ? ' ' + detail : ''))
  }
}
const fail = (code: keyof typeof errorText): never => { throw new PhotoMatchError(code) }

const image = z.strictObject({ path: z.string().regex(jpegRef), sha256: z.string().regex(digest) })
const dataset = z.strictObject({
  id: z.string().regex(safeId),
  source: z.string().min(1).max(500).regex(/^[^\p{Cc}]+$/u),
  license: z.string().min(1).max(100).regex(/^[^\p{Cc}]+$/u),
  images: z.tuple([image, image]),
}).refine(item => item.images[0].path !== item.images[1].path && item.images[0].sha256 !== item.images[1].sha256)
const configSpec = z.strictObject({
  workspaceRoot: z.string().refine(canonical), runtimeRoot: z.string().refine(canonical),
  datasets: z.array(dataset).min(1).max(64),
}).refine(config => !within(config.workspaceRoot, config.runtimeRoot) && !within(config.runtimeRoot, config.workspaceRoot)
  && new Set(config.datasets.map(item => item.id)).size === config.datasets.length)

/** Each approved data reference binds a reference JPEG and a target JPEG in that order. */
export type Config = z.input<typeof configSpec>
export const Config = schema.object({
  workspaceRoot: schema.string().required(), runtimeRoot: schema.string().required(),
  datasets: schema.array(schema.object({
    id: schema.string().required(), source: schema.string().required(), license: schema.string().required(),
    images: schema.array(schema.object({ path: schema.string().required(), sha256: schema.string().required() })).required(),
  })).required(),
})
const workerErrors = ['BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'INVALID_IMAGE', 'LIMIT_EXCEEDED',
  'INSUFFICIENT_MATCHES', 'GEOMETRY_UNDERDETERMINED'] as const
const featureCount = z.number().int().min(16).max(limits.maxFeatures)
const positivePixels = z.tuple([z.number().int().min(1).max(limits.maxWidth), z.number().int().min(1).max(limits.maxHeight)])
const cells = z.number().int().min(4).max(16)
const residual = z.number().min(0).max(3)
const workerReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), build: z.literal('OpenCV 4.13.0 / NumPy 2.4.6') }),
  z.strictObject({ status: z.literal('error'), code: z.enum(workerErrors) }),
  z.strictObject({ status: z.literal('ok'),
    dimensions: z.tuple([positivePixels, positivePixels]), working_dimensions: z.tuple([positivePixels, positivePixels]),
    detected: z.tuple([featureCount, featureCount]),
    ratio_candidates: z.tuple([featureCount, featureCount]), mutual: featureCount, inliers: featureCount,
    coverage_cells: z.tuple([cells, cells]), homography: z.array(z.array(z.number()).length(3)).length(3),
    residual_px: z.strictObject({ p50: residual, p95: residual, max: residual }),
    points_sha256: z.string().regex(digest),
  }),
])
type WorkerMatch = Extract<z.infer<typeof workerReply>, { status: 'ok' }>

function checkTiePoints(bytes: Buffer, quality: WorkerMatch): boolean {
  const [header, ...rows] = bytes.toString('ascii').trimEnd().split('\n')
  if (header !== 'reference_index,target_index,reference_x,reference_y,target_x,target_y,distance_l2,forward_error_px,backward_error_px'
    || rows.length !== quality.inliers || quality.inliers > quality.mutual) return false
  const referenceIndices = new Set<number>()
  const targetIndices = new Set<number>()
  const [[widthA, heightA], [widthB, heightB]] = quality.dimensions
  for (const row of rows) {
    const fields = row.split(',')
    if (fields.length !== 9 || fields.some(field => !/^\d+(?:\.\d+)?$/u.test(field))) return false
    const [i, j, ax, ay, bx, by, distance, forward, backward] = fields.map(Number) as [number, number, number, number, number,
      number, number, number, number]
    if (!Number.isInteger(i) || !Number.isInteger(j) || i >= quality.detected[0] || j >= quality.detected[1]
      || referenceIndices.has(i) || targetIndices.has(j) || ax >= widthA || ay >= heightA || bx >= widthB || by >= heightB
      || !Number.isFinite(distance) || forward > 3 || backward > 3) return false
    referenceIndices.add(i)
    targetIndices.add(j)
  }
  return true
}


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
  geometry_model: { ...text, const: 'HOMOGRAPHY' }, opencv_version: text, device: { ...text, const: 'CPU' },
  dimensions: array({ type: 'array', items: { type: 'integer' } }), working_dimensions: array({ type: 'array', items: { type: 'integer' } }),
  detected: array({ type: 'integer' }), ratio_candidates: array({ type: 'integer' }), mutual: integer, inliers: integer, coverage_cells: array({ type: 'integer' }),
  homography: array({ type: 'array', items: { type: 'number' } }), residual_px: required(object({ p50: number, p95: number, max: number })),
  coordinates: { ...text, const: 'IMAGE_PIXELS' }, unit: { ...text, const: 'pixel' }, axes: text,
  transform_direction: { ...text, const: 'reference_to_target' }, points_ref: text,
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
    if (!validated.success) return fail('OUTPUT_QC_FAILED')
    if (validated.data.status === 'error') return fail(validated.data.code)
    return validated.data
  }

  private async stage() {
    const stage = await mkdtemp(join(tmpdir(), 'gis-photo-solver-'))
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
    await rm(path, { recursive: true, force: true }).catch(() => { this.ctx.logger.warn('Could not clear private photo-matching staging') })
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
    try {
      const snapshots: { path: string; entry: BigIntStats; ref: string; sha256: string; name: string; bytes: number }[] = []
      let budget = limits.maxInputBytes
      for (const [i, image] of dataset.images.entries()) {
        const { path, entry, body } = await snapshot(root, image, Math.min(budget, limits.maxImageBytes), signal)
        const name = i === 0 ? 'reference.jpg' : 'target.jpg'
        await writeFile(join(stage, 'input', 'images', name), body, { flag: 'wx', mode: 0o400, signal })
        budget -= body.length
        snapshots.push({ path, entry, ref: image.path, sha256: image.sha256, name, bytes: body.length })
      }
      const started = new Date().toISOString()
      const result = await this.worker(stage, signal)
      if (result.status !== 'ok') return fail('OUTPUT_QC_FAILED')
      const directory = join(stage, 'output')
      const points = join(directory, 'tie-points.csv')
      const info = await stat(points)
      if (!info?.isFile() || info.nlink !== 1n || info.size > limits.maxCsvBytes
        || (await readdir(directory)).join() !== 'tie-points.csv') return fail('OUTPUT_QC_FAILED')
      const bytes = await readFile(points, { signal })
      if (bytes.length !== Number(info.size) || sha(bytes) !== result.points_sha256 || !checkTiePoints(bytes, result)
        || result.mutual > Math.min(...result.ratio_candidates)
        || ([0, 1] as const).some(i => result.ratio_candidates[i] > result.detected[i])
        || result.residual_px.p50 > result.residual_px.p95 || result.residual_px.p95 > result.residual_px.max) return fail('OUTPUT_QC_FAILED')
      const { status: _workerStatus, points_sha256: pointsHash, ...quality } = result
      const dest = 'runs/' + outputName
      const summary = {
        schema_id: 'gis-harness/photo-match-result@1.0', status: 'SUCCEEDED', recipe_id: recipe,
        dataset_ref: dataset.id, session_id: String(session.id), call_id: String(exec.callId),
        opencv_version: profile.version, device: 'CPU', geometry_model: 'HOMOGRAPHY',
        ...quality, coordinates: 'IMAGE_PIXELS', unit: 'pixel', axes: 'x right, y down from top-left',
        transform_direction: 'reference_to_target',
        points_ref: dest + '/tie-points.csv', receipt_ref: dest + '/receipt.json', scientific_validation: 'UNVERIFIED',
      } as const
      const artifacts = [{ path: summary.points_ref, sha256: pointsHash, sizeBytes: bytes.length }]
      const readbackHash = sha(jsonBytes([summary, artifacts]))
      const verifiedFacts = [
        { name: 'inliers', value: quality.inliers, unit: 'matches', sourceField: 'inliers', definition: 'Tie-point rows checked against the homography' },
        { name: 'symmetricResidualP95', value: quality.residual_px.p95, unit: 'pixel', sourceField: 'residual_px.p95',
          definition: '95th percentile of the larger forward or backward transfer error per checked row' },
      ].map(fact => ({ ...fact, formulaVersion: '1', readbackHash }))
      const evidence = { receiptVersion: 'gis.receipt.v2', artifacts, verifiedFacts,
        deliveryCard: verifiedFacts.map(f => `${f.name}=${f.value} ${f.unit} (${f.definition})`).join('\n') } as const
      const report = jsonBytes({ ...summary, evidence })
      const receipt = jsonBytes({
        ...summary, evidence, schema_id: 'gis-harness/photo-match-receipt@1.0', plugin: name, plugin_version: '0.1.0', tool,
        source: dataset.source, license: dataset.license,
        inputs: snapshots.map(({ ref, sha256, name, bytes }) => ({ ref, sha256, name, bytes })),
        backend: { ...backend, variant: profile.variant, revision: profile.revision,
          wheels: profile.wheels.map(({ filename, sha256 }) => ({ filename, sha256 })) },
        execution: { started_at: started, verified_at: new Date().toISOString(), limits, threads: 1, seed: 0,
          detector: 'SIFT', distance: 'BF_L2', ratio_threshold: 0.75, symmetric_threshold_px: 3,
          grayscale: 'JPEG grayscale in stored pixel orientation', downsample: 'INTER_AREA pixel-center mapping' },
        qc: { structural: 'PASS', scientific: 'UNVERIFIED', min_inliers: 16, min_occupied_cells_per_image: 4, grid: [4, 4] },
        outputs: { 'tie-points.csv': { sha256: sha(bytes), bytes: bytes.length },
          'summary.json': { sha256: sha(report), bytes: report.length } },
      })
      await this.publish(parent, approved, outputName, { 'tie-points.csv': bytes, 'summary.json': report, 'receipt.json': receipt },
        signal, async () => {
          authorize()
          for (const input of snapshots) {
            const current = await stat(input.path)
            if (!current || !sameInput(current, input.entry) || await real(input.path) !== input.path) fail('INPUT_CHANGED')
          }
        })
      if (exec.signal.aborted) throw new PhotoMatchError('OUTPUT_COMMITTED', summary.receipt_ref)
      return { ...summary, evidence }
    } catch (error) {
      if (SandboxError.requiresInspection(error)) {
        this.uncertain = true
        throw error
      }
      if (error instanceof SandboxError) throw error
      if (error instanceof PhotoMatchError) throw error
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
    description: 'Extract geometrically filtered SIFT tie-point candidates for an approved JPEG pair using a local homography.',
    parameters: {
      dataset_ref: { type: 'string', required: true, description: 'Operator-approved ordered JPEG image pair' },
      output_name: { type: 'string', required: true, description: 'An unused directory name under Session runs' },
      geometry_model: { type: 'string', enum: ['HOMOGRAPHY'], required: true, description: 'Explicit two-image planar projective model' },
    },
    output: { schema: outputSchema,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute(args, exec) {
      if (Object.keys(args).length !== 3 || !Object.is(args.geometry_model, 'HOMOGRAPHY')) return fail('INVALID_REQUEST')
      return runner.execute(args.dataset_ref, args.output_name, exec, backend)
    },
  })
  ctx.effect(() => {
    const unregister = ctx.tools.register(registration)
    return async () => { unregister(); await runner.dispose() }
  })
}
