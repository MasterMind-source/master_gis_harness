/** Read-only GIS bundle selection previews backed by the current DSH profile. */
import { createHash,createHmac,randomBytes } from 'node:crypto'
import { Service, type Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import { readProfileManifest } from '@deepseek-ai/dsh-app-boot'
import { readPluginInventory, type PluginInventoryEntry } from '@deepseek-ai/dsh-host-plugin-inventory'
import type { BundleInfo } from '@deepseek-ai/dsh-plugin-manager'
import type {} from '@deepseek-ai/dsh-session'
import schema from '@deepseek-ai/schemastery'
import {
  ActivationError, configSchema, intentSchema, scopeSchema, type ActivationIntent, type ActivationSnapshot,
  type ActivationState, type Config, type ProfileScope, type Row,
} from './contract.ts'
import { previewSelection } from './planner.ts'

export type {
  ActivationDiagnostic, ActivationIntent, ActivationOperation, ActivationPreview, ActivationSnapshot,
  ActivationState, Config, DiagnosticCode, ProfileScope,
} from './contract.ts'
export { ActivationError } from './contract.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Trusted Host-only activation observations and previews for the current profile. */
    gisPluginActivation: GisPluginActivation
  }
}

function observe(row: Row, bundle: BundleInfo | undefined, inventory: ReadonlyMap<string, PluginInventoryEntry>,
  started: ReadonlySet<string>): ActivationState {
  const state: ActivationState = { id:row.id,binding:row.binding ? {...row.binding} : null,readiness:row.readiness,bundle:null,loader:null }
  if (!row.binding || !bundle) return state
  const matches = bundle.rows.filter(candidate => candidate.rowId === row.binding?.rowId)
  const declared = matches.length === 1 && matches[0]?.moduleName === row.binding.moduleName ? matches[0] : undefined
  state.bundle = {
    availability:bundle.availability,profileDeclared:bundle.installed,selected:bundle.enabled,started:started.has(bundle.name),
    declaredRow:declared ? 'matched' : matches.length > 0 ? 'ambiguous' : 'missing',
    separateRow:bundle.rows.length === 1 && bundle.overrides.length === 0,protected:bundle.readOnlyReason !== undefined,
    error:bundle.error?.code ?? null,version:bundle.version?.slice(0,128) ?? null,
  }
  const live = declared?.entryId === undefined ? undefined : inventory.get(declared.entryId)
  if (live?.moduleName === row.binding.moduleName) state.loader = { enabled:live.enabled,phase:live.fiberPhase }
  return state
}

function normalizedMapping(value: unknown) {
  const parsed = configSchema.safeParse(value)
  if (!parsed.success) throw new ActivationError('INVALID_MAPPING')
  const rows = new Map<string,Row>()
  const bundles = new Set<string>()
  const rowIds = new Set<string>()
  for (const entry of [...parsed.data.entries].sort((a,b) => a.id.localeCompare(b.id,'en'))) {
    const { id,binding } = entry
    if (rows.has(id) || (binding && (bundles.has(binding.bundle) || rowIds.has(binding.rowId))) ||
      entry.optional.some(dep => entry.requires.includes(dep))) throw new ActivationError('INVALID_MAPPING')
    if (binding) {
      bundles.add(binding.bundle)
      rowIds.add(binding.rowId)
    }
    rows.set(id,{ ...entry,requires:[...entry.requires].sort(),optional:[...entry.optional].sort() })
  }
  return { rows,revision:parsed.data.revision }
}

/** Projects native bundle and Loader facts and plans approved single-row bundle selections. */
export default class GisPluginActivation extends Service {
  static inject = ['profileContext','loader','pluginManager','sessions']
  static Config: schema<Config> = schema.object({
    schemaVersion:schema.const(1).required(), revision:schema.string().required(),
    entries:schema.array(schema.object({
      id:schema.string().required(),
      binding:schema.union([schema.object({
        bundle:schema.string().required(),rowId:schema.string().required(),moduleName:schema.string().required(),
      }),schema.const(null)]),
      requires:schema.array(schema.string()).required(),optional:schema.array(schema.string()).required(),
      readiness:schema.union(['not-required','ready','unavailable','unknown']).required(),
    })).required(),
  })
  private readonly mapping: ReturnType<typeof normalizedMapping>
  private readonly key = randomBytes(32)
  private readonly mappingSha256: string
  private readonly lifetime = new AbortController()

