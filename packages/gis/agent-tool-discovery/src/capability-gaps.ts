/** Classify exact capability requests from the full catalog and live profile admission. */
import { FiberState, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { RuntimeAggregate } from '@deepseek-ai/dsh-gis-plugin-catalog'
import { gisCatalogEntries, type GisCatalogEntry } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import type { ResolvedToolSet } from '@deepseek-ai/dsh-tools'
import type { readLibraryIndex } from './library-index.ts'
import { coreOwners, packMembers, presetPlugins } from './deployment.generated.ts'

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

type TierId = keyof typeof remediation
type DoctorCapability = {
  readonly status: 'ready' | 'degraded' | 'blocked'
  readonly reasonCode: string
  readonly affectedPacks: readonly string[]
}

/** Doctor observations used to qualify discovery advice. */
export type Doctor = NonNullable<RuntimeAggregate['sources']['doctor']['value']> & {
  readonly mode?: 'native' | 'oci'
  readonly capabilities?: Readonly<Record<TierId, DoctorCapability>>
}

/** Doctor evidence and a recovery action for the affected tier. */
export type RuntimeHint = ProjectedCapability & { tier: TierId; remediation?: string }
type ProjectedCapability = Omit<DoctorCapability, 'affectedPacks'> & { affectedPacks: string[] }

type Decision = (
  | { status: 'available'; mode: 'active'; target: AvailableCapability }
  | { status: 'available'; mode: 'activation'; target: AvailableCapability & { source: 'lib'; packId: string } }
  | { status: 'forbidden'; reason: 'policy' | 'separate-authorization'; canonicalId: string }
  | {
    status: 'unknown'
    reason: 'index-incomplete' | 'backend-unready' | 'ambiguous' | 'extensions-unconfigured'
      | 'runtime-tier' | 'pack-selection' | 'preset-selection'
  }
  | { status: 'unknown'; reason: 'scientific-image-unverified'; message: string }
  | { status: 'unavailable'; reason: 'backend-unready'; runtime: RuntimeHint }
  | { status: 'missing' }
) & { runtime?: RuntimeHint }

/** Read-only assessment in the current Agent scope. A Doctor tier alone carries no tool admission. */
export type CapabilityGap = Decision & { capability: string }

const actions = {
  active: 'use',
  deferred: 'activate_next_step',
  pack_inactive: 'switch_pack_and_restart',
  preset_required: 'select_preset_before_first_turn',
  selected: 'check_exact_tool',
  policy_forbidden: 'respect_policy',
  dev_authorization_required: 'request_separate_dev_authorization',
  unobserved: 'refresh_discovery',
  not_probed: 'run_doctor',
  runtime_unavailable: 'check_runtime',
  ambiguous: 'check_exact_tool',
  missing: 'request_creation_mode',
} as const

/** Advice paired by request position with the legacy gap. Pack choices are alternatives, never grants. */
export type CapabilityGuidance = {
  capability: string
  reasonCode: keyof typeof actions
  nextAction: typeof actions[keyof typeof actions]
  recommendedPacks: string[]
  recommendedPresets?: string[]
}

type Advice = Omit<CapabilityGuidance, 'capability'>
type Assessment = Decision & { advice?: Advice }

function advise(reasonCode: Advice['reasonCode'], recommendedPacks: string[] = [], recommendedPresets?: string[]): Advice {
  return { reasonCode, nextAction: actions[reasonCode], recommendedPacks,
    ...(recommendedPresets?.length && { recommendedPresets }) }
}

/** Verified descriptor fields used by discovery. Manifest text is untrusted data. */
export type ApprovedExtension = {
  extension_id: string
  kind: 'operator' | 'codec'
  image_profile: 'cpu' | 'sci'
  contract: { kind?: unknown }
  capability_tags: readonly string[]
  schema: Readonly<Record<string, unknown>>
  snapshot_id: string
  manifest_sha256: string
}

/** Extension inventory for one discovery pass, before search and display limits. */
export type ExtensionInventory = { status: 'verified'; rows: readonly ApprovedExtension[] }
  | { status: 'unconfigured' | 'unknown' }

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
  library: Awaited<ReturnType<typeof readLibraryIndex>>
  extensions: ExtensionInventory
}

