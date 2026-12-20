/** Canonical Host evidence and detached Ed25519 signatures. */
import { createHash, createPublicKey, KeyObject, sign, verify } from 'node:crypto'

type Refusal = 'AUDIT_UNAVAILABLE' | 'INVALID_SCAFFOLD' | 'INVALID_TREE' | 'AUDIT_REQUIRED' | 'KEY_INVALID'
  | 'SIGNATURE_INVALID' | 'RELEASE_INVALID' | 'REVOCATION_INVALID' | 'REVOCATION_IO' | 'REVOKED'
  | 'INVALID_PAYLOAD' | 'INVALID_MANIFEST' | 'INVALID_ACTIVE' | 'SNAPSHOT_NOT_FOUND'
  | 'ACTIVE_BUSY' | 'ACTIVE_NOT_FOUND' | 'ROLLBACK_UNAVAILABLE' | 'SNAPSHOT_IO' | 'PUBLICATION_UNKNOWN'
  | 'APPROVAL_REQUIRED' | 'TRIAL_REJECTED' | 'INVALID_BUNDLE' | 'BUNDLE_EXISTS'

/** No release may be activated following a refusal. Inspect the store after a write failure. */
export class ReleaseError extends Error {
  /** Reason the Host refused the release operation. */
  readonly code: Refusal
  constructor(code: Refusal, cause?: unknown) {
    super(code, { cause })
    this.name = 'ReleaseError'
    this.code = code
  }
}

/** @param value - JSON evidence with finite fields.
 * @returns Key-ordered compact JSON preserving sequence order.
 */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown): unknown => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
  })
}

/** @param bytes - Exact UTF-8 text or binary data.
 * @returns Lowercase SHA-256.
 */
export function sha(bytes: string | Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** @param value - Canonicalizable evidence.
 * @returns SHA-256 of its canonical UTF-8 bytes.
 */
export function digest(value: unknown): string {
  return sha(canonical(value))
}

/** @param key - Independent trust anchor or signing key.
 * @param kind - Required caller authority.
 * @returns SHA-256 of the Ed25519 public SPKI.
 */
export function fingerprint(key: KeyObject, kind: 'private' | 'public') {
  if (!(key instanceof KeyObject) || key.type !== kind || key.asymmetricKeyType !== 'ed25519')
    throw new ReleaseError('KEY_INVALID')
  return sha((kind === 'private' ? createPublicKey(key) : key).export({ type: 'spki', format: 'der' }))
}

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

/** @param payload - Reconstructed message.
 * @param signature - Detached hex signature.
 * @param key - Pinned Host public key.
 * @returns True only for exact, canonical Ed25519 signatures.
 */
export function authentic(payload: object, signature: unknown, key: KeyObject) {
  return authenticBytes(Buffer.from(canonical(payload)), signature, key)
}

/** @param bytes - Exact bytes of a versioned message.
 * @param signature - Detached lowercase hex signature.
 * @param key - Pinned local public key.
 * @returns Whether the signature authenticates the bytes.
 */
export function authenticBytes(bytes: Buffer, signature: unknown, key: KeyObject): boolean {
  fingerprint(key, 'public')
  return typeof signature === 'string' && /^[0-9a-f]{128}$/u.test(signature)
    && verify(null, bytes, key, Buffer.from(signature, 'hex'))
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
