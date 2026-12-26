/** Verify the complete signed inventory and read the Host selection without authoring privileges. */
import { readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { canonical, digest, ReleaseError, type TrustDomain } from './extension-integrity.ts'
import { checkedDirectory, containsPrivateKey, errno, readMetadata, scanPayload, snapshotIO,
  type ExtensionPayloadFile } from './extension-files.ts'
import { extensionId, extensionVerificationKey, parseCanonical, parseExtensionManifest, sha256Text,
  verifyExtensionManifestSignature, type ExtensionManifest, type ExtensionSnapshotInput } from './extension-manifest.ts'

/** One enabled or disabled snapshot and its rollback history. */
export const selectionSchema = z.strictObject({
  snapshot_id: sha256Text,
  enabled: z.boolean(),
  previous_snapshot_ids: z.array(sha256Text).readonly(),
}).readonly()

/** Canonical Host selection map. */
export const activeSchema = z.strictObject({
  format: z.literal('gis.extension.active.v1'),
  extensions: z.record(extensionId, selectionSchema).readonly(),
}).readonly()

/**
 * Read the committed selection map and reject malformed metadata.
 * @param root - Host extension store.
 * @returns The validated active map, empty before first selection.
 */
export async function readExtensionActive(root: string): Promise<z.infer<typeof activeSchema>> {
  return snapshotIO(async () => {
    let bytes: Buffer
    try {
      const directory = process.platform === 'win32' ? resolve(root) : await checkedDirectory(root)
      bytes = await readMetadata(join(directory, 'active.json'), { replaceable: true, windowsPrivate: true })
    } catch (error) {
      if (errno(error) !== 'ENOENT') throw error
      return activeSchema.parse({ format: 'gis.extension.active.v1', extensions: {} })
    }
    return parseCanonical(bytes, activeSchema, 'INVALID_ACTIVE')
  })
}

/** Bind the approved payload inventory and Python entry point to a snapshot ID.
 * @param input - Validated metadata and approval.
 * @param files - Complete ordered payload inventory.
 * @param domain - Signing domain included in the snapshot ID and manifest signature.
 * @returns The reviewed manifest with a content-derived identity.
 */
export function extensionManifest(input: ExtensionSnapshotInput, files: readonly ExtensionPayloadFile[],
  domain: TrustDomain = 'local-authoring'): ExtensionManifest {
  if (containsPrivateKey(canonical(input))) throw new ReleaseError('INVALID_MANIFEST')
  const payload_sha256 = digest(files)
  if (input.approval.payload_sha256 !== payload_sha256) throw new ReleaseError('AUDIT_REQUIRED')
  const module = input.entrypoint.module.replaceAll('.', '/')
  if (!files.some(({ path }) => path === module + '.py' || path === module + '/__init__.py'))
    throw new ReleaseError('INVALID_MANIFEST')
  const descriptor = { ...input, trustDomain: domain }
  const snapshot_id = digest({ descriptor, payload_sha256 })
  return { format: 'gis.extension.snapshot.v1', descriptor: { ...descriptor, snapshot_id }, files: [...files], payload_sha256 }
}

/** Rebuild the snapshot from the scanned files and reject any mismatch with the signed inventory.
 * @param manifest - Parsed manifest whose canonical encoding has been checked.
 * @param source - Payload directory under a checked parent.
 * @param destination - Optional fresh path in a private stage for the verified payload.
 * @param privateSource - Require owner-only Windows storage for the source files.
 * @returns When all files, payload digest and snapshot identity have been verified.
 */
export async function verifyManifestPayload(manifest: ExtensionManifest, source: string, destination?: string,
  privateSource = false): Promise<void> {
  const files = await scanPayload(source, destination, manifest.files, privateSource)
  const { snapshot_id, trustDomain: domain, ...input } = manifest.descriptor
  const rebuilt = extensionManifest(input, files, domain)
  if (snapshot_id !== rebuilt.descriptor.snapshot_id || canonical(manifest) !== canonical(rebuilt))
    throw new ReleaseError('INVALID_MANIFEST')
}

/** Verify the files in a published snapshot or trusted per-task copy before use.
 * @param path - Directory containing the manifest, signature, and payload.
 * @param pinnedPublicKeyPem - Ed25519 public PEM obtained from independent Host configuration.
 * @param domain - Independently pinned signer domain.
 * @returns Integrity evidence only. Execution requires a live selection and revocation decision.
 */
export async function verifyExtensionSnapshot(path: string, pinnedPublicKeyPem: string,
  domain: TrustDomain = 'local-authoring'): Promise<ExtensionManifest> {
  const key = extensionVerificationKey(pinnedPublicKeyPem, domain)
  return snapshotIO(async () => {
    const root = await checkedDirectory(path)
    const names = (await readdir(root)).sort()
    if (names.join('/') !== 'manifest.json/payload/signature.json') throw new ReleaseError('INVALID_MANIFEST')
    const bytes = await readMetadata(join(root, 'manifest.json'), { windowsPrivate: true })
    verifyExtensionManifestSignature(bytes, await readMetadata(join(root, 'signature.json'), { windowsPrivate: true }), key, domain)
    const manifest = parseExtensionManifest(bytes)
    await verifyManifestPayload(manifest, join(root, 'payload'), undefined, true)
    return manifest
  })
}
