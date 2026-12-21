/** Host-only byte measurements. Discovery versions detect concurrent changes and never enter approval digests. */
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import { canonicalHash, compare } from './canonical.ts'
import { portableExtensionPath } from './workflow-extension-store.ts'
import { WorkflowValidationError } from './workflow-schema.ts'

const defaultBytes = 512 * 2 ** 20
const pathSchema = z.string().max(4096).refine(portableExtensionPath)

/** Compact evidence stored once per distinct path in an input table. */
export const workflowContentSchema = z.strictObject({
  path: pathSchema, kind: z.enum(['file', 'zarr']), sizeBytes: z.int().positive(), sha256: z.string().regex(/^[a-f0-9]{64}$/u),
})

/** A file hash or the SHA-256 of ordered [member path, byte count, file hash] tuples. */
export type WorkflowContent = z.infer<typeof workflowContentSchema>

/** Execution-only member keys are relative to the Zarr root and use forward slashes. */
export type WorkflowExpectedInput = WorkflowContent & {
  readonly members?: Readonly<Record<string, { readonly sha256: string; readonly sizeBytes: number }>>
}

/** Host limits apply across all distinct input paths, including every Zarr member. */
export interface WorkflowContentOptions {
  readonly workspaceRoot: string
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly maxBytes?: number
  /** Raising maxBytes above 512 MiB also requires this separate Host grant. */
  readonly allowLargeFiles?: boolean
  /** Optional ScientificDiscovery observations for a freshness check before approval. */
  readonly discovery?: ReadonlyMap<string, {
    readonly kind: 'file' | 'zarr'
    readonly path: string
    readonly bytes: number
    readonly version: string
    readonly members?: readonly { path: string; version: string; bytes: number }[]
  }>
  readonly authorize?: (path: string, signal: AbortSignal) => Promise<boolean>
}

function refuse(code: 'BUDGET_EXCEEDED' | 'INVALID_BATCH_FIELD', cause?: unknown): never {
  throw new WorkflowValidationError({ code, path: 'params.batch.content' }, { cause })
}

function stamp(info: BigIntStats) {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs, info.mode, info.nlink].join(':')
}

async function checkSidecars(path: string) {
  if (!/\.gpkg$/iu.test(path)) return
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try {
      await lstat(path + suffix)
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue
      throw error
    }
    refuse('INVALID_BATCH_FIELD')
  }
}

/** Stream authorized files serially and reject inconsistent inventories. No partial result survives failure.
 * @param paths - Bound workspace paths from typed input slots.
 * @param options - Canonical Session root, authorization and cumulative read limits.
 * @returns One digest per distinct path, with member hashes for staging only.
 */