const catalog = new Map(gisCatalogEntries.map(row => [row.id, row]))
const authoringId = 'gis-agent-plugin-creation'
const authoringTool = 'gis_author_trial'
const statisticsId = 'gis-map-statistics'
const chartTool = 'map.statistics.chart'
const geoaiPack = 'gis-pack-geoai-dev'
const flagship = 'gis-pack-workbench-all'
const geoaiEntries = gisCatalogEntries.filter(row => row.source === 'lib' && row.id.startsWith('gis-geoai-')
  && row.requiresSeparateAuthorization)
const activationTool = 'gis_set_active_tools'

function deploymentOptions(owner: string, developer: boolean) {
  const alternatives = Object.entries(packMembers).filter(([id, members]) =>
    members.length > 1 && members.includes(owner) && !(developer && id === flagship))
  return [owner, ...alternatives.map(([id]) => id)]
}

function adviceFor(decision: Assessment, backendReady: boolean | undefined, developer: boolean): Advice {
  if (decision.advice) return decision.advice
  const { runtime } = decision
  if (runtime?.reasonCode === 'DEV_AUTHORIZATION_REQUIRED'
    || (decision.status === 'forbidden' && decision.reason === 'separate-authorization')) {
    return advise('dev_authorization_required', [geoaiPack])
  }
  if (decision.status === 'forbidden') return advise('policy_forbidden')
  if (decision.status === 'missing') return advise('missing')
  if (runtime?.reasonCode === 'OCI_NOT_PROBED') return advise('not_probed')
  if (runtime?.reasonCode === 'PACK_NOT_SELECTED') {
    return advise('pack_inactive', runtime.affectedPacks.filter(id => Object.hasOwn(packMembers, id)
      && !(developer && id === flagship)))
  }
  if (decision.status === 'available') return advise(decision.mode === 'activation' ? 'deferred' : 'active')
  if (decision.status === 'unavailable' || runtime && runtime.status !== 'ready') return advise('runtime_unavailable')
  if (decision.reason === 'runtime-tier') return advise('selected')
  if (decision.reason === 'ambiguous') return advise('ambiguous')
  if (decision.reason === 'backend-unready' && backendReady === false) return advise('runtime_unavailable')
  return advise('unobserved')
}

const qgisEntries = new Set([
  'gis-qgis-studio', 'gis-qgis-layout-bridge', 'gis-ext-qgis-processing',
  'gis-map-atlas', 'gis-map-labeling', 'gis-map-layout', 'gis-map-production',
])

const remediation = {
  core_vector_table: 'Verify the configured sandbox and restore the Python, GDAL and PROJ worker.',
  qgis_cartography: 'Install the supported QGIS runtime in the worker environment and rerun Doctor.',
  geoai_cpu: 'Verify Python, GDAL and PROJ inside the configured CPU sandbox.',
  geoai_gpu: 'Use trusted Host approvedTrainer with --include-dev --authorize-geoai-dev and run Doctor. Free GPU scripts are blocked (BLOCKED_NO_HW_VRAM_ISOLATION).',
  oci_sandbox: 'Start the selected local OCI engine in Linux container mode, stage the approved CPU image and rerun Doctor.',
  dev_authoring: 'Select the developer pack separately, authorize this launch and verify the CPU worker.',
}
const tierIds = Object.keys(remediation) as TierId[]
/** A host alternative to interactive viewing, subject to separate tool and runtime checks. */
export const qgisAlternative = 'Check gis-pack-qgis for QGIS Mode B headless Host preview and Processing. Verify admission and runtime separately.'

const brokerRecovery = 'Check Broker capacity and active leases. Wait for active work to finish or inspect quarantined and locked leases '
  + 'offline with broker-cli.ts. Follow docs/gis/operations.zh.md#recover-broker-leases before recovering a lease.'
const brokerAdmissionReasons = [
  'BROKER_QUARANTINED', 'BROKER_EXHAUSTED', 'RESOURCE_BUSY', 'GPU_BUSY', 'GPU_QUARANTINED', 'GPU_IN_USE', 'GPU_TELEMETRY_FAILED',
] as const

const recoveryByReason = new Map([
  ...brokerAdmissionReasons.map(code => [code, brokerRecovery] as const),
  ['PACK_NOT_SELECTED', 'Select an affected pack and rerun Doctor.'],
  ['QGIS_VIEWER_UNAVAILABLE', 'Install Xpra and its HTML5 client for interactive viewing and rerun Doctor. ' + qgisAlternative],
  ['OCI_NOT_PROBED', 'Select OCI and rerun Doctor to verify the local engine and CPU image.'],
  ['OCI_PROBE_CLEANUP_FAILED', 'Confirm probe container cleanup on the selected engine before retrying Doctor.'],
  ['SCIENTIFIC_OCI_REQUIRED', 'Select OCI and stage the approved scientific image.'],
])

