/** Bounded byte identity only; GIS parsing belongs to the configured producers. */
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { resolve, join, sep, relative, isAbsolute } from 'node:path'
import { createHash } from 'node:crypto'

/** Stable redacted failures, including host callback failures. */
export class IndexError extends Error {
  /** @param code - Stable business code without path diagnostics. */
  constructor(readonly code: string) { super(`GIS_METADATA_INDEX:${code}`) }
}
/** @param path - Session-relative source. @returns Validated path without normalization. */
export function safePath(path: string): string {
  if (typeof path !== 'string' || path.length < 1 || path.length > 512 || isAbsolute(path)
    || Array.from(path).some(c => c.charCodeAt(0) < 32 || c === ':' || c.charCodeAt(0) === 92)
    || path.split('/').some(p => !p || p === '.' || p === '..' || p.startsWith('.'))) throw new IndexError('PATH')
  return path
}
/** @param root - Absolute root. @param child - Resolved file. @returns Strict containment. */
export function within(root: string, child: string): boolean {
  const part = relative(root, child)
  return part !== '' && part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part)
}
/** Hash one authorized source without directory enumeration or format decoding.
 * @param root - Session root authorized by deployment.
 * @param path - Safe relative source.
 * @param maxBytes - Remaining operation and Session allowance.
 * @param signal - Cooperative cancellation.
 * @returns SHA-256 and actual byte count.
 */
export async function identity(
  root: string, path: string, maxBytes: number, signal: AbortSignal, onRead: (bytes: number) => void = () => {},
): Promise<{ sha256: string; bytes: number }> {
  safePath(path)
  if (process.platform !== 'linux') throw new IndexError('NOT_IMPLEMENTED')
  const full = resolve(root, path)
  if (!within(root, full)) throw new IndexError('PATH')
  let component: string = sep
  for (const name of full.split(sep).filter(Boolean)) {
    signal.throwIfAborted(); component = join(component, name)
    if ((await lstat(component)).isSymbolicLink()) throw new IndexError('PATH')
  }
  const sidecars = async () => {
    if (path.toLowerCase().endsWith('.gpkg')) for (const suffix of ['-wal', '-shm', '-journal']) {
      try { await lstat(full + suffix) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
      throw new IndexError('SOURCE_UNAVAILABLE')
    }
  }
  await sidecars()
  const before = await lstat(full, { bigint: true })
  if (!before.isFile() || before.size > BigInt(maxBytes)) throw new IndexError('LIMIT_EXCEEDED')
  const fd = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await fd.stat({ bigint: true })
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.size !== before.size
      || await realpath(`/proc/self/fd/${fd.fd}`) !== full) throw new IndexError('SOURCE_CHANGED')
    const hash = createHash('sha256'), buffer = Buffer.alloc(65536)
    let bytes = 0
    for (;;) {
      signal.throwIfAborted()
      const remaining = Math.min(Number(stat.size) - bytes, maxBytes - bytes)
      if (remaining <= 0) break
      const read = await fd.read(buffer, 0, Math.min(buffer.length, remaining), null)
      if (read.bytesRead === 0) break
      bytes += read.bytesRead
      onRead(read.bytesRead)
      hash.update(buffer.subarray(0, read.bytesRead))
    }
    await sidecars()
    const after = await fd.stat({ bigint: true }), named = await lstat(full, { bigint: true })
    if (bytes !== Number(stat.size) || after.mtimeNs !== stat.mtimeNs || after.ctimeNs !== stat.ctimeNs
      || named.ino !== stat.ino || named.dev !== stat.dev || await realpath(full) !== full) throw new IndexError('SOURCE_CHANGED')
    signal.throwIfAborted()
    return { sha256: hash.digest('hex'), bytes }
  } finally { await fd.close() }
}

/** Supported scientific array and vector containers. */
export type ScientificFormat = 'netcdf' | 'hdf5' | 'zarr' | 'geoparquet'

/** A stat observation for one authorized regular file in a Zarr store. */
export interface ScientificMember {
  /** Relative to the store, with forward slash separators. */
  path: string
  bytes: number
  version: string
}

/** Bounded discovery evidence for later content verification. Versions describe stat observations. */
export type ScientificDiscovery = {
  path: string
  version: string
  bytes: number
} & ({ kind: 'file'; format: Exclude<ScientificFormat, 'zarr'> } | { kind: 'zarr'; format: 'zarr'; members: ScientificMember[] })

