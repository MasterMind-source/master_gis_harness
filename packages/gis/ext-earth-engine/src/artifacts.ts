import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdtemp, open, realpath, rm, type FileHandle } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { z } from 'zod'
import type { planImageExport } from './contract.ts'
import { useSuccessfulExport, type ArtifactCheckpoint, type ImageExportRecoveryHost } from './recovery.ts'

const chunkBytes = 64 * 1024
const maxReceiptBytes = 64 * 1024
const maxObjectBytes = 256 * 1024 * 1024
const image = 'export.tif'
const receiptName = 'receipt.json'
const worker = fileURLToPath(new URL('./artifact-worker.py', import.meta.url))
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
const generation = z.string().regex(/^[1-9][0-9]{0,18}$/u).refine(value => BigInt(value) <= 9_223_372_036_854_775_807n)
const objectKey = z.strictObject({ bucket: z.string().max(63), key: z.string().max(512), generation })
const objectSpec = objectKey.extend({
  size: z.int().positive(),
  crc32c: z.string().regex(/^[A-Za-z0-9+/]{5}[AQgw]==$/u),
})
const manifest = z.strictObject({ objects: z.tuple([objectSpec]), complete: z.literal(true) })
const rangeReply = objectKey.extend({
  offset: z.int().nonnegative(), totalBytes: z.int().positive(), bytes: z.instanceof(Uint8Array),
})
const limitsSpec = z.strictObject({
  maxObjectBytes: z.int().positive().max(maxObjectBytes),
  timeoutMs: z.int().positive().max(30 * 60 * 1000),
})
const backendSpec = z.strictObject({
  sandbox: z.string().refine(value => isAbsolute(value) && resolve(value) === value),
  python: z.string().regex(/^\/usr\/[a-zA-Z0-9/_.-]+$/u).refine(value => resolve(value) === value),
  gdalVersion: z.string().regex(/^\d+\.\d+\.\d+$/u),
})
const finite = z.number()
const qcReply = z.strictObject({
  status: z.literal('PASS'), gdalVersion: z.string(), projVersion: z.string(),
  crs: z.literal('EPSG:4326'), wkt: z.string().min(1).max(8192),
  axisMapping: z.tuple([z.literal(2), z.literal(1)]), pixelInterpretation: z.literal('Area'),
  affine: z.tuple([finite, finite, finite, finite, finite, finite]), width: z.int().positive(), height: z.int().positive(),
  bands: z.array(z.strictObject({
    name: z.string().max(64), dataType: z.string().max(16), unit: z.string().max(32),
    scale: finite, offset: finite, nodata: finite.nullable(), mask: z.enum(['nodata', 'internal-mask']),
    validPixels: z.int().nonnegative(), invalidPixels: z.int().nonnegative(), validFraction: finite.min(0).max(1),
  })).min(1).max(8),
})

const sha256Spec = z.string().regex(/^[a-f0-9]{64}$/u)
const receiptSpec = z.strictObject({
  schemaVersion: z.literal('1'), plugin: z.literal('gis-ext-earth-engine'),
  template: z.literal('image_export_v1'), status: z.literal('SUCCEEDED'),
  sessionId: z.string(), requestId: z.string(), parameterSha256: sha256Spec,
  provider: z.strictObject({ ref: z.string(), projectRef: z.string(), catalogRevision: z.string() }),
  source: z.strictObject({ ref: z.string(), datasetVersion: z.string(), metadataSha256: sha256Spec }),
  remote: z.strictObject({ operationId: z.string(), state: z.literal('REMOTE_SUCCEEDED'), object: objectSpec }),
  artifact: z.strictObject({
    path: z.string(), mediaType: z.literal('image/tiff'), size: z.int().positive().max(maxObjectBytes), sha256: sha256Spec,
  }),
  receipt: z.string(), qc: qcReply,
  validation: z.strictObject({
    engineering: z.literal('PASS'), scientific: z.literal('UNVERIFIED'), business: z.literal('UNVERIFIED'),
  }),
})
type ArtifactReceipt = z.infer<typeof receiptSpec>

