/** Read-only GIS candidate selection over the native Agent and step tool registries. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { projectToolSchema, type ResolvedToolSet } from '@deepseek-ai/dsh-tools'
import type GisPluginCatalog from '@deepseek-ai/dsh-gis-plugin-catalog'
import type { CapabilitySourceMetadata } from '@deepseek-ai/dsh-gis-plugin-catalog'
import type { RuntimeReader } from './model.ts'
import {
  assessCapabilityGaps, projectRuntimeCapabilities, qgisAlternative, runtimeIssue,
  type ApprovedExtension, type CapabilityGap, type CapabilityGuidance, type Doctor, type ExtensionInventory, type RuntimeHint,
} from './capability-gaps.ts'
import { readLibraryIndex } from './library-index.ts'
import { expandIntentTerms } from './intent-lexicon.ts'
export type { AvailableCapability, CapabilityGap, CapabilityGuidance } from './capability-gaps.ts'
export { discoveryToolId, discoveryToolName, installDiscoveryTool } from './model.ts'
import schema from '@deepseek-ai/schemastery'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'

const toolName = /^[a-zA-Z][a-zA-Z0-9_.:-]{0,127}$/u
const facet = /^[a-z][a-z0-9-]{0,39}$/u
const hash = /^[a-f0-9]{64}$/u
const inputField = /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/u
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0

/** Operator-supplied labels pinned to an exact native declaration. */
export interface ToolLabel {
  /** Registered tool name. */
  name: string
  /** Expected SHA-256 digest of the tool schema. */
  schemaSha256: string
  /** GIS domain used to filter discovery results. */
  domain: string
  /** Capability used to match discovery queries. */
  capability: string
  /** Input category used to filter discovery results. */
  inputKind: string
  /** Output category used to filter discovery results. */
  outputKind: string
}

/** Host deployment settings for this plugin. */
export interface Config {
  /** Capability labels keyed by tool identity. */
  labels: ToolLabel[]
  /** Absolute path to the read-only official library index when deployed outside the source tree. */
  libraryIndexPath?: string
}

/** An exact-facet search, with an optional name fragment and revalidation against a prior result. */
export interface DiscoveryRequest {
  text?: string
  domain?: string
  capability?: string
  inputKind?: string
  outputKind?: string
  inputFields?: readonly string[]
  offset?: number
  limit?: number
  expectedSnapshotRef?: string
  expectedCatalogVersion?: string
  /** Exact capability requests for runtime discovery, independent of the card search and limit. */
  capabilities?: readonly string[]
}

/** Tool matching the discovery filters at the observed revision. */
export interface DiscoveryCandidate extends ToolLabel {
  capabilities: ToolLabel[]
  bindingRef: string
  stepAdmission: 'ADMITTED'
  owner: null
  executable: 'UNKNOWN'
}

/** A bounded view of approved declarations. A gap applies only to this step and its labels. */
export interface DiscoveryResult {
  schemaVersion: 1
  snapshotRef: string
  status: 'MATCHES' | 'NO_ADMITTED_MATCH'
  candidates: DiscoveryCandidate[]
  truncated: boolean
}

type CapabilityCard = { id: string; source: string; tools: string[]; status: string; runtime?: RuntimeHint }

type ExtensionCard = {
  id: string
  kind: ApprovedExtension['kind']
  capability_tags: string[]
  schema: { required: string[]; properties: Record<string, { type?: string }> }
  snapshot_id: string
  manifest_sha256: string
}

type ExtensionCards = { status: ExtensionInventory['status']; items: ExtensionCard[]; truncated: boolean }
const maxExtensionNames = 16
const maxExtensionNameBytes = 128
const maxExtensionCardsBytes = 16 * 1024
const schemaTypes = new Set(['array', 'boolean', 'integer', 'null', 'number', 'object', 'string'])

