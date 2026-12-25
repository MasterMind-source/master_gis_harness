/** Filesystem operations for private extension stores and checked payload copies. */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import type { Stats } from 'node:fs'
import { chmod, lstat, mkdir, open, readdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { isPayloadPath } from './extension-manifest.ts'
import { ReleaseError } from './extension-integrity.ts'
import { assertPrivatePermissions, WindowsPrivatePermissionError } from './private-permissions.ts'

export { assertPrivatePermissions, isPayloadPath, WindowsPrivatePermissionError }

const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

/** @param error - Filesystem failure.
 * @returns The OS error code, when available.
 */
export function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code
}

/** @param path - Absolute or working-directory-relative Host path.
 * @returns An absolute directory path whose components are all real directories.
 */
export async function checkedDirectory(path: string): Promise<string> {
  const absolute = resolve(path)
  const parent = dirname(absolute)
  if (parent !== absolute) await checkedDirectory(parent)
  if (!(await lstat(absolute)).isDirectory()) throw new ReleaseError('INVALID_PAYLOAD')
  return absolute
}

/** @param path - Local POSIX directory.
 * @returns When directory entries have been flushed, where the filesystem supports it.
 */
export async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, readFlags | constants.O_DIRECTORY)
  try {
    await handle.sync()
  } catch (error) {
    if (!['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(errno(error) ?? '')) throw error
  } finally {
    await handle.close()
  }
}

function singleFile(stat: Stats): boolean {
  return stat.isFile() && stat.nlink === 1
}

function sameEntry(before: Stats, after: Stats): boolean {
  return before.dev === after.dev && before.ino === after.ino && before.ctimeMs === after.ctimeMs
}

/** @param path - Metadata file in a checked directory.
 * @param options - Optional exact private POSIX mode, read limit, and permission to hold a replaced inode.
 * @returns Complete bytes from a checked regular file.
 * @throws WindowsPrivatePermissionError when a private mode is required on Windows.
 */
export async function readMetadata(path: string, { mode, replaceable = false, maxBytes }: {
  mode?: number
  replaceable?: boolean
  maxBytes?: number
} = {}): Promise<Buffer> {
  if (mode !== undefined) assertPrivatePermissions()
  const initial = await lstat(path)
  if (!singleFile(initial)) throw new ReleaseError('INVALID_PAYLOAD')
  const handle = await open(path, readFlags)
  try {
    const before = await handle.stat()
    if (!before.isFile() || (replaceable ? before.nlink > 1 : !singleFile(before) || !sameEntry(initial, before)))
      throw new ReleaseError('INVALID_PAYLOAD')
    if (mode !== undefined) assertPrivatePermissions({ stat: before, kind: 'file', mode,
      invalid: () => new ReleaseError('INVALID_PAYLOAD') })
    if (maxBytes !== undefined && before.size > maxBytes) throw new ReleaseError('INVALID_PAYLOAD')
    let bytes: Buffer
    if (maxBytes === undefined) {
      bytes = await handle.readFile()
    } else {
      const chunks: Buffer[] = []
      for await (const chunk of handle.createReadStream({ autoClose: false, end: maxBytes })) {
        if (!Buffer.isBuffer(chunk)) throw new ReleaseError('INVALID_PAYLOAD')
        chunks.push(chunk)
      }
      bytes = Buffer.concat(chunks)
    }
    const after = await handle.stat()
    if (bytes.length !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs
      || (replaceable ? after.nlink > 1 : !sameEntry(before, after))) throw new ReleaseError('INVALID_PAYLOAD')
    return bytes
  } finally {
    await handle.close()
  }
}

/** @param action - Snapshot operation with structured domain refusals.
 * @returns Its value, or a refusal preserving an unexpected filesystem error.
 */
export async function snapshotIO<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action()
  } catch (error) {
    if (error instanceof ReleaseError || error instanceof WindowsPrivatePermissionError || !errno(error)) throw error
    throw new ReleaseError('SNAPSHOT_IO', error)
  }
}

/** One SHA-256 record for a file relative to the payload root. */
export interface ExtensionPayloadFile {
  readonly path: string
  readonly size_bytes: number
  readonly sha256: string
}

const privateKeyMarker = /-----BEGIN (?:[A-Z0-9]+ ){0,4}PRIVATE KEY-----|PuTTY-User-Key-File-|openssh-key-v1\x00/u
const ed25519Pkcs8Prefix = Buffer.from('300506032b657004220420', 'hex').toString('latin1')

