/** Read-only GIS catalog projected from packaged design facts and native Host state. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-app-boot'
import { readPluginInventory, type AgentPresetPluginRow, type PluginInventoryEntry, type PluginInventorySnapshot } from '@deepseek-ai/dsh-host-plugin-inventory'
import type { ResolvedToolSet } from '@deepseek-ai/dsh-tools'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { z } from 'zod'
import generated, { extensionModules } from './catalog.generated.ts'
import { aggregateSources, type RuntimeAggregate, type RuntimeSources } from './runtime.ts'

export type { CapabilitySourceMetadata, LiveSource, RuntimeAggregate, RuntimeSources } from './runtime.ts'

const idSchema = z.string().max(96).regex(/^gis-[a-z0-9]+(?:-[a-z0-9]+)*$/)
const classSchema = z.enum(['I', 'II', 'III'])
const designStatus = z.enum(['DESIGNED', 'REVIEWED', 'RESERVED'])
const loaderStatus = z.enum(['active', 'enabled', 'disabled', 'unconfigured', 'unknown'])
const sha256 = z.string().regex(/^[a-f0-9]{64}$/)
const rowSchema = z.object({
  id: idSchema, name: z.string().min(1).max(160), category: z.string().min(1).max(160), primaryClass: classSchema,
  professionalSubclass: z.enum(['III-A', 'III-B']).nullable(), designStatus,
  source: z.enum(['core', 'lib', 'cloud']),
  requiresSeparateAuthorization: z.literal(true).optional(), requiresIsolatedMount: z.literal(true).optional(),
  packageName: z.string().max(120).regex(/^@deepseek-ai\/dsh-gis-[a-z0-9-]+$/).nullable(),
  tools: z.array(z.string().min(1).max(128).regex(/^[a-z][A-Za-z0-9_.-]*$/)).max(32),
}).strict().refine(row => (row.primaryClass === 'III') === (row.professionalSubclass !== null)
  && (row.packageName !== null || row.tools.length === 0))
const catalogSchema = z.object({
  schema: z.literal(1), registryGeneration: z.number().int().positive(), registrySha256: sha256,
  toolSource: z.literal('static'), packageBaseline: sha256, registrationSha256: z.array(sha256).min(1).max(16),
  entries: z.array(rowSchema).min(1).max(512),
}).strict()
const modulesById: Readonly<Record<string, { specifier: string }>> = extensionModules
const moduleNames = new Map(Object.entries(modulesById).map(([id, entry]) => [id, entry.specifier]))
const extensionSpecifiers = new Set(moduleNames.values())
const querySchema = z.object({
  text: z.string().trim().min(1).max(128).optional(), primaryClass: classSchema.optional(),
  category: z.string().min(1).max(160).optional(), designStatus: designStatus.optional(),
  loader: loaderStatus.optional(), limit: z.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(512).optional(),
}).strict()
const cursorSchema = z.object({ snapshotId: sha256, queryId: sha256, offset: z.number().int().min(1).max(512) }).strict()

type Row = z.infer<typeof rowSchema>
type LoaderState = z.infer<typeof loaderStatus>
type Source = Omit<z.infer<typeof catalogSchema>, 'entries'>
type Visibility = 'visible' | 'hidden' | 'unknown'
type PackageResolution = 'resolvable' | 'unresolved' | 'unknown'
type InventoryRow = Pick<PluginInventoryEntry | AgentPresetPluginRow, 'moduleName' | 'enabled' | 'fiberPhase'>

/** Optional filters use exact class, category or status and substring matching for text. */
export type CatalogQuery = z.input<typeof querySchema>

/** A native caller supplies its actual DSH scope and, when available, step tool admission. */
export interface CatalogView {
  scope?: object
  toolSet?: ResolvedToolSet
  /** A trusted profile composition to include in the aggregate installation source. */
  presetId?: string
  signal?: AbortSignal
}

/** Design facts and separately observed Host state for one canonical GIS ID. */
export interface CatalogEntry extends Omit<Row, 'tools'> {
  tools: { name: string; visibility: Visibility }[]
  runtime: { packageResolution: PackageResolution; loader: LoaderState }
}

/** Bounded query result with independent catalog and runtime source status. */
export interface CatalogPage {
  items: CatalogEntry[]
  nextCursor: string | null
  snapshotId: string
  generatedAt: string
  source: Source
  sourceStatus: { catalog: 'fresh'; runtime: 'fresh' | 'unknown' }
}

