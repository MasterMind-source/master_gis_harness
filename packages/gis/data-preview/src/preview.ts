/** Bounded, offline, read-only GIS data preview. Never passes an arbitrary live path to GDAL. */
import { constants } from 'node:fs'
import { pinnedPath } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { lstat, realpath, open, mkdtemp, writeFile, rm, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, relative, sep, isAbsolute, join, extname, basename } from 'node:path'
import { createHash } from 'node:crypto'
import type { PreviewRunner } from './runner.ts'
import type { GisPreview, PreviewResult } from './types.ts'
import { decodeRender } from './decode.ts'

/** Largest input accepted for a static thumbnail, in bytes. */
export const PREVIEW_MAX_BYTES = 16 * 1024 * 1024
class PreviewError extends Error { constructor(readonly code: string) { super(code) } }
const reject = (code: string): never => { throw new PreviewError(code) }
function within(root: string, full: string): boolean {
  const part = relative(root, full)
  return part !== '' && part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part)
}
/**
 * Read a pinned regular file within both authorized roots.
 * @param workspace - Root authorized by the deployment.
 * @param sessionRoot - Working directory authorized by the Session.
 * @param path - Workspace file to preview.
 * @param maxBytes - Maximum permitted input size in bytes.
 * @param consume - Reads the open file before the handle is released.
 * @returns Result of consuming the pinned file.
 */
export async function withPreviewFile<T>(
  workspace: string, sessionRoot: string, path: string, maxBytes: number,
  consume: (file: FileHandle, size: number, path: string, modifiedAt: string) => Promise<T>,
): Promise<T> {
  if (!workspace || !sessionRoot || !path || path.includes('\0') || path.length > 4096 || /^(?:[a-z][a-z0-9+.-]*:|\/vsi)/i.test(path)) reject('PATH')
  // Do not canonicalize away a symlink in either authorization root.
  const root = resolve(workspace)
  const session = resolve(sessionRoot)
  for (const original of [root, session]) {
    let parent: string = sep
    for (const name of original.split(sep).filter(Boolean)) {
      parent = join(parent, name)
      if ((await lstat(parent)).isSymbolicLink()) reject('SYMLINK')
    }
    if (await realpath(original) !== original) reject('CHANGED')
  }
  const full = resolve(session, path)
  if (!within(root, full) || !within(session, full)) reject('OUTSIDE_WORKSPACE')
  // Walk from filesystem root too: a symlink in a parent of the allowed root is not a bypass.
  let component: string = sep
  for (const name of full.split(sep).filter(Boolean)) {
    component = join(component, name)
    const info = await lstat(component)
    if (info.isSymbolicLink()) reject('SYMLINK')
  }
  const checkSidecars = async () => {
    if (!/\.gpkg$/i.test(full)) return
    for (const suffix of ['-wal', '-shm', '-journal']) {
      try { await lstat(full + suffix) }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
      reject('BUSY_DATASET')
    }
  }
  await checkSidecars()
  const info = await lstat(full)
  if (!info.isFile()) reject('NOT_FILE')
  if ((info.mode & 0o444) === 0) reject('PERMISSION')
  if (info.size > maxBytes) reject('TOO_LARGE')
  const fd = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await fd.stat({ bigint: true })
    if (!stat.isFile() || stat.dev !== BigInt(info.dev) || stat.ino !== BigInt(info.ino)) reject('CHANGED')
    const actual = await pinnedPath(fd, full)
    if (actual !== full || !within(root, actual) || !within(session, actual)) reject('CHANGED')
    if (stat.size > maxBytes) reject('TOO_LARGE')
    if (stat.size === 0n) reject('FORMAT')
    const result = await consume(fd, Number(stat.size), full, new Date(Number(stat.mtimeMs)).toISOString())
    await checkSidecars()
    const after = await fd.stat({ bigint: true })
    const named = await lstat(full, { bigint: true })
    if (after.size !== stat.size || after.mtimeNs !== stat.mtimeNs || after.ctimeNs !== stat.ctimeNs
      || named.dev !== stat.dev || named.ino !== stat.ino) reject('CHANGED')
    return result
  } finally { await fd.close() }
}