  /** @param ctx - trusted DSH profile context. @param config - operator-managed logical mapping. */
  constructor(ctx: Context, config: Config) {
    super(ctx,'gisPluginActivation')
    this.mapping = normalizedMapping(config)
    this.mappingSha256 = createHash('sha256').update(JSON.stringify({
      schemaVersion:1,revision:this.mapping.revision,entries:[...this.mapping.rows.values()],
    })).digest('hex')
    ctx.effect(() => () => this.lifetime.abort(),'cancel GIS activation preview reads on disposal')
  }

  private check(signal?: AbortSignal) {
    if (this.lifetime.signal.aborted || signal?.aborted) throw new ActivationError('CANCELLED')
  }

  private selection(): readonly string[] {
    const manifest = readProfileManifest(this.ctx.profileContext.name,this.ctx.profileContext.dir)
    const selected = manifest.dsh?.profile?.bundles ?? []
    if (!Array.isArray(selected) || selected.length > 512 || !selected.every(value => typeof value === 'string' && value.length <= 512)) {
      throw new ActivationError('HOST_UNAVAILABLE')
    }
    return selected
  }

  /** @param scope - the calling Host's current profile. @param signal - optional cancellation signal.
   * @returns Observed saved bundle selection, optional Loader state and a fresh snapshot ID. */
  async readActivationStatus(scope: ProfileScope, signal?: AbortSignal): Promise<ActivationSnapshot> {
    this.check(signal)
    const parsed = scopeSchema.safeParse(scope)
    if (!parsed.success || parsed.data.id !== this.ctx.profileContext.name) throw new ActivationError('UNSUPPORTED_SCOPE')
    try {
      const selected = this.selection()
      const [bundles,inventory] = await Promise.all([this.ctx.pluginManager.listBundles(),readPluginInventory(this.ctx)])
      this.check(signal)
      if (JSON.stringify(selected) !== JSON.stringify(this.selection())) throw new ActivationError('STALE_SNAPSHOT')
      if (bundles.length > 2048 || inventory.entries.length > 8192) throw new ActivationError('HOST_UNAVAILABLE')
      const byBundle = new Map(bundles.map(bundle => [bundle.name,bundle]))
      const byEntry = new Map(inventory.entries.map(entry => [entry.entryId as string,entry]))
      const started = new Set(this.ctx.profileContext.startedBundles)
      const entries = [...this.mapping.rows.values()].map(row => {
        const bundle = row.binding ? byBundle.get(row.binding.bundle) : undefined
        if (bundle && bundle.enabled !== selected.includes(bundle.name)) throw new ActivationError('STALE_SNAPSHOT')
        return observe(row,bundle,byEntry,started)
      })
      const facts = {
        schemaVersion:1, scope:parsed.data, mappingRevision:this.mapping.revision,mappingSha256:this.mappingSha256,entries,
        nativeHmrObserved:this.ctx.get('hmr') !== undefined,liveSessionCount:this.ctx.sessions.list().length,
        impact:'all-sessions-using-profile',
      } as const
      const snapshotId = createHmac('sha256',this.key).update(JSON.stringify([facts,selected])).digest('hex')
      return { ...facts,snapshotId }
    } catch (error) {
      this.check(signal)
      if (error instanceof ActivationError) throw error
      throw new ActivationError('HOST_UNAVAILABLE')
    }
  }

  /** @param intent - logical selects and deselects tied to a current snapshot. @param signal - optional cancellation signal.
   * @returns Read-only plan with required closure, blockers and profile-wide impact. */
  async previewActivation(intent: ActivationIntent, signal?: AbortSignal) {
    this.check(signal)
    const parsed = intentSchema.safeParse(intent)
    if (!parsed.success) throw new ActivationError('INVALID_INTENT')
    const snapshot = await this.readActivationStatus(parsed.data.scope,signal)
    if (snapshot.snapshotId !== parsed.data.expectedSnapshot) throw new ActivationError('STALE_SNAPSHOT')
    return previewSelection(this.mapping.rows,snapshot,parsed.data)
  }
}