export async function resolveWorkflowContent(paths: Iterable<string>, options: WorkflowContentOptions):
Promise<ReadonlyMap<string, WorkflowExpectedInput>> {
  const { workspaceRoot, timeoutMs = 60_000, maxBytes = defaultBytes, authorize } = options
  options.signal?.throwIfAborted()
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 || timeoutMs > 2_147_483_647) refuse('BUDGET_EXCEEDED')
  if (!isAbsolute(workspaceRoot) || resolve(workspaceRoot) !== workspaceRoot) refuse('INVALID_BATCH_FIELD')
  let remaining = options.allowLargeFiles === true ? maxBytes : Math.min(maxBytes, defaultBytes)
  const timeout = AbortSignal.timeout(timeoutMs)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  const deadline = performance.now() + timeoutMs
  const check = () => {
    options.signal?.throwIfAborted()
    if (timeout.aborted || performance.now() >= deadline) refuse('BUDGET_EXCEEDED')
  }
  const versions = new Map<string, string>()
  const buffer = Buffer.allocUnsafe(64 * 1024)
  const result = new Map<string, WorkflowExpectedInput>()

  async function observe(path: string) {
    check()
    if (!pathSchema.safeParse(path).success || (authorize && !await authorize(path, signal))) refuse('INVALID_BATCH_FIELD')
    check()
    const full = join(workspaceRoot, path)
    if (await realpath(full) !== full) refuse('INVALID_BATCH_FIELD')
    const info = await lstat(full, { bigint: true })
    if (versions.has(full) && versions.get(full) !== stamp(info)) refuse('INVALID_BATCH_FIELD')
    versions.set(full, stamp(info))
    return info
  }

  async function measure(path: string, info: BigIntStats) {
    if (!info.isFile() || info.nlink !== 1n) refuse('INVALID_BATCH_FIELD')
    if (info.size > BigInt(remaining)) refuse('BUDGET_EXCEEDED')
    const full = join(workspaceRoot, path)
    await checkSidecars(full)
    const fd = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      if (stamp(await fd.stat({ bigint: true })) !== stamp(info) || await realpath(full) !== full ||
        (process.platform === 'linux' && await realpath(`/proc/self/fd/${fd.fd}`) !== full)) refuse('INVALID_BATCH_FIELD')
      const hash = createHash('sha256')
      const sizeBytes = Number(info.size)
      for (let read = 0; read < sizeBytes;) {
        check()
        const { bytesRead } = await fd.read(buffer, 0, Math.min(buffer.length, sizeBytes - read), null)
        if (!bytesRead) refuse('INVALID_BATCH_FIELD')
        read += bytesRead
        remaining -= bytesRead
        hash.update(buffer.subarray(0, bytesRead))
      }
      if (stamp(await fd.stat({ bigint: true })) !== stamp(info)) refuse('INVALID_BATCH_FIELD')
      return { sizeBytes, sha256: hash.digest('hex') }
    } finally {
      await fd.close()
    }
  }

  async function zarr(path: string): Promise<WorkflowExpectedInput> {
    const members: [string, number, string][] = []
    const observations: [string, string][] = []
    let sizeBytes = 0
    async function visit(prefix: string, depth: number) {
      const dir = await opendir(join(workspaceRoot, path, prefix))
      for await (const entry of dir) {
        check()
        if (observations.length >= 16_384 || depth > 32) refuse('BUDGET_EXCEEDED')
        if (entry.name.includes('\uFFFD')) refuse('INVALID_BATCH_FIELD')
        const name = prefix + entry.name
        const relative = path + '/' + name
        const info = await observe(relative)
        observations.push([name, stamp(info)])
        if (info.isDirectory()) await visit(name + '/', depth + 1)
        else {
          const file = await measure(relative, info)
          sizeBytes += file.sizeBytes
          members.push([name, file.sizeBytes, file.sha256])
        }
      }
    }
    await visit('', 1)
    if (!sizeBytes) refuse('INVALID_BATCH_FIELD')
    members.sort(([a], [b]) => compare(a, b))
    const discovery = options.discovery?.get(path)
    if (discovery) {
      observations.sort(([a], [b]) => compare(a, b))
      const version = canonicalHash([versions.get(join(workspaceRoot, path)), observations])
      if (discovery.version !== version || discovery.members?.length !== members.length ||
        discovery.members.some((member, index) => {
          const observed = members[index]
          return !observed || member.path !== observed[0] || member.bytes !== observed[1] ||
            member.version !== versions.get(join(workspaceRoot, path, member.path))
        })) refuse('INVALID_BATCH_FIELD')
    }
    return { path, kind: 'zarr', sizeBytes, sha256: canonicalHash(members),
      members: Object.freeze(Object.fromEntries(members.map(([name, sizeBytes, sha256]) =>
        [name, Object.freeze({ sizeBytes, sha256 })]))) }
  }

  try {
    for (const path of [...new Set(paths)].sort(compare)) {
      if (/\.shp$/iu.test(path)) refuse('INVALID_BATCH_FIELD')
      const info = await observe(path)
      const discovery = options.discovery?.get(path)
      if (discovery && (discovery.path !== path || (discovery.kind === 'file' && discovery.version !== stamp(info)))) {
        refuse('INVALID_BATCH_FIELD')
      }
      const entry: WorkflowExpectedInput = info.isDirectory() && /\.zarr$/iu.test(path)
        ? await zarr(path) : { path, kind: 'file', ...await measure(path, info) }
      if (!entry.sizeBytes || discovery && (discovery.kind !== entry.kind || discovery.bytes !== entry.sizeBytes)) {
        refuse('INVALID_BATCH_FIELD')
      }
      result.set(path, Object.freeze(entry))
    }
    for (const [full, version] of versions) {
      check()
      await checkSidecars(full)
      if (await realpath(full) !== full || stamp(await lstat(full, { bigint: true })) !== version) refuse('INVALID_BATCH_FIELD')
    }
    check()
    return result
  } catch (error) {
    check()
    if (error instanceof WorkflowValidationError) throw error
    refuse('INVALID_BATCH_FIELD', error)
  }
}
