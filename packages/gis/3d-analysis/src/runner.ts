import { SandboxError, pinnedPath, usesOci, runStaged, publishArtifacts } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'

import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import cgal60 from './backend-cgal60.json' with { type: 'json' }
import backend from './backend-profile.json' with { type: 'json' }
import { capability, limitations, pluginId, toolName, type AnalyzeArgs } from './contract.ts'
import { checkDistance, receiptEvidence, workflowContract } from './v8.ts'
import type { Config, Dataset, Frame } from './index.ts'

const app = dirname(fileURLToPath(import.meta.url))

const id = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u
const sha256 = /^[a-f0-9]{64}$/u
const maxInputBytes = 512
const maxOutputBytes = 16_384
const memoryBytes = 384 * 1024 * 1024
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

function readPoint(bytes: Buffer): [bigint, bigint, bigint] {
  if (bytes.some(value => value > 127)) fail('UNSUPPORTED_GEOMETRY')
  const match = pointWkt.exec(bytes.toString('ascii'))
  if (!match || match[0].length !== bytes.length) fail('UNSUPPORTED_GEOMETRY')
  const coordinate = (value: string | undefined) => {
    if (value === undefined) fail('UNSUPPORTED_GEOMETRY')
    const [whole, fraction = ''] = value.replace(/^-/, '').split('.')
    const scale = 1_000_000_000n
    const magnitude = BigInt(whole ?? fail('UNSUPPORTED_GEOMETRY')) * scale + BigInt(fraction.padEnd(9, '0'))
    if (magnitude > BigInt(metricLimit) * scale) fail('BUDGET_EXCEEDED')
    return value.startsWith('-') ? -magnitude : magnitude
  }
  return [coordinate(match[1]), coordinate(match[2]), coordinate(match[3])]
}

async function snapshot(path: string, revision: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const entry = await statEntry(path)
  if (!entry?.isFile() || entry.nlink !== 1n || await safeRealpath(path) !== path) fail('PATH_DENIED')
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => fail('PATH_DENIED'))
  try {
    if (await pinnedPath(fd, path) !== path || !sameBytes(entry, await fd.stat({ bigint: true }))) fail('INPUT_CHANGED')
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

const pointRef = z.strictObject({
  dataset_ref: z.string().regex(id), revision: z.string().regex(sha256),
  object_ids: z.tuple([z.string().regex(id)]),
})
const requestSpec = z.strictObject({
  schema_version: z.literal('1'), operation: z.literal('distance_3d'), model_a: pointRef, model_b: pointRef,
  tolerance_m: z.number().min(1e-9).max(1e-3), output_dir: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,79}$/u),
})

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
    for (const root of usesOci() ? [this.config.workspaceRoot] : [this.config.workspaceRoot, this.config.runtimeRoot]) {
      if (await safeRealpath(root) !== root || !(await statEntry(root))?.isDirectory()) fail('PATH_DENIED')
    }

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
    if (!requestSpec.safeParse(args).success) fail('INVALID_ARGUMENT')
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
      const check = checkDistance(a.coords, b.coords, result.distance_m, args.tolerance_m)
      if (!check) fail('QC_FAILED')
      const { displacement, error, allowed } = check
      const coordinates = { frame_ref: frame.id, kind: 'local', axis_order: 'XYZ', units: 'm',
        vertical_reference: frame.verticalReference, source: frame.source }
      const qc = { structural: 'PASS', numerical: 'PASS', scientific: 'UNVERIFIED' } as const
      const identity = { schema_version: '1', operation: 'distance_3d', call_id: String(exec.callId), session_id: String(session.id) } as const
      const resultFile = json({ ...identity, ...result, ...displacement, units: 'm', coordinates })
      const qcFile = json({
        ...qc, delta_z_m: displacement.delta_z_m, error_m: error, allowed_error_m: allowed, tolerance_m: args.tolerance_m,
      })
      const dir = 'runs/' + args.output_dir
      const inputs = [left, right].map(({ id, revision, objectId, source }, index) => ({
        id, sha256: revision, object_id: objectId, source, bytes: (index === 0 ? a : b).bytes.length, format: 'OGC-WKT-PointZ',
      }))
      const evidence = receiptEvidence(dir + '/result.json', resultFile, [
        ['distanceM', result.distance_m, 'm', 'Three-dimensional point distance', 'distance_m'],
        ['horizontalM', displacement.horizontal_m, 'm', 'Horizontal point distance', 'horizontal_m'],
        ['verticalDeltaM', displacement.delta_z_m, 'm', 'Right point height minus left point height', 'delta_z_m'],
      ])
      const receipt = json({
        ...evidence, ...identity, plugin: pluginId, plugin_version: '0.1.0', tool: toolName, capability, backend: this.profile, coordinates, inputs,
        execution: { state: 'completed', exit_code: 0, started_at: started, verified_at: new Date().toISOString(),
          timeout_ms: timeoutMs, memory_bytes: memoryBytes, cpu_seconds: 2,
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
      return { ...identity, ok: true as const, output_artifact_ref: dir, result, displacement, evidence, qc, limitations: [...limitations], receipt_ref: dir + '/receipt.json' }
    } catch (error) {
      if (SandboxError.requiresInspection(error)) {
        this.unknownExit = true
        throw error
      }
      if (error instanceof SandboxError && (error.code !== 'CANCELLED' || !signal.aborted)) throw error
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
    if (Object.values(data).reduce((n, file) => n + file.length, 0) > maxOutputBytes) fail('BUDGET_EXCEEDED')
    await publishArtifacts(parent, output, data, signal, verify, approved)
  }

  private async worker(stage: string, signal: AbortSignal, probe: boolean) {
    const stdout = await runStaged({
      governance: { workload: workflowContract[toolName].resourceClass, cpuThreads: 1 },
      memoryBytes,
      deployment: { kind: 'approved', root: this.config.runtimeRoot, files: ['libSFCGAL.so.2.0.0', 'libgmpxx.so.4'] },
      cgal60: this.profile === cgal60, worker: join(app, 'backend.py'), root: stage,
      probe, stdoutBytes: 2048, cwd: 'input',
    }, signal)
    signal.throwIfAborted()
    const parsed = replySchema.safeParse(JSON.parse(stdout))
    if (!parsed.success) fail('QC_FAILED')
    if (parsed.data.status === 'error') fail(parsed.data.code)
    return parsed.data
  }

}
