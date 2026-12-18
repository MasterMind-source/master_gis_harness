import { producerReceiptV1 } from '@deepseek-ai/dsh-gis-workbench-policy'
/** Authorized Workspace project views over native Session records and workspace files. */
import type { Context } from '@deepseek-ai/cordis'
import schema from '@deepseek-ai/schemastery'
import { z } from 'zod'
import { createHash } from 'node:crypto'
import { constants as fsConstants, type BigIntStats } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { constants as zstdConstants, createZstdDecompress } from 'node:zlib'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { SessionPersistenceCorruptionError, SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-api-workspace-files'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'

/** Trusted deployment grants; identifiers alone never authorize access. */
export interface Config {
  /** Filesystem roots covered by the grant. */
  roots: Record<string, string>
  /** Access grants evaluated for the requesting Session. */
  grants: {
    /** Caller identity covered by the grant. */
    initiator: string
    /** Session IDs covered by the grant. */
    sessions: string[]
    /** Workspaces covered by the grant. */
    workspaces: string[]
    /** Filesystem roots covered by the grant. */
    roots: string[] }[]
  /** Maximum result bytes allowed by the deployment. */
  maxResultBytes: number
  /** Maximum session bytes allowed by the deployment. */
  maxSessionBytes: number
  /** Maximum events allowed by the deployment. */
  maxEvents: number
  /** Maximum file bytes allowed by the deployment. */
  maxFileBytes: number
  /** Maximum associations allowed by the deployment. */
  maxAssociations: number
  /** Maximum projects allowed by the deployment. */
  maxProjects: number
  /** Number of entries returned per page. */
  pageSize: number
}
/** Explicit bounded local deployment configuration. */
export const Config: schema<Config> = schema.object({
  roots: schema.dict(schema.string()).required(),
  grants: schema.array(schema.object({
    initiator: schema.string().required(),
    sessions: schema.array(schema.string()).required(),
    workspaces: schema.array(schema.string()).required(),
    roots: schema.array(schema.string()).required(),
  })).required(),
  maxResultBytes: schema.number().step(1).min(1024).max(1048576).required(),
  maxSessionBytes: schema.number().step(1).min(1).max(16777216).required(),
  maxEvents: schema.number().step(1).min(1).max(20000).required(),
  maxFileBytes: schema.number().step(1).min(1).max(16777216).required(),
  maxAssociations: schema.number().step(1).min(1).max(256).required(),
  maxProjects: schema.number().step(1).min(1).max(256).required(),
  pageSize: schema.number().step(1).min(1).max(32).required(),
})
/** Logical Plugin identity. */
export const name = 'gis-project-session'
/** Native owners required before activation; no fallback stores. */
export const inject = ['tools', 'sessions', 'sessionPersistence', 'workspaceRegistry', 'storageDomain', 'workspaceFiles', 'sandboxPolicy', 'fs']
const text = z.string().min(1).max(512)
const linkSchema = z.object({ sessionId: text, callId: text, kind: z.enum(['dataset', 'artifact', 'result']), pointer: z.string().max(512), path: z.string().max(1024).nullable(), hash: z.string().regex(/^[a-f0-9]{64}$/).nullable(), version: z.string().max(512).nullable() }).strict()
const recordSchema = z.object({
  description: z.string().max(2048), revision: z.number().int().nonnegative(), links: z.array(linkSchema).max(256),
}).strict()
const spec = defineDomain({ name: 'gis_project_session', version: 1, tables: { projects: domainTable<string, z.infer<typeof recordSchema>>(recordSchema) } })
type Link = z.infer<typeof linkSchema>
type State = 'available' | 'missing' | 'stale' | 'unauthorized' | 'unverified' | 'unknown'
class ProjectError extends HarnessError {
  constructor(code: string) {
    super(`GIS_PROJECT_${code}: Project operation refused; check deployment grants, source records and configured limits.`, `GIS_PROJECT_${code}`)
  }
}
function fail(code: string): never { throw new ProjectError(code) }
function check(signal: AbortSignal) { if (signal.aborted) fail('CANCELLED') }
const RANGE_BYTES = 64 * 1024

function sameFile(a: BigIntStats, b: BigIntStats) {
  return b.isFile() && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}

// Node may ignore a second frame in one write or accept a torn final frame.
// Write at most one block at a time to bound output per transform call, even for RLE.
function* zstdChunks(bytes: Buffer, signal: AbortSignal) {
  let end = 0
  while (end < bytes.length) {
    check(signal)
    const start = end
    if (end + 5 > bytes.length || bytes.readUInt32LE(end) !== 0xfd2fb528) fail('CORRUPT_SESSION')
    const descriptor = bytes.readUInt8(end + 4)
    if (descriptor & 0x18) fail('CORRUPT_SESSION')
    const singleSegment = (descriptor & 0x20) !== 0
    const dictionary = descriptor & 3
    const sizeFlag = descriptor >>> 6
    end += 5 + (singleSegment ? 0 : 1) + (dictionary === 3 ? 4 : dictionary) + (sizeFlag ? 1 << sizeFlag : Number(singleSegment))
    if (end > bytes.length) fail('CORRUPT_SESSION')
    yield bytes.subarray(start, end)
    for (;;) {
      check(signal)
      const blockStart = end
      if (end + 3 > bytes.length) fail('CORRUPT_SESSION')
      const block = bytes.readUIntLE(end, 3)
      const type = (block >>> 1) & 3
      const size = block >>> 3
      const last = (block & 1) !== 0
      if (type === 3 || size > 128 * 1024) fail('CORRUPT_SESSION')
      end += 3 + (type === 1 ? 1 : size) + (last && (descriptor & 4) ? 4 : 0)
      if (end > bytes.length) fail('CORRUPT_SESSION')
      yield bytes.subarray(blockStart, end)
      if (last) break
    }
  }
}

async function preflightZstd(path: string, physical: BigIntStats, limit: number, signal: AbortSignal) {
  const handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
  let bytes: Buffer
  try {
    if (!sameFile(physical, await handle.stat({ bigint: true }))) fail('SOURCE_CHANGED')
    bytes = Buffer.alloc(Number(physical.size))
    for (let offset = 0; offset < bytes.length;) {
      check(signal)
      const { bytesRead } = await handle.read(bytes, offset, Math.min(RANGE_BYTES, bytes.length - offset), offset)
      if (bytesRead === 0) fail('SOURCE_CHANGED')
      offset += bytesRead
    }
    if (!sameFile(physical, await handle.stat({ bigint: true }))) fail('SOURCE_CHANGED')
  } finally { await handle.close() }

  check(signal)
  try {
    // Cap the decoder window at 16 MiB, the largest admitted Session byte budget.
    const decoder = createZstdDecompress({ chunkSize: RANGE_BYTES, params: { [zstdConstants.ZSTD_d_windowLogMax]: 24 } })
    await pipeline(zstdChunks(bytes, signal), decoder, async (output) => {
      let decodedBytes = 0
      for await (const chunk of output) {
        if (!Buffer.isBuffer(chunk)) throw new TypeError('Expected a binary stream')

        check(signal)
        decodedBytes += chunk.byteLength
        if (decodedBytes > limit) fail('SESSION_LIMIT')
      }
    }, { signal })
  } catch (error) {
    check(signal)
    if (error instanceof ProjectError) throw error
    fail('CORRUPT_SESSION')
  }
}

function inside(root: string, path: string) { const r = relative(root, path); return r === '' || (!r.startsWith(`..${sep}`) && r !== '..' && !isAbsolute(r)) }
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value) }
function pointer(value: unknown, path: string): unknown {
  if (path === '') return value
  if (!path.startsWith('/') || path.split('/').length > 16) fail('INVALID_LINK')
  for (const segment of path.slice(1).split('/')) {
    if (/~(?:[^01]|$)/.test(segment)) fail('INVALID_LINK')
    const key = segment.replace(/~1/g, '/').replace(/~0/g, '~')
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') fail('INVALID_LINK')
    if (Array.isArray(value)) {
      if (!/^(0|[1-9][0-9]*)$/.test(key)) fail('INVALID_LINK')
      value = value[Number(key)]
    }
    else if (object(value) && Object.hasOwn(value, key)) value = value[key]
    else fail('INVALID_LINK')
  }
  return value
}
function key(link: Link) {
  return JSON.stringify([link.sessionId, link.callId, link.kind, link.pointer, link.path, link.hash, link.version])
}

