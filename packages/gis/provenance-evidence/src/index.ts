/** Read-only native Session evidence query with reauthorized file integrity checks. */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-fs'
import { posix, win32 } from 'node:path'
import { createHash } from 'node:crypto'
import { EvidenceError, object, projectEvents, projectionRevision } from './projection.ts'
import type { Limits, Link, Node, Query } from './projection.ts'

/** Explicit deployment budgets. No caller-provided authorization root. */
export interface Config extends Limits {}
/** Loader validates presence; apply validates positive integer budgets and relative bounds. */
export const Config = z.object({
  maxSessionBytes: z.number().required(), maxEvents: z.number().required(), maxNodes: z.number().required(),
  maxPageSize: z.number().required(), maxResultBytes: z.number().required(), maxParameterBytes: z.number().required(),
  maxStringBytes: z.number().required(), maxHashBytes: z.number().required(),
  hashChunkBytes: z.number().required(), maxDepth: z.number().required(),
})
/** Canonical II-B logical owner. */
export const name = 'gis-provenance-evidence'
/** Existing native providers; no private filesystem or Session storage. */
export const inject = ['tools', 'workspaceFiles', 'sessionPersistence', 'fs']
const parameters = {
  kind: { type: 'string', enum: ['artifact', 'session', 'tool', 'evidence'], required: true, description: 'session lists invocations; tool selects callId; artifact selects callId and path; evidence selects callId and exact recorded receipt field.' },
  sessionId: { type: 'string', description: 'Defaults to invoking Session. Cross-Session access is refused.' },
  revision: { type: 'string', description: 'Optional producer projection revision from the preceding page; changed evidence fails with STALE_PAGE.' },
  callId: { type: 'string', description: 'Exact native call ID; required except for session view.' },
  path: { type: 'string', description: 'Exact recorded output path for artifact view; never an authorization root.' },
  sha256: { type: 'string', description: 'Optional lowercase recorded SHA-256 for artifact view.' },
  field: { type: 'string', description: 'Exact result field pointer returned by a tool view; required for evidence view.' },
  offset: { type: 'integer', description: 'Zero-based page offset, default 0. Each page rechecks authorization.' },
  limit: { type: 'integer', description: 'Positive page size, default 10, no greater than deployment maxPageSize.' },
} as const
function parseQuery(raw: unknown, config: Config): Query {
  const a = object(raw)
  if (Object.keys(a).some(key => !(key in parameters))) throw new EvidenceError('QUERY', 'Unsupported selector field')
  if (!['session','tool','artifact','evidence'].includes(String(a.kind))) throw new EvidenceError('QUERY', 'Unsupported query kind')
  for (const key of ['sessionId','revision','callId','path','sha256','field']) {
    const v = a[key]
    if (v !== undefined && (typeof v !== 'string' || v.length === 0 || Buffer.byteLength(v) > config.maxStringBytes || /[\x00-\x1f]/.test(v))) throw new EvidenceError('QUERY', 'Selector string exceeds budget or is malformed')
  }
  if (a.kind !== 'session' && typeof a.callId !== 'string') throw new EvidenceError('QUERY', 'Exact callId required')
  if (a.kind === 'artifact' && typeof a.path !== 'string') throw new EvidenceError('QUERY', 'Exact recorded artifact path required')
  if (a.kind === 'evidence' && typeof a.field !== 'string') throw new EvidenceError('QUERY', 'Exact recorded evidence field required')
  if (a.path !== undefined && a.kind !== 'artifact' || a.field !== undefined && a.kind !== 'evidence' || a.sha256 !== undefined && !['artifact','evidence'].includes(String(a.kind))) throw new EvidenceError('QUERY', 'Selector field does not apply to this query kind')
  if (a.sha256 !== undefined && !/^[a-f0-9]{64}$/.test(String(a.sha256))) throw new EvidenceError('QUERY', 'Malformed SHA-256 selector')
  const offset = a.offset ?? 0, limit = a.limit ?? Math.min(10, config.maxPageSize)
  if (!Number.isSafeInteger(offset) || Number(offset) < 0 || Number(offset) > config.maxNodes || !Number.isSafeInteger(limit) || Number(limit) < 1 || Number(limit) > config.maxPageSize) throw new EvidenceError('LIMIT', 'Page is outside deployment budget')
  return { ...a, offset, limit } as Query
}
function select(node: Node, query: Query): boolean {
  if (query.kind === 'session') return true
  if (node.source.callId !== query.callId) return false
  if (query.kind === 'tool') return true
  if (query.kind === 'artifact') return node.outputs.some(o => o.path === query.path && (query.sha256 === undefined || o.recordedHash === query.sha256))
  return [...node.inputs, ...node.outputs, ...node.evidence].some(o =>
    o.pointer.field === query.field && (query.sha256 === undefined || o.recordedHash === query.sha256))
    || node.claims.some(c =>
      c.pointer.field === query.field && (query.sha256 === undefined || node.resultSha256 === query.sha256))
}
async function authorize(ctx: Context, scope: WorkspaceFileScope, path: string, signal: AbortSignal): Promise<string> {
  const paths = scope.workspaceRoot.startsWith('/') ? posix : win32
  if (path.includes('\0') || path.replace(/\\/g, '/').split('/').includes('..') || /^[a-z][a-z\d+.-]*:/i.test(path) && !win32.isAbsolute(path)) throw new EvidenceError('UNAUTHORIZED', 'Linked path is outside allowed syntax')
  const full = paths.resolve(scope.workspaceRoot, path), rel = paths.relative(scope.workspaceRoot, full)
  if (rel === '' || rel === '..' || rel.startsWith(`..${paths.sep}`) || paths.isAbsolute(rel)) throw new EvidenceError('UNAUTHORIZED', 'Linked file is outside the Session workspace')
  const parts = full.slice(paths.parse(full).root.length).split(paths.sep).filter(Boolean)
  if (parts.length > 64) throw new EvidenceError('LIMIT', 'Linked path depth exceeds safety bound')
  let current = paths.parse(full).root
  for (const part of parts) {
    signal.throwIfAborted(); current = paths.join(current, part)
    const info = await ctx.fs.lstat(current, {}, signal)
    if (info?.type === 'symlink') throw new EvidenceError('UNAUTHORIZED', 'Linked path contains a symlink')
  }
  const root = await ctx.fs.resolve(scope.workspaceRoot, { signal }), target = await ctx.fs.resolve(full, { signal })
  if (!ctx.fs.contains(root, target)) throw new EvidenceError('UNAUTHORIZED', 'Linked file escaped the Session workspace')
  return full
}
async function checkLink(
  ctx: Context, scope: WorkspaceFileScope, link: Link, trusted: boolean,
  config: Config, budget: { bytes: number }, signal: AbortSignal,
): Promise<Link> {
  const path = link.path
  if (path === null) return link
  try {
    const full = await authorize(ctx, scope, path, signal)
    const before = await ctx.workspaceFiles.stat(scope, full, signal)
    if (before.absolutePath !== full) throw new EvidenceError('UNAUTHORIZED', 'Linked file changed its resolved location')
    // Authorized file paths are displayed separately from arbitrary user strings.
    const displayPath = Buffer.byteLength(before.absolutePath) <= config.maxStringBytes ? before.absolutePath : null
    if (before.bytes === undefined || before.bytes > budget.bytes || before.bytes > config.maxHashBytes) return { ...link, path: displayPath, integrity: 'LIMIT' }
    if (!trusted) return { ...link, path: displayPath, integrity: 'NOT_VERIFIED' }
    if (link.recordedHash === null) return { ...link, path: displayPath, integrity: 'MISSING_HASH' }
    const hash = createHash('sha256')
    let offset = 0
    while (offset < before.bytes) {
      signal.throwIfAborted()
      await authorize(ctx, scope, path, signal)
      const chunk = await ctx.workspaceFiles.readBytes(scope, full, {
        range: { offset, length: Math.min(config.hashChunkBytes, before.bytes - offset) },
      }, signal)
      if (chunk.version !== before.version || chunk.absolutePath !== before.absolutePath || chunk.offset !== offset || chunk.data.length === 0 || chunk.data.length > config.hashChunkBytes || offset + chunk.data.length > before.bytes) return { ...link, path: displayPath, integrity: 'STALE' }
      budget.bytes -= chunk.data.length; offset += chunk.data.length; hash.update(chunk.data)
    }
    await authorize(ctx, scope, path, signal)
    const after = await ctx.workspaceFiles.stat(scope, full, signal)
    if (after.version !== before.version || after.bytes !== before.bytes || after.absolutePath !== before.absolutePath) return { ...link, path: displayPath, integrity: 'STALE' }
    signal.throwIfAborted()
    const currentHash = hash.digest('hex')
    return { ...link, path: displayPath, currentHash, integrity: currentHash === link.recordedHash ? 'HASH_MATCH' : 'STALE' }
  } catch (error) {
    signal.throwIfAborted()
    const code = object(error).code
    const missing = code === 'workspace-file/not-found' || code === 'ENOENT'
    return { ...link, path: null, integrity: missing ? 'MISSING' : error instanceof EvidenceError ? error.code : 'UNAVAILABLE_OR_UNAUTHORIZED' }
  }
}
/** Register the sole read-only query, retaining providers until cancelled requests settle.
 * @param ctx - native Host providers.
 * @param config - explicit deployment resource limits.
 */
