/** Filesystem primitives for private registry trees and durable publication. */
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, open, opendir, readdir, rename, rm, rmdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, join, win32 } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { AssetRegistryError } from './errors.ts'
import { encode, indexLimit, isDigest, isPathSegment, parseSnapshot } from './validation.ts'
import { hostPython } from './sanitize.ts'
import type { AssetSnapshot } from './types.ts'

type DirectoryRequest = { path: string } & (
  | { op: 'verify' | 'ensure'; kind: 'directory' }
  | { op: 'mkdir' }
)
type WindowsEntry = { path: string } & (
  | { op: 'read'; maxBytes: number; private: boolean; optional: false }
  | { op: 'write'; data: Uint8Array; replace: boolean }
  | { op: 'move'; target: string; directory: true; replace: false }
  | { op: 'remove'; directory: boolean; recursive: boolean; optional: boolean }
)

function windowsPython(): string {
  const python = process.env.GIS_HOST_PYTHON
  if (!python || !/^[a-z]:\\[^:\0]+\.exe$/iu.test(python) || win32.normalize(python) !== python)
    throw new AssetRegistryError('IO_ERROR', 'Windows registry storage requires the trusted launcher Python.')
  return python
}

function hardwareEntry(): URL {
  // The private registry ships with the catalog, which declares and installs the runner.
  const require = createRequire(import.meta.resolve('@deepseek-ai/dsh-gis-plugin-catalog/package.json'))
  return pathToFileURL(require.resolve('@deepseek-ai/dsh-gis-sandbox-runner/hardware'))
}

async function windowsDirectory(request: DirectoryRequest): Promise<void> {
  const python = windowsPython()
  const hardware = await import(hardwareEntry().href) as { windowsPrivateStorage(python: string, request: DirectoryRequest): void }
  hardware.windowsPrivateStorage(python, request)
}

function windowsEntry(request: WindowsEntry): Buffer {
  const denied = new AssetRegistryError('IO_ERROR', 'Cannot complete the operation on verified Windows storage.')
  const python = windowsPython()
  const helper = fileURLToPath(new URL('../host/extension.py', hardwareEntry()))
  const { data = Buffer.alloc(0), ...fields } = 'data' in request ? request : { ...request, data: undefined }
  const maxBytes = request.op === 'read' ? request.maxBytes : 0
  const header = Buffer.from(JSON.stringify({ ...fields, size: data.byteLength }) + '\n')
  if (header.length > 65536 || data.byteLength > indexLimit || maxBytes > indexLimit) throw denied
  const result = spawnSync(python, ['-I', '-B', '-S', helper], {
    env: { SystemRoot: process.env.SystemRoot }, windowsHide: true, shell: false,
    input: Buffer.concat([header, data]), timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: maxBytes + 1024,
  })
  if (result.error || result.signal || result.stderr.length || result.status !== 0 || result.stdout.length > maxBytes) throw denied
  return result.stdout
}

/** Inspect a path without following its final component as a link.
 * @param path - Filesystem entry to inspect.
 * @returns Metadata if present, or undefined for a missing entry.
 */
export async function entry(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw error
  }
}

/** Require an actual directory at a checked path.
 * @param path - Directory path.
 */
export async function requireDirectory(path: string): Promise<void> {
  if (!(await lstat(path)).isDirectory()) throw new AssetRegistryError('INVALID_PATH', 'Expected a real directory.')
}

/** Verify canonical registry metadata before exposing it to a reader.
 * @param path - Registry metadata file.
 * @param limit - Maximum metadata byte count.
 * @param parse - Validator that reconstructs the canonical fields.
 * @returns The verified metadata.
 */
export async function readCanonical<T extends object>(path: string, limit: number, parse: (value: unknown) => T): Promise<T> {
  try {
    const bytes = process.platform === 'win32'
      ? windowsEntry({ op: 'read', path, maxBytes: limit, private: true, optional: false })
      : await readBytes(path, limit)
    const value = parse(JSON.parse(bytes.toString('utf8')))
    if (!bytes.equals(encode(value))) throw new Error('Metadata differs from canonical encoding.')
    return value
  } catch (error) {
    throw new AssetRegistryError('INTEGRITY_ERROR', 'Registry metadata failed verification.', basename(path), { cause: error })
  }
}

/** Open one immutable snapshot without reading or initializing the active pointer.
 * @param root - Registry directory.
 * @param digest - Pinned snapshot SHA-256.
 * @returns The canonical snapshot index at that address.
 */
