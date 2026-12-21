/** Validate the official GIS domain and asset inventories and their physical payloads. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createPublicKey, verify } from 'node:crypto'
import { lstat, readdir } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { libraryAssets, parseLibraryTemplate } from '../packages/gis/asset-registry/src/library-templates.ts'
import { hostPython, sanitizeAsset } from '../packages/gis/asset-registry/src/sanitize.ts'
import { readBytes, requireDirectory } from '../packages/gis/asset-registry/src/storage.ts'
import { fields, indexLimit, isDigest, isPackId, isPathSegment, isVersion, sha256 } from '../packages/gis/asset-registry/src/validation.ts'
import { recipePublisher } from '../packages/gis/ext-qgis-processing/src/recipes.ts'
import { validRulePack } from '../packages/gis/map-compliance/src/rules.ts'

const qgisWorkers = fileURLToPath(new URL('../packages/gis/qgis-studio/workers/', import.meta.url))
const registryHost = fileURLToPath(new URL('../packages/gis/asset-registry/host/', import.meta.url))
const compiler = fileURLToPath(new URL('../packages/gis/bundle-manifest/compile.mjs', import.meta.url))
const checkQgisXml = `import sys
sys.path.insert(0, sys.argv[1])
from resolve_assets import checked_xml
checked_xml(sys.stdin.buffer.read(), sys.argv[3])
`

function parseJson(bytes: Buffer): unknown {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
}

async function* filesIn(root: string, prefix = ''): AsyncGenerator<string> {
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const path = prefix + entry.name
    if (entry.isDirectory()) yield* filesIn(root, path + '/')
    else {
      assert(entry.isFile(), `Expected a regular library file at ${path}`)
      yield path
    }
  }
}

function verifyRecipeCatalog(entry: Record<string, unknown>, payloads: ReadonlyMap<string, Buffer>) {
  const key = entry.signingKey
  assert(fields(key, ['algorithm', 'publicKeySpkiBase64', 'fingerprintSha256']) && key.algorithm === 'Ed25519'
    && typeof key.publicKeySpkiBase64 === 'string' && isDigest(key.fingerprintSha256), 'Invalid recipe signing key')
  assert.equal(key.publicKeySpkiBase64, recipePublisher, 'Untrusted recipe signing key')
  const spki = Buffer.from(key.publicKeySpkiBase64, 'base64')
  assert.equal(spki.toString('base64'), key.publicKeySpkiBase64, 'Noncanonical recipe signing key')
  assert.equal(sha256(spki), key.fingerprintSha256, 'Recipe key fingerprint differs')
  const publicKey = createPublicKey({ key: spki, type: 'spki', format: 'der' })
  assert.equal(publicKey.asymmetricKeyType, 'ed25519')
  const catalog = payloads.get('qgis/recipes/processing-recipes.json')
  const signatureFile = payloads.get('qgis/recipes/processing-recipes.signature.json')
  assert(catalog && signatureFile && payloads.size === 2, 'Expected the recipe catalog and its detached signature')
  const signature = parseJson(signatureFile)
  assert(fields(signature, ['algorithm', 'signature']) && signature.algorithm === 'Ed25519'
    && typeof signature.signature === 'string' && /^[a-f0-9]{128}$/u.test(signature.signature), 'Invalid recipe signature')
  assert(verify(null, catalog, publicKey, Buffer.from(signature.signature, 'hex')), 'Recipe signature differs')
  const recipes = parseJson(catalog)
  assert(recipes && typeof recipes === 'object' && !Array.isArray(recipes) && Number.isSafeInteger(entry.recipeCount)
    && Object.keys(recipes).length === entry.recipeCount, 'Recipe count differs')
}

async function verifyTemplate(path: string, absolute: string, bytes: Buffer) {
  assert.equal((await lstat(absolute)).mode & 0o111, 0, `Executable template ${path}`)
  const extension = extname(path)
  if (extension === '.qml' || extension === '.qpt') {
    // Apply the same QGIS-specific XML restrictions used before loading a snapshot document.
    execFileSync(hostPython(), ['-I', '-B', '-c', checkQgisXml, qgisWorkers, registryHost, extension.slice(1)],
      { input: bytes, stdio: ['pipe', 'pipe', 'pipe'], timeout: 15_000 })
    return
  }
  await sanitizeAsset(path, bytes)
  if (extension === '.json') assert(validRulePack(parseJson(bytes)), `Invalid rule template ${path}`)
}

/** Verify physical file coverage, expected bytes, and admission of data-only templates.
 * @param root - GIS library directory containing index.json.
 * @param entries - Parsed physical asset records from the index.
 */
