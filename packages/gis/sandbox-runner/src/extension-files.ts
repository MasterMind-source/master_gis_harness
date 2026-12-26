/** Filesystem operations for private extension stores and checked payload copies. */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import type { Stats } from 'node:fs'
import { chmod, lstat, mkdir, open, readdir } from 'node:fs/promises'
import { dirname, join, resolve, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isPayloadPath } from './extension-manifest.ts'
import { ReleaseError } from './extension-integrity.ts'
import {
  assertPrivatePermissions, WindowsPrivatePermissionError, windowsPrivateStorage, type WindowsPrivateRequest,
} from './private-permissions.ts'

export { assertPrivatePermissions, isPayloadPath, WindowsPrivatePermissionError }

const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const helper = fileURLToPath(new URL('../host/extension.py', import.meta.url))
const privateLimit = 16 * 2 ** 20
const storageLimit = 64 * 2 ** 20

/** @returns The interpreter selected by the Host launcher, or the system interpreter on POSIX. */
export function extensionPython(): string {
  const python = process.env.GIS_HOST_PYTHON
  if (process.platform === 'win32') {
    if (!python || !/^[a-z]:\\[^:\0]+\.exe$/iu.test(python) || win32.normalize(python) !== python)
      throw new WindowsPrivatePermissionError()
    return python
  }
  return python ?? '/usr/bin/python3'
}

/** @param request - Operation performed on handles owned by the Windows private storage helper.
 * @returns The verified principal and operation result.
 */
export function windowsStorage(request: WindowsPrivateRequest): ReturnType<typeof windowsPrivateStorage> {
  return windowsPrivateStorage(extensionPython(), request)
}

type WindowsEntry = { path: string } & (
  | { op: 'read'; maxBytes: number; private: boolean; optional: boolean }
  | { op: 'write'; data: Uint8Array; replace: boolean }
  | { op: 'append'; data: Uint8Array; maxBytes: number }
  | { op: 'move'; target: string; directory: boolean; replace: boolean }
  | { op: 'remove'; directory: boolean; recursive: boolean; optional: boolean }
)

/** Additional Windows operations for the snapshot and registry stores.
 * @param request - Local entry operation performed entirely on pinned Win32 handles.
 * @returns Read bytes or an empty result for mutations. Optional reads return undefined for confirmed absence.
 * @throws A known publication collision has code EEXIST. Other failures require inspection before a write retry.
 */
export function windowsEntry(request: WindowsEntry): Buffer | undefined {
  const denied = new WindowsPrivatePermissionError()
  const data = 'data' in request ? request.data : Buffer.alloc(0)
  const maxBytes = request.op === 'read' ? request.maxBytes : 0
  if (process.platform !== 'win32' || data.byteLength > storageLimit
    || !Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > storageLimit) throw denied
  const header = Buffer.from(JSON.stringify({ ...request, data: undefined, size: data.byteLength }) + '\n')
  if (header.length > 65536) throw denied
  const result = spawnSync(extensionPython(), ['-I', '-B', '-S', helper], {
    env: { SystemRoot: process.env.SystemRoot }, windowsHide: true, shell: false,
    input: Buffer.concat([header, data]), timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: maxBytes + 1024,
  })
  if (result.error || result.signal || result.stderr.length) throw denied
  if (result.status === 4 && request.op === 'read' && request.optional && !result.stdout.length) return
  if (result.status === 3 && (request.op === 'move' || request.op === 'write') && !result.stdout.length)
    throw Object.assign(new Error('Publication target exists.'), { code: 'EEXIST' })
  if (result.status !== 0 || result.stdout.length > maxBytes) throw denied
  return result.stdout
}

/** @param path - Directory to create with a protected owner-only DACL.
 * @param exclusive - Refuse existing entries when true. Otherwise verify and reuse an existing directory.
 */
export function makeWindowsDirectory(path: string, exclusive = false): void {
  windowsStorage(exclusive ? { op: 'mkdir', path } : { op: 'ensure', path, kind: 'directory' })
}

/** @param path - File under a private directory.
 * @param bytes - Payload to write and flush on a pinned handle.
 * @param replace - Atomically replace an existing private file when true.
 */
export function writeWindowsFile(path: string, bytes: Uint8Array, replace = false): void {
  if (bytes.byteLength <= privateLimit) windowsStorage({ op: 'write', path, data: bytes, replace })
  else windowsEntry({ op: 'write', path, data: bytes, replace })
}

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

/** @param path - Local directory.
 * @returns When supported POSIX directory flushes have completed. Windows mutations use the native storage helper.
 */
export async function syncDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return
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
 * @param options - Optional exact POSIX mode, Windows privacy requirement, read limit, and replacement semantics.
 * @returns Complete bytes from a checked regular file.
 * @throws WindowsPrivatePermissionError when a private mode is required on Windows.
 */
export async function readMetadata(path: string, { mode, windowsPrivate = mode !== undefined, replaceable = false, maxBytes }: {
  mode?: number
  windowsPrivate?: boolean
  replaceable?: boolean
  maxBytes?: number
} = {}): Promise<Buffer> {
  if (process.platform === 'win32') {
    const limit = maxBytes ?? privateLimit
    if (windowsPrivate && !replaceable && limit <= privateLimit)
      return windowsStorage({ op: 'read', path, maxBytes: limit }).data
    const data = windowsEntry({ op: 'read', path, maxBytes: limit, private: windowsPrivate, optional: true })
    if (data === undefined) throw Object.assign(new Error('Metadata does not exist.'), { code: 'ENOENT' })
    return data
  }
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

async function measureFile(path: string, stat: Stats, destination?: string, privateSource = false): Promise<Omit<ExtensionPayloadFile, 'path'>> {
  if (!singleFile(stat)) throw new ReleaseError('INVALID_PAYLOAD')
  if (process.platform === 'win32') {
    const bytes = windowsEntry({ op: 'read', path, maxBytes: stat.size, private: privateSource, optional: false })
    if (!bytes || bytes.length !== stat.size || containsPrivateKey(bytes.toString('latin1'))) throw new ReleaseError('INVALID_PAYLOAD')
    if (destination !== undefined) writeWindowsFile(destination, bytes)
    return { size_bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
  }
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
 * @param privateSource - Require owner-only Windows access to files of a published snapshot.
 * @returns File records sorted by the UTF-8 bytes of their POSIX paths.
 */
export async function scanPayload(source: string, destination?: string,
  expected?: readonly ExtensionPayloadFile[], privateSource = false): Promise<ExtensionPayloadFile[]> {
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
    if (copy !== undefined) {
      if (process.platform === 'win32') makeWindowsDirectory(copy, true)
      else await mkdir(copy, { mode: 0o700 })
    }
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
        const measured = await measureFile(sourcePath, stat, copyPath, privateSource)
        if (record && record.sha256 !== measured.sha256) throw new ReleaseError('INVALID_PAYLOAD')
        files.push({ path, ...measured })
      }
    }
    if (!sameEntry(before, await lstat(directory))) throw new ReleaseError('INVALID_PAYLOAD')
    if (copy !== undefined && process.platform !== 'win32') {
      await chmod(copy, 0o500)
      await syncDirectory(copy)
    }
  }

  await scan(source, '', await lstat(source), destination)
  if (allowed && files.length !== allowed.size) throw new ReleaseError('INVALID_PAYLOAD')
  return files.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)))
}
