/** Resolve a QGIS recipe and pin its checked data before starting a sandbox. */
import { createHash, createPublicKey, verify } from 'node:crypto'
import { constants, readFileSync } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AssetSnapshot, RecipeParameter, RecipeValue } from '@deepseek-ai/dsh-gis-asset-registry'

type Format = 'gpkg' | 'tif'
type DirectoryFile = {
  format: Format | 'json'
} & ({ required: true } | { required: false; when: string })

interface AlgorithmParameters {
  input: Format
  overlay?: string
  engine?: 'hydrology'
  parameters: Readonly<Record<string, RecipeParameter>>
}

type Algorithm = AlgorithmParameters & (
  { output_mode?: 'single'; output: Format } |
  { output_mode: 'directory'; outputs: Readonly<Record<string, DirectoryFile>> }
)

const file = fileURLToPath(new URL('./recipes.json', import.meta.url))
const definition = readFileSync(file)
const core = new Map(Object.entries(JSON.parse(definition.toString('utf8')) as Record<string, Algorithm>))
const catalogDirectory = new URL(import.meta.url.endsWith('/recipes.ts')
  ? '../../../../lib/qgis/recipes/' : './qgis/recipes/', import.meta.url)
const catalogFile = fileURLToPath(new URL('processing-recipes.json', catalogDirectory))
const catalog = readFileSync(catalogFile)
const signature: unknown = JSON.parse(readFileSync(new URL('processing-recipes.signature.json', catalogDirectory), 'utf8'))
/** The provider trusts this Ed25519 SPKI only for the shipped Processing catalog. */
export const recipePublisher = 'MCowBQYDK2VwAyEACscY9Q4oa0xQW5MzkfKEFYS8PgKDxJC4Fp90mzRM2TU='
const catalogKey = createPublicKey({
  key: Buffer.from(recipePublisher, 'base64'),
  type: 'spki', format: 'der',
})
if (!record(signature) || signature.algorithm !== 'Ed25519' || typeof signature.signature !== 'string'
  || !/^[a-f0-9]{128}$/u.test(signature.signature)
  || !verify(null, catalog, catalogKey, Buffer.from(signature.signature, 'hex'))) {
  throw failure('ASSET_SNAPSHOT_DRIFT', 'The distributed QGIS recipe catalog signature is invalid')
}
const extended = Object.entries(JSON.parse(catalog.toString('utf8')) as Record<string, Algorithm>)
if (extended.some(([id]) => core.has(id))) {
  throw failure('ASSET_SNAPSHOT_DRIFT', 'The distributed QGIS recipe catalog overlaps the core algorithms')
}
const algorithms = new Map([...core, ...extended])
const historicalDigests = new Set([
  '16d6f615a9c3502b2b30676ba6ccaee2260a5a8d287018a23629862dd63e88cf',
  'cb926b64a2cf7f89c4214ff3c160960e17d33f27fc808bf31f330849c294e97e',
])

/** Fixed algorithm identifiers available to the builtin and registry recipes. */
export const processingAlgorithms = Object.freeze([...algorithms.keys()])

/** Core algorithm identifiers that use the builtin catalog digest. */
export const coreProcessingAlgorithms = Object.freeze([...core.keys()])

/** Parameter names available to the model for core and distributed recipes. */
export const processingParameters = [...algorithms].flatMap(([id, spec]) => {
  const names = Object.keys(spec.parameters).filter(name => name !== 'ALL_PARTS')
  return names.length ? [id + ' (' + names.join(', ') + ')'] : []
}).join(', ')

/** Digest of the packaged builtin recipe family, verified independently by the worker. */
export const builtinAssetSnapshotDigest = sha256(definition)

/** Digest of the signed distributed recipe family, verified independently by the worker. */
export const extendedAssetSnapshotDigest = sha256(catalog)

const digest = /^[a-f0-9]{64}$/u
const assetId = /^[a-z0-9][a-z0-9_-]{0,63}$/u
const layerId = /^[A-Za-z][A-Za-z0-9_]{0,62}$/u
const legacyKeys = ['algorithmId', 'input', 'output', 'layer', 'allParts']
const keys = new Set([...legacyKeys, 'overlay', 'overlayLayer', 'recipeId', 'parameters', 'assetSnapshotDigest'])

/** Refusal carrying a stable tool diagnostic code. */
export function failure(code: string, message: string, cause?: unknown): Error {
  return Object.assign(new Error(`${code}: ${message}`, { cause }), { code })
}

