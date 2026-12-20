/** Exclusive, reversible transfers to an adapter's private scratch directory. */
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, realpath, statfs, unlink, type FileHandle } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { SandboxError } from './index.ts'

type RecordEntry = { bytes: number; sha256: string }
const noFollow = process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK

function same(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino
}

async function pinDirectory(directory: string) {
  const flags = constants.O_DIRECTORY | noFollow
  let handle = await open('/', flags)
  try {
    for (const part of directory.split('/').filter(Boolean)) {
      const previous = handle
      handle = await open(join('/proc/self/fd', String(previous.fd), part), flags)
      await previous.close()
    }
    return handle
  } catch (error) {
    await handle.close()
    throw error
  }
}

async function transfer(source: string, target: FileHandle, entry: RecordEntry, signal: AbortSignal, buffer: Buffer) {
  const file = await open(source, constants.O_RDONLY | noFollow)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.nlink !== 1 || info.size !== entry.bytes) throw new SandboxError('OUTPUT_CHANGED')
    const hash = createHash('sha256')
    let bytes = 0
    for (;;) {
      signal.throwIfAborted()
      const { bytesRead } = await file.read(buffer)
      if (!bytesRead) break
      const chunk = buffer.subarray(0, bytesRead)
      bytes += bytesRead
      if (bytes > entry.bytes) throw new SandboxError('OUTPUT_CHANGED')
      hash.update(chunk)
      let offset = 0
      while (offset < chunk.length) {
        signal.throwIfAborted()
        const result = await target.write(chunk, offset, chunk.length - offset)
        if (!result.bytesWritten) throw new SandboxError('DISK_FULL')
        offset += result.bytesWritten
      }
    }
    if (bytes !== entry.bytes || hash.digest('hex') !== entry.sha256) throw new SandboxError('OUTPUT_CHANGED')
  } finally {
    await file.close()
  }
}

/** Retain rollback ownership until the sandbox helper and its lease have settled. */
export class StagedOutput {
  private parent?: FileHandle
  private readonly created = new Map<string, BigIntStats>()
  private reservation?: BigIntStats
  private reservedFile?: FileHandle

  /** @param directory - Private adapter directory.
   * @param reserved - Optional empty file whose inode belongs to the adapter.
   */
  constructor(private readonly directory: string, private readonly reserved?: string) {}

  /** @returns Resolves after recording the adapter's empty inode before worker launch. */
  async prepare() {
    if (this.reserved === undefined) return
    const info = await lstat(this.reserved, { bigint: true })
    if (!info.isFile() || info.nlink !== 1n || info.size || await realpath(this.reserved) !== resolve(this.reserved)) {
      throw new SandboxError('OUTPUT_CHANGED')
    }
    this.reservation = info
  }

  /** @param source - Host-pinned sandbox output directory.
   * @param entries - Files verified by the read-only consumer.
   * @param signal - Active transaction cancellation.
   * @returns Resolves when every transferred file matches its receipt.
   */
  async copy(source: string, entries: Record<string, RecordEntry>, signal: AbortSignal) {
    const directory = resolve(this.directory)
    if (await realpath(directory) !== directory) throw new SandboxError('PATH_DENIED')
    let base = directory
    const parent = await lstat(directory, { bigint: true })
    if (!parent.isDirectory()) throw new SandboxError('PATH_DENIED')
    if (process.platform === 'linux') {
      this.parent = await pinDirectory(directory)
      if (!same(parent, await this.parent.stat({ bigint: true }))) throw new SandboxError('PATH_CHANGED')
      base = '/proc/self/fd/' + String(this.parent.fd)
    }
    const disk = await statfs(base)
    if (disk.bavail * disk.bsize < Object.values(entries).reduce((n, e) => n + e.bytes, 0)) throw new SandboxError('DISK_FULL')
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    for (const [name, entry] of Object.entries(entries)) {
      signal.throwIfAborted()
      if (!name || name === '.' || name === '..' || /[/\\:]/.test(name)) throw new SandboxError('PATH_DENIED')
      const path = join(base, name)
      let target
      if (this.reserved !== undefined) {
        if (join(this.directory, name) !== this.reserved) throw new SandboxError('OUTPUT_CHANGED')
        const before = await lstat(path, { bigint: true })
        if (!this.reservation || !same(before, this.reservation) || before.nlink !== 1n || before.size) {
          throw new SandboxError('OUTPUT_CHANGED')
        }
        target = await open(path, constants.O_RDWR | noFollow)
      } else {
        target = await open(path, 'wx', 0o600)
      }
      try {
        const identity = await target.stat({ bigint: true })
        if (this.reservation) {
          if (!same(this.reservation, identity) || identity.nlink !== 1n || identity.size) throw new SandboxError('OUTPUT_CHANGED')
          this.reservedFile = target
        } else this.created.set(path, identity)
        await transfer(join(source, name), target, entry, signal, buffer)
        const after = await lstat(path, { bigint: true })
        if (!same(identity, after) || after.nlink !== 1n || after.size !== BigInt(entry.bytes)) throw new SandboxError('OUTPUT_CHANGED')
      } finally {
        if (!this.reservedFile) await target.close()
      }
    }
    signal.throwIfAborted()
    if (!same(parent, await lstat(directory, { bigint: true }))) throw new SandboxError('PATH_CHANGED')
  }

  /** @param success - Whether the complete transaction settled successfully.
   * @returns Resolves after closing the pinned handles and rolling back any failed transfer.
   */
  async settle(success: boolean) {
    const cleanup = []
    if (!success) {
      if (this.reservedFile) cleanup.push(this.reservedFile.truncate(0))
      for (const [path, identity] of this.created) {
        cleanup.push(lstat(path, { bigint: true }).then((info) => {
          if (!same(identity, info)) throw new SandboxError('CLEANUP_FAILED')
          return unlink(path)
        }))
      }
    }
    const results = await Promise.allSettled(cleanup)
    results.push(...await Promise.allSettled([this.reservedFile?.close(), this.parent?.close()]))
    const failed = results.find(result => result.status === 'rejected')
    if (failed) throw new SandboxError('CLEANUP_FAILED', undefined, failed.reason)
  }
}