type StorageScope = Readonly<{
  origin: 'https://storage.googleapis.com'
  bucket: string
  prefix: string
}>
type StorageRange = Readonly<StorageScope & z.infer<typeof objectKey> & {
  ifGenerationMatch: string
  offset: number
  length: number
}>

/**
 * Host-owned private storage transport. List only within the supplied prefix and bound raw metadata
 * to 64 KiB. Each range must use both generation and ifGenerationMatch, return actual response
 * identity and range metadata, cap the body at length, and stop I/O on abort. No URL travels in replies.
 * The host owns credentials, generation preconditions on the wire, redirection and network policy.
 */
export interface PrivateObjectStorage {
  list(scope: StorageScope, signal: AbortSignal): Promise<unknown>
  readRange(range: StorageRange, signal: AbortSignal): Promise<unknown>
}

/** Local execution capabilities authorized by the host for the original Session and principal. */
export interface ImageExportArtifactHost extends ImageExportRecoveryHost {
  readonly workspaceRoot: string
  readonly storage: PrivateObjectStorage
  readonly subprocess: Pick<SubprocessRuntime, 'spawn'>
  readonly backend: z.infer<typeof backendSpec>
  readonly limits: z.infer<typeof limitsSpec>
}

/** Stable refusal and recovery codes for host-only artifact collection. */
export type ImageExportArtifactErrorCode =
  | 'PROJECT_NOT_READY' | 'PATH_DENIED' | 'OUTPUT_EXISTS' | 'OUTPUT_LIMIT' | 'OUTPUT_INCOMPLETE'
  | 'QC_FAILED' | 'CANCELLED' | 'TIMEOUT' | 'IO_FAILED' | 'RECOVERY_REQUIRED'

/** A bounded host error. Raw backend diagnostics and storage responses stay outside the result. */
export class ImageExportArtifactError extends Error {
  constructor(readonly code: ImageExportArtifactErrorCode) {
    super(code)
    this.name = 'ImageExportArtifactError'
  }
}

function fail(code: ImageExportArtifactErrorCode): never {
  throw new ImageExportArtifactError(code)
}

function interrupted(host: ImageExportArtifactHost) {
  return host.signal.aborted ? 'CANCELLED' : 'TIMEOUT'
}

function checkSignal(host: ImageExportArtifactHost, signal: AbortSignal) {
  if (signal.aborted) fail(interrupted(host))
}

async function storageCall<T>(host: ImageExportArtifactHost, signal: AbortSignal, request: () => Promise<T>) {
  checkSignal(host, signal)
  let abort: (() => void) | undefined
  try {
    const stopped = new Promise<never>((_, reject) => {
      abort = () => { reject(new ImageExportArtifactError(interrupted(host))) }
      signal.addEventListener('abort', abort, { once: true })
    })
    return await Promise.race([stopped, request()])
  } catch {
    checkSignal(host, signal)
    return fail('OUTPUT_INCOMPLETE')
  } finally {
    if (abort) signal.removeEventListener('abort', abort)
  }
}

// Reflected Castagnoli polynomial, used by the Storage CRC32C field (big-endian base64).
const crcTable = new DataView(new ArrayBuffer(256 * Uint32Array.BYTES_PER_ELEMENT))
for (let index = 0; index < 256; index++) {
  let crc = index
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) === 1 ? 0x82f63b78 : 0)
  crcTable.setUint32(index * Uint32Array.BYTES_PER_ELEMENT, crc)
}

