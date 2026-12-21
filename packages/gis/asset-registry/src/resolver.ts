/** Read-only selections from the immutable registry snapshot shared with Python workers. */
import { isAbsolute, join, resolve } from 'node:path'
import { AssetRegistryError } from './errors.ts'
import { indexAssets, parseAsset, type DatasetProfile, type ManifestKind, type Recipe } from './manifests.ts'
import { fileLimit, isDigest, isPackId, sha256 } from './validation.ts'
import { readBytes, readSnapshot, requireDirectory } from './storage.ts'

/** Trusted file entry in the deployment's builtin asset manifest. */
export interface BuiltinAsset {
  readonly path: string
  readonly sha256: string
}

/** Builtin fallback entries keyed by asset ID. Paths are absolute in the current reader's filesystem. */
export interface BuiltinAssets {
  readonly profiles?: Readonly<Record<string, BuiltinAsset>>
  readonly recipes?: Readonly<Record<string, BuiltinAsset>>
}

/** Verified digest and origin shared by resolved manifests. */
export interface AssetResolution {
  readonly assetSnapshotDigest: string
  readonly source: 'snapshot' | 'builtin'
  readonly sha256: string
}

/** Checked dataset profile bound to its snapshot selection. */
export interface ResolvedDatasetProfile extends AssetResolution {
  readonly profileId: string
  readonly profile: DatasetProfile
}

/** Checked processing recipe bound to its snapshot selection. */
export interface ResolvedRecipe extends AssetResolution {
  readonly recipeId: string
  readonly recipe: Recipe
}

/** IDs, origins and verified hashes without the manifest payloads. */
export type AssetManifestSummaries = {
  profiles: Omit<ResolvedDatasetProfile, 'assetSnapshotDigest' | 'profile'>[]
  recipes: Omit<ResolvedRecipe, 'assetSnapshotDigest' | 'recipe'>[]
}

/** Verified snapshot reader. Open a new reader to select a different digest. */
export class AssetSnapshotResolver {
  private constructor(
    readonly assetSnapshotDigest: string,
    private readonly assetsDirectory: string,
    private readonly assets: ReturnType<typeof indexAssets>,
    private readonly builtins: BuiltinAssets,
  ) {}

  /** Open a pinned snapshot without taking a writer lock or reading live activation state.
   * @param root - Registry directory.
   * @param assetSnapshotDigest - Exact digest selected by the request owner.
   * @param builtins - Trusted builtin path and hash declarations.
   * @returns A resolver bound to the verified manifest.
   */
  static async open(root: string, assetSnapshotDigest: string, builtins: BuiltinAssets = {}): Promise<AssetSnapshotResolver> {
    const absoluteRoot = resolve(root)
    const snapshot = await readSnapshot(absoluteRoot, assetSnapshotDigest)
    return new AssetSnapshotResolver(assetSnapshotDigest, join(absoluteRoot, 'snapshots', assetSnapshotDigest, 'assets'),
      indexAssets(snapshot.activePacks), builtins)
  }

  /** Resolve and verify a dataset profile, preferring the snapshot entry.
   * @param profileId - Logical ID matching a root JSON filename or builtin key.
   * @returns The profile, origin and verified file hash.
   */
  async resolveDatasetProfile(profileId: string): Promise<ResolvedDatasetProfile> {
    const { bytes, path, source, sha256 } = await this.#read('dataset-profile', profileId)
    return { assetSnapshotDigest: this.assetSnapshotDigest, profileId, source, sha256,
      profile: parseAsset('dataset-profile', bytes, path) }
  }

  /** Resolve and verify a data-only processing recipe.
   * @param recipeId - Logical ID matching a root JSON filename or builtin key.
   * @returns The recipe, origin and verified file hash.
   */
  async resolveRecipe(recipeId: string): Promise<ResolvedRecipe> {
    const { bytes, path, source, sha256 } = await this.#read('recipe', recipeId)
    return { assetSnapshotDigest: this.assetSnapshotDigest, recipeId, source, sha256,
      recipe: parseAsset('recipe', bytes, path) }
  }

  /** Resolve available manifests and discard their payloads from the inventory.
   * @returns Profile and recipe IDs, origins and hashes in ID order.
   */
  async summaries(): Promise<AssetManifestSummaries> {
    const profiles: AssetManifestSummaries['profiles'] = []
    const recipes: AssetManifestSummaries['recipes'] = []
    for (const id of this.#ids('dataset-profile')) {
      const { profileId, source, sha256 } = await this.resolveDatasetProfile(id)
      profiles.push({ profileId, source, sha256 })
    }
    for (const id of this.#ids('recipe')) {
      const { recipeId, source, sha256 } = await this.resolveRecipe(id)
      recipes.push({ recipeId, source, sha256 })
    }
    return { profiles, recipes }
  }

  #builtin(kind: ManifestKind): Readonly<Record<string, BuiltinAsset>> {
    return (kind === 'dataset-profile' ? this.builtins.profiles : this.builtins.recipes) ?? {}
  }

  #ids(kind: ManifestKind): string[] {
    return [...new Set([...this.assets[kind].keys(), ...Object.keys(this.#builtin(kind))])].sort()
  }

  async #read(kind: ManifestKind, id: string): Promise<{ bytes: Buffer; path: string; source: AssetResolution['source']; sha256: string }> {
    if (!isPackId(id)) throw new AssetRegistryError('INVALID_SCHEMA', 'Use a valid asset ID.')
    const asset = this.assets[kind].get(id)
    const builtins = this.#builtin(kind)
    const builtin = !asset && Object.hasOwn(builtins, id) ? builtins[id] : undefined
    if (!asset && !builtin) throw new AssetRegistryError('NOT_FOUND', 'Asset is absent from the snapshot and builtin manifest.', id)
    const path = asset?.file.path ?? `${id}.json`
    try {
      let bytes: Buffer
      if (asset) {
        const directory = join(this.assetsDirectory, asset.packId)
        await requireDirectory(directory)
        bytes = await readBytes(join(directory, path), asset.file.size, path)
        if (bytes.length !== asset.file.size) throw new Error('Asset size differs from the snapshot index.')
      } else {
        if (!builtin || !isAbsolute(builtin.path) || !isDigest(builtin.sha256)) throw new Error('Invalid builtin manifest entry.')
        bytes = await readBytes(builtin.path, fileLimit, path)
      }
      const digest = sha256(bytes)
      if (digest !== (asset?.file.sha256 ?? builtin?.sha256)) throw new Error('Asset SHA-256 differs from its manifest.')
      return { bytes, path, source: asset ? 'snapshot' : 'builtin', sha256: digest }
    } catch (error) {
      throw new AssetRegistryError('INTEGRITY_ERROR', 'Asset bytes failed verification.', path, { cause: error })
    }
  }
}
