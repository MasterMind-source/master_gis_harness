/** Validation and canonical encoding for digested GIS asset metadata. */
import { createHash } from 'node:crypto'
import { extname } from 'node:path'
import { AssetRegistryError } from './errors.ts'
import type { AssetFile, AssetPack, AssetPackInput, AssetPackKind, AssetSnapshot } from './types.ts'

const kinds: ReadonlySet<string> = new Set(['symbol-pack', 'rule-pack', 'dataset-profile', 'recipe', 'template'])
const extensions = new Set(['.json', '.yaml', '.yml', '.svg', '.xml', '.qml', '.sld', '.qpt', '.txt', '.md', '.csv', '.png', '.webp'])

/** Maximum admitted bytes per file. */
export const fileLimit = 8 * 1024 * 1024
/** Maximum total payload bytes per pack. */
export const packLimit = 64 * 1024 * 1024
/** Maximum declared files per pack. */
export const fileCountLimit = 512
/** Maximum active packs in one snapshot. */
export const activePackLimit = 128
/** Maximum bytes in a serialized snapshot index. */
export const indexLimit = 32 * 1024 * 1024

/** Match the declared fields of a schema object.
 * @param value - Candidate record.
 * @param keys - Exact own keys.
 * @returns Whether the record has those keys.
 */
export function fields(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

/** Check the digest spelling used for storage paths.
 * @param value - Candidate digest.
 * @returns Whether the value is lowercase SHA-256 hex.
 */
export function isDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

/** Check a portable pack ID.
 * @param value - Candidate ID.
 * @returns Whether the value can identify a pack and its storage directory.
 */
export function isPackId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value) && !deviceName(value)
}

/** Check a portable version distinct from a digest selector.
 * @param value - Candidate version.
 * @returns Whether the value can identify a version.
 */
export function isVersion(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._+-]{0,47}$/.test(value)
    && !value.endsWith('.') && !deviceName(value)
}

function deviceName(segment: string): boolean {
  return /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(segment)
}

/** Check one portable path component.
 * @param segment - Candidate component.
 * @returns Whether the component can resolve as a directory entry.
 */
export function isPathSegment(segment: string): boolean {
  return /^[a-z0-9_][a-z0-9_.-]{0,95}$/i.test(segment) && !segment.endsWith('.') && !deviceName(segment)
}

function validateFilePath(value: unknown): string {
  if (typeof value !== 'string' || value.length > 240 || !value.split('/').every(isPathSegment)) {
    throw new AssetRegistryError('INVALID_PATH', 'Use a portable path relative to the pack root.')
  }
  if (!extensions.has(extname(value).toLowerCase())) {
    throw new AssetRegistryError('UNSUPPORTED_FILE', 'This file extension is outside the asset allowlist.', value)
  }
  return value
}

function validatePaths(values: readonly unknown[]): string[] {
  if (values.length === 0 || values.length > fileCountLimit) {
    throw new AssetRegistryError('PACK_LIMIT', `Declare between 1 and ${fileCountLimit} files.`)
  }
  const paths = Array.from(values, validateFilePath)
  const spellings = new Map<string, string>()
  const entries = new Map<string, boolean>()
  for (const path of paths) {
    let prefix = ''
    for (const segment of path.split('/')) {
      prefix = prefix ? `${prefix}/${segment}` : segment
      const key = prefix.toLowerCase()
      const existing = spellings.get(key)
      const isFile = prefix === path
      if (existing !== undefined && (existing !== prefix || isFile || entries.get(key))) {
        throw new AssetRegistryError('INVALID_PATH', 'Asset paths collide.', path)
      }
      spellings.set(key, prefix)
      entries.set(key, isFile)
    }
  }
  return paths.sort()
}

function isKind(value: unknown): value is AssetPackKind {
  return typeof value === 'string' && kinds.has(value)
}

/** Validate the complete import declaration.
 * @param input - Candidate pack input.
 * @returns A checked input with paths in canonical order.
 */
export function parseInput(input: unknown): AssetPackInput {
  if (!fields(input, ['packId', 'version', 'kind', 'sourceDirectory', 'files'])
    || !isPackId(input.packId) || !isVersion(input.version) || !isKind(input.kind)
    || typeof input.sourceDirectory !== 'string' || !input.sourceDirectory || input.sourceDirectory.includes('\0')
    || !Array.isArray(input.files)) {
    throw new AssetRegistryError('INVALID_PACK', 'Supply a pack ID, version, supported kind, source directory and file list.')
  }
  return { packId: input.packId, version: input.version, kind: input.kind,
    sourceDirectory: input.sourceDirectory, files: validatePaths(input.files) }
}