function boundedName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxExtensionNameBytes
    && Buffer.byteLength(value) <= maxExtensionNameBytes && value.isWellFormed() && !/\p{Cc}/u.test(value)
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function extensionCards(inventory: ExtensionInventory, text: string, limit: number): ExtensionCards {
  const result: ExtensionCards = { status: inventory.status, items: [], truncated: false }
  if (inventory.status !== 'verified') return result
  let bytes = Buffer.byteLength(JSON.stringify(result))
  const matches = (value: string) => value.toLowerCase().includes(text)
  for (const row of inventory.rows) {
    const tags = row.capability_tags
    if (text && !matches(row.extension_id) && !matches(row.kind)
      && !tags.some(tag => boundedName(tag) && matches(tag))) continue
    if (result.items.length === limit) {
      result.truncated = true
      break
    }
    const required = Array.isArray(row.schema.required) ? row.schema.required : []
    const properties = record(row.schema.properties) ? row.schema.properties : {}
    const names = Object.keys(properties)
    const card: ExtensionCard = {
      id: row.extension_id, kind: row.kind, capability_tags: tags.slice(0, maxExtensionNames).filter(boundedName),
      schema: {
        required: required.slice(0, maxExtensionNames).filter(boundedName),
        properties: Object.fromEntries(names.slice(0, maxExtensionNames).filter(boundedName).map((name) => {
          const property = properties[name]
          const type = record(property) ? property.type : undefined
          return [name, typeof type === 'string' && schemaTypes.has(type) ? { type } : {}]
        })),
      },
      snapshot_id: row.snapshot_id, manifest_sha256: row.manifest_sha256,
    }
    bytes += Buffer.byteLength(JSON.stringify(card)) + Number(result.items.length > 0)
    if (bytes > maxExtensionCardsBytes) {
      result.truncated = true
      break
    }
    result.items.push(card)
    result.truncated ||= tags.length !== card.capability_tags.length || required.length !== card.schema.required.length
      || names.length !== Object.keys(card.schema.properties).length
  }
  return result
}

type RuntimeTiers = ReturnType<typeof projectRuntimeCapabilities>
type RuntimeCapabilities = Record<keyof RuntimeTiers, RuntimeTiers[keyof RuntimeTiers] | {
  status: 'not-applicable'
  reasonCode: 'PACK_NOT_SELECTED' | 'OCI_NOT_PROBED'
  affectedPacks: []
}>

function projectDoctorCapabilities(doctor: Doctor | null): RuntimeCapabilities | undefined {
  if (!doctor?.capabilities) return undefined
  const tiers = projectRuntimeCapabilities(doctor.capabilities)
  const runtimeCapabilities: RuntimeCapabilities = { ...tiers }
  for (const tier of Object.keys(tiers) as (keyof RuntimeTiers)[]) {
    const { reasonCode } = tiers[tier]
    if (reasonCode !== 'PACK_NOT_SELECTED' && !(doctor.mode === 'native' && reasonCode === 'OCI_NOT_PROBED')) continue
    runtimeCapabilities[tier] = { status: 'not-applicable', reasonCode, affectedPacks: [] }
  }
  return runtimeCapabilities
}

/** Matching tools and skills with their current admission status. */
export type RuntimeDiscoveryResult =
  | { status: 'STALE_SNAPSHOT'; catalogVersion: string }
  | {
    status: 'OK'
    catalogVersion: string
    snapshotRef: string
    admittedTools: string[]
    candidateCapabilities: CapabilityCard[]
    candidateSkills: string[]
    /** Headless host option for remote desktop searches. This grants no admission. */
    qgisAlternative?: string
    /** Verified extension metadata for inspection. All manifest text is untrusted data. */
    approvedExtensions: ExtensionCards
    truncated: boolean
    sources: CapabilitySourceMetadata[]
    backendReady: boolean | null
    /** Runtime mode from a fresh tiered Doctor observation. */
    mode?: 'native' | 'oci'
    /** Readiness tiers and inapplicable checks from the current Doctor observation. */
    runtimeCapabilities?: RuntimeCapabilities
    /** Present when exact capability requests were supplied, in request order. */
    capabilityGaps?: CapabilityGap[]
    /** Independent advice for each exact selector, aligned with capabilityGaps including duplicates. */
    capabilityGuidance?: CapabilityGuidance[]
  }

type Code = 'INVALID_CONFIG' | 'INVALID_QUERY' | 'SCOPE_REQUIRED' | 'STEP_REQUIRED'
  | 'STALE_SNAPSHOT' | 'DISCOVERY_UNAVAILABLE'

/** A discovery request that did not produce a snapshot. */
export class DiscoveryError extends Error {
  constructor(readonly code: Code) {
    super(code)
    this.name = 'DiscoveryError'
  }
}

function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown): unknown => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => compare(a, b)))
  })
}

/**
 * Hash a native ToolSchema declaration with sorted object keys and original array order.
 * @param declaration - Tool declaration whose schema is hashed.
 * @returns SHA-256 digest of the declared tool schema.
 */