function projectCapability({ status, reasonCode, affectedPacks }: DoctorCapability): ProjectedCapability {
  return { status, reasonCode, affectedPacks: [...affectedPacks] }
}

/**
 * Copy all six sanitized tiers into the discovery result.
 * @param tiers - Capability observations from the fresh Doctor source.
 * @returns Model-facing capability observations.
 */
export function projectRuntimeCapabilities(tiers: NonNullable<Doctor['capabilities']>): Record<TierId, ProjectedCapability> {
  return Object.fromEntries(tierIds.map(id => [id, projectCapability(tiers[id])])) as Record<TierId, ProjectedCapability>
}

function runtimeHint(tier: TierId, capability: DoctorCapability): RuntimeHint {
  return { tier, ...projectCapability(capability), ...(capability.status !== 'ready' && {
    remediation: recoveryByReason.get(capability.reasonCode) ?? remediation[tier],
  }) }
}

function viewerOnly(capability: DoctorCapability): boolean {
  return capability.status === 'degraded' && capability.reasonCode === 'QGIS_VIEWER_UNAVAILABLE'
}

function selectedTierBlocked(capability: DoctorCapability): boolean {
  return capability.status !== 'ready' && capability.reasonCode !== 'PACK_NOT_SELECTED'
}

/**
 * Find the Doctor tier that limits the specified tools.
 * @param doctor - Current, sanitized Doctor observation, if available.
 * @param entryId - Canonical owner of the requested tools.
 * @param tools - Specific tools under consideration.
 * @returns The relevant runtime issue, if the matrix reports one.
 */
export function runtimeIssue(doctor: Doctor | null, entryId: string, tools: readonly string[]): RuntimeHint | undefined {
  const tiers = doctor?.capabilities
  if (!tiers) return undefined
  const core = tiers.core_vector_table
  if (core.status !== 'ready' && brokerAdmissionReasons.some(code => code === core.reasonCode)) {
    return runtimeHint('core_vector_table', core)
  }
  if (doctor.mode === 'oci' && tiers.oci_sandbox.status !== 'ready') return runtimeHint('oci_sandbox', tiers.oci_sandbox)
  if (core.status !== 'ready') return runtimeHint('core_vector_table', core)
  if (entryId === authoringId && selectedTierBlocked(tiers.dev_authoring)) return runtimeHint('dev_authoring', tiers.dev_authoring)
  if (entryId === 'gis-geoai-lab' && selectedTierBlocked(tiers.geoai_cpu)) return runtimeHint('geoai_cpu', tiers.geoai_cpu)
  const qgis = tiers.qgis_cartography
  if ((qgisEntries.has(entryId) || tools.includes('map.styling.export')) && selectedTierBlocked(qgis)
    && (!viewerOnly(qgis) || tools.includes('gis.qgis.handover'))) {
    return runtimeHint('qgis_cartography', qgis)
  }
}

function activeConfig(ctx: Context, id: string): unknown {
  const rows = [...ctx.get('loader')?.entries() ?? []].filter(entry => entry.options.id === id)
  const fiber = rows.length === 1 ? rows[0]?.fiber : undefined
  return fiber?.state === FiberState.ACTIVE ? fiber.effectiveConfig : undefined
}

function forbidden(canonicalId: string, reason: 'policy' | 'separate-authorization' = 'policy'): Decision {
  return { status: 'forbidden', reason, canonicalId }
}

const incomplete = { status: 'unknown', reason: 'index-incomplete' } as const
const unready = { status: 'unknown', reason: 'backend-unready' } as const
const unavailable = { status: 'unavailable', reason: 'backend-unready' } as const
const scientificImageUnverified = {
  status: 'unknown', reason: 'scientific-image-unverified',
  message: 'Execution verifies the availability and digest of the gis-oci-sci image.',
} as const

/**
 * Assess requests in order using all declarations, the current admission and the signed extension store.
 * @param view - Trusted profile and live step observations, with the full inventories for this pass.
 * @param requests - Exact canonical IDs, tool names, pack, preset or asset IDs, or signed extension tags.
 * @returns One advisory result per request. Only complete, ready sources may report absence.
 */