/** Encode an ordered metadata object for storage and hashing.
 * @param value - Metadata with keys in schema order.
 * @returns A compact UTF-8 JSON line ending in LF.
 */
export function encode(value: object): Buffer {
  return Buffer.from(`${JSON.stringify(value)}\n`)
}

/** Hash exact file or metadata bytes.
 * @param bytes - Content to hash.
 * @returns Lowercase SHA-256 hex.
 */
export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Create the content-addressed pack index.
 * @param packId - Validated pack ID.
 * @param version - Validated version.
 * @param kind - Pack purpose.
 * @param files - File records in path order.
 * @returns The index with a digest over its canonical fields.
 */
export function packIndex(packId: string, version: string, kind: AssetPackKind, files: readonly AssetFile[]): AssetPack {
  const body = { schemaVersion: 1 as const, packId, version, kind, files }
  return { schemaVersion: 1, packDigest: sha256(encode(body)), packId, version, kind, files }
}

/** Create an index independent of activation generation.
 * @param packs - Active packs.
 * @returns The snapshot index in pack ID order.
 */
export function snapshotIndex(packs: readonly AssetPack[]): AssetSnapshot {
  if (packs.length > activePackLimit) throw new AssetRegistryError('PACK_LIMIT', 'Too many active asset packs.')
  const activePacks = [...packs].sort((a, b) => a.packId < b.packId ? -1 : a.packId > b.packId ? 1 : 0)
  return { schemaVersion: 1, assetSnapshotDigest: sha256(encode({ schemaVersion: 1, activePacks })), activePacks }
}

/** Verify and reconstruct a persisted pack index.
 * @param value - Candidate pack index.
 * @returns The canonical index with its verified digest.
 */
export function parsePack(value: unknown): AssetPack {
  if (!fields(value, ['schemaVersion', 'packDigest', 'packId', 'version', 'kind', 'files'])
    || value.schemaVersion !== 1 || !isDigest(value.packDigest)
    || !isPackId(value.packId) || !isVersion(value.version) || !isKind(value.kind)
    || !Array.isArray(value.files) || value.files.length > fileCountLimit) {
    throw new AssetRegistryError('INTEGRITY_ERROR', 'Invalid pack index.')
  }
  const files: AssetFile[] = []
  let total = 0
  for (const file of value.files) {
    if (!fields(file, ['path', 'sha256', 'size']) || typeof file.path !== 'string' || !isDigest(file.sha256)
      || typeof file.size !== 'number' || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > fileLimit) {
      throw new AssetRegistryError('INTEGRITY_ERROR', 'Invalid file index entry.')
    }
    total += file.size
    files.push({ path: file.path, sha256: file.sha256, size: file.size })
  }
  const paths = validatePaths(files.map(file => file.path))
  const pack = packIndex(value.packId, value.version, value.kind, files)
  if (total > packLimit || paths.some((path, i) => path !== files[i]?.path) || pack.packDigest !== value.packDigest) {
    throw new AssetRegistryError('INTEGRITY_ERROR', 'Pack index digest, file order or payload size differs.')
  }
  return pack
}

/** Verify and reconstruct an immutable snapshot index.
 * @param value - Candidate snapshot index.
 * @returns The canonical snapshot and its verified pack indexes.
 */
export function parseSnapshot(value: unknown): AssetSnapshot {
  if (!fields(value, ['schemaVersion', 'assetSnapshotDigest', 'activePacks'])
    || value.schemaVersion !== 1 || !Array.isArray(value.activePacks) || value.activePacks.length > activePackLimit) {
    throw new Error('Invalid snapshot index.')
  }
  const packs = value.activePacks.map(parsePack)
  const snapshot = snapshotIndex(packs)
  if (snapshot.assetSnapshotDigest !== value.assetSnapshotDigest
    || new Set(packs.map(pack => pack.packId)).size !== packs.length) {
    throw new Error('Invalid snapshot digest or duplicate active pack.')
  }
  return snapshot
}