/** @param sample - UTF-8 metadata or the byte-preserving Latin-1 view of payload data.
 * @returns Whether the sample contains a recognized private key marker.
 */
export function containsPrivateKey(sample: string): boolean {
  return privateKeyMarker.test(sample) || sample.includes(ed25519Pkcs8Prefix)
}

async function measureFile(path: string, stat: Stats, destination?: string): Promise<Omit<ExtensionPayloadFile, 'path'>> {
  if (!singleFile(stat)) throw new ReleaseError('INVALID_PAYLOAD')
  const input = await open(path, readFlags)
  try {
    const before = await input.stat()
    if (!singleFile(before) || !sameEntry(stat, before) || !Number.isSafeInteger(before.size))
      throw new ReleaseError('INVALID_PAYLOAD')
    const output = destination === undefined ? undefined : await open(destination, 'wx', 0o400)
    try {
      const hash = createHash('sha256')
      let size = 0
      let tail = ''
      for await (const chunk of input.createReadStream({ autoClose: false })) {
        if (!Buffer.isBuffer(chunk) || size + chunk.length > before.size) throw new ReleaseError('INVALID_PAYLOAD')
        const sample = tail + chunk.toString('latin1')
        if (containsPrivateKey(sample)) throw new ReleaseError('INVALID_PAYLOAD')
        tail = sample.slice(-128)
        hash.update(chunk)
        size += chunk.length
        await output?.writeFile(chunk)
      }
      if (size !== before.size || !sameEntry(before, await input.stat()) || !sameEntry(before, await lstat(path)))
        throw new ReleaseError('INVALID_PAYLOAD')
      await output?.sync()
      return { size_bytes: size, sha256: hash.digest('hex') }
    } finally {
      await output?.close()
    }
  } finally {
    await input.close()
  }
}

/** @param source - Checked payload directory under a trusted Host parent.
 * @param destination - Optional fresh staging path for exact copies.
 * @param expected - Optional signed list of permitted files.
 * @returns File records sorted by the UTF-8 bytes of their POSIX paths.
 */
export async function scanPayload(source: string, destination?: string,
  expected?: readonly ExtensionPayloadFile[]): Promise<ExtensionPayloadFile[]> {
  const files: ExtensionPayloadFile[] = []
  const allowed = expected && new Map(expected.map(file => [file.path, file]))
  const directories = new Set<string>()
  for (const { path } of expected ?? []) {
    for (let end = path.indexOf('/'); end !== -1; end = path.indexOf('/', end + 1)) {
      directories.add(path.slice(0, end))
    }
  }

  async function scan(directory: string, prefix: string, before: Stats, copy?: string): Promise<void> {
    if (!before.isDirectory()) throw new ReleaseError('INVALID_PAYLOAD')
    if (copy !== undefined) await mkdir(copy, { mode: 0o700 })
    const entries = await readdir(directory, { encoding: 'buffer' })
    if (entries.length === 0) throw new ReleaseError('INVALID_PAYLOAD')
    for (const bytes of entries) {
      const name = bytes.toString('utf8')
      const path = prefix + name
      if (!Buffer.from(name).equals(bytes) || !isPayloadPath(path)) throw new ReleaseError('INVALID_PAYLOAD')
      const sourcePath = join(directory, name)
      const copyPath = copy === undefined ? undefined : join(copy, name)
      const stat = await lstat(sourcePath)
      if (stat.isDirectory()) {
        if (allowed && !directories.has(path)) throw new ReleaseError('INVALID_PAYLOAD')
        await scan(sourcePath, path + '/', stat, copyPath)
      } else {
        const record = allowed?.get(path)
        if (allowed && (!record || record.size_bytes !== stat.size)) throw new ReleaseError('INVALID_PAYLOAD')
        const measured = await measureFile(sourcePath, stat, copyPath)
        if (record && record.sha256 !== measured.sha256) throw new ReleaseError('INVALID_PAYLOAD')
        files.push({ path, ...measured })
      }
    }
    if (!sameEntry(before, await lstat(directory))) throw new ReleaseError('INVALID_PAYLOAD')
    if (copy !== undefined) {
      await chmod(copy, 0o500)
      await syncDirectory(copy)
    }
  }

  await scan(source, '', await lstat(source), destination)
  if (allowed && files.length !== allowed.size) throw new ReleaseError('INVALID_PAYLOAD')
  return files.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)))
}