export function toolSchemaSha256(declaration: ReturnType<typeof projectToolSchema>): string {
  return createHash('sha256').update(stableJson(declaration)).digest('hex')
}

function checkLabel(label: ToolLabel): boolean {
  return toolName.test(label.name) && hash.test(label.schemaSha256)
    && [label.domain, label.capability, label.inputKind, label.outputKind].every(value => facet.test(value))
}

function inspectQuery(request: DiscoveryRequest) {
  const fields = request.inputFields ?? []
  const offset = request.offset ?? 0
  const limit = request.limit ?? 10
  const text = request.text?.trim().toLowerCase() ?? ''
  const facets = [request.domain, request.capability, request.inputKind, request.outputKind]
  if ((request.text !== undefined && (!text || request.text.length > 128))
    || facets.some(value => value !== undefined && !facet.test(value))
    || !Number.isInteger(offset) || offset < 0 || offset > 128
    || !Number.isInteger(limit) || limit < 1 || limit > 20
    || fields.length > 8 || fields.some(field => !inputField.test(field))
    || (request.capabilities !== undefined && (request.capabilities.length > 20 || request.capabilities.some(value =>
      !value || value.length > 128 || value.trim() !== value || !value.isWellFormed() || /\p{Cc}/u.test(value))))
    || (request.expectedCatalogVersion !== undefined && !hash.test(request.expectedCatalogVersion))
    || (request.expectedSnapshotRef !== undefined && !hash.test(request.expectedSnapshotRef))) {
    throw new DiscoveryError('INVALID_QUERY')
  }
  return { limit, offset, text, fields }
}

function score(name: string, text: string) {
  if (!text) return 0
  const folded = name.toLowerCase()
  if (folded === text) return 2
  return folded.startsWith(text) ? 1 : 0
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Trusted Host consumer of GIS labels and current Agent step admission. */
    gisAgentToolDiscovery: GisAgentToolDiscovery
  }
}

/** Select approved declarations without running tools or resolving their activation conditions. */
export default class GisAgentToolDiscovery extends Service {
  static inject = ['agents', 'tools']
  static Config: schema<Config> = schema.object({
    labels: schema.array(schema.object({
      name: schema.string().required(), schemaSha256: schema.string().required(),
      domain: schema.string().required(), capability: schema.string().required(),
      inputKind: schema.string().required(), outputKind: schema.string().required(),
    })).default([]),
    libraryIndexPath: schema.string(),
  })

  private readonly labels: ReadonlyMap<string, ToolLabel[]>
  private readonly libraryIndexPath: string | URL
  private readonly signingKey = randomBytes(32)
  private readonly nativeRefs = new WeakMap<object, string>()
  private readonly lifetime = new AbortController()
  private readonly reads = new Set<Promise<RuntimeDiscoveryResult>>()

  /** @param ctx - Loader-owned context. @param config - attestations for approved native declarations. */
  constructor(ctx: Context, config: Config) {
    super(ctx, 'gisAgentToolDiscovery')
    if (config.libraryIndexPath !== undefined && !isAbsolute(config.libraryIndexPath)) throw new DiscoveryError('INVALID_CONFIG')
    this.libraryIndexPath = config.libraryIndexPath ?? new URL('../../../../lib/index.json', import.meta.url)
    const groups = new Map<string, ToolLabel[]>()
    if (config.labels.length > 128 * 16) throw new DiscoveryError('INVALID_CONFIG')
    for (const label of config.labels) {
      const rows = groups.get(label.name) ?? []
      if (!checkLabel(label) || rows.some(row => row.schemaSha256 !== label.schemaSha256)) {
        throw new DiscoveryError('INVALID_CONFIG')
      }
      if (!rows.some(row => stableJson(row) === stableJson(label))) rows.push(Object.freeze({ ...label }))
      groups.set(label.name, rows)
      if (groups.size > 128 || rows.length > 16) throw new DiscoveryError('INVALID_CONFIG')
    }
    for (const rows of groups.values()) rows.sort((a, b) => compare(stableJson(a), stableJson(b)))
    this.labels = groups
    ctx.effect(() => async () => {
      this.lifetime.abort(new DiscoveryError('DISCOVERY_UNAVAILABLE'))
      await Promise.allSettled(this.reads)
    }, 'cancel and drain GIS discovery reads on disposal')
  }

  private routeRevision(agent: Agent, name: string): number | null | undefined {
    const policy = this.ctx.get('gisRoutePolicy') as { revision(sessionId: string, name: string): number | null | undefined } | undefined
    return policy?.revision(agent.session.id, name)
  }

