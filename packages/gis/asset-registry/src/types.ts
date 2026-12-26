/** Public data exchanged with the GIS asset registry. */

/** Data-only purposes accepted by the registry. */
export type AssetPackKind = 'symbol-pack' | 'rule-pack' | 'dataset-profile' | 'recipe' | 'template'

/** A local import and the exact POSIX-relative filenames it declares. */
export interface AssetPackInput {
  readonly packId: string
  readonly version: string
  readonly kind: AssetPackKind
  readonly sourceDirectory: string
  readonly files: readonly string[]
}

/** SHA-256 and byte length of one admitted file. */
export interface AssetFile {
  readonly path: string
  readonly sha256: string
  readonly size: number
}

/** Content-addressed pack index shared by the installed and snapshot stores. */
export interface AssetPack {
  readonly schemaVersion: 1
  readonly packDigest: string
  readonly packId: string
  readonly version: string
  readonly kind: AssetPackKind
  readonly files: readonly AssetFile[]
}

/** An installed pack or one currently available through rollback. */
export interface ListedAssetPack extends AssetPack {
  readonly installed: boolean
  readonly active: boolean
}

/** Portable snapshot manifest. Payload paths are relative to its directory. */
export interface AssetSnapshot {
  readonly schemaVersion: 1
  readonly assetSnapshotDigest: string
  readonly activePacks: readonly AssetPack[]
}

/** Active snapshot and its position in the immutable activation history. */
export interface ActiveAssetSnapshot extends AssetSnapshot {
  readonly generation: number
  readonly previousSnapshotDigest: string | null
}

/** Installed and active packs observed at a single activation generation. */
export interface AssetRegistryInventory {
  readonly packs: readonly ListedAssetPack[]
  readonly snapshot: ActiveAssetSnapshot
  readonly history: readonly AssetGeneration[]
}

/** A committed activation identified by its sequence number and snapshot digest. */
export type AssetGeneration = {
  readonly generation: number
  readonly assetSnapshotDigest: string
}

/** Inventory row with metadata only. Payload bytes stay in the Host registry. */
export type AssetPackSummary = Pick<AssetPack, 'packId' | 'version' | 'kind' | 'packDigest'> & {
  readonly fileCount: number
}

/** Metadata from one pack index observed with the active snapshot. */
export interface AssetPackInspection extends AssetPackSummary {
  readonly installed: boolean
  readonly pinned: boolean
  readonly assetSnapshotDigest: string
  readonly manifest: {
    readonly schemaVersion: AssetPack['schemaVersion']
    readonly totalBytes: number
    readonly fileTypes: readonly string[]
  }
}

/** Registry state published to the Assets tab in one read. */
export interface AssetInventoryView extends AssetGeneration {
  readonly packs: readonly (AssetPackSummary & Pick<ListedAssetPack, 'installed' | 'active'>)[]
  readonly history: readonly AssetGeneration[]
}

/** A successful operation or a refusal with an operator-facing diagnostic. */
export type AssetOperation<T> = { ok: true; value: T } | {
  ok: false
  code: AssetRegistryErrorCode
  message: string
  path?: string
}

/** Explicit consent to publish a deactivation before removing an active pack. */
export interface UninstallOptions {
  readonly forceDeactivate?: boolean
}

/** Stable diagnostics for admission, lifecycle, and durable storage failures. */
export type AssetRegistryErrorCode =
  | 'ASSET_SNAPSHOT_DRIFT' | 'INVALID_PACK' | 'INVALID_PATH' | 'INVALID_SCHEMA' | 'INVALID_PARAMETERS' | 'UNSUPPORTED_FILE' | 'PACK_LIMIT'
  | 'MALFORMED_XML' | 'FORBIDDEN_XML' | 'SANITIZER_UNAVAILABLE'
  | 'NOT_FOUND' | 'VERSION_CONFLICT' | 'ACTIVE_PACK' | 'STALE_PACK' | 'INTEGRITY_ERROR'
  | 'LOCK_UNAVAILABLE' | 'PUBLICATION_UNKNOWN' | 'CLEANUP_FAILED' | 'IO_ERROR'