export function assessCapabilityGaps(view: GapView, requests: readonly string[]): {
  gap: CapabilityGap
  guidance: CapabilityGuidance
}[] {
  const { ctx, agent, presetId, sources, toolSet, routeAllowed, library, extensions } = view
  const bridgeConfig = activeConfig(ctx, 'gis-context-bridge') as BridgeConfig | undefined
  const bridge = bridgeConfig?.profile === presetId ? bridgeConfig : undefined
  const activationConfig = activeConfig(ctx, 'gis-plugin-activation') as { entries: ActivationRow[] } | undefined
  const mapping = new Map(activationConfig?.entries.map(row => [row.id, row]))
  const deferred = new Set(bridge?.deferredTools)
  const enabledPacks = new Set(['gis-pack-foundation', ...bridge?.enabledPacks ?? []])
  const developer = enabledPacks.has(geoaiPack)
  const admitted = (name: string) => routeAllowed(name) && !!ctx.tools.executable(name, agent, toolSet)
  const doctor: Doctor | null = sources.doctor.freshness === 'fresh' ? sources.doctor.value : null
  const backendReady = doctor?.ready
  const installations = new Map(sources.installation.value?.map(row => [row.id, row]))
  const observedCatalog = new Map(sources.catalog.value?.map(row => [row.id, row]))
  const catalogComplete = sources.catalog.freshness === 'fresh' && observedCatalog.size === catalog.size
    && gisCatalogEntries.every((entry) => {
      const row = observedCatalog.get(entry.id)
      return row?.tools.length === entry.tools.length && entry.tools.every(name => row.tools.includes(name))
    })

  function hasAuthoringGrant() {
    const authorizedProfile = presetId === 'gis-dev-authoring' || developer
    return authorizedProfile && admitted(authoringTool) && !!ctx.get('gisAgentPluginCreation')
  }

  function hasSeparateGrant(entry: GisCatalogEntry) {
    if (entry.id === authoringId) return hasAuthoringGrant()
    return bridge?.thematicActivation?.hasSeparateAuthorization?.(agent, entry) === true
  }

  function policy(entry: GisCatalogEntry, tools: readonly string[]) {
    if (entry.requiresSeparateAuthorization && !hasSeparateGrant(entry)) return forbidden(entry.id, 'separate-authorization')
    if (bridge?.thematicActivation?.isRevoked?.(agent, entry) || tools.some(name =>
      !routeAllowed(name) || (ctx.tools.get(name) && !ctx.tools.get(name, agent)))) return forbidden(entry.id)
  }

  function activationBlock(entry: GisCatalogEntry, tools: readonly string[], ancestors = new Set<string>()): Assessment | undefined {
    const denied = policy(entry, tools)
    if (denied) return denied
    const runtime = runtimeIssue(doctor, entry.id, tools)
    if (runtime && !viewerOnly(runtime)) return { ...unready, runtime }
    const row = mapping.get(entry.id)
    if (!row || ancestors.has(entry.id)) return incomplete
    if (row.readiness === 'unavailable') return { ...unready, advice: advise('runtime_unavailable') }
    if (entry.source === 'core' && installations.get(entry.id)?.loader !== 'active'
      && (!entry.tools.length || !entry.tools.every(admitted))) return unready
    const next = new Set([...ancestors, entry.id])
    for (const id of row.requires) {
      const dependency = catalog.get(id)
      const blocked = dependency ? activationBlock(dependency, dependency.tools, next) : incomplete
      if (blocked) return blocked
    }
  }

  function catalogDecision(entry: GisCatalogEntry, tools: readonly string[]): Assessment {
    const denied = policy(entry, tools)
    if (denied) return denied
    if (entry.source === 'cloud') return forbidden(entry.id)
    const installation = installations.get(entry.id)
    if (installation?.loader === 'disabled') return forbidden(entry.id)
    const projected = library?.domains.get(entry.id)
    const active = tools.length ? tools.every(admitted) : installation?.loader === 'active'
    if (entry.source === 'lib' && !projected) return incomplete
    if (!active || entry.id === statisticsId) {
      if (!active && entry.source === 'lib' && !routeAllowed(activationTool)) return forbidden(entry.id)
      if (entry.source === 'lib' && !bridge?.enabledPacks) return incomplete
      const owner = projected?.packId ?? coreOwners[entry.id]
      if (owner && bridge?.enabledPacks && !enabledPacks.has(owner)) {
        return { ...forbidden(entry.id), advice: advise('pack_inactive', deploymentOptions(owner, developer)) }
      }
      if (bridge && presetPlugins[presetId]?.includes(entry.id) === false
        && installation?.loader === 'unconfigured' && !tools.some(name => deferred.has(name))) {
        const presets = Object.keys(presetPlugins).filter(id => presetPlugins[id]?.includes(entry.id))
        if (presets.length) return { ...forbidden(entry.id), advice: advise('preset_required', [], presets) }
      }
    }
    const chart = tools.includes(chartTool)
    const chartOnOci = chart && doctor?.mode === 'oci'
    const runtime = runtimeIssue(doctor, entry.id, tools)
    if (runtime && !viewerOnly(runtime)) {
      return { ...(chartOnOci && runtime.tier === 'oci_sandbox' ? unavailable : unready), runtime }
    }
    const core = doctor?.capabilities?.core_vector_table
    if (chart && (backendReady !== true || !doctor.mode || !core)) return unready
    const evidence = chart && core ? runtimeHint('core_vector_table', core) : runtime
    const advice = evidence && { runtime: evidence }
    const target: AvailableCapability = {
      canonicalId: entry.id, source: entry.source, packId: projected?.packId ?? null,
      requiredTools: [...tools], requiredAssets: [], requiresSeparateAuthorization: entry.requiresSeparateAuthorization === true,
    }
    if (active) {
      if (entry.source === 'lib' && mapping.has(entry.id)) {
        const blocked = activationBlock(entry, tools)
        if (blocked) return blocked
      }
      if (backendReady === false) return unready
      if (chartOnOci) return scientificImageUnverified
      return { status: 'available', mode: 'active', target, ...advice }
    }
    if (entry.source === 'core') {
      if (installation?.loader === 'unconfigured' || tools.some(name =>
        ctx.tools.get(name) && !ctx.tools.get(name, agent))) return forbidden(entry.id)
      return unready
    }
    if (tools.some(name => !deferred.has(name))) return forbidden(entry.id)
    if (!projected || !tools.length) return incomplete
    const blocked = activationBlock(entry, tools)
    if (blocked) return blocked
    if (backendReady !== true || !admitted(activationTool)) return unready
    if (chartOnOci) return scientificImageUnverified
    return { status: 'available', mode: 'activation', target: { ...target, source: 'lib', packId: projected.packId }, ...advice }
  }

  function extensionDecision(row: ApprovedExtension): Decision {
    const processing = row.contract.kind === 'qgis_script' || row.contract.kind === 'qgis_model'
    const name = row.kind === 'codec' ? 'gis_format_decode'
      : processing ? 'gis_ext_qgis_processing.run' : 'gis_extension_run_operator'
    const owner = gisCatalogEntries.find(entry => entry.tools.includes(name))
    if (!owner) return incomplete
    if (policy(owner, [name]) || installations.get(owner.id)?.loader === 'disabled') return forbidden(row.extension_id)
    const scientific = row.image_profile === 'sci'
    if (scientific) {
      if (!doctor?.mode || !doctor.capabilities) return unready
      if (doctor.mode === 'native') return { ...unavailable, runtime: runtimeHint('oci_sandbox', {
        status: 'blocked', reasonCode: 'SCIENTIFIC_OCI_REQUIRED', affectedPacks: [],
      }) }
    }
    const runtime = runtimeIssue(doctor, owner.id, [name])
    if (runtime) return { ...(scientific && runtime.tier === 'oci_sandbox' ? unavailable : unready), runtime }
    if (!admitted(name) || backendReady === false) return unready
    if (scientific) return scientificImageUnverified
    return { status: 'available', mode: 'active', target: {
      canonicalId: row.extension_id, source: 'approved-extension', packId: null,
      requiredTools: [name], requiredAssets: [], requiresSeparateAuthorization: false,
      extension: { snapshotId: row.snapshot_id, manifestSha256: row.manifest_sha256 },
    } }
  }

  function classify(request: string): Assessment {
    const tier = tierIds.find(id => id === request)
    if (tier) {
      const capability = doctor?.capabilities?.[tier]
      if (!capability) return unready
      const runtime = runtimeHint(tier, capability)
      return { status: 'unknown', reason: runtime.status === 'ready' ? 'runtime-tier' : 'backend-unready', runtime }
    }
    const exact = catalog.get(request === 'agent-plugin-creation' || request === authoringTool ? authoringId : request)
    if (exact) return catalogDecision(exact, exact.id === authoringId ? [authoringTool] : exact.tools)
    const toolOwner = gisCatalogEntries.find(row => row.tools.includes(request))
    if (toolOwner) return catalogDecision(toolOwner, [request])
    const pack = [...library?.domains.values() ?? []].filter(row => row.packId === request)
    if (request === geoaiPack) {
      if (geoaiEntries.some(entry => !hasSeparateGrant(entry))) return forbidden(request, 'separate-authorization')
      if (!library || geoaiEntries.some(entry => !pack.some(row => row.id === entry.id))) return incomplete
    }
    if (pack.length) {
      const decisions = pack.map((row): Assessment => {
        const entry = catalog.get(row.id)
        return entry ? catalogDecision(entry, entry.tools) : forbidden(row.id)
      })
      const denied = decisions.find(decision => decision.status === 'forbidden' && !decision.advice)
        ?? decisions.find(decision => decision.status === 'forbidden')
      if (denied?.status === 'forbidden') return { ...denied, canonicalId: request }
      const blocked = decisions.find(decision => decision.status === 'unavailable')
      if (blocked) return blocked
      const uncertain = decisions.find(decision => decision.status === 'unknown')
      if (uncertain) return uncertain
      const target = { canonicalId: request, source: 'lib' as const, packId: request, requiredTools: pack.flatMap(row => row.tools),
        requiredAssets: [], requiresSeparateAuthorization: pack.some(row => row.requiresSeparateAuthorization) }
      return decisions.some(row => row.status === 'available' && row.mode === 'activation')
        ? { status: 'available', mode: 'activation', target }
        : { status: 'available', mode: 'active', target }
    }
    const packId = request === 'workbench-all' ? flagship : request
    if (Object.hasOwn(packMembers, packId)) {
      if (!bridge?.enabledPacks) return incomplete
      if (developer && packId === flagship) return forbidden(request)
      const selected = packMembers[packId]?.every(id => enabledPacks.has(id))
      return { status: 'unknown', reason: 'pack-selection',
        advice: selected ? advise('selected') : advise('pack_inactive', [packId]) }
    }
    if (Object.hasOwn(presetPlugins, request)) {
      if (request === 'gis-dev-authoring' && !hasAuthoringGrant()) {
        return forbidden(request, 'separate-authorization')
      }
      return { status: 'unknown', reason: 'preset-selection',
        advice: request === presetId ? advise('selected') : advise('preset_required', [], [request]) }
    }
    if (extensions.status === 'verified') {
      const byId = extensions.rows.find(row => row.extension_id === request)
      if (byId) return extensionDecision(byId)
      const [first, second] = extensions.rows.filter(row => row.capability_tags.includes(request))
      if (second) return { status: 'unknown', reason: 'ambiguous' }
      if (first) return extensionDecision(first)
    }
    const asset = library?.assets.get(request) ?? [...library?.assets.values() ?? []]
      .find(row => row.files.some(file => file.path === request))
    if (asset) return extensions.status === 'unknown' ? incomplete : forbidden(asset.id)
    if (admitted(request)) return backendReady === false ? unready : {
      status: 'available', mode: 'active', target: { canonicalId: request, source: 'core', packId: null,
        requiredTools: [request], requiredAssets: [], requiresSeparateAuthorization: false },
    }
    if (!routeAllowed(request) || ctx.tools.get(request) && !ctx.tools.get(request, agent)) return forbidden(request)
    if (ctx.tools.get(request, agent) || backendReady !== true) return unready
    if (!catalogComplete || !library || !bridge?.enabledPacks || !activationConfig || extensions.status === 'unknown'
      || ![...toolSet.view(agent).keys()].some(admitted) || installations.size !== catalog.size
      || sources.tools.freshness !== 'fresh'
      || sources.installation.freshness !== 'fresh' || sources.mcp.freshness !== 'fresh') return incomplete
    return extensions.status === 'unconfigured' ? { status: 'unknown', reason: 'extensions-unconfigured' } : { status: 'missing' }
  }

  return requests.map((capability) => {
    const decision = classify(capability)
    const { advice: _advice, ...legacy } = decision
    return { gap: { capability, ...legacy }, guidance: { capability, ...adviceFor(decision, backendReady, developer) } }
  })
}

/**
 * Read the legacy assessments without deployment advice.
 * @param view - Trusted Agent scope and observed inventories.
 * @param requests - Exact selectors in request order.
 * @returns One admission or gap per selector.
 */
export function classifyCapabilityGaps(view: GapView, requests: readonly string[]): CapabilityGap[] {
  return assessCapabilityGaps(view, requests).map(({ gap }) => gap)
}
