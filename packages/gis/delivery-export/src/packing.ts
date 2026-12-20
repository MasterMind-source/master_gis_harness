/** ZIP document assembly and independent readback measurements shared by delivery formats. */
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

/** A measured ZIP member, including generated documents. */
export type Fingerprint = { packagePath: string; sizeBytes: number; sha256: string }

/** A generated UTF-8 ZIP member and its manifest metadata. */
export type ArchiveDocument = { packagePath: string; mediaType: string; role: string; category?: string; payload: string }

function fingerprint(packagePath: string, payload: string): Fingerprint {
  return { packagePath, sizeBytes: Buffer.byteLength(payload), sha256: createHash('sha256').update(payload).digest('hex') }
}

type ManifestMember<T> = T | (Fingerprint & Omit<ArchiveDocument, 'payload'>)

/** Assemble generated member fingerprints before serializing the manifest that binds them.
 * @param version - Worker protocol version.
 * @param entries - Measured workspace members in ZIP order.
 * @param documents - Generated members in ZIP order before the manifest.
 * @param manifestPath - Version-specific manifest member.
 * @param manifestFields - Build the manifest from ordered member fingerprints.
 * @param manifestMediaType - Media type of the final archive document.
 * @returns The exact worker documents and ordered fingerprints expected on readback.
 */
export function archivePlan<T extends Fingerprint>(
  version: string, entries: T[], documents: ArchiveDocument[], manifestPath: string,
  manifestFields: (artifacts: ManifestMember<T>[]) => object, manifestMediaType = 'application/json',
) {
  const artifacts = [...entries, ...documents.map(({ packagePath, payload, ...metadata }) =>
    ({ ...fingerprint(packagePath, payload), ...metadata }))]
  const manifest = JSON.stringify(manifestFields(artifacts)) + '\n'
  const manifestEntry = fingerprint(manifestPath, manifest)
  const expected = [...artifacts, manifestEntry].map(({ packagePath, sizeBytes, sha256 }) => ({ packagePath, sizeBytes, sha256 }))
  return { version, documents, manifest, artifacts, manifestEntry, expected, manifestMediaType }
}

/** @param checked - Read-only worker response.
 * @param plan - Expected delivery members.
 * @param archive - Sandbox scan of the staged output.
 * @returns Whether the independent archive and member measurements exactly match.
 */
export function matchesReadback(checked: unknown, plan: { expected: Fingerprint[] }, archive: { sha256: string; bytes: number }) {
  return isDeepStrictEqual(checked, { sha256: archive.sha256, size: archive.bytes, members: plan.expected })
}