export async function readSnapshot(root: string, digest: string): Promise<AssetSnapshot> {
  if (!isDigest(digest)) throw new AssetRegistryError('INVALID_PACK', 'Use a full snapshot SHA-256.')
  const snapshots = join(root, 'snapshots')
  const directory = join(snapshots, digest)
  for (const path of [root, snapshots, directory]) {
    const stat = await entry(path)
    if (!stat) throw new AssetRegistryError('NOT_FOUND', 'Snapshot was not found.')
    if (!stat.isDirectory()) throw new AssetRegistryError('INTEGRITY_ERROR', 'Invalid snapshot directory.')
    if (process.platform === 'win32') await windowsDirectory({ op: 'verify', path, kind: 'directory' })
  }
  if (!(await entry(join(directory, 'assets')))?.isDirectory()) {
    throw new AssetRegistryError('INTEGRITY_ERROR', 'Missing or invalid snapshot assets directory.')
  }
  const snapshot = await readCanonical(join(directory, 'snapshot.json'), indexLimit, parseSnapshot)
  if (snapshot.assetSnapshotDigest !== digest) throw new AssetRegistryError('INTEGRITY_ERROR', 'Snapshot directory digest differs.')
  return snapshot
}

/** Read a bounded regular file without following the final component as a link.
 * @param path - Filesystem path.
 * @param limit - Maximum byte count.
 * @param label - Relative path for diagnostics, when available.
 * @returns The file bytes.
 */
export async function readBytes(path: string, limit: number, label?: string): Promise<Buffer> {
  // The lstat check keeps a symlink or special file out even on platforms lacking O_NOFOLLOW.
  const initial = await lstat(path)
  if (!initial.isFile() || initial.nlink !== 1) {
    throw new AssetRegistryError('INVALID_PATH', 'Expected a regular file without links.', label)
  }
  if (process.platform === 'win32') {
    if (initial.size > limit) throw new AssetRegistryError('PACK_LIMIT', 'File exceeds its byte limit.', label)
    return windowsEntry({ op: 'read', path, maxBytes: limit, private: false, optional: false })
  }
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await handle.stat()
    if (before.dev !== initial.dev || before.ino !== initial.ino || before.nlink !== 1) {
      throw new AssetRegistryError('INVALID_PATH', 'Asset changed while opening it.', label)
    }
    if (before.size > limit) throw new AssetRegistryError('PACK_LIMIT', 'File exceeds its byte limit.', label)
    const buffer = Buffer.alloc(before.size + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    const after = await handle.stat()
    if (offset !== before.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
      throw new AssetRegistryError('INVALID_PATH', 'Asset changed while reading it.', label)
    }
    return buffer.subarray(0, offset)
  } finally {
    await handle.close()
  }
}

/** Visit exactly the declared files, rejecting undeclared entries and links.
 * @param root - Root of the checked tree.
 * @param paths - Expected POSIX-relative paths.
 * @param visit - Consumer of each validated path.
 */
export async function walkTree(root: string, paths: readonly string[], visit: (path: string) => Promise<void>): Promise<void> {
  const expected = new Set(paths)
  const directories = new Set<string>()
  for (const path of paths) {
    let parent = dirname(path)
    while (parent !== '.') {
      directories.add(parent)
      parent = dirname(parent)
    }
  }

  async function walk(relative: string): Promise<void> {
    const directory = join(root, relative)
    const before = await lstat(directory)
    if (!before.isDirectory()) throw new AssetRegistryError('INVALID_PATH', 'Directory links are forbidden.', relative)
    for await (const { name: item } of await opendir(directory)) {
      const path = relative ? `${relative}/${item}` : item
      if (!isPathSegment(item)) throw new AssetRegistryError('INVALID_PATH', 'Invalid asset path.', path)
      if (directories.has(path)) await walk(path)
      else if (expected.delete(path)) await visit(path)
      else throw new AssetRegistryError('UNSUPPORTED_FILE', 'Undeclared entry in the asset tree.', path)
    }
    const after = await lstat(directory)
    if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeMs !== after.ctimeMs) {
      throw new AssetRegistryError('INVALID_PATH', 'Directory changed while reading it.', relative)
    }
  }

  await walk('')
  if (expected.size) throw new AssetRegistryError('INVALID_PACK', 'A declared asset file is missing.', [...expected][0])
}

/** Flush directory entries on POSIX. Windows mutations use the native storage helper.
 * @param path - Directory path.
 */
export async function syncDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** Create a private directory and persist its entry.
 * @param path - Directory path with existing parent.
 */
export async function ensureDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return windowsDirectory({ op: 'ensure', path, kind: 'directory' })
  try {
    await mkdir(path, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    await requireDirectory(path)
  }
  await syncDirectory(dirname(path))
}

/** Write and flush a new private file. POSIX publishes it with read-only mode.
 * @param path - New file path.
 * @param bytes - File content.
 */
