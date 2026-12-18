import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdtemp, rm, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

interface Snapshot {
  copy: string
  sha256: string
}

interface Entry {
  bytes: number
  users: number
  directory?: string
  ready: Promise<Snapshot>
  timer?: ReturnType<typeof setTimeout>
}

/** Private, bounded LRU snapshots. Leased entries cannot be evicted under a worker. */
export class SnapshotCache {
  private readonly entries = new Map<string, Entry>()
  private used = 0

  constructor(private readonly budget = 1024 * 1024 * 1024, private readonly ttl = 30_000) {}

  /**
   * Lease an existing snapshot or copy the open input within the cache budget.
   * @param key - Revision-specific cache key.
   * @param fd - Pinned input handle.
   * @param bytes - Expected input size in bytes.
   * @param suffix - File extension for the snapshot.
   * @param signal - Cancels the wait for the snapshot.
   * @returns A snapshot lease the caller must release after reading.
   */
  async acquire(key: string, fd: FileHandle, bytes: number, suffix: string,
    signal: AbortSignal): Promise<Snapshot & { release(): void }> {
    signal.throwIfAborted()
    let creator = false
    let entry = this.entries.get(key)
    if (!entry) {
      for (const [oldKey, old] of this.entries) {
        if (this.used + bytes <= this.budget) break
        if (!old.users) await this.remove(oldKey, old)
      }
      // An eviction may have yielded to another request.
      entry = this.entries.get(key)
      if (!entry) {
        if (this.used + bytes > this.budget) throw Object.assign(new Error('Snapshot budget exceeded'), { code: 'SNAPSHOT_BUDGET' })
        creator = true
        const fresh: Entry = {
          bytes, users: 0,
          ready: this.copy(fd, bytes, suffix, signal, (directory) => { fresh.directory = directory }),
        }
        this.used += bytes
        this.entries.set(key, fresh)
        entry = fresh
      }
    }
    clearTimeout(entry.timer)
    this.entries.delete(key)
    this.entries.set(key, entry)
    entry.users++
    const leased = entry
    const release = () => {
      if (--leased.users === 0 && this.entries.get(key) === leased) {
        leased.timer = setTimeout(() => { void this.remove(key, leased).catch(() => undefined) }, this.ttl)
        leased.timer.unref()
      }
    }
    try {
      const snapshot = await (creator ? entry.ready : this.wait(entry.ready, signal))
      signal.throwIfAborted()
      return { ...snapshot, release }
    } catch (error) {
      release()
      if (creator) await entry.ready.catch(() => this.remove(key, leased))
      // A superseded creator may have cancelled the shared copy. A still-live
      // reader can make a new copy from its own authorized descriptor.
      if (!creator && !signal.aborted && error instanceof Error && 'code' in error && error.code === 'ABORT_ERR') {
        await this.remove(key, leased)
        return this.acquire(key, fd, bytes, suffix, signal)
      }
      throw error
    }
  }

  private async wait(ready: Promise<Snapshot>, signal: AbortSignal): Promise<Snapshot> {
    let abort: (() => void) | undefined
    const stopped = new Promise<never>((_resolve, reject) => {
      abort = () => { reject(signal.reason instanceof Error ? signal.reason : new Error('Preview cancelled', { cause: signal.reason })) }
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
    })
    try { return await Promise.race([ready, stopped]) }
    finally { if (abort) signal.removeEventListener('abort', abort) }
  }

  private async remove(key: string, entry: Entry) {
    if (this.entries.get(key) !== entry) return
    this.entries.delete(key)
    clearTimeout(entry.timer)
    if (entry.directory) await rm(entry.directory, { recursive: true, force: true })
    this.used -= entry.bytes
  }

  private async copy(fd: FileHandle, bytes: number, suffix: string, signal: AbortSignal, created: (dir: string) => void) {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-gis-dataset-'))
    created(directory)
    const copy = join(directory, 'snapshot' + suffix)
    const hash = createHash('sha256')
    let written = 0
    const digest = new Transform({ transform(chunk: Buffer, _encoding, callback) {
      written += chunk.length
      hash.update(chunk)
      callback(null, chunk)
    } })
    const before = await fd.stat({ bigint: true })
    await pipeline(fd.createReadStream({ autoClose: false, start: 0, end: bytes - 1 }), digest,
      createWriteStream(copy, { mode: 0o400, flags: 'wx' }), { signal })
    const after = await fd.stat({ bigint: true })
    if (written !== bytes || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw Object.assign(new Error('Dataset changed during snapshot'), { code: 'CHANGED' })
    }
    return { copy, sha256: hash.digest('hex') }
  }
}
