/** Resolve data-only selections against the shipped numeric SQL parameters. */
import type { AssetSnapshot, RecipeParameter } from '@deepseek-ai/dsh-gis-asset-registry'
import { createHash } from 'node:crypto'
import { constants, readFileSync } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

type Bounds = readonly [min: number, max: number]
type Parameters = Readonly<Record<string, Bounds>>

const definitions = readFileSync(new URL('./recipes.json', import.meta.url))
const family = JSON.parse(definitions.toString('utf8')) as {
  engine: string
  operations: Record<string, Parameters>
}
const operations = new Map(Object.entries(family.operations))
const digestSyntax = /^[a-f0-9]{64}$/u
const assetId = /^[a-z0-9][a-z0-9_-]{0,63}$/u

/** Shipped paths copied to the isolated worker's read-only application directory. */
export const recipeResources = ['recipes.json', 'recipe_worker.py'].map(file => fileURLToPath(new URL(file, import.meta.url)))

/** SHA-256 of the shipped recipe catalog. */
export const builtinAssetSnapshotDigest = sha256(definitions)

/** Optional recipe selectors accepted by the existing query tool. */
export const recipeFields = {
  recipe: { type: 'string', description: 'Select a builtin recipe or an installed Recipe ID.' },
  recipePack: { type: 'string', description: 'Installed pack ID. Requires recipe and assetSnapshotDigest.' },
  assetSnapshotDigest: { type: 'string', description: 'Immutable Recipe snapshot SHA-256.' },
  params: { type: 'object', additionalProperties: true, description: [...operations].map(([id, spec]) =>
    id + ' (' + (Object.keys(spec).join(', ') || 'no additional parameters') + ')').join('. ') },
} as const

/** Optional receipt fields emitted for explicit Recipe calls. */
export const recipeReceiptFields = {
  recipeAlgorithm: { type: 'string' },
  assetSnapshotDigest: { type: 'string' },
  recipeSha256: { type: 'string' },
} as const

/** @param root - Deployment-owned optional registry root. @returns Whether the path is canonical. */
export function validRegistryRoot(root: string | undefined): boolean {
  return root === undefined || (isAbsolute(root) && root !== '/' && resolve(root) === root)
}

function fail(code: string, message: string): never {
  throw Object.assign(new Error(code + ': ' + message), { code })
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}

function constrained(spec: RecipeParameter, allowed: Bounds | undefined): boolean {
  return allowed !== undefined && spec.type === 'number' && spec.min >= allowed[0] && spec.max <= allowed[1]
}

async function readPinned(path: string, maxBytes: number): Promise<Buffer> {
  if (await realpath(path) !== path) fail('ASSET_SNAPSHOT_DRIFT', 'Snapshot path is not canonical.')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) fail('ASSET_SNAPSHOT_DRIFT', 'Invalid snapshot file.')
    const bytes = Buffer.alloc(stat.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    if (offset !== stat.size) fail('ASSET_SNAPSHOT_DRIFT', 'Snapshot file size changed.')
    return bytes.subarray(0, offset)
  } finally {
    await file.close()
  }
}

async function pinnedRecipe(root: string, digest: string, packId: string, recipeId: string) {
  const registry = await import('@deepseek-ai/dsh-gis-asset-registry').catch(() =>
    fail('BACKEND_UNAVAILABLE', 'Install the GIS asset registry to use Recipe packs.'))
  try {
    const resolver = await registry.AssetSnapshotResolver.open(root, digest)
    const selected = await resolver.resolveRecipe(recipeId)
    const directory = join(root, 'snapshots', digest)
    const index = await readPinned(join(directory, 'snapshot.json'), 8 * 2 ** 20)
    const snapshot = JSON.parse(index.toString('utf8')) as AssetSnapshot
    const canonical = JSON.stringify({ schemaVersion: 1, activePacks: snapshot.activePacks }) + '\n'
    const filename = recipeId + '.json'
    const pack = snapshot.activePacks.find(item => item.packId === packId && item.kind === 'recipe')
    const entry = pack?.files.find(file => file.path === filename)
    if (selected.source !== 'snapshot' || selected.assetSnapshotDigest !== digest || snapshot.assetSnapshotDigest !== digest
      || sha256(canonical) !== digest || !index.equals(Buffer.from(JSON.stringify(snapshot) + '\n'))
      || !entry || entry.sha256 !== selected.sha256) fail('ASSET_SNAPSHOT_DRIFT', 'Recipe does not match the pinned pack.')
    if (pack?.files.some(file => !/^[a-z0-9][a-z0-9_-]{0,63}[.]json$/u.test(file.path))) {
      fail('INVALID_PARAMETERS', 'SQL Recipe packs must contain only root Recipe manifests.')
    }
    const bytes = await readPinned(join(directory, 'assets', packId, filename), 65536)
    if (bytes.length !== entry.size || sha256(bytes) !== selected.sha256) fail('ASSET_SNAPSHOT_DRIFT', 'Recipe bytes changed.')
    const python = fileURLToPath(new URL('./host/resolver.py', import.meta.resolve('@deepseek-ai/dsh-gis-asset-registry/package.json')))
    return { selected, validate: registry.validateRecipeParameters, index, bytes, python }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'INVALID_PARAMETERS') throw error
    if (error instanceof registry.AssetRegistryError && error.code === 'INVALID_SCHEMA') {
      fail('INVALID_PARAMETERS', 'Supply a data-only Recipe manifest.')
    }
    fail('ASSET_SNAPSHOT_DRIFT', 'Could not verify the pinned Recipe pack.')
  }
}

