/** Read verified official templates without opening a writable registry. */
import { basename, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AssetRegistryError } from './errors.ts'
import type { LibraryTemplateEntry } from './schema.ts'
import { readBytes, requireDirectory } from './storage.ts'
import { fields, fileLimit, indexLimit, isDigest, isPackId, isPathSegment, isVersion, sha256 } from './validation.ts'

/** One verified template and the metadata needed to stage it for registry import. */
export interface ResolvedLibraryTemplate {
  readonly templateId: string
  readonly version: string
  readonly kind: LibraryTemplateEntry['packKind']
  readonly filename: string
  readonly sha256: string
  readonly bytes: Buffer
}

/** Read the versioned asset list while allowing additional top-level catalogs.
 * @param value - Parsed library index JSON.
 * @returns The entries from the asset list.
 */
export function libraryAssets(value: unknown): readonly unknown[] {
  if (!value || typeof value !== 'object' || !('schemaVersion' in value) || value.schemaVersion !== 1
    || !('assets' in value) || !Array.isArray(value.assets)) throw new Error('Invalid GIS library index.')
  return value.assets
}

/** Check the fields that select an official data-only file and its expected bytes.
 * @param value - Candidate template entry.
 * @returns The verified template metadata.
 */
export function parseLibraryTemplate(value: unknown): LibraryTemplateEntry {
  if (!fields(value, ['id', 'kind', 'version', 'packKind', 'files']) || value.kind !== 'template'
    || !isPackId(value.id) || !isVersion(value.version) || !Array.isArray(value.files) || value.files.length !== 1) {
    throw new Error('Invalid library template entry.')
  }
  const file: unknown = value.files[0]
  if (!fields(file, ['path', 'sha256', 'size']) || typeof file.path !== 'string'
    || !isDigest(file.sha256) || typeof file.size !== 'number'
    || !Number.isSafeInteger(file.size) || file.size < 1 || file.size > fileLimit) {
    throw new Error('Invalid library template file.')
  }
  const filename = basename(file.path)
  const extension = extname(filename)
  if (!isPathSegment(filename) || file.path !== `assets/${value.id}${extension}`) {
    throw new Error('Invalid library template path.')
  }
  const kind = value.packKind
  if (!((kind === 'template' && (extension === '.qml' || extension === '.qpt'))
    || (kind === 'symbol-pack' && extension === '.svg') || (kind === 'rule-pack' && extension === '.json'))) {
    throw new Error('Library template format does not match its pack kind.')
  }
  return { id: value.id, kind: 'template', version: value.version, packKind: kind,
    files: [{ path: file.path, sha256: file.sha256, size: file.size }] }
}

/** Read one data template from the shipped library using its indexed byte length and SHA-256.
 * @param templateId - Official template ID in the library index.
 * @returns Verified bytes and import metadata. Each read returns a fresh buffer.
 */
export async function readLibraryTemplate(templateId: string): Promise<ResolvedLibraryTemplate> {
  if (!isPackId(templateId)) throw new AssetRegistryError('INVALID_SCHEMA', 'Use a valid template ID.')
  const directory = fileURLToPath(new URL(import.meta.url.endsWith('/library-templates.ts')
    ? '../../../../lib/' : './official-library/', import.meta.url))
  const assets = join(directory, 'assets')
  try {
    await requireDirectory(directory)
    const index = await readBytes(join(directory, 'index.json'), indexLimit)
    const matches = libraryAssets(JSON.parse(index.toString('utf8'))).filter(entry =>
      !!entry && typeof entry === 'object' && 'kind' in entry && entry.kind === 'template'
      && 'id' in entry && entry.id === templateId)
    if (matches.length === 0) {
      throw new AssetRegistryError('NOT_FOUND', 'Official template was not found.', templateId)
    }
    if (matches.length !== 1) throw new Error('Duplicate library asset ID.')
    const { version, packKind, files: [file] } = parseLibraryTemplate(matches[0])
    await requireDirectory(assets)
    const bytes = await readBytes(join(directory, file.path), file.size)
    if (bytes.length !== file.size || sha256(bytes) !== file.sha256) {
      throw new Error('Library template bytes differ from the index.')
    }
    return { templateId, version, kind: packKind, filename: basename(file.path), sha256: file.sha256, bytes }
  } catch (error) {
    if (error instanceof AssetRegistryError && error.code === 'NOT_FOUND') throw error
    throw new AssetRegistryError('INTEGRITY_ERROR', 'Official template failed verification.', templateId, { cause: error })
  }
}
