/** Provision a fresh parcel-map sample from the signed package assets. */
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync,
  readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync, type Stats,
} from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

const files = ['entrances.gpkg', 'flood.gpkg', 'dem.tif', 'dem-style.json']

function pathDenied() {
  return Object.assign(new Error('Use an authorized real workspace and a new ASCII child directory'), { code: 'PATH_DENIED' })
}

function sameDirectory(path: string, expected: Stats) {
  const current = lstatSync(path)
  return current.isDirectory() && sameIdentity(current, expected)
}

function sameIdentity(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino
}

/**
 * Copy the sample into a new direct child of an already authorized workspace.
 * Existing directories, files and links cause an exclusive-create error.
 * @param workspaceRoot - Absolute path to a real directory authorized for writes by the caller.
 * @param directory - New ASCII directory name with no path separators.
 * @returns Absolute path to the populated directory.
 */
export function copyStarterDataset(workspaceRoot: string, directory = 'parcel-map-starter'): string {
  if (!isAbsolute(workspaceRoot) || !/^[A-Za-z][A-Za-z0-9_-]{0,80}$/u.test(directory)) throw pathDenied()
  const root = resolve(workspaceRoot)
  const rootInfo = lstatSync(root)
  if (!rootInfo.isDirectory() || realpathSync(root) !== root) throw pathDenied()
  const assets = files.map(name => ({ name, bytes: readFileSync(new URL(`./starter/${name}`, import.meta.url)) }))
  const fdFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
  const rootFd = process.platform === 'linux' ? openSync(root, fdFlags) : undefined
  const base = rootFd === undefined ? root : `/proc/self/fd/${rootFd}`
  const target = join(base, directory)
  try {
    const pinned = rootFd === undefined ? lstatSync(root) : fstatSync(rootFd)
    if (!sameIdentity(pinned, rootInfo)) throw pathDenied()
    mkdirSync(target, { mode: 0o700 })
    const targetInfo = lstatSync(target)
    let targetFd: number | undefined
    const created = new Map<string, Stats>()
    try {
      targetFd = rootFd === undefined ? undefined : openSync(target, fdFlags)
      if (targetFd !== undefined) {
        if (!sameIdentity(fstatSync(targetFd), targetInfo)) throw pathDenied()
      }
      const output = targetFd === undefined ? target : `/proc/self/fd/${targetFd}`
      for (const { name, bytes } of assets) {
        if (!sameDirectory(root, rootInfo) || !sameDirectory(target, targetInfo)) throw pathDenied()
        const file = join(output, name)
        const fd = openSync(file, 'wx', 0o600)
        try {
          created.set(file, fstatSync(fd))
          writeFileSync(fd, bytes)
        } finally {
          closeSync(fd)
        }
      }
      if (!sameDirectory(root, rootInfo) || !sameDirectory(target, targetInfo)) throw pathDenied()
      return join(root, directory)
    } catch (error) {
      try {
        if (sameDirectory(target, targetInfo)) {
          for (const [file, identity] of created) {
            if (sameIdentity(lstatSync(file), identity)) unlinkSync(file)
          }
          rmdirSync(target)
        }
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Starter copy failed and the destination could not be cleaned')
      }
      throw error
    } finally {
      if (targetFd !== undefined) closeSync(targetFd)
    }
  } finally {
    if (rootFd !== undefined) closeSync(rootFd)
  }
}
