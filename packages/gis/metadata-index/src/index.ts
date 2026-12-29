/** Native metadata consumer. Host deployment owns authorization and producer selection. */
import { SandboxError } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { WorkspaceDirectoryReader } from '@deepseek-ai/dsh-gis-data-workspace'
import { fileURLToPath } from 'node:url'
import { Service, type Context } from '@deepseek-ai/cordis'
import { defineTool, type ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual, type UUID } from 'node:crypto'
import { isAbsolute, resolve, join, relative, sep } from 'node:path'
import { z } from 'zod'
import { discoverScientificSource, identity, IndexError, safePath, validScientificConfig, within,
  type ScientificConfig, type ScientificDiscovery } from './source.ts'
import { inspectScientific } from './scientific.ts'
import { combine, projectPreview, projectScientific, projectValidation, type Metadata, type Projection } from './projection.ts'
export { IndexError } from './source.ts'
export type { ScientificConfig, ScientificDirectoryRead, ScientificDiscovery, ScientificFormat, ScientificMember } from './source.ts'
export type { Metadata, Projection, ScientificMetadata } from './projection.ts'
/** Explicit native host scope. Paths and Session ids alone never grant access. */
export interface Execution {
  /** Session authorized for this operation. */
  sessionId: string
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Cancellation signal for the active operation. */
  signal: AbortSignal }
/** Trusted deployment adapters; these are not Tool parameters or receipt constructors. */
export interface Config {
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Recheck live Session/workspace access for every operation and source. Null path checks the Session. */
  authorize(scope: Execution, path: string | null): Promise<boolean>
  /** Bind the existing gisDataPreview.preview method; omitted means acquisition unavailable. */
  preview?: { preview(scope: { workspaceRoot: string; sessionId: string }, path: string, signal: AbortSignal): Promise<unknown> }
  /** Trusted host binding: deployment must be the frozen configuration used to mount this exact service.
   * Missing/unproven or incompatible limits refuse acquisition before invoking schemaValidate. */
  validator?: {
    /** Host service used to validate registered datasets. */
    service: { schemaValidate(args: Record<string, unknown>, exec: Execution & { callId: string }): Promise<unknown> }
    /** Limits applied by the schema validation service. */
    deployment: Readonly<{
      /** Authorized root for Session files. */
      workspaceRoot: string
      /** Maximum features allowed by the deployment. */
      maxFeatures: number
      /** Maximum fields allowed by the deployment. */
      maxFields: number
      /** Maximum file bytes allowed by the deployment. */
      maxFileBytes: number }>
  }
  /** Bounded read-only scientific provider and workspace reader binding. */
  scientific?: ScientificConfig
  /** Use the installed scientific decoder and directory reader with these Host budgets. */
  bundledScientific?: Omit<ScientificConfig, 'codecDirectory' | 'rasterRuntime' | 'readDirectory'>
  /** Maximum records allowed by the deployment. */
  maxRecords: number
  /** Maximum index bytes allowed by the deployment. */
  maxIndexBytes: number
  /** Maximum record bytes allowed by the deployment. */
  maxRecordBytes: number
  /** Maximum sessions allowed by the deployment. */
  maxSessions: number
  /** Maximum session operations allowed by the deployment. */
  maxSessionOperations: number
  /** Maximum session hash bytes allowed by the deployment. */
  maxSessionHashBytes: number
  /** Maximum source bytes allowed by the deployment. */
  maxSourceBytes: number
  /** Maximum query hash bytes allowed by the deployment. */
  maxQueryHashBytes: number
  /** Execution deadline in milliseconds. */
  timeoutMs: number
}
const presetAccess = Symbol('presetAccess')
type BoundExecution = Execution & { [presetAccess]?: () => boolean }
type AgentIndex = Pick<MetadataIndex, 'discoverScientific' | 'refreshScientific' | 'refreshPreview' | 'refreshValidation' | 'query'>

const filterText = z.string().max(128)
const querySchema = z.object({
  text: filterText.optional(), format: filterText.optional(), crs: filterText.optional(),
  fieldName: filterText.optional(), geometryType: filterText.optional(),
  limit: z.number().int().min(1).max(100).default(50), cursor: z.string().max(512).optional() }).strict()
