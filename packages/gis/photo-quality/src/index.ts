/** Audit published pose and camera geometry without rerunning reconstruction. */
import { SandboxError, pinnedPath, runStaged, publishArtifacts } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-session'

import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import schema from '@deepseek-ai/schemastery'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { canonicalRegistry, ProfileError, profileFields, profileSelection, selectProfile } from './profiles.ts'
import profile from './backend-profile.json' with { type: 'json' }

export const name = 'gis-photo-quality'
export const inject = ['tools', 'sessions', 'sandboxPolicy']
const tool = 'photo.quality.pose_audit'
const app = dirname(fileURLToPath(import.meta.url))
const { limits, source } = profile
const sceneName = z.enum(['flat-roof', 'shingle-roof'])
const sourcePattern = /^assets\/(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\/){0,5}(flat-roof|shingle-roof)$/u
const runPattern = /^runs\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u
const frameName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}\.JPG$/u)
const hashSpec = z.string().regex(/^[a-f0-9]{64}$/u)
const files = ['cameras.txt', 'images.txt', 'images.csv'] as const
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const jsonBytes = (value: object) => Buffer.from(JSON.stringify(value) + '\n')
const real = (path: string) => realpath(path).catch(() => undefined)
const sameInode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameFile = (a: BigIntStats, b: BigIntStats) => sameInode(a, b)
  && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