  private identity(native: object): string {
    const saved = this.nativeRefs.get(native)
    if (saved !== undefined) return saved
    const fresh = randomUUID()
    this.nativeRefs.set(native, fresh)
    return fresh
  }

  /**
   * Compare only the live, admitted definitions in a genuine Agent's step.
   * @param agent - exact live Agent, held by the trusted Host caller.
   * @param toolSet - native admission captured for this step. Omission rejects before reading names.
   * @param request - exact filters, bounds and optional revalidation reference.
   * @param signal - caller cancellation, propagated without publishing a result.
   * @returns candidates or a gap in the authorized, labelled view. This view grants no dispatch permission.
   */
  discover(agent: Agent, toolSet: ResolvedToolSet | undefined, request: DiscoveryRequest, signal: AbortSignal): DiscoveryResult {
    this.assertScope(agent, toolSet, signal)
    const { limit, offset, text, fields } = inspectQuery(request)
    const sign = (value: unknown) => createHmac('sha256', this.signingKey).update(stableJson(value)).digest('hex')
    const labeled = this.ctx.tools.definitions(agent, toolSet).flatMap((definition) => {
      const rows = this.labels.get(definition.name)
      const registration = toolSet.registration?.(definition.name)
      if (toolSet.exposure?.(definition.name) === 'deferred' || !registration || !rows?.length || this.ctx.tools.get(definition.name, agent) !== definition) return []
      const route = this.routeRevision(agent, definition.name)
      if (route === null) return []
      const declaration = projectToolSchema(definition, false)
      if (toolSchemaSha256(declaration) !== rows[0]?.schemaSha256) return []
      const bindingRef = sign(['policy-v2', this.identity(agent), this.identity(registration), rows, definition.output.schema, route])
      return [{ name: definition.name, rows, declaration, bindingRef }]
    }).sort((a, b) => compare(a.name, b.name))
    const snapshotRef = sign([this.identity(agent), this.identity(toolSet), labeled.map(row => row.bindingRef)])
    if (request.expectedSnapshotRef !== undefined && request.expectedSnapshotRef !== snapshotRef) {
      throw new DiscoveryError('STALE_SNAPSHOT')
    }
    const eligible = labeled.flatMap(({ name, rows, declaration, bindingRef }) => {
      const properties = declaration.parameters.properties
      if ((text && !name.toLowerCase().includes(text))
        || !fields.every(field => properties !== null && typeof properties === 'object' && Object.hasOwn(properties, field))) return []
      const capabilities = rows.filter(label => (request.domain === undefined || label.domain === request.domain)
        && (request.capability === undefined || label.capability === request.capability)
        && (request.inputKind === undefined || label.inputKind === request.inputKind)
        && (request.outputKind === undefined || label.outputKind === request.outputKind))
      const first = capabilities[0]
      return first ? [{ ...first, capabilities, bindingRef }] : []
    }).sort((a, b) => score(b.name, text) - score(a.name, text) || compare(a.name, b.name))
    const candidates = eligible.slice(offset, offset + limit).map((row): DiscoveryCandidate => ({
      ...row, stepAdmission: 'ADMITTED', owner: null, executable: 'UNKNOWN',
    }))
    signal.throwIfAborted()
    return { schemaVersion: 1, snapshotRef, status: candidates.length ? 'MATCHES' : 'NO_ADMITTED_MATCH',
      candidates, truncated: eligible.length > offset + limit }
  }