/** SHA-256 of exact staged bytes. */
function sha256(bytes: string | Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function record(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === null || prototype === Object.prototype
}

function dataPath(value: unknown, format?: Format): string {
  if (typeof value !== 'string' || !value || Buffer.byteLength(value) > 1024
    || !value.split('/').every(part => /^[\p{L}\p{N}_ .-]+$/u.test(part) && part.trim() === part
      && part !== '.' && !part.endsWith('.') && Buffer.byteLength(part) <= 255
      && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(part))) {
    throw failure('PATH_DENIED', 'Use a bounded Session-relative path')
  }
  if (format && !(format === 'gpkg' ? /\.gpkg$/iu : /\.tiff?$/iu).test(extname(value))) {
    throw failure('FORMAT_UNSUPPORTED', format === 'gpkg' ? 'Use a GeoPackage path' : 'Use a GeoTIFF path')
  }
  return value
}

function layer(value: unknown): string {
  if (typeof value !== 'string' || !layerId.test(value)) throw failure('INVALID_ARGUMENT', 'Use an explicit GeoPackage layer')
  return value
}

function bounded(spec: RecipeParameter, value: unknown): value is RecipeValue {
  switch (spec.type) {
    case 'boolean': return typeof value === 'boolean'
    case 'string': {
      if (typeof value !== 'string' || !value.isWellFormed()) return false
      // The Python worker measures string bounds in Unicode code points.
      const length = Array.from(value).length
      return length >= spec.minLength && length <= spec.maxLength
    }
    case 'integer':
    case 'number': return typeof value === 'number' && Number.isFinite(value)
      && (spec.type !== 'integer' || Number.isSafeInteger(value)) && value >= spec.min && value <= spec.max
  }
}

function applySafetyCeilings(algorithmId: string, algorithm: Algorithm, values: Record<string, unknown>) {
  if (Object.keys(values).some(key => !Object.hasOwn(algorithm.parameters, key))) {
    throw failure('INVALID_PARAMETERS', 'The algorithm does not admit this parameter')
  }
  return Object.fromEntries(Object.entries(algorithm.parameters).map(([name, spec]) => {
    const value = Object.hasOwn(values, name) ? values[name] : spec.default
    if (!bounded(spec, value) || (name === 'TARGET_CRS' && (typeof value !== 'string' || !/^EPSG:[1-9][0-9]{0,5}$/u.test(value)))
      || (algorithmId === 'native:centroids' && value !== false)) {
      throw failure('INVALID_PARAMETERS', `Missing or unsafe QGIS parameter ${name}`)
    }
    return [name, value]
  }))
}

/** @param path - Canonical file in a verified store.
 * @param limit - Maximum file size in bytes.
 * @returns Bounded contents from a single regular file.
 */
export async function assetBytes(path: string, limit: number): Promise<Buffer> {
  if (await realpath(path) !== path) throw failure('ASSET_SNAPSHOT_DRIFT', 'Snapshot file path is not canonical')
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) {
      throw failure('ASSET_SNAPSHOT_DRIFT', 'Snapshot file exceeds its budget or is linked')
    }
    const bytes = Buffer.alloc(stat.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    if (offset !== stat.size) throw failure('ASSET_SNAPSHOT_DRIFT', 'Snapshot file changed during staging')
    return bytes.subarray(0, offset)
  } finally {
    await handle.close()
  }
}

