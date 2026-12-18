import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type { Config } from './index.ts'
import { ExportError, fail, object } from './receipt.ts'
import { pin, ref, snapshot } from './pinned.ts'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { crc32 } from 'node:zlib'

const worker = fileURLToPath(new URL('./zip-worker.py', import.meta.url))
const chunk = 65536
const ledger = new WeakMap<object, { used: number; reserved: number; unknown: boolean }>()
type Item = {
  path: string
  size: unknown
  sha256: string
  packagePath: string
  mediaType: string
  role: string
  source: object
}
type Job = {
  session: object
  root: FileHandle
  scope: WorkspaceFileScope
  signal: AbortSignal
  policy(): void
  tick(): void
  deadline: number
  current(): Promise<void>
  mixed: boolean
  items: Item[]
  validation: object | undefined
  output: string
}
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex')
const pngBitDepths = new Map([
  [0, [1, 2, 4, 8, 16]],
  [2, [8, 16]],
  [3, [1, 2, 4, 8]],
  [4, [8, 16]],
  [6, [8, 16]],
])
function validatePngHeader(bytes: Buffer): void {
  if (
    bytes.length < 33 ||
    !bytes.subarray(0, 8).equals(pngSignature) ||
    bytes.readUInt32BE(8) !== 13 ||
    bytes.toString('latin1', 12, 16) !== 'IHDR' ||
    crc32(bytes.subarray(12, 29)) !== bytes.readUInt32BE(29) ||
    !pngBitDepths.get(bytes.readUInt8(25))?.includes(bytes.readUInt8(24)) ||
    bytes[26] !== 0 ||
    bytes[27] !== 0 ||
    (bytes[28] !== 0 && bytes[28] !== 1)
  )
    fail('PNG_FORMAT')

  const width = bytes.readUInt32BE(16),
    height = bytes.readUInt32BE(20)
  if (width === 0 || height === 0 || width > 16384 || height > 16384 || width * height > 67108864) fail('PNG_DIMENSIONS')
}

async function refuseSidecars(path: string): Promise<void> {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try {
      await lstat(path + suffix)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    fail('SOURCE_SIDECAR')
  }
}

async function digest(fd: FileHandle, size: number, job: Job, path = '') {
  const buffer = Buffer.allocUnsafe(chunk)
  const hash = createHash('sha256')
  for (let offset = 0; offset < size; ) {
    job.tick()
    const length = Math.min(size - offset, buffer.length)
    const { bytesRead } = await fd.read(buffer, 0, length, offset)
    if (bytesRead !== length) fail('SOURCE_CHANGED')
    const bytes = buffer.subarray(0, length)
    if (offset === 0 && /\.png$/i.test(path)) validatePngHeader(bytes)
    if (
      offset === 0 &&
      /\.gpkg$/i.test(path) &&
      (length < 100 ||
        bytes.toString('latin1', 0, 16) !== 'SQLite format 3\0' ||
        ![0x47504b47, 0x47503130, 0x47503131].includes(bytes.readUInt32BE(68)))
    )
      fail('GPKG_FORMAT')
    hash.update(bytes)
    offset += bytesRead
  }
  return hash.digest('hex')
}

async function invoke(ctx: Context, config: Config, job: Job, request: object) {
  job.tick()
  const end = Number(process.hrtime.bigint()) / 1e9 + (job.deadline - performance.now()) / 1000
  const data = JSON.stringify({ ...request, end })
  if (Buffer.byteLength(data) > chunk * 4) fail('MANIFEST_LIMIT')
  const child = ctx.subprocess.spawn({
    argv: [config.python, '-I', '-B', worker],
    cwd: job.scope.workspaceRoot,
    signal: job.signal,
    graceMs: 100,
    stdio: { stdin: { data }, stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } },
    env: { PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1' },
  })
  const [done, exited] = await Promise.allSettled([child.done, child.waitForExit()])
  if (exited.status !== 'fulfilled' || !exited.value) fail('OUTCOME_UNKNOWN')
  job.tick()
  const stdout = child.collected.stdout?.readFrom(0)
  if (done.status !== 'fulfilled' || done.value.exitCode !== 0 || !stdout || stdout.lossy) fail('ZIP_FAILED')
  return object(JSON.parse(stdout.text))
}

