/** Local publication and complete payload verification for signed snapshots. */
import type { KeyObject } from 'node:crypto'
import {
  assertExtensionKeyDomain, parseExtensionManifest,
  type ExtensionSignature,
} from '@deepseek-ai/dsh-gis-sandbox-runner'
import { digest, fingerprint, ReleaseError, sealBytes, sha } from './integrity.ts'
import { checkedDirectory, scanPayload, snapshotIO, type ExtensionPayloadFile } from './snapshot-fs.ts'

export {
  extensionManifest, verifyManifestPayload, verifyExtensionSnapshot,
  candidateSchema, extensionId, extensionVerificationKey, parseCanonical, parseExtensionInput, parseExtensionManifest,
  sha256Text, verifyExtensionManifestSignature, type ExtensionBundleIdentity, type ExtensionCandidate, type ExtensionDescriptor,
  type ExtensionManifest, type ExtensionSignature, type ExtensionSnapshotInput,
} from '@deepseek-ai/dsh-gis-sandbox-runner'

/** Public trust material for independent snapshot verifiers. */
export interface ExtensionPublicKey {
  readonly trustDomain: 'local-authoring'
  readonly pem: string
  readonly fingerprint: string
}

/** @param bytes - Exact canonical manifest bytes.
 * @param key - Local private signing key.
 * @returns Public signature metadata for these bytes.
 */
export function signExtensionManifest(bytes: Buffer, key: KeyObject): ExtensionSignature {
  if (parseExtensionManifest(bytes).descriptor.trustDomain !== 'local-authoring') throw new ReleaseError('KEY_INVALID')
  return {
    algorithm: 'Ed25519', key_fingerprint: assertExtensionKeyDomain(fingerprint(key, 'private'), 'local-authoring'),
    manifest_sha256: sha(bytes), signature: sealBytes(bytes, key),
  }
}

/** Inspect a payload without publishing it. Unsafe files and directories reject the inspection.
 * @param source - Host-controlled source directory containing the files being reviewed.
 * @returns Ordered file inventory and a digest to bind to the human approval.
 */
export async function inspectExtensionPayload(source: string): Promise<{
  files: readonly ExtensionPayloadFile[]
  payload_sha256: string
}> {
  return snapshotIO(async () => {
    const files = await scanPayload(await checkedDirectory(source))
    return { files, payload_sha256: digest(files) }
  })
}