async function resolveRegistry(root: string, snapshotDigest: string, recipeId: string, algorithmId: string, values: unknown) {
  // The registry peer is needed only for deployments that enable hot-plug recipes.
  const registry = await import('@deepseek-ai/dsh-gis-asset-registry').catch((cause: unknown) => {
    throw failure('BACKEND_UNAVAILABLE', 'Install the GIS asset registry to use recipe packs', cause)
  })
  const resolver = await registry.AssetSnapshotResolver.open(root, snapshotDigest)
  const resolved = await resolver.resolveRecipe(recipeId)
  if (resolved.assetSnapshotDigest !== snapshotDigest || resolved.source !== 'snapshot'
    || resolved.recipe.engine !== 'qgis-processing' || resolved.recipe.algorithm !== algorithmId) {
    throw failure('CAPABILITY_NOT_APPROVED', 'Recipe does not declare the selected QGIS algorithm')
  }
  const directory = join(root, 'snapshots', snapshotDigest)
  const index = await assetBytes(join(directory, 'snapshot.json'), 32 * 2 ** 20)
  // The resolver verified the index on open. Recheck the copy that will cross into the worker.
  const snapshot = JSON.parse(index.toString('utf8')) as AssetSnapshot
  if (snapshot.assetSnapshotDigest !== snapshotDigest
    || sha256(JSON.stringify({ schemaVersion: snapshot.schemaVersion, activePacks: snapshot.activePacks }) + '\n') !== snapshotDigest
    || !index.equals(Buffer.from(JSON.stringify(snapshot) + '\n'))) {
    throw failure('ASSET_SNAPSHOT_DRIFT', 'Snapshot index changed during staging')
  }
  const filename = recipeId + '.json'
  const pack = snapshot.activePacks.find(pack => pack.kind === 'recipe'
    && pack.files.some(entry => entry.path === filename && entry.sha256 === resolved.sha256))
  if (!pack) throw failure('ASSET_SNAPSHOT_DRIFT', 'Recipe is absent from the verified index')
  const recipe = await assetBytes(join(directory, 'assets', pack.packId, filename), 8 * 2 ** 20)
  if (sha256(recipe) !== resolved.sha256) throw failure('ASSET_SNAPSHOT_DRIFT', 'Recipe changed during staging')
  const module = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-gis-asset-registry/package.json'))
  const python = join(dirname(module), 'host', 'resolver.py')
  const parameters = registry.validateRecipeParameters(resolved.recipe, values)
  return { index, recipe, recipeSha256: resolved.sha256, packId: pack.packId, python, parameters, schema: resolved.recipe.parameters }
}

const customKeys = new Set(['algorithmId', 'extension_id', 'snapshot_id', 'input', 'layer', 'output', 'parameters'])

/** @param args - Raw tool arguments.
 * @returns Confined vector paths and the required immutable selection, or undefined for ordinary recipes.
 */
export function customSelection(args: unknown) {
  if (!record(args) || (args.algorithmId !== 'qgis_script' && args.algorithmId !== 'qgis_model')) return
  const { algorithmId, extension_id, snapshot_id } = args
  if (Object.keys(args).some(key => !customKeys.has(key)) || typeof extension_id !== 'string'
    || !/^[a-z][a-z0-9_-]{0,95}$/u.test(extension_id) || typeof snapshot_id !== 'string' || !digest.test(snapshot_id)) {
    throw failure('INVALID_ARGUMENT', 'Select an active Processing extension by ID and exact snapshot SHA-256')
  }
  const input = dataPath(args.input, 'gpkg')
  const output = dataPath(args.output, 'gpkg')
  if (input === output) throw failure('OUTPUT_EXISTS', 'Choose a separate destination')
  const values = Object.hasOwn(args, 'parameters') ? args.parameters : {}
  if (!record(values)) throw failure('INVALID_PARAMETERS', 'Use a parameter object')
  const distance = algorithms.get('native:buffer')?.parameters.DISTANCE
  const parameters = applySafetyCeilings(algorithmId, {
    input: 'gpkg', output: 'gpkg', parameters: algorithmId === 'qgis_script' && distance ? { DISTANCE: distance } : {},
  }, values)
  return { input, output, inputLayer: layer(args.layer), algorithmId, extension_id, snapshot_id, parameters }
}

/** Build one invocation from an exact snapshot, validated paths and bounded parameters.
 * @param args - Untrusted tool arguments.
 * @param registryRoot - Deployment-owned registry root when packs are enabled.
 * @returns Data and hashes to recheck inside the worker.
 */