/**
 * Register project management Tools. Metadata commits are atomic in one native domain;
 * Session membership and titles mutate only through Workspace. Unload drains admitted work.
 * @param ctx - native Host services.
 * @param config - trusted deployment roots, initiator grants and budgets.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  if (!(ctx.fs instanceof LocalFileSystem)) fail('LOCAL_ONLY')
  for (const [id, root] of Object.entries(config.roots)) {
    if (!id || !isAbsolute(root) || (await realpath(root)) !== root || !(await lstat(root)).isDirectory()) fail('CONFIG')
  }
  for (const grant of config.grants) {
    if (!grant.initiator || grant.roots.some(id => !Object.hasOwn(config.roots, id))) fail('CONFIG')
    if (config.grants.filter(g => g.initiator === grant.initiator).length !== 1) fail('CONFIG')
  }
  const domain = await ctx.storageDomain.open(spec)
  const table = domain.table('projects')
  let closed = false
  let tail: Promise<void> = Promise.resolve()
  ctx.effect(() => async () => { closed = true; await tail; await domain.close() })
  const grantFor = (exec: ToolRunContext) => {
    check(exec.signal)
    const session = exec.agent?.session
    if (!session || exec.agent.id !== session.id || ctx.sessions.get(session.id) !== session) fail('UNAUTHORIZED')
    const grant = config.grants.find(g => g.initiator === session.id)
    if (!grant) fail('UNAUTHORIZED')
    return grant
  }
  type Grant = ReturnType<typeof grantFor>
  const authorizeSession = (grant: Grant, id: string) => { if (!grant.sessions.includes(id)) fail('UNAUTHORIZED') }
  async function rootFor(grant: Grant, path: string, signal: AbortSignal) {
    check(signal)
    const root = grant.roots.map(id => config.roots[id]).find((root): root is string => root !== undefined && root === path)
    if (!root || (await realpath(root)) !== root || !(await lstat(root)).isDirectory()) fail('UNAUTHORIZED')
    return root
  }
  async function workspace(grant: Grant, id: string, signal: AbortSignal) {
    if (!grant.workspaces.includes(id)) fail('UNAUTHORIZED')
    const project = ctx.workspaceRegistry.get(WorkspaceId(id))
    if (!project) fail('NOT_FOUND')
    await rootFor(grant, project.path, signal)
    return project
  }
  async function source(grant: Grant, id: string, signal: AbortSignal) {
    authorizeSession(grant, id); check(signal)
    const sid = SessionId(id)
    const live = ctx.sessions.get(sid)
    if (live) await ctx.sessions.flush(live)
    const info = await ctx.sessionPersistence.stat(sid, { signal })
    if (!info) fail('UNKNOWN_SESSION')
    if (!info.location || info.location.kind !== 'jsonl') fail('UNBOUNDED_ENCODING')
    const path = info.location.path
    const compressed = path.endsWith('.jsonl.zstd')
    if (!compressed && !path.endsWith('.jsonl')) fail('UNBOUNDED_ENCODING')
    if (info.header.id !== sid || !info.header.cwd) fail('UNAUTHORIZED')
    const root = await rootFor(grant, info.header.cwd, signal)
    if (info.sizeBytes === undefined || info.sizeBytes > config.maxSessionBytes || (info.eventCount !== undefined && info.eventCount > config.maxEvents)) fail('SESSION_LIMIT')
    const physical = await lstat(path, { bigint: true })
    if (!physical.isFile() || physical.size !== BigInt(info.sizeBytes)) fail('SOURCE_CHANGED')
    const assertSource = async () => {
      const current = await ctx.sessionPersistence.stat(sid, { signal })
      const disk = await lstat(path, { bigint: true })
      check(signal)
      if (!current || current.revision !== info.revision || current.location?.kind !== 'jsonl' || current.location.path !== path || current.sizeBytes !== info.sizeBytes || !sameFile(physical, disk)) fail('SOURCE_CHANGED')
    }
    if (compressed) await preflightZstd(path, physical, config.maxSessionBytes, signal)
    await assertSource()
    const handle = await ctx.sessionPersistence.open(sid, 'read', { signal })
    try {
      if (handle.id !== sid || handle.header.id !== sid || handle.header.cwd !== root) fail('SOURCE_CHANGED')
      await rootFor(grant, root, signal)
      check(signal)
      const page = await handle.read(SessionLogOffset(0), config.maxEvents + 1, { signal })
      if (page.events.length > config.maxEvents || Buffer.byteLength(JSON.stringify(page.events)) > config.maxSessionBytes) fail('SESSION_LIMIT')
      await assertSource()
      return { root, events: page.events, revision: createHash('sha256').update(info.revision).digest('hex') }
    } finally { await handle.close() }
  }
  async function recorded(grant: Grant, link: Pick<Link, 'sessionId' | 'callId' | 'kind' | 'pointer'>, signal: AbortSignal): Promise<Link> {
    const { events } = await source(grant, link.sessionId, signal)
    const calls = events.filter(e => e.type === 'tool/call' && e.data.callId === link.callId)
    const results = events.filter(e => e.type === 'tool/result' && e.data.message.toolCallId === link.callId)
    if (calls.length !== 1 || results.length !== 1) fail('INVALID_LINK')
    const call = calls[0], result = results[0]
    if (call?.type !== 'tool/call' || result?.type !== 'tool/result' || result.data.message.isError) fail('INVALID_LINK')
    if (link.kind === 'result') {
      if (link.pointer !== '') fail('INVALID_LINK')
      return { ...link, path: null, hash: null, version: null }
    }
    const parts = result.data.message.content.filter(p => p.type === 'text')
    if (parts.length !== 1 || parts[0]?.type !== 'text') fail('INVALID_LINK')
    let value: unknown
    try { value = JSON.parse(parts[0].text) } catch (_invalidJson) { fail('INVALID_LINK') }
    if (!object(value) || value.success === false || (value.sessionId !== undefined && value.sessionId !== link.sessionId) || (value.callId !== undefined && value.callId !== link.callId) || (value.tool !== undefined && value.tool !== call.data.name)) fail('INVALID_LINK')
    const ref = pointer(value, link.pointer)
    if (object(ref) && ((ref.sessionId !== undefined && ref.sessionId !== link.sessionId) || (ref.callId !== undefined && ref.callId !== link.callId))) fail('INVALID_LINK')
    if (!object(ref) || typeof ref.path !== 'string' || !ref.path || ref.path.length > 1024) fail('INVALID_LINK')
    if (ref.sha256 !== undefined && (typeof ref.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(ref.sha256))) fail('INVALID_LINK')
    if (ref.version !== undefined && (typeof ref.version !== 'string' || ref.version.length > 512)) fail('INVALID_LINK')
    return { ...link, path: ref.path, hash: typeof ref.sha256 === 'string' ? ref.sha256 : null, version: typeof ref.version === 'string' ? ref.version : null }
  }
  async function safePath(grant: Grant, root: string, path: string, signal: AbortSignal) {
    await rootFor(grant, root, signal)
    const full = isAbsolute(path) ? path : join(root, path)
    if (path.includes('\0') || path.includes('\\') || path.split('/').includes('..') || !inside(root, full)) fail('UNAUTHORIZED')
    let current = root
    const parts = relative(root, full).split(sep)
    for (const part of parts) {
      check(signal); current = join(current, part)
      try { if ((await lstat(current)).isSymbolicLink()) fail('UNAUTHORIZED') }
      catch (error) { if (object(error) && error.code === 'ENOENT') return { root, full, missing: true }; throw error }
    }
    return { root, full, missing: false }
  }
  async function status(grant: Grant, link: Link, signal: AbortSignal): Promise<State> {
    if (!grant.sessions.includes(link.sessionId)) return 'unauthorized'
    const actual = await recorded(grant, link, signal)
    if (key(actual) !== key(link)) return 'stale'
    if (link.kind === 'result') return 'available'
    if (!link.path) fail('INVALID_LINK')
    const info = await ctx.sessionPersistence.stat(SessionId(link.sessionId), { signal })
    if (!info?.header.cwd || info.header.id !== link.sessionId) fail('UNKNOWN_SESSION')
    const path = await safePath(grant, info.header.cwd, link.path, signal)
    if (path.missing) return 'missing'
    const scope = { sessionId: SessionId(link.sessionId), workspaceRoot: path.root }
    const stat = await ctx.workspaceFiles.stat(scope, path.full, signal)
    check(signal)
    if (stat.absolutePath !== path.full) fail('UNAUTHORIZED')
    if (link.version !== null && link.version !== stat.version) return 'stale'
    if (!link.hash) return 'unverified'
    const size = stat.bytes
    if (size === undefined || !Number.isSafeInteger(size) || size < 0 || size > config.maxFileBytes) return 'unknown'
    const hash = createHash('sha256')
    for (let offset = 0;;) {
      if ((await safePath(grant, path.root, link.path, signal)).missing) return 'stale'
      check(signal)
      const expected = Math.min(RANGE_BYTES, size - offset)
      const bytes = await ctx.workspaceFiles.readBytes(scope, path.full, { range: { offset, length: Math.max(1, expected) } }, signal)
      check(signal)
      if (bytes.absolutePath !== path.full) fail('UNAUTHORIZED')
      if (bytes.version !== stat.version || bytes.bytes !== size) return 'stale'
      if (bytes.offset !== offset || bytes.data.byteLength !== expected || bytes.eof !== (offset + expected === size)) fail('FILE_LIMIT')
      hash.update(bytes.data)
      offset += expected
      if (bytes.eof) break
    }
    if ((await safePath(grant, path.root, link.path, signal)).missing) return 'stale'
    const after = await ctx.workspaceFiles.stat(scope, path.full, signal)
    check(signal)
    if (after.absolutePath !== path.full) fail('UNAUTHORIZED')
    if (stat.version !== after.version || size !== after.bytes) return 'stale'
    return hash.digest('hex') === link.hash ? 'available' : 'stale'
  }
  async function verifiedOutput(grant: Grant, link: Link, root: string, signal: AbortSignal) {
    if (link.pointer !== '/output' || !link.hash || !link.path ||
      link.path.split('/').some(part => !part || part === '.' || part === '..') ||
      /[\\:%\x00-\x1f]/.test(link.path)) fail('INVALID_LINK')
    const raw = await source(grant, link.sessionId, signal)
    const value = producerReceiptV1(raw.events, link.callId, link.sessionId, () => fail('INVALID_LINK'))
    const output = value.output
    if (raw.root !== root || !object(output) || output.path !== link.path || output.sha256 !== link.hash ||
      await status(grant, link, signal) !== 'available') fail('INVALID_LINK')
    const stat = await ctx.sessionPersistence.stat(SessionId(link.sessionId), { signal })
    if (!stat || createHash('sha256').update(stat.revision).digest('hex') !== raw.revision) fail('SOURCE_CHANGED')
    return { path: link.path, sha256: link.hash, sourceRevision: raw.revision }
  }

  // A project reference alone grants nothing. Serialize checks with mutation and unload.
  ctx.on('gis/authorize-receipt-v1', (exec, request) => {
    const operation = tail.then(async () => {
      if (closed) fail('CLOSED')
      const grant = grantFor(exec)
      const project = await workspace(grant, request.project, exec.signal)
      const current = table.get(project.id)
      const link = current?.links.find(item => item.sessionId === request.sessionId && item.callId === request.callId &&
        item.pointer === '/output' && item.kind !== 'result')
      const attached = () => !closed && project.sessionIds.includes(SessionId(request.sessionId)) &&
        project.sessionIds.includes(SessionId(grant.initiator))
      if (!link || !attached() || current?.revision !== request.projectRevision ||
        exec.agent?.session.header.cwd !== project.path) fail('UNAUTHORIZED')
      const verified = await verifiedOutput(grant, link, project.path, exec.signal)
      if (verified.sourceRevision !== request.sourceRevision || !attached() ||
        grantFor(exec) !== grant || !grant.workspaces.includes(project.id) ||
        !grant.sessions.includes(request.sessionId)) fail('UNAUTHORIZED')
      return verified
    })
    tail = operation.then(() => {}, () => {})
    return operation
  })
  function bounded<T>(value: T): T {
    const text = JSON.stringify(value)
    if (Buffer.byteLength(JSON.stringify({ isError: false, value, content: [{ type: 'text', text }] })) > config.maxResultBytes) fail('RESULT_LIMIT')
    return value
  }
  const string = { type: 'string' as const, required: true as const }
  const projectParam = { ...string, description: 'Existing native Workspace ID granted to the initiating Session.' }
  function register(
    toolName: string, description: string, parameters: ParameterSchemaSpec,
    run: (args: Record<string, unknown>, exec: ToolRunContext, grant: Grant) => Promise<Record<string, JsonValue>>,
  ) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: toolName, description, parameters,
      output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args, exec) {
        if (closed) fail('CLOSED')
        const operation = tail.then(async () => {
          if (closed) fail('CLOSED')
          const grant = grantFor(exec)
          try { return bounded(await run(args, exec, grant)) }
          catch (error) {
            check(exec.signal)
            if (error instanceof ProjectError) throw error
            if (error instanceof SessionPersistenceNotFoundError) fail('UNKNOWN_SESSION')
            if (error instanceof SessionPersistenceCorruptionError) fail('CORRUPT_SESSION')
            fail('UNAVAILABLE')
          }
        })
        tail = operation.then(() => {}, () => {})
        return operation
      },
    })))
  }
  function str(args: Record<string, unknown>, field: string, max = 512) { const value = args[field]; if (typeof value !== 'string' || value.length > max || value.includes('\0')) fail('INPUT'); return value }
  register('project.create', 'Create or retrieve a lightweight project using a trusted existing root. Returns its native Workspace identity.', { root: { ...string, description: 'Deployment-configured root key.' }, title: { ...string, description: 'Display title, 1–128 characters.' } }, async (args, exec, grant) => {
    const id = str(args, 'root'), title = str(args, 'title', 128)
    if (!title || !grant.roots.includes(id)) fail('UNAUTHORIZED')
    const root = config.roots[id]; if (!root) fail('UNAUTHORIZED')
    await rootFor(grant, root, exec.signal)
    check(exec.signal)
    const project = await ctx.workspaceRegistry.create(root, title)
    return { workspaceId: project.id, access: grant.workspaces.includes(project.id) ? 'available' : 'unauthorized', next: 'Deployment must grant the returned Workspace ID before project access.' }
  })
  register('project.query', 'Read authorized project metadata, Session associations and current outcome states. Refresh never runs tools or jobs.', { project: projectParam, offset: { type: 'integer', description: 'Zero-based association offset; defaults to zero.' } }, async (args, exec, grant) => {
    const project = await workspace(grant, str(args, 'project'), exec.signal)
    const offset = args.offset ?? 0
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) fail('INPUT')
    const record = table.get(project.id) ?? { description: '', revision: 0, links: [] }
    if (record.links.length > config.maxAssociations) fail('ASSOCIATION_LIMIT')
    const links = []
    for (const link of record.links.slice(offset, offset + config.pageSize)) {
      if (!grant.sessions.includes(link.sessionId)) { links.push({ state: 'unauthorized' }); continue }
      if (!project.sessionIds.includes(SessionId(link.sessionId))) { links.push({ ...link, state: 'detached' }); continue }
      const state = await status(grant, link, exec.signal)
      links.push(state === 'unauthorized' ? { state } : { ...link, state })
    }
    const sessions = []
    for (const id of project.sessionIds) {
      if (sessions.length >= config.maxAssociations) fail('ASSOCIATION_LIMIT')
      if (!grant.sessions.includes(id)) { sessions.push({ state: 'unauthorized' }); continue }
      await source(grant, id, exec.signal); sessions.push({ sessionId: id, state: 'available' })
    }
    return { workspaceId: project.id, title: project.title, description: record.description, revision: record.revision, sessions, associations: links, nextOffset: offset + links.length < record.links.length ? offset + links.length : null, scientificStatus: 'UNVERIFIED' }
  })
  register('project.update', 'Update project description with an expected revision. Conflicting writes fail without losing metadata.', { project: projectParam, description: { ...string, description: 'Description, at most 2048 characters.' }, revision: { type: 'integer', required: true, description: 'Revision returned by project.query.' } }, async (args, exec, grant) => {
    const project = await workspace(grant, str(args, 'project'), exec.signal)
    const description = str(args, 'description', 2048), current = table.get(project.id)
    if (Buffer.byteLength(description) > 2048) fail('INPUT')
    if ((current?.revision ?? 0) !== args.revision) fail('CONFLICT')
    if (!current && table.size >= config.maxProjects) fail('PROJECT_LIMIT')
    check(exec.signal)
    const next = { description, revision: (current?.revision ?? 0) + 1, links: current?.links ?? [] }
    bounded({ workspaceId: project.id, revision: next.revision })
    await table.put(project.id, next)
    return { workspaceId: project.id, revision: next.revision }
  })
  register('project.session', 'Attach or detach an existing authorized Session through native Workspace membership. Session history remains unchanged.', { project: projectParam, session: { ...string, description: 'Existing authorized Session ID with the same root.' }, action: { ...string, enum: ['attach', 'detach'] } }, async (args, exec, grant) => {
    const project = await workspace(grant, str(args, 'project'), exec.signal), sid = str(args, 'session')
    const original = await source(grant, sid, exec.signal)
    if (original.root !== project.path) fail('UNAUTHORIZED')
    if (args.action === 'detach' && table.get(project.id)?.links.some(l => l.sessionId === sid)) fail('LINKS_EXIST')
    if (args.action === 'attach' && !project.sessionIds.includes(SessionId(sid)) && project.sessionIds.length >= config.maxAssociations) fail('ASSOCIATION_LIMIT')
    check(exec.signal)
    bounded({ workspaceId: project.id, sessionId: sid, action: str(args, 'action') })
    if (args.action === 'attach') await project.attachSession(SessionId(sid)); else await project.detachSession(SessionId(sid))
    return { workspaceId: project.id, sessionId: sid, action: str(args, 'action') }
  })
  register('project.associate', 'Associate or repair an existing authorized DatasetRef, ArtifactRef or Tool result from its original Session call. Hash and version come only from the recorded result.', { project: projectParam, session: { ...string, description: 'Authorized source Session attached to the Workspace.' }, call: { ...string, description: 'Original Tool call ID.' }, kind: { ...string, enum: ['dataset', 'artifact', 'result'] }, pointer: { ...string, description: 'JSON pointer to the recorded file reference, e.g. /output or /input; empty for result.' } }, async (args, exec, grant) => {
    const project = await workspace(grant, str(args, 'project'), exec.signal), sid = str(args, 'session')
    if (!project.sessionIds.includes(SessionId(sid))) fail('SESSION_DETACHED')
    const kind = args.kind; if (kind !== 'dataset' && kind !== 'artifact' && kind !== 'result') fail('INPUT')
    const callId = str(args, 'call'), jsonPointer = str(args, 'pointer')
    const link = await recorded(grant, { sessionId: sid, callId, kind, pointer: jsonPointer }, exec.signal)
    let sourceRevision: string | undefined
    if (sid !== grant.initiator) {
      if (!project.sessionIds.includes(SessionId(grant.initiator)) || exec.agent?.session.header.cwd !== project.path) fail('UNAUTHORIZED')
      const output = kind === 'result' ? await recorded(grant, { sessionId: sid, callId, kind: 'artifact', pointer: '/output' }, exec.signal) : link
      sourceRevision = (await verifiedOutput(grant, output, project.path, exec.signal)).sourceRevision
    }
    const state = await status(grant, link, exec.signal)
    if (sourceRevision && state !== 'available') fail('INVALID_LINK')
    const current = table.get(project.id) ?? { description: '', revision: 0, links: [] }
    if (!table.get(project.id) && table.size >= config.maxProjects) fail('PROJECT_LIMIT')
    const identity = (item: Link) => JSON.stringify([item.sessionId, item.callId, item.kind, item.pointer])
    const existingIndex = current.links.findIndex(item => identity(item) === identity(link))
    const existing = current.links[existingIndex]
    if (!existing || key(existing) !== key(link)) {
      if (existingIndex < 0 && current.links.length >= config.maxAssociations) fail('ASSOCIATION_LIMIT')
      check(exec.signal)
      bounded({ association: link, state })
      const links = [...current.links]
      if (existingIndex < 0) links.push(link); else links[existingIndex] = link
      await table.put(project.id, { ...current, revision: current.revision + 1, links })
    }
    return { association: link, state, projectRevision: table.get(project.id)?.revision ?? 0,
      ...(sourceRevision ? { sourceRevision } : {}) }
  })
}
/** Native Loader-compatible named Plugin export; namespace exports are also supported. */
export const Plugin = { name, inject, Config, apply }
