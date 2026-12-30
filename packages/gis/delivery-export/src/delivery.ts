/** Bounded archive transaction over sealed workspace files. */
import { withSandbox, SandboxError, type Sandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type { Config } from './index.ts'
import { ExportError, fail, object } from './receipt.ts'
import { resourceBudget } from './bundle.ts'
import { matchesReadback, type archivePlan, type Fingerprint } from './packing.ts'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const worker = fileURLToPath(new URL('./zip-worker.py', import.meta.url))
const chunk = 65536
const ledger = new WeakMap<object, { used: number; reserved: number; unknown: boolean }>()
/** Workspace source and its approved ZIP member name. */
export type DeliveryInput = { path: string; size: unknown; sha256: string; packagePath: string }

type ProductionManifest = { path: string; sha256: string; sizeBytes: number; version: string }

/** Transaction requirements shared by Session and DAG archives. */
export type DeliveryJob<I extends DeliveryInput, M extends Fingerprint> = {
  session: object
  scope: WorkspaceFileScope
  signal: AbortSignal
  policy(): void
  tick(): void
  deadline: number
  current(): void | Promise<void>
  beforePublish?: () => void
  productionManifest?: ProductionManifest
  items: I[]
  output: string
  archiveLimits?: {
    memberBytes: number
    archiveBytes: number
    documentBytes: number
    overheadBytes: number
    requestBytes: number
  }
  plan(entries: readonly (I & { sizeBytes: number })[], task: Sandbox): Promise<ReturnType<typeof archivePlan<M>>>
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

/** Reject non-canonical source paths before resolving them in the workspace.
 * @param path - Recorded workspace-relative source path.
 */
export function checkSourcePath(path: string): void {
  const parts = path.split('/')
  if (path.length > 1024 || /[\\:%|\x00-\x1f]/.test(path) || parts.length > 64 ||
    parts.some(part => !part || part.endsWith('.') || part !== part.trim())) fail('PATH')
}

async function sourceStat(ctx: Context, scope: WorkspaceFileScope, signal: AbortSignal, path: string, size: unknown) {
  checkSourcePath(path)
  const full = join(scope.workspaceRoot, path)
  let parent = scope.workspaceRoot
  for (const part of path.split('/')) {
    parent = join(parent, part)
    const info = await lstat(parent)
    if (parent === full ? !info.isFile() || info.nlink !== 1 : !info.isDirectory()) fail('PATH')
  }
  const stat = await ctx.workspaceFiles.stat(scope, full, signal)
  if (stat.absolutePath !== full || stat.bytes === undefined || (size !== undefined && size !== stat.bytes))
    fail('SOURCE_CHANGED')
  return { full, sizeBytes: stat.bytes, version: stat.version }
}

/** Read the producer's original JSON bytes without normalizing numbers or whitespace.
 * @param ctx - Native workspace provider.
 * @param scope - Invoking Session and authorized root.
 * @param signal - Export deadline and cancellation.
 * @param output - Authenticated cartography manifest reference.
 * @returns Raw bytes and the file identity to retain through sandbox publication.
 */
export async function readProductionManifest(
  ctx: Context, scope: WorkspaceFileScope, signal: AbortSignal, output: Pick<DeliveryInput, 'path' | 'sha256' | 'size'>,
) {
  const { path, sha256, size } = output
  const { full, sizeBytes, version } = await sourceStat(ctx, scope, signal, path, size)
  if (sizeBytes !== size || sizeBytes < 1 || sizeBytes > 128 * 1024) fail('MANIFEST_LIMIT')
  const bytes = Buffer.alloc(sizeBytes)
  for (let offset = 0; offset < sizeBytes; ) {
    const length = Math.min(chunk, sizeBytes - offset)
    const page = await ctx.workspaceFiles.readBytes(scope, full, { range: { offset, length } }, signal)
    if (page.absolutePath !== full || page.version !== version || page.bytes !== sizeBytes ||
      page.offset !== offset || page.data.byteLength !== length || page.eof !== (offset + length === sizeBytes))
      fail('SOURCE_CHANGED')
    bytes.set(page.data, offset)
    offset += length
  }
  return { bytes, pin: { path, sha256, sizeBytes, version } }
}

/** @param ctx - local providers. @param config - validated policy. @param job - one authorized delivery.
 * @param runSandbox - Isolated worker transaction.
 * @returns Verified archive locator after exclusive publication. An uncertain commit blocks further exports.
 */
export async function deliver<I extends DeliveryInput, M extends Fingerprint>(
  ctx: Context, config: Config, job: DeliveryJob<I, M>, runSandbox: typeof withSandbox = withSandbox,
) {
  const { scope, output, items, signal, archiveLimits } = job
  const memberBytes = archiveLimits?.memberBytes ?? 256 * 2 ** 20
  const inputBytes = Math.min(config.maxSourceBytes, archiveLimits?.archiveBytes ?? config.maxSourceBytes)
  const documentBytes = archiveLimits?.documentBytes ?? chunk
  const overheadBytes = archiveLimits?.overheadBytes ?? 2 * chunk
  const requestBytes = archiveLimits?.requestBytes ?? 4 * chunk
  job.policy()
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,80}\.zip$/.test(output)) fail('PATH')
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
  const entries: (I & { sizeBytes: number; version: string })[] = []
  let total = 0,
    reserved = 0
  const publication = { started: false }

  try {
    for (const item of items) {
      job.tick()
      const { full, sizeBytes: size, version } = await sourceStat(ctx, scope, signal, item.path, item.size)
      if (size < 1 || size > memberBytes) fail('FILE_LIMIT')
      total += size
      if (total > inputBytes) fail('OPERATION_LIMIT')
      if (/\.gpkg$/i.test(item.path)) await refuseSidecars(full)
      entries.push({ ...item, sizeBytes: size, version })
    }
    const used = account.used + account.reserved
    if (used + total > 2 ** 30) fail('SESSION_LIMIT')
    reserved = total
    account.reserved += total
    job.policy()
    // The sandbox holds no-follow descriptors through commit. Only numbered inputs enter the ZIP.
    const sources = job.productionManifest ? [...entries, job.productionManifest] : entries
    if (total + (job.productionManifest?.sizeBytes ?? 0) > inputBytes) fail('OPERATION_LIMIT')
    const inputs = sources.map(({ path, sha256, sizeBytes }, i) => ({
      path, name: i < entries.length ? `member-${i}` : 'production.json',
      maxBytes: memberBytes, sizeBytes, sha256, exactBytes: true, sameMount: true,
    }))
    const outcome = await runSandbox({
      governance: resourceBudget, root: scope.workspaceRoot, worker, inputs,
      inputBytes, outputBytes: Math.min(total + overheadBytes, archiveLimits?.archiveBytes ?? Infinity), stdoutBytes: 32768,
      ...(job.beforePublish && { beforePublish: job.beforePublish }),
      destination: { path: output, directory: false, files: ['archive.zip'] },
    }, signal, async (task) => {
      job.policy()
      for (const input of inputs) {
        if (task.inputs[input.name]?.bytes !== input.sizeBytes) fail('SOURCE_CHANGED')
      }
      const plan = await job.plan(entries, task)
      const { version, documents, manifest } = plan
      if (archiveLimits && 22 + plan.expected.reduce((sum, member) =>
        sum + member.sizeBytes + 76 + 2 * Buffer.byteLength(member.packagePath), 0) > archiveLimits.archiveBytes) {
        fail('OPERATION_LIMIT')
      }
      if (Buffer.byteLength(manifest) > documentBytes ||
        documents.some(document => Buffer.byteLength(document.payload) > documentBytes)) fail('MANIFEST_LIMIT')
      const request = { version, used, limit: inputBytes, manifest, documents,
        seconds: (job.deadline - performance.now()) / 1000,
        entries: entries.map(e => ({ sizeBytes: e.sizeBytes, sha256: e.sha256, packagePath: e.packagePath })),
      }
      if (Buffer.byteLength(JSON.stringify(request)) > requestBytes) fail('MANIFEST_LIMIT')
      const first = await task.run(request)
      const result = object(JSON.parse(first.stdout))
      const archive = first.outputs['archive.zip']
      if (!archive || archive.sha256 !== result.sha256 || archive.bytes !== result.size || archive.bytes < 22 || result.chunk !== chunk)
        fail('ZIP_INVALID')
      const size = archive.bytes
      const chunks = entries.reduce((sum, e) => sum + Math.ceil(e.sizeBytes / chunk), 0)
      const { rssKiB, maxRead } = result
      if (typeof rssKiB !== 'number' || !Number.isSafeInteger(rssKiB) || rssKiB < 0 ||
        result.chunks !== chunks || maxRead !== Math.min(chunk, Math.max(0, ...entries.map(e => e.sizeBytes)))) fail('ZIP_INVALID')
      const second = await task.run({ ...request, verify: true, seconds: (job.deadline - performance.now()) / 1000 })
      if (!matchesReadback(JSON.parse(second.stdout), plan, archive)) fail('READBACK')
      const hashes = await task.sourceHashes()
      if (inputs.some(input => hashes[input.name] !== input.sha256)) fail('SOURCE_CHANGED')
      for (const e of sources) {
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
        output: { path: output, sha256: archive.sha256, sizeBytes: size, mediaType: 'application/zip' },
        version,
        manifestSha256: plan.manifestEntry.sha256,
        manifest: { ...plan.manifestEntry, role: 'manifest', mediaType: plan.manifestMediaType },
        members: plan.artifacts,
        usage: { sourceBytes: total, sessionBytes: account.used + total, chunkBytes: chunk,
          workerRssKiB: rssKiB, chunks, maxRead },
      }
    })
    account.used += total
    return outcome
  } catch (error) {
    if (
      (error instanceof ExportError && error.code === 'GIS_DELIVERY_OUTCOME_UNKNOWN') ||
      (publication.started && error instanceof SandboxError &&
        ['PUBLICATION_UNKNOWN', 'OUTCOME_UNKNOWN', 'CLEANUP_FAILED'].includes(error.code))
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

/** Run an archive transaction with DAG-specific failure codes.
 * @param ctx - Host file and policy providers.
 * @param config - Validated local policy.
 * @param job - Prepared DAG archive.
 * @param runSandbox - Worker transaction and exclusive publisher.
 * @returns Archive fingerprints after publication.
 */
export async function deliverDag<I extends DeliveryInput, M extends Fingerprint>(
  ctx: Context, config: Config, job: Omit<DeliveryJob<I, M>, 'current'> & { current(): void }, runSandbox: typeof withSandbox,
) {
  try {
    return await deliver(ctx, config, { ...job, beforePublish: () => { job.current() } }, runSandbox)
  } catch (error) {
    if (error instanceof ExportError) throw error
    if (error instanceof SandboxError && error.code === 'INPUT_CHANGED') {
      throw new ExportError('DAG_ARTIFACT_MISMATCH', 'compare the delivery bytes with the workflow receipt')
    }
    if (error instanceof SandboxError && error.code === 'PROCESS_FAILED' && !error.diagnostic) {
      throw new ExportError('ZIP_INVALID', 'check the structure of each delivery source before retrying')
    }
    job.tick()
    throw error
  }
}