  /**
   * Recheck a signed binding in a newly admitted step without dispatching.
   * @param agent - original live Agent.
   * @param toolSet - new native step selection.
   * @param prior - earlier candidate whose registration must still be active.
   * @param signal - cancellation supplied by the caller.
   * @returns The refreshed candidate, with runtime executability still unknown.
   */
  reverify(agent: Agent, toolSet: ResolvedToolSet, prior: DiscoveryCandidate, signal: AbortSignal): DiscoveryCandidate {
    const fresh = this.discover(agent, toolSet, { text: prior.name, domain: prior.domain, capability: prior.capability,
      inputKind: prior.inputKind, outputKind: prior.outputKind }, signal).candidates.find(row => row.name === prior.name)
    if (!fresh || fresh.bindingRef !== prior.bindingRef || fresh.schemaSha256 !== prior.schemaSha256
      || !this.ctx.tools.executable(fresh.name, agent, toolSet)) throw new DiscoveryError('STALE_SNAPSHOT')
    return fresh
  }
  /**
   * Model discovery revalidates the directory across steps and reports step-local admission separately.
   * @param agent - Initiating agent.
   * @param toolSet - Resolved tools for this step.
   * @param request - Literal or bilingual intent card search and limit, plus optional exact capability requests.
   * @param catalog - Installed GIS catalog service.
   * @param presetId - Selected agent preset.
   * @param readRuntime - Reads current host capabilities.
   * @param signal - Cancels discovery. Disposal cancels outstanding requests and waits for their readers to close.
   * @returns Bounded cards and, when requested, one gap assessment for each exact selector. Assessments grant no dispatch rights.
   */
  async discoverCapabilities(agent: Agent, toolSet: ResolvedToolSet, request: DiscoveryRequest,
    catalog: GisPluginCatalog, presetId: string, readRuntime: RuntimeReader, signal: AbortSignal): Promise<RuntimeDiscoveryResult> {
    this.assertScope(agent, toolSet, signal)
    const active = AbortSignal.any([signal, this.lifetime.signal])
    const read = Promise.resolve().then(() =>
      this.readCapabilities(agent, toolSet, request, catalog, presetId, readRuntime, active))
    this.reads.add(read)
    try {
      return await read
    } finally {
      this.reads.delete(read)
    }
  }

