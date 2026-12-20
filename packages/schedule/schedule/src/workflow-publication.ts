/** Atomic publication into a trusted Host directory. Producer receipt paths grant no file access. */
import { createHash } from 'node:crypto'
import {
  closeSync, constants, copyFileSync, fsyncSync, fstatSync, openSync, readSync, renameSync, unlinkSync,
} from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'

/**
 * Hash an authorized regular file without following the final link.
 * @param path - Authorized absolute local file.
 * @returns SHA-256 and size from the same descriptor, or undefined when absent.
 */
export function fileIdentity(path: string): { sha256: string; sizeBytes: number } | undefined {
  if (!isAbsolute(path)) throw new Error('Expected an absolute publication path')
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
    throw error
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) throw new Error('Expected a regular artifact')
    const hash = createHash('sha256')
    const buffer = Buffer.alloc(64 * 1024)
    for (let size = readSync(fd, buffer); size; size = readSync(fd, buffer)) hash.update(buffer.subarray(0, size))
    return { sha256: hash.digest('hex'), sizeBytes: stat.size }
  } finally {
    closeSync(fd)
  }
}

/** Measure the regular file at an authorized path without following a symlink at that path.
 * @param path - Authorized absolute local file.
 * @returns SHA-256 of an existing regular file, or undefined when absent.
 */
export function fileDigest(path: string): string | undefined {
  return fileIdentity(path)?.sha256
}

function sync(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

/** Caller holds the fenced SQLite writer lock after the intent commit.
 * @param intent - Immutable file identity and authorized source and destination.
 * @returns Published for a matching target, rolled back for missing or conflicting bytes.
 */
export function commitFile(intent: { artifactId: string; stagedPath: string; targetPath: string; sha256: string }): 'published' | 'rolled_back' {
  const { stagedPath, targetPath, sha256 } = intent
  const directory = dirname(targetPath)
  // Only this committed intent owns this temporary name, including after process loss.
  const temporary = join(directory, '.workflow-' + intent.artifactId + '.tmp')
  try {
    unlinkSync(temporary)
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
  }
  const existing = fileDigest(targetPath)
  if (existing === undefined) {
    if (fileDigest(stagedPath) !== sha256) return 'rolled_back'
    copyFileSync(stagedPath, temporary, constants.COPYFILE_EXCL)
    let renamed = false
    try {
      if (fileDigest(temporary) !== sha256) return 'rolled_back'
      sync(temporary)
      renameSync(temporary, targetPath)
      renamed = true
    } finally {
      if (!renamed) unlinkSync(temporary)
    }
  } else if (existing !== sha256) {
    return 'rolled_back'
  }
  sync(targetPath)
  sync(directory)
  return 'published'
}
