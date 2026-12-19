/** Select deployment-approved recipes and freeze the data the isolated worker will verify. */
import { createHash } from 'node:crypto'
import { constants, readFileSync } from 'node:fs'
import { open, readFile, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AssetSnapshot, RecipeParameter, RecipeValue } from '@deepseek-ai/dsh-gis-asset-registry'

type Specs = Readonly<Record<string, RecipeParameter>>
type Values = Record<string, RecipeValue>
type Registry = Pick<typeof import('@deepseek-ai/dsh-gis-asset-registry'), 'AssetSnapshotResolver' | 'validateRecipeParameters'>
const catalogBytes = readFileSync(new URL('./recipes.json', import.meta.url))
const catalog = new Map(Object.entries(JSON.parse(catalogBytes.toString('utf8')) as Record<string, Specs>))
const engine = 'pdal'
const legacyId = 'las_xyz_stats_v1'

const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
const digest = /^[a-f0-9]{64}$/u
const assetId = /^[a-z0-9][a-z0-9_-]{0,63}$/u

/** SHA-256 of the exact packaged recipe catalog. */
export const builtinAssetSnapshotDigest = sha(catalogBytes)

/** Optional recipe fields on the existing tool. */
export const recipeFields = {
  recipeId: { type: 'string', description: 'Builtin recipe or recipe ID in a pinned asset pack' },
  assetSnapshotDigest: { type: 'string', description: `Exact asset snapshot SHA-256. Builtin catalog: ${builtinAssetSnapshotDigest}.` },
  parameters: { type: 'object', additionalProperties: true,
    description: 'Bounded values for ' + [...catalog].map(([id, specs]) => {
      const names = Object.keys(specs)
      return names.length ? id + ' (' + names.join(', ') + ')' : id
    }).join(', ') },
} as const

/** Public recipe selection fields accepted by the adapter. */
export interface RecipeSelection {
  recipeId?: string | undefined
  assetSnapshotDigest?: string | undefined
  parameters?: object | undefined
}

/** Stable recipe diagnostic used by the native tool. */
export class RecipeError extends Error {
  constructor(readonly code: 'INVALID_PARAMETERS' | 'ASSET_SNAPSHOT_DRIFT' | 'CAPABILITY_NOT_APPROVED', cause?: unknown) {
    super(code + ': Choose an admitted recipe, its exact snapshot SHA-256 and declared parameter values.', { cause })
  }
}

