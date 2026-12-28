/** Validates and publishes a public dataset and its metadata sidecar in a Session workspace. */
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, open, realpath, unlink, type FileHandle } from 'node:fs/promises'
import { posix } from 'node:path'

const byteLimit = 8 * 1024 * 1024
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
const temporaryFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW

const contentTypes = new Map<string, readonly string[]>([
  ['.csv', ['text/csv']],
  ['.tsv', ['text/tab-separated-values']],
  ['.json', ['application/json']],
  ['.geojson', ['application/geo+json', 'application/vnd.geo+json', 'application/json']],
  ['.txt', ['text/plain']],
])
const geoJsonTypes = new Set([
  'Feature', 'FeatureCollection', 'GeometryCollection', 'Point', 'MultiPoint',
  'LineString', 'MultiLineString', 'Polygon', 'MultiPolygon',
])

/** Injected public HTTPS transport, structurally matching `fetchPublicBytes`. */
export type PublicDatasetFetcher = (options: {
  url: string
  maxBytes: number
  timeoutMs: number
  signal?: AbortSignal | undefined
  maxRedirects?: number
  userAgent?: string
}) => Promise<{
  finalUrl: string
  status: number
  contentType: string | null
  contentLength: number | null
  body: Uint8Array
  resolvedIp: string
}>

/** Destination and limits for one approved download. */
export interface PublicDatasetDownloadOptions {
  /** Canonical absolute path to the existing Session workspace. */
  workspaceRoot: string
  /** Workspace-relative path with slash-separated components and an allowlisted extension. */
  relativePath: string
  /** Absolute HTTPS source URL, validated by the public transport. */
  url: string
  /** Overall transport deadline in milliseconds. */
  timeoutMs: number
  /** Positive byte cap. Defaults to 8 MiB, which is also the maximum. */
  maxBytes?: number
  /** Optional cancellation through publication. */
  signal?: AbortSignal | undefined
}

/** Metadata returned on success and stored alongside the unmodified dataset bytes. */
export interface PublicDatasetMetadata {
  schema: 'gis-harness/public-dataset-provenance@1.0'
  sourceUrl: string
  finalUrl: string
  relativePath: string
  contentType: string
  sha256: string
  bytes: number
  fetchedAt: string
}

/** Rejection reason for an invalid download or a destination conflict. */
export class PublicDatasetDownloadError extends Error {
  constructor(
    readonly code: 'PATH_DENIED' | 'DESTINATION_EXISTS' | 'UNSUPPORTED_HOST' | 'INVALID_LIMIT'
      | 'BYTE_LIMIT' | 'CONTENT_TYPE' | 'CONTENT_FORMAT',
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'PublicDatasetDownloadError'
  }
}

function errno(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}

function descriptorPath(directory: FileHandle): string {
  return `/proc/self/fd/${directory.fd}`
}

async function openDirectory(path: string): Promise<FileHandle> {
  try {
    return await open(path, directoryFlags)
  } catch (error) {
    if (errno(error, 'ENOENT') || errno(error, 'ENOTDIR') || errno(error, 'ELOOP')) {
      throw new PublicDatasetDownloadError('PATH_DENIED', 'The workspace path must use real directories.', { cause: error })
    }
    throw error
  }
}

async function assertDirectoryPath(directory: FileHandle, expected: string): Promise<void> {
  if (await realpath(descriptorPath(directory)) !== expected) {
    throw new PublicDatasetDownloadError('PATH_DENIED', 'The workspace directory moved during the download.')
  }
}

async function pathEntry(path: string) {
  try {
    return await lstat(path, { bigint: true })
  } catch (error) {
    if (errno(error, 'ENOENT')) return undefined
    throw error
  }
}

async function assertAvailable(path: string): Promise<void> {
  const entry = await pathEntry(path)
  if (!entry) return
  if (entry.isSymbolicLink()) {
    throw new PublicDatasetDownloadError('PATH_DENIED', 'The dataset or metadata sidecar path is a symbolic link.')
  }
  throw new PublicDatasetDownloadError('DESTINATION_EXISTS', 'The dataset or metadata sidecar already exists.')
}

type FileIdentity = { dev: bigint; ino: bigint }

function sameEntry(entry: FileIdentity | undefined, identity: FileIdentity): boolean {
  return entry !== undefined && entry.dev === identity.dev && entry.ino === identity.ino
}