async function download(host: ImageExportArtifactHost, scope: StorageScope, object: z.infer<typeof objectSpec>,
  path: string, signal: AbortSignal,
) {
  const file = await open(path, 'wx', 0o600)
  const hash = createHash('sha256')
  let crc = 0xffffffff
  const { key, generation: version, size } = object
  try {
    for (let offset = 0; offset < size;) {
      const length = Math.min(chunkBytes, size - offset)
      const value = await storageCall(host, signal, () =>
        host.storage.readRange({ ...scope, key, generation: version, ifGenerationMatch: version, offset, length }, signal))
      const result = rangeReply.safeParse(value)
      if (!result.success) fail('OUTPUT_INCOMPLETE')
      const range = result.data
      if (range.bytes.byteLength > length) fail('OUTPUT_LIMIT')
      if (range.bucket !== scope.bucket || range.key !== key || range.generation !== version ||
        range.offset !== offset || range.totalBytes !== size || range.bytes.byteLength !== length) fail('OUTPUT_INCOMPLETE')
      checkSignal(host, signal)
      const bytes = Buffer.from(range.bytes)
      hash.update(bytes)
      for (const value of bytes) crc = (crc >>> 8) ^ crcTable.getUint32(((crc ^ value) & 255) * Uint32Array.BYTES_PER_ELEMENT)
      for (let written = 0; written < length;) {
        const result = await file.write(bytes, written, length - written, offset + written)
        if (!result.bytesWritten) fail('IO_FAILED')
        written += result.bytesWritten
      }
      offset += length
    }
    const checksum = Buffer.alloc(4)
    checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0)
    if (checksum.toString('base64') !== object.crc32c) fail('OUTPUT_INCOMPLETE')
    await file.sync()
    return hash.digest('hex')
  } finally {
    await file.close()
  }
}

function anchored(file: FileHandle) {
  return `/proc/self/fd/${file.fd}`
}

async function identity(file: FileHandle) {
  const { dev, ino, uid, mode } = await file.stat({ bigint: true })
  const owner = process.getuid?.()
  if (owner === undefined || uid !== BigInt(owner) || (mode & 0o022n) !== 0n) fail('PATH_DENIED')
  return { dev: String(dev), ino: String(ino) }
}

async function verifyPath(path: string, expected: { dev: string; ino: string }) {
  try {
    const dir = await lstat(path, { bigint: true })
    if (await realpath(path) === path && dir.isDirectory() &&
      String(dir.dev) === expected.dev && String(dir.ino) === expected.ino) return
  } catch {
    // An inaccessible or replaced directory is outside the validated output boundary.
  }
  fail('PATH_DENIED')
}

async function pathExists(path: string) {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false
    return fail('PATH_DENIED')
  }
}

async function localWorker(host: ImageExportArtifactHost, mount: string, mode: 'qc' | 'publish',
  job: object, signal: AbortSignal,
): Promise<unknown> {
  checkSignal(host, signal)
  const handle = host.subprocess.spawn({
    argv: [host.backend.sandbox, '--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent',
      '--new-session', '--cap-drop', 'ALL', '--ro-bind', '/usr', '/usr',
      '--symlink', 'usr/lib64', '/lib64', '--symlink', 'usr/lib', '/lib',
      '--dev', '/dev', '--proc', '/proc', '--size', '16777216', '--tmpfs', '/tmp',
      mode === 'qc' ? '--ro-bind' : '--bind', mount, '/work', '--ro-bind', worker, '/worker.py',
      '--clearenv', '--setenv', 'HOME', '/tmp', '--setenv', 'PROJ_NETWORK', 'OFF',
      '--setenv', 'GDAL_CONFIG_FILE', '/dev/null', '--setenv', 'GDAL_DRIVER_PATH', 'disable',
      '--setenv', 'GDAL_PYTHON_DRIVER_PATH', 'disable', '--setenv', 'GDAL_PAM_ENABLED', 'NO',
      '--setenv', 'GDAL_DISABLE_READDIR_ON_OPEN', 'EMPTY_DIR', '--setenv', 'OPENBLAS_NUM_THREADS', '1',
      '--chdir', '/tmp', host.backend.python, '-IB', '/worker.py', mode],
    cwd: host.workspaceRoot, env: {}, signal, graceMs: 150,
    stdio: { stdin: { data: JSON.stringify(job) }, stdout: { maxBytes: 32 * 1024 }, stderr: { maxBytes: 4096 } },
  })
  const exitGraceMs = 2000
  const exitDeadline = new AbortController()
  const { promise: deadline, reject } = Promise.withResolvers<never>()
  const expire = () => {
    exitDeadline.abort()
    reject(new ImageExportArtifactError('RECOVERY_REQUIRED'))
  }
  let timer = setTimeout(expire, host.limits.timeoutMs + exitGraceMs)
  const allowExit = () => {
    clearTimeout(timer)
    timer = setTimeout(expire, exitGraceMs)
  }
  signal.addEventListener('abort', allowExit, { once: true })
  if (signal.aborted) allowExit()
  const outcomes = Promise.all([
    handle.done.catch(() => undefined),
    Promise.resolve().then(() => handle.waitForExit(exitDeadline.signal)).then((exited) => {
      if (!exited) fail('RECOVERY_REQUIRED')
    }),
  ])
  const [outcome] = await Promise.race([outcomes, deadline]).catch(() => {
    try {
      handle.terminate()
    } catch {
      return fail('RECOVERY_REQUIRED')
    }
    return fail('RECOVERY_REQUIRED')
  }).finally(() => {
    clearTimeout(timer)
    signal.removeEventListener('abort', allowExit)
  })
  const response = handle.collected.stdout?.readFrom(0)
  if (!outcome || outcome.exitCode !== 0 || !response || response.lossy) {
    checkSignal(host, signal)
    fail(mode === 'qc' ? 'QC_FAILED' : 'RECOVERY_REQUIRED')
  }
  try {
    return JSON.parse(response.text)
  } catch {
    return fail(mode === 'qc' ? 'QC_FAILED' : 'RECOVERY_REQUIRED')
  }
}