function object(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function bounded(spec: RecipeParameter, value: unknown): value is RecipeValue {
  if (spec.type === 'boolean') return typeof value === 'boolean'
  if (spec.type === 'string') return typeof value === 'string' && /^[A-Za-z0-9_]+$/u.test(value)
    && value.length >= spec.minLength && value.length <= spec.maxLength
  return typeof value === 'number' && Number.isFinite(value)
    && (spec.type !== 'integer' || Number.isSafeInteger(value)) && value >= spec.min && value <= spec.max
}

async function readPinned(path: string, limit: number) {
  if (await realpath(path) !== path) throw new RecipeError('ASSET_SNAPSHOT_DRIFT')
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await fd.stat()
    if (!info.isFile() || info.nlink !== 1 || info.size > limit) throw new RecipeError('ASSET_SNAPSHOT_DRIFT')
    const buffer = Buffer.alloc(info.size + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await fd.read(buffer, offset, buffer.length - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    if (offset !== info.size) throw new RecipeError('ASSET_SNAPSHOT_DRIFT')
    return buffer.subarray(0, offset)
  } finally { await fd.close() }
}

async function installedRegistry() {
  const registry = await import('@deepseek-ai/dsh-gis-asset-registry')
  const manifest = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-gis-asset-registry/package.json'))
  return { registry, python: join(dirname(manifest), 'host', 'resolver.py') }
}

interface RegistryRuntime {
  registry: Registry
  python: string
}

/** @param selection - Tool selector and raw values.
 * @param root - Deployment-owned registry directory, if enabled.
 * @param loadRegistry - Resolve the registry peer in the current runtime.
 * @returns Worker inputs and the independently checkable recipe selection. */
export async function resolveRecipe(selection: RecipeSelection, root?: string,
  loadRegistry: () => Promise<RegistryRuntime> = installedRegistry) {
  const { assetSnapshotDigest = builtinAssetSnapshotDigest, recipeId = legacyId, parameters: supplied = {} } = selection
  const legacy = selection.assetSnapshotDigest === undefined && selection.parameters === undefined
    && recipeId === legacyId
  if (typeof assetSnapshotDigest !== 'string' || !digest.test(assetSnapshotDigest) || (!legacy && selection.assetSnapshotDigest === undefined)) {
    throw new RecipeError('ASSET_SNAPSHOT_DRIFT')
  }
  if (!object(supplied)) throw new RecipeError('INVALID_PARAMETERS')
  if (typeof recipeId !== 'string' || !assetId.test(recipeId)) throw new RecipeError('CAPABILITY_NOT_APPROVED')

  let algorithm = recipeId
  let resolved: Record<string, unknown> = supplied
  let schema: Specs = {}
  let recipeSha256 = builtinAssetSnapshotDigest
  let packId: string | undefined
  let resolverSha256: string | undefined
  const files: Record<string, Buffer> = { 'recipes.json': Buffer.from(catalogBytes) }
  if (assetSnapshotDigest !== builtinAssetSnapshotDigest) {
    if (selection.recipeId === undefined || !root || !isAbsolute(root) || resolve(root) !== root) {
      throw new RecipeError('ASSET_SNAPSHOT_DRIFT')
    }
    const pinned = await (async () => {
      try {
        const { registry, python } = await loadRegistry()
        const resolver = await registry.AssetSnapshotResolver.open(root, assetSnapshotDigest)
        const selected = await resolver.resolveRecipe(recipeId)
        if (selected.assetSnapshotDigest !== assetSnapshotDigest || selected.source !== 'snapshot') {
          throw new RecipeError('ASSET_SNAPSHOT_DRIFT')
        }
        const directory = join(root, 'snapshots', assetSnapshotDigest)
        const index = await readPinned(join(directory, 'snapshot.json'), 32 * 2 ** 20)
        const snapshot = JSON.parse(index.toString('utf8')) as AssetSnapshot
        if (snapshot.assetSnapshotDigest !== assetSnapshotDigest
          || sha(JSON.stringify({ schemaVersion: snapshot.schemaVersion, activePacks: snapshot.activePacks }) + '\n') !== assetSnapshotDigest
          || !index.equals(Buffer.from(JSON.stringify(snapshot) + '\n'))) throw new RecipeError('ASSET_SNAPSHOT_DRIFT')
        const filename = recipeId + '.json'
        const pack = snapshot.activePacks.find(entry => entry.kind === 'recipe'
          && entry.files.some(file => file.path === filename && file.sha256 === selected.sha256))
        if (!pack || !assetId.test(pack.packId)) throw new RecipeError('ASSET_SNAPSHOT_DRIFT')
        const recipe = await readPinned(join(directory, 'assets', pack.packId, filename), 8 * 2 ** 20)
        if (sha(recipe) !== selected.sha256) throw new RecipeError('ASSET_SNAPSHOT_DRIFT')
        return { selected, registry, index, recipe, packId: pack.packId, source: await readFile(python) }
      } catch (error) {
        throw new RecipeError('ASSET_SNAPSHOT_DRIFT', error)
      }
    })()
    if (pinned.selected.recipe.engine !== engine) throw new RecipeError('CAPABILITY_NOT_APPROVED')
    algorithm = pinned.selected.recipe.algorithm
    schema = pinned.selected.recipe.parameters
    try { resolved = pinned.registry.validateRecipeParameters(pinned.selected.recipe, supplied) }
    catch (error) { throw new RecipeError('INVALID_PARAMETERS', error) }
    recipeSha256 = pinned.selected.sha256
    packId = pinned.packId
    resolverSha256 = sha(pinned.source)
    files['asset-resolver.py'] = pinned.source
    files['snapshot.json'] = pinned.index
    files['recipe.json'] = pinned.recipe
  }
  const specs = catalog.get(algorithm)
  if (!specs) throw new RecipeError('CAPABILITY_NOT_APPROVED')
  if ([...Object.keys(schema), ...Object.keys(resolved)].some(key => !Object.hasOwn(specs, key))) {
    throw new RecipeError('INVALID_PARAMETERS')
  }
  const parameters: Values = Object.fromEntries(Object.entries(specs).map(([key, spec]) => {
    const value = Object.hasOwn(resolved, key) ? resolved[key] : spec.default
    if (!bounded(spec, value)) throw new RecipeError('INVALID_PARAMETERS')
    return [key, value]
  }))
  if (algorithm === 'las_range' && Number(parameters.min_z) >= Number(parameters.max_z)
    || algorithm === 'las_crop_reproject' && (Number(parameters.min_x) >= Number(parameters.max_x)
      || Number(parameters.min_y) >= Number(parameters.max_y))) throw new RecipeError('INVALID_PARAMETERS')
  const identity = { recipeId, algorithm, assetSnapshotDigest, recipeSha256 }
  return { legacy, identity, files, job: { ...identity, legacy, builtinDigest: builtinAssetSnapshotDigest,
    packId, resolverSha256, supplied, parameters } }
}

/** @param expected - Host-verified identity. @param observed - Worker-reported identity.
 * @returns Whether the isolated worker used the exact selected recipe. */
export function sameRecipe(expected: Awaited<ReturnType<typeof resolveRecipe>>['identity'], observed: unknown) {
  return object(observed) && observed.recipeId === expected.recipeId && observed.algorithm === expected.algorithm
    && observed.assetSnapshotDigest === expected.assetSnapshotDigest && observed.recipeSha256 === expected.recipeSha256
}

/** @param args - Caller-supplied tool arguments.
 * @returns Whether the request uses the adapter's declared fields and destination syntax. */
export function admittedRequest(args: unknown): boolean {
  const fields = ['recipeId', 'input', 'output']
  return object(args) && Object.keys(args).every(key => fields.includes(key) || Object.hasOwn(recipeFields, key))
    && typeof args.recipeId === 'string'
    && typeof args.input === 'string' && args.input.length <= 512
    && /^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.las$/u.test(args.input)
    && typeof args.output === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,79}$/u.test(args.output)
}
