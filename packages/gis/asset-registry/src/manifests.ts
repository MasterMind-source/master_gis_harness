/** Data schemas for immutable dataset profiles and processing recipes. */
import { AssetRegistryError } from './errors.ts'
import { fields, isDigest, isPackId } from './validation.ts'
import type { AssetFile, AssetPack, AssetPackKind } from './types.ts'

/** JSON processing values with no runtime callbacks or references. */
export type AssetJson = null | boolean | number | string | readonly AssetJson[] | { readonly [key: string]: AssetJson }

/** Shared backend profile fields and engine-specific JSON data. */
export interface DatasetProfile {
  readonly variant: string
  readonly python: string
  readonly limits: Readonly<Record<string, number>>
  readonly [key: string]: AssetJson
}

/** Scalar inputs admitted by processing recipe manifests. */
export type RecipeValue = string | number | boolean

/** Bounds and optional default for one processing parameter. */
export type RecipeParameter =
  | { readonly type: 'number' | 'integer'; readonly min: number; readonly max: number; readonly default?: number; readonly required?: boolean }
  | { readonly type: 'string'; readonly minLength: number; readonly maxLength: number; readonly default?: string; readonly required?: boolean }
  | { readonly type: 'boolean'; readonly default?: boolean; readonly required?: boolean }

/** Data-only invocation description. Engine and algorithm IDs are interpreted by a trusted adapter. */
export interface Recipe {
  readonly schemaVersion: 1
  readonly engine: string
  readonly algorithm: string
  readonly parameters: Readonly<Record<string, RecipeParameter>>
}

/** Pack kinds with domain manifests. */
export type ManifestKind = Extract<AssetPackKind, 'dataset-profile' | 'recipe'>

function record(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.isWellFormed()
}

function number(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value)
}

function json(value: unknown, depth = 0): boolean {
  if (depth > 32) return false
  if (typeof value === 'string') return value.isWellFormed()
  if (value === null || typeof value === 'boolean' || number(value)) return true
  if (Array.isArray(value)) return value.every(item => json(item, depth + 1))
  return record(value) && Object.entries(value).every(([key, item]) => key.isWellFormed() && json(item, depth + 1))
}

function datasetProfile(value: unknown): value is DatasetProfile {
  if (!record(value) || !text(value.variant) || !text(value.python) || !record(value.limits) || !json(value)) return false
  const limits = Object.entries(value.limits)
  return limits.length > 0 && limits.every(([key, item]) =>
    /^[A-Za-z][A-Za-z0-9_]*$/.test(key) && integer(item) && item > 0)
    && ['gdal', 'proj', 'geos', 'numpy', 'algorithm'].every(key => !Object.hasOwn(value, key) || text(value[key]))
    && (!Object.hasOwn(value, 'projDatabaseSha256') || isDigest(value.projDatabaseSha256))
}

function parameterValue(parameter: RecipeParameter, value: unknown): value is RecipeValue {
  switch (parameter.type) {
    case 'number':
    case 'integer':
      return number(value) && (parameter.type !== 'integer' || integer(value)) && value >= parameter.min && value <= parameter.max
    case 'string': {
      if (typeof value !== 'string' || !value.isWellFormed()) return false
      // Match Python len() for Unicode code points, including combining marks.
      const length = Array.from(value).length
      return length >= parameter.minLength && length <= parameter.maxLength
    }
    case 'boolean':
      return typeof value === 'boolean'
  }
}

function parameter(value: unknown): value is RecipeParameter {
  if (!record(value) || (Object.hasOwn(value, 'required') && typeof value.required !== 'boolean')) return false
  const keys = ['type']
  if (Object.hasOwn(value, 'required')) keys.push('required')
  if (Object.hasOwn(value, 'default')) keys.push('default')
  switch (value.type) {
    case 'number':
    case 'integer': {
      const valid = value.type === 'integer' ? integer : number
      if (!fields(value, [...keys, 'min', 'max']) || !valid(value.min) || !valid(value.max) || value.min > value.max) return false
      break
    }
    case 'string':
      if (!fields(value, [...keys, 'minLength', 'maxLength']) || !integer(value.minLength) || !integer(value.maxLength)
        || value.minLength < 0 || value.minLength > value.maxLength) return false
      break
    case 'boolean':
      if (!fields(value, keys)) return false
      break
    default:
      return false
  }
  return !Object.hasOwn(value, 'default') || parameterValue(value as RecipeParameter, value.default)
}

