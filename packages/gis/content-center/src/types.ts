/** Session-scoped inventory and operation types shared by the Host and browser. */
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-typert-protocol'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'gis-content-center/session-unavailable': Record<never, never>
    'gis-content-center/invalid-selection': Record<never, never>
    'gis-content-center/operation-unavailable': Record<never, never>
  }
}

/** Opaque inventory identifier, interpreted in its content domain. */
export type ContentId = Branded<'GisContentId'>

/** When a change takes effect. */
export type ContentEffectTiming = 'instant-hot' | 'next-turn' | 'before-first-turn' | 'instance-restart' | 'launcher-restart'

/** Independent observations reported by the content owner. */
export interface ContentStates {
  readonly installed: boolean
  readonly ready: boolean
  readonly enabled: boolean
  readonly mounted: boolean
  readonly revoked: boolean
}

interface ContentMetadata {
  readonly id: ContentId
  readonly label: string
  readonly source: 'built-in' | 'pack' | 'asset-registry' | 'workspace' | 'authored' | 'imported' | 'published' | 'mcp' | 'launcher'
  /** Null when the source has no applicable signature trust domain. */
  readonly trustDomain: 'release' | 'dev-test' | 'local-authoring' | null
  readonly health: 'ready' | 'degraded' | 'blocked' | 'unknown'
  /** A safe diagnostic code, or null when there is no reported reason. */
  readonly degradedReason: string | null
  readonly states: ContentStates
  readonly effectTiming: ContentEffectTiming
}

/** Deployment choice, compiled agent preset, or built-in GIS capability. */
export interface PackContent extends ContentMetadata {
  readonly domain: 'packs'
  readonly kind: 'pack' | 'preset' | 'core' | 'lib' | 'cloud'
  readonly toolNames: readonly string[]
  /** Doctor tiers observed for this item in the current deployment. */
  readonly doctorTiers?: readonly DoctorCapability[]
  /** True when the owner could not observe whether the item is mounted. */
  readonly mountUnknown?: boolean
  /** Searchable domain from the canonical capability catalog. */
  readonly category?: string
  /** Launcher choice providing a built-in capability, when one exists. */
  readonly ownerPack?: string
  /** Pack composition and launch prerequisites from the compiler. */
  readonly deployment?: {
    readonly members: readonly string[]
    readonly developerAuthorization: boolean
    readonly mcpConnectors: readonly string[]
  }
}

/** Registry metadata for one asset pack version. */
export interface AssetContent extends ContentMetadata {
  readonly domain: 'assets'
  readonly kind: 'symbol-pack' | 'rule-pack' | 'dataset-profile' | 'recipe' | 'template'
  readonly version: string
  readonly packDigest: string
  readonly assetSnapshotDigest: string
}

/** Skill discovery and precedence status under the Session's workspace. */
export interface SkillContent extends ContentMetadata {
  readonly domain: 'skills'
  readonly status: 'discovered' | 'active' | 'shadowed' | 'blocked' | 'invalid'
  readonly whitelist: Readonly<{
    model: 'allowed' | 'blocked' | 'unrestricted'
    user: 'allowed' | 'blocked' | 'unrestricted'
  }> | null
}

/** Extension snapshot metadata for inspection and audited action drafts. */
export interface ExtensionContent extends ContentMetadata {
  readonly domain: 'extensions'
  readonly snapshotId: string
}

/** Detached status of the current connector transport generation. */
export interface ConnectorContent extends ContentMetadata {
  readonly domain: 'connectors'
  readonly kind: 'mcp' | 'qgis-desktop-mcp'
  readonly status: 'connecting' | 'connected' | 'backoff' | 'draining' | 'disconnected' | 'failed'
  readonly generation: number
  readonly registeredToolCount: number
}

/** Read-only grant availability without authorization material. */
export interface GrantContent extends ContentMetadata {
  readonly domain: 'grants'
  readonly kind: 'geoai' | 'dev'
  readonly active: boolean
  readonly capabilityTier: 'geoai_cpu' | 'dev_authoring' | null
}

/** Item returned by inspection, discriminated by content domain. */
export type ContentItem = PackContent | AssetContent | SkillContent | ExtensionContent | ConnectorContent | GrantContent

/** A reference obtained from the Session inventory. */
export type ContentRef = Pick<ContentItem, 'domain' | 'id'>