/** Missing filters match every authorized record; omitted cursor starts a fresh snapshot. */
export type Query = z.input<typeof querySchema>
/** Stable identity returned after indexing a source. */
export interface IndexedIdentity { recordId: string; snapshotId: UUID }
/** Bounded metadata results for the current snapshot. */
export interface MetadataPage {
  items: (Metadata & { recordId: string; indexedAt: string })[]
  nextCursor: string | null
  snapshotId: UUID
  returned: number
  total: number
  featureCursor: 'NOT_IMPLEMENTED'
}
interface RecordEntry { scope: string; recordId: string; metadata: Metadata; bytes: number; indexedAt: string }
interface Budget { operations: number; hashBytes: number }
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
function fail(code: string): never { throw new IndexError(code) }

/** In-memory index owned by one Cordis fiber. Disposal cancels and joins its sole operation. */
export class MetadataIndex extends Service {
  private records = new Map<string, RecordEntry>()
  private budgets = new Map<string, Budget>()
  private revision = randomUUID()
  private secret = randomBytes(32)
  private stopped = new AbortController()
  private pending: Promise<unknown> | null = null
  private indexBytes = 0
  private readonly scientificConfig: Readonly<ScientificConfig> | undefined
  /** @param ctx - Native Cordis context. @param options - Trusted host adapters and explicit budgets. */
  constructor(ctx: Context, private readonly options: Config) {
    super(ctx, 'gisMetadataIndex')
    if (!isAbsolute(options.workspaceRoot) || resolve(options.workspaceRoot) !== options.workspaceRoot || typeof options.authorize !== 'function') fail('CONFIG')
    for (const key of ['maxRecords', 'maxIndexBytes', 'maxRecordBytes', 'maxSessions', 'maxSessionOperations', 'maxSessionHashBytes', 'maxSourceBytes', 'maxQueryHashBytes', 'timeoutMs'] as const) {
      if (!Number.isSafeInteger(options[key]) || options[key] < 1) fail('CONFIG')
    }
    let scientific = options.scientific
    if (scientific && options.bundledScientific) fail('CONFIG')
    if (options.bundledScientific && process.platform === 'linux') {
      const decoder = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-gis-io-convert'))
      const source = decoder.endsWith('/src/index.ts')
      const reader = new WorkspaceDirectoryReader()
      scientific = {
        ...options.bundledScientific,
        codecDirectory: resolve(decoder, source ? '../../../../../lib/codecs/scientific' : '../codecs/scientific'),
        rasterRuntime: resolve(decoder, source ? '../../../raster-runtime/runtime.py' : '../raster_mask_runtime.py'),
        readDirectory: request => reader.read(request),
      }
    }
    if (scientific) {
      if (options.timeoutMs > 60000 || !validScientificConfig(scientific)) fail('CONFIG')
      this.scientificConfig = Object.freeze({ ...scientific })
    }
    if (options.maxRecords > 10000 || options.maxSessions > 1000 || options.maxSourceBytes > 16777216
      || options.maxRecordBytes > options.maxIndexBytes || options.maxQueryHashBytes > options.maxSessionHashBytes) fail('CONFIG')
  }
  /** Bind Host operations to a live preset member, including when several Agents share the mount.
   * @param session - Session owned by the requesting Agent.
   * @param current - Recheck the Agent, initiator and preset lifetime.
   * @returns An operation handle without access to the shared service lifetime.
   */
  forPresetAgent(session: { id: string; header: { cwd?: string } }, current: () => boolean): AgentIndex {
    const bind = (exec: Execution): BoundExecution => {
      const { sessionId, workspaceRoot, signal } = exec
      return { sessionId, workspaceRoot, signal,
        [presetAccess]: () => current() && sessionId === session.id && workspaceRoot === session.header.cwd }
    }
    return {
      discoverScientific: (path, exec) => this.discoverScientific(path, bind(exec)),
      refreshScientific: (path, exec) => this.refreshScientific(path, bind(exec)),
      refreshPreview: (path, exec) => this.refreshPreview(path, bind(exec)),
      refreshValidation: (path, layer, exec) => this.refreshValidation(path, layer, bind(exec)),
      query: (input, exec) => this.query(input, bind(exec)),
    }
  }
  private key(exec: Execution): string {
    if (typeof exec.sessionId !== 'string' || exec.sessionId.length < 1 || exec.sessionId.length > 256
      || !isAbsolute(exec.workspaceRoot) || resolve(exec.workspaceRoot) !== exec.workspaceRoot
      || (exec.workspaceRoot !== this.options.workspaceRoot && !within(this.options.workspaceRoot, exec.workspaceRoot))
      || relative(this.options.workspaceRoot, exec.workspaceRoot).split(sep).some(part => part.startsWith('.'))) fail('PERMISSION_DENIED')
    return digest(JSON.stringify([exec.sessionId, exec.workspaceRoot]))
  }
  private async allowed(exec: BoundExecution, path: string | null): Promise<void> {
    exec.signal.throwIfAborted()
    if (exec[presetAccess]?.() === false) fail('PERMISSION_DENIED')
    let authorized = false
    try { authorized = await this.options.authorize(exec, path) } catch (_authorizationFailure) { fail('PERMISSION_DENIED') }
    exec.signal.throwIfAborted()
    if (!authorized || exec[presetAccess]?.() === false) fail('PERMISSION_DENIED')
  }
  private run<T>(exec: BoundExecution, operation: (scope: string, current: Execution, budget: Budget) => Promise<T>): Promise<T> {
    if (this.stopped.signal.aborted) return Promise.reject(new IndexError('INDEX_UNAVAILABLE'))
    if (exec[presetAccess]?.() === false) return Promise.reject(new IndexError('PERMISSION_DENIED'))
    if (this.pending) return Promise.reject(new IndexError('BUSY'))
    const current = { ...exec, signal: AbortSignal.any([exec.signal, this.stopped.signal, AbortSignal.timeout(this.options.timeoutMs)]) }
    const work = (async () => {
      const scope = this.key(current)
      await this.allowed(current, null)
      let budget = this.budgets.get(scope)
      if (!budget) {
        if (this.budgets.size >= this.options.maxSessions) fail('LIMIT_EXCEEDED')
        budget = { operations: 0, hashBytes: 0 }; this.budgets.set(scope, budget)
      }
      if (++budget.operations > this.options.maxSessionOperations) fail('LIMIT_EXCEEDED')
      return operation(scope, current, budget)
    })().catch((error: unknown) => {
      if (error instanceof SandboxError) throw error
      if (error instanceof IndexError && error.code === 'CONTAINMENT_UNVERIFIED') throw error
      if (current.signal.aborted) throw new IndexError(exec.signal.aborted ? 'CANCELLED' : this.stopped.signal.aborted ? 'INDEX_UNAVAILABLE' : 'TIMEOUT')
      throw error instanceof IndexError ? error : new IndexError('SOURCE_UNAVAILABLE')
    })
    this.pending = work
    void work.finally(() => { this.pending = null }).catch(() => { /* The caller owns the rejection. */ })
    return work
  }
  private async source(exec: Execution, path: string, budget: Budget, queryRemaining = Number.POSITIVE_INFINITY,
    onQueryRead?: (bytes: number) => void): Promise<{ sha256: string; bytes: number }> {
    await this.allowed(exec, path)
    const allowance = Math.min(this.options.maxSourceBytes, this.options.maxSessionHashBytes - budget.hashBytes, queryRemaining)
    if (!Number.isSafeInteger(allowance) || allowance < 1) fail('LIMIT_EXCEEDED')
    return identity(exec.workspaceRoot, path, allowance, exec.signal, (bytes) => {
      budget.hashBytes += bytes
      onQueryRead?.(bytes)
    })
  }
  private remove(id: string): void {
    const entry = this.records.get(id)
    if (entry) { this.indexBytes -= entry.bytes; this.records.delete(id); this.revision = randomUUID() }
  }
  private acquire(path: string, exec: Execution, produce: (current: Execution) => Promise<Projection>): Promise<IndexedIdentity> {
    return this.run(exec, async (scope, current, budget) => {
      safePath(path)
      const id = digest(JSON.stringify([scope, path]))
      const previous = this.records.get(id)?.metadata
      // Refresh invalidates previous facts even when the new producer fails.
      this.remove(id)
      const before = await this.source(current, path, budget)
      const projection = await produce(current)
      const after = await this.source(current, path, budget)
      if (before.sha256 !== after.sha256 || projection.sourceHash !== after.sha256) fail('SOURCE_CHANGED')
      const metadata = combine(previous, projection)
      return this.publish(scope, id, current, metadata)
    })
  }
  private async publish(scope: string, id: string, current: Execution, metadata: Metadata): Promise<IndexedIdentity> {
    await this.allowed(current, null); await this.allowed(current, metadata.path)
    current.signal.throwIfAborted()
    const indexedAt = new Date().toISOString()
    const bytes = Buffer.byteLength(JSON.stringify({ scope, recordId: id, metadata, indexedAt, bytes: 0 })) + 16
    if (bytes > this.options.maxRecordBytes || this.indexBytes + bytes > this.options.maxIndexBytes || this.records.size >= this.options.maxRecords) fail('LIMIT_EXCEEDED')
    this.records.set(id, { scope, recordId: id, metadata, bytes, indexedAt })
    this.indexBytes += bytes; this.revision = randomUUID()
    return { recordId: id, snapshotId: this.revision }
  }
  private scientificSource(scope: string, current: Execution, path: string): Promise<ScientificDiscovery> {
    const config = this.scientificConfig
    if (!config) fail('NOT_IMPLEMENTED')
    return discoverScientificSource(current.workspaceRoot, scope, path, config, this.options.timeoutMs, current.signal,
      async (relative, signal) => { await this.allowed({ ...current, signal }, relative); return true })
  }
  /** Observe source stats for a later approved content read.
   * @param path - Workspace-relative scientific source.
   * @param exec - Authorized native Session.
   * @returns Complete file evidence or sorted Zarr member evidence. */
  discoverScientific(path: string, exec: Execution): Promise<ScientificDiscovery> {
    return this.run(exec, (scope, current) => this.scientificSource(scope, current, path))
  }
  /** Acquire bounded scientific header facts and invalidate older observations on failure.
   * @param path - Workspace-relative NetCDF, HDF5, Zarr or GeoParquet source.
   * @param exec - Authorized native Session.
   * @returns Indexed record and stat evidence for a later approved content read. */
  refreshScientific(path: string, exec: Execution): Promise<IndexedIdentity & { discovery: ScientificDiscovery }> {
    return this.run(exec, async (scope, current) => {
      const config = this.scientificConfig
      if (!config) fail('NOT_IMPLEMENTED')
      safePath(path)
      const id = digest(JSON.stringify([scope, path]))
      this.remove(id)
      const before = await this.scientificSource(scope, current, path)
      const raw = await inspectScientific(config, join(current.workspaceRoot, path), before, this.options.maxRecordBytes, current.signal)
      const after = await this.scientificSource(scope, current, path)
      if (before.version !== after.version) fail('SOURCE_CHANGED')
      const metadata = combine(undefined, projectScientific(raw, after, current.sessionId))
      return { ...await this.publish(scope, id, current, metadata), discovery: after }
    })
  }
  /**
   * Explicit host-only preview acquisition. No caller-provided metadata or source history is accepted.
   * @param path - Safe relative source.
   * @param exec - Native authorized Session.
   * @returns Indexed identity.
   */
  refreshPreview(path: string, exec: Execution): Promise<IndexedIdentity> {
    return this.acquire(path, exec, async (current) => {
      const producer = this.options.preview
      if (!producer) fail('NOT_IMPLEMENTED')
      const raw = await producer.preview(
        { workspaceRoot: current.workspaceRoot, sessionId: current.sessionId }, join(current.workspaceRoot, path), current.signal,
      )
      const result = z.object({ ok: z.literal(true), value: z.unknown() }).safeParse(raw)
      if (!result.success) fail('PRODUCER_UNAVAILABLE')
      const metadata = projectPreview(result.data.value, path, current.sessionId)
      const p = z.object({ path: z.string() }).parse(result.data.value).path
      if (p !== join(current.workspaceRoot, path)) fail('INVALID_PRODUCER_RESULT')
      return metadata
    })
  }
  /**
   * Explicit bounded schema validation through the existing professional owner.
   * @param path - Safe relative GeoPackage.
   * @param layer - Exact layer.
   * @param exec - Native authorized Session.
   * @returns Indexed identity.
   */
  refreshValidation(path: string, layer: string, exec: Execution): Promise<IndexedIdentity> {
    return this.acquire(path, exec, async (current) => {
      const producer = this.options.validator
      const deployment = producer?.deployment
      if (!producer?.service || typeof producer.service.schemaValidate !== 'function' || !deployment
        || !Object.isFrozen(deployment) || deployment.workspaceRoot !== this.options.workspaceRoot) fail('NOT_IMPLEMENTED')
      for (const [value, ceiling] of [[deployment.maxFeatures, 2000], [deployment.maxFields, 128],
        [deployment.maxFileBytes, 16777216]] as const) {
        if (!Number.isSafeInteger(value) || value < 1 || value > ceiling) fail('NOT_IMPLEMENTED')
      }
      if (!/^[A-Za-z][A-Za-z0-9_]{0,62}$/.test(layer)) fail('SCHEMA_INVALID')
      const callId = randomUUID()
      const raw = await producer.service.schemaValidate({ input: path, layer, schema: {} }, { ...current, callId })
      return projectValidation(raw, path, layer, current.sessionId, callId)
    })
  }
  private cursor(value: object): string {
    const body = Buffer.from(JSON.stringify(value)).toString('base64url')
    return `${body}.${createHmac('sha256', this.secret).update(body).digest('base64url')}`
  }
  private decode(cursor: string): { revision: string; scope: string; filter: string; last: string } {
    if (Buffer.byteLength(cursor) > 512) fail('INVALID_CURSOR')
    const parts = cursor.split('.')
    if (parts.length !== 2 || !parts.every(p => /^[A-Za-z0-9_-]+$/.test(p))) fail('INVALID_CURSOR')
    const [body, sig] = parts as [string, string]
    const expected = createHmac('sha256', this.secret).update(body).digest(), actual = Buffer.from(sig, 'base64url')
    if (actual.toString('base64url') !== sig || actual.length !== expected.length || !timingSafeEqual(actual, expected)) fail('INVALID_CURSOR')
    try { return z.object({ revision: z.uuid(), scope: z.string().length(64), filter: z.string().length(64), last: z.string().length(64) }).strict().parse(JSON.parse(Buffer.from(body, 'base64url').toString())) }
    catch (_invalidCursor) { return fail('INVALID_CURSOR') }
  }
  /**
   * Query metadata only. Every page checks live authorization and source freshness within budgets.
   * @param input - Bounded filters and opaque cursor.
   * @param exec - Native Session.
   * @returns A stable sorted page; changed/revoked sources are hidden and old cursors fail.
   */
  query(input: Query, exec: Execution): Promise<MetadataPage> {
    return this.run<MetadataPage>(exec, async (scope, current, budget) => {
      const parsed = querySchema.safeParse(input)
      if (!parsed.success) fail('SCHEMA_INVALID')
      const q = parsed.data, { cursor, ...filters } = q, filter = digest(JSON.stringify(filters))
      const token = cursor === undefined ? null : this.decode(cursor)
      if (token && (token.scope !== scope || token.filter !== filter)) fail('INVALID_CURSOR')
      const scoped = [...this.records.values()].filter(e => e.scope === scope)
      let queryHashBytes = 0
      for (const entry of scoped) {
        try {
          const { metadata } = entry
          if (metadata.discoveryVersion !== undefined) {
            const observed = await this.scientificSource(scope, current, metadata.path)
            if (observed.version !== metadata.discoveryVersion) this.remove(entry.recordId)
          } else {
            const observed = await this.source(current, metadata.path, budget,
              this.options.maxQueryHashBytes - queryHashBytes, (bytes) => { queryHashBytes += bytes })
            if (observed.sha256 !== metadata.sourceHash) this.remove(entry.recordId)
          }
        } catch (error) {
          if (current.signal.aborted || error instanceof IndexError && error.code === 'LIMIT_EXCEEDED') throw error
          this.remove(entry.recordId)
        }
      }
      if (token && token.revision !== this.revision) fail('STALE_CURSOR')
      const records = [...this.records.values()].filter(e => e.scope === scope).filter((e) => {
        const m = e.metadata, contains = (a: string, b: string) => a.toLowerCase().includes(b.toLowerCase())
        return (!q.text || contains([m.path, m.format, ...m.layers.map(l => l.name), ...(m.scientific?.variables.map(v => v.name) ?? [])].join(' '), q.text))
          && (!q.format || m.format === q.format)
          && (!q.crs || contains(m.raster?.crs ?? '', q.crs) || m.layers.some(l => contains(l.crs ?? '', q.crs ?? ''))
            || m.scientific?.variables.some(v => contains(v.crs ?? '', q.crs ?? '')))
          && (!q.fieldName || m.layers.some(l => l.fields?.some(f => f.name === q.fieldName)))
          && (!q.geometryType || m.layers.some(l => l.geometryType === q.geometryType))
      }).sort((a, b) => a.metadata.path < b.metadata.path ? -1
        : a.metadata.path > b.metadata.path ? 1 : a.recordId.localeCompare(b.recordId))
      let offset = 0
      if (token) { offset = records.findIndex(e => e.recordId === token.last) + 1; if (!offset) fail('STALE_CURSOR') }
      const page = records.slice(offset, offset + q.limit)
      await this.allowed(current, null)
      for (const entry of page) await this.allowed(current, entry.metadata.path)
      current.signal.throwIfAborted()
      const last = page.at(-1)
      return { items: page.map(e => ({ recordId: e.recordId, indexedAt: e.indexedAt, ...structuredClone(e.metadata) })),
        nextCursor: offset + page.length < records.length && last
          ? this.cursor({ revision: this.revision, scope, filter, last: last.recordId }) : null,
        snapshotId: this.revision, returned: page.length, total: records.length, featureCursor: 'NOT_IMPLEMENTED' }
    })
  }
  /** Abort and await owned operations, then discard all volatile records and signing material. */
  async close(): Promise<void> {
    this.stopped.abort()
    try { await this.pending } catch (_cancelledOperation) { /* The initiating caller receives its failure. */ }
    this.records.clear(); this.budgets.clear(); this.indexBytes = 0; this.secret.fill(0)
  }
}
declare module '@deepseek-ai/cordis' { interface Context { /** Authorized volatile GIS metadata. */ gisMetadataIndex: MetadataIndex } }
/** Canonical logical Plugin id. */
export const name = 'gis-metadata-index'
/** Native ToolRuntime dependency. */
export const inject = ['tools']
/** Unique query Tool; never claims dataset.inspect ownership. */
export const TOOL_ID = 'gis_metadata_index.query'
/** @param ctx - Native Cordis host. @param config - Trusted adapters plus bounded budgets. */
export function apply(ctx: Context, config: Config): void {
  const service = new MetadataIndex(ctx, config)
  ctx.effect(() => () => service.close())
  ctx.effect(() => ctx.tools.register(defineTool({
    name: TOOL_ID, description: 'Query authorized GIS dataset metadata previously acquired by the host. Returns source-bound summaries and metadata pages; never inspects files for GIS facts or returns feature rows.',
    parameters: { text: { type: 'string', description: 'Optional case-insensitive path, format or layer substring, at most 128 characters.' },
      format: { type: 'string', description: 'Optional exact format, at most 128 characters.' },
      crs: { type: 'string', description: 'Optional CRS substring, at most 128 characters.' },
      fieldName: { type: 'string', description: 'Optional exact reported field name, at most 128 characters.' },
      geometryType: { type: 'string', description: 'Optional exact reported geometry type, at most 128 characters.' },
      limit: { type: 'integer', description: '1–100 metadata records; omitted means 50.' },
      cursor: { type: 'string', description: 'Optional opaque cursor from the prior page, at most 512 bytes. Keep filters and limit unchanged.' } },
    output: { schema: resultSchema, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      if (!exec.agent?.session.header.cwd) fail('PERMISSION_DENIED')
      return service.query(args, { sessionId: exec.agent.session.id, workspaceRoot: exec.agent.session.header.cwd, signal: exec.signal })
    },
  })))
}

