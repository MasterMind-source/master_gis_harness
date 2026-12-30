/** Safe Session inventory projections over the owning GIS and workspace services. */
import { createHash, randomUUID } from 'node:crypto'
import { FiberState, type Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-gis-agent-plugin-creation'
import type {} from '@deepseek-ai/dsh-gis-asset-registry'
import type {} from '@deepseek-ai/dsh-gis-context-bridge'
import type {} from '@deepseek-ai/dsh-gis-geoai-lab'
import { gisCatalogEntries, gisCatalogSourceSummary } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import type {} from '@deepseek-ai/dsh-gis-plugin-catalog'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-mcp-client'
import type { WorkspaceSkillDiagnostics, WorkspaceSkillPolicy } from '@deepseek-ai/dsh-skill-filesystem'
import type {} from '@deepseek-ai/dsh-tools'
import type { Session } from '@deepseek-ai/dsh-session'
import { doctorTools, packPlugins, packs as launcherPacks, presets } from './catalog.generated.ts'
import type {
  AssetRow, ConnectorContent, ContentId, ContentItem, ContentStates, DoctorCapability, DoctorTier, ExtensionRow,
  GisContentInspection, GisContentInventory, GrantContent, LibSelection, PackContent, SkillContent, SkillRescanResult,
} from './types.ts'

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u
const mcpId = /^mcp:[a-zA-Z0-9_-]{1,32}$/u
const sha256 = /^[a-f0-9]{64}$/u
const version = /^[a-zA-Z0-9][a-zA-Z0-9.+_-]{0,127}$/u
const timestamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u
const entries = new Map(gisCatalogEntries.map(row => [row.id, row]))
const packOwners = new Map(Object.entries(packPlugins).flatMap(([pack, plugins]) => plugins.map(plugin => [plugin, pack] as const)))
const libTools = new Set(gisCatalogEntries.filter(row => row.source === 'lib').flatMap(row => row.tools))
const tiers = [
  'core_vector_table', 'qgis_cartography', 'geoai_cpu', 'geoai_gpu', 'oci_sandbox', 'dev_authoring',
] as const satisfies readonly DoctorCapability[]

type Domain = ContentItem['domain']
type Access = { session: Session; agent: Agent | undefined; signal: AbortSignal; check: () => void }

function object(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>> : undefined
}

function safe(value: unknown, pattern: RegExp): string | null {
  return typeof value === 'string' && pattern.test(value) ? value : null
}

function names(value: unknown, accepts: (value: string) => boolean): string[] {
  return Array.isArray(value) ? [...new Set(value.filter((name): name is string =>
    typeof name === 'string' && accepts(name)))].sort() : []
}

function contentId(value: string): ContentId { return value as ContentId }

function states(installed: boolean, ready: boolean, enabled: boolean, mounted: boolean, revoked = false): ContentStates {
  return { installed, ready, enabled, mounted, revoked }
}

function activeConfig(ctx: Context, rowId: string) {
  const rows = [...ctx.get('loader')?.entries() ?? []].filter(row => row.options.id === rowId)
  const fiber = rows.length === 1 ? rows[0]?.fiber : undefined
  return fiber?.state === FiberState.ACTIVE ? object(fiber.effectiveConfig) : undefined
}

/** Check that an RPC selector contains only canonical Lib tool names.
 * @param value - Complete desired selection from the wire.
 * @returns Whether the request is bounded and contains only catalog Lib tools.
 */
export function isLibSelection(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length <= libTools.size
    && value.every(name => typeof name === 'string' && libTools.has(name))
    && new Set(value).size === value.length
}

/** Dispatch an existing GIS tool in the exact Agent scope through normal tool admission.
 * @param ctx - Host services.
 * @param agent - Live Agent owning the requested operation.
 * @param signal - Cancellation from the invocation and any maintenance task.
 * @param check - Revalidation before tool dispatch.
 * @param name - Existing GIS owner tool.
 * @param args - Validated tool arguments.
 * @returns The canonical success value, or undefined when the tool cannot run.
 */
export async function dispatchGisTool(ctx: Context, agent: Agent, signal: AbortSignal, check: () => void,
  name: 'gis_discover_capabilities' | 'gis_set_active_tools', args: object): Promise<unknown> {
  const tools = ctx.get('tools')
  const modelSelection = agent.model.current()
  if (!tools || !modelSelection || !tools.executable(name, agent)) return undefined
  const toolSet = await tools.resolve({ agent, modelSelection, signal })
  try {
    check()
    const { results } = await tools.execute({ agent, signal, toolSet, calls: [
      { type: 'tool-call', id: ToolCallId(randomUUID()), name, arguments: JSON.stringify(args) },
    ] })
    const result = results[0]?.result
    return result?.isError === false ? result.value : undefined
  } finally {
    toolSet.dispose()
  }
}

function doctorProjection(value: unknown): GisContentInventory['doctor'] {
  const discovery = object(value)
  const mode = discovery?.mode
  const capabilities = object(discovery?.runtimeCapabilities)
  const observed: Partial<Record<typeof tiers[number], DoctorTier>> = {}
  for (const tier of tiers) {
    const row = object(capabilities?.[tier])
    const status = row?.status
    if (status !== 'ready' && status !== 'degraded' && status !== 'blocked' && status !== 'not-applicable') continue
    observed[tier] = { status, reasonCode: safe(row?.reasonCode, /^[A-Z][A-Z0-9_]{0,63}$/u) ?? 'UNKNOWN',
      affectedPacks: status === 'not-applicable' ? []
        : names(row?.affectedPacks, name => /^gis-pack-[a-z0-9-]{1,80}$/u.test(name)).slice(0, 20) }
  }
  return { ready: typeof discovery?.backendReady === 'boolean' ? discovery.backendReady : null,
    mode: mode === 'native' || mode === 'oci' ? mode : null, capabilities: observed }
}

type DoctorObservation = readonly [DoctorCapability, DoctorTier]

function observedTiers(doctor: GisContentInventory['doctor'], matches: (id: DoctorCapability, tier: DoctorTier) => boolean) {
  return tiers.flatMap((id): DoctorObservation[] => {
    const tier = doctor.capabilities[id]
    return tier && tier.status !== 'not-applicable' && matches(id, tier) ? [[id, tier]] : []
  })
}

function doctorHealth(observations: readonly DoctorObservation[], ready: boolean) {
  const issue = observations.find(([, tier]) => tier.status === 'blocked')
    ?? observations.find(([, tier]) => tier.status === 'degraded')
  const health = issue ? (issue[1].status === 'blocked' ? 'blocked' : 'degraded') : ready ? 'ready' : 'unknown'
  return { health, degradedReason: issue?.[1].reasonCode ?? null, doctorTiers: observations.map(([id]) => id) } as const
}

function toolsFor(plugins: readonly string[]): string[] {
  return [...new Set(plugins.flatMap(id => entries.get(id)?.tools ?? []))].sort()
}

async function readPacks(ctx: Context, { agent, signal, check }: Access) {
  const presetId = agent && ctx.get('agentPresets')?.composedPreset(agent.ctx)
  const bridge = activeConfig(ctx, 'gis-context-bridge')
  const config = presetId !== undefined && bridge?.profile === presetId ? bridge : undefined
  const packMountObserved = Array.isArray(config?.enabledPacks)
  const profilePacks = names(config?.enabledPacks, name => /^gis-pack-[a-z0-9-]{1,80}$/u.test(name)).slice(0, 20)
  const catalog = ctx.get('gisPluginCatalog')
  const [runtime, discovery] = await Promise.allSettled([
    catalog?.runtimeAggregate({ signal, ...(agent && { scope: agent }), ...(presetId && { presetId }) }, {}),
    agent && config ? dispatchGisTool(ctx, agent, signal, check, 'gis_discover_capabilities', { limit: 1 }) : undefined,
  ])
  check()
  const observations = new Map((runtime.status === 'fulfilled' ? runtime.value?.sources.installation.value : undefined)
    ?.map(entry => [entry.id, entry]))
  const activation = agent && ctx.get('gisThematicActivation')?.readSnapshot(agent)
  const selection: LibSelection = {
    requested: names(activation?.requested, name => libTools.has(name)),
    mounted: names(activation?.mounted, name => libTools.has(name)),
    admitted: names(activation?.admitted, name => libTools.has(name)),
  }
  const doctor = doctorProjection(discovery.status === 'fulfilled' ? discovery.value : undefined)
  const packs: PackContent[] = launcherPacks.map(({ id, members, developerAuthorization, mcpConnectors }) => {
    const mounted = members.every(member => profilePacks.includes(member))
    const observed = mounted ? observedTiers(doctor, (_id, tier) =>
      tier.affectedPacks.includes(id) || members.some(member => tier.affectedPacks.includes(member))) : []
    const ready = members.every(member => observed.some(([, tier]) =>
      tier.status === 'ready' && tier.affectedPacks.includes(member)))
    const status = doctorHealth(observed, ready)
    return { domain: 'packs', id: contentId(id), label: id, source: 'pack', trustDomain: 'release',
      kind: 'pack', toolNames: toolsFor(members.flatMap(member => packPlugins[member] ?? [])),
      ...status, mountUnknown: !packMountObserved,
      deployment: { members, developerAuthorization, mcpConnectors },
      states: states(mounted, status.health === 'ready', mounted, mounted),
      effectTiming: mounted ? 'instance-restart' : 'launcher-restart' }
  })
  for (const { id, name, plugins } of presets) {
    const current = presetId === id
    packs.push({ domain: 'packs', id: contentId(id), label: name, source: 'built-in', trustDomain: null,
      kind: 'preset', toolNames: toolsFor(plugins), health: 'unknown', degradedReason: null,
      mountUnknown: presetId === undefined,
      states: states(current, false, current, current), effectTiming: 'before-first-turn' })
  }
  const selectable = new Set(names(config?.deferredTools, name => libTools.has(name)))
  for (const row of gisCatalogEntries) {
    const runtime = observations.get(row.id)
    const deferred = row.source === 'lib'
    const loader = runtime?.loader ?? 'unknown'
    const mounted = loader === 'active' || (deferred && row.tools.some(name => selection.mounted.includes(name)))
    const requested = row.tools.some(name => selection.requested.includes(name))
    const observed = mounted ? observedTiers(doctor, id =>
      doctorTools[id].some(tool => row.tools.includes(tool))) : []
    const status = doctorHealth(observed, observed.some(([, tier]) => tier.status === 'ready'))
    const ownerPack = packOwners.get(row.id)
    const canStage = deferred && row.tools.some(name => selectable.has(name))
    const enabled = canStage ? requested : mounted || loader === 'enabled'
    const mountUnknown = !mounted && loader === 'unknown' && !(deferred && activation !== undefined) && row.source !== 'cloud'
    packs.push({ domain: 'packs', id: contentId(row.id), label: row.name, kind: row.source, toolNames: [...row.tools],
      category: row.category, mountUnknown, ...(ownerPack && { ownerPack }),
      source: 'built-in', trustDomain: 'release', ...status,
      degradedReason: status.degradedReason ?? (row.source === 'cloud' ? 'CLOUD_CAPABILITY_UNAVAILABLE' : null),
      states: states(mounted || runtime?.packageResolution === 'resolvable', status.health === 'ready', enabled, mounted),
      effectTiming: canStage ? 'next-turn' : ownerPack && packMountObserved && !profilePacks.includes(ownerPack)
        ? 'launcher-restart' : 'instance-restart' })
  }
  return {
    packRevision: safe(config?.packRevision, sha256), bundleVersion: safe(config?.bundleVersion, version),
    catalog: gisCatalogSourceSummary, libTools: selection, doctor, packs,
  }
}

async function readAssets(ctx: Context): Promise<AssetRow[]> {
  const result = await ctx.get('gisAssetRegistry')?.listInventory()
  if (!result?.ok || !sha256.test(result.value.assetSnapshotDigest)) throw new Error('Asset inventory unavailable')
  const { assetSnapshotDigest } = result.value
  return result.value.packs.flatMap((pack) => {
    const { packId, version: packVersion, packDigest, kind, installed, active } = pack
    if (!identifier.test(packId) || !version.test(packVersion) || !sha256.test(packDigest)) return []
    return [{ domain: 'assets', id: contentId(`${packId}:${packDigest}`), label: packId, kind, version: packVersion,
      packDigest, assetSnapshotDigest, source: 'asset-registry', trustDomain: null, health: installed ? 'ready' : 'degraded',
      degradedReason: installed ? null : 'ASSET_NOT_INSTALLED', states: states(installed, installed, active, active),
      effectTiming: 'instant-hot', inspectPack: { endpoint: 'gisAssetRegistry/inspectPack', packId, selector: packDigest } }]
  })
}

function skillPolicy(ctx: Context, agent: Agent): WorkspaceSkillPolicy | undefined {
  const preset = ctx.get('agentPresets')?.composedPreset(agent.ctx)
  if (!preset) return
  const config = activeConfig(ctx, `preset-${preset}`)
  if (config?.id !== preset || !Array.isArray(config.plugins)) return
  const matching = config.plugins.map(object).filter(row => row?.id === 'tool-skill')
  if (matching.length !== 1) return
  const loader = object(matching[0]?.config)
  if (!loader) return
  const strings = (value: unknown): value is readonly string[] =>
    Array.isArray(value) && value.every(name => typeof name === 'string')
  const { modelSkillAllowlist, userSkillAllowlist } = loader
  if ((modelSkillAllowlist !== undefined && !strings(modelSkillAllowlist))
    || (userSkillAllowlist !== undefined && !strings(userSkillAllowlist))) return
  return { ...(modelSkillAllowlist !== undefined && { modelSkillAllowlist }),
    ...(userSkillAllowlist !== undefined && { userSkillAllowlist }) }
}

function skillRows(diagnostics: WorkspaceSkillDiagnostics): SkillContent[] {
  return diagnostics.discovered.map((row) => {
    const status = row.state
    const active = status === 'active'
    const blocked = status === 'blocked' || status === 'invalid'
    return { domain: 'skills', id: contentId(createHash('sha256').update(row.path).digest('hex')),
      label: safe(row.name, identifier) ?? 'Workspace skill', status, whitelist: row.whitelist && {
        model: row.whitelist.model, user: row.whitelist.user,
      }, source: 'workspace', trustDomain: null, health: active ? 'ready' : blocked ? 'blocked' : 'unknown',
      degradedReason: row.reason ?? diagnostics.reason ?? null,
      states: states(true, active || status === 'shadowed', active, active), effectTiming: 'instant-hot' }
  })
}

/** Read or refresh the existing canonical workspace skill catalog under its configured policy.
 * @param ctx - Host services.
 * @param access - Session and current Agent authorization.
 * @param refresh - Whether to invalidate this provider's discovery cache.
 * @returns Skill diagnostics, including an explicit incomplete result on unavailable policy.
 */
export async function readSkills(ctx: Context, { agent, check }: Access, refresh: boolean): Promise<SkillRescanResult> {
  const provider = agent && ctx.get('agentPresets')?.serviceFor(agent, 'skillFilesystem')
  const policy = agent && skillPolicy(ctx, agent)
  if (!provider || !policy) return { complete: false, degradedReason: 'WORKSPACE_SKILLS_UNAVAILABLE', skills: [] }
  const result = await (refresh ? provider.rescan(policy) : provider.diagnostics(policy))
  check()
  return { complete: result.complete, degradedReason: result.reason ?? null, skills: skillRows(result) }
}

async function readExtensions(ctx: Context, agent: Agent | undefined): Promise<ExtensionRow[]> {
  const service = agent && (agent.ctx.get('gisAgentPluginCreation') ?? ctx.get('gisAgentPluginCreation'))
  const inventory = agent && service ? await service.listExtensions(agent) : undefined
  return (inventory ?? []).flatMap((row) => {
    if (!identifier.test(row.extensionId) || !identifier.test(row.snapshotId)) return []
    return [{ domain: 'extensions', id: contentId(row.extensionId), label: row.extensionId, source: row.source,
      trustDomain: row.trustDomain, snapshotId: row.snapshotId, health: row.revoked ? 'blocked' : row.ready ? 'ready' : 'unknown',
      degradedReason: row.revoked ? 'EXTENSION_REVOKED' : null,
      states: states(row.installed, row.ready, row.enabled, row.mounted, row.revoked),
      createdAt: safe(row.createdAt, timestamp), approvedAt: safe(row.approvedAt, timestamp), effectTiming: 'instant-hot' }]
  })
}

/** Copy a connector observation without its transport configuration or error details.
 * @param status - Status published by the session-owned MCP lifecycle.
 * @returns Safe connector status, or null when its ID is unsuitable for the RPC surface.
 */
export function connectorRow(status: ReturnType<Context['mcpConnectors']['readStatus']>[number]): ConnectorContent | null {
  if (!mcpId.test(status.connectorId)) return null
  const ready = status.state === 'connected'
  const enabled = status.state !== 'disconnected' && status.state !== 'draining'
  return { domain: 'connectors', id: contentId(status.connectorId), label: status.connectorId.slice(4),
    source: 'mcp', trustDomain: null, kind: status.kind, status: status.state, generation: status.generation,
    registeredToolCount: status.registeredToolCount, health: ready ? 'ready' : enabled ? 'degraded' : 'unknown',
    degradedReason: safe(status.errorCode, /^MCP_[A-Z_]{1,48}$/u),
    states: states(true, ready, enabled, status.registeredToolCount > 0), effectTiming: 'instant-hot' }
}

function readConnectors(ctx: Context, session: Session): ConnectorContent[] {
  return (ctx.root.get('mcpConnectors')?.readStatus(session) ?? []).flatMap(status => connectorRow(status) ?? [])
}

function readGrants(ctx: Context, { session, agent }: Access): GrantContent[] {
  const isolated = agent && ctx.get('gisPluginActivation')?.serviceFor(agent, 'gisGeoaiReview')
  const scoped = isolated as Context['gisGeoaiReview'] | undefined
  const service = scoped ?? agent?.ctx.get('gisGeoaiReview') ?? ctx.get('gisGeoaiReview')
  const geoai = service?.grantStatus(session).geoai
  const cwd = session.header.cwd
  const authoring = agent && cwd !== undefined && ctx.root.get('tools')?.executable('gis_author_trial', agent)
  const policy = authoring ? agent.ctx.get('sandboxPolicy')?.resolve({ session }) : undefined
  const dev = policy !== undefined && policy.workspaceRoot === cwd && policy.mode !== 'read-only'
  const grants: GrantContent[] = []
  if (geoai) grants.push(grantRow('geoai', geoai.active))
  if (geoai || dev) grants.push(grantRow('dev', dev))
  return grants
}

function grantRow(kind: GrantContent['kind'], active: boolean): GrantContent {
  const developer = kind === 'dev'
  return { domain: 'grants', id: contentId(kind), label: developer ? 'Developer authoring' : 'GeoAI CPU',
    source: 'launcher', trustDomain: null, kind, active, capabilityTier: active ? developer ? 'dev_authoring' : 'geoai_cpu' : null,
    health: active ? 'ready' : 'blocked', degradedReason: active ? null : 'GRANT_INACTIVE',
    states: states(true, active, active, false), effectTiming: developer ? 'launcher-restart' : 'instant-hot' }
}

/** Read one domain for bounded inspection without querying unrelated services.
 * @param ctx - Host services.
 * @param access - Authorized live Session.
 * @param domain - Selected inventory domain.
 * @returns Safe rows from that domain.
 */
export async function readDomain(ctx: Context, access: Access, domain: Domain): Promise<readonly GisContentInspection[]> {
  switch (domain) {
    case 'packs': return (await readPacks(ctx, access)).packs
    case 'assets': return readAssets(ctx)
    case 'skills': return (await readSkills(ctx, access, false)).skills
    case 'extensions': return readExtensions(ctx, access.agent)
    case 'connectors': return readConnectors(ctx, access.session)
    case 'grants': return readGrants(ctx, access)
  }
}

/** Aggregate detached observations and identify the domains whose reads failed.
 * @param ctx - Host services.
 * @param access - Authorized live Session.
 * @returns Current inventory for that Session, with Doctor diagnostics for mounted capabilities and independent grant status.
 */
export async function readInventory(ctx: Context, access: Access): Promise<GisContentInventory> {
  const unavailable: Domain[] = []
  const observe = async <T>(domain: Domain, read: () => T | Promise<T>, fallback: T): Promise<T> => {
    try { return await read() } catch (_failedRead) {
      unavailable.push(domain)
      return fallback
    }
  }
  const [packStatus, assets, skills, extensions, connectors, grants] = await Promise.all([
    readPacks(ctx, access), observe('assets', () => readAssets(ctx), []),
    observe('skills', () => readSkills(ctx, access, false),
      { complete: false, degradedReason: 'WORKSPACE_SKILLS_UNAVAILABLE', skills: [] }),
    observe('extensions', () => readExtensions(ctx, access.agent), []),
    observe('connectors', () => readConnectors(ctx, access.session), []),
    observe('grants', () => readGrants(ctx, access), []),
  ])
  if (!skills.complete && !unavailable.includes('skills')) unavailable.push('skills')
  return { ...packStatus, assets, skills: skills.skills, extensions, connectors, grants, unavailable: unavailable.sort() }
}