/**
 * Snapshot the legacy, bounded thumbnail input.
 * @param workspace - Root authorized by the deployment.
 * @param sessionRoot - Working directory authorized by the Session.
 * @param path - Workspace file to preview.
 * @returns Input bytes, resolved path and modification time.
 */
export async function snapshotBytes(
  workspace: string, sessionRoot: string, path: string,
): Promise<{ bytes: Buffer; path: string; modifiedAt: string }> {
  return withPreviewFile(workspace, sessionRoot, path, PREVIEW_MAX_BYTES, async (fd, size, full, modifiedAt) => {
    const bytes = Buffer.alloc(size)
    let position = 0
    while (position < size) {
      const { bytesRead } = await fd.read(bytes, position, size - position, position)
      if (bytesRead === 0) reject('CHANGED')
      position += bytesRead
    }
    return { bytes, path: full, modifiedAt }
  })
}

// Fixed program, isolated Python, no interpolation of path/SQL/HTML. Output is a metadata-free PNG.
// Point/line/polygon geometry comes exclusively from OGR; coordinates are projected to the actual bbox.
/** Isolated renderer program for the pinned input snapshot. */
export const RENDER = 'thumbnail'
/**
 * Snapshot and render only files accepted by both configured and Session workspace boundaries.
 * @param engine - Isolated thumbnail runner.
 * @param workspace - Root authorized by the deployment.
 * @param sessionRoot - Working directory authorized by the Session.
 * @param path - Workspace file to preview.
 * @param signal - Cancels the operation.
 * @returns Static preview or a safe refusal code.
 */
export async function readPreview(
  engine: PreviewRunner, workspace: string, sessionRoot: string, path: string, signal: AbortSignal,
): Promise<PreviewResult> {
  let temporary: string | undefined
  try {
    signal.throwIfAborted()
    const kind = extname(path).slice(1).toLowerCase()
    if (!['gpkg', 'png', 'jpg', 'jpeg', 'tif', 'tiff'].includes(kind)) reject('FORMAT')
    const file = await snapshotBytes(workspace, sessionRoot, path)
    signal.throwIfAborted()
    temporary = await mkdtemp(join(tmpdir(), 'dsh-gis-preview-'))
    const copy = join(temporary, `snapshot.${kind}`)
    await writeFile(copy, file.bytes, { mode: 0o600 })
    const value = decodeRender(await engine.run([RENDER, copy, kind], { signal, timeoutMs: 10000 }))
    const preview: GisPreview = {
      name: basename(file.path), path: file.path,
      sha256: createHash('sha256').update(file.bytes).digest('hex'),
      format: value.format, image: value.image, layers: value.layers,
      source: { sessionId: '', callId: null, qc: null, recordedHash: null, verified: false },
    }
    if (value.format === 'GeoTIFF') {
      preview.bandCount = value.bandCount
      preview.crs = value.crs
      preview.resolution = value.resolution
      preview.noData = value.noData
      preview.range = value.range
      preview.scienceStatus = value.scienceStatus
      preview.display = value.display
      preview.maskType = value.maskType
    }
    if (value.bbox !== undefined) preview.bbox = value.bbox
    if (value.dimensions !== undefined) preview.dimensions = value.dimensions
    if (value.renderedFeatures !== undefined) preview.renderedFeatures = value.renderedFeatures
    if (value.vertices !== undefined) preview.vertices = value.vertices
    if (value.format === 'GPKG' && 'map' in value && value.map) preview.map = value.map
    return { ok: true, value: preview }
  } catch (error) {
    const code = signal.aborted ? 'CANCELLED' : error instanceof PreviewError ? error.code : typeof error === 'object' && error && 'code' in error ? String(error.code) : 'READ_FAILED'
    return { ok: false, code: ({ ENOENT: 'NOT_FOUND', EACCES: 'PERMISSION', EPERM: 'PERMISSION' } as Record<string, string>)[code] ?? code }
  } finally { if (temporary) await rm(temporary, { recursive: true, force: true }) }
}
