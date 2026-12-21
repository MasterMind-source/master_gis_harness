/** Content-addressed GIS asset registry with durable activation and rollback. */
export { AssetRegistry } from './registry.ts'
export { AssetRegistryError } from './errors.ts'
export { AssetSnapshotResolver } from './resolver.ts'
export { readLibraryTemplate } from './library-templates.ts'
export { validateRecipeParameters } from './manifests.ts'
export { GisAssetRegistry, name, inject, Config, apply } from './plugin.ts'
export type { AssetJson, DatasetProfile, Recipe, RecipeParameter, RecipeValue } from './manifests.ts'
export type { AssetResolution, BuiltinAsset, BuiltinAssets, ResolvedDatasetProfile, ResolvedRecipe } from './resolver.ts'
export type { ResolvedLibraryTemplate } from './library-templates.ts'
export type {
  ActiveAssetSnapshot, AssetFile, AssetGeneration, AssetInventoryView, AssetOperation, AssetPack, AssetPackInput,
  AssetPackKind, AssetPackSummary,
  AssetRegistryErrorCode, AssetRegistryInventory, AssetSnapshot, ListedAssetPack, UninstallOptions,
} from './types.ts'