async function writeReceipt(stage: string, value: object) {
  const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n')
  if (bytes.length > maxReceiptBytes) fail('QC_FAILED')
  const fd = await open(join(stage, receiptName), 'wx', 0o600)
  try {
    await fd.writeFile(bytes)
    await fd.sync()
    return bytes
  } finally {
    await fd.close()
  }
}

function sameRead(before: BigIntStats, after: BigIntStats) {
  return before.dev === after.dev && before.ino === after.ino && before.size === after.size &&
    before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs && after.nlink === 1n
}

async function readReceipt(path: string, expectedSha256: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await file.stat({ bigint: true })
    if (!before.isFile() || before.nlink !== 1n || before.size < 1n || before.size > BigInt(maxReceiptBytes)) fail('RECOVERY_REQUIRED')
    const bytes = Buffer.alloc(Number(before.size))
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
      if (bytesRead === 0) fail('RECOVERY_REQUIRED')
      offset += bytesRead
    }
    if (!sameRead(before, await file.stat({ bigint: true })) ||
      createHash('sha256').update(bytes).digest('hex') !== expectedSha256) fail('RECOVERY_REQUIRED')
    return receiptSpec.parse(JSON.parse(bytes.toString('utf8')))
  } finally {
    await file.close()
  }
}

async function verifyRaster(path: string, size: number, sha256: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await file.stat({ bigint: true })
    if (!before.isFile() || before.nlink !== 1n || before.size !== BigInt(size)) fail('RECOVERY_REQUIRED')
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(Math.min(chunkBytes, size))
    for (let offset = 0; offset < size;) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - offset), offset)
      if (bytesRead === 0) fail('RECOVERY_REQUIRED')
      hash.update(buffer.subarray(0, bytesRead))
      offset += bytesRead
    }
    if (!sameRead(before, await file.stat({ bigint: true })) || hash.digest('hex') !== sha256) fail('RECOVERY_REQUIRED')
  } finally {
    await file.close()
  }
}

async function readPublished(host: ImageExportArtifactHost, plan: Plan, checkpoint: ArtifactCheckpoint,
  destination: string, expectedSha256: string, stage?: { dev: string; ino: string },
) {
  const directory = await open(destination, directoryFlags)
  try {
    const opened = await identity(directory)
    if (stage && (opened.dev !== stage.dev || opened.ino !== stage.ino)) fail('RECOVERY_REQUIRED')
    const result = await readReceipt(join(anchored(directory), receiptName), expectedSha256)
    if (result.sessionId !== host.session.id || result.requestId !== checkpoint.requestId ||
      result.parameterSha256 !== plan.parameterSha256 || result.remote.operationId !== checkpoint.operationId ||
      result.receipt !== plan.request.output_dir + '/' + receiptName ||
      result.artifact.path !== plan.request.output_dir + '/' + image ||
      result.artifact.size !== result.remote.object.size || result.artifact.size > host.limits.maxObjectBytes) {
      fail('RECOVERY_REQUIRED')
    }
    await verifyRaster(join(anchored(directory), image), result.artifact.size, result.artifact.sha256)
    const reachable = await lstat(destination, { bigint: true })
    if (!reachable.isDirectory() || String(reachable.dev) !== opened.dev || String(reachable.ino) !== opened.ino) {
      fail('RECOVERY_REQUIRED')
    }
    return result
  } finally {
    await directory.close()
  }
}

