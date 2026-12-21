/** Classify exact capability requests from the full catalog and live profile admission. */
import { FiberState, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { RuntimeAggregate } from '@deepseek-ai/dsh-gis-plugin-catalog'
import { gisCatalogEntries, type GisCatalogEntry } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import type { ResolvedToolSet } from '@deepseek-ai/dsh-tools'
import { readLibraryIndex } from './library-index.ts'

/** A current capability that can be used directly or activated in the current profile. */
export type AvailableCapability = {
  canonicalId: string
  source: 'core' | 'lib' | 'approved-extension'
  packId: string | null
  requiredTools: string[]
  requiredAssets: string[]
  requiresSeparateAuthorization: boolean
  extension?: { snapshotId: string; manifestSha256: string }
}

type Decision =
  | { status: 'available'; mode: 'active'; target: AvailableCapability }
  | { status: 'available'; mode: 'activation'; target: AvailableCapability & { source: 'lib'; packId: string } }
  | { status: 'forbidden'; reason: 'policy' | 'separate-authorization'; canonicalId: string }
  | { status: 'unknown'; reason: 'index-incomplete' | 'backend-unready' | 'ambiguous' }
  | { status: 'missing' }

/** Read-only assessment of one exact request in the current Agent scope. */
export type CapabilityGap = Decision & { capability: string }

type ApprovedExtension = {
  extension_id: string
  kind: 'operator' | 'codec'
  contract: { kind?: unknown }
  capability_tags: readonly string[]
  snapshot_id: string
  manifest_sha256: string
}

type BridgeConfig = {
  profile: string
  enabledPacks?: readonly string[]
  deferredTools?: readonly string[]
  thematicActivation?: {
    isRevoked?: (agent: Agent, entry: GisCatalogEntry) => boolean
    hasSeparateAuthorization?: (agent: Agent, entry: GisCatalogEntry) => boolean
  }
}

type ActivationRow = { id: string; requires: readonly string[]; readiness: string }
type GapView = {
  ctx: Context
  agent: Agent
  presetId: string
  sources: RuntimeAggregate['sources']
  toolSet: ResolvedToolSet
  routeAllowed: (name: string) => boolean
  libraryIndexPath: string | URL
  signal: AbortSignal
}

const catalog = new Map(gisCatalogEntries.map(row => [row.id, row]))
const authoringId = 'gis-agent-plugin-creation'
const authoringTool = 'gis_author_trial'
const geoaiPack = 'gis-pack-geoai-dev'
const geoaiEntries = gisCatalogEntries.filter(row => row.source === 'lib' && row.id.startsWith('gis-geoai-')
  && row.requiresSeparateAuthorization)
const activationTool = 'gis_set_active_tools'

function activeConfig(ctx: Context, id: string): unknown {
  const rows = [...ctx.get('loader')?.entries() ?? []].filter(entry => entry.options.id === id)
  const fiber = rows.length === 1 ? rows[0]?.fiber : undefined
  return fiber?.state === FiberState.ACTIVE ? fiber.effectiveConfig : undefined
}

async function approvedExtensions(ctx: Context, signal: AbortSignal): Promise<readonly ApprovedExtension[] | null> {
  const service = ctx.get('gisPluginActivation') as {
    listApprovedExtensions(filter: object, signal: AbortSignal): Promise<readonly ApprovedExtension[]>
  } | undefined
  if (!service) return null
  try {
    return await service.listApprovedExtensions({}, signal)
  } catch (error) {
    signal.throwIfAborted()
    ctx.logger.warn('Could not read the approved GIS extension inventory.', error)
    return null
  }
}

function forbidden(canonicalId: string, reason: 'policy' | 'separate-authorization' = 'policy'): Decision {
  return { status: 'forbidden', reason, canonicalId }
}

const incomplete = { status: 'unknown', reason: 'index-incomplete' } as const
const unready = { status: 'unknown', reason: 'backend-unready' } as const

/**
 * Assess requests in order using all declarations, the current admission and the signed extension store.
 * @param view - Trusted profile and step observations. Re-read live admission after this asynchronous lookup before dispatch.
 * @param requests - Exact canonical IDs, tool names, library pack or asset IDs, or signed extension tags.
 * @returns One advisory result per request. Only complete, ready sources may report absence.
 */
export async function classifyCapabilityGaps(view: GapView, requests: readonly string[]): Promise<CapabilityGap[]> {
  const { ctx, agent, presetId, sources, toolSet, routeAllowed, signal } = view
  const [index, approved] = await Promise.allSettled([
    readLibraryIndex(view.libraryIndexPath, signal), approvedExtensions(ctx, signal),
  ])
  signal.throwIfAborted()
  if (index.status === 'rejected') throw index.reason
  if (approved.status === 'rejected') throw approved.reason
  const library = index.value
  const extensions = approved.value
  const bridgeConfig = activeConfig(ctx, 'gis-context-bridge') as BridgeConfig | undefined
  const bridge = bridgeConfig?.profile === presetId ? bridgeConfig : undefined
  const activationConfig = activeConfig(ctx, 'gis-plugin-activation') as { entries: ActivationRow[] } | undefined
  const mapping = new Map(activationConfig?.entries.map(row => [row.id, row]))
  const deferred = new Set(bridge?.deferredTools)
  const enabledPacks = new Set(bridge?.enabledPacks)
  const admitted = (name: string) => routeAllowed(name) && !!ctx.tools.executable(name, agent, toolSet)
  const backendReady = sources.doctor.value?.ready
  const installations = new Map(sources.installation.value?.map(row => [row.id, row]))
  const observedCatalog = new Map(sources.catalog.value?.map(row => [row.id, row]))
  const catalogComplete = sources.catalog.freshness === 'fresh' && observedCatalog.size === catalog.size
    && gisCatalogEntries.every((entry) => {
      const row = observedCatalog.get(entry.id)
      return row?.tools.length === entry.tools.length && entry.tools.every(name => row.tools.includes(name))
    })

  function hasSeparateGrant(entry: GisCatalogEntry) {
    if (entry.id === authoringId) {
      const authorizedProfile = presetId === 'gis-dev-authoring' || bridge?.enabledPacks?.includes('gis-pack-geoai-dev')
      return authorizedProfile && admitted(authoringTool) && !!ctx.get('gisAgentPluginCreation')
    }
    return bridge?.thematicActivation?.hasSeparateAuthorization?.(agent, entry) === true
  }

  function policy(entry: GisCatalogEntry, tools: readonly string[]) {
    if (entry.requiresSeparateAuthorization && !hasSeparateGrant(entry)) return forbidden(entry.id, 'separate-authorization')
    if (bridge?.thematicActivation?.isRevoked?.(agent, entry) || tools.some(name =>
      !routeAllowed(name) || (ctx.tools.get(name) && !ctx.tools.get(name, agent)))) return forbidden(entry.id)
  }

  function activationBlock(entry: GisCatalogEntry, tools: readonly string[], ancestors = new Set<string>()): Decision | undefined {
    const denied = policy(entry, tools)
    if (denied) return denied
    const row = mapping.get(entry.id)
    if (!row || ancestors.has(entry.id)) return incomplete
    if (row.readiness === 'unavailable' || (entry.source === 'core' && installations.get(entry.id)?.loader !== 'active'
      && (!entry.tools.length || !entry.tools.every(admitted)))) return unready
    const next = new Set([...ancestors, entry.id])
    for (const id of row.requires) {
      const dependency = catalog.get(id)
      const blocked = dependency ? activationBlock(dependency, dependency.tools, next) : incomplete
      if (blocked) return blocked
    }
  }

  function catalogDecision(entry: GisCatalogEntry, tools: readonly string[]): Decision {
    const denied = policy(entry, tools)
    if (denied) return denied
    if (entry.source === 'cloud') return forbidden(entry.id)
    const installation = installations.get(entry.id)
    if (installation?.loader === 'disabled') return forbidden(entry.id)
    if (entry.source === 'lib' && !library) return incomplete
    const projected = library?.domains.get(entry.id)
    const target: AvailableCapability = {
      canonicalId: entry.id, source: entry.source, packId: projected?.packId ?? null,
      requiredTools: [...tools], requiredAssets: [], requiresSeparateAuthorization: entry.requiresSeparateAuthorization === true,
    }
    if (tools.length ? tools.every(admitted) : installation?.loader === 'active') {
      if (entry.source === 'lib' && mapping.has(entry.id)) {
        const blocked = activationBlock(entry, tools)
        if (blocked) return blocked
      }
      return backendReady === false ? unready : { status: 'available', mode: 'active', target }
    }
    if (entry.source === 'core') {
      if (installation?.loader === 'unconfigured' || tools.some(name =>
        ctx.tools.get(name) && !ctx.tools.get(name, agent))) return forbidden(entry.id)
      return unready
    }
    if (!bridge) return incomplete
    if (tools.some(name => !deferred.has(name))) return forbidden(entry.id)
    if (!projected || !tools.length) return incomplete
    if (!enabledPacks.has(projected.packId)) return forbidden(entry.id)
    if (!routeAllowed(activationTool)) return forbidden(entry.id)
    const blocked = activationBlock(entry, tools)
    if (blocked) return blocked
    if (backendReady !== true || !admitted(activationTool)) return unready
    return { status: 'available', mode: 'activation', target: { ...target, source: 'lib', packId: projected.packId } }
  }

  function extensionDecision(row: ApprovedExtension): Decision {
    const processing = row.contract.kind === 'qgis_script' || row.contract.kind === 'qgis_model'
    const name = row.kind === 'codec' ? 'gis_format_decode'
      : processing ? 'gis_ext_qgis_processing.run' : 'gis_extension_run_operator'
    const owner = gisCatalogEntries.find(entry => entry.tools.includes(name))
    if (!owner) return incomplete
    if (policy(owner, [name]) || installations.get(owner.id)?.loader === 'disabled') return forbidden(row.extension_id)
    if (!admitted(name) || backendReady === false) return unready
    return { status: 'available', mode: 'active', target: {
      canonicalId: row.extension_id, source: 'approved-extension', packId: null,
      requiredTools: [name], requiredAssets: [], requiresSeparateAuthorization: false,
      extension: { snapshotId: row.snapshot_id, manifestSha256: row.manifest_sha256 },
    } }
  }

  function classify(request: string): Decision {
    const exact = catalog.get(request === 'agent-plugin-creation' || request === authoringTool ? authoringId : request)
    if (exact) return catalogDecision(exact, exact.id === authoringId ? [authoringTool] : exact.tools)
    const toolOwner = gisCatalogEntries.find(row => row.tools.includes(request))
    if (toolOwner) return catalogDecision(toolOwner, [request])
    const approved = extensions?.filter(row => row.extension_id === request || row.capability_tags.includes(request)) ?? []
    if (approved.length === 1 && approved[0]) return extensionDecision(approved[0])
    if (approved.length > 1) return { status: 'unknown', reason: 'ambiguous' }
    const pack = [...library?.domains.values() ?? []].filter(row => row.packId === request)
    if (request === geoaiPack) {
      if (geoaiEntries.some(entry => !hasSeparateGrant(entry))) return forbidden(request, 'separate-authorization')
      if (!library || geoaiEntries.some(entry => !pack.some(row => row.id === entry.id))) return incomplete
    }
    if (pack.length) {
      const decisions = pack.map((row) => {
        const entry = catalog.get(row.id)
        return entry ? catalogDecision(entry, entry.tools) : forbidden(row.id)
      })
      const denied = decisions.find(decision => decision.status === 'forbidden')
      if (denied) return forbidden(request, denied.reason)
      const uncertain = decisions.find(decision => decision.status === 'unknown')
      if (uncertain) return uncertain
      const target = { canonicalId: request, source: 'lib' as const, packId: request, requiredTools: pack.flatMap(row => row.tools),
        requiredAssets: [], requiresSeparateAuthorization: pack.some(row => row.requiresSeparateAuthorization) }
      return decisions.some(row => row.status === 'available' && row.mode === 'activation')
        ? { status: 'available', mode: 'activation', target }
        : { status: 'available', mode: 'active', target }
    }
    const asset = library?.assets.get(request) ?? [...library?.assets.values() ?? []]
      .find(row => row.files.some(file => file.path === request))
    if (asset) return extensions === null ? incomplete : forbidden(asset.id)
    if (admitted(request)) return backendReady === false ? unready : {
      status: 'available', mode: 'active', target: { canonicalId: request, source: 'core', packId: null,
        requiredTools: [request], requiredAssets: [], requiresSeparateAuthorization: false },
    }
    if (!routeAllowed(request) || ctx.tools.get(request) && !ctx.tools.get(request, agent)) return forbidden(request)
    if (ctx.tools.get(request, agent) || backendReady !== true) return unready
    if (!catalogComplete || !library || !bridge || !activationConfig || extensions === null
      || ![...toolSet.view(agent).keys()].some(admitted) || installations.size !== catalog.size
      || sources.tools.freshness !== 'fresh'
      || sources.installation.freshness !== 'fresh' || sources.mcp.freshness !== 'fresh') return incomplete
    return { status: 'missing' }
  }

  return requests.map(capability => ({ capability, ...classify(capability) }))
}
