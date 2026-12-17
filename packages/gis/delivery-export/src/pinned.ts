import { constants } from 'node:fs'
import { open, readFile, realpath, type FileHandle } from 'node:fs/promises'

// Keep ownership here until all checks on the opened descriptor have passed.
async function checkedOpen(path: string, file: boolean, check: (fd: FileHandle) => Promise<void>): Promise<FileHandle> {
  const mode = file ? constants.O_NONBLOCK : constants.O_DIRECTORY
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | mode)
  try {
    await check(fd)
    return fd
  } catch (error) {
    await fd.close()
    throw error
  }
}

/** @param fd - live host descriptor. @returns Local descriptor reference. */
export function ref(fd: FileHandle): string {
  return `/proc/self/fd/${fd.fd}`
}
/** @param fd - pinned file. @returns Size and worker signature from a single stat sample. */
export async function snapshot(fd: FileHandle) {
  const { dev, ino, nlink, size, mtimeNs, ctimeNs } = await fd.stat({ bigint: true })
  return {
    size: Number(size),
    identity: [dev, ino, nlink, size, mtimeNs, ctimeNs].join(':'),
  }
}
async function mount(fd: FileHandle): Promise<string> {
  const info = await readFile(`/proc/self/fdinfo/${fd.fd}`, 'utf8')
  const id = /^mnt_id:\s*(\d+)$/m.exec(info)?.[1]
  if (!id) throw new Error('Missing local mount identity')
  return id
}
/** @param cwd - trusted absolute Session directory. @returns Pinned local root, owned by caller. */
export async function pinRoot(cwd: string): Promise<FileHandle> {
  if (!cwd.startsWith('/') || cwd === '/' || (await realpath(cwd)) !== cwd) throw new Error('Invalid root')
  return checkedOpen(cwd, false, async (root) => {
    if ((await realpath(ref(root))) !== cwd) throw new Error('Root replaced')
  })
}
/** @param root - pinned Session directory. @param path - relative source.
 * @returns A single-link regular file descriptor owned by the caller.
 */
export async function pin(root: FileHandle, path: string): Promise<FileHandle> {
  if (path.length > 1024 || /[\\:%|\x00-\x1f]/.test(path)) throw new Error('Invalid path')
  const parts = path.split('/')
  if (parts.length > 64 || parts.some(part => !part || part.endsWith('.'))) throw new Error('Invalid path')
  const leaf = parts.pop()
  if (!leaf) throw new Error('Empty source')
  const expected = await mount(root)
  async function sameMount(fd: FileHandle) {
    if ((await mount(fd)) !== expected) throw new Error('Cross-mount path')
  }
  let parent = root
  try {
    for (const part of parts) {
      const previous = parent
      parent = await checkedOpen(`${ref(previous)}/${part}`, false, sameMount)
      if (previous !== root) await previous.close()
    }
    return await checkedOpen(`${ref(parent)}/${leaf}`, true, async (fd) => {
      await sameMount(fd)
      const stat = await fd.stat()
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid file')
    })
  } finally {
    if (parent !== root) await parent.close()
  }
}
