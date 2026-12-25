/** Host publication and private extension store management. */
import { randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, open, readdir, rename, rm, rmdir } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { extensionFiles, ReleaseError } from '@deepseek-ai/dsh-gis-sandbox-runner'

export const { checkedDirectory, containsPrivateKey, errno, isPayloadPath, readMetadata, scanPayload, snapshotIO,
  syncDirectory } = extensionFiles
export type { ExtensionPayloadFile } from '@deepseek-ai/dsh-gis-sandbox-runner'

/** @param parent - Canonical absolute Host path.
 * @param child - Other canonical absolute Host path.
 * @returns Whether the parent contains the child, including equality.
 */
export function containsPath(parent: string, child: string): boolean {
  const path = relative(parent, child)
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
}

/** @param first - Canonical absolute Host path.
 * @param second - Other canonical absolute Host path.
 * @returns Whether either path contains the other, including equality.
 */
export function overlaps(first: string, second: string): boolean {
  return containsPath(first, second) || containsPath(second, first)
}

/** @param path - Directory with an existing checked parent.
 * @returns When the directory exists with owner-only access.
 * @throws WindowsPrivatePermissionError before creation when private access cannot be verified on Windows.
 */
export async function ensurePrivateDirectory(path: string): Promise<void> {
  extensionFiles.assertPrivatePermissions()
  try {
    await mkdir(path, { mode: 0o700 })
    await syncDirectory(dirname(path))
  } catch (error) {
    if (errno(error) !== 'EEXIST') throw error
  }
  extensionFiles.assertPrivatePermissions({ stat: await lstat(path), kind: 'directory', mode: 0o700,
    invalid: () => new ReleaseError('INVALID_PAYLOAD') })
}

/** @param path - New file in a checked directory.
 * @param bytes - Exact contents.
 * @param mode - Owner-only permission bits.
 * @returns When the file and its bytes have been flushed.
 */
export async function writeNew(path: string, bytes: Buffer | string, mode = 0o400): Promise<void> {
  const handle = await open(path, 'wx', mode)
  try {
    await handle.writeFile(bytes)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** @param stage - Flushed temporary entry in the target parent.
 * @param target - Publication path.
 * @returns When the rename and supported parent flush have completed.
 */
export async function publishEntry(stage: string, target: string): Promise<void> {
  await rename(stage, target)
  try {
    await syncDirectory(dirname(target))
  } catch (error) {
    throw new ReleaseError('PUBLICATION_UNKNOWN', error)
  }
}

/** @param path - Metadata file in an existing private directory.
 * @param bytes - Complete replacement contents.
 * @param recheck - Final authorization after flushing the replacement.
 * @returns When the replacement has been published.
 */
export async function replaceMetadata(path: string, bytes: string, recheck?: () => void | Promise<void>): Promise<void> {
  const temp = join(dirname(path), '.active-' + randomUUID())
  try {
    await writeNew(temp, bytes)
    await recheck?.()
    await publishEntry(temp, path)
  } finally {
    try {
      await rm(temp, { force: true })
    } catch (cause) {
      throw new ReleaseError('PUBLICATION_UNKNOWN', cause)
    }
  }
}

/** @param parent - Existing private directory.
 * @param build - Writes and publishes an exclusively owned temporary tree.
 * @param cleanupError - Wrap a removal failure when the caller reports cleanup separately.
 * @returns The publication result after staging cleanup.
 * @throws PUBLICATION_UNKNOWN retains precedence when both publication and removal fail, with both errors as its cause.
 */
export async function withStage<T>(parent: string, build: (stage: string) => Promise<T>,
  cleanupError?: (cause: unknown) => Error): Promise<T> {
  const stage = await mkdtemp(join(parent, '.stage-'))
  let publicationError: ReleaseError | undefined
  try {
    return await build(stage)
  } catch (error) {
    if (error instanceof ReleaseError && error.code === 'PUBLICATION_UNKNOWN') publicationError = error
    throw error
  } finally {
    try {
      await removeStage(stage)
    } catch (cause) {
      const cleanup = cleanupError ? cleanupError(cause) : cause
      if (publicationError) throw new ReleaseError('PUBLICATION_UNKNOWN', new AggregateError([publicationError, cause]))
      throw cleanup
    }
  }
}

async function removeStage(stage: string): Promise<void> {
  try {
    await chmod(stage, 0o700)
  } catch (error) {
    if (errno(error) === 'ENOENT') return
    throw error
  }
  for (const entry of await readdir(stage, { withFileTypes: true })) {
    if (entry.isDirectory()) await removeStage(join(stage, entry.name))
    else await rm(join(stage, entry.name))
  }
  await rmdir(stage)
}