function recipe(value: unknown): value is Recipe {
  return fields(value, ['schemaVersion', 'engine', 'algorithm', 'parameters']) && value.schemaVersion === 1
    && isPackId(value.engine) && typeof value.algorithm === 'string'
    && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value.algorithm)
    && record(value.parameters) && Object.entries(value.parameters).every(([key, spec]) =>
    /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key) && parameter(spec))
}

/** Identify root JSON manifests and require portable lowercase IDs for them.
 * @param path - Pack-relative asset file path.
 * @returns The manifest ID, or undefined for a supporting asset.
 */
export function manifestId(path: string): string | undefined {
  if (path.includes('/') || !path.toLowerCase().endsWith('.json')) return
  const id = path.slice(0, -5)
  if (!path.endsWith('.json') || !isPackId(id)) {
    throw new AssetRegistryError('INVALID_SCHEMA', 'Use a lowercase asset ID as the JSON filename.', path)
  }
  return id
}

interface SnapshotAsset {
  readonly packId: string
  readonly file: AssetFile
}

/** Index root manifests and refuse ambiguous IDs within a kind.
 * @param packs - Pack indexes in the selected snapshot.
 * @returns Manifest locations by kind and asset ID.
 */
export function indexAssets(packs: readonly AssetPack[]): Record<ManifestKind, Map<string, SnapshotAsset>> {
  const catalog = { 'dataset-profile': new Map<string, SnapshotAsset>(), recipe: new Map<string, SnapshotAsset>() }
  for (const pack of packs) {
    if (pack.kind !== 'dataset-profile' && pack.kind !== 'recipe') continue
    const assets = catalog[pack.kind]
    for (const file of pack.files) {
      const id = manifestId(file.path)
      if (id === undefined) continue
      if (assets.has(id)) throw new AssetRegistryError('INVALID_SCHEMA', 'Active packs declare the same asset ID.', file.path)
      assets.set(id, { packId: pack.packId, file })
    }
  }
  return catalog
}

/** Decode a verified or staged asset and enforce its data schema.
 * @param kind - Manifest kind.
 * @param bytes - Exact manifest bytes.
 * @param path - Relative filename for diagnostics.
 * @returns The validated profile or recipe.
 */
export function parseAsset(kind: 'dataset-profile', bytes: Uint8Array, path: string): DatasetProfile
export function parseAsset(kind: 'recipe', bytes: Uint8Array, path: string): Recipe
export function parseAsset(kind: ManifestKind, bytes: Uint8Array, path: string): DatasetProfile | Recipe
export function parseAsset(kind: ManifestKind, bytes: Uint8Array, path: string): DatasetProfile | Recipe {
  let data: unknown
  try {
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch (error) {
    throw new AssetRegistryError('INVALID_SCHEMA', 'Expected a UTF-8 JSON manifest.', path, { cause: error })
  }
  if (kind === 'dataset-profile' && datasetProfile(data)) return data
  if (kind === 'recipe' && recipe(data)) return data
  throw new AssetRegistryError('INVALID_SCHEMA', `Invalid ${kind} manifest.`, path)
}

/** Validate invocation parameters and apply manifest defaults without running an engine.
 * @param recipe - Validated recipe manifest.
 * @param input - Supplied parameter object.
 * @returns Declared values with defaults applied and absent optional parameters omitted.
 */
export function validateRecipeParameters(recipe: Recipe, input: unknown): Readonly<Record<string, RecipeValue>> {
  if (!record(input) || Object.keys(input).some(key => !Object.hasOwn(recipe.parameters, key))) {
    throw new AssetRegistryError('INVALID_PARAMETERS', 'Supply an object containing only declared recipe parameters.')
  }
  const accepted = new Map<string, RecipeValue>()
  for (const [key, spec] of Object.entries(recipe.parameters)) {
    const supplied = Object.hasOwn(input, key)
    const value = supplied ? input[key] : spec.default
    if (!supplied && value === undefined && !spec.required) continue
    if (!parameterValue(spec, value)) {
      throw new AssetRegistryError('INVALID_PARAMETERS', 'Recipe parameter is missing or outside its declared type and bounds.', key)
    }
    accepted.set(key, value)
  }
  return Object.fromEntries(accepted)
}