/** Deployment binding to WorkspaceDirectoryReader.read. */
export type ScientificDirectoryRead = (request: {
  /** Canonical absolute workspace root. */
  root: string
  /** Session and workspace identity bound to the cursor. */
  scope: string
  /** Workspace-relative Zarr store. */
  path: string
  /** Include nested arrays and groups. */
  recursive: true
  /** Maximum traversal depth below the store. */
  maxDepth: number
  /** Maximum number of entries across all pages. */
  maxEntries: number
  /** Maximum total stored file bytes. */
  maxBytes: number
  /** Maximum length of a workspace-relative member path. */
  maxPathLength: number
  /** Time allowance for one page in milliseconds. */
  timeoutMs: number
  /** Maximum entries returned per page. */
  limit: number
  /** Authenticated continuation from the preceding page. Omit for the first page. */
  cursor?: string
  /** Cancels enumeration on timeout, caller cancellation or disposal. */
  signal: AbortSignal
  authorize(path: string, signal: AbortSignal): Promise<boolean>
}) => Promise<{
  /** Authorized members observed on this page. */
  entries: {
    /** Workspace-relative entry name. */
    path: string
    /** Regular file or traversable directory. */
    type: 'file' | 'directory'
    /** Stored file size in bytes, zero for directories. */
    bytes: number
    /** Stat identity used to detect changes during inspection. */
    version: string
    /** Filesystem hard link count. */
    links: number
  }[]
  /** Continuation for the next page, or null at the end. */
  nextCursor: string | null
  /** Count of excluded entries. Any omission invalidates the inventory. */
  omitted: number
  /** Whether a traversal limit prevented a complete scan. */
  truncated: boolean
  /** Limit that stopped enumeration, or null for an unrestricted page. */
  truncation: string | null
}>

/** Trusted offline image, codec paths and budgets for read-only inspection. */
export interface ScientificConfig {
  /** Absolute path to the local Docker-compatible client. */
  engine: string
  /** Local Unix socket, defaulting to /var/run/docker.sock. */
  socket?: string
  /** Locally provisioned scientific image reference. Pulls are disabled. */
  image: string
  /** Optional SELinux level provisioned for the existing read-only source and codec labels. */
  selinuxLevel?: string
  /** Absolute path to the read-only scientific codec directory. */
  codecDirectory: string
  /** Absolute path to the read-only raster runtime module. */
  rasterRuntime: string
  /** Host directory reader shared across the pages of a Zarr scan. */
  readDirectory: ScientificDirectoryRead
  /** Maximum Zarr entries and scientific inventory size. */
  maxMembers: number
  /** Maximum directory depth for a Zarr scan. */
  maxDepth: number
  /** Maximum total stored bytes in a Zarr store. */
  maxStoredBytes: number
  /** Maximum source bytes read during one inspection. */
  maxReadBytes: number
  /** Maximum source read operations per inspection. */
  maxReadCalls: number
  /** Coordinate byte budget. An oversized axis has unknown extent. */
  maxCoordinateBytes: number
  /** Maximum decoded bytes allowed for Zarr data. */
  maxDecompressedBytes: number
  /** Memory ceiling in bytes for the offline inspection container. */
  memoryBytes: number
}

const sourceStamp = (info: import('node:fs').BigIntStats) =>
  [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs, info.mode, info.nlink].join(':')

