/** Pin the parent of an exclusive workspace publication. */
import { SandboxError } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, type BigIntStats } from 'node:fs'
import { isAbsolute, join, parse, resolve, sep } from 'node:path'

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const sameInode = (left: BigIntStats, right: BigIntStats) => left.dev === right.dev && left.ino === right.ino

/**
 * Creates missing parents on Linux through pinned directories. New parents may remain after a failed job.
 * @param root - Authorized canonical workspace root, which must already exist.
 * @param destination - Workspace-relative output file or directory, which must be absent.
 * @returns A guard to recheck immediately before the sandbox commits. Disposing it after settlement releases the pinned directories.
 */
export function prepareCartographyOutput(root: string, destination: string): Disposable & { verify(): void } {
  const anchor = parse(root).root
  const parts = destination.split('/')
  const name = parts.pop() ?? ''
  const invalid = (part: string) =>
    !part || part === '.' || part === '..' || part.includes('\0') || /[\\:]/u.test(part) || /[ .]$/u.test(part)
  if (!isAbsolute(root) || root === anchor || resolve(root) !== root || root.includes('\0')
    || invalid(name) || parts.some(invalid)) throw new SandboxError('PATH_DENIED')

  const handles: number[] = []
  const identities = new Map<string, BigIntStats>()
  const workspaceParts = root.slice(anchor.length).split(sep)
  let parent = anchor
  let pinned = anchor
  let transferred = false

  function closeHandles() {
    const failures: unknown[] = []
    for (let fd = handles.pop(); fd !== undefined; fd = handles.pop()) {
      try {
        closeSync(fd)
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'Failed to close cartography output directories.')
  }

  function checkIdentities() {
    for (const [path, identity] of identities) {
      const current = lstatSync(path, { bigint: true, throwIfNoEntry: false })
      if (!current?.isDirectory() || !sameInode(current, identity)) throw new SandboxError('PATH_CHANGED')
    }
    if (realpathSync(pinned) !== parent) throw new SandboxError('PATH_CHANGED')
  }

  function verify() {
    try {
      checkIdentities()
      if (lstatSync(join(pinned, name), { throwIfNoEntry: false })) throw new SandboxError('OUTPUT_EXISTS')
    } catch (error) {
      if (error instanceof SandboxError) throw error
      throw new SandboxError('PATH_CHANGED')
    }
  }

  try {
    if (process.platform === 'linux') {
      const hold = (path: string) => {
        const fd = openSync(path, directoryFlags)
        handles.push(fd)
        identities.set(parent, fstatSync(fd, { bigint: true }))
        pinned = join('/proc/self/fd', String(fd))
      }
      hold(anchor)
      for (const [index, part] of [...workspaceParts, ...parts].entries()) {
        const next = join(pinned, part)
        if (index >= workspaceParts.length && !lstatSync(next, { throwIfNoEntry: false })) {
          checkIdentities()
          try {
            mkdirSync(next, { mode: 0o700 })
          } catch (error) {
            if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
          }
        }
        parent = join(parent, part)
        hold(next)
      }
    } else {
      for (const part of [...workspaceParts, ...parts]) {
        parent = join(parent, part)
        const info = lstatSync(parent, { bigint: true })
        if (!info.isDirectory()) throw new SandboxError('PATH_DENIED')
        identities.set(parent, info)
      }
      pinned = parent
    }
    verify()
    const guard = { verify, [Symbol.dispose]: closeHandles }
    transferred = true
    return guard
  } catch (error) {
    if (error instanceof SandboxError) throw error
    throw new SandboxError('PATH_DENIED')
  } finally {
    if (!transferred) closeHandles()
  }
}