export async function writeSealed(path: string, bytes: Uint8Array): Promise<void> {
  if (process.platform === 'win32') {
    windowsEntry({ op: 'write', path, data: bytes, replace: false })
    return
  }
  const handle = await open(path, 'wx', 0o400)
  try {
    await handle.writeFile(bytes)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** Rename and persist both affected parents.
 * @param source - Staged entry.
 * @param target - Destination path.
 */
export async function publish(source: string, target: string): Promise<void> {
  if (process.platform === 'win32') {
    if (dirname(source) !== dirname(target)) throw new AssetRegistryError('INVALID_PATH', 'Registry publication requires one parent directory.')
    try {
      windowsEntry({ op: 'move', path: source, target: basename(target), directory: true, replace: false })
    } catch (cause) {
      throw new AssetRegistryError('PUBLICATION_UNKNOWN', 'Windows directory publication failed. Re-read registry state.',
        undefined, { cause })
    }
    return
  }
  await rename(source, target)
  try {
    await syncDirectory(dirname(target))
    if (dirname(source) !== dirname(target)) await syncDirectory(dirname(source))
  } catch (error) {
    throw new AssetRegistryError('PUBLICATION_UNKNOWN', 'Rename completed but directory sync failed. Re-read registry state.',
      undefined, { cause: error })
  }
}

/** Atomically write a canonical JSON file.
 * @param target - Destination path.
 * @param value - Schema-ordered metadata.
 */
export async function writeAtomic(target: string, value: object): Promise<void> {
  if (process.platform === 'win32') {
    try {
      windowsEntry({ op: 'write', path: target, data: encode(value), replace: true })
    } catch (cause) {
      throw new AssetRegistryError('PUBLICATION_UNKNOWN', 'Windows metadata publication failed. Re-read registry state.',
        undefined, { cause })
    }
    return
  }
  const temp = join(dirname(target), `.tmp-${randomUUID()}`)
  try {
    await writeSealed(temp, encode(value))
    await publish(temp, target)
  } finally {
    await rm(temp, { force: true })
  }
}

/** Remove a registry-owned sealed tree.
 * @param path - Private staging or trash path.
 */
export async function removeTree(path: string): Promise<void> {
  const stat = await entry(path)
  if (!stat) return
  if (process.platform === 'win32') {
    windowsEntry({ op: 'remove', path, directory: stat.isDirectory(), recursive: stat.isDirectory(), optional: true })
    return
  }
  if (stat.isDirectory()) {
    await chmod(path, 0o700)
    for (const child of await readdir(path)) await removeTree(join(path, child))
    await rmdir(path)
  } else {
    await rm(path)
  }
}

async function sealTree(path: string): Promise<void> {
  for (const item of await readdir(path, { withFileTypes: true })) {
    if (item.isDirectory()) await sealTree(join(path, item.name))
  }
  await chmod(path, 0o500)
  await syncDirectory(path)
}

/** Build and flush an immutable directory before making it visible.
 * @param target - New content-addressed path.
 * @param materialize - Writer operating inside an exclusive staging directory.
 */
export async function stageTree(target: string, materialize: (stage: string) => Promise<void>): Promise<void> {
  const prefix = join(dirname(target), '.stage-')
  const windows = process.platform === 'win32'
  const stage = windows ? prefix + randomUUID() : await mkdtemp(prefix)
  if (windows) await windowsDirectory({ op: 'mkdir', path: stage })
  try {
    await materialize(stage)
    if (!windows) await sealTree(stage)
    await publish(stage, target)
  } finally {
    await removeTree(stage)
  }
}

/** Serialize registry operations. On Windows an interrupted owner can leave a private lock file that requires reconciliation.
 * @param path - Permanent registry lock file path.
 * @param operation - Work completed while the lock is held.
 * @returns The operation result.
 */
export async function withRegistryLock<T>(path: string, operation: () => Promise<T>): Promise<T> {
  if (process.platform === 'win32') {
    try {
      windowsEntry({ op: 'write', path, data: Buffer.alloc(0), replace: false })
    } catch (cause) {
      throw new AssetRegistryError('LOCK_UNAVAILABLE',
        'Cannot acquire the private Windows registry lock. Check for another writer or reconcile an interrupted operation.',
        undefined, { cause })
    }
    try {
      return await operation()
    } finally {
      try {
        windowsEntry({ op: 'remove', path, directory: false, recursive: false, optional: false })
      } catch (cause) {
        throw new AssetRegistryError('PUBLICATION_UNKNOWN', 'Cannot release the registry lock. Re-read registry state.',
          undefined, { cause })
      }
    }
  }
  const handle = await open(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.nlink !== 1) throw new AssetRegistryError('LOCK_UNAVAILABLE', 'Invalid registry lock file.')
    // flock attaches to the open file description shared by the inherited descriptor and this handle.
    await new Promise<void>((resolve, reject) => {
      const child = spawn(hostPython(), ['-IBc', 'import fcntl; fcntl.flock(3, fcntl.LOCK_EX)'],
        { stdio: ['ignore', 'ignore', 'ignore', handle.fd], timeout: 30_000, killSignal: 'SIGKILL' })
      child.once('error', (error) => {
        reject(new AssetRegistryError('LOCK_UNAVAILABLE', 'Cannot start the registry lock helper.', undefined, { cause: error }))
      })
      child.once('close', (code, signal) => {
        if (code === 0) resolve()
        else reject(new AssetRegistryError('LOCK_UNAVAILABLE', `Cannot acquire the registry lock (${signal ?? code}).`))
      })
    })
    return await operation()
  } finally {
    await handle.close()
  }
}
