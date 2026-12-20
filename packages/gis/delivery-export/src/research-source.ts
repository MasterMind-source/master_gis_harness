/** Local measurement for external data identified by Host receipts. */
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { ExportError } from './receipt.ts'

const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

function held(handle: FileHandle, name: string) {
  return join('/proc/self/fd', String(handle.fd), name)
}

async function pin(path: string) {
  const parts = path.split('/').filter(Boolean)
  const leaf = parts.pop()
  if (leaf === undefined) throw new ExportError('PATH')
  let dir = await open('/', flags | constants.O_DIRECTORY)
  try {
    for (const part of parts) {
      const parent = dir
      dir = await open(held(parent, part), flags | constants.O_DIRECTORY)
      await parent.close()
    }
    const path = held(dir, leaf)
    const info = await lstat(path, { bigint: true })
    if (!info.isFile() || info.nlink !== 1n) throw new ExportError('RO_CRATE_EXTERNAL', 'use a regular external data file')
    const file = await open(path, flags)
    try {
      if (!stable(info, await file.stat({ bigint: true }))) throw new ExportError('DAG_ARTIFACT_MISMATCH')
      return file
    } catch (error) {
      await file.close()
      throw error
    }
  } finally {
    await dir.close()
  }
}

function stable(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.nlink === b.nlink && a.size === b.size &&
    a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs
}

/** Resolve a checked workspace reference without staging its bytes in the archive.
 * @param root - Authorized workspace directory.
 * @param file - Validated relative locator and any execution measurements.
 * @param tick - Deadline and cancellation check.
 * @returns Execution identity when complete, otherwise a fresh measurement matching all recorded fields.
 */
export async function externalIdentity(root: string, file: { path: string; sha256?: string; sizeBytes?: number }, tick: () => void) {
  const { path, sha256, sizeBytes } = file
  if (sha256 !== undefined && sizeBytes !== undefined) return { sha256, sizeBytes, evidence: 'recorded-at-execution' as const }
  const measured = await measureExternalFile(join(root, path), tick)
  if ((sha256 !== undefined && sha256 !== measured.sha256) || (sizeBytes !== undefined && sizeBytes !== measured.sizeBytes)) {
    throw new ExportError('DAG_ARTIFACT_MISMATCH')
  }
  return { ...measured, evidence: 'measured-at-export' as const }
}

/** Measure an external file without staging or copying it into the archive.
 * @param path - Absolute workspace path assembled from a validated receipt locator.
 * @param tick - Deadline and cancellation check.
 * @returns Byte count and SHA-256 of the pinned regular file.
 */
async function measureExternalFile(path: string, tick: () => void) {
  if (process.platform !== 'linux') {
    throw new ExportError('RO_CRATE_EXTERNAL', 'supply a Host receipt with the external data digest and size')
  }
  let file
  try {
    file = await pin(path)
  } catch (error) {
    if (error instanceof Error && 'code' in error && ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(String(error.code))) {
      throw new ExportError('RO_CRATE_EXTERNAL', 'restore the recorded regular file in the workspace')
    }
    throw error
  }
  try {
    const before = await file.stat({ bigint: true })
    const sizeBytes = Number(before.size)
    if (!before.isFile() || before.nlink !== 1n || sizeBytes < 1 || !Number.isSafeInteger(sizeBytes)) {
      throw new ExportError('RO_CRATE_EXTERNAL', 'use a nonempty regular file or recorded dataset evidence')
    }
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(65536)
    let read = 0
    while (read < sizeBytes) {
      tick()
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, sizeBytes - read), read)
      if (!bytesRead) throw new ExportError('DAG_ARTIFACT_MISMATCH')
      read += bytesRead
      hash.update(buffer.subarray(0, bytesRead))
    }
    if (!stable(before, await file.stat({ bigint: true }))) throw new ExportError('DAG_ARTIFACT_MISMATCH')
    const named = await pin(path)
    try {
      if (!stable(before, await named.stat({ bigint: true }))) throw new ExportError('DAG_ARTIFACT_MISMATCH')
    } finally {
      await named.close()
    }
    return { sizeBytes, sha256: hash.digest('hex') }
  } finally {
    await file.close()
  }
}