type Code = 'INVALID_QUERY' | 'INVALID_ID' | 'SCHEMA_INVALID' | 'OWNER_CONFLICT' | 'STALE_CURSOR' | 'NOT_FOUND' | 'CANCELLED'

/** A catalog validation, cancellation or lookup error safe for a Host consumer to interpret. */
export class CatalogError extends Error {
  /** @param code - Stable catalog failure code. */
  constructor(readonly code: Code) {
    super(code)
    this.name = 'CatalogError'
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host-only GIS catalog lookups. */
    gisPluginCatalog: GisPluginCatalog
  }
}

function sha(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function validatedCatalog() {
  const parsed = catalogSchema.safeParse(generated)
  if (!parsed.success) throw new CatalogError('SCHEMA_INVALID')
  const ids = new Set<string>()
  const modules = new Set<string>()
  const owners = new Set<string>()
  for (const row of parsed.data.entries) {
    const module = moduleNames.get(row.id) ?? row.packageName
    if (ids.has(row.id) || (module && modules.has(module))) throw new CatalogError('SCHEMA_INVALID')
    ids.add(row.id)
    if (module) modules.add(module)
    for (const tool of row.tools) {
      if (owners.has(tool)) throw new CatalogError('OWNER_CONFLICT')
      owners.add(tool)
    }
  }
  return parsed.data
}

function packageEntries(entries: readonly InventoryRow[], name: string, id: string) {
  const module = moduleNames.get(id)
  if (module) return entries.filter(entry => entry.moduleName === module)
  return entries.filter(entry => entry.moduleName === name
    || (entry.moduleName.startsWith(name + '/') && !extensionSpecifiers.has(entry.moduleName)))
}

function observedLoader(entries: readonly InventoryRow[]): LoaderState {
  if (!entries.length) return 'unconfigured'
  if (entries.some(entry => entry.enabled === true && entry.fiberPhase === 'active')) return 'active'
  if (entries.some(entry => entry.enabled === true)) return 'enabled'
  return entries.some(entry => entry.enabled === 'conditional') ? 'unknown' : 'disabled'
}

/** Native Host-only catalog provider. Every query observes current registrations and package resolution. */
export default class GisPluginCatalog extends Service {
  static inject = ['loader']
  private readonly catalog = validatedCatalog()
  private readonly signingKey = randomBytes(32)
  private readonly ended = new AbortController()

  /** @param ctx - The Loader-owned Host context that holds package and tool services. */
  constructor(ctx: Context) {
    super(ctx, 'gisPluginCatalog')
    ctx.effect(() => () => { this.ended.abort() }, 'cancel GIS catalog reads on disposal')
  }

  private check(view: CatalogView): void {
    if (this.ended.signal.aborted || view.signal?.aborted) throw new CatalogError('CANCELLED')
  }

  private async inventory(view: CatalogView): Promise<PluginInventorySnapshot | null> {
    this.check(view)
    let snapshot: PluginInventorySnapshot | null = null
    try {
      snapshot = await readPluginInventory(this.ctx)
    } catch {
      // The packaged catalog remains queryable when the Host inventory is unavailable.
    }
    this.check(view)
    return snapshot
  }

  private entry(row: Row, inventory: readonly InventoryRow[] | null, view: CatalogView): CatalogEntry {
    const loader = row.packageName && inventory ? observedLoader(packageEntries(inventory, row.packageName, row.id)) : 'unknown'
    const manager = this.ctx.get('pluginPackages')
    let packageResolution: PackageResolution = 'unknown'
    if (row.packageName && manager && this.ctx.baseUrl) {
      try {
        packageResolution = manager.packageOf(row.packageName, this.ctx.baseUrl) ? 'resolvable' : 'unresolved'
      } catch {
        // A resolution failure cannot establish the package's presence or absence.
      }
    }
    const toolService = this.ctx.get('tools')
    const tools = row.tools.map((name) => {
      let visibility: Visibility = 'unknown'
      if (toolService) {
        const binding = toolService.get(name, view.scope, view.toolSet)
        if (!binding) visibility = 'hidden'
        else if (loader === 'active' && binding === toolService.get(name)) visibility = 'visible'
      }
      return { name, visibility }
    })
    return { ...row, tools, runtime: { packageResolution, loader } }
  }

  private sign(body: string): string {
    return createHmac('sha256', this.signingKey).update(body).digest('base64url')
  }

  private offset(cursor: string | undefined, snapshotId: string, queryId: string, count: number): number {
    if (!cursor) return 0
    const [body, signature, extra] = cursor.split('.')
    if (!body || !signature || extra !== undefined || signature !== this.sign(body)) throw new CatalogError('STALE_CURSOR')
    try {
      const value = cursorSchema.parse(JSON.parse(Buffer.from(body, 'base64url').toString('utf8')))
      if (value.snapshotId === snapshotId && value.queryId === queryId && value.offset < count) return value.offset
    } catch {
      // Invalid or stale cursors have the same recovery path: query page one again.
    }
    throw new CatalogError('STALE_CURSOR')
  }

  /**
   * Filter catalog entries against the current host inventory.
   * @param query - Bounded filters, page size and optional cursor from this provider.
   * @param view - Native scope, tool admission and cancellation for this read.
   * @returns One stable page of matching designs and live Host observations.
   */
  async listCatalog(query: CatalogQuery = {}, view: CatalogView = {}): Promise<CatalogPage> {
    const parsed = querySchema.safeParse(query)
    if (!parsed.success) throw new CatalogError('INVALID_QUERY')
    const { cursor, text, primaryClass, category, designStatus, loader, limit } = parsed.data
    const needle = text?.toLowerCase()
    const { entries, ...source } = this.catalog
    const inventory = (await this.inventory(view))?.entries ?? null
    const eligible = entries.filter(row => (!primaryClass || row.primaryClass === primaryClass)
      && (!category || row.category === category) && (!designStatus || row.designStatus === designStatus)
      && (!needle || [row.id, row.name, row.category, ...row.tools].some(value => value.toLowerCase().includes(needle))))
    const matches = eligible.map(row => this.entry(row, inventory, view))
      .filter(row => !loader || row.runtime.loader === loader)
    const sourceStatus = { catalog: 'fresh', runtime: inventory ? 'fresh' : 'unknown' } as const
    const snapshotId = sha([source, sourceStatus, matches])
    const queryId = sha([needle, primaryClass, category, designStatus, loader, limit])
    const offset = this.offset(cursor, snapshotId, queryId, matches.length)
    const end = offset + limit
    const body = Buffer.from(JSON.stringify({ snapshotId, queryId, offset: end })).toString('base64url')
    return { items: matches.slice(offset, end), nextCursor: end < matches.length ? body + '.' + this.sign(body) : null,
      snapshotId, generatedAt: new Date().toISOString(),
      source: { ...source, registrationSha256: [...source.registrationSha256] }, sourceStatus }
  }

  /**
   * Resolve one canonical ID against the current host inventory.
   * @param id - Canonical GIS plugin ID.
   * @param view - Native scope, tool admission and cancellation for this read.
   * @returns The design and current native observations for that ID.
   */
  async getCatalogEntry(id: string, view: CatalogView = {}): Promise<CatalogEntry> {
    if (!idSchema.safeParse(id).success) throw new CatalogError('INVALID_ID')
    const row = this.catalog.entries.find(entry => entry.id === id)
    if (!row) throw new CatalogError('NOT_FOUND')
    return this.entry(row, (await this.inventory(view))?.entries ?? null, view)
  }
  /**
   * Read all packaged designs with independent live source observations.
   * @param view - Agent scope, active preset and tool set.
   * @param inputs - Runtime observations for the selected scope.
   * @returns Combined catalog, installation and admission status.
   */
  async runtimeAggregate(view: CatalogView, inputs: RuntimeSources): Promise<RuntimeAggregate> {
    const snapshot = await this.inventory(view)
    const preset = snapshot?.agentPresets?.find(group => group.id === view.presetId)
    const inventory = snapshot ? [...snapshot.entries, ...(preset?.rows ?? [])] : null
    const observedAt = Date.now()
    const admitted = view.toolSet ? [...view.toolSet.view(view.scope).keys()] : []
    return {
      catalogVersion: sha(this.catalog),
      sources: aggregateSources(this.catalog.entries.map(row => this.entry(row, inventory, view)),
        inventory !== null, admitted, inputs, observedAt, observedAt),
    }
  }

}