/** Session inventory with the deployment revision observed alongside it. */
export interface ContentInventory {
  readonly packRevision: string | null
  readonly bundleVersion: string | null
  readonly packs: readonly PackContent[]
  readonly assets: readonly AssetContent[]
  readonly skills: readonly SkillContent[]
  readonly extensions: readonly ExtensionContent[]
  readonly connectors: readonly ConnectorContent[]
  readonly grants: readonly GrantContent[]
}

/** Safe asset inspection route for one inventory entry. */
export interface AssetRow extends AssetContent {
  readonly inspectPack: { readonly endpoint: 'gisAssetRegistry/inspectPack'; readonly packId: string; readonly selector: string }
}

/** Extension inventory with public audit dates. */
export interface ExtensionRow extends ExtensionContent {
  readonly createdAt: string | null
  readonly approvedAt: string | null
}

/** Doctor capability identifiers reported for the selected deployment. */
export type DoctorCapability = 'core_vector_table' | 'qgis_cartography' | 'geoai_cpu'
  | 'geoai_gpu' | 'oci_sandbox' | 'dev_authoring'

/** Safe Doctor observation with health projected for the current deployment. */
export interface DoctorTier {
  readonly status: 'ready' | 'degraded' | 'blocked' | 'not-applicable'
  readonly reasonCode: string
  readonly affectedPacks: readonly string[]
}

/** Selection, current mount and admission are independent Lib tool observations. */
export interface LibSelection {
  readonly requested: readonly string[]
  readonly mounted: readonly string[]
  readonly admitted: readonly string[]
}

interface CatalogCounts {
  readonly entries: number
  readonly packages: number
  readonly tools: number
  readonly workflowContracts: number
}

/** Owner inventory with deployment facts and explicit diagnostics for unavailable reads. */
export interface GisContentInventory extends ContentInventory {
  /** Audited catalog counts by delivery source. */
  readonly catalog: Readonly<Record<'core' | 'lib' | 'cloud', CatalogCounts>>
  readonly libTools: LibSelection
  readonly doctor: {
    readonly ready: boolean | null
    /** Null for legacy or unavailable observations. */
    readonly mode: 'native' | 'oci' | null
    readonly capabilities: Readonly<Partial<Record<DoctorCapability, DoctorTier>>>
  }
  readonly assets: readonly AssetRow[]
  readonly extensions: readonly ExtensionRow[]
  readonly unavailable: readonly ContentItem['domain'][]
}

/** Bounded inspection row, including its Assets route or extension audit dates where applicable. */
export type GisContentInspection = Exclude<ContentItem, AssetContent | ExtensionContent> | AssetRow | ExtensionRow

/** State observed after rescanning the Session's skill directory. */
export interface SkillRescanResult {
  readonly complete: boolean
  readonly degradedReason: string | null
  readonly skills: readonly SkillContent[]
}

/** Owner-only operations for a live Session. */
export interface GisContentCenterRpc {
  /**
   * @param sessionId - Live Session authorized for the caller.
   * @returns The inventory visible to that Session.
   */
  listContent(sessionId: SessionId): Promise<GisContentInventory>
  /**
   * @param sessionId - Live Session authorized for the caller.
   * @param domain - Domain of the selected item.
   * @param id - Item identifier from the Session inventory.
   * @returns Item metadata, or null when the item is absent from that Session's inventory.
   */
  inspectContent(sessionId: SessionId, domain: ContentRef['domain'], id: ContentId): Promise<GisContentInspection | null>
  /**
   * @param sessionId - Live Session authorized for the caller.
   * @param names - Complete desired list of exact thematic tool names. An empty list clears the selection.
   * @returns The accepted selection for the next turn.
   */
  setActiveTools(sessionId: SessionId, names: readonly string[]): Promise<{
    readonly requested: readonly string[]
    readonly effectTiming: 'next-turn'
  }>
  /**
   * @param sessionId - Live Session whose workspace and existing skill policy apply.
   * @returns Refreshed discovery diagnostics under that policy.
   */
  rescanSkills(sessionId: SessionId): Promise<SkillRescanResult>
  /**
   * @param sessionId - Live Session that owns the connector.
   * @param connectorId - Connector identifier from that Session's inventory.
   * @param action - Reconnect with a fresh transport or leave the connector disconnected.
   * @returns The status reached after the prior transport has drained and closed.
   */
  setConnectorState(sessionId: SessionId, connectorId: ContentId, action: 'reconnect' | 'disconnect'): Promise<ConnectorContent>
}
