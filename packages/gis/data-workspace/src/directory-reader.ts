/** Bounded local directory enumeration for authorized host consumers. */
import fs from 'node:fs/promises'
import type { BigIntStats } from 'node:fs'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { isAbsolute, join, resolve } from 'node:path'

/** Stable sanitized failures; native exceptions never expose Host diagnostics. */
export class WorkspaceError extends Error {
  /** @param code - Machine-readable failure. @param message - Safe diagnostic. */
  constructor(readonly code: string, message: string) { super(`${code}: ${message}`) }
}

function fail(code: string, message: string): never { throw new WorkspaceError(code, message) }

/** Canonical host scope and hard limits for one directory listing. */
export interface WorkspaceDirectoryRequest {
  root: string
  scope: string
  path: string
  recursive: boolean
  maxDepth: number
  maxEntries: number
  maxBytes: number
  maxPathLength: number
  timeoutMs: number
  limit: number
  cursor?: string
  expectedOffset?: number
  signal: AbortSignal
  authorize(path: string, signal: AbortSignal): Promise<boolean>
}

/** Stat evidence for one directory entry. Paths are relative to the workspace root. */
export interface WorkspaceDirectoryEntry {
  name: string
  path: string
  type: 'file' | 'directory'
  bytes: number
  version: string
  links: number
}

/** Continue with the same request and nextCursor. An incomplete last page has truncated set. */
export interface WorkspaceDirectoryPage {
  entries: WorkspaceDirectoryEntry[]
  nextCursor: string | null
  offset: number
  scanned: number
  omitted: number
  totalBytes: number
  truncated: boolean
  truncation: 'depth' | 'entries' | 'bytes' | 'time' | 'omitted' | null
}

function safePath(path: string, maximum: number): boolean {
  return path === '.' || (path.length <= maximum && !/[\x00-\x1f\x7f\\%:~]/u.test(path)
    && path.split('/').every(part => part && part !== '.' && part !== '..'))
}

function stamp(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode, stat.nlink].join(':')
}

interface Position { offset: number; rootVersion: string; prefix: string; remainingMs: number }

/** Stateless signed continuations issued by one host-owned reader. */
export class WorkspaceDirectoryReader {
  private readonly secret = randomBytes(32)

  private sign(body: string, binding: string): Buffer {
    return createHmac('sha256', this.secret).update(binding).update('.').update(body).digest()
  }

  private decode(cursor: string, binding: string): Position {
    const pieces = cursor.length <= 1024 ? /^([\w-]+)\.([\w-]+)$/u.exec(cursor) : null
    if (!pieces?.[1] || !pieces[2]) fail('WORKSPACE_CURSOR', 'Invalid directory cursor.')
    const [body, sig] = [pieces[1], pieces[2]]
    const expected = this.sign(body, binding), actual = Buffer.from(sig, 'base64url')
    if (actual.toString('base64url') !== sig || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      fail('WORKSPACE_CURSOR', 'Invalid directory cursor.')
    }
    return JSON.parse(Buffer.from(body, 'base64url').toString()) as Position
  }

  /** Stream a bounded page and recheck the directory and traversed prefix before issuing a continuation.
   * @param request - Authorized scope, traversal limits, original page size and optional issued cursor.
   * @returns Stat-only entries. Follow nextCursor until null and require truncated=false for complete use.
   */
  async read(request: WorkspaceDirectoryRequest): Promise<WorkspaceDirectoryPage> {
    const { root, scope, path, recursive, maxDepth, maxEntries, maxBytes, maxPathLength, timeoutMs, limit, cursor } = request
    if (!isAbsolute(root) || resolve(root) !== root || !safePath(path, maxPathLength)
      || ![maxDepth, maxEntries, maxBytes, maxPathLength, timeoutMs, limit].every(n => Number.isSafeInteger(n) && n > 0)
      || maxDepth > 64 || maxEntries > 1_000_000 || limit > 200 || timeoutMs > 60_000) {
      fail('WORKSPACE_INPUT', 'Invalid directory scan limits or path.')
    }
    const binding = JSON.stringify([scope, root, path, recursive, maxDepth, maxEntries, maxBytes, maxPathLength, timeoutMs, limit])
    const saved = cursor === undefined ? null : this.decode(cursor, binding)
    if (request.expectedOffset !== undefined && request.expectedOffset !== (saved?.offset ?? 0)) {
      fail('WORKSPACE_CURSOR', 'Offset does not match the issued directory cursor.')
    }
    const started = performance.now(), allowance = saved?.remainingMs ?? timeoutMs
    const deadline = AbortSignal.timeout(allowance)
    const signal = AbortSignal.any([request.signal, deadline])
    const target = join(root, path)
    const check = () => { signal.throwIfAborted() }
    const authorize = async (relative: string) => {
      check()
      const allowed = await request.authorize(relative, signal)
      check()
      return allowed
    }
    const missingStat = async (absolute: string) => {
      try { return await fs.lstat(absolute, { bigint: true }) }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error }
    }
    let rootVersion = '', scanned = 0, totalBytes = 0, omitted = 0, priorOmitted = 0
    const offset = saved?.offset ?? 0
    const entries: WorkspaceDirectoryEntry[] = []
    const prefix = createHash('sha256')
    const page: { more: boolean; truncation: WorkspaceDirectoryPage['truncation'] } = { more: false, truncation: null }
    const stale = () => fail('WORKSPACE_STALE', 'Directory changed during discovery; restart pagination.')