export function apply(ctx: Context, config: Config): void {
  if (Object.values(config).some(v => !Number.isSafeInteger(v) || v <= 0) || config.maxPageSize > config.maxNodes || config.hashChunkBytes > config.maxHashBytes || config.maxDepth > 16) throw new EvidenceError('CONFIG', 'Positive integer limits and maxDepth <= 16 required')
  config = Object.freeze({ ...config })
  const shutdown = new AbortController(), active = new Set<Promise<unknown>>()
  ctx.effect(() => async () => { shutdown.abort(new EvidenceError('DISPOSED', 'Plugin unloaded')); await Promise.allSettled([...active]) })
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'gis.provenance.query',
    description: 'Inspect recorded GIS input/output lineage, parameters, versions and producer QC in the current Session. Returns source pointers and bounded pages; hash matches establish byte integrity, while independent QC and scientific certification remain unverified.',
    parameters,
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(raw, exec) {
      const query = parseQuery(raw, config), session = exec.agent?.session
      const workspaceRoot = session?.header.cwd
      if (!session || !workspaceRoot) throw new EvidenceError('WORKSPACE', 'Native invoking Session cwd required')
      if (query.sessionId !== undefined && query.sessionId !== session.id) throw new EvidenceError('SCOPE', 'Cross-Session queries are not authorized')
      const signal = AbortSignal.any([exec.signal, shutdown.signal])
      signal.throwIfAborted()
      const work = (async () => {
        const stat = await ctx.sessionPersistence.stat(session.id, { signal })
        if (!stat) throw new EvidenceError('MISSING_SESSION', 'Current Session has no durable event log')
        if (stat.header.id !== session.id || stat.header.cwd !== session.header.cwd) throw new EvidenceError('SCOPE', 'Stored Session workspace does not match invocation')
        if (stat.sizeBytes === undefined || stat.sizeBytes > config.maxSessionBytes || (stat.eventCount !== undefined && stat.eventCount > config.maxEvents)) throw new EvidenceError('LIMIT', 'Session exceeds bounded projection or size metadata is unavailable')
        const handle = await ctx.sessionPersistence.open(session.id, 'read', { signal })
        let nodes: Node[]
        try {
          if (handle.header.id !== session.id || handle.header.cwd !== session.header.cwd) throw new EvidenceError('SCOPE', 'Opened Session changed identity')
          const { events } = await handle.read(0, config.maxEvents + 1, { signal })
          if (events.length > config.maxEvents || Buffer.byteLength(JSON.stringify(events)) > config.maxSessionBytes) throw new EvidenceError('LIMIT', 'Logical Session projection exceeds budget')
          nodes = projectEvents(events, session.id, config, signal)
        } finally { await handle.close() }
        const latest = await ctx.sessionPersistence.stat(session.id, { signal })
        if (!latest || latest.revision !== stat.revision) throw new EvidenceError('STALE_PAGE', 'Session changed while reading the projection; restart pagination')
        const revision = projectionRevision(nodes)
        if (query.revision !== undefined && query.revision !== revision) throw new EvidenceError('STALE_PAGE', 'Producer evidence changed since the preceding page')
        const selected = nodes.filter(node => select(node, query)), total = selected.length
        const page = selected.slice(query.offset, query.offset + query.limit), budget = { bytes: config.maxHashBytes }
        const scope: WorkspaceFileScope = { sessionId: session.id, workspaceRoot }
        const records: Node[] = []
        for (const node of page) {
          signal.throwIfAborted()
          const trusted = node.execution === 'COMPLETED' && node.receiptBinding === 'RECORDED_IDENTITY_MATCH'
          const checked = async (links: Link[]): Promise<Link[]> => {
            const items: Link[] = []
            for (const link of links) items.push(await checkLink(ctx, scope, link, trusted, config, budget, signal))
            return items
          }
          records.push({
            ...node, inputs: await checked(node.inputs), outputs: await checked(node.outputs), evidence: await checked(node.evidence),
          })
        }
        const result = {
          sessionId: session.id, revision, kind: query.kind, records, total, returned: records.length,
          nextOffset: query.offset + records.length < total ? query.offset + records.length : null,
          truncated: total > records.length, status: records.length ? 'RECORDED_VIEW' : 'UNKNOWN', independentQc: 'NOT_VERIFIED', scientificCertification: 'NOT_VERIFIED' }
        if (Buffer.byteLength(JSON.stringify(result)) > config.maxResultBytes) throw new EvidenceError('LIMIT', 'Result exceeds output budget; reduce page size')
        signal.throwIfAborted(); return result
      })()
      active.add(work)
      try { return await work } catch (error) {
        signal.throwIfAborted()
        if (error instanceof EvidenceError) throw error
        throw new EvidenceError('SESSION_UNAVAILABLE', 'Native Session could not be safely read; inspect authorized storage')
      } finally { active.delete(work) }
    },
  })))
}