const messages = {
  INVALID_PROFILE: 'Select a dataset profile with valid adapter fields.',
  ASSET_SNAPSHOT_DRIFT: 'Use a verified dataset profile and its exact digest.',
  BACKEND_UNAVAILABLE: 'Provide the pinned local CPython and Bubblewrap runtime.',
  BACKEND_FAILED: 'The isolated pose reader failed.',
  PATH_DENIED: 'Use an authorized scene and a writable Session runs directory.',
  INVALID_REQUEST: 'Supply an approved source scene directory and a new runs directory.',
  INPUT_CHANGED: 'Restore the released source files with their approved SHA-256 values.',
  INPUT_FORMAT: 'Use the published COLMAP PINHOLE pose tables and original image manifest.',
  REGISTRATION_BELOW_PROFILE: 'The registered fraction is below the selected camera quality threshold.',
  ROTATION_INVALID: 'A pose does not contain a valid near-unit Hamilton quaternion.',
  CAMERA_MISMATCH: 'A camera or referenced image is inconsistent with the source manifest.',
  OBSERVATIONS_UNSUPPORTED: 'This release reads the publisher pose-only export with blank observations.',
  BUDGET_EXCEEDED: 'The scene exports exceed the declared resource budget.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The staged quality report failed readback.',
  BUSY: 'Wait for the active operation to finish.',
  TIMEOUT: 'The operation deadline expired before publication.',
  CANCELLED: 'The operation stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
type ErrorCode = keyof typeof messages
class PhotoQualityError extends Error {
  constructor(readonly code: ErrorCode, detail?: string) {
    super(code + ': ' + messages[code] + (detail ? ' ' + detail : ''))
  }
}
function fail(code: ErrorCode): never { throw new PhotoQualityError(code) }

const approval = z.strictObject({
  path: z.string().regex(sourcePattern), sha256s: z.strictObject({
    'cameras.txt': hashSpec, 'images.txt': hashSpec, 'images.csv': hashSpec,
  }),
}).refine((value) => {
  const scene = sceneName.safeParse(basename(value.path))
  return scene.success && files.every(file => value.sha256s[file] === profile.scenes[scene.data].files[file].sha256)
})
const configSpec = z.strictObject({
  assetRegistryRoot: z.string().refine(canonicalRegistry).optional(),
  workspaceRoot: z.string().refine(path => isAbsolute(path) && path === resolve(path) && path !== '/'),
  inputs: z.array(approval).min(1).max(32),
}).refine(config => new Set(config.inputs.map(value => value.path)).size === config.inputs.length)

/** Approves directories of three original files from the pinned publisher revision. */
export type Config = z.infer<typeof configSpec>
export const Config = schema.object({
  assetRegistryRoot: schema.string(),
  workspaceRoot: schema.string().required(),
  inputs: schema.array(schema.object({
    path: schema.string().required(),
    sha256s: schema.object({
      'cameras.txt': schema.string().required(), 'images.txt': schema.string().required(), 'images.csv': schema.string().required(),
    }).required(),
  })).required(),
})
const requestSpec = z.strictObject({
  ...profileSelection,
  input: z.string().regex(sourcePattern), output: z.string().regex(runPattern) })
type Request = z.infer<typeof requestSpec>
const coord = z.number().min(-3 * limits.maxTranslation).max(3 * limits.maxTranslation)
const row = z.strictObject({
  imageId: z.number().int().positive(), cameraId: z.number().int().positive(), name: frameName,
  center: z.tuple([coord, coord, coord]), quaternionNormError: z.number().min(0).max(limits.maxQuaternionNormError),
})
const workerReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), python: z.literal(profile.python) }),
  z.strictObject({ status: z.literal('error'), code: z.enum([
    'INVALID_PROFILE', 'ASSET_SNAPSHOT_DRIFT', 'BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'BUDGET_EXCEEDED', 'INPUT_FORMAT',
    'ROTATION_INVALID', 'REGISTRATION_BELOW_PROFILE', 'CAMERA_MISMATCH', 'OBSERVATIONS_UNSUPPORTED',
  ]) }),
  z.strictObject({ status: z.literal('ok'), matched: z.number().int().min(1).max(limits.maxRecords) }),
])
const resultSpec = z.strictObject({
  rows: z.array(row).min(1).max(limits.maxRecords),
  cameraCount: z.number().int().min(1).max(limits.maxRecords),
  inventoryCount: z.number().int().min(1).max(limits.maxRecords),
  missing: z.array(frameName).max(limits.maxRecords),
})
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
    if (await pinnedPath(file, path) !== path || !sameFile(entry, await file.stat({ bigint: true }))) {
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

  private async worker(stage: string, signal: AbortSignal, probe = false) {
    const stdout = await runStaged({ worker: join(app, 'backend.py'), root: join(stage, 'input'),
      output: join(stage, 'result'), probe, stdoutBytes: limits.maxReplyBytes }, signal)
    let value: unknown
    try { value = JSON.parse(stdout) } catch { return fail('OUTPUT_QC_FAILED') }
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
    await rm(path, { recursive: true, force: true }).catch(() => { this.ctx.logger.warn('Could not clear pose audit staging') })
  }

  async preflight() {
    const root = this.config.workspaceRoot
    if (await real(root) !== root || !(await stat(root))?.isDirectory()) return fail('PATH_DENIED')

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
    const approval = this.config.inputs.find(entry => entry.path === request.input)
    if (!approval) return fail('PATH_DENIED')
    const scene = sceneName.parse(basename(approval.path))
    const identity = profile.scenes[scene]
    const parent = join(root, 'runs')
    const target = basename(request.output)
    const parentIdentity = await stat(parent)
    if (!parentIdentity?.isDirectory() || await real(parent) !== parent) return fail('PATH_DENIED')
    if (await stat(join(parent, target))) return fail('OUTPUT_CONFLICT')
    const timeout = AbortSignal.timeout(limits.timeoutMs)
    const signal = AbortSignal.any([timeout, exec.signal, this.lifetime.signal])
    const stage = await this.stage()
    try {
      const selection = await selectProfile(request, this.config.assetRegistryRoot, signal)
      await selection.stage(join(stage, 'input'))
      const startedAt = new Date().toISOString()
      const entries: { path: string; entry: BigIntStats }[] = []
      for (const file of files) {
        const path = join(root, approval.path, file)
        const entry = await snapshot(path, approval.sha256s[file], join(stage, 'input', file), signal)
        if (Number(entry.size) !== identity.files[file].bytes) return fail('INPUT_CHANGED')
        entries.push({ path, entry })
      }
      await writeFile(join(stage, 'input', 'request.json'), jsonBytes({ scene }), { flag: 'wx', mode: 0o400, signal })
      const reply = await this.worker(stage, signal)
      if (reply.status !== 'ok' || reply.rows.length !== identity.registered || reply.inventoryCount !== identity.inventory
        || reply.rows.length / reply.inventoryCount < selection.settings.minRegistrationFraction
        || reply.rows.some(row => row.quaternionNormError > selection.settings.maxQuaternionNormError)
        || reply.rows.length + reply.missing.length !== reply.inventoryCount
        || new Set([...reply.rows.map(row => row.name), ...reply.missing]).size !== reply.inventoryCount
        || reply.rows.some((row, index) => (reply.rows[index - 1]?.imageId ?? 0) >= row.imageId)) return fail('OUTPUT_QC_FAILED')

      const output = request.output
      const axes = [0, 1, 2] as const
      const bounds = {
        min: axes.map(index => Math.min(...reply.rows.map(row => row.center[index]))),
        max: axes.map(index => Math.max(...reply.rows.map(row => row.center[index]))),
      }
      const summary = {
        schema_id: 'gis-harness/colmap-pose-quality@1.0',
        dataset: source.dataset, scene, revision: source.revision,
        expectedImages: reply.inventoryCount, registeredImages: reply.rows.length, missingImages: reply.missing.length,
        registrationFraction: { numerator: reply.rows.length, denominator: reply.inventoryCount },
        cameraModels: ['PINHOLE'], referencedCameras: reply.cameraCount,
        status: reply.missing.length ? 'PARTIAL_REGISTRATION' : 'COMPLETE_REGISTRATION',
        maximumQuaternionNormError: Math.max(...reply.rows.map(row => row.quaternionNormError)),
        cameraCenterBounds: bounds, scale: identity.scale, externalAccuracy: 'NOT_EVALUATED',
        reprojection: 'NO_OBSERVATIONS', imageBytes: 'NOT_CHECKED',
        summaryRef: output + '/summary.json', posesRef: output + '/camera-centers.json', receiptRef: output + '/receipt.json',
      }
      const payload = {
        schema_id: 'gis-harness/colmap-camera-centers@1.0', scene, scale: identity.scale,
        coordinateFrame: 'Native model frame, no declared CRS', cameraConvention: 'COLMAP world-to-camera; optical x right, y down, z forward',
        poses: reply.rows, unregisteredFiles: reply.missing,
      }
      const products = { 'summary.json': jsonBytes(summary), 'camera-centers.json': jsonBytes(payload) }
      const receipt = jsonBytes({
        schema_id: 'gis-harness/colmap-pose-quality-receipt@1.0', plugin: name, pluginVersion: '0.1.0', tool,
        callId: String(exec.callId), sessionId: String(session.id), parameters: request,
        ...selection.evidence,
        ...(selection.evidence && { thresholds: selection.settings }),
        input: { ...source, scene, scale: identity.scale,
          files: Object.fromEntries(files.map(file => [file, { ...identity.files[file], ref: approval.path + '/' + file }])),
        },
        method: { id: 'colmap-pinhole-pose-audit@1.0', orientation: 'Hamilton wxyz from world to camera',
          cameraCenter: 'Negative transpose rotation times translation; normalize near-unit quaternions for projection of the center',
          inventory: 'Match registered POSIX basenames to the original image manifest; validate PINHOLE dimensions and references',
        },
        backend: { ...backend, variant: profile.variant, reader: 'CPython text and csv' },
        execution: { state: 'completed', exitCode: 0, startedAt, verifiedAt: new Date().toISOString(), limits,
          taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null,
          attemptId: process.env.GIS_TASK_ATTEMPT_ID ?? null },
        qc: { engineering: 'PASS', internalPoseConsistency: 'PASS', registrationCoverage: summary.status,
          reprojection: summary.reprojection, externalAccuracy: summary.externalAccuracy, imageBytes: summary.imageBytes },
        outputs: Object.fromEntries(Object.entries(products).map(([file, bytes]) => [file, { bytes: bytes.length, sha256: sha(bytes) }])),
      })
      await this.publish(parent, parentIdentity, target, { ...products, 'receipt.json': receipt }, signal, async () => {
        authorize()
        for (const { path, entry } of entries) {
          const current = await stat(path)
          if (!current || !sameFile(current, entry) || await real(path) !== path) fail('INPUT_CHANGED')
        }
      })
      if (signal.aborted) throw new PhotoQualityError('OUTPUT_COMMITTED', summary.receiptRef)
      return summary
    } catch (error) {
      if (SandboxError.requiresInspection(error)) {
        this.uncertain = true
        throw error
      }
      if (error instanceof SandboxError && (error.code !== 'CANCELLED' || !signal.aborted)) throw error
      if (error instanceof PhotoQualityError || error instanceof ProfileError) throw error
      if (signal.aborted) return fail(timeout.aborted && !exec.signal.aborted && !this.lifetime.signal.aborted ? 'TIMEOUT' : 'CANCELLED')
      return fail('OUTPUT_QC_FAILED')
    } finally {
      if (!this.uncertain) await this.remove(stage)
    }
  }

  private async publish(parent: string, approved: BigIntStats, output: string, products: Record<string, Buffer>,
    signal: AbortSignal, verify: () => Promise<void>) {
    await publishArtifacts(parent, output, products, signal, verify, approved)
  }
}

/**
 * Probe the pinned pose reader and register one tool. Disposal awaits the current operation.
 * @param ctx - Native DSH services required by the adapter.
 * @param config Deployment workspace and scene approvals.
 * @returns A promise that resolves after registration or rejects an invalid deployment.
 */
export async function apply(ctx: Context, config: Config) {

  const verified = configSpec.safeParse(config)
  if (!verified.success) return fail('INVALID_REQUEST')
  const runner = new Runner(ctx, verified.data)
  const backend = await runner.preflight()
  const registration = defineTool({
    name: tool,
    description: 'Audit published COLMAP PINHOLE poses against an original image manifest and report registration coverage and internal pose consistency.',
    parameters: {
      ...profileFields,
      input: { type: 'string', required: true, description: 'Approved flat-roof or shingle-roof scene directory under assets' },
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
