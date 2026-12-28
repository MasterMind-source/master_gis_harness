/** Select bounded engine recipes and stage exact asset-registry bytes for the worker. */
import { createHash } from 'node:crypto'
import { constants, readFileSync } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AssetSnapshot, RecipeParameter, RecipeValue } from '@deepseek-ai/dsh-gis-asset-registry'

type Parameter = RecipeParameter & { choices?: readonly RecipeValue[]; syntax?: 'epsg' }

interface Operation {
  readonly parameters: Readonly<Record<string, Parameter>>
  readonly source: 'raster' | 'vector'
  readonly output: 'GTiff' | 'GPKG' | null
  readonly cutline?: true
}

const definitions = readFileSync(new URL('./recipes.json', import.meta.url))
const family = JSON.parse(definitions.toString('utf8')) as { engine: string; operations: Record<string, Operation> }
const operations = new Map(Object.entries(family.operations))
const digestSyntax = /^[a-f0-9]{64}$/u
const assetId = /^[a-z0-9][a-z0-9_-]{0,63}$/u

/** Algorithm IDs accepted by the native tool schema. */
export const recipeAlgorithms = Object.freeze([...operations.keys()])

/** SHA-256 of the packaged recipe family. */
export const builtinAssetSnapshotDigest = sha256(definitions)

/** Optional tool fields shared by builtin and installed recipes. */
export const recipeFields = {
  recipe: { type: 'string', description: 'Builtin recipe or root JSON asset ID. Builtins: ' + [...operations.keys()].join(', ') },
  recipePack: { type: 'string', description: 'Installed Recipe pack ID. Requires recipe and assetSnapshotDigest.' },
  assetSnapshotDigest: { type: 'string', description: 'Exact immutable snapshot SHA-256. Builtins use ' + builtinAssetSnapshotDigest },
  params: { type: 'object', additionalProperties: true, description: [...operations].map(([id, spec]) =>
    id + ': ' + (Object.keys(spec.parameters).join(', ') || 'no parameters')).join('. ') },
} as const

/** Optional receipt fields for explicit recipe calls. */
export const recipeReceiptFields = {
  recipeAlgorithm: { type: 'string' },
  assetSnapshotDigest: { type: 'string' },
} as const

/** @param args - Original tool input. @returns Whether any optional recipe field was supplied. */
export function hasRecipe(args: object): boolean {
  return Object.keys(recipeFields).some(key => Object.hasOwn(args, key))
}

/** @param root - Registry directory configured by the deployment. @returns Whether the path syntax is canonical. */
export function validRegistryRoot(root: string | undefined): boolean {
  return root === undefined || (isAbsolute(root) && root !== '/' && resolve(root) === root)
}