/** @param config - Scientific deployment. @returns Whether the deployment supplies bounded inspection. */
export function validScientificConfig(config: ScientificConfig): boolean {
  return [config.engine, config.socket ?? '/var/run/docker.sock', config.codecDirectory, config.rasterRuntime].every(p => isAbsolute(p) && !/[:,"\r\n]/u.test(p))
    && /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,200}$/u.test(config.image)
    && (config.selinuxLevel === undefined || /^s[0-9]+(?::c[0-9]+(?:,c[0-9]+)*)?$/u.test(config.selinuxLevel))
    && typeof config.readDirectory === 'function'
    && ([
      [config.maxMembers, 16384], [config.maxDepth, 32], [config.maxStoredBytes, Number.MAX_SAFE_INTEGER],
      [config.maxReadBytes, 64 * 2 ** 20], [config.maxReadCalls, 100_000], [config.maxCoordinateBytes, 8 * 2 ** 20],
      [config.maxDecompressedBytes, 512 * 2 ** 20], [config.memoryBytes, 1024 * 2 ** 20],
    ] as const).every(([value, max]) => Number.isSafeInteger(value) && value > 0 && value <= max)
}

/** Observe an authorized source and, for Zarr, collect every authorized member in canonical path order.
 * Only Zarr metadata files may have hidden names.
 * @param root - Canonical Session root. @param scope - Session scope for the scanner.
 * @param path - Workspace-relative source. @param config - Deployment scan and producer limits.
 * @param timeoutMs - Scan time allowance. @param signal - Operation cancellation.
 * @param authorize - Live authorization for the root and each member.
 * @returns Complete stat evidence. Truncated inventories and unsafe members fail before inspection.
 */
export async function discoverScientificSource(root: string, scope: string, path: string, config: ScientificConfig,
  timeoutMs: number, signal: AbortSignal,
  authorize: (path: string, signal: AbortSignal) => Promise<boolean>): Promise<ScientificDiscovery> {
  safePath(path)
  const extension = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
  const format = ['nc', 'nc4', 'cdf', 'netcdf'].includes(extension) ? 'netcdf'
    : ['h5', 'hdf5', 'hdf', 'he5'].includes(extension) ? 'hdf5'
      : ['geoparquet', 'parquet'].includes(extension) ? 'geoparquet' : extension === 'zarr' ? 'zarr' : null
  if (!format) throw new IndexError('UNSUPPORTED_SCIENTIFIC_FORMAT')
  if (!await authorize(path, signal)) throw new IndexError('PERMISSION_DENIED')
  const full = resolve(root, path)
  if (!within(root, full) || await realpath(full) !== full) throw new IndexError('PATH')
  const before = await lstat(full, { bigint: true })
  const base = { path, version: sourceStamp(before), bytes: Number(before.size) }
  signal.throwIfAborted()
  if (!Number.isSafeInteger(base.bytes)) throw new IndexError('LIMIT_EXCEEDED')
  if (format !== 'zarr') {
    if (!before.isFile()) throw new IndexError('SOURCE_UNAVAILABLE')
    if (format === 'geoparquet') {
      if (before.nlink !== 1n) throw new IndexError('PATH')
      if (base.bytes > config.maxStoredBytes) throw new IndexError('LIMIT_EXCEEDED')
    }
    return { ...base, kind: 'file', format }
  }
  if (!before.isDirectory()) throw new IndexError('SOURCE_UNAVAILABLE')
  const authorizeMember = (member: string, memberSignal: AbortSignal) => {
    const parts = member.split('/')
    if (parts.some((part, index) => part.startsWith('.') && (index !== parts.length - 1
      || !['.zgroup', '.zarray', '.zattrs', '.zmetadata'].includes(part)))) throw new IndexError('PATH')
    return authorize(member, memberSignal)
  }
  const members: ScientificMember[] = []
  const observations: [string, string][] = []
  let bytes = 0, cursor: string | undefined
  do {
    signal.throwIfAborted()
    const page = await config.readDirectory({ root, scope, path, recursive: true, signal, authorize: authorizeMember,
      maxDepth: config.maxDepth, maxEntries: config.maxMembers, maxBytes: config.maxStoredBytes,
      maxPathLength: 4096, timeoutMs: Math.min(timeoutMs, 60000), limit: 200, ...(cursor ? { cursor } : {}) })
      .catch((error: unknown) => {
        if (error instanceof Error && 'code' in error) {
          if (error.code === 'WORKSPACE_CURSOR') throw new IndexError('INVALID_CURSOR')
          if (error.code === 'WORKSPACE_STALE') throw new IndexError('SOURCE_CHANGED')
        }
        throw error
      })
    if (page.omitted || page.truncation === 'omitted') throw new IndexError('PATH')
    if (page.truncated) throw new IndexError(page.truncation === 'time' ? 'TIMEOUT' : 'LIMIT_EXCEEDED')
    for (const entry of page.entries) {
      const name = entry.path.slice(path.length + 1)
      if (!entry.path.startsWith(path + '/') || !name || name.split('/').length > config.maxDepth
        || observations.length >= config.maxMembers) throw new IndexError('LIMIT_EXCEEDED')
      observations.push([name, entry.version])
      if (entry.type === 'directory') {
        if (name.split('/').at(-1)?.startsWith('.')) throw new IndexError('PATH')
        continue
      }
      bytes += entry.bytes
      if (bytes > config.maxStoredBytes) throw new IndexError('LIMIT_EXCEEDED')
      if (entry.links !== 1) throw new IndexError('PATH')
      members.push({ path: name, bytes: entry.bytes, version: entry.version })
    }
    if (page.nextCursor && (page.nextCursor === cursor || page.entries.length === 0)) throw new IndexError('INVALID_CURSOR')
    cursor = page.nextCursor ?? undefined
  } while (cursor)
  if (!members.length) throw new IndexError('SOURCE_UNAVAILABLE')
  if (sourceStamp(await lstat(full, { bigint: true })) !== base.version || await realpath(full) !== full) throw new IndexError('SOURCE_CHANGED')
  signal.throwIfAborted()
  const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
  members.sort((a, b) => order(a.path, b.path))
  observations.sort(([a], [b]) => order(a, b))
  const version = createHash('sha256').update(JSON.stringify([base.version, observations])).digest('hex')
  return { kind: 'zarr', format, path, version, bytes, members }
}