/** @param ctx - local providers. @param config - validated policy. @param job - one authorized Session request.
 * @returns Verified archive locator. Anonymous staging vanishes on close. An uncertain commit blocks further exports.
 */
export async function deliver(ctx: Context, config: Config, job: Job) {
  const { root, scope, output, items, signal } = job
  const account = ledger.get(job.session) ?? { used: 0, reserved: 0, unknown: false }
  ledger.set(job.session, account)
  if (Object.is(account.unknown, true)) fail('OUTCOME_UNKNOWN')
  if (new Set(items.map(x => x.path)).size !== items.length) fail('DUPLICATE')
  const destination = ref(root) + '/' + output
  if (
    await lstat(destination).catch((error: unknown) => {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error
      return null
    })
  )
    fail('OUTPUT_EXISTS')
  const files: FileHandle[] = []
  const entries = []
  let total = 0,
    reserved = 0,
    publishing = false
  let archive: FileHandle | undefined
  try {
    for (const item of items) {
      job.tick()
      const fd = await pin(root, item.path).catch(() => fail('PATH'))
      files.push(fd)
      const full = scope.workspaceRoot + '/' + item.path
      const stat = await ctx.workspaceFiles.stat(scope, full, signal)
      const { size, identity } = await snapshot(fd)
      if (stat.absolutePath !== full || stat.bytes !== size || (item.size !== undefined && item.size !== size))
        fail('SOURCE_CHANGED')
      if (size < 1 || size > 256 * 2 ** 20) fail('FILE_LIMIT')
      total += size
      if (total > config.maxSourceBytes) fail('OPERATION_LIMIT')
      if (/\.gpkg$/i.test(item.path)) await refuseSidecars(ref(root) + '/' + item.path)
      entries.push({ ...item, fd, sizeBytes: size, identity, version: stat.version })
    }
    const used = account.used + account.reserved
    if (used + total > 2 ** 30) fail('SESSION_LIMIT')
    reserved = total
    account.reserved += total
    const version = job.mixed ? 'bundle-mixed-v1' : entries.length === 1 ? 'single-v1' : 'png-multi-v1'
    const report = job.mixed ? JSON.stringify({
      schema: 'gis-delivery-report-v1', independentQc: 'NOT_VERIFIED',
      artifacts: entries.map(e => ({ member: e.packagePath, sha256: e.sha256, producer: e.source })),
    }) + '\n' : undefined
    const publishedEntries = entries.map(e => ({
      packagePath: e.packagePath, sha256: e.sha256, role: e.role, mediaType: e.mediaType, sizeBytes: e.sizeBytes,
      source: { ...e.source, recordedPath: e.path, state: 'VERIFIED' },
    }))
    const manifest =
      JSON.stringify({
        schemaId: 'gis-harness/delivery-manifest',
        schemaVersion: 1,
        version,
        qc: 'unverified',
        ...(job.mixed ? {} : { createdAt: new Date().toISOString(), deliveryId: randomUUID() }),
        completeness: 'COMPLETE',
        entries: report ? [...publishedEntries, {
          packagePath: 'report.json', mediaType: 'application/json', role: 'generated-report',
          sizeBytes: Buffer.byteLength(report), sha256: createHash('sha256').update(report).digest('hex'),
        }] : publishedEntries,
        validation: job.validation,
        provenance: { independentQc: 'NOT_VERIFIED', scientificCertification: 'NOT_VERIFIED' },
        limitations: ['PACKAGING_INTEGRITY_ONLY', 'SCIENTIFIC_VALIDITY_NOT_CERTIFIED'],
      }) + '\n'
    if (Buffer.byteLength(manifest) > chunk) fail('MANIFEST_LIMIT')
    for (const e of entries) {
      if ((await digest(e.fd, e.sizeBytes, job, e.path)) !== e.sha256 || (await snapshot(e.fd)).identity !== e.identity)
        fail('SOURCE_CHANGED')
    }
    if ((await realpath(ref(root))) !== scope.workspaceRoot) fail('ROOT_CHANGED')
    job.policy()
    // Linux O_TMPFILE without O_EXCL permits exactly one linkat publication from the host FD.
    archive = await open(ref(root), 0o20200000 | constants.O_RDWR, 0o600)
    const result = await invoke(ctx, config, job, {
      action: 'build',
      archive: archive.fd,
      version,
      used,
      limit: config.maxSourceBytes,
      manifest,
      report,
      entries: entries.map(e => ({
        fd: e.fd.fd,
        sizeBytes: e.sizeBytes,
        identity: e.identity,
        sha256: e.sha256,
        packagePath: e.packagePath,
      })),
    })
    const { size, identity: archiveIdentity } = await snapshot(archive)
    const chunks = entries.reduce((sum, e) => sum + Math.ceil(e.sizeBytes / chunk), 0)
    const { rssKiB, maxRead } = result
    if (
      typeof rssKiB !== 'number' ||
      !Number.isSafeInteger(rssKiB) ||
      rssKiB < 0 ||
      result.chunks !== chunks ||
      maxRead !== Math.min(chunk, Math.max(...entries.map(e => e.sizeBytes)))
    )
      fail('ZIP_INVALID')
    if (
      size !== result.size ||
      size < 22 ||
      size > total + 2 * chunk ||
      result.chunk !== chunk ||
      (await digest(archive, size, job)) !== result.sha256 ||
      (await snapshot(archive)).identity !== archiveIdentity ||
      archiveIdentity !== result.identity
    )
      fail('ZIP_INVALID')
    for (const e of entries) {
      if ((await digest(e.fd, e.sizeBytes, job, e.path)) !== e.sha256) fail('SOURCE_CHANGED')
      const full = scope.workspaceRoot + '/' + e.path
      const stat = await ctx.workspaceFiles.stat(scope, full, signal)
      const now = await pin(root, e.path)
      try {
        if (
          stat.absolutePath !== full ||
          stat.version !== e.version ||
          stat.bytes !== e.sizeBytes ||
          (await snapshot(e.fd)).identity !== e.identity ||
          (await snapshot(now)).identity !== e.identity
        )
          fail('SOURCE_CHANGED')
      } finally {
        await now.close()
      }
      if (/\.gpkg$/i.test(e.path)) await refuseSidecars(ref(root) + '/' + e.path)
    }
    if ((await realpath(ref(root))) !== scope.workspaceRoot) fail('ROOT_CHANGED')
    job.policy()
    await job.current()
    job.policy()
    if (Object.is(account.unknown, true)) fail('OUTCOME_UNKNOWN')
    publishing = true
    const receipt = await invoke(ctx, config, job, {
      action: 'publish',
      archive: archive.fd,
      identity: result.identity,
      root: root.fd,
      cwd: scope.workspaceRoot,
      output,
      sources: entries.map(e => ({ fd: e.fd.fd, path: e.path, identity: e.identity })),
    })
    const published = await lstat(destination, { bigint: true })
    const pinned = await archive.stat({ bigint: true })
    if (
      receipt.published !== true ||
      published.ino !== pinned.ino ||
      published.dev !== pinned.dev ||
      pinned.nlink !== 1n ||
      (await realpath(ref(root))) !== scope.workspaceRoot
    )
      fail('PUBLICATION_UNKNOWN')
    job.tick()
    account.used += total
    return {
      output: { path: output, sha256: result.sha256, sizeBytes: size, mediaType: 'application/zip' },
      version,
      manifestSha256: createHash('sha256').update(manifest).digest('hex'),
      usage: {
        sourceBytes: total,
        sessionBytes: account.used,
        chunkBytes: chunk,
        workerRssKiB: rssKiB,
        chunks,
        maxRead,
      },
    }
  } catch (error) {
    if (
      (error instanceof ExportError && error.code === 'GIS_DELIVERY_OUTCOME_UNKNOWN') ||
      (publishing && archive && (await archive.stat()).nlink !== 0)
    ) {
      account.unknown = true
      account.used += reserved
      fail('PUBLICATION_UNKNOWN')
    }
    throw error
  } finally {
    account.reserved -= reserved
    if (archive) files.push(archive)
    await Promise.all(files.map(f => f.close()))
  }
}