type Plan = ReturnType<typeof planImageExport>

async function stageExport(host: ImageExportArtifactHost, plan: Plan, checkpoint: ArtifactCheckpoint,
  signal: AbortSignal, parent: FileHandle, runs: string,
) {
  const parentIdentity = await identity(parent)
  await verifyPath(runs, parentIdentity)
  const output = basename(plan.request.output_dir)
  const destination = join(anchored(parent), output)
  if (await pathExists(destination)) {
    const expected = checkpoint.preparedReceiptSha256
    if (checkpoint.published || !expected) fail('OUTPUT_EXISTS')
    const recovered = await readPublished(host, plan, checkpoint, destination, expected).catch(() => fail('RECOVERY_REQUIRED'))
    await verifyPath(runs, parentIdentity).catch(() => fail('RECOVERY_REQUIRED'))
    checkSignal(host, signal)
    // A lost response can occur between the rename and the publisher's parent directory sync.
    await parent.sync().catch(() => fail('RECOVERY_REQUIRED'))
    if (!await checkpoint.publishReceipt(expected)) fail('RECOVERY_REQUIRED')
    return recovered
  }
  if (checkpoint.published) fail('RECOVERY_REQUIRED')
  const { requestId, operationId } = checkpoint
  const bands = plan.bands.map(({ name, unit, artifact }) => {
    if (!artifact) fail('PROJECT_NOT_READY')
    return { name, unit, ...artifact }
  })
  const scope = { origin: plan.storageOrigin, bucket: plan.destination.bucket,
    prefix: plan.destination.prefix + '/' + requestId + '/export' }
  const listed = manifest.safeParse(await storageCall(host, signal, () => host.storage.list(scope, signal)))
  if (!listed.success) fail('OUTPUT_INCOMPLETE')
  const [object] = listed.data.objects
  if (object.bucket !== scope.bucket || object.key !== scope.prefix + '.tif') fail('OUTPUT_INCOMPLETE')
  if (object.size > host.limits.maxObjectBytes) fail('OUTPUT_LIMIT')
  checkSignal(host, signal)
  const objectSha256 = createHash('sha256').update(JSON.stringify(object)).digest('hex')
  const selection = await checkpoint.selectObject(objectSha256)
  if (selection === 'RECOVERY_REQUIRED') fail('RECOVERY_REQUIRED')
  if (selection === 'MISMATCH') fail('OUTPUT_INCOMPLETE')
  checkSignal(host, signal)

  const stage = await mkdtemp(join(anchored(parent), '.ee-'))
  let published = false
  let preserve = false
  try {
    const stageName = basename(stage)
    const stagePath = join(runs, stageName)
    const stageFd = await open(stage, directoryFlags)
    try {
      const stageIdentity = await identity(stageFd)
      const sha256 = await download(host, scope, object, join(anchored(stageFd), image), signal)
      await verifyPath(runs, parentIdentity)
      await verifyPath(stagePath, stageIdentity)
      const grid = plan.grid
      const qc = qcReply.safeParse(await localWorker(host, stagePath, 'qc', { stage: stageIdentity, size: object.size,
        version: host.backend.gdalVersion, width: grid.width, height: grid.height, bands,
        affine: [grid.translateX, grid.scaleX, 0, grid.translateY, 0, grid.scaleY] }, signal))
      checkSignal(host, signal)
      if (!qc.success) fail('QC_FAILED')
      const result: ArtifactReceipt = {
        schemaVersion: '1', plugin: 'gis-ext-earth-engine', template: plan.request.template_id, status: 'SUCCEEDED',
        sessionId: host.session.id, requestId, parameterSha256: plan.parameterSha256,
        provider: { ref: plan.request.provider_ref, projectRef: plan.projectRef, catalogRevision: plan.request.catalog_revision },
        source: { ref: plan.request.asset_ref, datasetVersion: plan.asset.datasetVersion, metadataSha256: plan.asset.metadataSha256 },
        remote: { operationId, state: 'REMOTE_SUCCEEDED', object },
        artifact: { path: plan.request.output_dir + '/' + image, mediaType: 'image/tiff', size: object.size, sha256 },
        receipt: plan.request.output_dir + '/' + receiptName, qc: qc.data,
        validation: { engineering: 'PASS', scientific: 'UNVERIFIED', business: 'UNVERIFIED' },
      } as const
      const contents = await writeReceipt(anchored(stageFd), result)
      const receiptSha256 = createHash('sha256').update(contents).digest('hex')
      if (!await checkpoint.prepareReceipt(receiptSha256)) fail('RECOVERY_REQUIRED')
      await verifyPath(runs, parentIdentity)
      await verifyPath(stagePath, stageIdentity)
      const reply = await localWorker(host, runs, 'publish', {
        parent: parentIdentity, stage: stageIdentity, stageName, output, size: object.size, sha256,
        receiptSha256, receiptSize: contents.length,
      }, signal)
      if (reply === 'OUTPUT_EXISTS') fail('OUTPUT_EXISTS')
      if (reply === 'PATH_DENIED') fail('PATH_DENIED')
      if (reply === 'IO_FAILED') fail('IO_FAILED')
      if (reply !== 'PUBLISHED') fail('RECOVERY_REQUIRED')
      published = true
      try {
        await readPublished(host, plan, checkpoint, destination, receiptSha256, stageIdentity)
        await verifyPath(runs, parentIdentity)
      } catch {
        fail('RECOVERY_REQUIRED')
      }
      if (!await checkpoint.publishReceipt(receiptSha256)) fail('RECOVERY_REQUIRED')
      return result
    } finally {
      await stageFd.close()
    }
  } catch (error) {
    if (error instanceof ImageExportArtifactError && error.code === 'RECOVERY_REQUIRED') preserve = true
    // A cancelled committer may have crossed the atomic boundary before its response.
    if (!published && !preserve && !await pathExists(stage)) {
      preserve = true
      fail('RECOVERY_REQUIRED')
    }
    throw error
  } finally {
    if (!published && !preserve) {
      try {
        await rm(stage, { recursive: true })
      } catch {
        fail('RECOVERY_REQUIRED')
      }
    }
  }
}

