/** Host-only signing and lifecycle receipts. */
import { sign, type KeyObject } from 'node:crypto'
import { extensionIntegrity } from '@deepseek-ai/dsh-gis-sandbox-runner'

export { ReleaseError } from '@deepseek-ai/dsh-gis-sandbox-runner'
export const { authentic, canonical, digest, fingerprint, sha } = extensionIntegrity

/** @param payload - Versioned, domain-specific message.
 * @param key - Host private key.
 * @returns Detached lowercase hex signature.
 */
export function seal(payload: object, key: KeyObject) {
  return sealBytes(Buffer.from(canonical(payload)), key)
}

/** @param bytes - Exact bytes of a versioned message.
 * @param key - Local private key.
 * @returns Detached lowercase hex signature.
 */
export function sealBytes(bytes: Buffer, key: KeyObject): string {
  fingerprint(key, 'private')
  return sign(null, bytes, key).toString('hex')
}

/** @param operation - Host-only lifecycle step.
 * @param evidence - Recomputed file, audit or revocation digests.
 * @param accepted - Result of the operation.
 * @returns Deterministic service receipt without key material or source bytes.
 */
export function receipt<T extends object>(operation: string, evidence: T, accepted = true) {
  const identity = { plugin: 'gis-agent-plugin-creation', pluginVersion: '0.1.0', operation, success: accepted }
  const readback = { ...evidence, accepted }
  const readbackHash = digest([identity, readback])
  const definition = 'Host accepted the plugin ' + operation
  return {
    ...identity, receiptVersion: 'gis.receipt.v2' as const, readback,
    verifiedFacts: [{ name: 'operationAccepted', value: accepted, unit: '1', definition,
      formulaVersion: '1', sourceField: 'readback.accepted', readbackHash }],
    deliveryCard: `operationAccepted=${accepted} (${definition})`,
  }
}