export async function resolveProcessingRecipe(args: unknown, registryRoot?: string) {
  if (!record(args) || Object.keys(args).some(key => !keys.has(key))) {
    throw failure('INVALID_ARGUMENT', 'Supply only declared QGIS Processing fields')
  }
  if (typeof args.assetSnapshotDigest === 'string' && historicalDigests.has(args.assetSnapshotDigest)) {
    throw failure('APPROVAL_REQUIRED', 'Reapprove the Processing recipe with its current snapshot digest')
  }
  const { algorithmId } = args
  const algorithm = typeof algorithmId === 'string' ? algorithms.get(algorithmId) : undefined
  if (typeof algorithmId !== 'string' || !algorithm) throw failure('CAPABILITY_NOT_APPROVED', 'Undeclared QGIS algorithm')
  const legacy = algorithmId === 'native:centroids' && Object.keys(args).length === legacyKeys.length
    && legacyKeys.every(key => Object.hasOwn(args, key)) && args.allParts === false
  const snapshot = legacy ? builtinAssetSnapshotDigest : args.assetSnapshotDigest
  if (typeof snapshot !== 'string' || !digest.test(snapshot)) {
    throw failure('ASSET_SNAPSHOT_DRIFT', 'Supply the exact recipe snapshot SHA-256')
  }
  const recipeId = args.recipeId
  if (recipeId !== undefined && (typeof recipeId !== 'string' || !assetId.test(recipeId))) {
    throw failure('INVALID_ARGUMENT', 'Use a valid recipe ID')
  }
  const coreRecipe = core.has(algorithmId)
  const catalogDigest = coreRecipe ? builtinAssetSnapshotDigest : extendedAssetSnapshotDigest
  const distributed = snapshot === builtinAssetSnapshotDigest || snapshot === extendedAssetSnapshotDigest
  if (recipeId === undefined ? snapshot !== catalogDigest : distributed) {
    throw failure('ASSET_SNAPSHOT_DRIFT', 'Snapshot digest and recipe origin disagree')
  }
  if (Object.hasOwn(args, 'allParts') && (!legacy && (algorithmId !== 'native:centroids' || args.allParts !== false))) {
    throw failure('INVALID_PARAMETERS', 'allParts is only supported as false for centroids')
  }
  const input = dataPath(args.input, algorithm.input)
  const output = dataPath(args.output, algorithm.output_mode === 'directory' ? undefined : algorithm.output)
  if (algorithm.input === 'tif' && Object.hasOwn(args, 'layer')) throw failure('INVALID_ARGUMENT', 'A raster has no layer argument')
  const inputLayer = algorithm.input === 'gpkg' ? layer(args.layer) : undefined
  if (!algorithm.overlay && (Object.hasOwn(args, 'overlay') || Object.hasOwn(args, 'overlayLayer'))) {
    throw failure('INVALID_ARGUMENT', 'This algorithm does not accept an overlay')
  }
  const overlay = algorithm.overlay ? { path: dataPath(args.overlay, 'gpkg'), layer: layer(args.overlayLayer) } : undefined
  if (input === output || overlay?.path === output || (algorithm.output_mode === 'directory'
    && (input.startsWith(output + '/') || overlay?.path.startsWith(output + '/')))) {
    throw failure('OUTPUT_EXISTS', 'Choose a separate destination')
  }
  const supplied = Object.hasOwn(args, 'parameters') ? args.parameters : {}
  if (!record(supplied)) throw failure('INVALID_PARAMETERS', 'Use a parameter object')
  let pack
  if (recipeId !== undefined) {
    if (!registryRoot) throw failure('ASSET_SNAPSHOT_DRIFT', 'No asset registry is configured for this deployment')
    try {
      pack = await resolveRegistry(registryRoot, snapshot, recipeId, algorithmId, supplied)
    } catch (cause) {
      const code = record(cause) || cause instanceof Error ? (cause as { code?: unknown }).code : undefined
      if (typeof code === 'string' && ['INVALID_PARAMETERS', 'CAPABILITY_NOT_APPROVED', 'BACKEND_UNAVAILABLE'].includes(code)) throw cause
      throw failure('ASSET_SNAPSHOT_DRIFT', 'Recipe snapshot could not be verified', cause)
    }
    if (Object.keys(pack.schema).some(key => !Object.hasOwn(algorithm.parameters, key))) {
      throw failure('INVALID_PARAMETERS', 'The recipe declares a parameter outside the safe QGIS set')
    }
  }
  const parameters = applySafetyCeilings(algorithmId, algorithm, pack?.parameters ?? supplied)
  const base = { algorithmId, input, inputLayer, output, overlay, parameters, pack, recipeId, assetSnapshotDigest: snapshot,
    sourceName: 'source.' + algorithm.input, recipeSha256: pack?.recipeSha256 ?? snapshot,
    resources: [file, ...(!coreRecipe ? [catalogFile] : []), ...(pack ? [pack.python] : []),
      ...(algorithm.engine === 'hydrology' ? [fileURLToPath(new URL('./hydrology.py', import.meta.url))] : [])] }
  if (algorithm.output_mode === 'directory') {
    const directoryFiles = Object.entries(algorithm.outputs)
      .filter(([, entry]) => entry.required || parameters[entry.when] === true)
      .map(([relativePath, entry]) => ({ relativePath, format: entry.format }))
    return { ...base, outputName: undefined, directoryFiles }
  }
  return { ...base, outputName: 'result.' + algorithm.output, directoryFiles: undefined }
}