async function unlinkIfPresent(path: string): Promise<void> {
  try { await unlink(path) } catch (error) {
    if (!errno(error, 'ENOENT')) throw error
  }
}

function validateContent(extension: string, allowed: readonly string[], rawType: string | null, body: Uint8Array): string {
  const contentType = rawType?.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (!allowed.includes(contentType)) {
    throw new PublicDatasetDownloadError('CONTENT_TYPE', `The response media type is missing or incompatible with ${extension}.`)
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body)
  } catch (error) {
    throw new PublicDatasetDownloadError('CONTENT_FORMAT', 'The dataset must be valid UTF-8.', { cause: error })
  }
  if (text.includes('\0')) throw new PublicDatasetDownloadError('CONTENT_FORMAT', 'The dataset contains a NUL byte.')
  if (extension === '.json' || extension === '.geojson') {
    let value: unknown
    try {
      value = JSON.parse(text)
    } catch (error) {
      throw new PublicDatasetDownloadError('CONTENT_FORMAT', 'The dataset must contain valid JSON.', { cause: error })
    }
    if (extension === '.geojson' && (value === null || typeof value !== 'object' || Array.isArray(value)
      || !('type' in value) || typeof value.type !== 'string' || !geoJsonTypes.has(value.type))) {
      throw new PublicDatasetDownloadError('CONTENT_FORMAT', 'The dataset must be an object with a GeoJSON type.')
    }
  }
  return contentType
}

async function cleanUp(actions: (() => Promise<void>)[]): Promise<unknown[]> {
  const errors: unknown[] = []
  for (const action of actions.reverse()) {
    try { await action() } catch (error) { errors.push(error) }
  }
  return errors
}

/**
 * Publish a validated dataset and its sidecar without replacing any existing entry.
 * Directory-relative operations require Linux procfs. Each final entry is published atomically.
 * Parent directories are created only after the download passes validation. The sidecar is
 * published before the dataset. Rollback removes the files staged or published by this download
 * and preserves parent directories. Callers own approval and must supply a public-only fetcher.
 * @param options - Approved URL, destination, transport limits and optional cancellation.
 * @param fetcher - Public transport that enforces the supplied limits and cancellation signal.
 * @returns The download metadata written to `<relativePath>.provenance.json`.
 * @throws PublicDatasetDownloadError for path, conflict, limit or content rejections. Transport,
 * cancellation and filesystem errors propagate. AggregateError reports incomplete cleanup.
 */