    const visit = async (relative: string, depth: number, version: string): Promise<void> => {
      check()
      const absolute = join(root, relative)
      if (await fs.realpath(absolute) !== absolute) stale()
      check()
      const dir = await fs.opendir(absolute, { bufferSize: 1 })
      for await (const child of dir) {
        check()
        if (depth > maxDepth) { page.truncation = 'depth'; break }
        if (scanned >= maxEntries) { page.truncation = 'entries'; break }
        if (scanned >= offset + limit) { page.more = true; break }
        const name = relative === '.' ? child.name : `${relative}/${child.name}`
        const info = safePath(name, maxPathLength) && await authorize(name) ? await missingStat(join(root, name)) : null
        check()
        const type = info?.isFile() ? 'file' : info?.isDirectory() ? 'directory' : null
        const bytes = type === 'file' && info ? Number(info.size) : 0
        if (!Number.isSafeInteger(bytes) || bytes > maxBytes - totalBytes) { page.truncation = 'bytes'; break }
        totalBytes += bytes
        scanned++
        const version = info && type ? stamp(info) : null
        prefix.update(JSON.stringify([name, version]))
        if (scanned === offset && prefix.copy().digest('hex') !== saved?.prefix) stale()
        if (!type || !version || !info) {
          if (scanned <= offset) priorOmitted++
          else omitted++
          continue
        }
        if (scanned > offset) entries.push({ name: child.name, path: name, type, bytes, version, links: Number(info.nlink) })
        if (type === 'directory' && recursive) {
          await visit(name, depth + 1, version)
          if (page.truncation || page.more) break
        }
      }
      check()
      const after = await missingStat(absolute)
      if (!after || stamp(after) !== version) stale()
    }

    try {
      if (!await authorize(path)) fail('WORKSPACE_UNAUTHORIZED', 'Directory access denied.')
      const before = await missingStat(target)
      if (!before) fail('WORKSPACE_MISSING', 'Directory is missing.')
      if (before.isSymbolicLink()) fail('WORKSPACE_UNAUTHORIZED', 'Symlink paths are not supported.')
      if (!before.isDirectory()) fail('WORKSPACE_KIND', 'Discovery requires a directory.')
      rootVersion = stamp(before)
      if (saved && saved.rootVersion !== rootVersion) stale()
      await visit(path, 1, rootVersion)
      if (scanned < offset) stale()
      if (!page.more && !page.truncation && priorOmitted + omitted > 0) page.truncation = 'omitted'
    } catch (error) {
      request.signal.throwIfAborted()
      if (!deadline.aborted) throw error
      page.truncation = 'time'
      entries.length = 0
    }
    request.signal.throwIfAborted()
    const remainingMs = allowance - Math.ceil(performance.now() - started)
    if (remainingMs <= 0) page.truncation = 'time'
    const { more, truncation } = page
    const body = more && !truncation
      ? Buffer.from(JSON.stringify({ offset: scanned, rootVersion, prefix: prefix.digest('hex'), remainingMs })).toString('base64url') : null
    return { entries, offset, scanned, omitted, totalBytes, truncated: truncation !== null, truncation,
      nextCursor: body === null ? null : `${body}.${this.sign(body, binding).toString('base64url')}` }
  }
}