// Output is closed at every level; nullable facts retain explicit scope/missing information.
const str = { type: 'string' } as const, num = { type: 'number' } as const, integer = { type: 'integer' } as const
const nullableString = { oneOf: [str, { type: 'null' }] } as const
const numbers = { type: 'array', items: num } as const
const nullableNumbers = { oneOf: [numbers, { type: 'null' }] } as const
function object<const T extends Record<string, ValueSchemaSpec>>(properties: T) {
  const cloned = Object.fromEntries(Object.entries(properties).map(([key, value]) => [key, { ...value }])) as T
  const required = cloned as T & { [K in keyof T]: T[K] & { required: true } }
  for (const key of Object.keys(required)) Object.defineProperty(required[key], 'required', { value: true, enumerable: true, configurable: true })
  return { type: 'object' as const, additionalProperties: false as const, properties: required }
}
const countSchema = object({ value: { oneOf: [integer, { type: 'null' }] }, scope: { type: 'string', enum: ['exact', 'unknown'] } })
const layerSchema = object({ name: str, crs: nullableString, featureCount: countSchema, geometryType: nullableString,
  fields: { oneOf: [{ type: 'array', items: object({ name: str, type: str, nullable: { type: 'boolean' } }) }, { type: 'null' }] } })
const rasterBaseSchema = object({ dimensions: numbers, bandCount: integer, crs: nullableString, resolution: nullableNumbers,
  noData: { oneOf: [num, str, { type: 'null' }] }, range: object({ value: nullableNumbers, scope: { type: 'string', enum: ['sampled', 'unknown'] }, description: str }) })
