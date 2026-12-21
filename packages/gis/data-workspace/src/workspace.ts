/** Thin adapter over native Session, filesystem and sandbox policy authority. @module */
import { relative, isAbsolute, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { FsError } from '@deepseek-ai/dsh-fs'
import type { FsTarget } from '@deepseek-ai/dsh-fs'
import { SandboxedFileSystem } from '@deepseek-ai/dsh-fs-sandbox'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { parseFileAddress, sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { Config } from './index.ts'

import { WorkspaceDirectoryReader, WorkspaceError } from './directory-reader.ts'

export { WorkspaceDirectoryReader, WorkspaceError } from './directory-reader.ts'
export type { WorkspaceDirectoryRequest, WorkspaceDirectoryPage, WorkspaceDirectoryEntry } from './directory-reader.ts'

type Operation = 'discover' | 'reference' | 'resolve' | 'initializeDirectory'
type RecordValue = Record<string, unknown>

function fail(code: string, message: string): never { throw new WorkspaceError(code, message) }
function control(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 32 || code === 127) return true
  }
  return false
}
function object(value: unknown): RecordValue {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('WORKSPACE_INPUT', 'Expected an object.')
  return value as RecordValue
}
function keys(value: RecordValue, allowed: readonly string[]): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) fail('WORKSPACE_INPUT', 'Unexpected parameter.')
}
function text(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || control(value)) fail('WORKSPACE_INPUT', 'Invalid bounded text.')
  return value
}
function annotations(value: RecordValue): { layer?: string; metadata?: { label?: string; note?: string } } {
  const result: { layer?: string; metadata?: { label?: string; note?: string } } = {}
  if (value.layer !== undefined) result.layer = text(value.layer, 256)
  if (value.metadata !== undefined) {
    const source = object(value.metadata); keys(source, ['label', 'note'])
    const metadata: { label?: string; note?: string } = {}
    if (source.label !== undefined) metadata.label = text(source.label, 512)
    if (source.note !== undefined) metadata.note = text(source.note, 512)
    result.metadata = metadata
  }
  return result
}

