import { withSandbox, SandboxError } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type { Config } from './index.ts'
import { ExportError, fail, object } from './receipt.ts'
import { createHash, randomUUID } from 'node:crypto'

import { lstat, open, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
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

/** @param ctx - local providers. @param config - validated policy. @param job - one authorized Session request.
 * @returns Verified archive locator after exclusive publication. An uncertain commit blocks further exports.
 */
export async function deliver(ctx: Context, config: Config, job: Job) {
  const { scope, output, items, signal } = job
  const account = ledger.get(job.session) ?? { used: 0, reserved: 0, unknown: false }
  ledger.set(job.session, account)
  if (Object.is(account.unknown, true)) fail('OUTCOME_UNKNOWN')
  if (new Set(items.map(x => x.path)).size !== items.length) fail('DUPLICATE')
  const destination = join(scope.workspaceRoot, output)
  if (
    await lstat(destination).catch((error: unknown) => {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error
      return null
    })
  )
    fail('OUTPUT_EXISTS')
  const entries: (Item & { sizeBytes: number; version: string })[] = []
  let total = 0,
    reserved = 0
  const publication = { started: false }

  try {
    for (const item of items) {
      job.tick()
      const parts = item.path.split('/')
      if (item.path.length > 1024 || /[\\:%|\x00-\x1f]/.test(item.path) || parts.length > 64 ||
        parts.some(part => !part || part.endsWith('.'))) fail('PATH')
      const full = join(scope.workspaceRoot, item.path)
      const stat = await ctx.workspaceFiles.stat(scope, full, signal)
      const size = stat.bytes
      if (size === undefined || stat.absolutePath !== full || (item.size !== undefined && item.size !== size))
        fail('SOURCE_CHANGED')
      if (size < 1 || size > 256 * 2 ** 20) fail('FILE_LIMIT')
      total += size
      if (total > config.maxSourceBytes) fail('OPERATION_LIMIT')
      if (/\.gpkg$/i.test(item.path)) await refuseSidecars(full)
      entries.push({ ...item, sizeBytes: size, version: stat.version })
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
    job.policy()
    const outcome = await withSandbox({
      root: scope.workspaceRoot, worker, inputs: entries.map((e, i) => ({
        path: e.path, name: `member-${i}`, maxBytes: 256 * 2 ** 20, sha256: e.sha256, exactBytes: true, sameMount: true,
      })), inputBytes: config.maxSourceBytes, outputBytes: total + 2 * chunk, stdoutBytes: 4096,
      destination: { path: output, directory: false, files: ['archive.zip'] },
    }, signal, async (task) => {
      job.policy()
      for (const [i, entry] of entries.entries()) {
        if (task.inputs[`member-${i}`]?.bytes !== entry.sizeBytes) fail('SOURCE_CHANGED')
        const fd = await open(join(task.input, `member-${i}`), 'r')
        try {
          if (await digest(fd, entry.sizeBytes, job, entry.path) !== entry.sha256) fail('SOURCE_CHANGED')
        } finally { await fd.close() }
      }
      const request = { version, used, limit: config.maxSourceBytes, manifest, report,
        seconds: (job.deadline - performance.now()) / 1000,
        entries: entries.map(e => ({ sizeBytes: e.sizeBytes, sha256: e.sha256, packagePath: e.packagePath })),
      }
      if (Buffer.byteLength(JSON.stringify(request)) > chunk * 4) fail('MANIFEST_LIMIT')
      const first = await task.run(request)
      const result = object(JSON.parse(first.stdout))
      const archive = first.outputs['archive.zip']
      if (!archive || archive.sha256 !== result.sha256 || archive.bytes !== result.size || archive.bytes < 22 || result.chunk !== chunk) fail('ZIP_INVALID')
      const size = archive.bytes
      const chunks = entries.reduce((sum, e) => sum + Math.ceil(e.sizeBytes / chunk), 0)
      const { rssKiB, maxRead } = result
      if (typeof rssKiB !== 'number' || !Number.isSafeInteger(rssKiB) || rssKiB < 0 ||
        result.chunks !== chunks || maxRead !== Math.min(chunk, Math.max(...entries.map(e => e.sizeBytes)))) fail('ZIP_INVALID')
      await task.readback()
      await task.sourceHashes()
      for (const e of entries) {
        const full = join(scope.workspaceRoot, e.path)
        const stat = await ctx.workspaceFiles.stat(scope, full, signal)
        if (stat.absolutePath !== full || stat.version !== e.version || stat.bytes !== e.sizeBytes)
          fail('SOURCE_CHANGED')
      }
      job.policy()
      await job.current()
      job.policy()
      if (Object.is(account.unknown, true)) fail('OUTCOME_UNKNOWN')
      job.tick()
      publication.started = true
      return {
        inputs: entries.map(({ path, sha256, sizeBytes }) => ({ path, sha256, sizeBytes })),
        output: { path: output, sha256: result.sha256, sizeBytes: size, mediaType: 'application/zip' },
        version,
        manifestSha256: createHash('sha256').update(manifest).digest('hex'),
        usage: { sourceBytes: total, sessionBytes: account.used + total, chunkBytes: chunk,
          workerRssKiB: rssKiB, chunks, maxRead },
      }
    })
    account.used += total
    return outcome
  } catch (error) {
    if (
      (error instanceof ExportError && error.code === 'GIS_DELIVERY_OUTCOME_UNKNOWN') ||
      (publication.started && error instanceof SandboxError && ['PUBLICATION_UNKNOWN', 'OUTCOME_UNKNOWN', 'CLEANUP_FAILED'].includes(error.code))
    ) {
      account.unknown = true
      account.used += reserved
      fail('PUBLICATION_UNKNOWN')
    }
    throw error
  } finally {
    account.reserved -= reserved
  }
}