const rasterSchema = { ...rasterBaseSchema, properties: { ...rasterBaseSchema.properties, verticalDatum: str } }
const coordinateSchema = object({ name: str, units: nullableString, calendar: nullableString,
  extent: { oneOf: [numbers, { type: 'string', const: 'unknown' }] } })
const nullableCoordinate = { oneOf: [coordinateSchema, { type: 'null' }] } as const
const scientificSchema = object({ storage: str, variables: { type: 'array', items: object({
  name: str, dtype: str, crs: nullableString, dimensions: { type: 'array', items: object({ name: nullableString, size: integer }) },
  axes: object({ X: nullableCoordinate, Y: nullableCoordinate, T: nullableCoordinate }),
}) } })
function withScientific<const T extends Record<string, ValueSchemaSpec>>(properties: T) {
  const required = object(properties)
  return { ...required, properties: { ...required.properties, scientific: scientificSchema, discoveryVersion: str } }
}
const factsSchema = {
  path: str, sourceHash: nullableString, format: str, layers: { type: 'array', items: layerSchema },
  extent: object({ value: nullableNumbers, scope: { type: 'string', enum: ['reported', 'unknown'] } }), raster: { oneOf: [rasterSchema, { type: 'null' }] },
  missing: { type: 'array', items: str }, scienceStatus: str,
} satisfies Record<string, ValueSchemaSpec>
const projectionSchema = withScientific({ ...factsSchema,
  producer: object({ plugin: str, version: nullableString, backendVersion: nullableString, method: str,
    acquisition: { type: 'string', const: 'direct-host-service' }, sessionId: str, callId: nullableString, qc: nullableString }),
  validation: { oneOf: [object({ validationStatus: { type: 'string', enum: ['passed', 'failed'] }, fieldFindings: integer,
    geometryFindings: integer, failedRules: integer, kinds: { type: 'array', items: str } }), { type: 'null' }] },
})
const itemSchema = withScientific({ recordId: str, indexedAt: str, ...factsSchema, projections: { type: 'array', items: projectionSchema } })
const resultSchema = object({ items: { type: 'array', items: itemSchema }, nextCursor: nullableString, snapshotId: str, returned: integer, total: integer, featureCursor: { type: 'string', const: 'NOT_IMPLEMENTED' } })