/**
 * Collect the single expected GeoTIFF from a journaled remote success for the original caller.
 * @param host - authorized native Session, workspace, bounded transport and local backend.
 * @param input - original export request, checked against the durable intent before any storage access.
 * @returns the read-back receipt, or a safe journal status when the remote result is not collectible.
 * A failed collection never submits, cancels, or deletes a cloud operation or object. A confirmed
 * failure before commit removes private staging. A retry can read back a committed output
 * with a durable preparation digest and finish writing the publication checkpoint.
 */
export function collectImageExport(
  host: ImageExportArtifactHost, input: unknown,
): Promise<Awaited<ReturnType<typeof stageExport>> | 'IN_PROGRESS' | 'RECOVERY_REQUIRED' | 'REMOTE_NOT_COLLECTIBLE'> {
  return useSuccessfulExport(host, input, async (plan, checkpoint) => {
    const root = host.workspaceRoot
    if (process.platform !== 'linux' || !backendSpec.safeParse(host.backend).success ||
      !limitsSpec.safeParse(host.limits).success) fail('PROJECT_NOT_READY')
    if (!isAbsolute(root) || resolve(root) !== root || root === '/' || host.session.header.cwd !== root) fail('PATH_DENIED')
    checkSignal(host, host.signal)
    const runs = join(root, 'runs')
    let parent: FileHandle
    try {
      if (await realpath(runs) !== runs) fail('PATH_DENIED')
      parent = await open(runs, directoryFlags)
    } catch {
      return fail('PATH_DENIED')
    }
    const deadline = new AbortController()
    const clock = setTimeout(() => { deadline.abort() }, host.limits.timeoutMs)
    const signal = AbortSignal.any([host.signal, deadline.signal])
    try {
      return await stageExport(host, plan, checkpoint, signal, parent, runs)
    } catch (error) {
      if (error instanceof ImageExportArtifactError) throw error
      return fail('IO_FAILED')
    } finally {
      clearTimeout(clock)
      await parent.close()
    }
  })
}
