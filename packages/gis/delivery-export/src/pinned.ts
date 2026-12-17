import { constants } from 'node:fs'
import { open, readFile, realpath, type FileHandle } from 'node:fs/promises'

const directory = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
const source = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
/** @param fd - live host descriptor. @returns Local descriptor reference. */
export function ref(fd: FileHandle): string {
  return `/proc/self/fd/${fd.fd}`
}
async function mount(fd: FileHandle): Promise<string> {
  const info = await readFile(`/proc/self/fdinfo/${fd.fd}`, 'utf8')
  const id = /^mnt_id:\s*(\d+)$/m.exec(info)?.[1]
  if (!id) throw new Error('Missing local mount identity')
  return id
}
/** @param fd - pinned file. @returns Mutation-sensitive local identity. */
export async function identity(fd: FileHandle): Promise<string> {
  const s = await fd.stat({ bigint: true })
  return [s.dev, s.ino, s.nlink, s.size, s.mtimeNs, s.ctimeNs].join(':')
}
/** @param cwd - trusted absolute Session directory. @returns Pinned local root, owned by caller. */
export async function pinRoot(cwd: string): Promise<FileHandle> {
  if (!cwd.startsWith('/') || cwd === '/' || (await realpath(cwd)) !== cwd) throw new Error('Invalid root')
  const root = await open(cwd, directory)
  try {
    if ((await realpath(ref(root))) !== cwd) throw new Error('Root replaced')
    return root
  } catch (error) {
    await root.close()
    throw error
  }
}
/** @param root - pinned Session directory. @param path - relative source.
 * @returns A single-link regular file descriptor owned by the caller.
 */
export async function pin(root: FileHandle, path: string): Promise<FileHandle> {
  const parts = path.split('/')
  if (
    path.length > 1024 ||
    parts.length > 64 ||
    parts.some(p => !p || p === '.' || p.endsWith('.') || /[\\:%|\x00-\x1f]/.test(p))
  )
    throw new Error('Invalid path')
  const expected = await mount(root)
  let parent = root
  try {
    for (const [i, part] of parts.entries()) {
      const last = i === parts.length - 1
      const next = await open(`${ref(parent)}/${part}`, last ? source : directory)
      if (parent !== root) await parent.close()
      parent = next
      if ((await mount(next)) !== expected) throw new Error('Cross-mount path')
      if (last) {
        const stat = await next.stat()
        if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid file')
        parent = root
        return next
      }
    }
    throw new Error('Empty source')
  } finally {
    if (parent !== root) await parent.close()
  }
}
