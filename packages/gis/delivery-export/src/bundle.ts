/** Session-bound members and the reproducible ZIP metadata shared with the read-only verifier. */
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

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

/** A producer link before the workspace size check. */
export type Item = {
  path: string
  size: unknown
  sha256: string
  packagePath: string
  mediaType: string
  role: 'recorded-artifact' | 'recorded-input' | 'spatial-data' | 'map-image'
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

function member(packagePath: string, payload: string) {
  return { packagePath, sizeBytes: Buffer.byteLength(payload), sha256: createHash('sha256').update(payload).digest('hex') }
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
  const reportEntry = report ? [{ ...member('report.json', report), mediaType: 'application/json', role: 'generated-report' }] : []
  const artifacts = [...published, ...reportEntry]
  const manifest = JSON.stringify({
    schemaId: 'gis-harness/delivery-manifest', schemaVersion: typed ? 2 : 1, version, qc: 'unverified',
    ...(mode === 'legacy' ? { createdAt: new Date().toISOString(), deliveryId: randomUUID() } : {}),
    completeness: 'COMPLETE', entries: artifacts, validation,
    provenance: { independentQc: 'NOT_VERIFIED', scientificCertification: 'NOT_VERIFIED' },
    limitations: ['PACKAGING_INTEGRITY_ONLY', 'SCIENTIFIC_VALIDITY_NOT_CERTIFIED'],
  }) + '\n'
  const manifestEntry = member(report ? 'MANIFEST_SHA256.json' : 'manifest.json', manifest)
  const expected = [...artifacts, manifestEntry].map(({ packagePath, sizeBytes, sha256 }) => ({ packagePath, sizeBytes, sha256 }))
  return { version, report, manifest, artifacts, manifestEntry, expected }
}

/** @param checked - Read-only worker response.
 * @param plan - Expected delivery members.
 * @param archive - Sandbox scan of the staged output.
 * @returns Whether the independent archive and member measurements exactly match.
 */
export function matchesReadback(checked: unknown, plan: ReturnType<typeof bundle>, archive: { sha256: string; bytes: number }) {
  return isDeepStrictEqual(checked, { sha256: archive.sha256, size: archive.bytes, members: plan.expected })
}
