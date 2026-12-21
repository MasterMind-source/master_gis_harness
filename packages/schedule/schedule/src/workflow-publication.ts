/** Atomic publication into a trusted Host directory. Producer receipt paths grant no file access. */
import { createHash } from 'node:crypto'
import {
  closeSync, constants, copyFileSync, fsyncSync, fstatSync, lstatSync, openSync, readSync, renameSync, unlinkSync,
  type BigIntStats,
} from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { WorkflowRunError } from './workflow-run-error.ts'

function stamp(info: BigIntStats | undefined) {
  return info && [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':')
}

/** Hash before taking the writer lock and check the named file again inside it.
 * @param path - Authorized regular file or absent publication target.
 * @returns A stat-only check yielding measured bytes or absence. Drift leaves the journal pending.
 */
export function measurePublication(path: string): () => { sha256: string; sizeBytes: number } | undefined {
  if (!isAbsolute(path)) throw new Error('Expected an absolute publication path')
  const named = () => stamp(lstatSync(path, { bigint: true, throwIfNoEntry: false }))
  const before = named()
  let identity: { sha256: string; sizeBytes: number } | undefined
  if (before !== undefined) {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(fd, { bigint: true })
      if (!stat.isFile() || stamp(stat) !== before) throw new WorkflowRunError('PUBLICATION_CONFLICT')
      const hash = createHash('sha256')
      const buffer = Buffer.allocUnsafe(64 * 1024)
      let sizeBytes = 0
      for (let size = readSync(fd, buffer); size; size = readSync(fd, buffer)) {
        hash.update(buffer.subarray(0, size))
        sizeBytes += size
      }
      if (BigInt(sizeBytes) !== stat.size || stamp(fstatSync(fd, { bigint: true })) !== before) {
        throw new WorkflowRunError('PUBLICATION_CONFLICT')
      }
      identity = { sha256: hash.digest('hex'), sizeBytes }
    } finally {
      closeSync(fd)
    }
  }
  return () => {
    if (named() !== before) throw new WorkflowRunError('PUBLICATION_CONFLICT')
    return identity
  }
}

function sync(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

/** Reserve the journal's temporary name under the current lease before copying.
 * @param intent - Checked durable publication intent in a Host-owned directory.
 * @returns Temporary path, cleared of any interrupted copy.
 */
export function reserveCopy(intent: { targetPath: string; artifactId: string }): string {
  const temporary = join(dirname(intent.targetPath), '.workflow-' + intent.artifactId + '.tmp')
  if (lstatSync(temporary, { throwIfNoEntry: false })) unlinkSync(temporary)
  return temporary
}

/** The journal owns the copy through interruption, rollback and recovery.
 * @param intent - Durable identity and authorized paths.
 * @param temporary - Reserved path beside the final target.
 * @returns Stat-only check and atomic rename for the fenced writer.
 */
export function preparePublication(intent: { stagedPath: string; targetPath: string; sha256: string },
  temporary: string): () => 'published' | 'rolled_back' {
  const { stagedPath, targetPath, sha256 } = intent
  const target = measurePublication(targetPath)
  let copy: ReturnType<typeof measurePublication> | undefined
  if (!target() && measurePublication(stagedPath)()?.sha256 === sha256) {
    copyFileSync(stagedPath, temporary, constants.COPYFILE_EXCL)
    copy = measurePublication(temporary)
    sync(temporary)
  }
  return (): 'published' | 'rolled_back' => {
    const existing = target()
    if (!existing) {
      if (!copy) return 'rolled_back'
      if (copy()?.sha256 !== sha256) {
        unlinkSync(temporary)
        return 'rolled_back'
      }
      renameSync(temporary, targetPath)
    } else if (existing.sha256 !== sha256) return 'rolled_back'
    sync(targetPath)
    sync(dirname(targetPath))
    return 'published'
  }
}