export async function verifyGisLibraryFiles(root: string, entries: readonly unknown[]): Promise<void> {
  await requireDirectory(root)
  assert(entries.length > 0, 'Empty GIS library index')
  const ids = new Set<string>()
  const paths = new Set<string>()
  const disk = new Set<string>()
  for await (const path of filesIn(root)) disk.add(path)
  disk.delete('index.json')

  for (const entry of entries) {
    assert(entry && typeof entry === 'object' && 'id' in entry && isPackId(entry.id) && 'kind' in entry,
      'Invalid GIS library entry')
    const { id, kind } = entry
    assert(!ids.has(id), `Duplicate library ID ${id}`)
    ids.add(id)
    let prefixes: string[]
    switch (kind) {
      case 'extension':
        assert(fields(entry, ['id', 'kind', 'version', 'files'])
          && 'version' in entry && isVersion(entry.version), `Invalid extension ${id}`)
        prefixes = ['operators', 'codecs', 'qgis'].map(dir => `${dir}/${id}/`)
        break
      case 'codec':
        assert(fields(entry, ['id', 'kind', 'files']), `Invalid codec ${id}`)
        prefixes = [`codecs/${id}/`]
        break
      case 'qgis-recipes':
        assert(fields(entry, ['id', 'kind', 'recipeCount', 'signingKey', 'files']), `Invalid recipe catalog ${id}`)
        prefixes = ['qgis/recipes/']
        break
      case 'template':
        parseLibraryTemplate(entry)
        prefixes = ['assets/']
        break
      default:
        throw new Error(`Unknown library asset kind for ${id}`)
    }
    assert('files' in entry && Array.isArray(entry.files) && entry.files.length > 0, `Missing file list for ${id}`)
    const payloads = new Map<string, Buffer>()
    for (const file of entry.files as readonly unknown[]) {
      assert(fields(file, ['path', 'sha256', 'size']) && typeof file.path === 'string'
        && file.path.split('/').every(isPathSegment) && isDigest(file.sha256)
        && typeof file.size === 'number' && Number.isSafeInteger(file.size) && file.size >= 0,
      `Invalid file record for ${id}`)
      const path = file.path
      const normalized = path.toLowerCase()
      assert(prefixes.some(prefix => path.startsWith(prefix)), `Invalid asset location ${path}`)
      assert(!paths.has(normalized), `Duplicate library path ${path}`)
      paths.add(normalized)
      assert(disk.delete(path), `Missing indexed library file ${path}`)
      const absolute = join(root, path)
      const bytes = await readBytes(absolute, file.size, path)
      assert(bytes.length === file.size && sha256(bytes) === file.sha256, `Indexed bytes differ for ${path}`)
      payloads.set(path, bytes)
      if (kind === 'template') await verifyTemplate(path, absolute, bytes)
    }
    if (kind === 'extension') {
      const prefix = prefixes.find(candidate => payloads.has(candidate + 'descriptor.json'))
      const descriptor = prefix && payloads.get(prefix + 'descriptor.json')
      assert(prefix && descriptor && payloads.has(prefix + 'demo.json') && [...payloads.keys()].every(path => path.startsWith(prefix)),
        `Extension ${id} needs one directory with a descriptor and demo`)
      const metadata = parseJson(descriptor)
      assert(metadata && typeof metadata === 'object' && 'extension_id' in metadata && metadata.extension_id === id
        && 'version' in metadata && 'version' in entry && metadata.version === entry.version,
      `Extension metadata differs for ${id}`)
    }
    if (kind === 'qgis-recipes' && fields(entry, ['id', 'kind', 'recipeCount', 'signingKey', 'files'])) {
      verifyRecipeCatalog(entry, payloads)
    }
  }
  assert.equal(disk.size, 0, `Unindexed library files: ${[...disk].sort().join(', ')}`)
}

/** Verify catalog domains, pinned asset records and all files in the shipped library.
 * @param root - GIS library directory containing index.json.
 */
export async function verifyGisLibrary(root: string): Promise<void> {
  await requireDirectory(root)
  const index = parseJson(await readBytes(join(root, 'index.json'), indexLimit))
  const assets = libraryAssets(index)
  assert(index && typeof index === 'object' && 'domains' in index, 'Missing GIS library domains')
  const expected = parseJson(execFileSync(process.execPath, [compiler, '--library-index'],
    { maxBuffer: indexLimit, timeout: 15_000, windowsHide: true }))
  assert(fields(expected, ['schemaVersion', 'assets', 'domains']), 'Invalid compiled GIS library index')
  assert(isDeepStrictEqual(index.domains, expected.domains), 'GIS library domains differ from catalog and packs')
  assert(isDeepStrictEqual(assets, expected.assets), 'GIS library assets differ from the pinned inventory')
  assert(fields(index, ['schemaVersion', 'assets', 'domains']), 'Unexpected GIS library index fields')
  await verifyGisLibraryFiles(root, assets)
}