export async function downloadPublicDataset(
  options: PublicDatasetDownloadOptions,
  fetcher: PublicDatasetFetcher,
): Promise<PublicDatasetMetadata> {
  const { workspaceRoot, relativePath, url, timeoutMs, signal, maxBytes = byteLimit } = options
  signal?.throwIfAborted()
  const parts = relativePath.split('/')
  if (/[\\:\p{Cc}\p{Cs}]/u.test(relativePath) || parts.some(part => !part || part === '.' || part === '..')) {
    throw new PublicDatasetDownloadError('PATH_DENIED', 'Choose a workspace-relative dataset path without traversal or control characters.')
  }
  const extension = posix.extname(relativePath).toLowerCase()
  const allowed = contentTypes.get(extension)
  if (!allowed) throw new PublicDatasetDownloadError('PATH_DENIED', 'Choose a CSV, TSV, JSON, GeoJSON or TXT filename.')
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > byteLimit) {
    throw new PublicDatasetDownloadError('INVALID_LIMIT', 'The byte cap must be a positive integer up to 8 MiB.')
  }
  if (!posix.isAbsolute(workspaceRoot) || workspaceRoot === '/' || posix.resolve(workspaceRoot) !== workspaceRoot) {
    throw new PublicDatasetDownloadError('PATH_DENIED', 'Use the canonical absolute Session workspace path.')
  }
  if (process.platform !== 'linux') {
    throw new PublicDatasetDownloadError('UNSUPPORTED_HOST', 'Workspace-safe dataset downloads require Linux procfs.')
  }

  const rollback: (() => Promise<void>)[] = []
  const closeDirectories: (() => Promise<void>)[] = []
  const holdDirectory = async (path: string) => {
    const directory = await openDirectory(path)
    closeDirectories.push(() => directory.close())
    return directory
  }
  let failed = false
  try {
    let parent = await holdDirectory('/')
    for (const part of workspaceRoot.slice(1).split('/')) {
      parent = await holdDirectory(`${descriptorPath(parent)}/${part}`)
    }
    await assertDirectoryPath(parent, workspaceRoot)

    signal?.throwIfAborted()
    const { finalUrl, contentType: rawType, body } = await fetcher({ url, maxBytes, timeoutMs, signal })
    signal?.throwIfAborted()
    if (body.byteLength > maxBytes) throw new PublicDatasetDownloadError('BYTE_LIMIT', 'The dataset exceeds the download byte cap.')
    const contentType = validateContent(extension, allowed, rawType, body)
    const metadata: PublicDatasetMetadata = {
      schema: 'gis-harness/public-dataset-provenance@1.0',
      sourceUrl: url,
      finalUrl,
      relativePath,
      contentType,
      sha256: createHash('sha256').update(body).digest('hex'),
      bytes: body.byteLength,
      fetchedAt: new Date().toISOString(),
    }

    let expected = workspaceRoot
    for (const part of parts.slice(0, -1)) {
      await assertDirectoryPath(parent, expected)
      signal?.throwIfAborted()
      const child = `${descriptorPath(parent)}/${part}`
      try {
        await mkdir(child, { mode: 0o700 })
      } catch (error) {
        if (!errno(error, 'EEXIST')) throw error
      }
      parent = await holdDirectory(child)
      expected += `/${part}`
    }

    const target = `${descriptorPath(parent)}/${posix.basename(relativePath)}`
    const sidecar = `${target}.provenance.json`
    await assertAvailable(target)
    await assertAvailable(sidecar)
    const entries = [
      { destination: sidecar, data: `${JSON.stringify(metadata, null, 2)}\n` },
      { destination: target, data: body },
    ]
    const staged: { temporary: string; destination: string; identity: FileIdentity }[] = []
    for (const { destination, data } of entries) {
      await assertDirectoryPath(parent, expected)
      signal?.throwIfAborted()
      const temporary = `${descriptorPath(parent)}/.gis-dataset-${randomUUID()}.tmp`
      const file = await open(temporary, temporaryFlags, 0o600)
      let identity: FileIdentity | undefined
      rollback.push(async () => {
        if (!identity || sameEntry(await pathEntry(temporary), identity)) await unlinkIfPresent(temporary)
      })
      try {
        identity = await file.stat({ bigint: true })
        await file.writeFile(data)
      } finally { await file.close() }
      staged.push({ temporary, destination, identity })
    }
    for (const { temporary, destination, identity } of staged) {
      await assertDirectoryPath(parent, expected)
      const source = await pathEntry(temporary)
      if (!source?.isFile() || !sameEntry(source, identity)) {
        throw new PublicDatasetDownloadError('PATH_DENIED', 'The staged dataset file changed before publication.')
      }
      signal?.throwIfAborted()
      try {
        await link(temporary, destination)
      } catch (error) {
        if (errno(error, 'EEXIST')) {
          throw new PublicDatasetDownloadError('DESTINATION_EXISTS', 'The dataset or metadata sidecar already exists.', { cause: error })
        }
        throw error
      }
      let linkedIdentity = identity
      rollback.push(async () => {
        if (sameEntry(await pathEntry(destination), linkedIdentity)) await unlinkIfPresent(destination)
      })
      const published = await pathEntry(destination)
      if (!published?.isFile() || !sameEntry(published, identity)) {
        // The source name may have changed between its identity check and link().
        if (published && sameEntry(await pathEntry(temporary), published)) linkedIdentity = published
        throw new PublicDatasetDownloadError('PATH_DENIED', 'The published dataset file changed during publication.')
      }
      await unlink(temporary)
    }
    await assertDirectoryPath(parent, expected)
    signal?.throwIfAborted()
    return metadata
  } catch (error) {
    failed = true
    const cleanupErrors = [...await cleanUp(rollback), ...await cleanUp(closeDirectories)]
    if (cleanupErrors.length) throw new AggregateError([error, ...cleanupErrors], 'Dataset download failed and cleanup was incomplete.', { cause: error })
    throw error
  } finally {
    if (!failed) {
      const errors = await cleanUp(closeDirectories)
      if (errors.length) throw new AggregateError(errors, 'The dataset and metadata sidecar were published, but closing workspace handles failed.')
    }
  }
}