/** GDAL/OGR refusal whose message is safe to show in a tool result. */
export class GdalOgrError extends Error {
  /** @param code - Stable refusal code.
   * @param message - Adapter-authored guidance without host details.
   */
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`)
  }
}

function fail(code: string, message: string): never {
  throw new GdalOgrError(code, message)
}

function sha256(bytes: string | Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === null || Object.getPrototypeOf(value) === Object.prototype)
}

function bounded(spec: Parameter, value: unknown): value is RecipeValue {
  if (spec.choices && !spec.choices.some(choice => choice === value)) return false
  switch (spec.type) {
    case 'boolean': return typeof value === 'boolean'
    case 'string': return typeof value === 'string' && value.length >= spec.minLength && value.length <= spec.maxLength
      && (spec.syntax === 'epsg' ? /^EPSG:[1-9][0-9]{0,7}$/u.test(value) : spec.choices !== undefined)
    case 'integer':
    case 'number': return typeof value === 'number' && Number.isFinite(value)
      && (spec.type !== 'integer' || Number.isSafeInteger(value)) && value >= spec.min && value <= spec.max
  }
}

function constrained(spec: RecipeParameter, allowed: Parameter): boolean {
  if ('default' in spec && !bounded(allowed, spec.default)) return false
  switch (spec.type) {
    case 'boolean': return allowed.type === 'boolean'
    case 'string': return allowed.type === 'string' && spec.minLength >= allowed.minLength && spec.maxLength <= allowed.maxLength
    case 'integer':
    case 'number': return spec.type === allowed.type && spec.min >= allowed.min && spec.max <= allowed.max
  }
}

function parameterRequirement(spec: Parameter): string {
  if (spec.choices) return `one of ${spec.choices.join(', ')}`
  if (spec.syntax === 'epsg') return 'an EPSG identifier such as EPSG:3857'
  switch (spec.type) {
    case 'boolean': return 'true or false'
    case 'string': return `a string with ${spec.minLength} to ${spec.maxLength} characters`
    case 'integer': return `an integer from ${spec.min} to ${spec.max}`
    case 'number': return `a number from ${spec.min} to ${spec.max}`
  }
}

async function readPinned(path: string, maxBytes: number): Promise<Buffer> {
  if (await realpath(path) !== path) fail('ASSET_SNAPSHOT_DRIFT', 'Snapshot path is not canonical')
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) fail('ASSET_SNAPSHOT_DRIFT', 'Invalid snapshot file')
    const buffer = Buffer.alloc(stat.size + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    if (offset !== stat.size) fail('ASSET_SNAPSHOT_DRIFT', 'Snapshot file changed while staging')
    return buffer.subarray(0, offset)
  } finally {
    await handle.close()
  }
}

async function pinnedRecipe(root: string, snapshotDigest: string, recipeId: string, packId: string) {
  const registry = await import('@deepseek-ai/dsh-gis-asset-registry').catch(() =>
    fail('BACKEND_UNAVAILABLE', 'Install the GIS asset registry to use Recipe packs'))
  try {
    const resolver = await registry.AssetSnapshotResolver.open(root, snapshotDigest)
    const selected = await resolver.resolveRecipe(recipeId)
    const directory = join(root, 'snapshots', snapshotDigest)
    const index = await readPinned(join(directory, 'snapshot.json'), 32 * 2 ** 20)
    const snapshot = JSON.parse(index.toString('utf8')) as AssetSnapshot
    const canonical = JSON.stringify({ schemaVersion: snapshot.schemaVersion, activePacks: snapshot.activePacks }) + '\n'
    const filename = recipeId + '.json'
    const entry = snapshot.activePacks.find(pack => pack.kind === 'recipe' && pack.packId === packId)
      ?.files.find(file => file.path === filename)
    if (selected.source !== 'snapshot' || selected.assetSnapshotDigest !== snapshotDigest || snapshot.assetSnapshotDigest !== snapshotDigest
      || sha256(canonical) !== snapshotDigest || !index.equals(Buffer.from(JSON.stringify(snapshot) + '\n'))
      || entry?.sha256 !== selected.sha256) fail('ASSET_SNAPSHOT_DRIFT', 'Snapshot did not bind the selected recipe and pack')
    const bytes = await readPinned(join(directory, 'assets', packId, filename), 8 * 2 ** 20)
    if (entry.size !== bytes.length || sha256(bytes) !== selected.sha256) fail('ASSET_SNAPSHOT_DRIFT', 'Recipe bytes changed while staging')
    const installed = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-gis-asset-registry/package.json'))
    return { selected, validate: registry.validateRecipeParameters, index, bytes, python: join(dirname(installed), 'host', 'resolver.py') }
  } catch (error) {
    if (error instanceof registry.AssetRegistryError && error.code === 'INVALID_SCHEMA') {
      fail('INVALID_PARAMETERS', 'Parameters: use a data-only recipe manifest with declared parameters.')
    }
    fail('ASSET_SNAPSHOT_DRIFT', 'Could not verify the pinned Recipe pack')
  }
}

interface Selection {
  recipe?: string
  recipePack?: string
  assetSnapshotDigest?: string
  params?: object
}

/** Resolve the selection and apply the adapter's ceilings after any manifest bounds.
 * @param selection - Optional tool fields.
 * @param fallback - Legacy algorithm ID when recipe is omitted.
 * @param registryRoot - Configured registry directory.
 * @param defaults - Adapter-owned values for the legacy call.
 * @returns The immutable invocation data and private staging inputs.
 */
export async function resolveRecipe(selection: Selection, fallback: string, registryRoot?: string,
  defaults: Record<string, RecipeValue> = {}) {
  const { recipe, recipePack, assetSnapshotDigest, params } = selection
  if (recipe !== undefined && typeof recipe !== 'string') fail('INVALID_ARGUMENT', 'Use a recipe ID')
  let id = recipe ?? fallback
  const given = params === undefined ? {} : params
  if (!record(given)) fail('INVALID_PARAMETERS', 'Parameters: supply params as an object.')
  const supplied = { ...given }
  let parameters: Readonly<Record<string, unknown>> = supplied
  let pack
  if (recipePack !== undefined) {
    if (typeof recipe !== 'string' || !assetId.test(recipe) || typeof recipePack !== 'string' || !assetId.test(recipePack)) {
      fail('INVALID_ARGUMENT', 'Use portable recipe and pack IDs')
    }
    if (!registryRoot || typeof assetSnapshotDigest !== 'string' || !digestSyntax.test(assetSnapshotDigest)) {
      fail('ASSET_SNAPSHOT_DRIFT', 'Supply an exact digest for the configured registry')
    }
    const pinned = await pinnedRecipe(registryRoot, assetSnapshotDigest, recipe, recipePack)
    if (pinned.selected.recipe.engine !== family.engine) fail('CAPABILITY_NOT_APPROVED', 'Recipe belongs to another engine')
    id = pinned.selected.recipe.algorithm
    pack = pinned
  } else if (assetSnapshotDigest !== undefined && assetSnapshotDigest !== builtinAssetSnapshotDigest) {
    fail('ASSET_SNAPSHOT_DRIFT', 'Builtin recipe digest did not match')
  }
  const operation = operations.get(id)
  if (!operation) fail('CAPABILITY_NOT_APPROVED', 'Recipe selects an undeclared algorithm')
  if (pack) {
    for (const [name, spec] of Object.entries(pack.selected.recipe.parameters)) {
      const allowed = Object.hasOwn(operation.parameters, name) ? operation.parameters[name] : undefined
      if (!allowed || !constrained(spec, allowed)) {
        fail('INVALID_PARAMETERS', 'Parameters: the recipe manifest must stay within the builtin parameter names and limits.')
      }
    }
    try {
      parameters = pack.validate(pack.selected.recipe, parameters)
    } catch {
      fail('INVALID_PARAMETERS', 'Parameters: use names and values allowed by the selected recipe manifest.')
    }
  }
  if (Object.keys(parameters).some(key => !Object.hasOwn(operation.parameters, key))) {
    fail('INVALID_PARAMETERS', 'Parameters: remove undeclared keys from params for the selected recipe.')
  }
  const fallbackValues = id === fallback ? defaults : {}
  const values = Object.fromEntries(Object.entries(operation.parameters).flatMap(([name, spec]) => {
    const value: unknown = Object.hasOwn(parameters, name) ? parameters[name] : fallbackValues[name] ?? spec.default
    if (value === undefined && !spec.required) return []
    if (!bounded(spec, value)) fail('INVALID_PARAMETERS', `Parameter ${name}: supply ${parameterRequirement(spec)} in params.`)
    return [[name, value]]
  }))
  return {
    operation, definitions, pack,
    job: { selection: { recipe, recipePack, assetSnapshotDigest, params: supplied }, fallback,
      builtinDigest: builtinAssetSnapshotDigest, assetSnapshotDigest: assetSnapshotDigest ?? builtinAssetSnapshotDigest,
      recipeSha256: pack?.selected.sha256 ?? builtinAssetSnapshotDigest, algorithm: id, values },
  }
}
