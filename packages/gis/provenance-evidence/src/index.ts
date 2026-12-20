/** Read-only native Session evidence query with reauthorized file integrity checks. */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-fs'
import { posix } from 'node:path'
import { realpath, type FileHandle } from 'node:fs/promises'
import { pin, pinRoot, identity, ref } from './pinned.ts'
import { createHash } from 'node:crypto'
import { EvidenceError, object, projectEvents, projectionRevision } from './projection.ts'
import type { Limits, Link, Node, Query } from './projection.ts'

export { projectDagReceipts } from './projection.ts'

/** Explicit deployment budgets. No caller-provided authorization root. */
export interface Config extends Limits {
  /** Per-query deadline in milliseconds. Defaults to the ceiling of 120000. */
  timeoutMs?: number
}
/** Loader validates presence; apply validates positive integer budgets and relative bounds. */
export const Config = z.object({
  maxSessionBytes: z.number().required(), maxEvents: z.number().required(), maxNodes: z.number().required(),
  maxPageSize: z.number().required(), maxResultBytes: z.number().required(), maxParameterBytes: z.number().required(),
  maxStringBytes: z.number().required(), maxHashBytes: z.number().required(),
  hashChunkBytes: z.number().required(), maxDepth: z.number().required(), timeoutMs: z.number().default(120000),
})
/** Canonical II-B logical owner. */
export const name = 'gis-provenance-evidence'
/** Existing native providers; no private filesystem or Session storage. */
export const inject = ['tools', 'workspaceFiles', 'sessionPersistence', 'fs']
const parameters = {
  kind: { type: 'string', enum: ['artifact', 'session', 'tool', 'evidence'], required: true, description: 'session lists invocations; tool selects callId; artifact selects callId and path; evidence selects callId and exact recorded receipt field.' },
  sessionId: { type: 'string', description: 'Source Session. Foreign access requires an authorized project artifact.' },
  project: { type: 'string', description: 'Workspace ID for an exact cross-session output.' },
  projectRevision: { type: 'integer', description: 'Current project association revision.' },
  sourceRevision: { type: 'string', description: 'Source digest from project.associate.' },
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
  for (const key of ['sessionId','project','sourceRevision','revision','callId','path','sha256','field']) {
    const v = a[key]
    if (v !== undefined && (typeof v !== 'string' || v.length === 0 || Buffer.byteLength(v) > config.maxStringBytes || /[\x00-\x1f]/.test(v))) throw new EvidenceError('QUERY', 'Selector string exceeds budget or is malformed')
  }
  if (a.kind !== 'session' && typeof a.callId !== 'string') throw new EvidenceError('QUERY', 'Exact callId required')
  if (a.kind === 'artifact' && typeof a.path !== 'string') throw new EvidenceError('QUERY', 'Exact recorded artifact path required')
  if (a.kind === 'evidence' && typeof a.field !== 'string') throw new EvidenceError('QUERY', 'Exact recorded evidence field required')
  if (a.path !== undefined && a.kind !== 'artifact' || a.field !== undefined && a.kind !== 'evidence' || a.sha256 !== undefined && !['artifact','evidence'].includes(String(a.kind))) throw new EvidenceError('QUERY', 'Selector field does not apply to this query kind')
  if (a.sha256 !== undefined && (typeof a.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(a.sha256))) throw new EvidenceError('QUERY', 'Malformed SHA-256 selector')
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
  const paths = posix
  if (path.split('/').some(p => !p || p === '.' || p === '..') || /[\\:%\x00-\x1f]/.test(path)) throw new EvidenceError('UNAUTHORIZED', 'Relative file required')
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
type Ledger = { total: number; revision: string; pageBytes: number; root: string; active: boolean }
const accounts = new WeakMap<object, Ledger>()
type Budget = { ledger: Ledger; charged: number; root: FileHandle; deadline: number }
function tick(signal: AbortSignal, deadline: number): void {
  signal.throwIfAborted()
  if (performance.now() >= deadline) throw new EvidenceError('TIMEOUT', 'Evidence deadline reached')
}
async function checkLink(
  ctx: Context, scope: WorkspaceFileScope, link: Link, node: Node,
  config: Config, budget: Budget, signal: AbortSignal,
): Promise<Link> {
  if (link.path === null) return link
  const trusted = node.execution === 'COMPLETED' && node.receiptBinding === 'RECORDED_IDENTITY_MATCH'
  const prefix = scope.workspaceRoot + '/'
  // Strip only the literal root. Keep empty, dot and traversal segments visible to authorize and pin.
  const absoluteIO = trusted && node.tool === 'vector.reproject' && link.role !== 'evidence'
    && link.pointer.field.endsWith('.' + link.role) && link.path.startsWith(prefix)
  const path = absoluteIO ? link.path.slice(prefix.length) : link.path
  try {
    const full = await authorize(ctx, scope, path, signal)
    const before = await ctx.workspaceFiles.stat(scope, full, signal)
    if (before.absolutePath !== full) throw new EvidenceError('UNAUTHORIZED', 'Linked file changed its resolved location')
    // Authorized file paths are displayed separately from arbitrary user strings.
    const displayPath = Buffer.byteLength(before.absolutePath) <= config.maxStringBytes ? before.absolutePath : null
    if (before.bytes === undefined || before.bytes > 256 * 2 ** 20 || before.bytes + budget.ledger.pageBytes > config.maxHashBytes || before.bytes + budget.ledger.total > 2 ** 30) return { ...link, path: displayPath, integrity: 'LIMIT' }
    if (!trusted) return { ...link, path: displayPath, integrity: 'NOT_VERIFIED' }
    if (link.recordedHash === null) return { ...link, path: displayPath, integrity: 'MISSING_HASH' }
    const fd = await pin(budget.root, path)
    const hash = createHash('sha256')
    try {
      const start = await identity(fd)
      if ((await fd.stat()).size !== before.bytes) return { ...link, path: null, integrity: 'STALE' }
      budget.charged += before.bytes
      budget.ledger.pageBytes += before.bytes
      budget.ledger.total += before.bytes
      const buffer = Buffer.allocUnsafe(config.hashChunkBytes)
      for (let offset = 0; offset < before.bytes;) {
        tick(signal, budget.deadline)
        const length = Math.min(buffer.length, before.bytes - offset)
        const { bytesRead } = await fd.read(buffer, 0, length, offset)
        if (bytesRead !== length) return { ...link, path: null, integrity: 'STALE' }
        hash.update(buffer.subarray(0, length))
        offset += length
      }
      await authorize(ctx, scope, path, signal)
      const after = await ctx.workspaceFiles.stat(scope, full, signal)
      const current = await pin(budget.root, path)
      try {
        if (await identity(current) !== start || await identity(fd) !== start || await realpath(ref(budget.root)) !== scope.workspaceRoot
          || after.version !== before.version || after.bytes !== before.bytes || after.absolutePath !== full) return { ...link, path: null, integrity: 'STALE' }
      } finally { await current.close() }
    } finally { await fd.close() }
    tick(signal, budget.deadline)
    const currentHash = hash.digest('hex')
    return { ...link, path: displayPath, currentHash, integrity: currentHash === link.recordedHash ? 'HASH_MATCH' : 'STALE' }
  } catch (error) {
    tick(signal, budget.deadline)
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
  if (Object.values(config).some(v => !Number.isSafeInteger(v) || v <= 0) || config.maxPageSize > config.maxNodes || config.hashChunkBytes > config.maxHashBytes || config.maxDepth > 16 || config.hashChunkBytes > 65536 || config.maxHashBytes > 512 * 2 ** 20 || (config.timeoutMs ?? 120000) > 120000) throw new EvidenceError('CONFIG', 'Positive integer limits and maxDepth <= 16 required')
  config = Object.freeze(Object.assign({}, config))
  const shutdown = new AbortController(), active = new Set<Promise<unknown>>()
  ctx.effect(() => async () => { shutdown.abort(new EvidenceError('DISPOSED', 'Plugin unloaded')); await Promise.allSettled([...active]) })
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'gis.provenance.query',
    description: 'Inspect recorded GIS input/output lineage, parameters, versions and producer QC in this Session or for one authorized project artifact. Returns source pointers and bounded pages; hash matches establish byte integrity, while independent QC and scientific certification remain unverified.',
    parameters,
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(raw, exec) {
      const query = parseQuery(raw, config), session = exec.agent?.session
      const workspaceRoot = session?.header.cwd
      if (!session || session.id !== exec.agent.id || !workspaceRoot) throw new EvidenceError('WORKSPACE', 'Native invoking Session cwd required')
      const cross = query.sessionId !== undefined && query.sessionId !== session.id
      const id = (query.sessionId ?? session.id) as typeof session.id
      const deny = (): never => { throw new EvidenceError('SCOPE', 'An authorized exact project output is required') }
      const authorizeOutput = async () => {
        if (!cross) {
          if (query.project !== undefined || query.sourceRevision !== undefined || query.projectRevision !== undefined) deny()
          return
        }
        if (query.kind !== 'artifact' || query.offset || !query.callId || !query.project || !query.sourceRevision ||
          typeof query.projectRevision !== 'number' || !Number.isSafeInteger(query.projectRevision)) return deny()
        const grant = await ctx.serial('gis/authorize-receipt-v1', { ...exec, signal }, {
          sessionId: id, project: query.project, projectRevision: query.projectRevision,
          sourceRevision: query.sourceRevision, callId: query.callId,
        })
        if (!grant || grant.path !== query.path || (query.sha256 && grant.sha256 !== query.sha256)) return deny()
        return grant
      }
      const timeout = config.timeoutMs ?? 120000, deadline = performance.now() + timeout
      const signal = AbortSignal.any([exec.signal, shutdown.signal, AbortSignal.timeout(timeout)])
      signal.throwIfAborted()
      const work = (async () => {
        const root = await pinRoot(workspaceRoot)
        try {
          const info = await root.stat({ bigint: true }), key = [info.dev, info.ino].join(':')
          const ledger = accounts.get(session) ?? { root: key, total: 0, pageBytes: 0, revision: '', active: false }
          if (ledger.root !== key || ledger.active) throw new EvidenceError('SCOPE', 'Changed root or concurrent evidence query')
          accounts.set(session, ledger)
          const budget = { ledger, root, deadline, charged: 0 }
          ledger.active = true
          try {
            const grant = await authorizeOutput()
            const stat = await ctx.sessionPersistence.stat(id, { signal })
            if (!stat) throw new EvidenceError('MISSING_SESSION', 'Current Session has no durable event log')
            if (stat.header.id !== id || stat.header.cwd !== session.header.cwd) throw new EvidenceError('SCOPE', 'Stored Session workspace does not match invocation')
            if (stat.sizeBytes === undefined || stat.sizeBytes > config.maxSessionBytes || (stat.eventCount !== undefined && stat.eventCount > config.maxEvents)) throw new EvidenceError('LIMIT', 'Session exceeds bounded projection or size metadata is unavailable')
            if (cross && createHash('sha256').update(stat.revision).digest('hex') !== query.sourceRevision) deny()
            const handle = await ctx.sessionPersistence.open(id, 'read', { signal })
            let nodes: Node[]
            try {
              if (handle.header.id !== id || handle.header.cwd !== session.header.cwd) throw new EvidenceError('SCOPE', 'Opened Session changed identity')
              const { events } = await handle.read(0, config.maxEvents + 1, { signal })
              if (events.length > config.maxEvents || Buffer.byteLength(JSON.stringify(events)) > config.maxSessionBytes) throw new EvidenceError('LIMIT', 'Logical Session projection exceeds budget')
              nodes = projectEvents(events, id, config, signal)
            } finally { await handle.close() }
            const latest = await ctx.sessionPersistence.stat(id, { signal })
            if (!latest || latest.revision !== stat.revision) throw new EvidenceError('STALE_PAGE', 'Session changed while reading the projection; restart pagination')
            if (grant) {
              nodes = nodes.filter(node => node.source.callId === query.callId && node.receiptBinding === 'RECORDED_IDENTITY_MATCH')
                .map(node => ({ ...node, inputs: [], evidence: [], claims: [], parameters: null,
                  outputs: node.outputs.filter(o => o.path === grant.path && o.recordedHash === grant.sha256) }))
            }
            const revision = projectionRevision(nodes)
            if (query.revision !== undefined && query.revision !== revision) throw new EvidenceError('STALE_PAGE', 'Producer evidence changed since the preceding page')
            const selected = nodes.filter(node => select(node, query)), total = selected.length
            const page = selected.slice(query.offset, query.offset + query.limit)
            if (query.offset === 0 || ledger.revision !== revision) {
              ledger.revision = revision
              ledger.pageBytes = 0
            }
            const scope: WorkspaceFileScope = { sessionId: id, workspaceRoot }
            const records: Node[] = []
            for (const node of page) {
              signal.throwIfAborted()
              const checked = async (links: Link[]): Promise<Link[]> => {
                const items: Link[] = []
                for (const link of links) items.push(await checkLink(ctx, scope, link, node, config, budget, signal))
                return items
              }
              records.push({
                ...node, inputs: await checked(node.inputs), outputs: await checked(node.outputs), evidence: await checked(node.evidence),
              })
            }
            if (grant && (records.length !== 1 || records[0]?.outputs[0]?.integrity !== 'HASH_MATCH' ||
              (await authorizeOutput())?.sha256 !== grant.sha256)) deny()
            const result = {
              sessionId: id, revision, hashBytes: budget.charged, operationHashBytes: ledger.pageBytes,
              sessionHashBytes: ledger.total, kind: query.kind, records, total, returned: records.length,
              nextOffset: query.offset + records.length < total ? query.offset + records.length : null,
              truncated: total > records.length, status: records.length ? 'RECORDED_VIEW' : 'UNKNOWN', independentQc: 'NOT_VERIFIED', scientificCertification: 'NOT_VERIFIED' }
            if (Buffer.byteLength(JSON.stringify(result)) > config.maxResultBytes) throw new EvidenceError('LIMIT', 'Result exceeds output budget; reduce page size')
            tick(signal, deadline)
            return result
          } catch (error) {
            ledger.total -= budget.charged
            ledger.pageBytes -= budget.charged
            throw error
          } finally { ledger.active = false }
        } finally { await root.close() }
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
