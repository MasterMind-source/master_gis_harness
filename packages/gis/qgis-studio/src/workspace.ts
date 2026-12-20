/** Discover reviewed project paths without following links or opening QGIS documents. */
import { constants } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { basename, isAbsolute, join, relative } from 'node:path'
import { projectPathSchema, StudioError } from './protocol.ts'

/** @param root - Host-approved canonical workspace.
 * @param projectPath - Workspace-relative QGIS file.
 * @returns Canonical path of a single-link file.
 */
export async function approvedProject(root: string, projectPath: string) {
  if (!isAbsolute(root) || !projectPathSchema.safeParse(projectPath).success || basename(projectPath).startsWith('.studio-')) {
    throw new StudioError('INVALID_INPUT')
  }
  const path = join(root, projectPath)
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.nlink !== 1 || await realpath(root) !== root || await realpath(path) !== path) {
      throw new StudioError('INVALID_INPUT')
    }
    return path
  } catch (cause) { throw new StudioError('INVALID_INPUT', { cause }) }
}

/** @param root - Host-approved canonical workspace.
 * @returns Relative project paths and whether the discovery budget was exhausted.
 */
export async function workspaceProjects(root: string) {
  if (!isAbsolute(root)) throw new StudioError('INVALID_INPUT')
  const projects: string[] = []
  const directories = [root]
  let entries = 0
  while (directories.length) {
    const directory = directories.pop()
    if (!directory) continue
    const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch((cause: unknown) => {
      if (directory === root) throw new StudioError('INVALID_INPUT', { cause })
      return undefined
    })
    if (!handle) continue
    try {
      const fdPath = '/proc/self/fd/' + String(handle.fd)
      if (await realpath(fdPath) !== directory) {
        if (directory === root) throw new StudioError('INVALID_INPUT')
        continue
      }
      for await (const entry of await opendir(fdPath)) {
        if (++entries > 8192) return { projects: projects.sort(), truncated: true }
        if (entry.name === '.gis-studio-drafts' || entry.name === '.git') continue
        const path = join(directory, entry.name)
        if (entry.isDirectory()) {
          directories.push(path)
        } else if (entry.isFile()) {
          const projectPath = relative(root, path)
          if (!projectPathSchema.safeParse(projectPath).success) continue
          try {
            await approvedProject(root, projectPath)
            projects.push(projectPath)
          } catch (error) {
            if (!(error instanceof StudioError) || error.code !== 'INVALID_INPUT') throw error
          }
          if (projects.length >= 256) return { projects: projects.sort(), truncated: true }
        }
      }
    } finally { await handle.close() }
  }
  return { projects: projects.sort(), truncated: false }
}