/** Per-mount adapter without caches, registry, durable IDs or GIS parser. */
export class WorkspaceAdapter {
  private readonly directory = new WorkspaceDirectoryReader()
  private readonly stop = new AbortController()
  private readonly pending = new Set<Promise<Record<string, JsonValue>>>()
  /** @param ctx - composed native services. @param config - deployment budgets. */
  constructor(private readonly ctx: Context, private readonly config: Config) {
    if (!Number.isSafeInteger(config.maxEntries) || config.maxEntries < 1 || config.maxEntries > 200) fail('WORKSPACE_INPUT', 'Configure maxEntries as an integer between 1 and 200.')
    if (!(ctx.fs instanceof SandboxedFileSystem)) fail('WORKSPACE_BACKEND', 'Mount the native sandboxed local filesystem provider.')
  }
  /** Abort and join owned calls before releasing the mount. */
  async dispose(): Promise<void> { this.stop.abort(); await Promise.allSettled([...this.pending]) }
  /** Execute a fixed action through the native Tools context.
   * @param operation - registered action. @param input - tool arguments.
   * @param exec - native execution context.
   * @returns authorized result and native call receipt.
   */
  async run(operation: Operation, input: unknown, exec: ToolRunContext): Promise<Record<string, JsonValue>> {
    const promise = this.execute(operation, input, exec).catch((error: unknown) => {
      if (error instanceof WorkspaceError) throw error
      if (exec.signal.aborted || this.stop.signal.aborted || (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) || (error instanceof FsError && error.code === 'FS_ABORTED')) fail('WORKSPACE_CANCELLED', 'Operation cancelled; inspect the target before retrying a write.')
      if (error instanceof FsError) {
        switch (error.code) {
          case 'FS_PERMISSION_DENIED': case 'FS_SANDBOX_DENIED': fail('WORKSPACE_UNAUTHORIZED', 'Native filesystem policy denied access.')
          case 'FS_NOT_FOUND': fail('WORKSPACE_MISSING', 'Resource is missing; rediscover the workspace.')
          case 'FS_NOT_OBSERVED': fail('WORKSPACE_ALREADY_EXISTS', 'README.md already exists; it was not overwritten.')
          case 'FS_STALE_VERSION': fail('WORKSPACE_STALE', 'Resource changed; rediscover it.')
          // Other native failures share the sanitized I/O diagnostic below.
          default: break
        }
      }
      fail('WORKSPACE_IO', 'Native filesystem operation failed; verify availability and permissions before retrying.')
    })
    this.pending.add(promise)
    try { return await promise } finally { this.pending.delete(promise) }
  }
  private async execute(operation: Operation, input: unknown, exec: ToolRunContext): Promise<Record<string, JsonValue>> {
    const lifetime = AbortSignal.any([exec.signal, this.stop.signal])
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(this.config.timeoutMs)])
    const session = exec.agent?.session
    const live = (active = signal): void => {
      active.throwIfAborted()
      if (session === undefined || this.ctx.sessions.get(session.id) !== session) fail('WORKSPACE_UNAUTHORIZED', 'A live executing native Session is required.')
      if (!(this.ctx.fs instanceof SandboxedFileSystem)) fail('WORKSPACE_UNAUTHORIZED', 'Filesystem authority changed; reload this Plugin.')
    }
    live()
    if (session === undefined) fail('WORKSPACE_UNAUTHORIZED', 'A live executing native Session is required.')
    const cwd = session.header.cwd
    if (!cwd || !isAbsolute(cwd)) fail('WORKSPACE_ROOT', 'The executing Session has no absolute workspace root.')
    const args = object(input), startedAt = new Date().toISOString()
    const root = await this.ctx.fs.resolve(cwd, { signal })
    if ((await this.ctx.fs.lstat(cwd, {}, signal))?.type !== 'directory' || (await this.ctx.fs.stat(root, signal))?.type !== 'directory') fail('WORKSPACE_ROOT', 'The Session workspace root is unavailable or is a symlink.')
    const pathOf = (value: unknown): string => {
      const path = text(value, this.config.maxPathLength)
      if (path === '.') return path
      if ([String.fromCharCode(92), '%', ':', '~'].some(c => path.includes(c)) || isAbsolute(path) || path.split('/').some(part => part === '' || part === '.' || part === '..')) fail('WORKSPACE_UNAUTHORIZED', 'Use a confined workspace-relative path without traversal or encoding.')
      return path
    }
    const locate = async (path: string, active = signal): Promise<FsTarget> => {
      live(active)
      const parts = path === '.' ? [] : path.split('/')
      for (let i = 0; i < parts.length; i++) {
        const info = await this.ctx.fs.lstat(parts.slice(0, i + 1).join('/'), { cwd }, active)
        if (info?.type === 'symlink') fail('WORKSPACE_UNAUTHORIZED', 'Symlink paths are not supported in this workspace adapter.')
      }
      const target = await this.ctx.fs.resolve(path, { cwd, signal: active })
      if (!this.ctx.fs.contains(root, target)) fail('WORKSPACE_UNAUTHORIZED', 'Target is outside the Session workspace.')
      live(active)
      return target
    }
    const fileRef = async (path: string, extra: ReturnType<typeof annotations>) => {
      const target = await locate(path), info = await this.ctx.fs.stat(target, signal)
      if (!info) fail('WORKSPACE_MISSING', 'Resource is missing; rediscover the workspace.')
      if (info.type !== 'file') fail('WORKSPACE_KIND', 'Dataset references require a regular file.')
      const canonicalPath = relative(this.ctx.fs.processPath(root), this.ctx.fs.processPath(target)).split(sep).join('/')
      return { uri: sessionFileAddress(session.id, canonicalPath), path: canonicalPath, version: info.version, ...(info.size === undefined ? {} : { bytes: info.size }), ...extra, validation: 'unverified' as const }
    }
    let result: Record<string, JsonValue>
    switch (operation) {
      case 'discover': {
        keys(args, ['path', 'offset', 'limit', 'version'])
        const path = pathOf(args.path), offset = args.offset === undefined ? 0 : args.offset
        if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > this.config.maxScanEntries) fail('WORKSPACE_INPUT', 'Invalid directory offset.')
        const limit = args.limit === undefined ? this.config.maxEntries : args.limit
        if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > this.config.maxEntries) fail('WORKSPACE_INPUT', 'Invalid directory page size.')
        if ((offset > 0) !== (args.version !== undefined)) fail('WORKSPACE_INPUT', 'Continue with the previous page offset and version.')
        const cursor = args.version === undefined ? undefined : text(args.version, 1024)
        const page = await this.directory.read({
          root: this.ctx.fs.processPath(root), scope: session.id, path, recursive: false, limit, expectedOffset: offset,
          maxDepth: 1, maxEntries: this.config.maxScanEntries, maxBytes: this.config.maxScanBytes,
          maxPathLength: this.config.maxPathLength, timeoutMs: this.config.timeoutMs, signal: lifetime,
          ...(cursor === undefined ? {} : { cursor }),
          authorize: async (relative, active) => {
            live(active)
            if (relative === path) { await locate(relative, active); return true }
            const info = await this.ctx.fs.lstat(relative, { cwd }, active)
            if (!info || info.type === 'symlink') return false
            const fresh = await this.ctx.fs.resolve(relative, { cwd, signal: active })
            return this.ctx.fs.contains(root, fresh)
          },
        })
        const entries = page.entries.map(entry => ({ ...entry,
          candidate: entry.type === 'file' ? /[.](?:geojson|json|gpkg|tiff?|shp|csv|parquet|fgb|las|laz|nc|nc4|cdf|h5|hdf5)$/iu.test(entry.name)
            : /[.]zarr$/iu.test(entry.name),
        }))
        result = { path, entries, returned: entries.length, total: page.nextCursor || page.truncated ? null : page.scanned,
          offset, version: page.nextCursor, nextOffset: page.nextCursor ? page.scanned : null,
          truncated: page.truncated, truncation: page.truncation, omitted: page.omitted, validation: 'unverified' }
        break
      }
      case 'reference': {
        keys(args, ['path', 'layer', 'metadata'])
        result = { ref: await fileRef(pathOf(args.path), annotations(args)) }
        break
      }
      case 'resolve': {
        keys(args, ['ref'])
        const ref = object(args.ref); keys(ref, ['uri', 'version', 'layer', 'metadata', 'path', 'bytes', 'validation'])
        const uri = text(ref.uri, this.config.maxPathLength * 4 + 1024), version = text(ref.version, 4096), address = parseFileAddress(uri)
        if (uri.includes('?') || uri.includes('#') || address?.scope !== 'session' || address.sessionId !== session.id) fail('WORKSPACE_UNAUTHORIZED', 'Resource URI must belong to the executing Session.')
        const current = await fileRef(pathOf(address.path), annotations(ref))
        if (current.uri !== uri) fail('WORKSPACE_UNAUTHORIZED', 'Use the canonical URI returned by workspace.reference.')
        if (current.version !== version) fail('WORKSPACE_STALE', 'Resource version changed; create a new reference.')
        const target = await locate(current.path)
        result = { ref: current, absolutePath: this.ctx.fs.processPath(target), freshness: 'current', validation: 'unverified' }
        break
      }
      case 'initializeDirectory': {
        keys(args, ['path'])
        const path = pathOf(args.path), readme = path === '.' ? 'README.md' : `${path}/README.md`
        pathOf(readme)
        const target = await locate(readme)
        live()
        const policy = this.ctx.sandboxPolicy.resolve({ session })
        const content = ['# GIS workspace directory', '', 'Organize source data, derived results and supporting notes here. Keep source files unchanged. Record source URLs, licenses and processing steps with results. A file reference or extension is not GIS validation.', ''].join(String.fromCharCode(10))
        const outcome = await this.ctx.fs.writeText(target, content, { kind: 'createIfAbsent' }, signal, policy)
        result = { path, readme, operation: outcome.operation, version: outcome.version, validation: 'not-applicable' }
        break
      }
    }
    live(operation === 'discover' ? lifetime : signal)
    return { ...result, receipt: { plugin: 'gis-data-workspace', pluginVersion: '0.2.2-rc.1', variant: 'thin-native', tool: `workspace.${operation}`, sessionId: session.id, callId: exec.callId, taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null, startedAt, completedAt: new Date().toISOString(), scientificValidation: 'not-applicable' } }
  }
}