/** @param request - Original query fields. @param root - Optional trusted registry root.
 * @returns Recipe selection, worker identity and private staging inputs, or undefined for a legacy call.
 */
export async function resolveRecipe(request: object, root?: string) {
  const selection: Record<string, unknown> = Object.fromEntries(
    Object.entries(request).filter(([key]) => Object.hasOwn(recipeFields, key)),
  )
  if (Object.keys(selection).length === 0) return
  const { recipe, recipePack, assetSnapshotDigest, params = {} } = selection
  if (typeof recipe !== 'string' || !assetId.test(recipe)) fail('CAPABILITY_NOT_APPROVED', 'Select an approved recipe ID.')
  if (!record(params)) fail('INVALID_PARAMETERS', 'Supply an object with declared numeric parameters.')
  const supplied = { ...params }
  if (Object.hasOwn(selection, 'params')) selection.params = supplied
  let algorithm = recipe
  let pack
  if (Object.hasOwn(selection, 'recipePack')) {
    if (typeof recipePack !== 'string' || !assetId.test(recipePack)) fail('INVALID_PARAMETERS', 'Use a portable pack ID.')
    if (!root || typeof assetSnapshotDigest !== 'string' || !digestSyntax.test(assetSnapshotDigest)) {
      fail('ASSET_SNAPSHOT_DRIFT', 'Supply an exact digest for the configured registry.')
    }
    pack = await pinnedRecipe(root, assetSnapshotDigest, recipePack, recipe)
    if (pack.selected.recipe.engine !== family.engine) fail('CAPABILITY_NOT_APPROVED', 'Recipe belongs to another engine.')
    algorithm = pack.selected.recipe.algorithm
  } else if (Object.hasOwn(selection, 'assetSnapshotDigest') && assetSnapshotDigest !== builtinAssetSnapshotDigest) {
    fail('ASSET_SNAPSHOT_DRIFT', 'Builtin recipe digest differs.')
  }
  const allowed = operations.get(algorithm)
  if (!allowed) fail('CAPABILITY_NOT_APPROVED', 'Recipe selects an undeclared SQL template.')
  let values: Readonly<Record<string, unknown>> = supplied
  if (pack) {
    const manifest = pack.selected.recipe
    const specs = Object.entries(manifest.parameters)
    if (specs.length !== Object.keys(allowed).length
      || specs.some(([key, spec]) => !Object.hasOwn(allowed, key) || !constrained(spec, allowed[key]))) {
      fail('INVALID_PARAMETERS', 'Recipe must declare the template parameters within their approved bounds.')
    }
    try {
      values = pack.validate(manifest, supplied)
    } catch {
      fail('INVALID_PARAMETERS', 'Values must match the declared Recipe parameters.')
    }
  }
  if (Object.keys(values).length !== Object.keys(allowed).length || Object.entries(allowed).some(([name, [min, max]]) => {
    const value = Object.hasOwn(values, name) ? values[name] : undefined
    return typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max
  })) fail('INVALID_PARAMETERS', 'Use the exact bounded numeric parameters for the SQL template.')
  const { west, east, north, south } = values
  if (typeof west === 'number' && typeof east === 'number' && typeof south === 'number' && typeof north === 'number'
    && (west >= east || south >= north)) fail('INVALID_PARAMETERS', 'Use ordered bounding-box coordinates.')
  return {
    selection, pack,
    job: { recipeAlgorithm: algorithm, builtinDigest: builtinAssetSnapshotDigest,
      assetSnapshotDigest: pack?.selected.assetSnapshotDigest ?? builtinAssetSnapshotDigest,
      recipeSha256: pack?.selected.sha256 ?? builtinAssetSnapshotDigest, values },
  }
}

/** A recipe and its verified application and input files. */
export type ResolvedSelection = NonNullable<Awaited<ReturnType<typeof resolveRecipe>>>