  private async readCapabilities(agent: Agent, toolSet: ResolvedToolSet, request: DiscoveryRequest,
    catalog: GisPluginCatalog, presetId: string, readRuntime: RuntimeReader, signal: AbortSignal): Promise<RuntimeDiscoveryResult> {
    signal.throwIfAborted()
    const { text, limit } = inspectQuery(request)
    const source = await readRuntime(agent, signal)
    this.assertScope(agent, toolSet, signal)
    const aggregate = await catalog.runtimeAggregate({ scope: agent, toolSet, presetId, signal }, source)
    this.assertScope(agent, toolSet, signal)
    const requested = request.capabilities
    const [approved, index] = await Promise.allSettled([
      this.readApprovedExtensions(signal), requested?.length ? readLibraryIndex(this.libraryIndexPath, signal) : null,
    ])
    this.assertScope(agent, toolSet, signal)
    if (approved.status === 'rejected') throw approved.reason
    if (index.status === 'rejected') throw index.reason
    const extensions = approved.value
    const inventoryPolicy = this.ctx.get('gisMcpInventory') as { revision(name: string): number | null | undefined } | undefined
    const routeAllowed = (name: string) => this.routeRevision(agent, name) !== null && inventoryPolicy?.revision(name) !== null
    const inventory = this.ctx.tools.definitions(agent)
    const directory = inventory.filter(tool => routeAllowed(tool.name)).map(tool => projectToolSchema(tool, false))
      .sort((a, b) => compare(a.name, b.name))
    const extensionRevision = extensions.status === 'verified'
      ? [extensions.status, extensions.rows.map(row => [row.extension_id, row.snapshot_id, row.manifest_sha256])]
      : [extensions.status]
    const catalogVersion = createHash('sha256')
      .update(stableJson([2, aggregate.catalogVersion, [...this.labels.values()], extensionRevision,
        directory.map(tool => [tool, this.routeRevision(agent, tool.name), inventoryPolicy?.revision(tool.name)])])).digest('hex')
    if (request.expectedCatalogVersion !== undefined && request.expectedCatalogVersion !== catalogVersion) {
      return { status: 'STALE_SNAPSHOT', catalogVersion }
    }
    const { sources } = aggregate
    const doctor = sources.doctor.freshness === 'fresh' ? sources.doctor.value : null
    const runtimeCapabilities = projectDoctorCapabilities(doctor)
    const assessments = requested?.length ? assessCapabilityGaps({
      ctx: this.ctx, agent, presetId, toolSet, routeAllowed, library: index.value, extensions, sources,
    }, requested) : requested && []
    const capabilityGaps = assessments?.map(({ gap }): CapabilityGap => {
      if (gap.runtime && gap.capability === gap.runtime.tier && runtimeCapabilities?.[gap.runtime.tier].status === 'not-applicable') {
        return { capability: gap.capability, status: 'unknown', reason: 'runtime-tier' }
      }
      return gap
    })
    this.assertScope(agent, toolSet, signal)
    const currentTools = toolSet.view(agent)
    const admitted = new Set((sources.tools.value ?? []).filter(name => currentTools.has(name) && routeAllowed(name)
      && toolSet.exposure?.(name) !== 'deferred'))
    const snapshotRef = createHmac('sha256', this.signingKey)
      .update(stableJson([this.identity(agent), this.identity(toolSet), catalogVersion, [...admitted].sort(compare)])).digest('hex')
    const expanded = expandIntentTerms(text)
    const literal = (value: string) => value.toLowerCase().includes(text)
    const matches = (value: string) => literal(value) || expanded.has(value.toLowerCase())
    const byLiteralName = (a: string, b: string) => Number(literal(b)) - Number(literal(a)) || compare(a, b)
    const safeName = (value: string) => toolName.test(value)
    const admittedTools = [...admitted].filter(name => safeName(name) && matches(name)).sort(byLiteralName)
    const mcp = (sources.mcp.value ?? []).filter(name => safeName(name) && routeAllowed(name) && inventory.some(tool => tool.name === name)
      && (!admitted.has(name) || typeof inventoryPolicy?.revision(name) === 'number') && matches(name))
    const matched = (sources.catalog.value ?? [])
      .flatMap((row) => {
        const names = [row.id, row.name, row.category, ...row.tools]
        const direct = names.some(literal)
        if ((!direct && !names.some(matches))
          || (row.tools.length && !row.tools.some(name => routeAllowed(name) && !admitted.has(name)))) return []
        return [{ row, direct }]
      })
      .sort((a, b) => Number(b.direct) - Number(a.direct))
    const candidates: CapabilityCard[] = matched
      .map(({ row }) => {
        const tools = row.tools.filter(name => routeAllowed(name) && !admitted.has(name)).slice(0, 4)
        const runtime = row.source === 'cloud' ? undefined : runtimeIssue(doctor, row.id, tools)
        return { id: row.id, source: 'gis-plugin-catalog', tools, status: row.designStatus, ...(runtime && { runtime }) }
      })
    for (const name of mcp) candidates.push({
      id: name, source: 'MCP', tools: [name],
      status: typeof inventoryPolicy?.revision(name) === 'number' ? 'POLICY_VALIDATED' : 'REGISTERED',
    })
    const skills = (sources.skills.value ?? []).filter(name => safeName(name) && matches(name)).sort(byLiteralName)
    const approvedExtensions = extensionCards(extensions, text, limit)
    return {
      status: 'OK', catalogVersion, snapshotRef,
      admittedTools: admittedTools.slice(0, limit),
      candidateCapabilities: candidates.slice(0, limit),
      candidateSkills: skills.slice(0, limit),
      ...(expanded.has('gis-pack-qgis') && { qgisAlternative }),
      approvedExtensions,
      truncated: approvedExtensions.truncated || [admittedTools, candidates, skills].some(items => items.length > limit),
      sources: Object.values(sources).map(({ value: _value, ...metadata }) => metadata),
      backendReady: doctor?.ready ?? null,
      ...(doctor?.mode && { mode: doctor.mode }),
      ...(runtimeCapabilities && { runtimeCapabilities }),
      ...(assessments && capabilityGaps && { capabilityGaps, capabilityGuidance: assessments.map(row => row.guidance) }),
    }
  }

  private async readApprovedExtensions(signal: AbortSignal): Promise<ExtensionInventory> {
    const service = this.ctx.get('gisPluginActivation') as {
      readonly approvedExtensionsConfigured: boolean
      listApprovedExtensions(filter: object, signal: AbortSignal): Promise<readonly ApprovedExtension[]>
    } | undefined
    if (!service?.approvedExtensionsConfigured) return { status: 'unconfigured' }
    let rows: readonly ApprovedExtension[]
    try {
      rows = await service.listApprovedExtensions({}, signal)
    } catch {
      signal.throwIfAborted()
      this.ctx.logger.warn('Could not verify the approved GIS extension inventory. Check the extension store and revocation state.')
      return { status: 'unknown' }
    }
    return { status: 'verified', rows: rows.toSorted((a, b) => compare(a.extension_id, b.extension_id)) }
  }

  private assertScope(agent: Agent, toolSet: ResolvedToolSet | undefined, signal: AbortSignal): asserts toolSet is ResolvedToolSet {
    signal.throwIfAborted()
    this.lifetime.signal.throwIfAborted()
    if (this.ctx.agents.get(agent.id) !== agent) throw new DiscoveryError('SCOPE_REQUIRED')
    if (!toolSet) throw new DiscoveryError('STEP_REQUIRED')
  }

}
