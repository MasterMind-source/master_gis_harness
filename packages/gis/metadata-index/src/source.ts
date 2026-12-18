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
