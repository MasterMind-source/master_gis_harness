/** Read-only Host evidence and detached Ed25519 verification. */
import { createHash, createPublicKey, KeyObject, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { z } from 'zod'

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

/** Signer domains understood by both the Host and the offline verifier. */
export const trustDomain = z.enum(['release', 'dev-test', 'local-authoring'])
/** The Host selects the domain independently of the artifact. */
export type TrustDomain = z.infer<typeof trustDomain>

const spki = readFileSync(new URL('../hardware/release-spki.txt', import.meta.url), 'ascii').trim()
const der = Buffer.from(spki, 'base64')
if (der.toString('base64') !== spki || der.length !== 44 || der.subarray(0, 12).toString('hex') !== '302a300506032b6570032100')
  throw new ReleaseError('KEY_INVALID')
const publisher = sha(der)
const fixture = sha(Buffer.from('MCowBQYDK2VwAyEAj//dWlRcPzxt2z5xEUS4ZtO+8SxqL9PXHfjKUuWtjJ8=', 'base64'))

/** @param keyFingerprint - Public SPKI hash.
 * @returns The only permitted domain for this fingerprint.
 */
export function extensionKeyDomain(keyFingerprint: string): TrustDomain {
  if (publisher === fixture) throw new ReleaseError('KEY_INVALID')
  return keyFingerprint === publisher ? 'release' : keyFingerprint === fixture ? 'dev-test' : 'local-authoring'
}

/** Reject malformed fingerprints and keys assigned to another trust domain.
 * @param keyFingerprint - SHA-256 of the pinned Ed25519 SPKI DER.
 * @param domain - Host-selected authority, independent of the manifest and bundle.
 * @returns The fingerprint if the key belongs to exactly this domain.
 */
export function assertExtensionKeyDomain(keyFingerprint: string, domain: TrustDomain): string {
  if (!/^[a-f0-9]{64}$/u.test(keyFingerprint) || extensionKeyDomain(keyFingerprint) !== domain) throw new ReleaseError('KEY_INVALID')
  return keyFingerprint
}
