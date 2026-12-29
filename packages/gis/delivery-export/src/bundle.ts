/** Session-bound members and the reproducible ZIP metadata shared with the read-only verifier. */
import { createHash, randomUUID } from 'node:crypto'
import { open, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'
import { fail } from './receipt.ts'
import { archivePlan } from './packing.ts'

export { matchesReadback } from './packing.ts'

/** The workspace grant covers publication. Each input still requires its own producer receipt. */
export const workflowContract = {
  toolName: 'gis.delivery.export', contractVersion: '2',
  inputs: [
    { name: 'path', dataType: 'recorded-artifact', crsPolicy: 'any_declared', unitPolicy: 'any_declared', required: true },
    { name: 'additionalCallIds', dataType: 'receipt-id[]', crsPolicy: 'not_spatial', unitPolicy: 'unitless' },
  ],
  outputs: [{ name: 'output', dataType: 'zip', crsPolicy: 'not_spatial', unitPolicy: 'unitless' }],
  sideEffects: 'workspace_write', authScope: 'session_tool', resourceClass: 'standard', idempotent: false,
} as const

/** One CPU worker per sandbox stage. No training or GPU request. */
export const resourceBudget = Object.freeze({
  workload: workflowContract.resourceClass, cpuThreads: 1, gdalCacheMiB: 16, allowGpu: false, training: false,
} as const)

/** Catalog-authorized spatial formats. Member names never come from the workspace path. */
export const artifacts = {
  gpkg: { packagePath: 'data/source.gpkg', mediaType: 'application/geopackage+sqlite3' },
  png: { packagePath: 'map/map.png', mediaType: 'image/png' },
} as const

/** A non-spatial chart in the single-file PNG slot of the ZIP worker. */
export const chartArtifact = { ...artifacts.png, role: 'chart-image' } as const

/** A producer link before the workspace size check. */
export type Item = {
  path: string
  size: unknown
  sha256: string
  packagePath: string
  mediaType: string
  role: 'recorded-artifact' | 'recorded-input' | 'spatial-data' | 'map-image' | 'chart-image'
  source: object
  crs?: string
}

type Entry = Item & { sizeBytes: number }

/** Select the audited output CRS without inferring it from a filename or a different layer.
 * @param kind - Recorded output format.
 * @param index - Position in the ordered request.
 * @param crs - Producer's explicit CRS.
 * @param mediaType - Optional type in the producer receipt.
 * @returns Member metadata or undefined for an unsupported declaration.
 */
export function typedMember(kind: keyof typeof artifacts, index: number, crs: unknown, mediaType: unknown) {
  if (typeof crs !== 'string' || Buffer.byteLength(crs) > 4096 || /[\x00-\x1f]/u.test(crs)
    || !/^(?:EPSG:[1-9]\d{0,5}|(?:PROJCS|GEOGCS|PROJCRS|GEOGCRS|GEODCRS)\[.+\])$/u.test(crs)
    || (mediaType !== undefined && mediaType !== artifacts[kind].mediaType)) return
  return {
    role: kind === 'gpkg' ? 'spatial-data' as const : 'map-image' as const,
    packagePath: kind === 'gpkg' ? `data/layer-${index}.gpkg` : `map/image-${index}.png`,
    crs,
  }
}

const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex')
const pngBitDepths = new Map([
  [0, [1, 2, 4, 8, 16]],
  [2, [8, 16]],
  [3, [1, 2, 4, 8]],
  [4, [8, 16]],
  [6, [8, 16]],
])
function validatePngHeader(bytes: Buffer): void {
  if (
    bytes.length < 33 ||
    !bytes.subarray(0, 8).equals(pngSignature) ||
    bytes.readUInt32BE(8) !== 13 ||
    bytes.toString('latin1', 12, 16) !== 'IHDR' ||
    crc32(bytes.subarray(12, 29)) !== bytes.readUInt32BE(29) ||
    !pngBitDepths.get(bytes.readUInt8(25))?.includes(bytes.readUInt8(24)) ||
    bytes[26] !== 0 ||
    bytes[27] !== 0 ||
    (bytes[28] !== 0 && bytes[28] !== 1)
  )
    fail('PNG_FORMAT')

  const width = bytes.readUInt32BE(16),
    height = bytes.readUInt32BE(20)
  if (width === 0 || height === 0 || width > 16384 || height > 16384 || width * height > 67108864) fail('PNG_DIMENSIONS')
}

/** Verify a legacy staged input and its format header.
 * @param fd - Open numbered sandbox input.
 * @param size - Expected length.
 * @param job - Operation deadline check.
 * @param path - Source path used to select the format.
 * @returns SHA-256 of the staged bytes.
 */
async function digest(fd: FileHandle, size: number, job: { tick(): void }, path = '') {
  const buffer = Buffer.allocUnsafe(65536)
  const hash = createHash('sha256')
  for (let offset = 0; offset < size; ) {
    job.tick()
    const length = Math.min(size - offset, buffer.length)
    const { bytesRead } = await fd.read(buffer, 0, length, offset)
    if (bytesRead !== length) fail('SOURCE_CHANGED')
    const bytes = buffer.subarray(0, length)
    if (offset === 0 && /\.png$/i.test(path)) validatePngHeader(bytes)
    if (
      offset === 0 &&
      /\.gpkg$/i.test(path) &&
      (length < 100 ||
        bytes.toString('latin1', 0, 16) !== 'SQLite format 3\0' ||
        ![0x47504b47, 0x47503130, 0x47503131].includes(bytes.readUInt32BE(68)))
    )
      fail('GPKG_FORMAT')
    hash.update(bytes)
    offset += bytesRead
  }
  return hash.digest('hex')
}

/** Verify numbered Session sources in the staging directory before writing the ZIP.
 * @param entries - Sized Session artifacts in ZIP order.
 * @param input - Sandbox directory of sealed inputs.
 * @param job - Operation deadline check.
 */
export async function checkLegacySources(entries: readonly Entry[], input: string, job: { tick(): void }): Promise<void> {
  for (const [index, entry] of entries.entries()) {
    const fd = await open(join(input, `member-${index}`), 'r')
    try {
      if (await digest(fd, entry.sizeBytes, job, entry.path) !== entry.sha256) fail('SOURCE_CHANGED')
    } finally {
      await fd.close()
    }
  }
}

/** Construct the exact bytes and expected measurements for both sandbox invocations.
 * @param entries - Authorized, sized inputs in package order.
 * @param mode - Delivery mode.
 * @param validation - Optional recorded validation for a legacy single file.
 * @returns Manifest, optional report, and all expected member fingerprints.
 */
export function bundle(entries: Entry[], mode: 'typed' | 'mixed' | 'legacy', validation?: object) {
  const typed = mode === 'typed'
  const version = typed ? 'bundle-typed-v2' : mode === 'mixed' ? 'bundle-mixed-v1'
    : entries.length === 1 ? 'single-v1' : 'png-multi-v1'
  const published = entries.map(e => ({
    packagePath: e.packagePath, sha256: e.sha256, role: e.role, mediaType: e.mediaType, sizeBytes: e.sizeBytes,
    ...(typed ? { crs: e.crs } : {}),
    source: { ...e.source, recordedPath: e.path, state: 'VERIFIED', ...(typed ? { sha256: e.sha256 } : {}) },
  }))
  const report = mode === 'legacy' ? undefined : JSON.stringify({
    schema: typed ? 'gis-delivery-report-v2' : 'gis-delivery-report-v1', independentQc: 'NOT_VERIFIED',
    artifacts: entries.map(e => ({ member: e.packagePath, sha256: e.sha256, producer: e.source })),
  }) + '\n'
  const documents = report
    ? [{ packagePath: 'report.json', mediaType: 'application/json', role: 'generated-report', payload: report }]
    : []
  const plan = archivePlan(version, published, documents, report ? 'MANIFEST_SHA256.json' : 'manifest.json', entries => ({
    schemaId: 'gis-harness/delivery-manifest', schemaVersion: typed ? 2 : 1, version, qc: 'unverified',
    ...(mode === 'legacy' ? { createdAt: new Date().toISOString(), deliveryId: randomUUID() } : {}),
    completeness: 'COMPLETE', entries, validation,
    provenance: { independentQc: 'NOT_VERIFIED', scientificCertification: 'NOT_VERIFIED' },
    limitations: ['PACKAGING_INTEGRITY_ONLY', 'SCIENTIFIC_VALIDITY_NOT_CERTIFIED'],
  }))
  return { ...plan, report }
}
